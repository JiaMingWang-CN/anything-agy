import { FileText, Folder, Sparkles } from 'lucide-react';
import type { SlashCommandItem, WorkspaceContextEntry } from '@anything-agy/protocol';

interface SlashAutocompleteProps {
  items: SlashCommandItem[];
  activeIndex: number;
  loading?: boolean;
  onSelect: (item: SlashCommandItem) => void;
  onHoverIndex: (idx: number) => void;
}

interface MentionAutocompleteProps {
  items: WorkspaceContextEntry[];
  activeIndex: number;
  loading?: boolean;
  onSelect: (entry: WorkspaceContextEntry) => void;
  onHoverIndex: (idx: number) => void;
}

function getSourceBadgeClass(source: SlashCommandItem['source']): string {
  switch (source) {
    case 'workspace':
      return 'bg-[#EFF6FF] text-[#1D4ED8]';
    case 'profile':
      return 'bg-[#ECFDF5] text-[#047857]';
    case 'plugin':
      return 'bg-[#F5F3FF] text-[#6D28D9]';
    case 'acp':
      return 'bg-[#FFFBEB] text-[#B45309]';
    default:
      return 'bg-[#F3F4F6] text-[#4B5563]';
  }
}

export function SlashAutocomplete({
  items,
  activeIndex,
  loading,
  onSelect,
  onHoverIndex,
}: SlashAutocompleteProps) {
  return (
    <div
      role="listbox"
      aria-label="技能与命令自动补全"
      data-testid="slash-autocomplete"
      className="agy-popover absolute right-0 bottom-full left-0 z-40 mb-2 overflow-hidden rounded-2xl border border-[#E5E7EB] bg-white shadow-[0_12px_32px_rgba(15,23,42,0.12)]"
    >
      <div className="flex items-center justify-between border-b border-[#EAECEF] bg-[#F9FAFB] px-3 py-1.5 text-[11px] text-[#6B7280]">
        <span className="flex items-center gap-1.5 font-medium">
          <Sparkles className="h-3 w-3" />
          技能与斜杠命令
        </span>
        <span className="text-[10px] text-[#9CA3AF]">↑↓ 选择 · Enter / Tab 插入 · Esc 关闭</span>
      </div>

      <div className="max-h-60 overflow-y-auto p-1.5">
        {loading && items.length === 0 ? (
          <div className="px-3 py-3 text-center text-xs text-[#9CA3AF]">正在加载可用技能...</div>
        ) : items.length === 0 ? (
          <div className="px-3 py-3 text-center text-xs text-[#9CA3AF]">未找到匹配的技能或命令</div>
        ) : (
          items.map((item, idx) => {
            const selected = idx === activeIndex;
            const sourceLabel = item.sourceLabel || item.source;
            return (
              <button
                key={`${item.source}:${item.name}`}
                type="button"
                role="option"
                aria-selected={selected}
                onMouseEnter={() => onHoverIndex(idx)}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => onSelect(item)}
                className={`flex w-full items-start justify-between gap-3 rounded-xl px-2.5 py-2 text-left text-xs transition ${
                  selected ? 'bg-[#F3F4F6] text-[#111827]' : 'text-[#374151] hover:bg-[#F9FAFB]'
                }`}
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span className="font-mono font-semibold text-[#111827]">/{item.name}</span>
                    {item.inputHint && (
                      <span className="truncate font-mono text-[11px] text-[#9CA3AF]">
                        {item.inputHint}
                      </span>
                    )}
                  </div>
                  {item.description && (
                    <div className="mt-0.5 truncate text-[11px] text-[#6B7280]">
                      {item.description}
                    </div>
                  )}
                </div>
                <span
                  className={`mt-0.5 shrink-0 rounded-md px-1.5 py-0.5 text-[10px] font-medium ${getSourceBadgeClass(
                    item.source,
                  )}`}
                >
                  {sourceLabel}
                </span>
              </button>
            );
          })
        )}
      </div>
    </div>
  );
}

export function MentionAutocomplete({
  items,
  activeIndex,
  loading,
  onSelect,
  onHoverIndex,
}: MentionAutocompleteProps) {
  return (
    <div
      role="listbox"
      aria-label="文件与目录自动补全"
      data-testid="mention-autocomplete"
      className="agy-popover absolute right-0 bottom-full left-0 z-40 mb-2 overflow-hidden rounded-2xl border border-[#E5E7EB] bg-white shadow-[0_12px_32px_rgba(15,23,42,0.12)]"
    >
      <div className="flex items-center justify-between border-b border-[#EAECEF] bg-[#F9FAFB] px-3 py-1.5 text-[11px] text-[#6B7280]">
        <span className="font-medium">@ 引用工作区文件与目录</span>
        <span className="text-[10px] text-[#9CA3AF]">↑↓ 选择 · Enter / Tab 插入 · Esc 关闭</span>
      </div>

      <div className="max-h-60 overflow-y-auto p-1.5">
        {loading && items.length === 0 ? (
          <div className="px-3 py-3 text-center text-xs text-[#9CA3AF]">正在搜索工作区...</div>
        ) : items.length === 0 ? (
          <div className="px-3 py-3 text-center text-xs text-[#9CA3AF]">未找到匹配文件或目录</div>
        ) : (
          items.map((entry, idx) => {
            const selected = idx === activeIndex;
            return (
              <button
                key={`${entry.kind}:${entry.path}`}
                type="button"
                role="option"
                aria-selected={selected}
                onMouseEnter={() => onHoverIndex(idx)}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => onSelect(entry)}
                className={`flex w-full items-center gap-2.5 rounded-xl px-2.5 py-1.5 text-left text-xs transition ${
                  selected ? 'bg-[#F3F4F6] text-[#111827]' : 'text-[#374151] hover:bg-[#F9FAFB]'
                }`}
              >
                {entry.kind === 'directory' ? (
                  <Folder className="h-3.5 w-3.5 shrink-0 text-[#6B7280]" />
                ) : (
                  <FileText className="h-3.5 w-3.5 shrink-0 text-[#6B7280]" />
                )}
                <div className="min-w-0 flex-1">
                  <div className="truncate font-medium text-[#111827]">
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
            );
          })
        )}
      </div>
    </div>
  );
}
