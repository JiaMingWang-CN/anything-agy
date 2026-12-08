import crypto from 'node:crypto';
import {
  AppError,
  type ApprovalOption,
  type ApprovalPolicy,
  type ApprovalRecord,
} from '@anything-agy/protocol';
import type { SessionStore } from './session-store.js';

export interface PermissionDecision {
  outcome:
    | { outcome: 'selected'; optionId: string }
    | { outcome: 'cancelled' };
}

export interface PermissionRequestInput {
  sessionId: string;
  profileId: string;
  policy: ApprovalPolicy;
  rpcRequestId: string | number;
  toolName: string;
  toolTitle: string;
  toolKind: string;
  rawInput: unknown;
  options: ApprovalOption[];
}

interface PendingEntry {
  record: ApprovalRecord;
  sessionId: string;
  resolvePromise: (decision: PermissionDecision) => void;
  timer: ReturnType<typeof setTimeout>;
}

const DEFAULT_APPROVAL_TIMEOUT_MS = 600_000;

/**
 * Coordinates ACP permission requests across interactive, auto_allow, and auto_deny policies
 * with atomic SQLite persistence and timeout protection.
 */
export class ApprovalBroker {
  private readonly store: SessionStore;
  private readonly timeoutMs: number;
  private readonly onApprovalRequested?: (rec: ApprovalRecord) => void;
  private readonly onApprovalResolved?: (rec: ApprovalRecord) => void;
  private readonly pending = new Map<string, PendingEntry>();

  constructor(deps: {
    store: SessionStore;
    timeoutMs?: number;
    onApprovalRequested?: (rec: ApprovalRecord) => void;
    onApprovalResolved?: (rec: ApprovalRecord) => void;
  }) {
    this.store = deps.store;
    this.timeoutMs = deps.timeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS;
    this.onApprovalRequested = deps.onApprovalRequested;
    this.onApprovalResolved = deps.onApprovalResolved;
  }

  async handlePermissionRequest(input: PermissionRequestInput): Promise<PermissionDecision> {
    const id = crypto.randomUUID();
    const rec = this.store.createApproval({
      id,
      sessionId: input.sessionId,
      profileId: input.profileId,
      rpcRequestId: input.rpcRequestId,
      toolName: input.toolName,
      toolTitle: input.toolTitle,
      toolKind: input.toolKind,
      rawInput: input.rawInput,
      options: input.options,
    });

    if (input.policy === 'auto_allow') {
      // Strictly match allow_once to prevent cross-session persistence via allow_always.
      const opt = input.options.find((o) => o.kind === 'allow_once');
      if (opt) {
        const resolved = this.store.resolveApprovalRow(id, {
          status: 'allowed',
          selectedOptionId: opt.optionId,
          resolvedBy: 'policy',
        });
        this.onApprovalResolved?.(resolved);
        return { outcome: { outcome: 'selected', optionId: opt.optionId } };
      }
      const cancelled = this.store.resolveApprovalRow(id, {
        status: 'cancelled',
        resolvedBy: 'policy',
      });
      this.onApprovalResolved?.(cancelled);
      return { outcome: { outcome: 'cancelled' } };
    }

    if (input.policy === 'auto_deny') {
      // Strictly match reject_once to prevent cross-session persistence via reject_always.
      const opt = input.options.find((o) => o.kind === 'reject_once');
      if (opt) {
        const resolved = this.store.resolveApprovalRow(id, {
          status: 'denied',
          selectedOptionId: opt.optionId,
          resolvedBy: 'policy',
        });
        this.onApprovalResolved?.(resolved);
        return { outcome: { outcome: 'selected', optionId: opt.optionId } };
      }
      const cancelled = this.store.resolveApprovalRow(id, {
        status: 'cancelled',
        resolvedBy: 'policy',
      });
      this.onApprovalResolved?.(cancelled);
      return { outcome: { outcome: 'cancelled' } };
    }

    return new Promise<PermissionDecision>((resolvePromise) => {
      const timer = setTimeout(() => {
        this.handleTimeout(id);
      }, this.timeoutMs);

      this.pending.set(id, {
        record: rec,
        sessionId: input.sessionId,
        resolvePromise,
        timer,
      });

      this.onApprovalRequested?.(rec);
    });
  }

  resolve(approvalId: string, optionId: string): ApprovalRecord {
    const rec = this.store.getApproval(approvalId);
    const opt = rec.options.find((o) => o.optionId === optionId);
    if (!opt) {
      throw new AppError('VALIDATION_ERROR', `Invalid approval optionId: ${optionId}`, {
        approvalId,
        optionId,
      });
    }

    const status: 'allowed' | 'denied' = opt.kind.startsWith('reject') ? 'denied' : 'allowed';
    const updated = this.store.resolveApprovalRow(approvalId, {
      status,
      selectedOptionId: optionId,
      resolvedBy: 'user',
    });

    const entry = this.pending.get(approvalId);
    if (entry) {
      clearTimeout(entry.timer);
      this.pending.delete(approvalId);
      entry.resolvePromise({ outcome: { outcome: 'selected', optionId } });
    }

    this.onApprovalResolved?.(updated);
    return updated;
  }

  cancelPendingForSession(sessionId: string, reason: 'cancelled' | 'system' = 'cancelled'): number {
    const resolvedBy = reason === 'system' ? 'system' : 'user';
    const dbPending = this.store.listApprovals({ sessionId, status: 'pending' });
    let count = 0;

    for (const row of dbPending) {
      try {
        const updated = this.store.resolveApprovalRow(row.id, {
          status: 'cancelled',
          resolvedBy,
        });
        const entry = this.pending.get(row.id);
        if (entry) {
          clearTimeout(entry.timer);
          this.pending.delete(row.id);
          entry.resolvePromise({ outcome: { outcome: 'cancelled' } });
        }
        this.onApprovalResolved?.(updated);
        count += 1;
      } catch (err) {
        if (err instanceof AppError && err.code === 'CONFLICT') {
          continue;
        }
        throw err;
      }
    }

    for (const [id, entry] of this.pending.entries()) {
      if (entry.sessionId === sessionId) {
        clearTimeout(entry.timer);
        this.pending.delete(id);
        entry.resolvePromise({ outcome: { outcome: 'cancelled' } });
      }
    }

    return count;
  }

  hasPendingForProfile(profileId: string): boolean {
    return this.store.listApprovals({ profileId, status: 'pending' }).length > 0;
  }

  private handleTimeout(approvalId: string): void {
    const entry = this.pending.get(approvalId);
    if (!entry) {
      return;
    }
    this.pending.delete(approvalId);

    const rejectOpt = entry.record.options.find((o) => o.kind === 'reject_once');
    let updated: ApprovalRecord;
    try {
      updated = this.store.resolveApprovalRow(approvalId, {
        status: 'timed_out',
        selectedOptionId: rejectOpt?.optionId,
        resolvedBy: 'timeout',
      });
    } catch (err) {
      if (err instanceof AppError && err.code === 'CONFLICT') {
        return;
      }
      throw err;
    }

    const decision: PermissionDecision = rejectOpt
      ? { outcome: { outcome: 'selected', optionId: rejectOpt.optionId } }
      : { outcome: { outcome: 'cancelled' } };

    entry.resolvePromise(decision);
    this.onApprovalResolved?.(updated);
  }
}
