import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkbenchEngine, type PluginCommandRunner } from '@anything-agy/core';
import { createServerApp, type CreateServerAppDeps } from '../src/app.js';
import type { DaemonConfig } from '../src/daemon-config.js';
import {
  MAC_NSOPENPANEL_JXA,
  pickWin32Directory,
  resolveDirectoryPickerModeFromFacts,
  runPickerProcess,
} from '../src/directory-picker.js';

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
  let nextPid = 70000;
  let nextSessionNum = 0;
  let promptMode: 'normal' | 'slow' | 'approval' = 'normal';
  let slowDelayMs = 150;
  const cancelledSessions: string[] = [];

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

        if (method === 'session/cancel') {
          const sid = String(params?.sessionId ?? '');
          cancelledSessions.push(sid);
          const pending = pendingPrompts.get(sid);
          if (pending) {
            pendingPrompts.delete(sid);
            writeJsonLine(child.stdout, {
              jsonrpc: '2.0',
              id: pending.rpcId,
              result: { stopReason: 'cancelled' },
            });
          }
          continue;
        }

        // Response to server->client permission request
        if (!method && msg.id === 'perm-req-1') {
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
          const sessionId = `sess-${++nextSessionNum}`;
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
                availableModes: [
                  { id: 'default', name: 'Default' },
                  { id: 'plan', name: 'Plan' },
                ],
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
                {
                  id: 'thought_level',
                  name: 'Thought Level',
                  category: 'thought_level',
                  currentValue: 'high',
                  options: [
                    { value: 'low', name: 'Low' },
                    { value: 'high', name: 'High' },
                  ],
                },
                {
                  id: 'mode',
                  name: 'Mode',
                  category: 'mode',
                  currentValue: 'default',
                  options: [{ value: 'default', name: 'Default' }],
                },
              ],
            },
          });
        } else if (method === 'session/close' || method === 'session/load' || method === 'session/set_config_option') {
          writeJsonLine(child.stdout, {
            jsonrpc: '2.0',
            id: msg.id,
            result: {},
          });
        } else if (method === 'session/prompt') {
          const sid = String(params?.sessionId ?? '');
          const rpcId = msg.id as string | number;
          const respondDone = () => {
            pendingPrompts.delete(sid);
            writeJsonLine(child.stdout, {
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: sid,
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'Done reply' },
                },
              },
            });
            writeJsonLine(child.stdout, {
              jsonrpc: '2.0',
              id: rpcId,
              result: { stopReason: 'end_turn', usage: { totalTokens: 12 } },
            });
          };

          if (promptMode === 'slow') {
            const timer = setTimeout(respondDone, slowDelayMs);
            pendingPrompts.set(sid, {
              rpcId,
              finish: () => {
                clearTimeout(timer);
                respondDone();
              },
            });
          } else if (promptMode === 'approval') {
            pendingPrompts.set(sid, { rpcId, finish: respondDone });
            writeJsonLine(child.stdout, {
              jsonrpc: '2.0',
              id: 'perm-req-1',
              method: 'session/request_permission',
              params: {
                sessionId: sid,
                toolCall: { name: 'run_command', title: 'Run git status', kind: 'execute' },
                options: [
                  { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
                  { optionId: 'reject_once', name: 'Deny once', kind: 'reject_once' },
                ],
              },
            });
          } else {
            respondDone();
          }
        }
      }
    });

    child.stdin.on('finish', () => {
      setTimeout(() => child.emit('exit', 0, null), 10);
    });

    return child as unknown as ChildProcess;
  });

  return {
    spawnFn: spawnFn as unknown as typeof import('node:child_process').spawn,
    cancelledSessions,
    setPromptMode(mode: 'normal' | 'slow' | 'approval', delayMs = 150) {
      promptMode = mode;
      slowDelayMs = delayMs;
    },
  };
}

function parseSseFrames(raw: string): Array<{ id?: string; event?: string; data?: string }> {
  const blocks = raw.split('\n\n').filter((b) => b.trim().length > 0 && !b.trim().startsWith(':'));
  return blocks.map((block) => {
    const out: { id?: string; event?: string; data?: string } = {};
    for (const line of block.split('\n')) {
      if (line.startsWith('id: ')) out.id = line.slice(4);
      else if (line.startsWith('event: ')) out.event = line.slice(7);
      else if (line.startsWith('data: ')) out.data = line.slice(6);
    }
    return out;
  });
}

