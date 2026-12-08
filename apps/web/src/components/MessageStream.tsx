import { isValidElement, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import Markdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  AlertCircle,
  ArrowDown,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  FileDiff,
  FilePenLine,
  FileText,
  Loader2,
  Search,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Terminal,
  Wrench,
  X,
  XCircle,
} from 'lucide-react';
import type {
  ApprovalRecord,
  NormalizedSessionEvent,
  SessionStatus,
} from '@anything-agy/protocol';
import { useWorkbenchStore } from '../store/workbench-store';

interface MessageStreamProps {
  sessionId: string;
  sessionStatus?: SessionStatus;
}

interface DiffBlock {
  path?: string;
  lines: Array<{ kind: 'add' | 'del' | 'meta' | 'ctx'; text: string }>;
}

interface AggregatedToolCall {
  kind: 'tool_call';
  key: string;
  toolCallId: string;
  name: string;
  title: string;
  toolKind: string;
  status: string;
  rawInput?: unknown;
  outputText?: string;
  diffs: DiffBlock[];
}

type TurnBodyItem =
  | { kind: 'assistant'; key: string; text: string }
  | AggregatedToolCall
  | { kind: 'approval'; key: string; approval: ApprovalRecord }
  | { kind: 'profile_switch'; key: string; fromName: string; toName: string; forked?: boolean }
  | { kind: 'turn_completed'; key: string; stopReason?: string; usage?: Record<string, number> }
  | { kind: 'runtime_error'; key: string; message: string };

type GroupedRenderItem =
  | { kind: 'tool_group'; key: string; items: AggregatedToolCall[] }
  | Exclude<TurnBodyItem, AggregatedToolCall>;

interface UserImageAttachment {
  mimeType: string;
  data: string;
  name?: string;
}

interface TurnGroup {
  key: string;
  userMessage?: { text: string; createdAt: string; images?: UserImageAttachment[] };
  thoughtText: string;
  thoughtChunkCount: number;
  thoughtDurationSec?: number;
  firstEventAt?: string;
  lastEventAt?: string;
  isCompleted: boolean;
  items: TurnBodyItem[];
}

type ToolCategory = 'read' | 'edit' | 'execute' | 'search' | 'other';

function isRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function extractTextFromPayload(payload: Record<string, unknown>): string {
  if (typeof payload.text === 'string') {
    return payload.text;
  }
  if (isRecord(payload.content)) {
    if (payload.content.type === 'text' && typeof payload.content.text === 'string') {
      return payload.content.text;
    }
  }
  if (Array.isArray(payload.content)) {
    let out = '';
    for (const part of payload.content) {
      if (isRecord(part) && part.type === 'text' && typeof part.text === 'string') {
        out += part.text;
      }
    }
    return out;
  }
  return '';
}

function parseUnifiedDiffLines(diffText: string): DiffBlock['lines'] {
  return diffText.split(/\r?\n/).map((line) => {
    if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('@@')) {
      return { kind: 'meta', text: line };
    }
    if (line.startsWith('+')) {
      return { kind: 'add', text: line };
    }
    if (line.startsWith('-')) {
      return { kind: 'del', text: line };
    }
    return { kind: 'ctx', text: line };
  });
}

function buildPairDiffLines(oldText: string, newText: string): DiffBlock['lines'] {
  const lines: DiffBlock['lines'] = [];
  if (oldText.length > 0) {
    for (const l of oldText.split(/\r?\n/)) {
      lines.push({ kind: 'del', text: `- ${l}` });
    }
  }
  if (newText.length > 0) {
    for (const l of newText.split(/\r?\n/)) {
      lines.push({ kind: 'add', text: `+ ${l}` });
    }
  }
  return lines;
}

function extractDiffBlocks(payload: Record<string, unknown>): DiffBlock[] {
  const diffs: DiffBlock[] = [];

  const pushIfValid = (obj: unknown) => {
    if (!isRecord(obj)) return;
    const filePath = typeof obj.path === 'string' ? obj.path : undefined;
    if (typeof obj.diff === 'string' && obj.diff.trim().length > 0) {
      diffs.push({ path: filePath, lines: parseUnifiedDiffLines(obj.diff) });
      return;
    }
    const oldVal =
      typeof obj.oldText === 'string'
        ? obj.oldText
        : typeof obj.old_str === 'string'
          ? obj.old_str
          : undefined;
    const newVal =
      typeof obj.newText === 'string'
        ? obj.newText
        : typeof obj.new_str === 'string'
          ? obj.new_str
          : undefined;
    if (oldVal !== undefined || newVal !== undefined) {
      diffs.push({
        path: filePath,
        lines: buildPairDiffLines(oldVal ?? '', newVal ?? ''),
      });
    }
  };

  if (typeof payload.diff === 'string' && payload.diff.trim().length > 0) {
    diffs.push({
      path: typeof payload.path === 'string' ? payload.path : undefined,
      lines: parseUnifiedDiffLines(payload.diff),
    });
  } else {
    pushIfValid(payload.diff);
  }

  pushIfValid(payload.rawInput);

  if (Array.isArray(payload.content)) {
    for (const item of payload.content) {
      if (
        isRecord(item) &&
        (item.type === 'diff' ||
          item.oldText !== undefined ||
          item.newText !== undefined ||
          item.diff !== undefined)
      ) {
        pushIfValid(item);
      }
    }
  } else if (isRecord(payload.content)) {
    if (
      payload.content.type === 'diff' ||
      payload.content.oldText !== undefined ||
      payload.content.newText !== undefined ||
      payload.content.diff !== undefined
    ) {
      pushIfValid(payload.content);
    }
  }

  return diffs;
}

function extractToolOutput(payload: Record<string, unknown>): string | undefined {
  if (typeof payload.output === 'string') return payload.output;
  if (typeof payload.result === 'string') return payload.result;
  if (payload.rawOutput !== undefined) {
    return typeof payload.rawOutput === 'string'
      ? payload.rawOutput
      : JSON.stringify(payload.rawOutput, null, 2);
  }
  const contentText = extractTextFromPayload(payload);
  return contentText.length > 0 ? contentText : undefined;
}

function computeDurationSec(startIso?: string, endIso?: string): number | undefined {
  if (!startIso || !endIso) return undefined;
  const start = Date.parse(startIso);
  const end = Date.parse(endIso);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return undefined;
  return Math.max(1, Math.round((end - start) / 1000));
}

