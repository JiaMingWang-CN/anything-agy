import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppError, PLUGIN_NAME_REGEX } from '@anything-agy/protocol';
import {
  PluginService,
  ProfileStore,
  normalizePluginId,
  resolveStoragePaths,
} from '../src/index.js';

const RM_OPTIONS = { recursive: true, force: true, maxRetries: 5, retryDelay: 150 } as const;

describe('normalizePluginId', () => {
  it('normalizes legacy, invalid, and oversized plugin identifiers to match PLUGIN_NAME_REGEX', () => {
    const cases = [
      ['memloom', 'memloom'],
      ['-1870732469773246571', 'p-1870732469773246571'],
      ['.hidden-plugin', 'p-.hidden-plugin'],
      ['@scope/my plugin!', 'p-scope-my-plugin-'],
      ['---', 'p---'],
      ['', 'p-plugin'],
      ['a'.repeat(80), 'a'.repeat(64)],
      ['-' + 'x'.repeat(80), 'p-' + 'x'.repeat(62)],
    ] as const;

    for (const [raw, expected] of cases) {
      const normalized = normalizePluginId(raw);
      expect(normalized).toBe(expected);
      expect(normalized).toMatch(PLUGIN_NAME_REGEX);
      expect(normalized.length).toBeLessThanOrEqual(64);
    }
  });
});

