import { spawn, type ChildProcess } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppError } from '@anything-agy/protocol';
import type { Win32DialogWorkerMessage } from './win32-folder-dialog-worker.js';

export type DirectoryPickerMode = 'native' | 'browse';

export type PickDirectoryFn = (opts?: {
  initialPath?: string;
  title?: string;
}) => Promise<{ path: string | null; cancelled: boolean }>;

export interface DirectoryPickerEnvironmentFacts {
  platform: NodeJS.Platform;
  bindHost: string;
  ssh: boolean;
  win32InteractiveDesktop: boolean;
  linuxDisplay: boolean;
  linuxChooserBinary: boolean;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const LINUX_CHOOSER_BINARIES = ['zenity', 'kdialog'] as const;

const UOI_FLAGS = 1;
const UOI_NAME = 2;
const WSF_VISIBLE = 0x0001;
const WM_CLOSE = 0x0010;
const WIN32_CLOSE_RETRY_MS = 150;
const WIN32_CLOSE_MAX_ATTEMPTS = 20;

/**
 * macOS JXA panel script (`osascript -l JavaScript`).
 * Installs a standard Edit menu so Cmd+C / Cmd+V / Cmd+X / Cmd+A work inside
 * NSOpenPanel text fields (Go to Folder, Search), and activates the modal panel.
 */
export const MAC_NSOPENPANEL_JXA = `
ObjC.import('AppKit');
ObjC.import('Foundation');
function run(argv) {
  var app = $.NSApplication.sharedApplication;
  app.setActivationPolicy($.NSApplicationActivationPolicyAccessory);
  var mainMenu = $.NSMenu.alloc.init;
  mainMenu.addItem($.NSMenuItem.alloc.init);
  var editMenu = $.NSMenu.alloc.initWithTitle('Edit');
  var editItem = $.NSMenuItem.alloc.init;
  editItem.submenu = editMenu;
  mainMenu.addItem(editItem);
  editMenu.addItemWithTitleActionKeyEquivalent('Undo', 'undo:', 'z');
  editMenu.addItemWithTitleActionKeyEquivalent('Redo', 'redo:', 'Z');
  editMenu.addItemWithTitleActionKeyEquivalent('Cut', 'cut:', 'x');
  editMenu.addItemWithTitleActionKeyEquivalent('Copy', 'copy:', 'c');
  editMenu.addItemWithTitleActionKeyEquivalent('Paste', 'paste:', 'v');
  editMenu.addItemWithTitleActionKeyEquivalent('Select All', 'selectAll:', 'a');
  app.mainMenu = mainMenu;
  var panel = $.NSOpenPanel.openPanel;
  panel.canChooseFiles = false;
  panel.canChooseDirectories = true;
  panel.canCreateDirectories = true;
  panel.allowsMultipleSelection = false;
  panel.message = argv[0];
  if (argv.length > 1 && argv[1] !== '') {
    panel.directoryURL = $.NSURL.fileURLWithPath(argv[1]);
  }
  $.NSOperationQueue.mainQueue.addOperationWithBlock(function() {
    app.activateIgnoringOtherApps(true);
  });
  if (panel.runModal !== $.NSModalResponseOK) return '';
  var urls = panel.URLs;
  if (urls.count < 1) return '';
  return ObjC.unwrap(urls.objectAtIndex(0).path);
}
`;

function isErrnoException(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && 'code' in err;
}

export function isLoopbackBindHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host.trim().toLowerCase());
}

export function isLaunchedOverSsh(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(
    env.SSH_CONNECTION?.trim() || env.SSH_CLIENT?.trim() || env.SSH_TTY?.trim(),
  );
}