describe('apps/server REST + SSE API', () => {
  let tmpHome: string;
  let workspaceDir: string;
  let engine: WorkbenchEngine;
  let mockSpawn: ReturnType<typeof createMockSpawn>;
  const openApps: Array<{ close: () => Promise<void> }> = [];

  beforeEach(async () => {
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-api-test-'));
    workspaceDir = path.join(tmpHome, 'workspace');
    await fs.mkdir(path.join(workspaceDir, 'sub-a'), { recursive: true });
    await fs.mkdir(path.join(workspaceDir, 'sub-b'), { recursive: true });
    await fs.writeFile(path.join(workspaceDir, 'file.txt'), 'hello', 'utf8');

    mockSpawn = createMockSpawn();
    const runAgyCommand: PluginCommandRunner = async (_args, opts) => {
      const stageHome = opts.env.USERPROFILE ?? '';
      const stagedPluginDir = path.join(stageHome, '.gemini', 'config', 'plugins', 'ext-tool');
      await fs.mkdir(stagedPluginDir, { recursive: true });
      await fs.writeFile(
        path.join(stagedPluginDir, 'plugin.json'),
        JSON.stringify({ name: 'ext-tool', version: '1.0.0', description: 'External plugin' }),
        'utf8',
      );
      return { exitCode: 0, stdout: 'installed', stderr: '' };
    };

    engine = new WorkbenchEngine({
      homeDir: tmpHome,
      spawnFn: mockSpawn.spawnFn,
      runAgyCommand,
    });
  });

  afterEach(async () => {
    for (const app of openApps.splice(0)) {
      await app.close().catch(() => undefined);
    }
    await engine.shutdown().catch(() => undefined);
    await fs.rm(tmpHome, RM_OPTIONS);
  });

  async function createTestApp(
    overrides?: Partial<DaemonConfig>,
    extraDeps?: Partial<Pick<CreateServerAppDeps, 'pickDirectory'>>,
  ) {
    const app = await createServerApp({
      engine,
      config: {
        host: '127.0.0.1',
        port: 0,
        idleTimeoutMs: 900_000,
        ...overrides,
      },
      getAgyVersion: async () => '1.5.25',
      ...(extraDeps ?? {}),
    });
    openApps.push(app);
    return app;
  }

  it('handles Profile CRUD, rules/mcp/settings/secret, host plugin clone, external install & models', async () => {
    // Seed a host plugin in isolated tmpHome/.gemini (never touching real ~/.gemini)
    const hostPluginDir = path.join(tmpHome, '.gemini', 'config', 'plugins', 'host-sample');
    await fs.mkdir(path.join(hostPluginDir, 'plugin_data'), { recursive: true });
    await fs.writeFile(
      path.join(hostPluginDir, 'plugin.json'),
      JSON.stringify({ name: 'host-sample', version: '0.2.0', description: 'Host sample' }),
      'utf8',
    );
    await fs.writeFile(path.join(hostPluginDir, 'plugin_data', 'secret.db'), 'no-copy', 'utf8');

    const app = await createTestApp();

    // Create profile
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/profiles',
      headers: { host: '127.0.0.1:4318' },
      payload: { id: 'dev-bot', name: 'Dev Bot', description: 'Isolated profile' },
    });
    expect(createRes.statusCode).toBe(201);
    expect(createRes.json().profile.id).toBe('dev-bot');

    // Update profile
    const patchRes = await app.inject({
      method: 'PATCH',
      url: '/api/v1/profiles/dev-bot',
      headers: { host: '127.0.0.1:4318' },
      payload: { name: 'Dev Bot Updated' },
    });
    expect(patchRes.statusCode).toBe(200);
    expect(patchRes.json().profile.name).toBe('Dev Bot Updated');

    // Rules
    const putRules = await app.inject({
      method: 'PUT',
      url: '/api/v1/profiles/dev-bot/rules',
      headers: { host: '127.0.0.1:4318' },
      payload: { content: '# Custom Rules\nStrict TS' },
    });
    expect(putRules.statusCode).toBe(200);
    const getRules = await app.inject({
      method: 'GET',
      url: '/api/v1/profiles/dev-bot/rules',
      headers: { host: '127.0.0.1:4318' },
    });
    expect(getRules.json()).toEqual({ content: '# Custom Rules\nStrict TS' });

    // MCP
    const putMcp = await app.inject({
      method: 'PUT',
      url: '/api/v1/profiles/dev-bot/mcp',
      headers: { host: '127.0.0.1:4318' },
      payload: { mcpServers: { demo: { command: 'node', args: ['mcp.js'] } } },
    });
    expect(putMcp.statusCode).toBe(200);
    const getMcp = await app.inject({
      method: 'GET',
      url: '/api/v1/profiles/dev-bot/mcp',
      headers: { host: '127.0.0.1:4318' },
    });
    expect(getMcp.json().config.mcpServers).toHaveProperty('demo');

    // Settings
    const putSettings = await app.inject({
      method: 'PUT',
      url: '/api/v1/profiles/dev-bot/settings',
      headers: { host: '127.0.0.1:4318' },
      payload: { agentMode: 'plan', toolPermission: 'strict' },
    });
    expect(putSettings.statusCode).toBe(200);
    expect(putSettings.json().settings).toMatchObject({
      agentMode: 'plan',
      toolPermission: 'strict',
    });

    // Secret put & delete
    const putSecret = await app.inject({
      method: 'PUT',
      url: '/api/v1/profiles/dev-bot/secret',
      headers: { host: '127.0.0.1:4318' },
      payload: { apiKey: 'AIza-secret' },
    });
    expect(putSecret.statusCode).toBe(200);
    expect(putSecret.json().profile.hasApiKey).toBe(true);
    expect(JSON.stringify(putSecret.json())).not.toContain('AIza-secret');

    const delSecret = await app.inject({
      method: 'DELETE',
      url: '/api/v1/profiles/dev-bot/secret',
      headers: { host: '127.0.0.1:4318' },
    });
    expect(delSecret.statusCode).toBe(200);
    expect(delSecret.json().profile.hasApiKey).toBe(false);

    // Host plugins & clone
    const hostList = await app.inject({
      method: 'GET',
      url: '/api/v1/host/plugins',
      headers: { host: '127.0.0.1:4318' },
    });
    expect(hostList.statusCode).toBe(200);
    expect(hostList.json().plugins.map((p: { id: string }) => p.id)).toContain('host-sample');

    const clonePlugin = await app.inject({
      method: 'POST',
      url: '/api/v1/profiles/dev-bot/plugins/clone-from-host',
      headers: { host: '127.0.0.1:4318' },
      payload: { pluginName: 'host-sample' },
    });
    expect(clonePlugin.statusCode).toBe(201);
    expect(clonePlugin.json().plugin.name).toBe('host-sample');

    // External isolated install
    const installPlugin = await app.inject({
      method: 'POST',
      url: '/api/v1/profiles/dev-bot/plugins/install',
      headers: { host: '127.0.0.1:4318' },
      payload: { target: 'ext-tool' },
    });
    expect(installPlugin.statusCode).toBe(201);
    expect(installPlugin.json().installed.map((p: { name: string }) => p.name)).toContain('ext-tool');

    // Models discovery
    const modelsRes = await app.inject({
      method: 'GET',
      url: '/api/v1/profiles/dev-bot/models',
      headers: { host: '127.0.0.1:4318' },
    });
    expect(modelsRes.statusCode).toBe(200);
    expect(modelsRes.json().configOptions[0].id).toBe('model');

    // Delete profile with active process -> 409 without force, 200 with force=true
    const delConflict = await app.inject({
      method: 'DELETE',
      url: '/api/v1/profiles/dev-bot',
      headers: { host: '127.0.0.1:4318' },
    });
    expect(delConflict.statusCode).toBe(409);

    const delForce = await app.inject({
      method: 'DELETE',
      url: '/api/v1/profiles/dev-bot?force=true',
      headers: { host: '127.0.0.1:4318' },
    });
    expect(delForce.statusCode).toBe(200);
  });

  it('handles Session creation, prompt async & wait (200 / 202), config, close & delete', async () => {
    const app = await createTestApp();
    await engine.profiles.createProfile({ id: 's-prof', name: 'Session Profile' });

    // Invalid workspacePath -> 400
    const badSess = await app.inject({
      method: 'POST',
      url: '/api/v1/sessions',
      headers: { host: '127.0.0.1:4318' },
      payload: {
        profileId: 's-prof',
        workspacePath: path.join(workspaceDir, 'non-existent-dir'),
      },
    });
    expect(badSess.statusCode).toBe(400);
    expect(badSess.json().error.code).toBe('VALIDATION_ERROR');

    // Valid creation
    const createSess = await app.inject({
      method: 'POST',
      url: '/api/v1/sessions',
      headers: { host: '127.0.0.1:4318' },
      payload: { profileId: 's-prof', workspacePath: workspaceDir },
    });
    expect(createSess.statusCode).toBe(201);
    const sid = createSess.json().session.id as string;

    // Async prompt
    const asyncPrompt = await app.inject({
      method: 'POST',
      url: `/api/v1/sessions/${sid}/prompt`,
      headers: { host: '127.0.0.1:4318' },
      payload: { text: 'hello async' },
    });
    expect(asyncPrompt.statusCode).toBe(200);
    expect(typeof asyncPrompt.json().turnId).toBe('string');

    // Wait for idle before next prompt
    await new Promise((r) => setTimeout(r, 40));

    // Sync prompt with wait=true -> 200 completed
    const waitOk = await app.inject({
      method: 'POST',
      url: `/api/v1/sessions/${sid}/prompt?wait=true`,
      headers: { host: '127.0.0.1:4318' },
      payload: { text: 'hello sync' },
    });
    expect(waitOk.statusCode).toBe(200);
    expect(waitOk.json()).toMatchObject({
      sessionId: sid,
      status: 'completed',
      finalText: 'Done reply',
    });

    // Sync prompt timeout -> 202
    mockSpawn.setPromptMode('slow', 200);
    const waitTimeout = await app.inject({
      method: 'POST',
      url: `/api/v1/sessions/${sid}/prompt?wait=true`,
      headers: { host: '127.0.0.1:4318' },
      payload: { text: 'slow task', timeoutMs: 30 },
    });
    expect(waitTimeout.statusCode).toBe(202);
    expect(waitTimeout.json()).toMatchObject({
      sessionId: sid,
      status: 'running',
      timedOut: true,
    });

    // Cancel running turn
    const cancelRes = await app.inject({
      method: 'POST',
      url: `/api/v1/sessions/${sid}/cancel`,
      headers: { host: '127.0.0.1:4318' },
    });
    expect(cancelRes.statusCode).toBe(200);

    await new Promise((r) => setTimeout(r, 250));
    mockSpawn.setPromptMode('normal');

    // Update session config
    const cfgRes = await app.inject({
      method: 'PATCH',
      url: `/api/v1/sessions/${sid}/config`,
      headers: { host: '127.0.0.1:4318' },
      payload: { modelId: 'MODEL_A', thoughtLevel: 'low', mode: 'plan' },
    });
    expect(cfgRes.statusCode).toBe(200);
    expect(cfgRes.json().session).toMatchObject({
      modelId: 'MODEL_A',
      thoughtLevel: 'low',
      mode: 'plan',
    });

    // Soft close preserves messages
    const closeRes = await app.inject({
      method: 'POST',
      url: `/api/v1/sessions/${sid}/close`,
      headers: { host: '127.0.0.1:4318' },
    });
    expect(closeRes.statusCode).toBe(200);
    expect(closeRes.json().session.status).toBe('closed');

    const msgsRes = await app.inject({
      method: 'GET',
      url: `/api/v1/sessions/${sid}/messages`,
      headers: { host: '127.0.0.1:4318' },
    });
    expect(msgsRes.statusCode).toBe(200);
    expect(msgsRes.json().events.length).toBeGreaterThanOrEqual(2);

    // Hard delete
    const delRes = await app.inject({
      method: 'DELETE',
      url: `/api/v1/sessions/${sid}`,
      headers: { host: '127.0.0.1:4318' },
    });
    expect(delRes.statusCode).toBe(200);

    const afterDel = await app.inject({
      method: 'GET',
      url: `/api/v1/sessions/${sid}`,
      headers: { host: '127.0.0.1:4318' },
    });
    expect(afterDel.statusCode).toBe(404);
  });

  it('replays session SSE from Last-Event-ID and ?afterSeq= without duplicates even under concurrent publishes', async () => {
    const app = await createTestApp();
    await engine.profiles.createProfile({ id: 'sse-prof', name: 'SSE Profile' });
    const session = await engine.createSession({
      profileId: 'sse-prof',
      workspacePath: workspaceDir,
    });

    const ev1 = engine.sessions.appendEvent(session.id, 'user_message', { text: 'm1' });
    const ev2 = engine.sessions.appendEvent(session.id, 'agent_message_chunk', { text: 'm2' });
    const ev3 = engine.sessions.appendEvent(session.id, 'agent_message_chunk', { text: 'm3' });
    const ev4 = engine.sessions.appendEvent(session.id, 'turn_completed', { stopReason: 'end_turn' });
    expect([ev1.seq, ev2.seq, ev3.seq, ev4.seq]).toEqual([1, 2, 3, 4]);

    await app.listen({ host: '127.0.0.1', port: 0 });
    const addr = app.server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    // 1. Test Last-Event-ID: 2
    const ac1 = new AbortController();
    const res1 = await fetch(`${baseUrl}/api/v1/sessions/${session.id}/events`, {
      headers: { 'Last-Event-ID': '2' },
      signal: ac1.signal,
    });
    expect(res1.status).toBe(200);
    const reader1 = res1.body!.getReader();
    const decoder = new TextDecoder();
    let collected1 = '';
    while (!collected1.includes('"seq":4')) {
      const { value, done } = await reader1.read();
      if (done) break;
      collected1 += decoder.decode(value, { stream: true });
    }
    ac1.abort();
    await reader1.cancel().catch(() => undefined);

    const frames1 = parseSseFrames(collected1);
    const seqs1 = frames1.map((f) => Number(f.id));
    expect(seqs1).toEqual([3, 4]);

    // 2. Test ?afterSeq=2 + concurrent live event publish (ev5) without duplicate delivery
    const ac2 = new AbortController();
    const res2 = await fetch(`${baseUrl}/api/v1/sessions/${session.id}/events?afterSeq=2`, {
      signal: ac2.signal,
    });
    expect(res2.status).toBe(200);

    const ev5 = engine.sessions.appendEvent(session.id, 'user_message', { text: 'live-5' });
    engine.events.publish({ type: 'session_event', event: ev5 });

    const reader2 = res2.body!.getReader();
    let collected2 = '';
    while (!collected2.includes('"seq":5')) {
      const { value, done } = await reader2.read();
      if (done) break;
      collected2 += decoder.decode(value, { stream: true });
    }
    ac2.abort();
    await reader2.cancel().catch(() => undefined);

    const frames2 = parseSseFrames(collected2);
    const seqs2 = frames2.map((f) => Number(f.id));
    expect(seqs2).toEqual([3, 4, 5]);
  });

  it('lists subdirectories via GET /api/v1/fs/list and roots when path is omitted', async () => {
    const app = await createTestApp();

    const rootsRes = await app.inject({
      method: 'GET',
      url: '/api/v1/fs/list',
      headers: { host: '127.0.0.1:4318' },
    });
    expect(rootsRes.statusCode).toBe(200);
    const rootsBody = rootsRes.json() as {
      currentPath: string | null;
      parentPath: string | null;
      entries: Array<{ name: string; path: string; isDirectory: boolean }>;
    };
    expect(rootsBody.entries.length).toBeGreaterThan(0);
    expect(rootsBody.entries.every((e) => e.isDirectory)).toBe(true);

    const listRes = await app.inject({
      method: 'GET',
      url: `/api/v1/fs/list?path=${encodeURIComponent(workspaceDir)}`,
      headers: { host: '127.0.0.1:4318' },
    });
    expect(listRes.statusCode).toBe(200);
    const listBody = listRes.json() as {
      currentPath: string;
      parentPath: string | null;
      entries: Array<{ name: string; path: string; isDirectory: boolean }>;
    };
    expect(listBody.currentPath).toBe(path.resolve(workspaceDir));
    expect(listBody.entries.map((e) => e.name)).toEqual(['sub-a', 'sub-b']);
  });

  it('handles profile clone/restart, plugin toggle/uninstall, approvals resolve, cancelOnDisconnect, and static web fallback', async () => {
    const webDistDir = path.join(tmpHome, 'web-dist');
    await fs.mkdir(path.join(webDistDir, 'assets'), { recursive: true });
    await fs.writeFile(path.join(webDistDir, 'index.html'), '<html><body>Workbench</body></html>', 'utf8');
    await fs.writeFile(path.join(webDistDir, 'assets', 'app.js'), 'console.log("ok")', 'utf8');

    const app = await createTestApp({ webDistDir });
    await engine.profiles.createProfile({ id: 'orig-p', name: 'Original' });

    // Install external plugin, toggle, and uninstall
    const installRes = await app.inject({
      method: 'POST',
      url: '/api/v1/profiles/orig-p/plugins/install',
      headers: { host: '127.0.0.1:4318' },
      payload: { target: 'ext-tool' },
    });
    expect(installRes.statusCode).toBe(201);

    const toggleRes = await app.inject({
      method: 'PATCH',
      url: '/api/v1/profiles/orig-p/plugins/ext-tool',
      headers: { host: '127.0.0.1:4318' },
      payload: { enabled: false },
    });
    expect(toggleRes.statusCode).toBe(200);
    expect(toggleRes.json().plugin.enabled).toBe(false);

    // Clone & restart
    const cloneRes = await app.inject({
      method: 'POST',
      url: '/api/v1/profiles/orig-p/clone',
      headers: { host: '127.0.0.1:4318' },
      payload: { newId: 'cloned-p', name: 'Cloned' },
    });
    expect(cloneRes.statusCode).toBe(201);
    expect(cloneRes.json().profile.id).toBe('cloned-p');

    const restartRes = await app.inject({
      method: 'POST',
      url: '/api/v1/profiles/cloned-p/restart',
      headers: { host: '127.0.0.1:4318' },
    });
    expect(restartRes.statusCode).toBe(200);
    expect(restartRes.json().profile.runtimeStatus).toBe('running');

    const uninstallRes = await app.inject({
      method: 'DELETE',
      url: '/api/v1/profiles/orig-p/plugins/ext-tool',
      headers: { host: '127.0.0.1:4318' },
    });
    expect(uninstallRes.statusCode).toBe(200);

    // Approvals flow
    const sessRes = await app.inject({
      method: 'POST',
      url: '/api/v1/sessions',
      headers: { host: '127.0.0.1:4318' },
      payload: { profileId: 'cloned-p', workspacePath: workspaceDir, approvalPolicy: 'interactive' },
    });
    const sid = sessRes.json().session.id as string;

    mockSpawn.setPromptMode('approval');
    await app.inject({
      method: 'POST',
      url: `/api/v1/sessions/${sid}/prompt`,
      headers: { host: '127.0.0.1:4318' },
      payload: { text: 'need approval' },
    });
    await new Promise((r) => setTimeout(r, 40));

    const pendingRes = await app.inject({
      method: 'GET',
      url: `/api/v1/approvals?status=pending&sessionId=${sid}`,
      headers: { host: '127.0.0.1:4318' },
    });
    expect(pendingRes.statusCode).toBe(200);
    expect(pendingRes.json().approvals).toHaveLength(1);
    const approvalId = pendingRes.json().approvals[0].id as string;

    const resolveRes = await app.inject({
      method: 'POST',
      url: `/api/v1/approvals/${approvalId}/resolve`,
      headers: { host: '127.0.0.1:4318' },
      payload: { optionId: 'allow_once' },
    });
    expect(resolveRes.statusCode).toBe(200);
    expect(resolveRes.json().approval.status).toBe('allowed');
    await new Promise((r) => setTimeout(r, 40));

    // cancelOnDisconnect=true on real HTTP connection
    await app.listen({ host: '127.0.0.1', port: 0 });
    const addr = app.server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    mockSpawn.setPromptMode('slow', 500);
    const ac = new AbortController();
    const abortTimer = setTimeout(() => ac.abort(), 30);
    await fetch(`${baseUrl}/api/v1/sessions/${sid}/prompt?wait=true&cancelOnDisconnect=true`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'abort me' }),
      signal: ac.signal,
    }).catch(() => undefined);
    clearTimeout(abortTimer);

    await new Promise((r) => setTimeout(r, 60));
    expect(mockSpawn.cancelledSessions).toContain(sid);

    // Static web hosting & SPA fallback vs /api/* 404
    const staticAsset = await app.inject({
      method: 'GET',
      url: '/assets/app.js',
      headers: { host: '127.0.0.1:4318' },
    });
    expect(staticAsset.statusCode).toBe(200);
    expect(staticAsset.body).toContain('console.log("ok")');

    const spaFallback = await app.inject({
      method: 'GET',
      url: '/sessions/some-view',
      headers: { host: '127.0.0.1:4318' },
    });
    expect(spaFallback.statusCode).toBe(200);
    expect(spaFallback.body).toContain('Workbench');

    const apiNotFound = await app.inject({
      method: 'GET',
      url: '/api/v1/non-existent',
      headers: { host: '127.0.0.1:4318' },
    });
    expect(apiNotFound.statusCode).toBe(404);
    expect(apiNotFound.json()).toEqual({
      error: { code: 'NOT_FOUND', message: 'Route not found' },
    });
  });

  it('supports POST /api/v1/fs/pick-directory and POST /api/v1/sessions/:id/switch-profile', async () => {
    const pickDirectory = vi.fn(async () => ({
      path: workspaceDir,
      cancelled: false,
    }));
    const app = await createTestApp(undefined, { pickDirectory });

    await engine.profiles.createProfile({ id: 'p-one', name: 'Profile One' });
    await engine.profiles.createProfile({ id: 'p-two', name: 'Profile Two' });

    const pickRes = await app.inject({
      method: 'POST',
      url: '/api/v1/fs/pick-directory',
      headers: { host: '127.0.0.1:4318' },
      payload: { initialPath: workspaceDir, title: 'Pick Workspace' },
    });
    expect(pickRes.statusCode).toBe(200);
    expect(pickRes.json()).toEqual({ path: workspaceDir, cancelled: false });
    expect(pickDirectory).toHaveBeenCalledWith({
      initialPath: workspaceDir,
      title: 'Pick Workspace',
    });

    // Boot-time directoryPickerMode resolution (native vs browse):
    expect(
      resolveDirectoryPickerModeFromFacts({
        platform: 'win32',
        bindHost: '127.0.0.1',
        ssh: false,
        win32InteractiveDesktop: true,
        linuxDisplay: false,
        linuxChooserBinary: false,
      }),
    ).toBe('native');
    expect(
      resolveDirectoryPickerModeFromFacts({
        platform: 'win32',
        bindHost: '127.0.0.1',
        ssh: false,
        win32InteractiveDesktop: false,
        linuxDisplay: false,
        linuxChooserBinary: false,
      }),
    ).toBe('browse');
    expect(
      resolveDirectoryPickerModeFromFacts({
        platform: 'win32',
        bindHost: '0.0.0.0',
        ssh: false,
        win32InteractiveDesktop: true,
        linuxDisplay: false,
        linuxChooserBinary: false,
      }),
    ).toBe('browse');
    expect(
      resolveDirectoryPickerModeFromFacts({
        platform: 'darwin',
        bindHost: 'localhost',
        ssh: true,
        win32InteractiveDesktop: false,
        linuxDisplay: false,
        linuxChooserBinary: false,
      }),
    ).toBe('browse');
    expect(
      resolveDirectoryPickerModeFromFacts({
        platform: 'linux',
        bindHost: '127.0.0.1',
        ssh: false,
        win32InteractiveDesktop: false,
        linuxDisplay: true,
        linuxChooserBinary: true,
      }),
    ).toBe('native');

    // Win32 COM IFileOpenDialog worker driver: selection, cancel, non-interactive guard, and WM_CLOSE abort
    await expect(
      pickWin32Directory(
        { title: '选择工作区目录' },
        { checkDesktop: async () => ({ interactive: false, reason: 'Desktop=exebox-test' }) },
      ),
    ).rejects.toThrow(/non-interactive desktop/i);

    const pickedWin32 = await pickWin32Directory(
      { title: '选择工作区目录', initialPath: workspaceDir },
      {
        checkDesktop: async () => ({ interactive: true, reason: 'WinSta0\\Default' }),
        spawnWorker: (payload) => {
          expect(payload).toEqual({ title: '选择工作区目录', initialPath: workspaceDir });
          const fakeWorker = new EventEmitter() as unknown as ChildProcess;
          fakeWorker.stderr = new PassThrough();
          queueMicrotask(() => {
            fakeWorker.emit('message', { kind: 'showing', threadId: 4242 });
            fakeWorker.emit('message', { kind: 'done', path: 'C:\\repo\\alpha' });
          });
          return fakeWorker;
        },
      },
    );
    expect(pickedWin32).toEqual({ path: 'C:\\repo\\alpha', cancelled: false });

    const closedThreads: number[] = [];
    const win32Abort = new AbortController();
    const pendingWin32 = pickWin32Directory(
      { title: '选择工作区目录', signal: win32Abort.signal },
      {
        checkDesktop: async () => ({ interactive: true, reason: 'WinSta0\\Default' }),
        closeRetryMs: 20,
        spawnWorker: () => {
          const fakeWorker = new EventEmitter() as unknown as ChildProcess;
          fakeWorker.stderr = new PassThrough();
          queueMicrotask(() => {
            fakeWorker.emit('message', { kind: 'showing', threadId: 9191 });
          });
          return fakeWorker;
        },
        closeThreadWindows: async (tid) => {
          closedThreads.push(tid);
        },
      },
    );
    // Simulate worker returning HRESULT_CANCELLED (done: null) once WM_CLOSE is posted
    let abortWorkerRef: ChildProcess | undefined;
    const win32Abort2 = new AbortController();
    const pendingWin32Clean = pickWin32Directory(
      { title: '选择工作区目录', signal: win32Abort2.signal },
      {
        checkDesktop: async () => ({ interactive: true, reason: 'WinSta0\\Default' }),
        closeRetryMs: 20,
        spawnWorker: () => {
          const fakeWorker = new EventEmitter() as unknown as ChildProcess;
          fakeWorker.stderr = new PassThrough();
          abortWorkerRef = fakeWorker;
          queueMicrotask(() => {
            fakeWorker.emit('message', { kind: 'showing', threadId: 8888 });
          });
          return fakeWorker;
        },
        closeThreadWindows: async (tid) => {
          closedThreads.push(tid);
          abortWorkerRef?.emit('message', { kind: 'done', path: null });
        },
      },
    );
    setTimeout(() => win32Abort2.abort(), 15);
    await expect(pendingWin32Clean).rejects.toThrow(/aborted/i);
    expect(closedThreads).toContain(8888);
    // Clean up pendingWin32 as well
    win32Abort.abort();
    void pendingWin32.catch(() => undefined);

    // macOS JXA NSOpenPanel installs Edit menu for Cmd+V paste and supports initial directoryURL
    expect(MAC_NSOPENPANEL_JXA).toContain('NSOpenPanel');
    expect(MAC_NSOPENPANEL_JXA).toContain("Paste', 'paste:', 'v'");
    expect(MAC_NSOPENPANEL_JXA).toContain('panel.directoryURL');

    // Aborting a hanging POSIX picker process terminates the child immediately instead of waiting 120s
    const abortController = new AbortController();
    const pendingPicker = runPickerProcess(
      process.execPath,
      ['-e', 'setTimeout(() => {}, 30000)'],
      { signal: abortController.signal, timeoutMs: 30_000 },
    );
    setTimeout(() => abortController.abort(), 50);
    await expect(pendingPicker).rejects.toThrow(/aborted/i);

    const createSess = await app.inject({
      method: 'POST',
      url: '/api/v1/sessions',
      headers: { host: '127.0.0.1:4318' },
      payload: { profileId: 'p-one', workspacePath: workspaceDir },
    });
    expect(createSess.statusCode).toBe(201);
    const sid = createSess.json().session.id as string;

    const switchRes = await app.inject({
      method: 'POST',
      url: `/api/v1/sessions/${sid}/switch-profile`,
      headers: { host: '127.0.0.1:4318' },
      payload: { profileId: 'p-two' },
    });
    expect(switchRes.statusCode).toBe(200);
    expect(switchRes.json().forked).toBe(false);
    expect(switchRes.json().session.id).toBe(sid);
    expect(switchRes.json().session.profileId).toBe('p-two');

    // After sending a message, switching profile forks into a new session under target profile
    const promptRes = await app.inject({
      method: 'POST',
      url: `/api/v1/sessions/${sid}/prompt?wait=true`,
      headers: { host: '127.0.0.1:4318' },
      payload: { text: 'first prompt on p-two' },
    });
    expect(promptRes.statusCode).toBe(200);

    const forkRes = await app.inject({
      method: 'POST',
      url: `/api/v1/sessions/${sid}/switch-profile`,
      headers: { host: '127.0.0.1:4318' },
      payload: { profileId: 'p-one' },
    });
    expect(forkRes.statusCode).toBe(200);
    expect(forkRes.json().forked).toBe(true);
    const forkedId = forkRes.json().session.id as string;
    expect(forkedId).not.toBe(sid);
    expect(forkRes.json().session.profileId).toBe('p-one');

    const origCheck = await app.inject({
      method: 'GET',
      url: `/api/v1/sessions/${sid}`,
      headers: { host: '127.0.0.1:4318' },
    });
    expect(origCheck.statusCode).toBe(200);
    expect(origCheck.json().session.profileId).toBe('p-two');
  });

  it('supports multimodal image prompt, rejects empty prompt without images, and exposes context/files + context/commands', async () => {
    const app = await createTestApp();
    await engine.profiles.createProfile({
      id: 'ctx-p',
      name: 'Context Profile',
      includeDefaultCustomizations: false,
    });

    await fs.mkdir(path.join(workspaceDir, 'src', 'ui'), { recursive: true });
    await fs.writeFile(path.join(workspaceDir, 'src', 'ui', 'Button.tsx'), 'export {};\n');
    await fs.mkdir(path.join(workspaceDir, '.agents', 'skills', 'ask-spec'), { recursive: true });
    await fs.writeFile(
      path.join(workspaceDir, '.agents', 'skills', 'ask-spec', 'SKILL.md'),
      '---\nname: ask-spec\ndescription: Spec design skill\n---\n',
    );

    const sessRes = await app.inject({
      method: 'POST',
      url: '/api/v1/sessions',
      headers: { host: '127.0.0.1:4318' },
      payload: { profileId: 'ctx-p', workspacePath: workspaceDir },
    });
    expect(sessRes.statusCode).toBe(201);
    const sid = sessRes.json().session.id as string;

    const filesRes = await app.inject({
      method: 'GET',
      url: `/api/v1/sessions/${sid}/context/files?query=Button&kind=file`,
      headers: { host: '127.0.0.1:4318' },
    });
    expect(filesRes.statusCode).toBe(200);
    expect(filesRes.json().entries).toHaveLength(1);
    expect(filesRes.json().entries[0]).toMatchObject({
      name: 'Button.tsx',
      relativePath: 'src/ui/Button.tsx',
      kind: 'file',
    });

    const dirsRes = await app.inject({
      method: 'GET',
      url: `/api/v1/sessions/${sid}/context/files?query=ui&kind=directory`,
      headers: { host: '127.0.0.1:4318' },
    });
    expect(dirsRes.statusCode).toBe(200);
    expect(dirsRes.json().entries.map((e: { relativePath: string }) => e.relativePath)).toContain(
      'src/ui',
    );

    const cmdsRes = await app.inject({
      method: 'GET',
      url: `/api/v1/sessions/${sid}/context/commands`,
      headers: { host: '127.0.0.1:4318' },
    });
    expect(cmdsRes.statusCode).toBe(200);
    expect(cmdsRes.json().commands).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'ask-spec',
          description: 'Spec design skill',
          source: 'workspace',
        }),
      ]),
    );

    const emptyRes = await app.inject({
      method: 'POST',
      url: `/api/v1/sessions/${sid}/prompt`,
      headers: { host: '127.0.0.1:4318' },
      payload: { text: '   ' },
    });
    expect(emptyRes.statusCode).toBe(400);

    const imgOnlyRes = await app.inject({
      method: 'POST',
      url: `/api/v1/sessions/${sid}/prompt?wait=true`,
      headers: { host: '127.0.0.1:4318' },
      payload: {
        text: '',
        images: [{ mimeType: 'image/png', data: 'AQIDBA==', name: 'snap.png' }],
      },
    });
    expect(imgOnlyRes.statusCode).toBe(200);
    expect(imgOnlyRes.json().status).toBe('completed');

    const msgsRes = await app.inject({
      method: 'GET',
      url: `/api/v1/sessions/${sid}/messages`,
      headers: { host: '127.0.0.1:4318' },
    });
    expect(msgsRes.statusCode).toBe(200);
    const userMsg = msgsRes.json().events.find(
      (e: { eventType: string }) => e.eventType === 'user_message',
    );
    expect(userMsg.payload.images).toEqual([
      { mimeType: 'image/png', data: 'AQIDBA==', name: 'snap.png' },
    ]);
  });
});
