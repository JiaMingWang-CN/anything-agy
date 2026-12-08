import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type FormEvent,
  type KeyboardEvent,
} from 'react';
import { ArrowUp, Info, RefreshCw, Shield, Square, X } from 'lucide-react';
import {
  ALLOWED_IMAGE_MIME_TYPES,
  type NormalizedSessionEvent,
  type PromptImage,
  type SessionRecord,
  type SlashCommandItem,
  type ThoughtLevel,
  type WorkspaceContextEntry,
} from '@anything-agy/protocol';
import { useWorkbenchClient, useWorkbenchStore } from '../store/workbench-store';
import { AddContextPopover } from './AddContextPopover';
import { MentionAutocomplete, SlashAutocomplete } from './ComposerAutocomplete';
import { ContextWindowPopover } from './ContextWindowPopover';
import { CustomSelect } from './ui/CustomSelect';

const EMPTY_EVENTS: NormalizedSessionEvent[] = [];
const MAX_ATTACHED_IMAGES = 8;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const ALLOWED_MIME_SET = new Set<string>(ALLOWED_IMAGE_MIME_TYPES);

interface AttachedImageItem {
  id: string;
  name: string;
  mimeType: PromptImage['mimeType'];
  data: string;
  previewUrl: string;
}

interface PromptComposerProps {
  session: SessionRecord;
}

interface ActiveTrigger {
  mode: 'slash' | 'mention';
  start: number;
  end: number;
  query: string;
}

const THOUGHT_OPTIONS: Array<{ value: ThoughtLevel; label: string }> = [
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' },
  { value: 'xhigh', label: 'XHigh' },
  { value: 'max', label: 'Max' },
];

const DEFAULT_MODES: Array<{ value: string; label: string }> = [
  { value: 'auto', label: 'Turbo (auto)' },
  { value: 'default', label: 'Default' },
  { value: 'accept-edits', label: 'Accept Edits' },
  { value: 'plan', label: 'Plan' },
];

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function extractAcpCommandsFromEvents(events: NormalizedSessionEvent[]): SlashCommandItem[] {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i];
    if (!ev || ev.eventType !== 'available_commands_update' || !isPlainObject(ev.payload)) {
      continue;
    }
    const rawCommands = Array.isArray(ev.payload.availableCommands)
      ? ev.payload.availableCommands
      : Array.isArray(ev.payload.commands)
        ? ev.payload.commands
        : [];
    const list: SlashCommandItem[] = [];
    for (const raw of rawCommands) {
      if (!isPlainObject(raw)) continue;
      const name = typeof raw.name === 'string' ? raw.name.trim().replace(/^\/+/, '') : '';
      if (!name) continue;
      const description = typeof raw.description === 'string' ? raw.description.trim() : '';
      const inputHint =
        isPlainObject(raw.input) && typeof raw.input.hint === 'string'
          ? raw.input.hint.trim() || undefined
          : undefined;
      list.push({
        name,
        description,
        source: 'acp',
        sourceLabel: 'ACP',
        ...(inputHint !== undefined ? { inputHint } : {}),
      });
    }
    return list;
  }
  return [];
}

function mergeCommands(
  baseCommands: SlashCommandItem[],
  acpCommands: SlashCommandItem[],
): SlashCommandItem[] {
  const byKey = new Map<string, SlashCommandItem>();
  const rank = (src: SlashCommandItem['source']): number => {
    switch (src) {
      case 'workspace':
        return 0;
      case 'profile':
        return 1;
      case 'plugin':
        return 2;
      case 'acp':
        return 3;
      default:
        return 4;
    }
  };

  for (const item of [...baseCommands, ...acpCommands]) {
    const key = item.name.toLowerCase();
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, { ...item });
      continue;
    }
    if (rank(item.source) < rank(existing.source)) {
      byKey.set(key, {
        ...item,
        description: item.description || existing.description,
        inputHint: item.inputHint ?? existing.inputHint,
      });
    } else {
      if (!existing.description && item.description) {
        existing.description = item.description;
      }
      if (!existing.inputHint && item.inputHint) {
        existing.inputHint = item.inputHint;
      }
    }
  }

  return Array.from(byKey.values()).sort((a, b) => a.name.localeCompare(b.name));
}

