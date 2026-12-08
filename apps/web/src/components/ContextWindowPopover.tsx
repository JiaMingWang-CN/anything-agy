import { useEffect, useMemo, useRef, useState } from 'react';
import type { NormalizedSessionEvent } from '@anything-agy/protocol';

export interface ContextWindowStats {
  usedTokens: number;
  sizeTokens?: number;
  percentUsed?: number;
  instructionsAndToolsTokens?: number;
  conversationTokens?: number;
  freeTokens?: number;
}

function isRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function readFirstFiniteNumber(
  sources: Record<string, unknown>[],
  keys: string[],
): number | undefined {
  for (const src of sources) {
    for (const key of keys) {
      const val = src[key];
      if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
        return val;
      }
    }
  }
  return undefined;
}

export function formatCompactTokens(tokens: number): string {
  const safe = Math.max(0, tokens);
  if (safe < 1000) {
    return String(Math.round(safe));
  }
  if (safe < 1_000_000) {
    const k = (safe / 1000).toFixed(1).replace(/\.0$/, '');
    return `${k}K`;
  }
  const m = (safe / 1_000_000).toFixed(2).replace(/\.?0+$/, '');
  return `${m}M`;
}

function parseStatsFromSources(sources: Record<string, unknown>[]): ContextWindowStats | null {
  const usedTokens = readFirstFiniteNumber(sources, [
    'used',
    'usedTokens',
    'used_tokens',
    'contextTokens',
    'context_tokens',
    'totalTokens',
    'total_tokens',
    'inputTokens',
    'input_tokens',
  ]);
  if (usedTokens === undefined) {
    return null;
  }

  const sizeTokens = readFirstFiniteNumber(sources, [
    'size',
    'contextWindow',
    'context_window',
    'contextWindowSize',
    'context_window_size',
    'maxTokens',
    'max_tokens',
    'maxContextTokens',
    'max_context_tokens',
    'limit',
  ]);

  let instructionsAndToolsTokens = readFirstFiniteNumber(sources, [
    'instructionsAndToolsTokens',
    'instructions_and_tools_tokens',
    'instructionsAndTools',
  ]);

  if (instructionsAndToolsTokens === undefined) {
    const instructionsVal = readFirstFiniteNumber(sources, [
      'instructionsTokens',
      'instructions_tokens',
      'systemTokens',
      'system_tokens',
    ]);
    const toolsVal = readFirstFiniteNumber(sources, [
      'toolsTokens',
      'tools_tokens',
      'toolTokens',
      'tool_tokens',
    ]);
    if (instructionsVal !== undefined || toolsVal !== undefined) {
      instructionsAndToolsTokens = (instructionsVal ?? 0) + (toolsVal ?? 0);
    }
  }

  let conversationTokens: number | undefined;
  if (instructionsAndToolsTokens !== undefined) {
    instructionsAndToolsTokens = Math.min(usedTokens, Math.max(0, instructionsAndToolsTokens));
    const explicitConversation = readFirstFiniteNumber(sources, [
      'conversationTokens',
      'conversation_tokens',
      'messagesTokens',
      'messages_tokens',
    ]);
    conversationTokens =
      explicitConversation !== undefined
        ? Math.max(0, explicitConversation)
        : Math.max(0, usedTokens - instructionsAndToolsTokens);
  }

  let percentUsed: number | undefined;
  let freeTokens: number | undefined;
  if (sizeTokens !== undefined && sizeTokens > 0) {
    percentUsed = Math.min(100, Math.round((usedTokens / sizeTokens) * 100));
    freeTokens = Math.max(0, sizeTokens - usedTokens);
  }

  return {
    usedTokens,
    ...(sizeTokens !== undefined ? { sizeTokens } : {}),
    ...(percentUsed !== undefined ? { percentUsed } : {}),
    ...(instructionsAndToolsTokens !== undefined ? { instructionsAndToolsTokens } : {}),
    ...(conversationTokens !== undefined ? { conversationTokens } : {}),
    ...(freeTokens !== undefined ? { freeTokens } : {}),
  };
}

function collectCandidateSources(payload: Record<string, unknown>): Record<string, unknown>[] {
  const candidates: Record<string, unknown>[] = [payload];
  for (const key of ['usage', 'contextWindow', 'breakdown', '_meta']) {
    const nested = payload[key];
    if (isRecord(nested)) {
      candidates.push(nested);
    }
  }
  return candidates;
}

