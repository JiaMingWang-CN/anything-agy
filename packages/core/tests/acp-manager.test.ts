import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppError } from '@anything-agy/protocol';
import {
  AcpManager,
  ProfileStore,
  resolveStoragePaths,
  type StoragePaths,
} from '../src/index.js';

const RM_OPTIONS = { recursive: true, force: true, maxRetries: 5, retryDelay: 150 } as const;

interface SpawnCall {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv | undefined;
  cwd: string | undefined;
  child: EventEmitter & {
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
    pid: number;
    kill: ReturnType<typeof vi.fn>;
  };
}

function createAutoRespondingSpawn(opts?: {
  onRequest?: (
    req: Record<string, unknown>,
    child: SpawnCall['child'],
  ) => void;
}) {
  const calls: SpawnCall[] = [];
  let nextPid = 50000;

  const spawnFn = vi.fn((command: string, args: readonly string[] = [], spawnOpts: { env?: NodeJS.ProcessEnv; cwd?: string } = {}) => {
    const child = new EventEmitter() as SpawnCall['child'];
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
        if (opts?.onRequest) {
          opts.onRequest(msg, child);
        } else if (msg.id !== undefined) {
          if (msg.method === 'initialize') {
            child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })}\n`);
          } else if (msg.method === 'session/new') {
            child.stdout.write(
              `${JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                result: {
                  sessionId: 'probe-sess-1',
                  models: { availableModels: [{ modelId: 'm1', name: 'Model 1' }] },
                  modes: [{ id: 'default', name: 'Default' }],
                  configOptions: [
                    { id: 'model', name: 'Model', currentValue: 'm1', options: [{ value: 'm1', name: 'Model 1' }] },
                  ],
                },
              })}\n`,
            );
          } else {
            child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} })}\n`);
          }
        }
      }
    });

    child.stdin.on('finish', () => {
      queueMicrotask(() => {
        child.emit('exit', 0, null);
      });
    });

    calls.push({
      command,
      args: [...args],
      env: spawnOpts.env,
      cwd: spawnOpts.cwd ? String(spawnOpts.cwd) : undefined,
      child,
    });
    return child as unknown as ChildProcess;
  });

  return { spawnFn, calls };
}

