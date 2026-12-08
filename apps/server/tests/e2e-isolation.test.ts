import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkbenchEngine } from '@anything-agy/core';
import { createServerApp } from '../src/app.js';

const RM_OPTIONS = { recursive: true, force: true, maxRetries: 5, retryDelay: 150 } as const;

interface SpawnCallRecord {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv | undefined;
  cwd: string | URL | undefined;
}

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

async function snapshotDir(dir: string): Promise<Array<{ rel: string; content: string }>> {
  const entries: Array<{ rel: string; content: string }> = [];
  async function walk(current: string): Promise<void> {
    const items = await fs.readdir(current, { withFileTypes: true });
    items.sort((a, b) => a.name.localeCompare(b.name));
    for (const item of items) {
      const full = path.join(current, item.name);
      const rel = path.relative(dir, full).replace(/\\/g, '/');
      if (item.isDirectory()) {
        entries.push({ rel: `${rel}/`, content: '<DIR>' });
        await walk(full);
      } else {
        const content = await fs.readFile(full, 'utf8');
        entries.push({ rel, content });
      }
    }
  }
  await walk(dir);
  return entries;
}

function createIsolationMockSpawn() {
  let nextPid = 91000;
  let nextSessionNum = 0;
  const calls: SpawnCallRecord[] = [];

  const spawnFn = vi.fn((command: string, args: string[], options?: SpawnOptions) => {
    calls.push({
      command,
      args: [...args],
      env: options?.env ? { ...options.env } : undefined,
      cwd: options?.cwd,
    });

    const geminiIdx = args.indexOf('--gemini-dir');
    const geminiDirArg = geminiIdx >= 0 ? args[geminiIdx + 1] ?? '' : '';
    const profileTag = geminiDirArg.includes('dev-bot')
      ? 'dev-bot-reply'
      : geminiDirArg.includes('review-bot')
        ? 'review-bot-reply'
        : 'unknown-reply';

    const child = new EventEmitter() as MockChild;
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.pid = ++nextPid;
    child.kill = vi.fn(() => true);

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

        if (msg.id === undefined) continue;

        if (method === 'initialize') {
          writeJsonLine(child.stdout, {
            jsonrpc: '2.0',
            id: msg.id,
            result: { protocolVersion: 1 },
          });
        } else if (method === 'session/new') {
          const sessionId = `iso-sess-${++nextSessionNum}`;
          writeJsonLine(child.stdout, {
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              sessionId,
              models: { availableModels: [{ modelId: 'MODEL_ISO', name: 'Model Iso' }] },
              modes: { availableModes: [{ id: 'default', name: 'Default' }] },
              configOptions: [
                {
                  id: 'model',
                  name: 'Model',
                  category: 'model',
                  currentValue: 'MODEL_ISO',
                  options: [{ value: 'MODEL_ISO', name: 'Model Iso' }],
                },
              ],
            },
          });
        } else if (
          method === 'session/close' ||
          method === 'session/load' ||
          method === 'session/set_config_option'
        ) {
          writeJsonLine(child.stdout, {
            jsonrpc: '2.0',
            id: msg.id,
            result: {},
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
                content: { type: 'text', text: `[${profileTag}] isolated response` },
              },
            },
          });
          writeJsonLine(child.stdout, {
            jsonrpc: '2.0',
            id: msg.id,
            result: { stopReason: 'end_turn', usage: { totalTokens: 8 } },
          });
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
    calls,
  };
}