export function extractContextWindowStats(
  events: NormalizedSessionEvent[],
): ContextWindowStats | null {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i];
    if (!ev || ev.eventType !== 'usage_update' || !isRecord(ev.payload)) continue;
    const stats = parseStatsFromSources(collectCandidateSources(ev.payload));
    if (stats) return stats;
  }

  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i];
    if (!ev || ev.eventType !== 'turn_completed' || !isRecord(ev.payload)) continue;
    if (!isRecord(ev.payload.usage)) continue;
    const stats = parseStatsFromSources(collectCandidateSources(ev.payload.usage));
    if (stats) return stats;
  }

  return null;
}

export function ContextWindowPopover({ events }: { events: NormalizedSessionEvent[] }) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);

  const stats = useMemo(() => extractContextWindowStats(events), [events]);

  useEffect(() => {
    if (!open) return;

    const handleOutsideClick = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpen(false);
      }
    };

    document.addEventListener('mousedown', handleOutsideClick);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleOutsideClick);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open]);

  const radius = 7;
  const circumference = 2 * Math.PI * radius;
  const ringRatio =
    stats?.percentUsed !== undefined
      ? Math.max(0, Math.min(1, stats.percentUsed / 100))
      : stats !== null && stats.usedTokens > 0
        ? 0.12
        : 0;
  const strokeDashoffset = circumference * (1 - ringRatio);

  const ringStrokeColor =
    stats?.percentUsed !== undefined && stats.percentUsed >= 90
      ? '#DC2626'
      : stats?.percentUsed !== undefined && stats.percentUsed >= 75
        ? '#D97706'
        : '#4B5563';

  const triggerTitle = stats
    ? stats.sizeTokens !== undefined && stats.percentUsed !== undefined
      ? `Context Window: ${stats.percentUsed}% used (${formatCompactTokens(stats.usedTokens)} / ${formatCompactTokens(stats.sizeTokens)})`
      : `Context Window: ${formatCompactTokens(stats.usedTokens)} tokens used`
    : 'Context Window: 暂无数据';

  const hasWindowSize = stats !== null && stats.sizeTokens !== undefined && stats.sizeTokens > 0;
  const hasBreakdown = stats !== null && stats.instructionsAndToolsTokens !== undefined;

  const instructionsWidthPct =
    hasWindowSize && hasBreakdown && stats.sizeTokens
      ? Math.min(100, ((stats.instructionsAndToolsTokens ?? 0) / stats.sizeTokens) * 100)
      : 0;
  const conversationWidthPct =
    hasWindowSize && hasBreakdown && stats.sizeTokens
      ? Math.min(
          Math.max(0, 100 - instructionsWidthPct),
          ((stats.conversationTokens ?? 0) / stats.sizeTokens) * 100,
        )
      : 0;
  const totalWidthPct =
    hasWindowSize && stats.sizeTokens
      ? Math.min(100, (stats.usedTokens / stats.sizeTokens) * 100)
      : 0;

  return (
    <div ref={rootRef} className="relative inline-flex items-center">
      <button
        type="button"
        aria-label="上下文占用"
        aria-expanded={open}
        aria-haspopup="dialog"
        data-testid="context-window-trigger"
        title={triggerTitle}
        onClick={() => setOpen((v) => !v)}
        className={`flex h-7 w-7 items-center justify-center rounded-full transition hover:bg-[#F3F4F6] ${
          open ? 'bg-[#F3F4F6]' : ''
        }`}
      >
        <svg className="h-[18px] w-[18px] -rotate-90" viewBox="0 0 18 18" aria-hidden="true">
          <circle
            cx="9"
            cy="9"
            r={radius}
            fill="none"
            stroke="#E5E7EB"
            strokeWidth="2"
          />
          {ringRatio > 0 && (
            <circle
              cx="9"
              cy="9"
              r={radius}
              fill="none"
              stroke={ringStrokeColor}
              strokeWidth="2"
              strokeLinecap="round"
              strokeDasharray={circumference}
              strokeDashoffset={strokeDashoffset}
            />
          )}
        </svg>
      </button>

      {open && (
        <div
          role="dialog"
          aria-label="Context Window"
          data-testid="context-window-popover"
          className="agy-popover absolute right-0 bottom-full z-50 mb-2.5 w-[312px] rounded-2xl border border-[#E5E7EB] bg-white p-4 shadow-[0_12px_32px_rgba(15,23,42,0.12)]"
        >
          <div className="text-[13px] font-medium text-[#6B7280]">Context Window</div>

          {hasWindowSize ? (
            <>
              <div className="mt-2 flex items-baseline justify-between gap-2">
                <span className="text-[15px] font-semibold text-[#111827]">
                  {stats.percentUsed}% used
                </span>
                <span className="text-[13px] text-[#6B7280] tabular-nums">
                  {formatCompactTokens(stats.usedTokens)} of{' '}
                  {formatCompactTokens(stats.sizeTokens!)} tokens
                </span>
              </div>

              <div className="mt-2.5 flex h-2 w-full overflow-hidden rounded-full bg-[#F3F4F6]">
                {hasBreakdown ? (
                  <>
                    {instructionsWidthPct > 0 && (
                      <div
                        className="h-full bg-[#4B5563]"
                        style={{ width: `${instructionsWidthPct}%` }}
                      />
                    )}
                    {conversationWidthPct > 0 && (
                      <div
                        className="h-full bg-[#9CA3AF]"
                        style={{ width: `${conversationWidthPct}%` }}
                      />
                    )}
                  </>
                ) : (
                  <div
                    className="h-full transition-all"
                    style={{
                      width: `${totalWidthPct}%`,
                      backgroundColor: ringStrokeColor,
                    }}
                  />
                )}
              </div>

              <div className="mt-3.5 space-y-2 text-[13px]">
                {hasBreakdown ? (
                  <>
                    <div className="flex items-center justify-between gap-2">
                      <span className="flex items-center gap-2 text-[#1F2328]">
                        <span className="h-2 w-2 rounded-full bg-[#4B5563]" />
                        <span>Instructions and tools</span>
                      </span>
                      <span className="font-medium text-[#111827] tabular-nums">
                        {formatCompactTokens(stats.instructionsAndToolsTokens ?? 0)}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="flex items-center gap-2 text-[#1F2328]">
                        <span className="h-2 w-2 rounded-full bg-[#9CA3AF]" />
                        <span>Conversation</span>
                      </span>
                      <span className="font-medium text-[#111827] tabular-nums">
                        {formatCompactTokens(stats.conversationTokens ?? 0)}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="flex items-center gap-2 text-[#1F2328]">
                        <span className="h-2 w-2 rounded-full border border-[#E5E7EB] bg-[#F3F4F6]" />
                        <span>Free</span>
                      </span>
                      <span className="font-medium text-[#111827] tabular-nums">
                        {formatCompactTokens(stats.freeTokens ?? 0)}
                      </span>
                    </div>
                  </>
                ) : (
                  <>
                    <div className="flex items-center justify-between gap-2">
                      <span className="flex items-center gap-2 text-[#1F2328]">
                        <span className="h-2 w-2 rounded-full bg-[#4B5563]" />
                        <span>Used</span>
                      </span>
                      <span className="font-medium text-[#111827] tabular-nums">
                        {formatCompactTokens(stats.usedTokens)}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="flex items-center gap-2 text-[#1F2328]">
                        <span className="h-2 w-2 rounded-full border border-[#E5E7EB] bg-[#F3F4F6]" />
                        <span>Free</span>
                      </span>
                      <span className="font-medium text-[#111827] tabular-nums">
                        {formatCompactTokens(stats.freeTokens ?? 0)}
                      </span>
                    </div>
                  </>
                )}
              </div>
            </>
          ) : stats !== null ? (
            <div className="mt-2 space-y-2">
              <div className="text-[15px] font-semibold text-[#111827] tabular-nums">
                {formatCompactTokens(stats.usedTokens)} tokens used
              </div>
              <p className="text-xs text-[#6B7280]">当前运行时尚未上报上下文窗口上限。</p>
            </div>
          ) : (
            <div className="mt-2 space-y-2.5">
              <div className="text-[15px] font-semibold text-[#111827]">0% used</div>
              <div className="h-2 w-full overflow-hidden rounded-full bg-[#F3F4F6]" />
              <p className="text-xs text-[#6B7280]">暂无上下文占用数据，发送消息后自动更新。</p>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