function defaultCanExecute(candidate: string): boolean {
  try {
    fsSync.accessSync(candidate, fsSync.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function hasLinuxChooserBinary(
  pathValue: string | undefined = process.env.PATH,
  canExecute: (candidate: string) => boolean = defaultCanExecute,
): boolean {
  for (const dir of (pathValue ?? '').split(path.delimiter)) {
    if (!dir) continue;
    for (const bin of LINUX_CHOOSER_BINARIES) {
      if (canExecute(path.join(dir, bin))) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Pure boot-time decision from sampled host facts to concrete picker mode:
 * - `native`: operator sits at the local display and the OS native chooser is servable.
 * - `browse`: remote bind, SSH session, headless Linux, or non-interactive Windows desktop.
 */
export function resolveDirectoryPickerModeFromFacts(
  facts: DirectoryPickerEnvironmentFacts,
): DirectoryPickerMode {
  if (!isLoopbackBindHost(facts.bindHost) || facts.ssh) {
    return 'browse';
  }
  if (facts.platform === 'win32') {
    return facts.win32InteractiveDesktop ? 'native' : 'browse';
  }
  if (facts.platform === 'darwin') {
    return 'native';
  }
  if (facts.platform === 'linux') {
    return facts.linuxDisplay && facts.linuxChooserBinary ? 'native' : 'browse';
  }
  return 'browse';
}

/**
 * Fast (~0.2ms) Win32 check verifying the current process is attached to the
 * visible interactive `WinSta0\Default` desktop (rejects Session 0 services
 * and hidden sandbox desktops such as `exebox-*`).
 */
export async function checkWin32InteractiveDesktop(): Promise<{
  interactive: boolean;
  reason: string;
}> {
  if (process.platform !== 'win32') {
    return { interactive: false, reason: `platform=${process.platform}` };
  }
  try {
    const koffi = (await import('koffi')).default;
    const kernel32 = koffi.load('kernel32.dll');
    const user32 = koffi.load('user32.dll');

    const getCurrentProcessId = kernel32.func(
      '__stdcall',
      'GetCurrentProcessId',
      'uint32',
      [],
    );
    const processIdToSessionId = kernel32.func(
      '__stdcall',
      'ProcessIdToSessionId',
      'int',
      ['uint32', '_Out_ uint32 *'],
    );
    const getCurrentThreadId = kernel32.func('__stdcall', 'GetCurrentThreadId', 'uint32', []);
    const getProcessWindowStation = user32.func(
      '__stdcall',
      'GetProcessWindowStation',
      'void *',
      [],
    );
    const getThreadDesktop = user32.func('__stdcall', 'GetThreadDesktop', 'void *', ['uint32']);
    const getUserObjectInformationW = user32.func(
      '__stdcall',
      'GetUserObjectInformationW',
      'int',
      ['void *', 'int', 'void *', 'uint32', '_Out_ uint32 *'],
    );

    const readObjectName = (handle: unknown): string => {
      if (!handle) return '';
      const buf = Buffer.alloc(512);
      const needed: [number] = [0];
      const ok = getUserObjectInformationW(
        handle,
        UOI_NAME,
        buf,
        buf.byteLength,
        needed,
      ) as number;
      return ok ? koffi.decode.string16(buf) : '';
    };

    const pid = getCurrentProcessId() as number;
    const sessionOut: [number] = [0];
    if ((processIdToSessionId(pid, sessionOut) as number) && sessionOut[0] === 0) {
      return { interactive: false, reason: 'SessionId=0' };
    }

    const hWinSta = getProcessWindowStation() as unknown;
    const winStaName = readObjectName(hWinSta);
    const flagsBuf = Buffer.alloc(12);
    const needed: [number] = [0];
    if (
      getUserObjectInformationW(
        hWinSta,
        UOI_FLAGS,
        flagsBuf,
        flagsBuf.byteLength,
        needed,
      ) as number
    ) {
      const dwFlags = flagsBuf.readInt32LE(8);
      if ((dwFlags & WSF_VISIBLE) === 0) {
        return { interactive: false, reason: `WSF_VISIBLE=0(${winStaName})` };
      }
    }

    if (winStaName.toLowerCase() !== 'winsta0') {
      return { interactive: false, reason: `WinSta=${winStaName}` };
    }

    const tid = getCurrentThreadId() as number;
    const deskName = readObjectName(getThreadDesktop(tid));
    if (deskName.toLowerCase() !== 'default') {
      return { interactive: false, reason: `Desktop=${deskName}` };
    }

    return { interactive: true, reason: 'WinSta0\\Default' };
  } catch (err) {
    return {
      interactive: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Boot-time picker mode detection plus a human-readable reason, so the daemon
 * can explain at startup why it fell back to the in-app `browse` picker.
 */
export async function diagnoseDirectoryPickerMode(opts: {
  bindHost: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}): Promise<{ mode: DirectoryPickerMode; reason: string }> {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const win32Check =
    platform === 'win32'
      ? await checkWin32InteractiveDesktop()
      : { interactive: false, reason: 'not-win32' };
  const facts: DirectoryPickerEnvironmentFacts = {
    platform,
    bindHost: opts.bindHost,
    ssh: isLaunchedOverSsh(env),
    win32InteractiveDesktop: win32Check.interactive,
    linuxDisplay: Boolean(env.DISPLAY?.trim() || env.WAYLAND_DISPLAY?.trim()),
    linuxChooserBinary: platform === 'linux' ? hasLinuxChooserBinary(env.PATH) : false,
  };
  const mode = resolveDirectoryPickerModeFromFacts(facts);

  let reason: string;
  if (!isLoopbackBindHost(facts.bindHost)) {
    reason = `non-loopback bind host ${facts.bindHost}`;
  } else if (facts.ssh) {
    reason = 'launched over SSH';
  } else if (platform === 'win32') {
    reason = win32Check.reason;
  } else if (platform === 'linux') {
    reason = `display=${facts.linuxDisplay}, zenity/kdialog=${facts.linuxChooserBinary}`;
  } else {
    reason = `platform=${platform}`;
  }
  return { mode, reason };
}

export async function detectDirectoryPickerMode(opts: {
  bindHost: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}): Promise<DirectoryPickerMode> {
  return (await diagnoseDirectoryPickerMode(opts)).mode;
}

async function resolveValidInitialDir(rawPath?: string): Promise<string | undefined> {
  const trimmed = rawPath?.trim();
  if (!trimmed) return undefined;
  try {
    const resolved = path.resolve(trimmed);
    const stat = await fs.stat(resolved);
    return stat.isDirectory() ? resolved : undefined;
  } catch {
    return undefined;
  }
}

function killPickerChild(child: ChildProcess): void {
  if (process.platform === 'win32' && child.pid !== undefined) {
    const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    killer.unref();
  } else {
    child.kill('SIGKILL');
  }
}

export function runPickerProcess(
  command: string,
  args: string[],
  opts?: {
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
    signal?: AbortSignal;
  },
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const env = opts?.env;
  const timeoutMs = opts?.timeoutMs ?? 120_000;
  const signal = opts?.signal;

  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new AppError('RUNTIME_ERROR', 'Directory picker aborted'));
      return;
    }

    const child = spawn(command, args, {
      ...(env !== undefined ? { env } : {}),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let stdout = '';
    let stderr = '';
    let settled = false;

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });

    const cleanupAbort = () => {
      signal?.removeEventListener('abort', onAbort);
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanupAbort();
      killPickerChild(child);
      reject(new AppError('RUNTIME_ERROR', 'Directory picker aborted'));
    };

    signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanupAbort();
      killPickerChild(child);
      reject(new AppError('TIMEOUT', 'Directory picker timed out'));
    }, timeoutMs);
    timer.unref?.();

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanupAbort();
      reject(err);
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanupAbort();
      resolve({ exitCode: code ?? 1, stdout, stderr });
    });
  });
}

/**
 * Posts WM_CLOSE to every window owned by the Win32 COM dialog worker thread,
 * causing IFileOpenDialog::Show to return HRESULT_CANCELLED cleanly.
 */
async function closeWin32ThreadWindows(threadId: number): Promise<void> {
  if (process.platform !== 'win32') return;
  const koffi = (await import('koffi')).default;
  const user32 = koffi.load('user32.dll');
  const enumThreadWindows = user32.func('__stdcall', 'EnumThreadWindows', 'int', [
    'uint32',
    'void *',
    'intptr',
  ]);
  const postMessageW = user32.func('__stdcall', 'PostMessageW', 'int', [
    'void *',
    'uint32',
    'uintptr',
    'intptr',
  ]);
  const protoEnumProc = koffi.proto(
    'int __stdcall AgyEnumThreadWndProc(void *hwnd, intptr lparam)',
  );
  const callback = koffi.register((hwnd: unknown) => {
    postMessageW(hwnd, WM_CLOSE, 0, 0);
    return 1;
  }, koffi.pointer(protoEnumProc));
  try {
    enumThreadWindows(threadId, callback, 0);
  } finally {
    koffi.unregister(callback);
  }
}

function spawnWin32DialogWorker(payload: {
  title: string;
  initialPath?: string;
}): ChildProcess {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    AGY_DIALOG_TITLE: payload.title,
    ...(payload.initialPath ? { AGY_DIALOG_INITIAL_PATH: payload.initialPath } : {}),
  };

  const isTsSource = import.meta.url.endsWith('.ts');
  const workerArgs = isTsSource
    ? [
        '--experimental-strip-types',
        fileURLToPath(new URL('./win32-folder-dialog-worker.ts', import.meta.url)),
      ]
    : [fileURLToPath(new URL('./win32-folder-dialog-worker.js', import.meta.url))];

  return spawn(process.execPath, workerArgs, {
    env,
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    windowsHide: true,
  });
}

