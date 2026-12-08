/**
 * Dedicated child-process entry for the Windows modern folder chooser (COM IFileOpenDialog).
 *
 * Running the modal COM message loop in a short-lived Node child process keeps the Fastify
 * event loop non-blocking, isolates native FFI calls, and allows foreground activation from
 * a background daemon via a synthesized VK_MENU key transition prior to IFileOpenDialog::Show(NULL).
 */

export type Win32DialogWorkerMessage =
  | { kind: 'showing'; threadId: number }
  | { kind: 'done'; path: string | null }
  | { kind: 'error'; message: string };

const COINIT_APARTMENTTHREADED = 0x2;
const CLSCTX_INPROC_SERVER = 0x1;
const FOS_NOCHANGEDIR = 0x00000008;
const FOS_PICKFOLDERS = 0x00000020;
const FOS_FORCEFILESYSTEM = 0x00000040;
const FOLDER_PICKER_OPTIONS = FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM | FOS_NOCHANGEDIR;

// SIGDN_FILESYSPATH (0x80058000 as signed int32)
const SIGDN_FILESYSPATH = -2147123200;
// HRESULT_FROM_WIN32(ERROR_CANCELLED) (0x800704C7 as signed int32)
const HRESULT_CANCELLED = -2147023673;

// Thread DPI awareness contexts: Per-Monitor v2 (-4), Per-Monitor v1 (-3), System DPI (-2)
const DPI_AWARENESS_CONTEXTS = [-4, -3, -2] as const;

const VK_MENU = 0x12;
const KEYEVENTF_KEYUP = 0x0002;

// Frozen COM vtable slot indices (IUnknown 0..2, IModalWindow 3, IFileDialog 4..20, IShellItem 0..5)
const SLOT_RELEASE = 2;
const SLOT_SHOW = 3;
const SLOT_SET_OPTIONS = 9;
const SLOT_GET_OPTIONS = 10;
const SLOT_SET_FOLDER = 12;
const SLOT_SET_TITLE = 17;
const SLOT_GET_RESULT = 20;
const SLOT_GET_DISPLAY_NAME = 5;

function guidBytes(text: string): Buffer {
  const match = /^([0-9a-f]{8})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{12})$/i.exec(
    text,
  );
  if (!match) {
    throw new Error(`Invalid GUID: ${text}`);
  }
  const bytes = Buffer.alloc(16);
  bytes.writeUInt32LE(Number.parseInt(match[1]!, 16), 0);
  bytes.writeUInt16LE(Number.parseInt(match[2]!, 16), 4);
  bytes.writeUInt16LE(Number.parseInt(match[3]!, 16), 6);
  Buffer.from(match[4]! + match[5]!, 'hex').copy(bytes, 8);
  return bytes;
}

const CLSID_FILE_OPEN_DIALOG = guidBytes('dc1c5a9c-e88a-4dde-a5a1-60f82a20aef7');
const IID_IFILE_OPEN_DIALOG = guidBytes('d57c7288-d4ad-4768-be02-9d969532d960');
const IID_ISHELL_ITEM = guidBytes('43826d1e-e718-42ee-bc55-a1e261c37bfe');

function checkHr(hr: number, callName: string): void {
  if (hr < 0) {
    throw new Error(`${callName} failed: HRESULT 0x${(hr >>> 0).toString(16)}`);
  }
}

