import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppError } from '@anything-agy/protocol';
import { ProfileStore, resolveStoragePaths } from '../src/index.js';

describe('ProfileStore', () => {
  let tmpHome: string;
  let store: ProfileStore;

  beforeEach(async () => {
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-wb-store-'));
    store = new ProfileStore(resolveStoragePaths(tmpHome));
  });

  afterEach(async () => {
    await fs.rm(tmpHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  });

  it('rejects path traversal and invalid profileId with VALIDATION_ERROR', async () => {
    for (const bad of ['../.gemini', 'a/b', 'a\\b', 'UpperCase', '', '-leading-dash', '_leading_under', 'a'.repeat(65)]) {
      await expect(store.createProfile({ id: bad, name: 'Bad' }))
        .rejects.toMatchObject({ code: 'VALIDATION_ERROR', statusCode: 400 });
    }
    await expect(store.getProfile('../.gemini'))
      .rejects.toBeInstanceOf(AppError);
    await expect(store.getProfile('../.gemini'))
      .rejects.toMatchObject({ code: 'VALIDATION_ERROR', statusCode: 400 });
  });

  it('initializes full directory structure and rejects duplicate profile with CONFLICT', async () => {
    const created = await store.createProfile({ id: 'dev', name: 'Dev', description: 'Dev env' });
    expect(created.id).toBe('dev');
    expect(created.authMode).toBe('oauth');
    expect(created.hasApiKey).toBe(false);
    expect(created.includeDefaultCustomizations).toBe(true);
    expect(created.configRevision).toBe(1);

    const profileDir = path.join(tmpHome, '.anything-agy', 'profiles', 'dev');
    for (const rel of [
      'profile.meta.json',
      'AGENTS.md',
      path.join('config', 'config.json'),
      path.join('config', 'mcp_config.json'),
      path.join('config', 'plugins'),
      path.join('config', 'skills'),
      path.join('config', 'agents'),
      path.join('antigravity-cli', 'settings.json'),
    ]) {
      await expect(fs.access(path.join(profileDir, rel))).resolves.toBeUndefined();
    }

    await expect(store.createProfile({ id: 'dev', name: 'Duplicate' }))
      .rejects.toMatchObject({ code: 'CONFLICT', statusCode: 409 });

    await expect(store.getProfile('non-existent'))
      .rejects.toMatchObject({ code: 'NOT_FOUND', statusCode: 404 });

    expect(await store.getSettings('dev')).toEqual({
      agentMode: 'auto',
      toolPermission: 'always-proceed',
      enableTerminalSandbox: true,
      allowNonWorkspaceAccess: true,
    });
  });

  it('preserves unknown keys in settings.json and enforces single source of truth for modelProvider', async () => {
    await store.createProfile({ id: 'dev', name: 'Dev' });
    const settingsPath = path.join(tmpHome, '.anything-agy', 'profiles', 'dev', 'antigravity-cli', 'settings.json');
    await fs.writeFile(settingsPath, JSON.stringify({ trustedWorkspaces: ['C:\\repo'], agentMode: 'default' }));

    const { settings } = await store.putSettings('dev', { agentMode: 'auto', toolPermission: 'proceed-in-sandbox' });
    expect(settings.trustedWorkspaces).toEqual(['C:\\repo']);
    expect(settings.agentMode).toBe('auto');

    // Protected field modelProvider cannot be directly set via putSettings
    const hacked = await store.putSettings('dev', { modelProvider: 'evil' } as never);
    expect(hacked.settings.modelProvider).toBeUndefined();

    // Switching to gemini_api_key without key fails
    await expect(store.updateProfile('dev', { authMode: 'gemini_api_key' }))
      .rejects.toMatchObject({ code: 'VALIDATION_ERROR', statusCode: 400 });

    // Setting key + switching writes modelProvider=gemini, never exposes key on ProfileView
    const updated = await store.updateProfile('dev', { authMode: 'gemini_api_key', apiKey: 'sk-test-123' });
    expect(updated.hasApiKey).toBe(true);
    expect(JSON.stringify(updated)).not.toContain('sk-test-123');
    expect((await store.getSettings('dev')).modelProvider).toBe('gemini');
    expect(await store.readApiKey('dev')).toBe('sk-test-123');

    // Deleting key rolls back authMode to oauth and removes modelProvider
    const rolled = await store.deleteApiKey('dev');
    expect(rolled.authMode).toBe('oauth');
    expect(rolled.hasApiKey).toBe(false);
    expect((await store.getSettings('dev')).modelProvider).toBeUndefined();
    expect(await store.readApiKey('dev')).toBeUndefined();
  });

  it('increments configRevision and triggers onConfigChanged on setApiKey updates and config writes', async () => {
    const onConfigChanged = vi.fn();
    const observedStore = new ProfileStore(resolveStoragePaths(tmpHome), { onConfigChanged });
    const created = await observedStore.createProfile({ id: 'obs', name: 'Observed' });
    expect(created.configRevision).toBe(1);
    expect(onConfigChanged).not.toHaveBeenCalled();

    const afterKey1 = await observedStore.setApiKey('obs', 'key-v1');
    expect(afterKey1.configRevision).toBe(2);
    expect(afterKey1.hasApiKey).toBe(true);
    expect(onConfigChanged).toHaveBeenCalledTimes(1);
    expect(onConfigChanged).toHaveBeenLastCalledWith('obs');

    // Updating an existing API key also bumps configRevision and triggers onConfigChanged
    const afterKey2 = await observedStore.setApiKey('obs', 'key-v2');
    expect(afterKey2.configRevision).toBe(3);
    expect(await observedStore.readApiKey('obs')).toBe('key-v2');
    expect(onConfigChanged).toHaveBeenCalledTimes(2);

    const afterRules = await observedStore.putRules('obs', '# Custom rule');
    expect(afterRules.configRevision).toBe(4);
    expect(await observedStore.getRules('obs')).toBe('# Custom rule');
    expect(onConfigChanged).toHaveBeenCalledTimes(3);

    const afterMcp = await observedStore.putMcpConfig('obs', { mcpServers: { demo: { command: 'node' } } });
    expect(afterMcp.configRevision).toBe(5);
    expect(await observedStore.getMcpConfig('obs')).toEqual({ mcpServers: { demo: { command: 'node' } } });
    expect(onConfigChanged).toHaveBeenCalledTimes(4);
  });

  it('rejects invalid MCP config or empty API key with VALIDATION_ERROR', async () => {
    await store.createProfile({ id: 'val', name: 'Val' });
    await expect(store.setApiKey('val', '   '))
      .rejects.toMatchObject({ code: 'VALIDATION_ERROR', statusCode: 400 });
    await expect(store.putMcpConfig('val', { invalidRoot: true }))
      .rejects.toMatchObject({ code: 'VALIDATION_ERROR', statusCode: 400 });
    await expect(store.putRules('val', 123 as never))
      .rejects.toMatchObject({ code: 'VALIDATION_ERROR', statusCode: 400 });
  });

  it('clones profile without secrets, conversations, or plugin_data by default', async () => {
    await store.createProfile({ id: 'src', name: 'Src' });
    await store.updateProfile('src', { authMode: 'gemini_api_key', apiKey: 'secret-k' });
    await store.putRules('src', '# RULE_SRC');
    const srcDir = path.join(tmpHome, '.anything-agy', 'profiles', 'src');
    await fs.mkdir(path.join(srcDir, 'antigravity-cli', 'conversations'), { recursive: true });
    await fs.writeFile(path.join(srcDir, 'antigravity-cli', 'conversations', 'c1.json'), '{}');
    await fs.mkdir(path.join(srcDir, 'antigravity-cli', 'log'), { recursive: true });
    await fs.writeFile(path.join(srcDir, 'antigravity-cli', 'log', 'app.log'), 'log');
    await fs.writeFile(path.join(srcDir, 'antigravity-cli', 'history.jsonl'), '{}\n');
    await fs.writeFile(path.join(srcDir, 'antigravity-cli', 'conversation_summaries.db'), 'db');
    await fs.mkdir(path.join(srcDir, 'antigravity-cli', 'plugin_data', 'memloom'), { recursive: true });
    await fs.writeFile(path.join(srcDir, 'antigravity-cli', 'plugin_data', 'memloom', 'db.sqlite'), 'data');

    const cloned = await store.cloneProfile('src', { newId: 'dst', name: 'Dst' });
    expect(cloned.authMode).toBe('oauth');
    expect(cloned.hasApiKey).toBe(false);
    expect((await store.getSettings('dst')).modelProvider).toBeUndefined();
    expect(await store.getRules('dst')).toBe('# RULE_SRC');
    expect(await store.readApiKey('dst')).toBeUndefined();
    const dstDir = path.join(tmpHome, '.anything-agy', 'profiles', 'dst');
    await expect(fs.access(path.join(dstDir, 'antigravity-cli', 'conversations', 'c1.json'))).rejects.toThrow();
    await expect(fs.access(path.join(dstDir, 'antigravity-cli', 'log', 'app.log'))).rejects.toThrow();
    await expect(fs.access(path.join(dstDir, 'antigravity-cli', 'history.jsonl'))).rejects.toThrow();
    await expect(fs.access(path.join(dstDir, 'antigravity-cli', 'conversation_summaries.db'))).rejects.toThrow();
    await expect(fs.access(path.join(dstDir, 'antigravity-cli', 'plugin_data', 'memloom', 'db.sqlite'))).rejects.toThrow();

    const clonedWithData = await store.cloneProfile('src', {
      newId: 'dst-data',
      name: 'Dst With Data',
      includePluginData: true,
    });
    expect(clonedWithData.id).toBe('dst-data');
    const dstDataDir = path.join(tmpHome, '.anything-agy', 'profiles', 'dst-data');
    await expect(fs.readFile(path.join(dstDataDir, 'antigravity-cli', 'plugin_data', 'memloom', 'db.sqlite'), 'utf8'))
      .resolves.toBe('data');
  });

  it('deletes profile directory cleanly', async () => {
    await store.createProfile({ id: 'temp', name: 'Temp' });
    await store.deleteProfileDir('temp');
    await expect(store.getProfile('temp')).rejects.toMatchObject({ code: 'NOT_FOUND', statusCode: 404 });
    // Deleting non-existent directory is idempotent
    await expect(store.deleteProfileDir('temp')).resolves.toBeUndefined();
  });

  it('lists profiles and resolves safe relative gemini-dir paths', async () => {
    expect(await store.listProfiles()).toEqual([]);
    await store.createProfile({ id: 'alpha', name: 'Alpha' });
    await store.createProfile({ id: 'beta', name: 'Beta' });

    const listed = await store.listProfiles();
    expect(listed.map((p) => p.id)).toEqual(['alpha', 'beta']);

    const paths = resolveStoragePaths(tmpHome);
    expect(paths.profileGeminiRelDir('alpha')).toBe('.anything-agy/profiles/alpha');
    expect(() => paths.profileGeminiRelDir('../evil')).toThrowError(AppError);
  });
});