export interface Win32DialogDriverInternals {
  checkDesktop?: () => Promise<{ interactive: boolean; reason: string }>;
  spawnWorker?: (payload: { title: string; initialPath?: string }) => ChildProcess;
  closeThreadWindows?: (threadId: number) => Promise<void>;
  closeRetryMs?: number;
  timeoutMs?: number;
}

export async function pickWin32Directory(
  opts: { title: string; initialPath?: string; signal?: AbortSignal },
  internals: Win32DialogDriverInternals = {},
): Promise<{ path: string | null; cancelled: boolean }> {
  const signal = opts.signal;
  if (signal?.aborted) {
    throw new AppError('RUNTIME_ERROR', 'Directory picker aborted');
  }

  const checkDesktop = internals.checkDesktop ?? checkWin32InteractiveDesktop;
  const desktop = await checkDesktop();
  if (!desktop.interactive) {
    throw new AppError(
      'RUNTIME_ERROR',
      `Native directory picker is unavailable in a non-interactive desktop session (${desktop.reason})`,
    );
  }

  const spawnWorker = internals.spawnWorker ?? spawnWin32DialogWorker;
  const closeWindows = internals.closeThreadWindows ?? closeWin32ThreadWindows;
  const closeRetryMs = internals.closeRetryMs ?? WIN32_CLOSE_RETRY_MS;
  const timeoutMs = internals.timeoutMs ?? 120_000;

  const worker = spawnWorker({
    title: opts.title,
    ...(opts.initialPath !== undefined ? { initialPath: opts.initialPath } : {}),
  });

  let stderr = '';
  worker.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8');
  });

  let dialogThreadId: number | undefined;
  let closeTimer: ReturnType<typeof setInterval> | undefined;
  let abortedReason: 'aborted' | 'timeout' | undefined;
  let settled = false;

  return new Promise((resolve, reject) => {
    const settle = (outcome: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      if (closeTimer !== undefined) {
        clearInterval(closeTimer);
      }
      signal?.removeEventListener('abort', onAbort);
      worker.unref?.();
      outcome();
    };

    const postClose = () => {
      if (dialogThreadId !== undefined) {
        void closeWindows(dialogThreadId).catch(() => undefined);
      }
    };

    const requestClose = (reason: 'aborted' | 'timeout') => {
      if (abortedReason !== undefined) return;
      abortedReason = reason;
      let attempts = 0;
      closeTimer = setInterval(() => {
        attempts += 1;
        if (attempts > WIN32_CLOSE_MAX_ATTEMPTS) {
          settle(() => {
            killPickerChild(worker);
            reject(
              reason === 'timeout'
                ? new AppError('TIMEOUT', 'Directory picker timed out')
                : new AppError('RUNTIME_ERROR', 'Directory picker aborted'),
            );
          });
          return;
        }
        postClose();
      }, closeRetryMs);
      closeTimer.unref?.();
      postClose();
    };

    const onAbort = () => {
      requestClose('aborted');
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    const hardTimer = setTimeout(() => {
      requestClose('timeout');
    }, timeoutMs);
    hardTimer.unref?.();

    worker.on('message', (raw: unknown) => {
      if (!raw || typeof raw !== 'object' || !('kind' in raw)) return;
      const msg = raw as Win32DialogWorkerMessage;
      if (msg.kind === 'showing') {
        dialogThreadId = msg.threadId;
        if (abortedReason !== undefined || signal?.aborted) {
          postClose();
        }
        return;
      }
      if (msg.kind === 'done') {
        settle(() => {
          if (abortedReason === 'timeout') {
            reject(new AppError('TIMEOUT', 'Directory picker timed out'));
          } else if (abortedReason === 'aborted' || signal?.aborted) {
            reject(new AppError('RUNTIME_ERROR', 'Directory picker aborted'));
          } else {
            const picked = msg.path?.trim() ?? '';
            resolve(picked ? { path: picked, cancelled: false } : { path: null, cancelled: true });
          }
        });
        return;
      }
      if (msg.kind === 'error') {
        settle(() => {
          reject(new AppError('RUNTIME_ERROR', `Win32 folder dialog failed: ${msg.message}`));
        });
      }
    });

    worker.on('error', (err) => {
      settle(() => {
        reject(err);
      });
    });

    worker.on('exit', () => {
      settle(() => {
        if (abortedReason === 'timeout') {
          reject(new AppError('TIMEOUT', 'Directory picker timed out'));
          return;
        }
        if (abortedReason === 'aborted' || signal?.aborted) {
          reject(new AppError('RUNTIME_ERROR', 'Directory picker aborted'));
          return;
        }
        const detail = stderr.trim();
        reject(
          new AppError(
            'RUNTIME_ERROR',
            `Win32 folder dialog worker exited before reporting a result${detail ? `: ${detail}` : ''}`,
          ),
        );
      });
    });
  });
}

