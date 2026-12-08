import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GlobalSseEvent, NormalizedSessionEvent } from '@anything-agy/protocol';
import {
  WorkbenchEngine,
  WorkbenchEventBus,
  type PromptSyncResult,
} from '../src/index.js';

const RM_OPTIONS = { recursive: true, force: true, maxRetries: 5, retryDelay: 150 } as const;

interface MockChild extends EventEmitter {
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  pid: number;
  kill: ReturnType<typeof vi.fn>;
}

interface RecordedRpc {
  method: string;
  id?: string | number;
  params?: Record<string, unknown>;
}

function writeJsonLine(stream: PassThrough, obj: Record<string, unknown>): void {
  stream.write(`${JSON.stringify(obj)}\n`);
}

function createMockAcpSpawn(opts?: {
  onRpc?: (
    msg: Record<string, unknown>,
    ctx: { child: MockChild; processIndex: number; rpcs: RecordedRpc[] },
  ) => boolean | void;
}) {
  let nextPid = 60000;
  let nextSessionNum = 0;
  const children: MockChild[] = [];
  const allRpcs: Array<{ processIndex: number; method: string; params?: Record<string, unknown> }> = [];

  const spawnFn = vi.fn(() => {
    const processIndex = children.length;
    const child = new EventEmitter() as MockChild;
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.pid = ++nextPid;
    child.kill = vi.fn(() => true);
    const rpcs: RecordedRpc[] = [];

    let buf = '';
    child.stdin.on('data', (chunk: Buffer | string) => {
      buf += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';

      for (const raw of lines) {
        const line = raw.replace(/\r$/, '').trim();
        if (!line) continue;
        const msg = JSON.parse(line) as Record<string, unknown>;
        const method = typeof msg.method === 'string' ? msg.method : '';
        const params =
          msg.params && typeof msg.params === 'object'
            ? (msg.params as Record<string, unknown>)
            : undefined;
        if (method) {
          rpcs.push({
            method,
            ...(msg.id !== undefined ? { id: msg.id as string | number } : {}),
            ...(params !== undefined ? { params } : {}),
          });
          allRpcs.push({
            processIndex,
            method,
            ...(params !== undefined ? { params } : {}),
          });
        }

        if (opts?.onRpc?.(msg, { child, processIndex, rpcs })) {
          continue;
        }

        if (msg.id === undefined) continue;

        if (method === 'initialize') {
          writeJsonLine(child.stdout, {
            jsonrpc: '2.0',
            id: msg.id,
            result: { protocolVersion: 1 },
          });
        } else if (method === 'session/new') {
          const sessionId = `sess-${++nextSessionNum}`;
          writeJsonLine(child.stdout, {
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              sessionId,
              models: { availableModels: [{ modelId: 'm1', name: 'Model 1' }] },
              modes: [{ id: 'default', name: 'Default' }],
              configOptions: [
                {
                  id: 'model',
                  name: 'Model',
                  currentValue: 'm1',
                  options: [{ value: 'm1', name: 'Model 1' }],
                },
              ],
            },
          });
        } else if (method === 'session/prompt') {
          const sid = String(params?.sessionId ?? '');
          writeJsonLine(child.stdout, {
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: sid,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'Hello ' },
              },
            },
          });
          writeJsonLine(child.stdout, {
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: sid,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'world!' },
              },
            },
          });
          writeJsonLine(child.stdout, {
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              stopReason: 'end_turn',
              usage: { inputTokens: 10, outputTokens: 5 },
            },
          });
        } else {
          writeJsonLine(child.stdout, {
            jsonrpc: '2.0',
            id: msg.id,
            result: {},
          });
        }
      }
    });

    child.stdin.on('finish', () => {
      queueMicrotask(() => {
        child.emit('exit', 0, null);
      });
    });

    children.push(child);
    return child as unknown as ChildProcess;
  });

  return { spawnFn, children, allRpcs };
}