describe('E2E Isolation & Static Web Hosting', () => {
  let tmpHome: string;
  let sharedWorkspace: string;
  let engine: WorkbenchEngine;
  const openServers: Array<{ close: () => Promise<void> }> = [];

  beforeEach(async () => {
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-e2e-iso-'));
    sharedWorkspace = path.join(tmpHome, 'shared-workspace');
    await fs.mkdir(sharedWorkspace, { recursive: true });
    await fs.writeFile(path.join(sharedWorkspace, 'README.md'), '# Shared Repo', 'utf8');
  });

  afterEach(async () => {
    for (const s of openServers.splice(0)) {
      await s.close().catch(() => undefined);
    }
    await engine?.shutdown().catch(() => undefined);
    await fs.rm(tmpHome, RM_OPTIONS);
  });

  it('serves built web UI on GET / and enforces complete two-profile physical isolation on shared workspace without touching host ~/.gemini', async () => {
    const currentDir = path.dirname(fileURLToPath(import.meta.url));
    const webDistDir = path.resolve(currentDir, '../../web/dist');
    const indexPath = path.join(webDistDir, 'index.html');
    await expect(
      fs.access(indexPath),
      'apps/web/dist/index.html must exist (run pnpm run build)',
    ).resolves.toBeUndefined();

    // Seed fake host ~/.gemini inside tmpHome (never touch real os.homedir()/.gemini)
    const hostPluginDir = path.join(tmpHome, '.gemini', 'config', 'plugins', 'memloom');
    const hostPluginDataDir = path.join(tmpHome, '.gemini', 'config', 'plugin-data', 'memloom');
    await fs.mkdir(hostPluginDir, { recursive: true });
    await fs.mkdir(hostPluginDataDir, { recursive: true });
    await fs.writeFile(
      path.join(hostPluginDir, 'plugin.json'),
      JSON.stringify({ name: 'memloom', version: '0.2.3', description: 'Host Memloom' }),
      'utf8',
    );
    await fs.writeFile(path.join(hostPluginDataDir, 'host.db'), 'HOST_SECRET_DATA', 'utf8');

    const hostSnapshotBefore = await snapshotDir(path.join(tmpHome, '.gemini'));

    const realHostGemini = path.join(os.homedir(), '.gemini');
    let realHostBefore: string[] | null = null;
    try {
      realHostBefore = await fs.readdir(realHostGemini);
    } catch {
      realHostBefore = null;
    }

    const mockSpawn = createIsolationMockSpawn();
    engine = new WorkbenchEngine({
      homeDir: tmpHome,
      spawnFn: mockSpawn.spawnFn,
    });
    expect(engine.paths.hostGeminiDir).toBe(path.join(tmpHome, '.gemini'));

    const app = await createServerApp({
      engine,
      config: {
        host: '127.0.0.1',
        port: 0,
        idleTimeoutMs: 60_000,
        webDistDir,
      },
      getAgyVersion: async () => '1.5.25',
    });
    openServers.push(app);
    await app.listen({ host: '127.0.0.1', port: 0 });
    const addr = app.server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    // 1. Verify GET / returns built web HTML and GET /api/v1/health succeeds
    const htmlRes = await fetch(`${baseUrl}/`);
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get('content-type')).toContain('text/html');
    const html = await htmlRes.text();
    expect(html).toContain('<div id="root">');

    const healthRes = await fetch(`${baseUrl}/api/v1/health`);
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toEqual({
      status: 'ok',
      agyVersion: '1.5.25',
      authRequired: false,
      directoryPickerMode: expect.stringMatching(/^(native|browse)$/),
    });

    // 2. Create dev-bot (cloned memloom + DEV_RULES) and review-bot (clean + REVIEW_RULES)
    const createDev = await fetch(`${baseUrl}/api/v1/profiles`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'dev-bot', name: 'Dev Bot' }),
    });
    expect(createDev.status).toBe(201);

    const createReview = await fetch(`${baseUrl}/api/v1/profiles`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'review-bot', name: 'Review Bot' }),
    });
    expect(createReview.status).toBe(201);

    const putDevRules = await fetch(`${baseUrl}/api/v1/profiles/dev-bot/rules`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: '# DEV_RULES\nAlways write tests.' }),
    });
    expect(putDevRules.status).toBe(200);

    const putReviewRules = await fetch(`${baseUrl}/api/v1/profiles/review-bot/rules`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: '# REVIEW_RULES\nRead-only review.' }),
    });
    expect(putReviewRules.status).toBe(200);

    const clonePluginRes = await fetch(`${baseUrl}/api/v1/profiles/dev-bot/plugins/clone-from-host`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pluginName: 'memloom' }),
    });
    expect(clonePluginRes.status).toBe(201);

    // 3. Concurrently create sessions in the SAME shared workspace and run prompts
    const [devSessRes, reviewSessRes] = await Promise.all([
      fetch(`${baseUrl}/api/v1/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          profileId: 'dev-bot',
          workspacePath: sharedWorkspace,
          title: 'Dev Session',
        }),
      }),
      fetch(`${baseUrl}/api/v1/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          profileId: 'review-bot',
          workspacePath: sharedWorkspace,
          title: 'Review Session',
        }),
      }),
    ]);
    expect(devSessRes.status).toBe(201);
    expect(reviewSessRes.status).toBe(201);

    const devSession = ((await devSessRes.json()) as { session: { id: string } }).session;
    const reviewSession = ((await reviewSessRes.json()) as { session: { id: string } }).session;

    const [devPromptRes, reviewPromptRes] = await Promise.all([
      fetch(`${baseUrl}/api/v1/sessions/${devSession.id}/prompt?wait=true`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Run dev task' }),
      }),
      fetch(`${baseUrl}/api/v1/sessions/${reviewSession.id}/prompt?wait=true`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Run review task' }),
      }),
    ]);
    expect(devPromptRes.status).toBe(200);
    expect(reviewPromptRes.status).toBe(200);

    const devPromptBody = (await devPromptRes.json()) as { finalText: string };
    const reviewPromptBody = (await reviewPromptRes.json()) as { finalText: string };
    expect(devPromptBody.finalText).toBe('[dev-bot-reply] isolated response');
    expect(reviewPromptBody.finalText).toBe('[review-bot-reply] isolated response');

    // 4. Verify spawn args point to strictly isolated .anything-agy/profiles/<id> and USERPROFILE is untouched
    const devCall = mockSpawn.calls.find((c) => c.args.includes('.anything-agy/profiles/dev-bot'));
    const reviewCall = mockSpawn.calls.find((c) =>
      c.args.includes('.anything-agy/profiles/review-bot'),
    );
    expect(devCall).toBeDefined();
    expect(reviewCall).toBeDefined();
    expect(devCall!.args).toEqual([
      'acp',
      '--gemini-dir',
      '.anything-agy/profiles/dev-bot',
      '--app-data-dir',
      'antigravity-cli',
      '--process-per-session',
      '--disable-telemetry',
    ]);
    expect(reviewCall!.args).toEqual([
      'acp',
      '--gemini-dir',
      '.anything-agy/profiles/review-bot',
      '--app-data-dir',
      'antigravity-cli',
      '--process-per-session',
      '--disable-telemetry',
    ]);
    expect(devCall!.env?.USERPROFILE).toBe(process.env.USERPROFILE);
    expect(reviewCall!.env?.USERPROFILE).toBe(process.env.USERPROFILE);

    // 5. Verify zero cross-contamination of rules, plugins, plugin-data, and session messages
    const devRulesCheck = (await (
      await fetch(`${baseUrl}/api/v1/profiles/dev-bot/rules`)
    ).json()) as { content: string };
    const reviewRulesCheck = (await (
      await fetch(`${baseUrl}/api/v1/profiles/review-bot/rules`)
    ).json()) as { content: string };
    expect(devRulesCheck.content).toBe('# DEV_RULES\nAlways write tests.');
    expect(reviewRulesCheck.content).toBe('# REVIEW_RULES\nRead-only review.');

    const devPlugins = (await (
      await fetch(`${baseUrl}/api/v1/profiles/dev-bot/plugins`)
    ).json()) as { plugins: Array<{ name: string; hasData: boolean }> };
    const reviewPlugins = (await (
      await fetch(`${baseUrl}/api/v1/profiles/review-bot/plugins`)
    ).json()) as { plugins: Array<{ name: string; hasData: boolean }> };
    expect(devPlugins.plugins.map((p) => p.name)).toEqual(['memloom']);
    expect(devPlugins.plugins[0]?.hasData).toBe(false);
    expect(reviewPlugins.plugins).toEqual([]);

    const devMsgs = (await (
      await fetch(`${baseUrl}/api/v1/sessions/${devSession.id}/messages`)
    ).json()) as { events: Array<{ eventType: string; payload: Record<string, unknown> }> };
    const reviewMsgs = (await (
      await fetch(`${baseUrl}/api/v1/sessions/${reviewSession.id}/messages`)
    ).json()) as { events: Array<{ eventType: string; payload: Record<string, unknown> }> };

    expect(JSON.stringify(devMsgs.events)).not.toContain('review-bot-reply');
    expect(JSON.stringify(reviewMsgs.events)).not.toContain('dev-bot-reply');

    // 6. Verify tmpHome/.gemini is byte-for-byte identical and real os.homedir()/.gemini is untouched
    const hostSnapshotAfter = await snapshotDir(path.join(tmpHome, '.gemini'));
    expect(hostSnapshotAfter).toEqual(hostSnapshotBefore);

    if (realHostBefore !== null) {
      const realHostAfter = await fs.readdir(realHostGemini);
      expect(realHostAfter).toEqual(realHostBefore);
    }
  });
});
