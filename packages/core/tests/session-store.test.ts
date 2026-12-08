import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AppError } from '@anything-agy/protocol';
import { SessionStore } from '../src/index.js';

describe('SessionStore', () => {
  let tmpDir: string;
  let store: SessionStore;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-wb-session-store-'));
    store = new SessionStore(path.join(tmpDir, 'nested', 'app.db'));
  });

  afterEach(async () => {
    store.close();
    await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  });

  it('creates, gets, lists, and partially updates sessions without clobbering fields', () => {
    const s1 = store.createSession({
      id: 'sess-1',
      profileId: 'prof-a',
      workspacePath: 'C:\\repo-a',
      additionalDirs: ['C:\\extra'],
      title: 'First',
      modelId: 'gemini-2.5-pro',
      thoughtLevel: 'high',
      mode: 'default',
      approvalPolicy: 'interactive',
      status: 'idle',
      source: 'web',
    });

    expect(s1.id).toBe('sess-1');
    expect(s1.additionalDirs).toEqual(['C:\\extra']);
    expect(s1.modelId).toBe('gemini-2.5-pro');
    expect(s1.thoughtLevel).toBe('high');
    expect(s1.mode).toBe('default');

    const s2 = store.createSession({
      id: 'sess-2',
      profileId: 'prof-b',
      workspacePath: 'C:\\repo-b',
      additionalDirs: [],
      title: 'Second',
      approvalPolicy: 'auto_allow',
      status: 'running',
      source: 'api',
    });

    expect(s2.modelId).toBeUndefined();
    expect(s2.thoughtLevel).toBeUndefined();
    expect(s2.mode).toBeUndefined();

    expect(() => store.getSession('missing')).toThrowError(AppError);
    expect(() => store.getSession('missing')).toThrowError(/missing/);

    try {
      store.getSession('missing');
    } catch (err) {
      expect(err).toMatchObject({ code: 'NOT_FOUND', statusCode: 404 });
    }

    const updated = store.updateSession('sess-1', { status: 'running' });
    expect(updated.status).toBe('running');
    expect(updated.title).toBe('First');
    expect(updated.modelId).toBe('gemini-2.5-pro');
    expect(updated.thoughtLevel).toBe('high');
    expect(updated.mode).toBe('default');

    // Ordered by updated_at DESC (sess-1 was updated most recently)
    const all = store.listSessions();
    expect(all.map((s) => s.id)).toEqual(['sess-1', 'sess-2']);
    expect(store.listSessions({ profileId: 'prof-b' }).map((s) => s.id)).toEqual(['sess-2']);
    expect(store.listSessions({ status: 'running' })).toHaveLength(2);
    expect(store.listSessions({ profileId: 'prof-a', status: 'idle' })).toHaveLength(0);
  });

  it('appends events and supports afterSeq cursor without truncating when limit is omitted', () => {
    store.createSession({
      id: 'sess-events',
      profileId: 'prof-a',
      workspacePath: 'C:\\repo',
      additionalDirs: [],
      title: 'Events',
      approvalPolicy: 'interactive',
      status: 'running',
      source: 'web',
    });

    const seqs: number[] = [];
    for (let i = 1; i <= 150; i += 1) {
      const ev = store.appendEvent('sess-events', 'agent_message_chunk', { index: i });
      seqs.push(ev.seq);
    }

    // Strictly ascending
    for (let i = 1; i < seqs.length; i += 1) {
      expect(seqs[i]!).toBeGreaterThan(seqs[i - 1]!);
    }

    // Default listEvents returns ALL 150 events without truncation
    const all = store.listEvents('sess-events');
    expect(all).toHaveLength(150);
    expect(all[0]!.payload).toEqual({ index: 1 });
    expect(all[149]!.payload).toEqual({ index: 150 });

    // afterSeq filters strictly seq > afterSeq
    const after145 = store.listEvents('sess-events', { afterSeq: seqs[144]! });
    expect(after145).toHaveLength(5);
    expect(after145.map((e) => e.payload.index)).toEqual([146, 147, 148, 149, 150]);

    // explicit limit works
    const limited = store.listEvents('sess-events', { afterSeq: seqs[0]!, limit: 3 });
    expect(limited).toHaveLength(3);
    expect(limited.map((e) => e.payload.index)).toEqual([2, 3, 4]);
  });

  it('preserves string vs number rpcRequestId and cascades deletes on session/profile', () => {
    store.createSession({
      id: 's-del-1',
      profileId: 'prof-x',
      workspacePath: 'C:\\repo',
      additionalDirs: [],
      title: 'Del 1',
      approvalPolicy: 'interactive',
      status: 'waiting_approval',
      source: 'web',
    });
    store.createSession({
      id: 's-del-2',
      profileId: 'prof-x',
      workspacePath: 'C:\\repo',
      additionalDirs: [],
      title: 'Del 2',
      approvalPolicy: 'interactive',
      status: 'idle',
      source: 'api',
    });

    store.appendEvent('s-del-1', 'user_message', { text: 'hi' });
    store.appendEvent('s-del-2', 'user_message', { text: 'hello' });

    const aStr = store.createApproval({
      id: 'app-str',
      sessionId: 's-del-1',
      profileId: 'prof-x',
      rpcRequestId: 'jetski-acp-front:9',
      toolName: 'run_command',
      toolTitle: 'ls',
      toolKind: 'execute',
      rawInput: { cmd: 'ls' },
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
    });
    const aNum = store.createApproval({
      id: 'app-num',
      sessionId: 's-del-2',
      profileId: 'prof-x',
      rpcRequestId: 10,
      toolName: 'edit_file',
      toolTitle: 'a.ts',
      toolKind: 'edit',
      rawInput: undefined,
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
    });

    expect(typeof aStr.rpcRequestId).toBe('string');
    expect(aStr.rpcRequestId).toBe('jetski-acp-front:9');
    expect(typeof store.getApproval('app-str').rpcRequestId).toBe('string');
    expect(store.getApproval('app-str').rpcRequestId).toBe('jetski-acp-front:9');

    expect(typeof aNum.rpcRequestId).toBe('number');
    expect(aNum.rpcRequestId).toBe(10);
    expect(typeof store.getApproval('app-num').rpcRequestId).toBe('number');
    expect(store.getApproval('app-num').rpcRequestId).toBe(10);

    // Deleting s-del-1 cascades to its events & approvals
    store.deleteSession('s-del-1');
    expect(store.listEvents('s-del-1')).toHaveLength(0);
    expect(() => store.getApproval('app-str')).toThrowError(AppError);
    expect(store.listApprovals({ sessionId: 's-del-1' })).toHaveLength(0);

    // s-del-2 still intact
    expect(store.listEvents('s-del-2')).toHaveLength(1);
    expect(store.getApproval('app-num').id).toBe('app-num');

    // deleteSessionsByProfile cascades remaining profile sessions
    store.deleteSessionsByProfile('prof-x');
    expect(store.listSessions({ profileId: 'prof-x' })).toHaveLength(0);
    expect(store.listEvents('s-del-2')).toHaveLength(0);
    expect(store.listApprovals({ profileId: 'prof-x' })).toHaveLength(0);
  });

  it('enforces atomic resolveApprovalRow and recovers orphaned active states on startup', () => {
    store.createSession({
      id: 's-run',
      profileId: 'p1',
      workspacePath: 'C:\\w',
      additionalDirs: [],
      title: 'Running',
      approvalPolicy: 'interactive',
      status: 'running',
      source: 'web',
    });
    store.createSession({
      id: 's-wait',
      profileId: 'p1',
      workspacePath: 'C:\\w',
      additionalDirs: [],
      title: 'Waiting',
      approvalPolicy: 'interactive',
      status: 'waiting_approval',
      source: 'api',
    });
    store.createSession({
      id: 's-idle',
      profileId: 'p1',
      workspacePath: 'C:\\w',
      additionalDirs: [],
      title: 'Idle',
      approvalPolicy: 'interactive',
      status: 'idle',
      source: 'web',
    });

    store.createApproval({
      id: 'a-pending-1',
      sessionId: 's-wait',
      profileId: 'p1',
      rpcRequestId: 'r-1',
      toolName: 'run_command',
      toolTitle: 'pwd',
      toolKind: 'execute',
      rawInput: {},
      options: [{ optionId: 'o1', name: 'Allow', kind: 'allow_once' }],
    });
    store.createApproval({
      id: 'a-done',
      sessionId: 's-idle',
      profileId: 'p1',
      rpcRequestId: 2,
      toolName: 'run_command',
      toolTitle: 'echo',
      toolKind: 'execute',
      rawInput: {},
      options: [{ optionId: 'o1', name: 'Allow', kind: 'allow_once' }],
    });

    // Missing approval throws NOT_FOUND
    try {
      store.resolveApprovalRow('no-such-id', {
        status: 'allowed',
        selectedOptionId: 'o1',
        resolvedBy: 'user',
      });
      expect.unreachable('should have thrown NOT_FOUND');
    } catch (err) {
      expect(err).toMatchObject({ code: 'NOT_FOUND', statusCode: 404 });
    }

    // First resolve succeeds, second throws CONFLICT
    const first = store.resolveApprovalRow('a-done', {
      status: 'allowed',
      selectedOptionId: 'o1',
      resolvedBy: 'user',
    });
    expect(first.status).toBe('allowed');
    expect(first.selectedOptionId).toBe('o1');
    expect(first.resolvedBy).toBe('user');
    expect(first.resolvedAt).toBeDefined();

    try {
      store.resolveApprovalRow('a-done', {
        status: 'denied',
        resolvedBy: 'user',
      });
      expect.unreachable('should have thrown CONFLICT');
    } catch (err) {
      expect(err).toMatchObject({ code: 'CONFLICT', statusCode: 409 });
    }

    // Recover orphaned states
    const rec = store.recoverOrphanedStates();
    expect(rec.recoveredSessions.sort()).toEqual(['s-run', 's-wait']);
    expect(rec.cancelledApprovals).toBe(1);

    expect(store.getSession('s-run').status).toBe('error');
    expect(store.getSession('s-wait').status).toBe('error');
    expect(store.getSession('s-idle').status).toBe('idle');

    const runEvents = store.listEvents('s-run');
    expect(runEvents).toHaveLength(1);
    expect(runEvents[0]!.eventType).toBe('runtime_error');
    expect(runEvents[0]!.payload.recovered).toBe(true);

    const waitEvents = store.listEvents('s-wait');
    expect(waitEvents).toHaveLength(1);
    expect(waitEvents[0]!.eventType).toBe('runtime_error');

    const cancelled = store.getApproval('a-pending-1');
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.resolvedBy).toBe('system');
    expect(cancelled.resolvedAt).toBeDefined();
    expect(store.getApproval('a-done').status).toBe('allowed');
  });
});