export async function runDefaultPickDirectory(
  opts?: { initialPath?: string; title?: string },
  runtimeOpts?: { signal?: AbortSignal },
): Promise<{ path: string | null; cancelled: boolean }> {
  const initialDir = await resolveValidInitialDir(opts?.initialPath);
  const title = opts?.title?.trim() || '选择文件夹';
  const signal = runtimeOpts?.signal;

  if (process.platform === 'win32') {
    return pickWin32Directory({
      title,
      ...(initialDir !== undefined ? { initialPath: initialDir } : {}),
      ...(signal !== undefined ? { signal } : {}),
    });
  }

  if (process.platform === 'darwin') {
    const args = [
      '-l',
      'JavaScript',
      '-e',
      MAC_NSOPENPANEL_JXA,
      title,
      ...(initialDir ? [initialDir] : []),
    ];
    const res = await runPickerProcess('osascript', args, signal ? { signal } : undefined);
    if (res.exitCode !== 0) {
      if (res.stderr.includes('-128') || res.stderr.toLowerCase().includes('cancel')) {
        return { path: null, cancelled: true };
      }
      throw new AppError(
        'RUNTIME_ERROR',
        `Directory picker failed: ${res.stderr.trim() || `exit code ${res.exitCode}`}`,
      );
    }
    const rawPicked = res.stdout.replace(/[\r\n]+$/, '').trim();
    if (!rawPicked) {
      return { path: null, cancelled: true };
    }
    const picked = rawPicked.replace(/\/+$/, '') || '/';
    return { path: picked, cancelled: false };
  }

  // Linux fallback: zenity -> kdialog
  try {
    const zArgs = ['--file-selection', '--directory', `--title=${title}`];
    if (initialDir) zArgs.push(`--filename=${initialDir}/`);
    const res = await runPickerProcess('zenity', zArgs, signal ? { signal } : undefined);
    if (res.exitCode === 1 || res.exitCode === 5) {
      return { path: null, cancelled: true };
    }
    if (res.exitCode === 0) {
      const picked = res.stdout.trim();
      return picked ? { path: picked, cancelled: false } : { path: null, cancelled: true };
    }
  } catch (err) {
    if (signal?.aborted) {
      throw err;
    }
    if (!isErrnoException(err) || err.code !== 'ENOENT') {
      throw err;
    }
  }

  const kArgs = ['--getexistingdirectory', initialDir ?? os.homedir(), '--title', title];
  const kRes = await runPickerProcess('kdialog', kArgs, signal ? { signal } : undefined);
  if (kRes.exitCode === 1) {
    return { path: null, cancelled: true };
  }
  if (kRes.exitCode !== 0) {
    throw new AppError(
      'RUNTIME_ERROR',
      `Directory picker failed: ${kRes.stderr.trim() || `exit code ${kRes.exitCode}`}`,
    );
  }
  const picked = kRes.stdout.trim();
  return picked ? { path: picked, cancelled: false } : { path: null, cancelled: true };
}

export const defaultPickDirectory: PickDirectoryFn = (opts) => runDefaultPickDirectory(opts);