describe('WorkbenchEventBus', () => {
  it('isolates listener errors and routes session_event to matching session subscribers', () => {
    const bus = new WorkbenchEventBus();
    const globalSeen: GlobalSseEvent[] = [];
    const sess1Seen: NormalizedSessionEvent[] = [];
    const sess2Seen: NormalizedSessionEvent[] = [];

    bus.subscribeAll(() => {
      throw new Error('boom-all');
    });
    const unsubAll = bus.subscribeAll((ev) => globalSeen.push(ev));
    bus.subscribeSession('s1', () => {
      throw new Error('boom-session');
    });
    const unsubS1 = bus.subscribeSession('s1', (ev) => sess1Seen.push(ev));
    const unsubS2 = bus.subscribeSession('s2', (ev) => sess2Seen.push(ev));

    const event: NormalizedSessionEvent = {
      seq: 1,
      sessionId: 's1',
      eventType: 'user_message',
      payload: { text: 'hi' },
      createdAt: new Date().toISOString(),
    };

    bus.publish({ type: 'session_event', event });
    bus.publish({ type: 'profile_status', profileId: 'p1', status: 'running' });

    expect(globalSeen).toHaveLength(2);
    expect(sess1Seen).toEqual([event]);
    expect(sess2Seen).toEqual([]);

    unsubAll();
    unsubS1();
    unsubS2();
    bus.publish({ type: 'session_event', event });
    expect(globalSeen).toHaveLength(2);
    expect(sess1Seen).toHaveLength(1);
  });
});