function groupEventsIntoTurns(
  events: NormalizedSessionEvent[],
  pendingApprovals: ApprovalRecord[],
  sessionStatus?: SessionStatus,
): { turns: TurnGroup[]; orphanApprovals: ApprovalRecord[] } {
  const turns: TurnGroup[] = [];
  const toolIndexByKey = new Map<string, { turnIdx: number; itemIdx: number }>();
  const approvalIndexById = new Map<string, { turnIdx: number; itemIdx: number }>();
  const pendingById = new Map(pendingApprovals.map((a) => [a.id, a]));

  const ensureCurrentTurn = (seq: number, createdAt: string): TurnGroup => {
    const last = turns[turns.length - 1];
    if (last && !last.isCompleted) {
      return last;
    }
    const created: TurnGroup = {
      key: `turn-${seq}`,
      thoughtText: '',
      thoughtChunkCount: 0,
      firstEventAt: createdAt,
      lastEventAt: createdAt,
      isCompleted: false,
      items: [],
    };
    turns.push(created);
    return created;
  };

  for (const ev of events) {
    const payload = isRecord(ev.payload) ? ev.payload : {};

    if (ev.eventType === 'user_message') {
      const prev = turns[turns.length - 1];
      if (prev && !prev.isCompleted) {
        prev.isCompleted = true;
        prev.thoughtDurationSec = computeDurationSec(prev.firstEventAt, prev.lastEventAt);
      }
      const text = typeof payload.text === 'string' ? payload.text : extractTextFromPayload(payload);
      const rawImages = Array.isArray(payload.images) ? payload.images : [];
      const images: UserImageAttachment[] = [];
      for (const img of rawImages) {
        if (
          isRecord(img) &&
          typeof img.mimeType === 'string' &&
          img.mimeType.startsWith('image/') &&
          typeof img.data === 'string' &&
          img.data.length > 0
        ) {
          images.push({
            mimeType: img.mimeType,
            data: img.data,
            ...(typeof img.name === 'string' && img.name.trim() ? { name: img.name } : {}),
          });
        }
      }
      turns.push({
        key: `turn-${ev.seq}`,
        userMessage: {
          text,
          createdAt: ev.createdAt,
          ...(images.length > 0 ? { images } : {}),
        },
        thoughtText: '',
        thoughtChunkCount: 0,
        firstEventAt: ev.createdAt,
        lastEventAt: ev.createdAt,
        isCompleted: false,
        items: [],
      });
      continue;
    }

    const turn = ensureCurrentTurn(ev.seq, ev.createdAt);
    turn.lastEventAt = ev.createdAt;

    if (ev.eventType === 'agent_thought_chunk') {
      const text = extractTextFromPayload(payload);
      turn.thoughtText += text;
      turn.thoughtChunkCount += 1;
      continue;
    }

    if (ev.eventType === 'agent_message_chunk') {
      const text = extractTextFromPayload(payload);
      const lastItem = turn.items[turn.items.length - 1];
      if (lastItem && lastItem.kind === 'assistant') {
        lastItem.text += text;
      } else {
        turn.items.push({
          kind: 'assistant',
          key: `assistant-${ev.seq}`,
          text,
        });
      }
      continue;
    }

    if (ev.eventType === 'tool_call' || ev.eventType === 'tool_call_update') {
      const rawId = payload.toolCallId ?? payload.id ?? payload.callId ?? `tc-seq-${ev.seq}`;
      const toolCallId = String(rawId);
      const lookupKey = `${turn.key}:${toolCallId}`;
      const existing = toolIndexByKey.get(lookupKey);
      const diffs = extractDiffBlocks(payload);
      const outputText = extractToolOutput(payload);
      const nextName =
        typeof payload.name === 'string'
          ? payload.name
          : typeof payload.toolName === 'string'
            ? payload.toolName
            : undefined;
      const nextTitle = typeof payload.title === 'string' ? payload.title : undefined;
      const nextKind = typeof payload.kind === 'string' ? payload.kind : undefined;
      const nextStatus = typeof payload.status === 'string' ? payload.status : undefined;

      if (existing) {
        const targetTurn = turns[existing.turnIdx];
        const prev = targetTurn?.items[existing.itemIdx];
        if (prev && prev.kind === 'tool_call') {
          if (nextName) prev.name = nextName;
          if (nextTitle) prev.title = nextTitle;
          if (nextKind) prev.toolKind = nextKind;
          if (nextStatus) prev.status = nextStatus;
          if (payload.rawInput !== undefined) prev.rawInput = payload.rawInput;
          if (outputText !== undefined) prev.outputText = outputText;
          if (diffs.length > 0) prev.diffs = [...prev.diffs, ...diffs];
        }
      } else {
        const card: AggregatedToolCall = {
          kind: 'tool_call',
          key: `tool-${toolCallId}-${ev.seq}`,
          toolCallId,
          name: nextName ?? nextTitle ?? nextKind ?? 'tool',
          title: nextTitle ?? nextName ?? '工具调用',
          toolKind: nextKind ?? 'other',
          status: nextStatus ?? 'running',
          rawInput: payload.rawInput ?? payload.arguments ?? payload.input,
          outputText,
          diffs,
        };
        const turnIdx = turns.length - 1;
        const itemIdx = turn.items.length;
        toolIndexByKey.set(lookupKey, { turnIdx, itemIdx });
        turn.items.push(card);
      }
      continue;
    }

    if (ev.eventType === 'approval_requested' || ev.eventType === 'approval_resolved') {
      const rawApproval = isRecord(payload.approval)
        ? (payload.approval as unknown as ApprovalRecord)
        : undefined;
      if (!rawApproval) continue;

      const latestPending = pendingById.get(rawApproval.id);
      const mergedApproval =
        ev.eventType === 'approval_requested' && latestPending ? latestPending : rawApproval;

      const existing = approvalIndexById.get(rawApproval.id);
      if (existing) {
        const targetTurn = turns[existing.turnIdx];
        if (targetTurn) {
          targetTurn.items[existing.itemIdx] = {
            kind: 'approval',
            key: `appr-${rawApproval.id}`,
            approval: mergedApproval,
          };
        }
      } else {
        approvalIndexById.set(rawApproval.id, {
          turnIdx: turns.length - 1,
          itemIdx: turn.items.length,
        });
        turn.items.push({
          kind: 'approval',
          key: `appr-${rawApproval.id}`,
          approval: mergedApproval,
        });
      }
      continue;
    }

    if (ev.eventType === 'turn_completed') {
      turn.isCompleted = true;
      turn.thoughtDurationSec = computeDurationSec(turn.firstEventAt, ev.createdAt);
      turn.items.push({
        kind: 'turn_completed',
        key: `done-${ev.seq}`,
        stopReason: typeof payload.stopReason === 'string' ? payload.stopReason : undefined,
        usage: isRecord(payload.usage) ? (payload.usage as Record<string, number>) : undefined,
      });
      continue;
    }

    if (ev.eventType === 'session_info_update' && isRecord(payload.profileSwitch)) {
      const ps = payload.profileSwitch;
      const fromName =
        typeof ps.fromProfileName === 'string'
          ? ps.fromProfileName
          : String(ps.fromProfileId ?? '');
      const toName =
        typeof ps.toProfileName === 'string'
          ? ps.toProfileName
          : String(ps.toProfileId ?? '');
      const forked =
        typeof ps.forkedFromSessionId === 'string' && ps.forkedFromSessionId.length > 0;
      turn.items.push({
        kind: 'profile_switch',
        key: `ps-${ev.seq}`,
        fromName,
        toName,
        ...(forked ? { forked: true } : {}),
      });
      continue;
    }

    if (ev.eventType === 'runtime_error') {
      turn.isCompleted = true;
      turn.thoughtDurationSec = computeDurationSec(turn.firstEventAt, ev.createdAt);
      turn.items.push({
        kind: 'runtime_error',
        key: `err-${ev.seq}`,
        message:
          typeof payload.message === 'string' ? payload.message : 'ACP 运行时发生未知错误',
      });
    }
  }

  // If the session itself is closed/idle/error with no active turn, any historical turn without explicit turn_completed is settled
  if (sessionStatus && sessionStatus !== 'running' && sessionStatus !== 'waiting_approval') {
    for (const t of turns) {
      if (!t.isCompleted) {
        t.isCompleted = true;
        t.thoughtDurationSec = computeDurationSec(t.firstEventAt, t.lastEventAt);
      }
    }
  }

  const orphanApprovals = pendingApprovals.filter((p) => !approvalIndexById.has(p.id));
  return { turns, orphanApprovals };
}