async function runWin32FolderDialog(
  title: string,
  initialPath: string | undefined,
  onShowing: (threadId: number) => void,
): Promise<string | null> {
  const koffi = (await import('koffi')).default;
  const ole32 = koffi.load('ole32.dll');
  const user32 = koffi.load('user32.dll');
  const kernel32 = koffi.load('kernel32.dll');
  const shell32 = koffi.load('shell32.dll');
  const pointerSize = koffi.sizeof('void *');

  // Enable Per-Monitor DPI v2 if available so the dialog renders crisply on HiDPI displays
  try {
    const setThreadDpiAwarenessContext = user32.func(
      '__stdcall',
      'SetThreadDpiAwarenessContext',
      'void *',
      ['intptr'],
    );
    for (const ctx of DPI_AWARENESS_CONTEXTS) {
      if (setThreadDpiAwarenessContext(ctx) !== null) {
        break;
      }
    }
  } catch {
    // Cosmetic best-effort on older Windows builds
  }

  const coInitializeEx = ole32.func('__stdcall', 'CoInitializeEx', 'int32', ['void *', 'uint32']);
  const coUninitialize = ole32.func('__stdcall', 'CoUninitialize', 'void', []);
  const coCreateInstance = ole32.func('__stdcall', 'CoCreateInstance', 'int32', [
    'void *',
    'void *',
    'uint32',
    'void *',
    'void *',
  ]);
  const coTaskMemFree = ole32.func('__stdcall', 'CoTaskMemFree', 'void', ['void *']);
  const getCurrentThreadId = kernel32.func('__stdcall', 'GetCurrentThreadId', 'uint32', []);
  const keybdEvent = user32.func('__stdcall', 'keybd_event', 'void', [
    'uint8',
    'uint8',
    'uint32',
    'uintptr',
  ]);
  const shCreateItemFromParsingName = shell32.func(
    '__stdcall',
    'SHCreateItemFromParsingName',
    'int32',
    ['str16', 'void *', 'void *', '_Out_ void **'],
  );

  const protoShow = koffi.proto('int32 __stdcall AgyDialogShow(void *self, void *owner)');
  const protoGetOptions = koffi.proto(
    'int32 __stdcall AgyDialogGetOptions(void *self, _Out_ uint32 *options)',
  );
  const protoSetOptions = koffi.proto(
    'int32 __stdcall AgyDialogSetOptions(void *self, uint32 options)',
  );
  const protoSetFolder = koffi.proto('int32 __stdcall AgyDialogSetFolder(void *self, void *psi)');
  const protoSetTitle = koffi.proto('int32 __stdcall AgyDialogSetTitle(void *self, str16 title)');
  const protoGetResult = koffi.proto(
    'int32 __stdcall AgyDialogGetResult(void *self, _Out_ void **item)',
  );
  const protoGetDisplayName = koffi.proto(
    'int32 __stdcall AgyItemGetDisplayName(void *self, int32 sigdnName, _Out_ void **ppszName)',
  );
  const protoRelease = koffi.proto('uint32 __stdcall AgyComRelease(void *self)');

  const bindVtableMethod = (self: unknown, slot: number, proto: unknown) => {
    const vtable = koffi.decode(self, 'void *') as unknown;
    const fnPtr = koffi.decode(vtable, slot * pointerSize, 'void *') as unknown;
    return (...args: unknown[]): unknown =>
      koffi.call(fnPtr, proto as Parameters<typeof koffi.call>[1], self, ...args);
  };

  const hrInit = coInitializeEx(null, COINIT_APARTMENTTHREADED) as number;
  checkHr(hrInit, 'CoInitializeEx');

  try {
    const dialogOut = Buffer.alloc(pointerSize);
    const hrCreate = coCreateInstance(
      CLSID_FILE_OPEN_DIALOG,
      null,
      CLSCTX_INPROC_SERVER,
      IID_IFILE_OPEN_DIALOG,
      dialogOut,
    ) as number;
    checkHr(hrCreate, 'CoCreateInstance(FileOpenDialog)');
    const dialog = koffi.decode(dialogOut, 'void *') as unknown;

    try {
      const existingOpts: [number] = [0];
      const hrGetOpts = bindVtableMethod(dialog, SLOT_GET_OPTIONS, protoGetOptions)(
        existingOpts,
      ) as number;
      const mergedOptions =
        hrGetOpts >= 0
          ? ((existingOpts[0] | FOLDER_PICKER_OPTIONS) >>> 0)
          : (FOLDER_PICKER_OPTIONS >>> 0);
      checkHr(
        bindVtableMethod(dialog, SLOT_SET_OPTIONS, protoSetOptions)(mergedOptions) as number,
        'IFileOpenDialog::SetOptions',
      );

      checkHr(
        bindVtableMethod(dialog, SLOT_SET_TITLE, protoSetTitle)(title) as number,
        'IFileOpenDialog::SetTitle',
      );

      if (initialPath) {
        const folderItemOut: [unknown] = [null];
        const hrFolderItem = shCreateItemFromParsingName(
          initialPath,
          null,
          IID_ISHELL_ITEM,
          folderItemOut,
        ) as number;
        if (hrFolderItem >= 0 && folderItemOut[0] !== null) {
          try {
            bindVtableMethod(dialog, SLOT_SET_FOLDER, protoSetFolder)(folderItemOut[0]);
          } finally {
            bindVtableMethod(folderItemOut[0], SLOT_RELEASE, protoRelease)();
          }
        }
      }

      onShowing(getCurrentThreadId() as number);

      // Synthesize an Alt tap so Windows unlocks foreground activation for this worker process
      keybdEvent(VK_MENU, 0, 0, 0);
      keybdEvent(VK_MENU, 0, KEYEVENTF_KEYUP, 0);

      const hrShow = bindVtableMethod(dialog, SLOT_SHOW, protoShow)(null) as number;
      if (hrShow === HRESULT_CANCELLED) {
        return null;
      }
      checkHr(hrShow, 'IFileOpenDialog::Show');

      const resultItemOut: [unknown] = [null];
      checkHr(
        bindVtableMethod(dialog, SLOT_GET_RESULT, protoGetResult)(resultItemOut) as number,
        'IFileOpenDialog::GetResult',
      );
      const resultItem = resultItemOut[0];
      if (!resultItem) {
        return null;
      }

      try {
        const displayNameOut: [unknown] = [null];
        checkHr(
          bindVtableMethod(resultItem, SLOT_GET_DISPLAY_NAME, protoGetDisplayName)(
            SIGDN_FILESYSPATH,
            displayNameOut,
          ) as number,
          'IShellItem::GetDisplayName',
        );
        const namePtr = displayNameOut[0];
        if (!namePtr) {
          return null;
        }
        try {
          return koffi.decode.string16(namePtr);
        } finally {
          coTaskMemFree(namePtr);
        }
      } finally {
        bindVtableMethod(resultItem, SLOT_RELEASE, protoRelease)();
      }
    } finally {
      bindVtableMethod(dialog, SLOT_RELEASE, protoRelease)();
    }
  } finally {
    coUninitialize();
  }
}

if (typeof process.send === 'function') {
  const send = process.send.bind(process);
  const postAndDisconnect = (msg: Win32DialogWorkerMessage) => {
    send(msg, () => {
      if (process.connected) {
        process.disconnect();
      }
    });
  };

  process.on('disconnect', () => {
    process.exit(0);
  });

  const title = process.env.AGY_DIALOG_TITLE?.trim() || '选择文件夹';
  const initialPath = process.env.AGY_DIALOG_INITIAL_PATH?.trim() || undefined;

  void (async () => {
    try {
      const selectedPath = await runWin32FolderDialog(title, initialPath, (threadId) => {
        send({ kind: 'showing', threadId } satisfies Win32DialogWorkerMessage);
      });
      postAndDisconnect({ kind: 'done', path: selectedPath });
    } catch (err) {
      postAndDisconnect({
        kind: 'error',
        message: err instanceof Error ? err.message : String(err),
      });
    }
  })();
}
