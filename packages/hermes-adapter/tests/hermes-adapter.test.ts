import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppError, type NormalizedSessionEvent } from '@anything-agy/protocol';
import { WorkbenchEngine } from '@anything-agy/core';
import { createServerApp } from '@anything-agy/server';
import { AnythingAgyClient, HermesBridge } from '../src/index.js';

const RM_OPTIONS = { recursive: true, force: true, maxRetries: 5, retryDelay: 150 } as const;

interface MockChild extends EventEmitter {
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  pid: number;
  kill: ReturnType<typeof vi.fn>;
}

function writeJsonLine(stream: PassThrough, obj: Record<string, unknown>): void {
  stream.write(`${JSON.stringify(obj)}\n`);
}

function createMockSpawn() {
  let nextPid = 80000;
  let nextSessionNum = 0;
  let promptMode: 'normal' | 'approval' = 'normal';
  const receivedPrompts: Array<{
    sessionId: string;
    prompt: Array<Record<string, unknown>>;
  }> = [];

  const spawnFn = vi.fn(() => {
    const child = new EventEmitter() as MockChild;
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.pid = ++nextPid;
    child.kill = vi.fn(() => true);

    let buf = '';
    const pendingPrompts = new Map<string, { rpcId: string | number; finish: () => void }>();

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

        if (!method && msg.id === 'hermes-perm-1') {
          for (const [sid, pending] of pendingPrompts.entries()) {
            pendingPrompts.delete(sid);
            pending.finish();
            break;
          }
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
          const sessionId = `hermes-sess-${++nextSessionNum}`;
          writeJsonLine(child.stdout, {
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              sessionId,
              models: {
                availableModels: [{ modelId: 'MODEL_A', name: 'Model A' }],
                currentModelId: 'MODEL_A',
              },
              modes: {
                availableModes: [{ id: 'default', name: 'Default' }],
                currentModeId: 'default',
              },
              configOptions: [
                {
                  id: 'model',
                  name: 'Model',
                  category: 'model',
                  currentValue: 'MODEL_A',
                  options: [{ value: 'MODEL_A', name: 'Model A' }],
                },
              ],
            },
          });
        } else if (
          method === 'session/load' ||
          method === 'session/close' ||
          method === 'session/set_config_option'
        ) {
          writeJsonLine(child.stdout, {
            jsonrpc: '2.0',
            id: msg.id,
            result: { ok: true },
          });
        } else if (method === 'session/prompt') {
          const sid = String(params?.sessionId ?? '');
          const promptBlocks = Array.isArray(params?.prompt)
            ? (params.prompt as Array<Record<string, unknown>>)
            : [];
          receivedPrompts.push({ sessionId: sid, prompt: promptBlocks });

          const firstTextBlock = promptBlocks.find((b) => b.type === 'text');
          const text = typeof firstTextBlock?.text === 'string' ? firstTextBlock.text : '';
          const imageCount = promptBlocks.filter((b) => b.type === 'image').length;

          const finish = () => {
            writeJsonLine(child.stdout, {
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: sid,
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: {
                    type: 'text',
                    text: `reply:${text.slice(0, 60)}|images:${imageCount}`,
                  },
                },
              },
            });
            writeJsonLine(child.stdout, {
              jsonrpc: '2.0',
              id: msg.id,
              result: { stopReason: 'end_turn' },
            });
          };

          if (promptMode === 'approval') {
            pendingPrompts.set(sid, { rpcId: msg.id as string | number, finish });
            writeJsonLine(child.stdout, {
              jsonrpc: '2.0',
              id: 'hermes-perm-1',
              method: 'session/request_permission',
              params: {
                sessionId: sid,
                toolCall: {
                  toolCallId: 'tc-1',
                  name: 'run_command',
                  title: 'Run tests',
                  kind: 'execute',
                  rawInput: { cmd: 'pnpm test' },
                },
                options: [
                  { optionId: 'allow_once_opt', name: 'Allow once', kind: 'allow_once' },
                  { optionId: 'reject_once_opt', name: 'Reject once', kind: 'reject_once' },
                ],
              },
            });
          } else {
            setImmediate(finish);
          }
        }
      }
    });

    child.stdin.on('end', () => {
      setImmediate(() => child.emit('exit', 0, null));
    });

    return child as unknown as ChildProcess;
  });

  return {
    spawnFn: spawnFn as unknown as typeof import('node:child_process').spawn,
    receivedPrompts,
    setPromptMode: (mode: 'normal' | 'approval') => {
      promptMode = mode;
    },
  };
}

