import type { ApprovalRecord } from './schemas.js';

export type SessionEventType =
  | 'user_message'
  | 'agent_thought_chunk'
  | 'agent_message_chunk'
  | 'tool_call'
  | 'tool_call_update'
  | 'session_info_update'
  | 'usage_update'
  | 'available_commands_update'
  | 'approval_requested'
  | 'approval_resolved'
  | 'turn_completed'
  | 'runtime_error';

export interface NormalizedSessionEvent {
  seq: number;
  sessionId: string;
  eventType: SessionEventType;
  payload: Record<string, unknown>;
  createdAt: string;
}

export type GlobalSseEvent =
  | { type: 'session_event'; event: NormalizedSessionEvent }
  | { type: 'approval_requested' | 'approval_resolved'; approval: ApprovalRecord }
  | {
      type: 'profile_status';
      profileId: string;
      status: 'stopped' | 'running' | 'restart_pending';
    };

export function formatSseFrame(opts: {
  id?: string | number;
  event: string;
  data: unknown;
}): string {
  const lines: string[] = [];
  if (opts.id !== undefined) {
    lines.push(`id: ${String(opts.id)}`);
  }
  lines.push(`event: ${opts.event}`);
  lines.push(`data: ${JSON.stringify(opts.data)}`);
  return `${lines.join('\n')}\n\n`;
}