function detectTrigger(text: string, cursorPos: number): ActiveTrigger | null {
  const safeCursor = Math.max(0, Math.min(cursorPos, text.length));
  const before = text.slice(0, safeCursor);

  const slashMatch = /(?:^|\s)(\/([^\s]*))$/.exec(before);
  if (slashMatch && slashMatch[1] !== undefined) {
    const token = slashMatch[1];
    return {
      mode: 'slash',
      start: before.length - token.length,
      end: safeCursor,
      query: slashMatch[2] ?? '',
    };
  }

  const mentionMatch = /(?:^|\s)(@([^\s]*))$/.exec(before);
  if (mentionMatch && mentionMatch[1] !== undefined) {
    const token = mentionMatch[1];
    return {
      mode: 'mention',
      start: before.length - token.length,
      end: safeCursor,
      query: mentionMatch[2] ?? '',
    };
  }

  return null;
}

function readFileAsBase64Image(file: File): Promise<AttachedImageItem> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const commaIdx = result.indexOf(',');
      if (commaIdx === -1) {
        reject(new Error(`无法读取图片文件 "${file.name}"`));
        return;
      }
      const data = result.slice(commaIdx + 1);
      resolve({
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        name: file.name || 'image.png',
        mimeType: file.type as PromptImage['mimeType'],
        data,
        previewUrl: result,
      });
    };
    reader.onerror = () => {
      reject(new Error(`读取图片文件 "${file.name}" 失败`));
    };
    reader.readAsDataURL(file);
  });
}