describe('PluginService', () => {
  let tmpHome: string;
  let store: ProfileStore;
  let paths: ReturnType<typeof resolveStoragePaths>;

  beforeEach(async () => {
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-wb-plug-'));
    paths = resolveStoragePaths(tmpHome);
    store = new ProfileStore(paths);
    await store.createProfile({ id: 'dev', name: 'Dev' });

    // Seed fake host plugin + host plugin-data (must NEVER be copied)
    const hostMem = path.join(paths.hostPluginsDir, 'memloom');
    await fs.mkdir(hostMem, { recursive: true });
    await fs.writeFile(
      path.join(hostMem, 'plugin.json'),
      JSON.stringify({ name: 'memloom', version: '0.2.3', description: 'Memory plugin' }),
    );
    await fs.mkdir(path.join(hostMem, 'plugin_data'), { recursive: true });
    await fs.writeFile(path.join(hostMem, 'plugin_data', 'inner.db'), 'INNER_DATA');
    await fs.mkdir(path.join(hostMem, 'plugin-data'), { recursive: true });
    await fs.writeFile(path.join(hostMem, 'plugin-data', 'inner2.db'), 'INNER_DATA_2');

    await fs.mkdir(path.join(paths.hostGeminiDir, 'config', 'plugin-data', 'memloom'), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(paths.hostGeminiDir, 'config', 'plugin-data', 'memloom', 'secret.db'),
      'HOST_MEM',
    );
  });

  afterEach(async () => {
    await fs.rm(tmpHome, RM_OPTIONS);
  });

  it('clones plugin code from host without touching host dir or copying plugin-data', async () => {
    const svc = new PluginService({ paths, profileStore: store });
    const hostList = await svc.listHostPlugins();
    expect(hostList.map((p) => p.id)).toEqual(['memloom']);

    const cloned = await svc.cloneFromHost('dev', { pluginName: 'memloom' });
    expect(cloned.name).toBe('memloom');
    expect(cloned.enabled).toBe(true);
    expect(cloned.hasData).toBe(false);

    // Must not copy inner plugin_data or plugin-data subdirectories
    await expect(
      fs.access(path.join(cloned.path, 'plugin_data')),
    ).rejects.toThrow();
    await expect(
      fs.access(path.join(cloned.path, 'plugin-data')),
    ).rejects.toThrow();

    await expect(svc.cloneFromHost('dev', { pluginName: 'memloom' })).rejects.toMatchObject({
      code: 'CONFLICT',
      statusCode: 409,
    });
  });

  it('handles legacy negative-number host directory names end-to-end (clone, toggle, uninstall)', async () => {
    const legacyDirName = '-1870732469773246571';
    const legacyHostDir = path.join(paths.hostPluginsDir, legacyDirName);
    await fs.mkdir(path.join(legacyHostDir, '.antigravity-plugin'), { recursive: true });
    await fs.writeFile(
      path.join(legacyHostDir, '.antigravity-plugin', 'plugin.json'),
      JSON.stringify({ displayName: 'Legacy Plugin', version: '1.2.0' }),
    );

    const svc = new PluginService({ paths, profileStore: store });
    const hostList = await svc.listHostPlugins();
    const legacyInfo = hostList.find((p) => p.sourceDirName === legacyDirName);
    expect(legacyInfo).toBeDefined();
    expect(legacyInfo!.id).toBe('p-1870732469773246571');
    expect(legacyInfo!.id).toMatch(PLUGIN_NAME_REGEX);

    // Clone by sourceDirName and verify destination uses normalized id
    const cloned = await svc.cloneFromHost('dev', { pluginName: legacyDirName });
    expect(cloned.name).toBe('p-1870732469773246571');
    expect(path.basename(cloned.path)).toBe('p-1870732469773246571');
    expect(cloned.enabled).toBe(true);

    // Toggle disabled & enabled using normalized id
    const disabled = await svc.setPluginEnabled('dev', 'p-1870732469773246571', false);
    expect(disabled.enabled).toBe(false);
    const enabled = await svc.setPluginEnabled('dev', 'p-1870732469773246571', true);
    expect(enabled.enabled).toBe(true);

    // Uninstall using normalized id
    await svc.uninstallPlugin('dev', 'p-1870732469773246571');
    const remaining = await svc.listProfilePlugins('dev');
    expect(remaining).toEqual([]);
  });

  it('rejects traversal plugin names and enforces active lock guard on uninstall/overwrite', async () => {
    const guard = vi.fn(async (_id: string, opts: { force?: boolean }) => {
      if (!opts.force) throw new AppError('CONFLICT', 'Profile busy');
    });
    const svc = new PluginService({ paths, profileStore: store, ensureProfileUnlocked: guard });

    for (const bad of ['../bad', 'a/b', 'a\\b', '..\\bad', '']) {
      await expect(svc.cloneFromHost('dev', { pluginName: bad })).rejects.toMatchObject({
        code: 'VALIDATION_ERROR',
        statusCode: 400,
      });
      await expect(svc.setPluginEnabled('dev', bad, false)).rejects.toMatchObject({
        code: 'VALIDATION_ERROR',
        statusCode: 400,
      });
      await expect(svc.uninstallPlugin('dev', bad)).rejects.toMatchObject({
        code: 'VALIDATION_ERROR',
        statusCode: 400,
      });
    }

    await svc.cloneFromHost('dev', { pluginName: 'memloom' });

    // Overwrite calls ensureProfileUnlocked
    await expect(
      svc.cloneFromHost('dev', { pluginName: 'memloom', overwrite: true }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(
      svc.cloneFromHost('dev', { pluginName: 'memloom', overwrite: true, force: true }),
    ).resolves.toMatchObject({ name: 'memloom' });

    await expect(svc.uninstallPlugin('dev', 'memloom')).rejects.toMatchObject({ code: 'CONFLICT' });
    await svc.uninstallPlugin('dev', 'memloom', { force: true });
    expect(await svc.listProfilePlugins('dev')).toEqual([]);
  });

  it('stages multi-plugin install in isolated temp USERPROFILE without writing host ~/.gemini', async () => {
    let capturedStageDir = '';
    const runner = vi.fn(async (_args: string[], opts: { env: NodeJS.ProcessEnv }) => {
      capturedStageDir = opts.env.USERPROFILE!;
      expect(opts.env.HOME).toBe(capturedStageDir);
      const stagedBase = path.join(capturedStageDir, '.gemini', 'config', 'plugins');
      for (const n of ['alpha', 'beta']) {
        await fs.mkdir(path.join(stagedBase, n), { recursive: true });
        await fs.writeFile(
          path.join(stagedBase, n, 'plugin.json'),
          JSON.stringify({ name: n, version: '1.0.0' }),
        );
      }
      return { exitCode: 0, stdout: 'Successfully installed 2 plugins', stderr: '' };
    });

    const beforeProfile = await store.getProfile('dev');
    const svc = new PluginService({ paths, profileStore: store, runAgyCommand: runner });
    const res = await svc.installPlugin('dev', { target: 'https://github.com/org/multi' });
    expect(res.installed.map((p) => p.name).sort()).toEqual(['alpha', 'beta']);
    expect(res.installed.every((p) => p.enabled)).toBe(true);
    expect(runner.mock.calls[0]?.[1].env.USERPROFILE).not.toBe(tmpHome);

    // Staging dir cleaned up
    await expect(fs.access(capturedStageDir)).rejects.toThrow();

    // Config revision bumped
    const afterProfile = await store.getProfile('dev');
    expect(afterProfile.configRevision).toBe(beforeProfile.configRevision + 1);

    // Conflict when installing duplicate without overwrite
    await expect(
      svc.installPlugin('dev', { target: 'https://github.com/org/multi' }),
    ).rejects.toMatchObject({ code: 'CONFLICT', statusCode: 409 });

    // Overwrite works and sets enabled
    const overwritten = await svc.installPlugin('dev', {
      target: 'https://github.com/org/multi',
      overwrite: true,
    });
    expect(overwritten.installed.map((p) => p.name).sort()).toEqual(['alpha', 'beta']);

    // Host plugins untouched
    expect((await svc.listHostPlugins()).map((p) => p.name)).toEqual(['memloom']);
  });

  it('cleans up staging dir and throws RUNTIME_ERROR when agy command fails', async () => {
    let capturedStageDir = '';
    const runner = vi.fn(async (_args: string[], opts: { env: NodeJS.ProcessEnv }) => {
      capturedStageDir = opts.env.USERPROFILE!;
      return { exitCode: 1, stdout: '', stderr: 'Install failed' };
    });
    const svc = new PluginService({ paths, profileStore: store, runAgyCommand: runner });
    await expect(svc.installPlugin('dev', { target: 'bad-target' })).rejects.toMatchObject({
      code: 'RUNTIME_ERROR',
    });
    await expect(fs.access(capturedStageDir)).rejects.toThrow();
  });

  it('preserves plugin_data on uninstall by default and removes when purgeData=true', async () => {
    const svc = new PluginService({ paths, profileStore: store });
    await svc.cloneFromHost('dev', { pluginName: 'memloom' });
    const dataDir = path.join(paths.profileDir('dev'), 'antigravity-cli', 'plugin_data', 'memloom');
    await fs.mkdir(dataDir, { recursive: true });
    await fs.writeFile(path.join(dataDir, 'mem.db'), 'PROFILE_MEM');

    await svc.uninstallPlugin('dev', 'memloom');
    await expect(fs.access(path.join(dataDir, 'mem.db'))).resolves.toBeUndefined();

    await svc.cloneFromHost('dev', { pluginName: 'memloom' });
    await svc.uninstallPlugin('dev', 'memloom', { purgeData: true });
    await expect(fs.access(dataDir)).rejects.toThrow();
  });
});
