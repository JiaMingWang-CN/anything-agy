import { useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  AtSign,
  FileText,
  Folder,
  Image as ImageIcon,
  Plus,
  Search,
  Slash,
} from 'lucide-react';
import type { WorkspaceContextEntry } from '@anything-agy/protocol';
import { useWorkbenchClient } from '../store/workbench-store';

type AddContextView = 'root' | 'files' | 'folders';

interface AddContextPopoverProps {
  sessionId: string;
  disabled?: boolean;
  onPickEntry: (entry: WorkspaceContextEntry) => void;
  onTriggerImageUpload: () => void;
  onInsertTrigger: (triggerChar: '@' | '/') => void;
}

export function AddContextPopover({
  sessionId,
  disabled,
  onPickEntry,
  onTriggerImageUpload,
  onInsertTrigger,
}: AddContextPopoverProps) {
  const client = useWorkbenchClient();
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<AddContextView>('root');
  const [query, setQuery] = useState('');
  const [entries, setEntries] = useState<WorkspaceContextEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setOpen(false);
    setView('root');
    setQuery('');
  }, [sessionId]);

  useEffect(() => {
    if (!open) return;
    const handleOutside = (ev: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(ev.target as Node)) {
        setOpen(false);
      }
    };
    const handleKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutside);
    document.addEventListener('keydown', handleKey);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      document.removeEventListener('keydown', handleKey);
    };
  }, [open]);

  useEffect(() => {
    if (!open || (view !== 'files' && view !== 'folders')) {
      return;
    }

    let cancelled = false;
    setLoading(true);
    setLoadError(null);

    const timer = setTimeout(
      () => {
        void client
          .listSessionContextFiles(sessionId, {
            ...(query.trim() ? { query: query.trim() } : {}),
            kind: view === 'files' ? 'file' : 'directory',
            limit: 40,
          })
          .then((res) => {
            if (!cancelled) {
              setEntries(res);
              setLoading(false);
            }
          })
          .catch((err) => {
            if (!cancelled) {
              setEntries([]);
              setLoadError(err instanceof Error ? err.message : String(err));
              setLoading(false);
            }
          });
      },
      query.trim() ? 120 : 0,
    );

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [open, view, query, sessionId, client]);

  const handleToggle = () => {
    if (disabled) return;
    setOpen((prev) => {
      const next = !prev;
      if (next) {
        setView('root');
        setQuery('');
      }
      return next;
    });
  };

  return (
    <div ref={rootRef} className="relative inline-flex items-center">
      <button
        type="button"
        disabled={disabled}
        onClick={handleToggle}
        aria-label="Add Context"
        title="Add Context"
        aria-expanded={open}
        aria-haspopup="menu"
        data-testid="add-context-trigger"
        className={`flex h-7 w-7 items-center justify-center rounded-full text-[#6B7280] transition hover:bg-[#F3F4F6] hover:text-[#111827] disabled:cursor-not-allowed disabled:opacity-40 ${
          open ? 'bg-[#F3F4F6] text-[#111827]' : ''
        }`}
      >
        <Plus className="h-4 w-4" />
      </button>

      {open && view === 'root' && (
        <div
          role="menu"
          aria-label="Add Context"
          data-testid="add-context-menu"
          className="agy-popover absolute bottom-full left-0 z-50 mb-2 w-64 rounded-2xl border border-[#E5E7EB] bg-white p-1.5 shadow-[0_12px_32px_rgba(15,23,42,0.12)]"
        >
          <div className="px-2.5 py-1 text-[10px] font-medium tracking-wider text-[#9CA3AF] uppercase">
            Add Context
          </div>

          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setQuery('');
              setView('files');
            }}
            className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-xs text-[#1F2328] transition hover:bg-[#F3F4F6]"
          >
            <FileText className="h-4 w-4 shrink-0 text-[#6B7280]" />
            <div className="min-w-0 flex-1">
              <div className="font-medium">Files</div>
              <div className="text-[11px] text-[#6B7280]">引用工作区文件</div>
            </div>
          </button>

          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setQuery('');
              setView('folders');
            }}
            className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-xs text-[#1F2328] transition hover:bg-[#F3F4F6]"
          >
            <Folder className="h-4 w-4 shrink-0 text-[#6B7280]" />
            <div className="min-w-0 flex-1">
              <div className="font-medium">Folder</div>
              <div className="text-[11px] text-[#6B7280]">引用工作区目录</div>
            </div>
          </button>

          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setOpen(false);
              onTriggerImageUpload();
            }}
            className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-xs text-[#1F2328] transition hover:bg-[#F3F4F6]"
          >
            <ImageIcon className="h-4 w-4 shrink-0 text-[#6B7280]" />
            <div className="min-w-0 flex-1">
              <div className="font-medium">Image</div>
              <div className="text-[11px] text-[#6B7280]">上传本地图片</div>
            </div>
          </button>

          <div className="my-1 border-t border-[#EAECEF]" />

          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setOpen(false);
              onInsertTrigger('@');
            }}
            className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-xs text-[#1F2328] transition hover:bg-[#F3F4F6]"
          >
            <AtSign className="h-4 w-4 shrink-0 text-[#6B7280]" />
            <div className="min-w-0 flex-1">
              <div className="font-medium">@ Mentions</div>
              <div className="text-[11px] text-[#6B7280]">通过 @ 引用文件或目录</div>
            </div>
          </button>

          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setOpen(false);
              onInsertTrigger('/');
            }}
            className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-xs text-[#1F2328] transition hover:bg-[#F3F4F6]"
          >
            <Slash className="h-4 w-4 shrink-0 text-[#6B7280]" />
            <div className="min-w-0 flex-1">
              <div className="font-medium">/ Actions</div>
              <div className="text-[11px] text-[#6B7280]">调用技能或斜杠命令</div>
            </div>
          </button>
        </div>
      )}

      {open && (view === 'files' || view === 'folders') && (
        <div
          role="dialog"
          aria-label={view === 'files' ? '选择工作区文件' : '选择工作区目录'}
          data-testid="add-context-menu"
          className="agy-popover absolute bottom-full left-0 z-50 mb-2 w-80 rounded-2xl border border-[#E5E7EB] bg-white p-2 shadow-[0_12px_32px_rgba(15,23,42,0.12)]"
        >
          <div className="flex items-center gap-1.5 border-b border-[#EAECEF] pb-2">
            <button
              type="button"
              aria-label="返回 Add Context"
              onClick={() => {
                setView('root');
                setQuery('');
              }}
              className="rounded-lg p-1 text-[#6B7280] transition hover:bg-[#F3F4F6] hover:text-[#111827]"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
            </button>
            <div className="relative flex-1">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[#9CA3AF]" />
              <input
                type="text"
                autoFocus
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={view === 'files' ? '搜索工作区文件...' : '搜索工作区目录...'}
                className="w-full rounded-lg border border-[#E5E7EB] bg-[#F9FAFB] py-1 pr-2.5 pl-7 text-xs text-[#1F2328] placeholder:text-[#9CA3AF] focus:border-[#111827] focus:bg-white focus:outline-none"
              />
            </div>
          </div>

          <div className="mt-1.5 max-h-60 space-y-0.5 overflow-y-auto">
            {loading ? (
              <div className="px-2.5 py-3 text-center text-xs text-[#9CA3AF]">加载中...</div>
            ) : loadError ? (
              <div className="px-2.5 py-2 text-xs text-[#DC2626]">{loadError}</div>
            ) : entries.length === 0 ? (
              <div className="px-2.5 py-3 text-center text-xs text-[#9CA3AF]">
                {view === 'files' ? '未找到匹配文件' : '未找到匹配目录'}
              </div>
            ) : (
              entries.map((entry) => (
                <button
                  key={`${entry.kind}:${entry.path}`}
                  type="button"
                  onClick={() => {
                    onPickEntry(entry);
                    setOpen(false);
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition hover:bg-[#F3F4F6]"
                >
                  {entry.kind === 'directory' ? (
                    <Folder className="h-3.5 w-3.5 shrink-0 text-[#6B7280]" />
                  ) : (
                    <FileText className="h-3.5 w-3.5 shrink-0 text-[#6B7280]" />
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-medium text-[#1F2328]">
                      {entry.name}
                      {entry.kind === 'directory' ? '/' : ''}
                    </div>
                    <div className="truncate font-mono text-[10px] text-[#9CA3AF]">
                      {entry.rootLabel
                        ? `[${entry.rootLabel}] ${entry.relativePath}`
                        : entry.relativePath}
                    </div>
                  </div>
                </button>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
}