describe('WorkbenchEngine', () => {
  let tmpHome: string;
  let workspaceDir: string;
  let engine: WorkbenchEngine | undefined;

  beforeEach(async () => {
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-wb-engine-'));
    workspaceDir = path.join(tmpHome, 'repo');
    await fs.mkdir(workspaceDir, { recursive: true });
  });

  afterEach(async () => {
    await engine?.shutdown().catch(() => undefined);
    engine = undefined;
    vi.useRealTimers();
    await fs.rm(tmpHome, RM_OPTIONS);
  });

  it('validates workspace paths, enforces per-session serialization + cross-session concurrency, and persists ordered events', async () => {
    let resolvePrompt1!: () => void;
    const prompt1Gate = new Promise<void>((r) => {
      resolvePrompt1 = r;
    });
    const { spawnFn, allRpcs } = createMockAcpSpawn({
      onRpc: (msg, { child }) => {
        if (msg.method === 'session/prompt') {
          const params = msg.params as { sessionId: string };
          if (params.sessionId === 'sess-1') {
            void prompt1Gate.then(() => {
              writeJsonLine(child.stdout, {
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId: 'sess-1',
                  update: {
                    sessionUpdate: 'agent_message_chunk',
                    content: { type: 'text', text: 'Done 1' },
                  },
                },
              });
              writeJsonLine(child.stdout, {
                jsonrpc: '2.0',
                id: msg.id,
                result: { stopReason: 'end_turn' },
              });
            });
            return true;
          }
          // sess-2 resolves immediately even while sess-1 is blocked
          writeJsonLine(child.stdout, {
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: params.sessionId,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'Fast 2' },
              },
            },
          });
          writeJsonLine(child.stdout, {
            jsonrpc: '2.0',
            id: msg.id,
            result: { stopReason: 'end_turn' },
          });
          return true;
        }
        return false;
      },
    });

    engine = new WorkbenchEngine({
      homeDir: tmpHome,
      spawnFn: spawnFn as unknown as typeof import('node:child_process').spawn,
    });
    await engine.profiles.createProfile({ id: 'dev', name: 'Dev' });

    // Invalid workspacePath / additionalDirs rejected with VALIDATION_ERROR
    await expect(
      engine.createSession({ profileId: 'dev', workspacePath: 'relative/path' }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', statusCode: 400 });

    const filePath = path.join(tmpHome, 'not-a-dir.txt');
    await fs.writeFile(filePath, 'hi');
    await expect(
      engine.createSession({ profileId: 'dev', workspacePath: filePath }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', statusCode: 400 });

    await expect(
      engine.createSession({
        profileId: 'dev',
        workspacePath: workspaceDir,
        additionalDirs: [path.join(tmpHome, 'missing-dir')],
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', statusCode: 400 });

    const s1 = await engine.createSession({
      profileId: 'dev',
      workspacePath: workspaceDir,
      modelId: 'gemini-2.5-pro',
      thoughtLevel: 'high',
      mode: 'accept-edits',
    });
    const s2 = await engine.createSession({
      profileId: 'dev',
      workspacePath: workspaceDir,
    });

    // Verify strict model -> thought_level -> mode order
    const configRpcs = allRpcs
      .filter((r) => r.method === 'session/set_config_option')
      .map((r) => [r.params?.configId, r.params?.value]);
    expect(configRpcs).toEqual([
      ['model', 'gemini-2.5-pro'],
      ['thought_level', 'high'],
      ['mode', 'accept-edits'],
    ]);

    const p1Promise = engine.sendPrompt(s1.id, { text: 'First turn', wait: true });

    // Wait briefly until s1 enters running state
    await vi.waitFor(() => {
      expect(engine!.sessions.getSession(s1.id).status).toBe('running');
    });

    // Same session concurrent prompt -> CONFLICT (409)
    await expect(engine.sendPrompt(s1.id, { text: 'Second turn' })).rejects.toMatchObject({
      code: 'CONFLICT',
      statusCode: 409,
    });

    // Different session runs concurrently without waiting for s1
    const r2 = (await engine.sendPrompt(s2.id, {
      text: 'Concurrent turn',
      wait: true,
    })) as PromptSyncResult;
    expect(r2.status).toBe('completed');
    expect(r2.finalText).toBe('Fast 2');

    resolvePrompt1();
    const r1 = (await p1Promise) as PromptSyncResult;
    expect(r1.status).toBe('completed');
    expect(r1.finalText).toBe('Done 1');

    const events = engine.sessions.listEvents(s1.id);
    expect(events.map((e) => e.eventType)).toEqual([
      'user_message',
      'agent_message_chunk',
      'turn_completed',
    ]);
    expect(events[0]!.payload).toMatchObject({ turnId: r1.turnId, text: 'First turn' });
  });

  it('transitions interactive session to waiting_approval, persists approval events, and resumes running -> idle on resolve', async () => {
    const { spawnFn } = createMockAcpSpawn({
      onRpc: (msg, { child }) => {
        if (msg.method === 'session/prompt') {
          const params = msg.params as { sessionId: string };
          writeJsonLine(child.stdout, {
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: params.sessionId,
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: 'tc-1',
                title: 'Run shell',
                kind: 'execute',
              },
            },
          });
          writeJsonLine(child.stdout, {
            jsonrpc: '2.0',
            id: 'jetski-perm-1',
            method: 'session/request_permission',
            params: {
              sessionId: params.sessionId,
              toolCall: { toolCallId: 'tc-1', title: 'Run shell', kind: 'execute', rawInput: { cmd: 'ls' } },
              options: [
                { optionId: 'allow-1', name: 'Allow once', kind: 'allow_once' },
                { optionId: 'deny-1', name: 'Deny once', kind: 'reject_once' },
              ],
            },
          });

          // Wait for permission response from client
          const onStdin = (chunk: Buffer | string) => {
            const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
            if (text.includes('"jetski-perm-1"')) {
              child.stdin.off('data', onStdin);
              writeJsonLine(child.stdout, {
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId: params.sessionId,
                  update: {
                    sessionUpdate: 'agent_message_chunk',
                    content: { type: 'text', text: 'Executed safely' },
                  },
                },
              });
              writeJsonLine(child.stdout, {
                jsonrpc: '2.0',
                id: msg.id,
                result: { stopReason: 'end_turn', usage: { totalTokens: 42 } },
              });
            }
          };
          child.stdin.on('data', onStdin);
          return true;
        }
        return false;
      },
    });

    engine = new WorkbenchEngine({
      homeDir: tmpHome,
      spawnFn: spawnFn as unknown as typeof import('node:child_process').spawn,
    });
    await engine.profiles.createProfile({
      id: 'dev',
      name: 'Dev',
      defaultApprovalPolicy: 'interactive',
    });

    const session = await engine.createSession({
      profileId: 'dev',
      workspacePath: workspaceDir,
    });

    const sessionBusEvents: NormalizedSessionEvent[] = [];
    const globalBusEvents: GlobalSseEvent[] = [];
    engine.events.subscribeSession(session.id, (ev) => sessionBusEvents.push(ev));
    engine.events.subscribeAll((ev) => globalBusEvents.push(ev));

    const promptPromise = engine.sendPrompt(session.id, {
      text: 'List files',
      wait: true,
    });

    await vi.waitFor(() => {
      expect(engine!.sessions.getSession(session.id).status).toBe('waiting_approval');
    });

    const pending = engine.sessions.listApprovals({ sessionId: session.id, status: 'pending' });
    expect(pending).toHaveLength(1);
    expect(pending[0]!.rpcRequestId).toBe('jetski-perm-1');

    engine.resolveApproval(pending[0]!.id, 'allow-1');
    expect(engine.sessions.getSession(session.id).status).toBe('running');

    const result = (await promptPromise) as PromptSyncResult;
    expect(result.status).toBe('completed');
    expect(result.finalText).toBe('Executed safely');
    expect(result.usage).toEqual({ totalTokens: 42 });
    expect(result.toolCalls).toHaveLength(1);
    expect(result.approvals).toHaveLength(1);
    expect(result.approvals[0]!.status).toBe('allowed');
    expect(engine.sessions.getSession(session.id).status).toBe('idle');

    const storedEvents = engine.sessions.listEvents(session.id);
    expect(storedEvents.map((e) => e.eventType)).toEqual([
      'user_message',
      'tool_call',
      'approval_requested',
      'approval_resolved',
      'agent_message_chunk',
      'turn_completed',
    ]);
    expect(sessionBusEvents.map((e) => e.eventType)).toEqual(
      storedEvents.map((e) => e.eventType),
    );
    expect(globalBusEvents.some((e) => e.type === 'approval_requested')).toBe(true);
    expect(globalBusEvents.some((e) => e.type === 'approval_resolved')).toBe(true);
  });

  it('handles wait=true timeout without stopping background turn and respects cancelOnDisconnect flag', async () => {
    let releasePrompt!: () => void;
    const { spawnFn, allRpcs } = createMockAcpSpawn({
      onRpc: (msg, { child }) => {
        if (msg.method === 'session/prompt') {
          const params = msg.params as { sessionId: string };
          releasePrompt = () => {
            writeJsonLine(child.stdout, {
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: params.sessionId,
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'Finished later' },
                },
              },
            });
            writeJsonLine(child.stdout, {
              jsonrpc: '2.0',
              id: msg.id,
              result: { stopReason: 'end_turn' },
            });
          };
          return true;
        }
        return false;
      },
    });

    engine = new WorkbenchEngine({
      homeDir: tmpHome,
      spawnFn: spawnFn as unknown as typeof import('node:child_process').spawn,
    });
    await engine.profiles.createProfile({ id: 'dev', name: 'Dev' });
    const session = await engine.createSession({
      profileId: 'dev',
      workspacePath: workspaceDir,
    });

    // 1. Timeout returns running + timedOut: true while background continues; abort with cancelOnDisconnect=false does NOT cancel
    const ctrl1 = new AbortController();
    const waitPromise = engine.sendPrompt(session.id, {
      text: 'Long task',
      wait: true,
      timeoutMs: 80,
      cancelOnDisconnect: false,
      signal: ctrl1.signal,
    });
    ctrl1.abort();

    const timedOutResult = (await waitPromise) as PromptSyncResult;
    expect(timedOutResult.status).toBe('running');
    expect(timedOutResult.timedOut).toBe(true);
    expect(allRpcs.filter((r) => r.method === 'session/cancel')).toHaveLength(0);
    expect(engine.sessions.getSession(session.id).status).toBe('running');

    // Background turn finishes normally
    releasePrompt();
    await vi.waitFor(() => {
      expect(engine!.sessions.getSession(session.id).status).toBe('idle');
    });

    // 2. Abort with cancelOnDisconnect=true triggers session/cancel
    const ctrl2 = new AbortController();
    const cancelWait = engine.sendPrompt(session.id, {
      text: 'Cancelable task',
      wait: true,
      timeoutMs: 5000,
      cancelOnDisconnect: true,
      signal: ctrl2.signal,
    });

    await vi.waitFor(() => {
      expect(engine!.sessions.getSession(session.id).status).toBe('running');
    });
    ctrl2.abort();

    const cancelledResult = (await cancelWait) as PromptSyncResult;
    expect(cancelledResult.status).toBe('cancelled');
    expect(allRpcs.filter((r) => r.method === 'session/cancel')).toHaveLength(1);
    expect(engine.sessions.getSession(session.id).status).toBe('idle');
  });

  it('recovers from ACP crash, heals orphaned DB state on daemon restart, and auto-runs session/load with config replay', async () => {
    const { spawnFn, children, allRpcs } = createMockAcpSpawn({
      onRpc: (msg, { child, processIndex }) => {
        if (msg.method === 'session/prompt' && processIndex === 0) {
          const params = msg.params as { sessionId: string };
          writeJsonLine(child.stdout, {
            jsonrpc: '2.0',
            id: 'perm-crash',
            method: 'session/request_permission',
            params: {
              sessionId: params.sessionId,
              toolCall: { title: 'Edit', kind: 'edit' },
              options: [{ optionId: 'a1', name: 'Allow', kind: 'allow_once' }],
            },
          });
          return true;
        }
        return false;
      },
    });

    engine = new WorkbenchEngine({
      homeDir: tmpHome,
      spawnFn: spawnFn as unknown as typeof import('node:child_process').spawn,
    });
    await engine.profiles.createProfile({ id: 'dev', name: 'Dev' });
    const session = await engine.createSession({
      profileId: 'dev',
      workspacePath: workspaceDir,
      modelId: 'model-x',
      thoughtLevel: 'max',
      mode: 'plan',
    });

    const pCrash = engine.sendPrompt(session.id, {
      text: 'Crash during approval',
      wait: true,
    });

    await vi.waitFor(() => {
      expect(engine!.sessions.getSession(session.id).status).toBe('waiting_approval');
    });

    // Simulate unexpected ACP crash
    children[0]!.stderr.write('fatal segfault');
    children[0]!.emit('exit', 139, null);

    const crashResult = (await pCrash) as PromptSyncResult;
    expect(crashResult.status).toBe('error');
    expect(engine.sessions.getSession(session.id).status).toBe('error');
    const approvalsAfterCrash = engine.sessions.listApprovals({ sessionId: session.id });
    expect(approvalsAfterCrash[0]!.status).toBe('cancelled');
    expect(approvalsAfterCrash[0]!.resolvedBy).toBe('system');
    expect(
      engine.sessions.listEvents(session.id).some((e) => e.eventType === 'runtime_error'),
    ).toBe(true);

    // Send prompt after crash -> spawns new process, calls session/load + config replay
    const postCrashRes = (await engine.sendPrompt(session.id, {
      text: 'Recover after crash',
      wait: true,
    })) as PromptSyncResult;
    expect(postCrashRes.status).toBe('completed');
    expect(postCrashRes.finalText).toBe('Hello world!');

    const proc1Rpcs = allRpcs.filter((r) => r.processIndex === 1);
    const loadIdx = proc1Rpcs.findIndex((r) => r.method === 'session/load');
    expect(loadIdx).toBeGreaterThan(-1);
    expect(proc1Rpcs[loadIdx]!.params).toEqual({
      sessionId: session.id,
      cwd: path.resolve(workspaceDir),
      mcpServers: [],
    });
    const replayedConfigs = proc1Rpcs
      .slice(loadIdx + 1)
      .filter((r) => r.method === 'session/set_config_option')
      .map((r) => [r.params?.configId, r.params?.value]);
    expect(replayedConfigs).toEqual([
      ['model', 'model-x'],
      ['thought_level', 'max'],
      ['mode', 'plan'],
    ]);

    // Simulate Daemon restart with orphaned running session + pending approval in SQLite
    engine.sessions.updateSession(session.id, { status: 'running' });
    engine.sessions.createApproval({
      id: 'orphan-app-1',
      sessionId: session.id,
      profileId: 'dev',
      rpcRequestId: 99,
      toolName: 'bash',
      toolTitle: 'bash',
      toolKind: 'execute',
      rawInput: {},
      options: [{ optionId: 'o1', name: 'Allow', kind: 'allow_once' }],
    });
    await engine.shutdown();

    // New WorkbenchEngine pointing at same homeDir heals orphaned DB state on construction
    const { spawnFn: spawnFn2, allRpcs: allRpcs2 } = createMockAcpSpawn();
    engine = new WorkbenchEngine({
      homeDir: tmpHome,
      spawnFn: spawnFn2 as unknown as typeof import('node:child_process').spawn,
    });
    expect(engine.sessions.getSession(session.id).status).toBe('error');
    expect(engine.sessions.getApproval('orphan-app-1').status).toBe('cancelled');
    expect(engine.sessions.getApproval('orphan-app-1').resolvedBy).toBe('system');

    // Sending prompt after daemon restart reloads session via session/load + config replay
    const postRestartRes = (await engine.sendPrompt(session.id, {
      text: 'After daemon restart',
      wait: true,
    })) as PromptSyncResult;
    expect(postRestartRes.status).toBe('completed');
    const restartLoads = allRpcs2.filter((r) => r.method === 'session/load');
    expect(restartLoads).toHaveLength(1);
    expect(
      allRpcs2
        .filter((r) => r.method === 'session/set_config_option')
        .map((r) => [r.params?.configId, r.params?.value]),
    ).toEqual([
      ['model', 'model-x'],
      ['thought_level', 'max'],
      ['mode', 'plan'],
    ]);
  });

  it('throws RUNTIME_ERROR when session/load fails instead of silently dropping context', async () => {
    const { spawnFn } = createMockAcpSpawn({
      onRpc: (msg, { child }) => {
        if (msg.method === 'session/load') {
          writeJsonLine(child.stdout, {
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32000, message: 'Session file missing' },
          });
          return true;
        }
        return false;
      },
    });

    engine = new WorkbenchEngine({
      homeDir: tmpHome,
      spawnFn: spawnFn as unknown as typeof import('node:child_process').spawn,
    });
    await engine.profiles.createProfile({ id: 'dev', name: 'Dev' });
    const session = await engine.createSession({
      profileId: 'dev',
      workspacePath: workspaceDir,
    });
    await engine.closeSession(session.id);

    await expect(engine.sendPrompt(session.id, { text: 'Resume' })).rejects.toMatchObject({
      code: 'RUNTIME_ERROR',
    });
  });

  it('separates closeSession (preserves history & allows resume) from deleteSession/deleteProfile lock guards and cloneProfileSafe', async () => {
    let releaseSlow!: () => void;
    const { spawnFn, allRpcs } = createMockAcpSpawn({
      onRpc: (msg, { child }) => {
        if (msg.method === 'session/prompt' && String((msg.params as { text?: string; prompt?: Array<{ text: string }> })?.prompt?.[0]?.text).includes('HOLD')) {
          const params = msg.params as { sessionId: string };
          releaseSlow = () => {
            writeJsonLine(child.stdout, {
              jsonrpc: '2.0',
              id: msg.id,
              result: { stopReason: 'end_turn' },
            });
          };
          void params;
          return true;
        }
        return false;
      },
    });

    engine = new WorkbenchEngine({
      homeDir: tmpHome,
      spawnFn: spawnFn as unknown as typeof import('node:child_process').spawn,
    });
    await engine.profiles.createProfile({ id: 'dev', name: 'Dev' });
    const session = await engine.createSession({
      profileId: 'dev',
      workspacePath: workspaceDir,
      modelId: 'm1',
    });

    await engine.sendPrompt(session.id, { text: 'Initial message', wait: true });

    // Soft close preserves events and approvals
    const closed = await engine.closeSession(session.id);
    expect(closed.status).toBe('closed');
    expect(engine.sessions.listEvents(session.id).length).toBeGreaterThanOrEqual(2);

    // Sending prompt to closed session reactivates via session/load
    const resumed = (await engine.sendPrompt(session.id, {
      text: 'Resume closed session',
      wait: true,
    })) as PromptSyncResult;
    expect(resumed.status).toBe('completed');
    expect(engine.sessions.getSession(session.id).status).toBe('idle');
    expect(allRpcs.some((r) => r.method === 'session/load')).toBe(true);

    // Start active prompt to test lock guards
    const holdPromise = engine.sendPrompt(session.id, { text: 'HOLD turn', wait: true });
    await vi.waitFor(() => {
      expect(engine!.sessions.getSession(session.id).status).toBe('running');
    });

    await expect(engine.closeSession(session.id)).rejects.toMatchObject({
      code: 'CONFLICT',
      statusCode: 409,
    });
    await expect(engine.deleteSession(session.id)).rejects.toMatchObject({
      code: 'CONFLICT',
      statusCode: 409,
    });
    await expect(engine.deleteProfile('dev')).rejects.toMatchObject({
      code: 'CONFLICT',
      statusCode: 409,
    });
    await expect(
      engine.cloneProfileSafe('dev', { newId: 'dev2', name: 'Dev 2', includePluginData: true }),
    ).rejects.toMatchObject({
      code: 'CONFLICT',
      statusCode: 409,
    });

    // Force deleteProfile kills runtime and cascades SQLite + profile directory
    await engine.deleteProfile('dev', { force: true });
    releaseSlow?.();
    await holdPromise.catch(() => undefined);

    expect(() => engine!.sessions.getSession(session.id)).toThrowError(/not found/i);
    await expect(engine.profiles.getProfile('dev')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('links profile config changes to runtime status events, supports updateSessionConfig on unloaded sessions, and ignores unknown/probe updates', async () => {
    let releaseBusy!: () => void;
    const { spawnFn, allRpcs } = createMockAcpSpawn({
      onRpc: (msg, { child }) => {
        if (msg.method === 'session/prompt') {
          const params = msg.params as { sessionId: string; prompt?: Array<{ text: string }> };
          const text = params.prompt?.[0]?.text ?? '';
          if (text.includes('BUSY')) {
            releaseBusy = () => {
              writeJsonLine(child.stdout, {
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId: params.sessionId,
                  update: { sessionUpdate: 'unknown_future_event', foo: 'bar' },
                },
              });
              // Unpersisted probe session update must be ignored without crashing
              writeJsonLine(child.stdout, {
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId: 'probe-untracked',
                  update: { sessionUpdate: 'available_commands_update', commands: [] },
                },
              });
              writeJsonLine(child.stdout, {
                jsonrpc: '2.0',
                id: msg.id,
                result: { stopReason: 'end_turn' },
              });
            };
            return true;
          }
        }
        return false;
      },
    });

    engine = new WorkbenchEngine({
      homeDir: tmpHome,
      spawnFn: spawnFn as unknown as typeof import('node:child_process').spawn,
    });
    await engine.profiles.createProfile({ id: 'dev', name: 'Dev' });
    expect((await engine.getProfileWithStatus('dev')).runtimeStatus).toBe('stopped');

    const statusEvents: Array<{ profileId: string; status: string }> = [];
    engine.events.subscribeAll((ev) => {
      if (ev.type === 'profile_status') {
        statusEvents.push({ profileId: ev.profileId, status: ev.status });
      }
    });

    const session = await engine.createSession({
      profileId: 'dev',
      workspacePath: workspaceDir,
      modelId: 'm1',
    });
    expect((await engine.listProfilesWithStatus())[0]!.runtimeStatus).toBe('running');

    // Start busy turn, then change rules -> restart_pending -> turn settles -> stopped
    const busyPromise = engine.sendPrompt(session.id, { text: 'BUSY turn', wait: true });
    await vi.waitFor(() => {
      expect(engine!.sessions.getSession(session.id).status).toBe('running');
    });

    await engine.profiles.putRules('dev', '# Updated rule');
    await vi.waitFor(() => {
      expect(engine!.acp.getRuntimeStatus('dev')).toBe('restart_pending');
    });

    releaseBusy();
    const busyRes = (await busyPromise) as PromptSyncResult;
    expect(busyRes.status).toBe('completed');
    expect(engine.acp.getRuntimeStatus('dev')).toBe('stopped');
    expect(statusEvents.some((e) => e.status === 'restart_pending')).toBe(true);
    expect(statusEvents.some((e) => e.status === 'stopped')).toBe(true);

    // updateSessionConfig while runtime is stopped triggers session/load + config replay + patch
    const rpcCountBefore = allRpcs.length;
    const updated = await engine.updateSessionConfig(session.id, {
      thoughtLevel: 'high',
      mode: 'auto',
    });
    expect(updated.thoughtLevel).toBe('high');
    expect(updated.mode).toBe('auto');

    const addedRpcs = allRpcs.slice(rpcCountBefore);
    expect(addedRpcs.some((r) => r.method === 'session/load')).toBe(true);
    expect(
      addedRpcs
        .filter((r) => r.method === 'session/set_config_option')
        .map((r) => [r.params?.configId, r.params?.value]),
    ).toEqual([
      ['model', 'm1'],
      ['thought_level', 'high'],
      ['mode', 'auto'],
    ]);

    // closeSession with force=true and deleteSession with force=true
    const closedForced = await engine.closeSession(session.id, { force: true });
    expect(closedForced.status).toBe('closed');
    await engine.deleteSession(session.id, { force: true });
    expect(() => engine!.sessions.getSession(session.id)).toThrowError(/not found/i);
  });

  it('updates empty new session profile in-place, and forks existing conversation to target Profile with context handoff', async () => {
    const promptsBySession: Array<{ sessionId: string; text: string }> = [];
    let releaseSlow!: () => void;
    let nextSid = 0;

    const { spawnFn } = createMockAcpSpawn({
      onRpc: (msg, { child }) => {
        if (msg.method === 'session/new') {
          const sessionId = `acp-s-${++nextSid}`;
          writeJsonLine(child.stdout, {
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              sessionId,
              models: { availableModels: [{ modelId: 'm1', name: 'Model 1' }] },
              modes: [{ id: 'auto', name: 'Auto' }],
              configOptions: [],
            },
          });
          return true;
        }
        if (msg.method === 'session/prompt') {
          const params = msg.params as { sessionId: string; prompt?: Array<{ text?: string }> };
          const text = params.prompt?.[0]?.text ?? '';
          promptsBySession.push({ sessionId: params.sessionId, text });

          if (text === 'SLOW_LOCK') {
            new Promise<void>((resolve) => {
              releaseSlow = resolve;
            }).then(() => {
              writeJsonLine(child.stdout, {
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId: params.sessionId,
                  update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Reply 1' } },
                },
              });
              writeJsonLine(child.stdout, {
                jsonrpc: '2.0',
                id: msg.id,
                result: { stopReason: 'end_turn' },
              });
            });
            return true;
          }

          writeJsonLine(child.stdout, {
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: params.sessionId,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: `Echo(${params.sessionId})` },
              },
            },
          });
          writeJsonLine(child.stdout, {
            jsonrpc: '2.0',
            id: msg.id,
            result: { stopReason: 'end_turn' },
          });
          return true;
        }
        return false;
      },
    });

    engine = new WorkbenchEngine({
      homeDir: tmpHome,
      spawnFn: spawnFn as unknown as typeof import('node:child_process').spawn,
    });
    await engine.profiles.createProfile({ id: 'req', name: '需求分析' });
    await engine.profiles.createProfile({ id: 'plan', name: '计划撰写' });

    // 1. Empty new session -> switchSessionProfile updates profile in-place
    const emptySess = await engine.createSession({
      profileId: 'plan',
      workspacePath: workspaceDir,
    });
    const inPlace = await engine.switchSessionProfile(emptySess.id, 'req');
    expect(inPlace.id).toBe(emptySess.id);
    expect(inPlace.profileId).toBe('req');

    // 2. Existing conversation with messages -> switchSessionProfile forks to target Profile while preserving original
    const slowPromise = engine.sendPrompt(emptySess.id, { text: 'SLOW_LOCK', wait: true });
    await vi.waitFor(() => {
      expect(engine!.sessions.getSession(emptySess.id).status).toBe('running');
    });

    await expect(engine.switchSessionProfile(emptySess.id, 'plan')).rejects.toMatchObject({
      code: 'CONFLICT',
      statusCode: 409,
    });

    releaseSlow();
    await slowPromise;

    const forked = await engine.switchSessionProfile(emptySess.id, 'plan');
    expect(forked.id).not.toBe(emptySess.id);
    expect(forked.profileId).toBe('plan');
    expect(forked.workspacePath).toBe(emptySess.workspacePath);

    // Original session remains untouched under 'req'
    const originalAfter = engine.sessions.getSession(emptySess.id);
    expect(originalAfter.profileId).toBe('req');
    const originalEvents = engine.sessions.listEvents(emptySess.id);
    expect(originalEvents.some((e) => e.eventType === 'session_info_update' && e.payload.profileSwitch)).toBe(
      false,
    );

    // Forked session contains copied history + handoff divider event
    const forkedEvents = engine.sessions.listEvents(forked.id);
    expect(forkedEvents.some((e) => e.eventType === 'user_message')).toBe(true);
    const handoffEv = forkedEvents.find(
      (e) => e.eventType === 'session_info_update' && e.payload.profileSwitch,
    );
    expect(handoffEv?.payload.profileSwitch).toMatchObject({
      fromProfileId: 'req',
      toProfileId: 'plan',
      forkedFromSessionId: emptySess.id,
    });

    // First prompt on forked session injects prior context into target Profile ACP session
    const r2 = (await engine.sendPrompt(forked.id, {
      text: 'Write the plan',
      wait: true,
    })) as PromptSyncResult;
    expect(r2.status).toBe('completed');
    expect(promptsBySession).toHaveLength(2);
    expect(promptsBySession[1]!.text).toContain('<prior_conversation_context>');
    expect(promptsBySession[1]!.text).toContain('SLOW_LOCK');
    expect(promptsBySession[1]!.text).toContain('Reply 1');
    expect(promptsBySession[1]!.text).toContain('Write the plan');

    // Second prompt on forked session does NOT re-inject already-synced prior context
    await engine.sendPrompt(forked.id, { text: 'Refine plan', wait: true });
    expect(promptsBySession).toHaveLength(3);
    expect(promptsBySession[2]!.sessionId).toBe(promptsBySession[1]!.sessionId);
    expect(promptsBySession[2]!.text).toBe('Refine plan');
  });
});