describe('AcpManager', () => {
  let tmpHome: string;
  let paths: StoragePaths;
  let profileStore: ProfileStore;
  let mgr: AcpManager;

  beforeEach(async () => {
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-wb-acpmgr-'));
    paths = resolveStoragePaths(tmpHome);
    profileStore = new ProfileStore(paths);
    await profileStore.createProfile({ id: 'dev', name: 'Dev' });
  });

  afterEach(async () => {
    await mgr?.shutdownAll().catch(() => undefined);
    vi.useRealTimers();
    await fs.rm(tmpHome, RM_OPTIONS);
  });

  it('spawns with exact isolation flags, preserves USERPROFILE/HOME, and injects GEMINI_API_KEY only into child env', async () => {
    const { spawnFn, calls } = createAutoRespondingSpawn();
    const originalHostKey = process.env.GEMINI_API_KEY;
    mgr = new AcpManager({
      paths,
      profileStore,
      agyBinPath: 'agy-test',
      spawnFn: spawnFn as unknown as typeof import('node:child_process').spawn,
      onSessionUpdate: () => undefined,
      onPermissionRequest: async () => ({ outcome: { outcome: 'cancelled' } }),
      onProcessExit: () => undefined,
      isProfileBusy: () => false,
    });

    // Coalesce concurrent getClient calls into single spawn
    const [c1, c2, c3] = await Promise.all([
      mgr.getClient('dev'),
      mgr.getClient('dev'),
      mgr.getClient('dev'),
    ]);
    expect(c1).toBe(c2);
    expect(c2).toBe(c3);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.command).toBe('agy-test');
    expect(calls[0]!.args).toEqual([
      'acp',
      '--gemini-dir',
      paths.profileGeminiRelDir('dev'),
      '--app-data-dir',
      'antigravity-cli',
      '--process-per-session',
      '--disable-telemetry',
    ]);
    expect(calls[0]!.env?.USERPROFILE).toBe(process.env.USERPROFILE);
    expect(calls[0]!.env?.HOME).toBe(process.env.HOME);
    expect(mgr.getRuntimeStatus('dev')).toBe('running');

    // Profile with includeDefaultCustomizations=false and gemini_api_key
    await profileStore.createProfile({
      id: 'api-prof',
      name: 'API Prof',
      authMode: 'gemini_api_key',
      apiKey: 'sk-isolated-key',
      includeDefaultCustomizations: false,
    });

    await mgr.getClient('api-prof');
    expect(calls).toHaveLength(2);
    expect(calls[1]!.args).toEqual([
      'acp',
      '--gemini-dir',
      paths.profileGeminiRelDir('api-prof'),
      '--app-data-dir',
      'antigravity-cli',
      '--process-per-session',
      '--disable-telemetry',
      '--include-default-customizations=false',
    ]);
    expect(calls[1]!.env?.GEMINI_API_KEY).toBe('sk-isolated-key');
    expect(process.env.GEMINI_API_KEY).toBe(originalHostKey);
  });

  it('caches discoverModels per (profileId, configRevision) and invalidates on refresh or notifyConfigChanged', async () => {
    const rpcMethods: string[] = [];
    const { spawnFn } = createAutoRespondingSpawn({
      onRequest: (msg, child) => {
        if (typeof msg.method === 'string') {
          rpcMethods.push(msg.method);
        }
        if (msg.id === undefined) return;
        if (msg.method === 'initialize') {
          child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })}\n`);
        } else if (msg.method === 'session/new') {
          expect(msg.params).toMatchObject({ cwd: paths.probeEmptyDir });
          child.stdout.write(
            `${JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                sessionId: 'probe-1',
                models: { availableModels: [{ modelId: 'm1', name: 'Model 1' }] },
                modes: [],
                configOptions: [],
              },
            })}\n`,
          );
        } else {
          child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} })}\n`);
        }
      },
    });

    mgr = new AcpManager({
      paths,
      profileStore,
      spawnFn: spawnFn as unknown as typeof import('node:child_process').spawn,
      onSessionUpdate: () => undefined,
      onPermissionRequest: async () => ({ outcome: { outcome: 'cancelled' } }),
      onProcessExit: () => undefined,
      isProfileBusy: () => false,
    });

    const d1 = await mgr.discoverModels('dev');
    expect(d1.models).toEqual([{ modelId: 'm1', name: 'Model 1' }]);
    expect(rpcMethods).toEqual(['initialize', 'session/new', 'session/close']);

    // Cache hit
    const d2 = await mgr.discoverModels('dev');
    expect(d2).toEqual(d1);
    expect(rpcMethods).toEqual(['initialize', 'session/new', 'session/close']);

    // Force refresh
    await mgr.discoverModels('dev', true);
    expect(rpcMethods).toEqual([
      'initialize',
      'session/new',
      'session/close',
      'session/new',
      'session/close',
    ]);

    // Config change invalidates cache & shuts down idle process
    await mgr.notifyConfigChanged('dev');
    expect(mgr.getRuntimeStatus('dev')).toBe('stopped');

    await mgr.discoverModels('dev');
    expect(rpcMethods).toEqual([
      'initialize',
      'session/new',
      'session/close',
      'session/new',
      'session/close',
      'initialize',
      'session/new',
      'session/close',
    ]);
  });

  it('marks restart_pending when busy, recycles on onTurnSettled, and enforces ensureUnlocked', async () => {
    let busy = false;
    const { spawnFn, calls } = createAutoRespondingSpawn();

    mgr = new AcpManager({
      paths,
      profileStore,
      spawnFn: spawnFn as unknown as typeof import('node:child_process').spawn,
      onSessionUpdate: () => undefined,
      onPermissionRequest: async () => ({ outcome: { outcome: 'cancelled' } }),
      onProcessExit: () => undefined,
      isProfileBusy: () => busy,
    });

    await mgr.getClient('dev');
    expect(mgr.getRuntimeStatus('dev')).toBe('running');

    // ensureUnlocked throws CONFLICT when process is active and force is omitted
    await expect(mgr.ensureUnlocked('dev', { reason: 'delete profile' }))
      .rejects.toMatchObject({ code: 'CONFLICT', statusCode: 409 });

    // Busy profile defers restart
    busy = true;
    await mgr.notifyConfigChanged('dev');
    expect(mgr.getRuntimeStatus('dev')).toBe('restart_pending');
    expect(calls).toHaveLength(1);

    // Still busy -> onTurnSettled does not kill yet
    await mgr.onTurnSettled('dev');
    expect(mgr.getRuntimeStatus('dev')).toBe('restart_pending');

    // Settled -> recycles process
    busy = false;
    await mgr.onTurnSettled('dev');
    expect(mgr.getRuntimeStatus('dev')).toBe('stopped');

    // restartProfile spawns fresh client
    await mgr.restartProfile('dev');
    expect(mgr.getRuntimeStatus('dev')).toBe('running');
    expect(calls).toHaveLength(2);

    // ensureUnlocked with force=true shuts down active process
    await mgr.ensureUnlocked('dev', { force: true, reason: 'delete profile' });
    expect(mgr.getRuntimeStatus('dev')).toBe('stopped');
  });

  it('reclaims idle process after idleTimeoutMs', async () => {
    vi.useFakeTimers();
    const { spawnFn } = createAutoRespondingSpawn();

    mgr = new AcpManager({
      paths,
      profileStore,
      idleTimeoutMs: 1000,
      spawnFn: spawnFn as unknown as typeof import('node:child_process').spawn,
      onSessionUpdate: () => undefined,
      onPermissionRequest: async () => ({ outcome: { outcome: 'cancelled' } }),
      onProcessExit: () => undefined,
      isProfileBusy: () => false,
    });

    await mgr.getClient('dev');
    expect(mgr.getRuntimeStatus('dev')).toBe('running');

    await vi.advanceTimersByTimeAsync(1005);
    await vi.waitFor(() => {
      expect(mgr.getRuntimeStatus('dev')).toBe('stopped');
    });
  });
});
