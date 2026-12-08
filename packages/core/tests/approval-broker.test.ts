import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApprovalRecord } from '@anything-agy/protocol';
import { ApprovalBroker, SessionStore } from '../src/index.js';

describe('ApprovalBroker', () => {
  let store: SessionStore;

  beforeEach(() => {
    store = new SessionStore(':memory:');
    store.createSession({
      id: 's1',
      profileId: 'p1',
      workspacePath: 'C:\\w',
      additionalDirs: [],
      title: 't',
      approvalPolicy: 'interactive',
      status: 'running',
      source: 'api',
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    store.close();
  });

  it('auto_allow strictly picks allow_once even when allow_always appears first', async () => {
    const resolvedEvents: ApprovalRecord[] = [];
    const requestedEvents: ApprovalRecord[] = [];
    const broker = new ApprovalBroker({
      store,
      onApprovalRequested: (r) => requestedEvents.push(r),
      onApprovalResolved: (r) => resolvedEvents.push(r),
    });

    const dec = await broker.handlePermissionRequest({
      sessionId: 's1',
      profileId: 'p1',
      policy: 'auto_allow',
      rpcRequestId: 'jetski-acp-front:9',
      toolName: 'run_command',
      toolTitle: 'ls',
      toolKind: 'execute',
      rawInput: {},
      options: [
        { optionId: 'always', name: 'Always', kind: 'allow_always' },
        { optionId: 'once', name: 'Allow', kind: 'allow_once' },
      ],
    });
    expect(dec).toEqual({ outcome: { outcome: 'selected', optionId: 'once' } });
    expect(requestedEvents).toHaveLength(0);
    expect(resolvedEvents).toHaveLength(1);
    expect(resolvedEvents[0]).toMatchObject({
      status: 'allowed',
      selectedOptionId: 'once',
      resolvedBy: 'policy',
      rpcRequestId: 'jetski-acp-front:9',
    });

    // If only allow_always exists, must cancel rather than persist approval
    const dec2 = await broker.handlePermissionRequest({
      sessionId: 's1',
      profileId: 'p1',
      policy: 'auto_allow',
      rpcRequestId: 10,
      toolName: 'run_command',
      toolTitle: 'ls',
      toolKind: 'execute',
      rawInput: {},
      options: [{ optionId: 'always', name: 'Always', kind: 'allow_always' }],
    });
    expect(dec2).toEqual({ outcome: { outcome: 'cancelled' } });
    expect(resolvedEvents).toHaveLength(2);
    expect(resolvedEvents[1]).toMatchObject({
      status: 'cancelled',
      resolvedBy: 'policy',
      rpcRequestId: 10,
    });
  });

  it('auto_deny strictly picks reject_once and cancels if absent', async () => {
    const resolvedEvents: ApprovalRecord[] = [];
    const broker = new ApprovalBroker({
      store,
      onApprovalResolved: (r) => resolvedEvents.push(r),
    });

    const dec1 = await broker.handlePermissionRequest({
      sessionId: 's1',
      profileId: 'p1',
      policy: 'auto_deny',
      rpcRequestId: 1,
      toolName: 'run_command',
      toolTitle: 'rm',
      toolKind: 'execute',
      rawInput: {},
      options: [
        { optionId: 'rej-always', name: 'Reject Always', kind: 'reject_always' },
        { optionId: 'rej-once', name: 'Reject Once', kind: 'reject_once' },
      ],
    });
    expect(dec1).toEqual({ outcome: { outcome: 'selected', optionId: 'rej-once' } });
    expect(resolvedEvents[0]).toMatchObject({
      status: 'denied',
      selectedOptionId: 'rej-once',
      resolvedBy: 'policy',
    });

    const dec2 = await broker.handlePermissionRequest({
      sessionId: 's1',
      profileId: 'p1',
      policy: 'auto_deny',
      rpcRequestId: 2,
      toolName: 'run_command',
      toolTitle: 'rm',
      toolKind: 'execute',
      rawInput: {},
      options: [{ optionId: 'rej-always', name: 'Reject Always', kind: 'reject_always' }],
    });
    expect(dec2).toEqual({ outcome: { outcome: 'cancelled' } });
    expect(resolvedEvents[1]).toMatchObject({
      status: 'cancelled',
      resolvedBy: 'policy',
    });
  });

  it('resolves interactive request once, rejects concurrent second resolve with CONFLICT, and times out safely', async () => {
    vi.useFakeTimers();
    const requested: string[] = [];
    const resolved: ApprovalRecord[] = [];
    const broker = new ApprovalBroker({
      store,
      timeoutMs: 5000,
      onApprovalRequested: (r) => requested.push(r.id),
      onApprovalResolved: (r) => resolved.push(r),
    });

    const p1 = broker.handlePermissionRequest({
      sessionId: 's1',
      profileId: 'p1',
      policy: 'interactive',
      rpcRequestId: 'rpc-1',
      toolName: 'edit_file',
      toolTitle: 'a.ts',
      toolKind: 'edit',
      rawInput: {},
      options: [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
      ],
    });
    const aid = requested[0]!;
    expect(broker.hasPendingForProfile('p1')).toBe(true);

    // Invalid optionId throws VALIDATION_ERROR without resolving
    try {
      broker.resolve(aid, 'non-existent');
      expect.unreachable('should throw VALIDATION_ERROR');
    } catch (err) {
      expect(err).toMatchObject({ code: 'VALIDATION_ERROR', statusCode: 400 });
    }
    expect(broker.hasPendingForProfile('p1')).toBe(true);

    const rec = broker.resolve(aid, 'allow');
    expect(rec.status).toBe('allowed');
    expect(broker.hasPendingForProfile('p1')).toBe(false);

    // Second concurrent resolve throws CONFLICT
    try {
      broker.resolve(aid, 'deny');
      expect.unreachable('should throw CONFLICT');
    } catch (err) {
      expect(err).toMatchObject({ code: 'CONFLICT', statusCode: 409 });
    }
    await expect(p1).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } });
    expect(resolved).toHaveLength(1);

    // Timeout with reject_once
    const p2 = broker.handlePermissionRequest({
      sessionId: 's1',
      profileId: 'p1',
      policy: 'interactive',
      rpcRequestId: 'rpc-2',
      toolName: 'run_command',
      toolTitle: 'rm',
      toolKind: 'execute',
      rawInput: {},
      options: [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
      ],
    });
    await vi.advanceTimersByTimeAsync(5001);
    await expect(p2).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } });
    expect(store.getApproval(requested[1]!).status).toBe('timed_out');
    expect(store.getApproval(requested[1]!).resolvedBy).toBe('timeout');

    // Timeout without reject_once falls back to cancelled
    const p3 = broker.handlePermissionRequest({
      sessionId: 's1',
      profileId: 'p1',
      policy: 'interactive',
      rpcRequestId: 'rpc-3',
      toolName: 'run_command',
      toolTitle: 'ls',
      toolKind: 'execute',
      rawInput: {},
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
    });
    await vi.advanceTimersByTimeAsync(5001);
    await expect(p3).resolves.toEqual({ outcome: { outcome: 'cancelled' } });
    expect(store.getApproval(requested[2]!).status).toBe('timed_out');
  });

  it('cancels both in-memory and DB-only pending approvals for a session', async () => {
    const resolved: ApprovalRecord[] = [];
    const requested: string[] = [];
    const broker = new ApprovalBroker({
      store,
      timeoutMs: 60_000,
      onApprovalRequested: (r) => requested.push(r.id),
      onApprovalResolved: (r) => resolved.push(r),
    });

    // DB-only orphaned pending approval
    store.createApproval({
      id: 'orphan-1',
      sessionId: 's1',
      profileId: 'p1',
      rpcRequestId: 99,
      toolName: 'run_command',
      toolTitle: 'git status',
      toolKind: 'execute',
      rawInput: {},
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
    });

    const pLive = broker.handlePermissionRequest({
      sessionId: 's1',
      profileId: 'p1',
      policy: 'interactive',
      rpcRequestId: 'live-1',
      toolName: 'edit_file',
      toolTitle: 'b.ts',
      toolKind: 'edit',
      rawInput: {},
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
    });

    const cancelledCount = broker.cancelPendingForSession('s1', 'system');
    expect(cancelledCount).toBe(2);
    await expect(pLive).resolves.toEqual({ outcome: { outcome: 'cancelled' } });

    expect(store.getApproval('orphan-1')).toMatchObject({
      status: 'cancelled',
      resolvedBy: 'system',
    });
    expect(store.getApproval(requested[0]!)).toMatchObject({
      status: 'cancelled',
      resolvedBy: 'system',
    });
    expect(resolved).toHaveLength(2);
    expect(broker.hasPendingForProfile('p1')).toBe(false);
  });
});