function groupConsecutiveToolCalls(items: TurnBodyItem[]): GroupedRenderItem[] {
  const result: GroupedRenderItem[] = [];
  for (const item of items) {
    if (item.kind === 'tool_call') {
      const prev = result[result.length - 1];
      if (prev && prev.kind === 'tool_group') {
        prev.items.push(item);
      } else {
        result.push({
          kind: 'tool_group',
          key: `tg-${item.key}`,
          items: [item],
        });
      }
    } else {
      result.push(item);
    }
  }
  return result;
}

function extractNodeText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') {
    return String(node);
  }
  if (Array.isArray(node)) {
    return node.map(extractNodeText).join('');
  }
  if (isValidElement<{ children?: ReactNode }>(node)) {
    return extractNodeText(node.props.children);
  }
  return '';
}

function normalizeFileHrefToPath(href: string): string {
  try {
    const decoded = decodeURIComponent(href.replace(/^file:\/\//i, ''));
    return /^\/[a-zA-Z]:/.test(decoded) ? decoded.slice(1) : decoded;
  } catch {
    return href.replace(/^file:\/\//i, '');
  }
}

function getExtBadgeStyle(fileLabel: string): { ext?: string; color: string } {
  const match = /\.([a-zA-Z0-9]{1,5})(?:#|$)/.exec(fileLabel.trim());
  const ext = match?.[1]?.toUpperCase();
  const color =
    ext === 'TS' || ext === 'TSX'
      ? 'text-[#2563EB] bg-[#EFF6FF]'
      : ext === 'JS' || ext === 'JSX'
        ? 'text-[#D97706] bg-[#FFFBEB]'
        : ext === 'JSON' || ext === 'YAML' || ext === 'YML'
          ? 'text-[#059669] bg-[#ECFDF5]'
          : ext === 'MD'
            ? 'text-[#475569] bg-[#F1F5F9]'
            : ext === 'GIT'
              ? 'text-[#C2410C] bg-[#FFF7ED]'
              : ext === 'SH' || ext === 'PS1'
                ? 'text-[#7C3AED] bg-[#F5F3FF]'
                : 'text-[#6B7280] bg-[#E5E7EB]/70';
  return { ext, color };
}

function FileRefChip({ href, children }: { href: string; children: ReactNode }) {
  const [copied, setCopied] = useState(false);
  const localPath = normalizeFileHrefToPath(href);
  const labelText = extractNodeText(children) || localPath.split(/[/\\]/).pop() || href;
  const { ext, color } = getExtBadgeStyle(labelText);

  const handleCopy = async () => {
    try {
      await navigator.clipboard?.writeText(localPath);
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    } catch {
      // ignore clipboard errors
    }
  };

  return (
    <button
      type="button"
      onClick={() => void handleCopy()}
      title={`点击复制路径：${localPath}`}
      className="mx-0.5 inline-flex items-center gap-1 rounded-md border border-[#E5E7EB] bg-[#F3F4F6] px-1.5 py-0.5 align-baseline font-mono text-[12px] font-medium text-[#1F2328] transition hover:border-[#D1D5DB] hover:bg-[#E5E7EB]/80"
    >
      {ext && (
        <span className={`rounded px-1 py-0 text-[9px] font-bold tracking-tight ${color}`}>
          {ext}
        </span>
      )}
      <span>{children}</span>
      {copied && <Check className="h-3 w-3 text-emerald-600" />}
    </button>
  );
}

function safeMarkdownUrlTransform(url: string): string {
  const trimmed = url.trim();
  if (/^(https?:|mailto:|file:|#|\/)/i.test(trimmed)) {
    return trimmed;
  }
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    return trimmed;
  }
  return '';
}

function CodeBlock({ lang, code }: { lang: string; code: string }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard?.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // ignore clipboard errors
    }
  };

  return (
    <div className="my-2.5 overflow-hidden rounded-xl border border-[#E5E7EB] bg-[#F7F8FA]">
      <div className="flex items-center justify-between border-b border-[#EAECEF] bg-[#F3F4F6] px-3 py-1.5 text-[11px] text-[#6B7280]">
        <span className="font-mono">{lang || 'code'}</span>
        <button
          type="button"
          onClick={() => void handleCopy()}
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-[#4B5563] transition hover:bg-[#E5E7EB] hover:text-[#111827]"
        >
          {copied ? <Check className="h-3 w-3 text-emerald-600" /> : <Copy className="h-3 w-3" />}
          <span>{copied ? '已复制' : '复制'}</span>
        </button>
      </div>
      <pre className="overflow-x-auto p-3 font-mono text-[12px] leading-relaxed text-[#1F2328]">
        <code>{code}</code>
      </pre>
    </div>
  );
}

const markdownComponents: Components = {
  h1: ({ children }) => (
    <h1 className="mt-4 mb-2 text-[18px] font-semibold tracking-tight text-[#111827]">
      {children}
    </h1>
  ),
  h2: ({ children }) => (
    <h2 className="mt-3.5 mb-2 text-[16px] font-semibold tracking-tight text-[#111827]">
      {children}
    </h2>
  ),
  h3: ({ children }) => (
    <h3 className="mt-3 mb-1.5 text-[15px] font-semibold text-[#111827]">{children}</h3>
  ),
  h4: ({ children }) => (
    <h4 className="mt-2.5 mb-1 text-[14px] font-semibold text-[#111827]">{children}</h4>
  ),
  p: ({ children }) => (
    <p className="my-2 text-[14px] leading-[1.7] text-[#1F2328]">{children}</p>
  ),
  ul: ({ children }) => (
    <ul className="my-2 list-disc space-y-1.5 pl-5 text-[14px] leading-[1.7] text-[#1F2328]">
      {children}
    </ul>
  ),
  ol: ({ children }) => (
    <ol className="my-2 list-decimal space-y-1.5 pl-5 text-[14px] leading-[1.7] text-[#1F2328]">
      {children}
    </ol>
  ),
  li: ({ children }) => <li className="pl-0.5 [&>p]:my-1">{children}</li>,
  blockquote: ({ children }) => (
    <blockquote className="my-2.5 border-l-3 border-[#D1D5DB] bg-[#F9FAFB] py-1 pr-3 pl-3.5 text-[13px] text-[#4B5563]">
      {children}
    </blockquote>
  ),
  hr: () => <hr className="my-4 border-t border-[#EAECEF]" />,
  strong: ({ children }) => <strong className="font-semibold text-[#111827]">{children}</strong>,
  em: ({ children }) => <em className="italic text-[#374151]">{children}</em>,
  del: ({ children }) => <del className="text-[#9CA3AF] line-through">{children}</del>,
  a: ({ href, children }) => {
    const safeHref = href ?? '';
    if (safeHref.toLowerCase().startsWith('file:')) {
      return <FileRefChip href={safeHref}>{children}</FileRefChip>;
    }
    return (
      <a
        href={safeHref}
        target="_blank"
        rel="noopener noreferrer"
        className="font-medium text-[#2563EB] underline decoration-[#93C5FD] underline-offset-2 hover:text-[#1D4ED8]"
      >
        {children}
      </a>
    );
  },
  pre: ({ children }) => {
    const child = Array.isArray(children) ? children[0] : children;
    if (isValidElement<{ className?: string; children?: ReactNode }>(child)) {
      const langMatch = /language-([^\s]+)/.exec(child.props.className ?? '');
      const lang = langMatch?.[1] ?? '';
      const rawCode = extractNodeText(child.props.children).replace(/\n$/, '');
      return <CodeBlock lang={lang} code={rawCode} />;
    }
    return <CodeBlock lang="" code={extractNodeText(children).replace(/\n$/, '')} />;
  },
  code: ({ className, children }) => {
    return (
      <code
        className={`rounded-md bg-[#F3F4F6] px-1.5 py-0.5 font-mono text-[12px] text-[#374151] ${
          className ?? ''
        }`}
      >
        {children}
      </code>
    );
  },
  table: ({ children }) => (
    <div className="my-3 overflow-x-auto rounded-xl border border-[#E5E7EB] bg-white">
      <table className="w-full border-collapse text-left text-[13px]">{children}</table>
    </div>
  ),
  thead: ({ children }) => (
    <thead className="border-b border-[#E5E7EB] bg-[#F7F8FA] text-[#111827]">{children}</thead>
  ),
  tbody: ({ children }) => <tbody className="divide-y divide-[#EAECEF]">{children}</tbody>,
  tr: ({ children }) => <tr className="transition hover:bg-[#FAFAFB]">{children}</tr>,
  th: ({ children, style }) => (
    <th
      style={style}
      className="px-3.5 py-2.5 font-semibold whitespace-nowrap text-[#111827]"
    >
      {children}
    </th>
  ),
  td: ({ children, style }) => (
    <td style={style} className="px-3.5 py-2.5 align-top leading-relaxed text-[#374151]">
      {children}
    </td>
  ),
};

function SafeMarkdownContent({ text }: { text: string }) {
  return (
    <div className="min-w-0 text-[14px] leading-[1.65] text-[#1F2328] [&>*:first-child]:mt-0 [&>*:last-child]:mb-0">
      <Markdown
        remarkPlugins={[remarkGfm]}
        urlTransform={safeMarkdownUrlTransform}
        components={markdownComponents}
      >
        {text}
      </Markdown>
    </div>
  );
}

function ThoughtBlock({
  text,
  chunkCount,
  durationSec,
}: {
  text: string;
  chunkCount: number;
  durationSec?: number;
}) {
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard?.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // ignore clipboard errors
    }
  };

  return (
    <div className="py-0.5">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        aria-expanded={expanded}
        aria-label={`思考过程${durationSec ? ` (${durationSec}s)` : ''}`}
        className="inline-flex items-center gap-2 rounded-xl border border-[#EAECEF] bg-[#F7F8FA] px-3 py-1.5 text-[12px] font-medium text-[#4B5563] transition hover:border-[#D1D5DB] hover:bg-[#F3F4F6] hover:text-[#111827]"
      >
        <Sparkles className="h-3.5 w-3.5 text-[#6B7280]" />
        <span>{durationSec ? `已思考 ${durationSec}s` : '思考过程'}</span>
        <span className="text-[11px] font-normal text-[#9CA3AF]">
          · 思考过程 ({chunkCount})
        </span>
        <ChevronDown
          className={`h-3.5 w-3.5 text-[#9CA3AF] transition-transform ${
            expanded ? 'rotate-180 text-[#374151]' : ''
          }`}
        />
      </button>

      {expanded && (
        <div className="mt-2 rounded-2xl border border-[#EAECEF] bg-[#FAFAFB] p-3.5">
          <div className="mb-2 flex items-center justify-between border-b border-[#EAECEF] pb-2 text-[11px] text-[#6B7280]">
            <span>推理与思考摘要</span>
            <button
              type="button"
              onClick={() => void handleCopy()}
              className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-[#4B5563] transition hover:bg-[#EAECEF] hover:text-[#111827]"
            >
              {copied ? <Check className="h-3 w-3 text-emerald-600" /> : <Copy className="h-3 w-3" />}
              <span>{copied ? '已复制' : '复制'}</span>
            </button>
          </div>
          <div className="max-h-80 overflow-y-auto border-l-2 border-[#D1D5DB] pl-3 text-[13px] leading-[1.7] whitespace-pre-wrap text-[#374151]">
            {text}
          </div>
        </div>
      )}
    </div>
  );
}

function classifyToolCategory(item: AggregatedToolCall): ToolCategory {
  const nameLower = item.name.toLowerCase();
  const kindLower = item.toolKind.toLowerCase();

  if (
    kindLower === 'read' ||
    nameLower.includes('read') ||
    nameLower.includes('view') ||
    nameLower.includes('list') ||
    nameLower.includes('outline')
  ) {
    return 'read';
  }
  if (
    kindLower === 'edit' ||
    nameLower.includes('edit') ||
    nameLower.includes('write') ||
    nameLower.includes('replace') ||
    nameLower.includes('patch')
  ) {
    return 'edit';
  }
  if (
    kindLower === 'execute' ||
    nameLower.includes('command') ||
    nameLower.includes('run') ||
    nameLower.includes('bash') ||
    nameLower.includes('shell')
  ) {
    return 'execute';
  }
  if (
    kindLower === 'search' ||
    nameLower.includes('search') ||
    nameLower.includes('grep') ||
    nameLower.includes('find')
  ) {
    return 'search';
  }
  return 'other';
}

function cleanFilePathPrefix(raw: string): string {
  let cleaned = raw.trim();
  cleaned = cleaned.replace(/^File\s+(?=[/\\]|[a-zA-Z]:)/i, '');
  cleaned = cleaned.replace(/^file:\/\/\//i, '');
  cleaned = cleaned.replace(/^file:\/\//i, '');
  if (/^\/[a-zA-Z]:[/\\]/.test(cleaned)) {
    cleaned = cleaned.slice(1);
  }
  return cleaned;
}

function shortenParentDir(fullPath: string): string | undefined {
  const normalized = fullPath.replace(/\\/g, '/');
  const lastSlash = normalized.lastIndexOf('/');
  if (lastSlash <= 0) return undefined;
  const dir = normalized.slice(0, lastSlash);
  const parts = dir.split('/').filter(Boolean);
  if (parts.length <= 2) {
    return dir;
  }
  return `…/${parts.slice(-2).join('/')}`;
}

interface FormattedToolDisplay {
  category: ToolCategory;
  verb: string;
  primaryText: string;
  secondaryPath?: string;
  fullTarget: string;
  extBadge?: string;
  badgeColor: string;
  isMonoPrimary: boolean;
}

function formatToolDisplay(item: AggregatedToolCall): FormattedToolDisplay {
  const category = classifyToolCategory(item);
  const verb =
    category === 'read'
      ? '读取'
      : category === 'edit'
        ? '编辑'
        : category === 'execute'
          ? '执行'
          : category === 'search'
            ? '搜索'
            : '调用';

  let rawPath: string | undefined;
  let rawCmd: string | undefined;
  if (isRecord(item.rawInput)) {
    const candidatePath =
      item.rawInput.Path ?? item.rawInput.path ?? item.rawInput.file ?? item.rawInput.filePath;
    if (typeof candidatePath === 'string' && candidatePath.trim().length > 0) {
      rawPath = cleanFilePathPrefix(candidatePath);
    }
    const candidateCmd = item.rawInput.command ?? item.rawInput.CommandLine ?? item.rawInput.cmd;
    if (typeof candidateCmd === 'string' && candidateCmd.trim().length > 0) {
      rawCmd = candidateCmd.trim();
    }
  }

  const rawTitle = item.title?.trim() ?? '';
  const cleanedTitle = cleanFilePathPrefix(rawTitle);
  const hasFilePrefixInTitle = /^(?:File\s+|file:\/\/)/i.test(rawTitle);
  const looksLikeFilePath = (val: string) =>
    /^([a-zA-Z]:[/\\]|\/)/.test(val) ||
    (!/\s/.test(val) && /[/\\]/.test(val)) ||
    (!/\s/.test(val) && /\.[a-zA-Z0-9]{1,5}$/.test(val));

  if (category === 'execute') {
    const cmdText =
      rawTitle && rawTitle !== item.name && rawTitle !== '工具调用'
        ? rawTitle
        : rawCmd ?? item.name;
    const isGit = /^git(?:\s|$)/i.test(cmdText.trim());
    const badge = isGit ? getExtBadgeStyle('x.git') : { ext: undefined, color: '' };
    return {
      category,
      verb,
      primaryText: cmdText,
      fullTarget: cmdText,
      extBadge: isGit ? 'GIT' : undefined,
      badgeColor: badge.color,
      isMonoPrimary: true,
    };
  }

  if (hasFilePrefixInTitle || looksLikeFilePath(cleanedTitle)) {
    const targetPath = cleanedTitle || rawPath || item.name;
    const normalized = targetPath.replace(/\\/g, '/');
    const basename = normalized.split('/').pop() || targetPath;
    const secondaryPath = shortenParentDir(targetPath);
    const { ext, color } = getExtBadgeStyle(basename);
    return {
      category,
      verb,
      primaryText: basename,
      secondaryPath,
      fullTarget: targetPath,
      extBadge: ext,
      badgeColor: color,
      isMonoPrimary: false,
    };
  }

  const fallbackTarget = rawTitle || rawPath || item.name;
  const pathForExt = rawPath ?? fallbackTarget;
  const badge = /\.[a-zA-Z0-9]{1,5}(?:#|$)/.test(pathForExt)
    ? getExtBadgeStyle(pathForExt)
    : { ext: undefined, color: '' };
  const secondaryPath =
    rawPath && !fallbackTarget.includes(rawPath) ? shortenParentDir(rawPath) : undefined;

  return {
    category,
    verb,
    primaryText: fallbackTarget,
    secondaryPath,
    fullTarget: rawPath ?? fallbackTarget,
    extBadge: badge.ext,
    badgeColor: badge.color,
    isMonoPrimary: false,
  };
}

function getToolCategoryIcon(category: ToolCategory) {
  switch (category) {
    case 'read':
      return <FileText className="h-3.5 w-3.5 text-[#6B7280]" />;
    case 'edit':
      return <FilePenLine className="h-3.5 w-3.5 text-[#D97706]" />;
    case 'execute':
      return <Terminal className="h-3.5 w-3.5 text-[#4B5563]" />;
    case 'search':
      return <Search className="h-3.5 w-3.5 text-[#2563EB]" />;
    default:
      return <Wrench className="h-3.5 w-3.5 text-[#6B7280]" />;
  }
}

function isToolRunningStatus(status: string): boolean {
  return status !== 'completed' && status !== 'failed' && status !== 'error';
}

function ToolCallRow({ item }: { item: AggregatedToolCall }) {
  // 工具调用默认严格收起，点击行后才展开显示参数、Diff 与输出
  const [expanded, setExpanded] = useState(false);
  const [copiedField, setCopiedField] = useState<string | null>(null);
  const display = formatToolDisplay(item);

  const isFailed = item.status === 'failed' || item.status === 'error';
  const isCompleted = item.status === 'completed';

  const hasDetails =
    item.rawInput !== undefined || item.diffs.length > 0 || item.outputText !== undefined;

  const copyText = async (field: string, content: string) => {
    try {
      await navigator.clipboard?.writeText(content);
      setCopiedField(field);
      setTimeout(() => setCopiedField(null), 1400);
    } catch {
      // ignore clipboard errors
    }
  };

  const rawInputText =
    item.rawInput === undefined
      ? ''
      : typeof item.rawInput === 'string'
        ? item.rawInput
        : JSON.stringify(item.rawInput, null, 2);

  return (
    <div
      className={
        isFailed
          ? 'bg-[#FEF2F2]/40'
          : !isCompleted
            ? 'bg-[#F8FAFF]/70'
            : 'bg-white'
      }
    >
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        aria-expanded={expanded}
        data-testid={`tool-toggle-${item.toolCallId}`}
        title={display.fullTarget}
        className="group flex w-full items-center gap-2.5 px-3 py-2 text-left text-[13px] text-[#4B5563] transition hover:bg-[#F7F8FA] hover:text-[#111827]"
      >
        <span className="flex w-4 shrink-0 items-center justify-center">
          {isCompleted ? (
            <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600" />
          ) : isFailed ? (
            <XCircle className="h-3.5 w-3.5 text-rose-600" />
          ) : (
            <Loader2 className="h-3.5 w-3.5 animate-spin text-sky-600" />
          )}
        </span>

        <span className="shrink-0 text-[12px] font-medium text-[#6B7280]">{display.verb}</span>

        <span className="shrink-0">{getToolCategoryIcon(display.category)}</span>

        {display.extBadge && (
          <span
            className={`shrink-0 rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold tracking-tight ${display.badgeColor}`}
          >
            {display.extBadge}
          </span>
        )}

        <span
          className={`min-w-0 truncate text-[#111827] ${
            display.isMonoPrimary ? 'font-mono text-[12px] font-medium' : 'font-medium'
          }`}
        >
          {display.primaryText}
        </span>

        {display.secondaryPath && (
          <span className="hidden min-w-0 truncate font-mono text-[11px] text-[#9CA3AF] sm:inline">
            {display.secondaryPath}
          </span>
        )}

        <span className="ml-auto flex shrink-0 items-center gap-1.5 text-[11px] text-[#9CA3AF]">
          {item.diffs.length > 0 && (
            <span className="rounded bg-[#FFFBEB] px-1.5 py-0.5 text-[10px] font-medium text-[#B45309]">
              Diff
            </span>
          )}
          {item.name && item.name !== display.primaryText && (
            <span className="hidden rounded bg-[#F3F4F6] px-1.5 py-0.5 font-mono text-[10px] text-[#6B7280] sm:inline">
              {item.name}
            </span>
          )}
          {expanded ? (
            <ChevronDown className="h-3.5 w-3.5 text-[#6B7280]" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 text-[#9CA3AF] group-hover:text-[#4B5563]" />
          )}
        </span>
      </button>

      {expanded && (
        <div
          data-testid={`tool-details-${item.toolCallId}`}
          className="space-y-2.5 border-t border-[#F1F3F5] bg-[#FAFAFB] px-3.5 py-3 text-xs"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#6B7280]">
            <span className="min-w-0 truncate font-mono text-[#374151]">{display.fullTarget}</span>
            <span
              className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium ${
                isCompleted
                  ? 'bg-[#ECFDF5] text-[#047857]'
                  : isFailed
                    ? 'bg-[#FEF2F2] text-[#B91C1C]'
                    : 'bg-[#EFF6FF] text-[#1D4ED8]'
              }`}
            >
              {isCompleted ? '已完成' : isFailed ? '执行失败' : '执行中'}
            </span>
          </div>

          {!hasDetails && <div className="text-[#9CA3AF]">无额外参数或输出</div>}

          {item.rawInput !== undefined && (
            <div>
              <div className="mb-1 flex items-center justify-between text-[10px] font-medium tracking-wider text-[#6B7280] uppercase">
                <span>参数</span>
                <button
                  type="button"
                  onClick={() => void copyText('input', rawInputText)}
                  className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] normal-case text-[#6B7280] hover:bg-[#EAECEF] hover:text-[#111827]"
                >
                  {copiedField === 'input' ? (
                    <Check className="h-3 w-3 text-emerald-600" />
                  ) : (
                    <Copy className="h-3 w-3" />
                  )}
                  <span>{copiedField === 'input' ? '已复制' : '复制'}</span>
                </button>
              </div>
              <pre className="max-h-44 overflow-auto rounded-lg border border-[#EAECEF] bg-white p-2.5 font-mono text-[11px] text-[#1F2328]">
                {rawInputText}
              </pre>
            </div>
          )}

          {item.diffs.map((diff, idx) => {
            const addedCount = diff.lines.filter((l) => l.kind === 'add').length;
            const deletedCount = diff.lines.filter((l) => l.kind === 'del').length;
            return (
              <div key={idx} className="overflow-hidden rounded-lg border border-[#EAECEF] bg-white">
                <div className="flex items-center justify-between gap-2 border-b border-[#EAECEF] bg-[#F7F8FA] px-3 py-1.5 text-[11px] text-[#4B5563]">
                  <span className="flex min-w-0 items-center gap-1.5">
                    <FileDiff className="h-3.5 w-3.5 shrink-0 text-[#D97706]" />
                    <span className="truncate font-mono">{diff.path ?? '文件变更 Diff'}</span>
                  </span>
                  <span className="flex shrink-0 items-center gap-1.5 font-mono text-[10px]">
                    {addedCount > 0 && <span className="text-[#059669]">+{addedCount}</span>}
                    {deletedCount > 0 && <span className="text-[#DC2626]">-{deletedCount}</span>}
                  </span>
                </div>
                <div className="max-h-64 overflow-auto font-mono text-[11px]">
                  {diff.lines.map((line, lIdx) => {
                    const rowClass =
                      line.kind === 'add'
                        ? 'bg-[#ECFDF5] text-[#065F46]'
                        : line.kind === 'del'
                          ? 'bg-[#FEF2F2] text-[#991B1B]'
                          : line.kind === 'meta'
                            ? 'bg-[#EFF6FF] text-[#1E40AF]'
                            : 'text-[#4B5563]';
                    return (
                      <div key={lIdx} className={`px-3 py-0.5 whitespace-pre ${rowClass}`}>
                        {line.text}
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })}

          {item.outputText !== undefined && (
            <div>
              <div className="mb-1 flex items-center justify-between text-[10px] font-medium tracking-wider text-[#6B7280] uppercase">
                <span>输出</span>
                <button
                  type="button"
                  onClick={() => void copyText('output', item.outputText ?? '')}
                  className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] normal-case text-[#6B7280] hover:bg-[#EAECEF] hover:text-[#111827]"
                >
                  {copiedField === 'output' ? (
                    <Check className="h-3 w-3 text-emerald-600" />
                  ) : (
                    <Copy className="h-3 w-3" />
                  )}
                  <span>{copiedField === 'output' ? '已复制' : '复制'}</span>
                </button>
              </div>
              <pre className="max-h-48 overflow-auto rounded-lg border border-[#EAECEF] bg-white p-2.5 font-mono text-[11px] text-[#1F2328]">
                {item.outputText}
              </pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function ToolActivityGroup({ items }: { items: AggregatedToolCall[] }) {
  const [groupCollapsed, setGroupCollapsed] = useState(false);

  if (items.length === 1) {
    return (
      <div className="overflow-hidden rounded-xl border border-[#EAECEF] bg-white shadow-[0_1px_2px_rgba(15,23,42,0.03)]">
        <ToolCallRow item={items[0]!} />
      </div>
    );
  }

  const runningCount = items.filter((i) => isToolRunningStatus(i.status)).length;
  const failedCount = items.filter((i) => i.status === 'failed' || i.status === 'error').length;
  const completedCount = items.length - runningCount - failedCount;

  const countsByCategory: Record<ToolCategory, number> = {
    read: 0,
    edit: 0,
    execute: 0,
    search: 0,
    other: 0,
  };
  for (const item of items) {
    countsByCategory[classifyToolCategory(item)] += 1;
  }

  const categoryLabels: Array<{ key: ToolCategory; label: string }> = [
    { key: 'read', label: '读取' },
    { key: 'edit', label: '编辑' },
    { key: 'execute', label: '执行' },
    { key: 'search', label: '搜索' },
    { key: 'other', label: '调用' },
  ];

  const headerText =
    runningCount > 0
      ? `正在执行工具 · 已完成 ${completedCount}/${items.length}`
      : failedCount > 0
        ? `工具执行完成 · ${failedCount} 项异常`
        : `已完成 ${items.length} 项工具调用`;

  return (
    <div className="overflow-hidden rounded-xl border border-[#EAECEF] bg-white shadow-[0_1px_2px_rgba(15,23,42,0.03)]">
      <button
        type="button"
        onClick={() => setGroupCollapsed((v) => !v)}
        aria-expanded={!groupCollapsed}
        className="flex w-full items-center justify-between gap-2 border-b border-[#F1F3F5] bg-[#F7F8FA] px-3 py-2 text-left text-[12px] transition hover:bg-[#F3F4F6]"
      >
        <div className="flex min-w-0 items-center gap-2">
          {runningCount > 0 ? (
            <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-sky-600" />
          ) : failedCount > 0 ? (
            <AlertCircle className="h-3.5 w-3.5 shrink-0 text-rose-600" />
          ) : (
            <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-600" />
          )}
          <span className="truncate font-medium text-[#111827]">{headerText}</span>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {categoryLabels.map(({ key, label }) => {
            const count = countsByCategory[key];
            if (count === 0) return null;
            return (
              <span
                key={key}
                className="rounded-md border border-[#E5E7EB] bg-white px-1.5 py-0.5 text-[10px] font-medium text-[#4B5563]"
              >
                {label} {count}
              </span>
            );
          })}
          <ChevronDown
            className={`h-3.5 w-3.5 text-[#9CA3AF] transition-transform ${
              groupCollapsed ? '-rotate-90' : ''
            }`}
          />
        </div>
      </button>

      {!groupCollapsed && (
        <div className="divide-y divide-[#F1F3F5]">
          {items.map((item) => (
            <ToolCallRow key={item.key} item={item} />
          ))}
        </div>
      )}
    </div>
  );
}

function TurnWorkingIndicator({
  turn,
  sessionStatus,
}: {
  turn: TurnGroup;
  sessionStatus?: SessionStatus;
}) {
  const [elapsedSec, setElapsedSec] = useState(0);

  useEffect(() => {
    setElapsedSec(0);
    const timer = setInterval(() => {
      setElapsedSec((prev) => prev + 1);
    }, 1000);
    return () => clearInterval(timer);
  }, [turn.key]);

  const hasPendingApproval =
    sessionStatus === 'waiting_approval' ||
    turn.items.some((i) => i.kind === 'approval' && i.approval.status === 'pending');

  const activeTool = [...turn.items]
    .reverse()
    .find(
      (i): i is AggregatedToolCall => i.kind === 'tool_call' && isToolRunningStatus(i.status),
    );

  const hasAssistantText = turn.items.some((i) => i.kind === 'assistant' && i.text.trim().length > 0);

  if (hasPendingApproval) {
    return (
      <div
        data-testid="turn-working-indicator"
        className="inline-flex items-center gap-2 rounded-full border border-[#FDE68A] bg-[#FFFBEB] px-3 py-1 text-xs font-medium text-[#B45309]"
      >
        <ShieldAlert className="h-3.5 w-3.5 shrink-0 text-[#D97706]" />
        <span>等待权限审批…</span>
        {elapsedSec >= 1 && <span className="text-[11px] opacity-80">· {elapsedSec}s</span>}
      </div>
    );
  }

  if (activeTool) {
    const display = formatToolDisplay(activeTool);
    return (
      <div
        data-testid="turn-working-indicator"
        className="inline-flex max-w-full items-center gap-2 rounded-full border border-[#DBEAFE] bg-[#EFF6FF] px-3 py-1 text-xs font-medium text-[#1D4ED8]"
      >
        <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[#2563EB]" />
        <span className="truncate">
          正在{display.verb}：{display.primaryText}
        </span>
        {elapsedSec >= 1 && <span className="shrink-0 text-[11px] opacity-75">· {elapsedSec}s</span>}
      </div>
    );
  }

  const label =
    turn.thoughtChunkCount > 0 && !hasAssistantText
      ? '正在深度思考…'
      : hasAssistantText
        ? '正在生成回复…'
        : 'Working...';

  return (
    <div
      data-testid="turn-working-indicator"
      className="inline-flex items-center gap-2 rounded-full border border-[#E5E7EB] bg-[#F7F8FA] px-3 py-1 text-xs font-medium text-[#4B5563]"
    >
      <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[#6B7280]" />
      <span>{label}</span>
      {elapsedSec >= 1 && <span className="text-[11px] text-[#9CA3AF]">· {elapsedSec}s</span>}
    </div>
  );
}

function InlineApprovalCard({ approval }: { approval: ApprovalRecord }) {
  const resolveApproval = useWorkbenchStore((s) => s.resolveApproval);
  const [submitting, setSubmitting] = useState(false);
  const [resolveErr, setResolveErr] = useState<string | null>(null);

  const isPending = approval.status === 'pending';

  const handleResolve = async (optionId: string) => {
    setResolveErr(null);
    setSubmitting(true);
    try {
      await resolveApproval(approval.id, optionId);
    } catch (err) {
      setResolveErr(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const resolvedBadge =
    approval.status === 'allowed'
      ? { icon: <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600" />, label: '已允许' }
      : approval.status === 'denied'
        ? { icon: <XCircle className="h-3.5 w-3.5 text-rose-600" />, label: '已拒绝' }
        : approval.status === 'timed_out'
          ? { icon: <AlertCircle className="h-3.5 w-3.5 text-amber-600" />, label: '已超时' }
          : { icon: <XCircle className="h-3.5 w-3.5 text-[#6B7280]" />, label: '已取消' };

  return (
    <div
      data-testid={`approval-card-${approval.id}`}
      className={`my-2 rounded-xl border p-3.5 text-xs shadow-[0_1px_3px_rgba(0,0,0,0.03)] ${
        isPending
          ? 'border-[#FDE68A] bg-[#FFFBEB]'
          : 'border-[#EAECEF] bg-[#F9FAFB]'
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <ShieldCheck
            className={`h-4 w-4 ${isPending ? 'text-[#D97706]' : 'text-[#6B7280]'}`}
          />
          <span className="font-semibold text-[#111827]">权限审批：{approval.toolName}</span>
          <span className="text-[#4B5563]">{approval.toolTitle}</span>
        </div>

        {isPending ? (
          <span className="rounded-md bg-[#FEF3C7] px-2 py-0.5 text-[10px] font-medium text-[#B45309]">
            等待审批
          </span>
        ) : (
          <span className="inline-flex items-center gap-1 rounded-md border border-[#E5E7EB] bg-white px-2 py-0.5 text-[10px] text-[#4B5563]">
            {resolvedBadge.icon}
            {resolvedBadge.label}
            {approval.resolvedBy ? ` · ${approval.resolvedBy}` : ''}
          </span>
        )}
      </div>

      {resolveErr && <div className="mt-2 text-[11px] text-[#DC2626]">{resolveErr}</div>}

      {isPending && (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          {approval.options.map((opt) => {
            const isReject = opt.kind.includes('reject') || opt.optionId.includes('deny');
            return (
              <button
                key={opt.optionId}
                type="button"
                disabled={submitting}
                onClick={() => void handleResolve(opt.optionId)}
                className={`rounded-lg px-3 py-1.5 text-xs font-medium transition disabled:opacity-50 ${
                  isReject
                    ? 'border border-[#FECACA] bg-white text-[#B91C1C] hover:bg-[#FEF2F2]'
                    : 'bg-[#111827] text-white hover:bg-[#1F2937]'
                }`}
              >
                {opt.name}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function MessageStream({ sessionId, sessionStatus }: MessageStreamProps) {
  const messagesBySession = useWorkbenchStore((s) => s.messagesBySession);
  const pendingApprovals = useWorkbenchStore((s) => s.pendingApprovals);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [showScrollBottom, setShowScrollBottom] = useState(false);
  const [lightboxImage, setLightboxImage] = useState<UserImageAttachment | null>(null);

  useEffect(() => {
    if (!lightboxImage) return;
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setLightboxImage(null);
      }
    };
    document.addEventListener('keydown', handleEsc);
    return () => document.removeEventListener('keydown', handleEsc);
  }, [lightboxImage]);

  const events = messagesBySession[sessionId] ?? [];
  const sessionPending = useMemo(
    () => pendingApprovals.filter((a) => a.sessionId === sessionId),
    [pendingApprovals, sessionId],
  );

  const { turns, orphanApprovals } = useMemo(
    () => groupEventsIntoTurns(events, sessionPending, sessionStatus),
    [events, sessionPending, sessionStatus],
  );

  useEffect(() => {
    const el = scrollRef.current;
    if (el && typeof el.scrollTo === 'function') {
      el.scrollTo({ top: el.scrollHeight });
    }
  }, [events.length, orphanApprovals.length]);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const distanceToBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    setShowScrollBottom(distanceToBottom > 120);
  };

  const scrollToBottom = () => {
    const el = scrollRef.current;
    if (el && typeof el.scrollTo === 'function') {
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    }
  };

  return (
    <div className="relative min-h-0 flex-1 overflow-hidden bg-white">
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        data-testid="message-stream"
        className="h-full overflow-y-auto px-5 pt-6 pb-10 sm:px-8"
      >
        <div className="mx-auto max-w-[1040px] space-y-6">
          {turns.length === 0 && orphanApprovals.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-[#E5E7EB] bg-[#FAFAFB] p-8 text-center text-xs text-[#9CA3AF]">
              会话已就绪，请在下方输入指令开始交互。
            </div>
          ) : (
            turns.map((turn) => {
              const isProfileSwitchOnlyTurn =
                !turn.userMessage &&
                turn.items.length > 0 &&
                turn.items.every((i) => i.kind === 'profile_switch');
              const showThinkingAfterDone = turn.isCompleted && turn.thoughtText.length > 0;
              const isInProgress = !turn.isCompleted && !isProfileSwitchOnlyTurn;
              const renderItems = groupConsecutiveToolCalls(turn.items);
              const toolCount = turn.items.filter((i) => i.kind === 'tool_call').length;
              const completedItem = [...turn.items]
                .reverse()
                .find((i) => i.kind === 'turn_completed');
              const totalTokens =
                completedItem?.kind === 'turn_completed' && completedItem.usage
                  ? (completedItem.usage.totalTokens ?? completedItem.usage.total_tokens)
                  : undefined;

              const footerMetaParts: string[] = [];
              if (turn.isCompleted) {
                if (turn.thoughtDurationSec) {
                  footerMetaParts.push(`用时 ${turn.thoughtDurationSec}s`);
                }
                if (toolCount > 0) {
                  footerMetaParts.push(`${toolCount} 次工具调用`);
                }
                if (totalTokens !== undefined) {
                  footerMetaParts.push(`Tokens: ${totalTokens}`);
                }
              }

              return (
                <div key={turn.key} className="space-y-3">
                  {turn.userMessage && (
                    <div className="flex justify-end">
                      <div className="max-w-[76%] space-y-2 rounded-[20px] border border-[#EAECEF] bg-[#F4F5F7] px-4 py-2.5 text-[14px] leading-relaxed text-[#1F2328]">
                        {turn.userMessage.images && turn.userMessage.images.length > 0 && (
                          <div className="flex flex-wrap gap-2">
                            {turn.userMessage.images.map((img, idx) => (
                              <button
                                key={`${turn.key}-img-${idx}`}
                                type="button"
                                onClick={() => setLightboxImage(img)}
                                title={img.name ?? '点击查看大图'}
                                className="overflow-hidden rounded-xl border border-[#E5E7EB] bg-white transition hover:opacity-90"
                              >
                                <img
                                  src={`data:${img.mimeType};base64,${img.data}`}
                                  alt={img.name ?? `附件图片 ${idx + 1}`}
                                  className="max-h-36 max-w-[200px] object-cover"
                                />
                              </button>
                            ))}
                          </div>
                        )}
                        {turn.userMessage.text.length > 0 && (
                          <div className="whitespace-pre-wrap">{turn.userMessage.text}</div>
                        )}
                      </div>
                    </div>
                  )}

                  {/* 思考块严格仅在 Turn 结束后才展示；进行中仅显示轻量状态指示 */}
                  {showThinkingAfterDone && (
                    <ThoughtBlock
                      text={turn.thoughtText}
                      chunkCount={turn.thoughtChunkCount}
                      durationSec={turn.thoughtDurationSec}
                    />
                  )}

                  {renderItems.map((item) => {
                    if (item.kind === 'tool_group') {
                      return <ToolActivityGroup key={item.key} items={item.items} />;
                    }

                    if (item.kind === 'approval') {
                      return <InlineApprovalCard key={item.key} approval={item.approval} />;
                    }

                    if (item.kind === 'profile_switch') {
                      return (
                        <div
                          key={item.key}
                          data-testid="profile-switch-divider"
                          className="flex items-center gap-3 py-1"
                        >
                          <div className="h-px flex-1 bg-[#EAECEF]" />
                          <span className="inline-flex items-center gap-1.5 rounded-full border border-[#E5E7EB] bg-[#F9FAFB] px-3 py-1 text-[11px] font-medium text-[#4B5563]">
                            {item.forked
                              ? `已从「${item.fromName}」复制并交接到「${item.toName}」`
                              : `已切换 Profile：${item.fromName} → ${item.toName}`}
                          </span>
                          <div className="h-px flex-1 bg-[#EAECEF]" />
                        </div>
                      );
                    }

                    if (item.kind === 'assistant') {
                      return (
                        <div key={item.key} className="pt-0.5">
                          <SafeMarkdownContent text={item.text} />
                        </div>
                      );
                    }

                    if (item.kind === 'turn_completed') {
                      return null;
                    }

                    if (item.kind === 'runtime_error') {
                      return (
                        <div
                          key={item.key}
                          className="flex items-start gap-2 rounded-xl border border-[#FECACA] bg-[#FEF2F2] px-3.5 py-2.5 text-xs text-[#B91C1C]"
                        >
                          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-[#DC2626]" />
                          <div>
                            <div className="font-medium">运行时异常：{item.message}</div>
                            <div className="mt-0.5 text-[11px] text-[#991B1B]">
                              再次发送消息将自动执行 session/load 恢复上下文。
                            </div>
                          </div>
                        </div>
                      );
                    }

                    return null;
                  })}

                  {isInProgress && (
                    <TurnWorkingIndicator turn={turn} sessionStatus={sessionStatus} />
                  )}

                  {!isProfileSwitchOnlyTurn && turn.isCompleted && footerMetaParts.length > 0 && (
                    <div className="flex items-center gap-1.5 pt-0.5 text-[11px] text-[#9CA3AF]">
                      <CheckCircle2 className="h-3 w-3 text-[#10B981]" />
                      <span>已完成</span>
                      {footerMetaParts.map((part) => (
                        <span key={part}>· {part}</span>
                      ))}
                    </div>
                  )}
                </div>
              );
            })
          )}

          {orphanApprovals.map((appr) => (
            <InlineApprovalCard key={`orphan-${appr.id}`} approval={appr} />
          ))}
        </div>
      </div>

      {showScrollBottom && (
        <div className="pointer-events-none absolute inset-x-0 bottom-3 flex justify-center">
          <button
            type="button"
            onClick={scrollToBottom}
            aria-label="回到底部"
            className="pointer-events-auto flex h-8 w-8 items-center justify-center rounded-full border border-[#E5E7EB] bg-white text-[#4B5563] shadow-[0_2px_8px_rgba(0,0,0,0.08)] transition hover:bg-[#F7F8FA] hover:text-[#111827]"
          >
            <ArrowDown className="h-4 w-4" />
          </button>
        </div>
      )}

      {lightboxImage && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="图片预览"
          onClick={() => setLightboxImage(null)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-6 backdrop-blur-xs"
        >
          <button
            type="button"
            aria-label="关闭图片预览"
            onClick={() => setLightboxImage(null)}
            className="absolute top-4 right-4 flex h-9 w-9 items-center justify-center rounded-full bg-white/90 text-[#111827] shadow hover:bg-white"
          >
            <X className="h-4 w-4" />
          </button>
          <img
            src={`data:${lightboxImage.mimeType};base64,${lightboxImage.data}`}
            alt={lightboxImage.name ?? '图片预览'}
            onClick={(e) => e.stopPropagation()}
            className="max-h-[85vh] max-w-[90vw] rounded-2xl bg-white object-contain shadow-2xl"
          />
        </div>
      )}
    </div>
  );
}