export function PromptComposer({ session }: PromptComposerProps) {
  const client = useWorkbenchClient();
  const modelsByProfile = useWorkbenchStore((s) => s.modelsByProfile);
  const fetchModels = useWorkbenchStore((s) => s.fetchModels);
  const updateSessionConfig = useWorkbenchStore((s) => s.updateSessionConfig);
  const sendPrompt = useWorkbenchStore((s) => s.sendPrompt);
  const cancelSession = useWorkbenchStore((s) => s.cancelSession);
  const messagesBySession = useWorkbenchStore((s) => s.messagesBySession);
  const sessionEvents = messagesBySession[session.id] ?? EMPTY_EVENTS;

  const [text, setText] = useState('');
  const [cursorPos, setCursorPos] = useState(0);
  const [attachedImages, setAttachedImages] = useState<AttachedImageItem[]>([]);
  const [isDraggingOver, setIsDraggingOver] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [busyConfig, setBusyConfig] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [customModelInput, setCustomModelInput] = useState(session.modelId ?? '');

  const [baseCommands, setBaseCommands] = useState<SlashCommandItem[]>([]);
  const [loadingCommands, setLoadingCommands] = useState(false);
  const [mentionEntries, setMentionEntries] = useState<WorkspaceContextEntry[]>([]);
  const [loadingMentions, setLoadingMentions] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [dismissedTriggerStart, setDismissedTriggerStart] = useState<number | null>(null);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const pendingCursorRef = useRef<number | null>(null);

  useEffect(() => {
    setCustomModelInput(session.modelId ?? '');
    setError(null);
    setAttachedImages([]);
    setDismissedTriggerStart(null);
    setActiveIndex(0);
  }, [session.id, session.modelId]);

  useEffect(() => {
    let cancelled = false;
    setLoadingCommands(true);
    void client
      .listSessionCommands(session.id)
      .then((cmds) => {
        if (!cancelled) {
          setBaseCommands(cmds);
          setLoadingCommands(false);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setBaseCommands([]);
          setLoadingCommands(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [session.id, session.profileId, client]);

  useEffect(() => {
    if (pendingCursorRef.current !== null && textareaRef.current) {
      const pos = pendingCursorRef.current;
      pendingCursorRef.current = null;
      textareaRef.current.focus();
      textareaRef.current.setSelectionRange(pos, pos);
      setCursorPos(pos);
    }
  }, [text]);

  const acpCommands = useMemo(() => extractAcpCommandsFromEvents(sessionEvents), [sessionEvents]);
  const allSlashCommands = useMemo(
    () => mergeCommands(baseCommands, acpCommands),
    [baseCommands, acpCommands],
  );

  const activeTrigger = useMemo(() => {
    const detected = detectTrigger(text, cursorPos);
    if (!detected) return null;
    if (dismissedTriggerStart !== null && dismissedTriggerStart === detected.start) {
      return null;
    }
    return detected;
  }, [text, cursorPos, dismissedTriggerStart]);

  useEffect(() => {
    if (dismissedTriggerStart !== null) {
      const raw = detectTrigger(text, cursorPos);
      if (!raw || raw.start !== dismissedTriggerStart) {
        setDismissedTriggerStart(null);
      }
    }
  }, [text, cursorPos, dismissedTriggerStart]);

  const filteredSlashCommands = useMemo(() => {
    if (!activeTrigger || activeTrigger.mode !== 'slash') return [];
    const q = activeTrigger.query.trim().toLowerCase();
    if (!q) return allSlashCommands.slice(0, 20);
    return allSlashCommands
      .filter(
        (item) =>
          item.name.toLowerCase().includes(q) || item.description.toLowerCase().includes(q),
      )
      .sort((a, b) => {
        const aStarts = a.name.toLowerCase().startsWith(q) ? 0 : 1;
        const bStarts = b.name.toLowerCase().startsWith(q) ? 0 : 1;
        return aStarts - bStarts || a.name.localeCompare(b.name);
      })
      .slice(0, 20);
  }, [activeTrigger, allSlashCommands]);

  const activeMentionQuery = activeTrigger?.mode === 'mention' ? activeTrigger.query : null;

  useEffect(() => {
    if (activeMentionQuery === null) {
      setMentionEntries([]);
      setLoadingMentions(false);
      return;
    }
    let cancelled = false;
    setLoadingMentions(true);
    const timer = setTimeout(() => {
      void client
        .listSessionContextFiles(session.id, {
          ...(activeMentionQuery.trim() ? { query: activeMentionQuery.trim() } : {}),
          kind: 'all',
          limit: 25,
        })
        .then((res) => {
          if (!cancelled) {
            setMentionEntries(res);
            setLoadingMentions(false);
          }
        })
        .catch(() => {
          if (!cancelled) {
            setMentionEntries([]);
            setLoadingMentions(false);
          }
        });
    }, 120);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [activeMentionQuery, session.id, client]);

  useEffect(() => {
    setActiveIndex(0);
  }, [activeTrigger?.mode, activeTrigger?.query]);

  const isActiveTurn = session.status === 'running' || session.status === 'waiting_approval';
  const isRecoverableState = session.status === 'closed' || session.status === 'error';
  const canSend =
    !isActiveTurn && !submitting && (text.trim().length > 0 || attachedImages.length > 0);

  const discovery = modelsByProfile[session.profileId];
  const modelConfigOpt = discovery?.configOptions.find((c) => c.id === 'model');
  const rawModelOptions =
    modelConfigOpt && modelConfigOpt.options.length > 0
      ? modelConfigOpt.options.map((o) => ({ value: o.value, label: o.name }))
      : (discovery?.models ?? []).map((m) => ({ value: m.modelId, label: m.name }));

  const modelOptions = [...rawModelOptions];
  if (
    session.modelId &&
    modelOptions.length > 0 &&
    !modelOptions.some((o) => o.value === session.modelId)
  ) {
    modelOptions.unshift({ value: session.modelId, label: session.modelId });
  }

  const thoughtConfigOpt = discovery?.configOptions.find((c) => c.id === 'thought_level');
  const thoughtOptions =
    thoughtConfigOpt && thoughtConfigOpt.options.length > 0
      ? thoughtConfigOpt.options.map((o) => ({ value: o.value, label: o.name }))
      : THOUGHT_OPTIONS;

  const modeConfigOpt = discovery?.configOptions.find((c) => c.id === 'mode');
  const discoveredModes =
    modeConfigOpt && modeConfigOpt.options.length > 0
      ? modeConfigOpt.options.map((o) => ({
          value: o.value,
          label: o.value === 'auto' ? 'Turbo (auto)' : o.name,
        }))
      : (discovery?.modes ?? []).map((m) => ({
          value: m.id,
          label: m.id === 'auto' ? 'Turbo (auto)' : m.name,
        }));

  const modeOptions = [...DEFAULT_MODES];
  for (const m of discoveredModes) {
    if (!modeOptions.some((d) => d.value === m.value)) {
      modeOptions.push(m);
    }
  }
  if (session.mode && !modeOptions.some((m) => m.value === session.mode)) {
    modeOptions.push({ value: session.mode, label: session.mode });
  }

  const handleConfigChange = async (
    patch: { modelId?: string; thoughtLevel?: ThoughtLevel; mode?: string },
  ) => {
    setError(null);
    setBusyConfig(true);
    try {
      await updateSessionConfig(session.id, patch);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyConfig(false);
    }
  };

  const addImageFiles = useCallback(
    async (files: File[]) => {
      if (files.length === 0) return;
      setError(null);
      const remainingSlots = MAX_ATTACHED_IMAGES - attachedImages.length;
      if (remainingSlots <= 0) {
        setError(`单条消息最多附加 ${MAX_ATTACHED_IMAGES} 张图片`);
        return;
      }

      const validFiles: File[] = [];
      for (const file of files) {
        if (!ALLOWED_MIME_SET.has(file.type)) {
          setError(`不支持的图片格式（${file.type || file.name}），仅支持 PNG/JPEG/WEBP/GIF`);
          continue;
        }
        if (file.size > MAX_IMAGE_BYTES) {
          setError(`图片「${file.name}」超过 10MB 上限`);
          continue;
        }
        validFiles.push(file);
      }

      const toRead = validFiles.slice(0, remainingSlots);
      if (validFiles.length > remainingSlots) {
        setError(`单条消息最多附加 ${MAX_ATTACHED_IMAGES} 张图片，已截取前 ${remainingSlots} 张`);
      }
      if (toRead.length === 0) return;

      try {
        const readItems = await Promise.all(toRead.map(readFileAsBase64Image));
        setAttachedImages((prev) => [...prev, ...readItems].slice(0, MAX_ATTACHED_IMAGES));
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    },
    [attachedImages.length],
  );

  const insertTextAtCursor = useCallback(
    (snippet: string, replaceRange?: { start: number; end: number }) => {
      const start = replaceRange
        ? replaceRange.start
        : (textareaRef.current?.selectionStart ?? text.length);
      const end = replaceRange
        ? replaceRange.end
        : (textareaRef.current?.selectionEnd ?? text.length);
      const before = text.slice(0, start);
      const after = text.slice(end);
      const needsLeadingSpace =
        !replaceRange && before.length > 0 && !/\s$/.test(before);
      const prefix = needsLeadingSpace ? ' ' : '';
      const nextText = `${before}${prefix}${snippet}${after}`;
      const nextPos = before.length + prefix.length + snippet.length;
      pendingCursorRef.current = nextPos;
      setDismissedTriggerStart(null);
      setText(nextText);
    },
    [text],
  );

  const handleSelectSlashCommand = useCallback(
    (item: SlashCommandItem) => {
      if (activeTrigger && activeTrigger.mode === 'slash') {
        insertTextAtCursor(`/${item.name} `, {
          start: activeTrigger.start,
          end: activeTrigger.end,
        });
      } else {
        insertTextAtCursor(`/${item.name} `);
      }
    },
    [activeTrigger, insertTextAtCursor],
  );

  const handleSelectMentionEntry = useCallback(
    (entry: WorkspaceContextEntry) => {
      const mentionToken = `@${entry.relativePath}${entry.kind === 'directory' ? '/' : ''} `;
      if (activeTrigger && activeTrigger.mode === 'mention') {
        insertTextAtCursor(mentionToken, {
          start: activeTrigger.start,
          end: activeTrigger.end,
        });
      } else {
        insertTextAtCursor(mentionToken);
      }
    },
    [activeTrigger, insertTextAtCursor],
  );

  const submitPrompt = async () => {
    const trimmed = text.trim();
    if ((!trimmed && attachedImages.length === 0) || isActiveTurn || submitting) {
      return;
    }
    setError(null);
    setSubmitting(true);
    try {
      const imagesPayload: PromptImage[] | undefined =
        attachedImages.length > 0
          ? attachedImages.map((img) => ({
              mimeType: img.mimeType,
              data: img.data,
              name: img.name,
            }))
          : undefined;
      await sendPrompt(session.id, {
        text: trimmed,
        ...(imagesPayload ? { images: imagesPayload } : {}),
      });
      setText('');
      setCursorPos(0);
      setAttachedImages([]);
      setDismissedTriggerStart(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    void submitPrompt();
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      void submitPrompt();
      return;
    }

    if (activeTrigger) {
      const count =
        activeTrigger.mode === 'slash'
          ? filteredSlashCommands.length
          : mentionEntries.length;

      if (e.key === 'Escape') {
        e.preventDefault();
        setDismissedTriggerStart(activeTrigger.start);
        return;
      }

      if (count > 0) {
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          setActiveIndex((prev) => (prev + 1) % count);
          return;
        }
        if (e.key === 'ArrowUp') {
          e.preventDefault();
          setActiveIndex((prev) => (prev - 1 + count) % count);
          return;
        }
        if (e.key === 'Enter' || e.key === 'Tab') {
          e.preventDefault();
          if (activeTrigger.mode === 'slash') {
            const chosen = filteredSlashCommands[activeIndex] ?? filteredSlashCommands[0];
            if (chosen) handleSelectSlashCommand(chosen);
          } else {
            const chosen = mentionEntries[activeIndex] ?? mentionEntries[0];
            if (chosen) handleSelectMentionEntry(chosen);
          }
          return;
        }
      }
    }
  };

  const handlePaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const items = Array.from(e.clipboardData?.items ?? []);
    const imageFiles: File[] = [];
    for (const item of items) {
      if (item.kind === 'file' && item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (file) imageFiles.push(file);
      }
    }
    if (imageFiles.length > 0) {
      e.preventDefault();
      void addImageFiles(imageFiles);
    }
  };

  const handleDragOver = (e: DragEvent<HTMLDivElement>) => {
    if (e.dataTransfer?.types?.includes('Files')) {
      e.preventDefault();
      setIsDraggingOver(true);
    }
  };

  const handleDragLeave = (e: DragEvent<HTMLDivElement>) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
      setIsDraggingOver(false);
    }
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    setIsDraggingOver(false);
    const files = Array.from(e.dataTransfer?.files ?? []).filter((f) =>
      f.type.startsWith('image/'),
    );
    if (files.length > 0) {
      e.preventDefault();
      void addImageFiles(files);
    }
  };

  const handleCancel = async () => {
    setError(null);
    try {
      await cancelSession(session.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="shrink-0 bg-linear-to-t from-white via-white/95 to-transparent px-5 pt-2 pb-5 sm:px-8">
      <form onSubmit={handleSubmit} className="relative mx-auto max-w-[1040px] space-y-2">
        {isRecoverableState && (
          <div className="flex items-center gap-1.5 px-2 text-[11px] text-[#4B5563]">
            <Info className="h-3.5 w-3.5 shrink-0 text-[#6B7280]" />
            <span>
              当前会话处于 {session.status} 状态，发送新消息将自动通过 session/load 恢复会话上下文。
            </span>
          </div>
        )}

        {error && (
          <div className="rounded-xl border border-[#FECACA] bg-[#FEF2F2] px-3 py-1.5 text-xs text-[#B91C1C]">
            {error}
          </div>
        )}

        {/* Hidden local image upload input */}
        <input
          ref={fileInputRef}
          type="file"
          accept={ALLOWED_IMAGE_MIME_TYPES.join(',')}
          multiple
          data-testid="image-upload-input"
          className="hidden"
          onChange={(e) => {
            const files = Array.from(e.target.files ?? []);
            if (files.length > 0) {
              void addImageFiles(files);
            }
            e.target.value = '';
          }}
        />

        {/* Antigravity Desktop Floating Composer Card */}
        <div
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
          className={`relative rounded-[22px] border bg-white px-4 pt-3 pb-2.5 shadow-[0_2px_16px_rgba(0,0,0,0.06)] transition focus-within:border-[#D1D5DB] focus-within:shadow-[0_4px_20px_rgba(0,0,0,0.08)] ${
            isDraggingOver
              ? 'border-[#111827] ring-2 ring-[#111827]/10'
              : 'border-[#E5E7EB]'
          }`}
        >
          {/* Floating / and @ autocomplete popovers */}
          {activeTrigger?.mode === 'slash' && (
            <SlashAutocomplete
              items={filteredSlashCommands}
              activeIndex={activeIndex}
              loading={loadingCommands}
              onSelect={handleSelectSlashCommand}
              onHoverIndex={setActiveIndex}
            />
          )}

          {activeTrigger?.mode === 'mention' && (
            <MentionAutocomplete
              items={mentionEntries}
              activeIndex={activeIndex}
              loading={loadingMentions}
              onSelect={handleSelectMentionEntry}
              onHoverIndex={setActiveIndex}
            />
          )}

          {/* Attached Image Previews */}
          {attachedImages.length > 0 && (
            <div
              data-testid="composer-image-previews"
              className="mb-2.5 flex flex-wrap gap-2"
            >
              {attachedImages.map((img) => (
                <div
                  key={img.id}
                  className="group relative h-16 w-16 overflow-hidden rounded-xl border border-[#E5E7EB] bg-[#F9FAFB]"
                  title={img.name}
                >
                  <img
                    src={img.previewUrl}
                    alt={img.name}
                    className="h-full w-full object-cover"
                  />
                  <button
                    type="button"
                    aria-label={`移除图片 ${img.name}`}
                    onClick={() =>
                      setAttachedImages((prev) => prev.filter((item) => item.id !== img.id))
                    }
                    className="absolute top-1 right-1 flex h-4 w-4 items-center justify-center rounded-full bg-[#111827]/80 text-white opacity-90 transition hover:bg-[#111827]"
                  >
                    <X className="h-2.5 w-2.5" />
                  </button>
                </div>
              ))}
            </div>
          )}

          <textarea
            ref={textareaRef}
            rows={2}
            value={text}
            onChange={(e) => {
              setText(e.target.value);
              setCursorPos(e.target.selectionStart ?? e.target.value.length);
            }}
            onClick={(e) => {
              setCursorPos(e.currentTarget.selectionStart ?? e.currentTarget.value.length);
            }}
            onKeyUp={(e) => {
              setCursorPos(e.currentTarget.selectionStart ?? e.currentTarget.value.length);
            }}
            onKeyDown={handleKeyDown}
            onPaste={handlePaste}
            placeholder="Ask anything... 输入 @ 引用文件，/ 调用技能，Ctrl+Enter 发送"
            className="min-h-[52px] w-full resize-none bg-transparent text-[14px] leading-relaxed text-[#1F2328] placeholder:text-[#9CA3AF] focus:outline-none"
          />

          <div className="mt-2 flex flex-wrap items-center justify-between gap-2 pt-1">
            {/* Left controls: Add Context (+), Model, Thought */}
            <div className="flex flex-wrap items-center gap-1">
              <AddContextPopover
                sessionId={session.id}
                disabled={submitting}
                onPickEntry={(entry) => {
                  const snippet = `@${entry.relativePath}${entry.kind === 'directory' ? '/' : ''} `;
                  insertTextAtCursor(snippet);
                }}
                onTriggerImageUpload={() => fileInputRef.current?.click()}
                onInsertTrigger={(char) => insertTextAtCursor(char)}
              />

              {modelOptions.length > 0 ? (
                <CustomSelect
                  ariaLabel="Model"
                  variant="ghost"
                  placement="top"
                  value={session.modelId ?? ''}
                  placeholder="Model"
                  disabled={busyConfig}
                  options={modelOptions}
                  onChange={(val) => {
                    if (val) void handleConfigChange({ modelId: val });
                  }}
                />
              ) : (
                <div className="flex items-center gap-1">
                  <input
                    type="text"
                    aria-label="Model"
                    value={customModelInput}
                    onChange={(e) => setCustomModelInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        const trimmed = customModelInput.trim();
                        if (trimmed && trimmed !== session.modelId) {
                          void handleConfigChange({ modelId: trimmed });
                        }
                      }
                    }}
                    onBlur={() => {
                      const trimmed = customModelInput.trim();
                      if (trimmed && trimmed !== session.modelId) {
                        void handleConfigChange({ modelId: trimmed });
                      }
                    }}
                    placeholder="模型 ID"
                    className="w-28 rounded-lg border border-[#E5E7EB] bg-[#F9FAFB] px-2 py-1 text-xs text-[#1F2328] placeholder:text-[#9CA3AF] focus:border-[#111827] focus:bg-white focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => void fetchModels(session.profileId, { refresh: true })}
                    title="探测可用模型"
                    aria-label="探测可用模型"
                    className="rounded-lg p-1.5 text-[#6B7280] hover:bg-[#F3F4F6] hover:text-[#111827]"
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                  </button>
                </div>
              )}

              <CustomSelect
                ariaLabel="Thought"
                variant="ghost"
                placement="top"
                value={session.thoughtLevel ?? ''}
                placeholder="Thought"
                disabled={busyConfig}
                options={thoughtOptions}
                onChange={(val) => {
                  if (val) void handleConfigChange({ thoughtLevel: val as ThoughtLevel });
                }}
              />
            </div>

            {/* Right controls: Mode, Context Window, Interrupt, Circular Send */}
            <div className="flex items-center gap-2">
              <CustomSelect
                ariaLabel="Mode"
                variant="ghost"
                placement="top"
                align="right"
                icon={<Shield className="h-3.5 w-3.5" />}
                value={session.mode || 'auto'}
                placeholder="Mode"
                disabled={busyConfig}
                options={modeOptions}
                onChange={(val) => {
                  if (val) void handleConfigChange({ mode: val });
                }}
              />

              <ContextWindowPopover events={sessionEvents} />

              {isActiveTurn && (
                <button
                  type="button"
                  aria-label="中断"
                  onClick={() => void handleCancel()}
                  className="inline-flex h-8 items-center gap-1 rounded-full border border-[#FECACA] bg-[#FEF2F2] px-3 text-xs font-medium text-[#B91C1C] transition hover:bg-[#FEE2E2]"
                >
                  <Square className="h-3 w-3 fill-current" />
                  <span>中断</span>
                </button>
              )}

              <button
                type="submit"
                aria-label="发送"
                disabled={!canSend}
                className="flex h-8 w-8 items-center justify-center rounded-full bg-[#111827] text-white transition hover:bg-[#1F2937] disabled:cursor-not-allowed disabled:bg-[#E5E7EB] disabled:text-[#9CA3AF]"
              >
                <ArrowUp className="h-4 w-4" />
              </button>
            </div>
          </div>
        </div>
      </form>
    </div>
  );
}