describe('@anything-agy/hermes-adapter', () => {
  const AUTH_TOKEN = 'hermes-secret-token-123';
  let tmpHome: string;
  let workspaceDir: string;
  let mockSpawn: ReturnType<typeof createMockSpawn>;
  let engine: WorkbenchEngine;
  let app: Awaited<ReturnType<typeof createServerApp>>;
  let baseUrl: string;

  beforeEach(async () => {
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'anything-agy-hermes-'));
    workspaceDir = path.join(tmpHome, 'repo');
    await fs.mkdir(path.join(workspaceDir, 'src'), { recursive: true });
    await fs.writeFile(path.join(workspaceDir, 'src', 'app.ts'), 'export const ok = true;\n', 'utf8');
    await fs.mkdir(path.join(workspaceDir, '.agents', 'skills', 'deploy-check'), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(workspaceDir, '.agents', 'skills', 'deploy-check', 'SKILL.md'),
      '---\nname: deploy-check\ndescription: Verify deployment readiness\n---\n',
      'utf8',
    );

    mockSpawn = createMockSpawn();
    engine = new WorkbenchEngine({
      homeDir: tmpHome,
      spawnFn: mockSpawn.spawnFn,
    });

    await engine.profiles.createProfile({
      id: 'dev-bot',
      name: 'Dev Bot',
      defaultApprovalPolicy: 'interactive',
    });
    await engine.profiles.createProfile({
      id: 'review-bot',
      name: 'Review Bot',
      defaultApprovalPolicy: 'auto_deny',
    });

    app = await createServerApp({
      engine,
      config: {
        host: '127.0.0.1',
        port: 0,
        envToken: AUTH_TOKEN,
        idleTimeoutMs: 60_000,
      },
      getAgyVersion: async () => '1.5.25',
    });

    await app.listen({ host: '127.0.0.1', port: 0 });
    const addr = app.server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(async () => {
    await app.close();
    await engine.shutdown();
    await fs.rm(tmpHome, RM_OPTIONS);
  });

  it('enforces Bearer token auth and supports source filtering & multimodal prompts', async () => {
    const unauthClient = new AnythingAgyClient({ baseUrl });
    const health = await unauthClient.health();
    expect(health.status).toBe('ok');
    expect(health.authRequired).toBe(true);

    await expect(unauthClient.listProfiles()).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
      statusCode: 401,
    });

    const client = new AnythingAgyClient({ baseUrl, token: AUTH_TOKEN });
    const profiles = await client.listProfiles();
    expect(profiles.map((p) => p.id).sort()).toEqual(['dev-bot', 'review-bot']);

    const apiSession = await client.createSession({
      profileId: 'dev-bot',
      workspacePath: workspaceDir,
    });
    expect(apiSession.source).toBe('api');

    const webSession = await client.createSession({
      profileId: 'dev-bot',
      workspacePath: workspaceDir,
      source: 'web',
    });
    expect(webSession.source).toBe('web');

    const apiOnly = await client.listSessions({ source: 'api' });
    expect(apiOnly.map((s) => s.id)).toEqual([apiSession.id]);

    const res = await client.sendPrompt(apiSession.id, {
      text: 'inspect screenshot',
      images: [
        {
          mimeType: 'image/png',
          data: Buffer.from('fake-png-bytes').toString('base64'),
          name: 'ui.png',
        },
      ],
      wait: true,
    });
    expect(res.status).toBe('completed');
    expect(res.finalText).toContain('reply:inspect screenshot|images:1');
  });

  it('streams session and filtered global SSE directly with Bearer auth and Last-Event-ID resume', async () => {
    const client = new AnythingAgyClient({ baseUrl, token: AUTH_TOKEN });
    const devSession = await client.createSession({
      profileId: 'dev-bot',
      workspacePath: workspaceDir,
    });
    const reviewSession = await client.createSession({
      profileId: 'review-bot',
      workspacePath: workspaceDir,
    });

    await client.sendPrompt(devSession.id, { text: 'first turn', wait: true });
    const initial = await client.getSessionMessages(devSession.id);
    const firstTurnLastSeq = initial.events[initial.events.length - 1]!.seq;

    // Resume SSE strictly after firstTurnLastSeq
    const ac = new AbortController();
    const resumedEvents: NormalizedSessionEvent[] = [];
    const streamDone = (async () => {
      for await (const ev of client.streamSessionEvents(devSession.id, {
        afterSeq: firstTurnLastSeq,
        signal: ac.signal,
      })) {
        resumedEvents.push(ev);
        if (ev.eventType === 'turn_completed') {
          ac.abort();
        }
      }
    })();

    // Filter global SSE to review-bot only
    const globalAc = new AbortController();
    const reviewGlobalSessionIds: string[] = [];
    const globalDone = (async () => {
      for await (const ev of client.streamGlobalEvents({
        profileId: 'review-bot',
        signal: globalAc.signal,
      })) {
        if (ev.type === 'session_event') {
          reviewGlobalSessionIds.push(ev.event.sessionId);
          if (ev.event.eventType === 'turn_completed') {
            globalAc.abort();
          }
        }
      }
    })();

    // Allow SSE streams to attach before triggering prompts
    await new Promise((r) => setTimeout(r, 40));

    await client.sendPrompt(devSession.id, { text: 'second turn', wait: true });
    await client.sendPrompt(reviewSession.id, { text: 'review turn', wait: true });

    await Promise.all([streamDone, globalDone]);

    expect(resumedEvents.length).toBeGreaterThan(0);
    expect(resumedEvents.every((ev) => ev.seq > firstTurnLastSeq)).toBe(true);
    expect(resumedEvents.some((ev) => ev.eventType === 'turn_completed')).toBe(true);

    expect(reviewGlobalSessionIds.length).toBeGreaterThan(0);
    expect(reviewGlobalSessionIds.every((sid) => sid === reviewSession.id)).toBe(true);
  });

  it('supports HermesBridge dispatch (session reuse + interactive approval callback) and cross-profile handoff', async () => {
    const bridge = new HermesBridge({ baseUrl, token: AUTH_TOKEN });

    // Turn 1: interactive approval resolved via onApprovalRequested callback
    mockSpawn.setPromptMode('approval');
    const seenApprovalIds: string[] = [];
    const first = await bridge.dispatch({
      profileId: 'dev-bot',
      workspacePath: workspaceDir,
      sessionKey: 'repo:dev',
      prompt: 'implement feature X',
      onApprovalRequested: (approval) => {
        seenApprovalIds.push(approval.id);
        return approval.options.find((o) => o.kind === 'allow_once')?.optionId;
      },
    });

    expect(first.reusedSession).toBe(false);
    expect(first.result.status).toBe('completed');
    expect(seenApprovalIds).toHaveLength(1);
    expect(bridge.getCachedSessionId('repo:dev')).toBe(first.session.id);

    // Turn 2: reuses cached session via sessionKey
    mockSpawn.setPromptMode('normal');
    const second = await bridge.dispatch({
      profileId: 'dev-bot',
      workspacePath: workspaceDir,
      sessionKey: 'repo:dev',
      prompt: 'add unit tests',
    });
    expect(second.reusedSession).toBe(true);
    expect(second.session.id).toBe(first.session.id);

    // Handoff: dev-bot -> review-bot (forked with prior context injection)
    const handed = await bridge.handoff({
      sessionId: first.session.id,
      targetProfileId: 'review-bot',
      prompt: 'audit the implementation',
    });
    expect(handed.forked).toBe(true);
    expect(handed.session.profileId).toBe('review-bot');
    expect(handed.session.id).not.toBe(first.session.id);
    expect(handed.result.status).toBe('completed');

    const lastAcpCall = mockSpawn.receivedPrompts[mockSpawn.receivedPrompts.length - 1];
    const injectedText = String(lastAcpCall?.prompt[0]?.text ?? '');
    expect(injectedText).toContain('implement feature X');
    expect(injectedText).toContain('audit the implementation');
  });

  it('exposes standard Hermes tool definitions and dispatches invokeTool calls', async () => {
    const bridge = new HermesBridge({ baseUrl, token: AUTH_TOKEN });
    const defs = bridge.getToolDefinitions();
    expect(defs.map((d) => d.name)).toEqual([
      'agy_list_profiles',
      'agy_create_profile',
      'agy_clone_profile',
      'agy_put_profile_rules',
      'agy_update_profile_settings',
      'agy_list_host_plugins',
      'agy_clone_host_plugin',
      'agy_run_task',
      'agy_handoff_profile',
      'agy_list_approvals',
      'agy_resolve_approval',
      'agy_session_context',
    ]);

    const profilesRes = (await bridge.invokeTool('agy_list_profiles')) as {
      profiles: Array<{ id: string }>;
    };
    expect(profilesRes.profiles).toHaveLength(2);

    const taskRes = (await bridge.invokeTool('agy_run_task', {
      profileId: 'dev-bot',
      workspacePath: workspaceDir,
      prompt: 'check files',
    })) as { session: { id: string }; result: { status: string } };
    expect(taskRes.result.status).toBe('completed');

    const filesRes = (await bridge.invokeTool('agy_session_context', {
      sessionId: taskRes.session.id,
      kind: 'files',
      query: 'app.ts',
    })) as { entries: Array<{ relativePath: string }> };
    expect(filesRes.entries.some((e) => e.relativePath === 'src/app.ts')).toBe(true);

    const cmdsRes = (await bridge.invokeTool('agy_session_context', {
      sessionId: taskRes.session.id,
      kind: 'commands',
    })) as { commands: Array<{ name: string }> };
    expect(cmdsRes.commands.some((c) => c.name === 'deploy-check')).toBe(true);

    await expect(bridge.invokeTool('agy_unknown_tool')).rejects.toThrow(AppError);
  });
});
