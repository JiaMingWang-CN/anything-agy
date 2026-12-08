import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  AppError,
  PLUGIN_NAME_REGEX,
  type PluginSummary,
} from '@anything-agy/protocol';
import type { StoragePaths } from './paths.js';
import type { ProfileStore } from './profile-store.js';

const RM_OPTIONS = { recursive: true, force: true, maxRetries: 5, retryDelay: 150 } as const;
const DEFAULT_INSTALL_TIMEOUT_MS = 120_000;

const MANIFEST_REL_PATHS = [
  'plugin.json',
  path.join('.antigravity-plugin', 'plugin.json'),
  path.join('.gemini-plugin', 'plugin.json'),
] as const;

export type PluginCommandRunner = (
  args: string[],
  opts: { env: NodeJS.ProcessEnv; timeoutMs: number },
) => Promise<{ exitCode: number; stdout: string; stderr: string }>;

export type ProfileLockGuard = (
  profileId: string,
  opts: { force?: boolean; reason: string },
) => Promise<void>;

export interface HostPluginInfo {
  id: string;
  sourceDirName: string;
  name: string;
  displayName?: string;
  version?: string;
  description?: string;
  path: string;
}

interface PluginManifest {
  name?: unknown;
  displayName?: unknown;
  version?: unknown;
  description?: unknown;
}

interface ProfileConfigJson {
  plugins?: Record<string, { enabled?: boolean }>;
  [key: string]: unknown;
}

function isErrnoException(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && 'code' in err;
}

function hasPathTraversal(raw: string): boolean {
  const trimmed = raw.trim();
  return (
    trimmed.length === 0 ||
    raw !== trimmed ||
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.includes('..') ||
    trimmed.includes('/') ||
    trimmed.includes('\\')
  );
}

function isSafePluginId(id: string): boolean {
  return (
    PLUGIN_NAME_REGEX.test(id) &&
    id !== '.' &&
    id !== '..' &&
    !id.includes('..') &&
    !id.includes('/') &&
    !id.includes('\\')
  );
}

function assertValidPluginId(pluginName: string): void {
  if (!pluginName || hasPathTraversal(pluginName) || !isSafePluginId(pluginName)) {
    throw new AppError('VALIDATION_ERROR', `Invalid pluginName: "${pluginName}"`);
  }
}

function assertSafeLookupName(pluginName: string): void {
  if (!pluginName || hasPathTraversal(pluginName)) {
    throw new AppError('VALIDATION_ERROR', `Invalid pluginName: "${pluginName}"`);
  }
}

export function normalizePluginId(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    return 'p-plugin';
  }

  let sanitized = trimmed
    .replace(/[^a-zA-Z0-9._-]/g, '-')
    .replace(/\.{2,}/g, '-');

  if (!sanitized) {
    return 'p-plugin';
  }

  if (!/^[a-zA-Z0-9]/.test(sanitized)) {
    sanitized = sanitized.startsWith('-') ? `p${sanitized}` : `p-${sanitized}`;
  }

  sanitized = sanitized.slice(0, 64);

  if (!isSafePluginId(sanitized)) {
    return 'p-plugin';
  }
  return sanitized;
}

function killProcessTree(pid: number): void {
  if (process.platform === 'win32') {
    const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    killer.unref();
    return;
  }
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    // Ignore if already exited
  }
  setTimeout(() => {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Ignore if already exited
    }
  }, 500).unref();
}

export const defaultRunAgyCommand: PluginCommandRunner = (args, opts) => {
  const bin = process.env.AGY_BIN || 'agy';
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      env: opts.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let stdout = '';
    let stderr = '';
    let settled = false;

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      if (child.pid !== undefined) {
        killProcessTree(child.pid);
      } else {
        child.kill('SIGKILL');
      }
      reject(
        new AppError(
          'TIMEOUT',
          `Command "${bin} ${args.join(' ')}" timed out after ${opts.timeoutMs}ms`,
        ),
      );
    }, opts.timeoutMs);

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(
        new AppError('RUNTIME_ERROR', `Failed to run "${bin} ${args.join(' ')}": ${err.message}`),
      );
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        exitCode: code ?? 1,
        stdout,
        stderr,
      });
    });
  });
};

async function readManifestFromDir(pluginDir: string): Promise<PluginManifest | null> {
  for (const rel of MANIFEST_REL_PATHS) {
    const candidate = path.join(pluginDir, rel);
    try {
      const raw = await fs.readFile(candidate, 'utf8');
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as PluginManifest;
      }
    } catch {
      // Try next manifest path
    }
  }
  return null;
}

function readOptionalString(val: unknown): string | undefined {
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : undefined;
}

async function copyPluginCodeWithoutData(srcDir: string, destDir: string): Promise<void> {
  await fs.mkdir(path.dirname(destDir), { recursive: true });
  await fs.cp(srcDir, destDir, {
    recursive: true,
    filter: (srcPath) => {
      const rel = path.relative(srcDir, srcPath);
      if (!rel) return true;
      const segments = rel.split(/[\\/]+/);
      return !segments.includes('plugin-data') && !segments.includes('plugin_data');
    },
  });
}

export class PluginService {
  private readonly paths: StoragePaths;
  private readonly profileStore: ProfileStore;
  private readonly runAgyCommand: PluginCommandRunner;
  private readonly ensureProfileUnlocked?: ProfileLockGuard;
  private readonly installTimeoutMs: number;

  constructor(deps: {
    paths: StoragePaths;
    profileStore: ProfileStore;
    runAgyCommand?: PluginCommandRunner;
    ensureProfileUnlocked?: ProfileLockGuard;
    installTimeoutMs?: number;
  }) {
    this.paths = deps.paths;
    this.profileStore = deps.profileStore;
    this.runAgyCommand = deps.runAgyCommand ?? defaultRunAgyCommand;
    this.ensureProfileUnlocked = deps.ensureProfileUnlocked;
    this.installTimeoutMs = deps.installTimeoutMs ?? DEFAULT_INSTALL_TIMEOUT_MS;
  }

  private profilePluginsDir(profileId: string): string {
    return path.join(this.paths.profileDir(profileId), 'config', 'plugins');
  }

  private profileConfigJsonPath(profileId: string): string {
    return path.join(this.paths.profileDir(profileId), 'config', 'config.json');
  }

  private profilePluginDataDir(profileId: string, pluginName: string): string {
    return path.join(
      this.paths.profileDir(profileId),
      'antigravity-cli',
      'plugin_data',
      pluginName,
    );
  }

  private async readProfileConfigJson(profileId: string): Promise<ProfileConfigJson> {
    const file = this.profileConfigJsonPath(profileId);
    try {
      const raw = await fs.readFile(file, 'utf8');
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as ProfileConfigJson;
      }
      return { plugins: {} };
    } catch (err) {
      if (isErrnoException(err) && err.code === 'ENOENT') {
        return { plugins: {} };
      }
      if (err instanceof SyntaxError) {
        throw new AppError('INTERNAL_ERROR', `Corrupted config.json at ${file}`);
      }
      throw err;
    }
  }

  private async writeProfileConfigJson(
    profileId: string,
    config: ProfileConfigJson,
  ): Promise<void> {
    const file = this.profileConfigJsonPath(profileId);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  }

  private async hasPluginData(profileId: string, pluginName: string): Promise<boolean> {
    try {
      await fs.access(this.profilePluginDataDir(profileId, pluginName));
      return true;
    } catch {
      return false;
    }
  }

  private async buildPluginSummary(
    profileId: string,
    pluginName: string,
    pluginDir: string,
    enabled: boolean,
  ): Promise<PluginSummary> {
    const manifest = await readManifestFromDir(pluginDir);
    const displayName = readOptionalString(manifest?.displayName);
    const version = readOptionalString(manifest?.version);
    const description = readOptionalString(manifest?.description);
    const hasData = await this.hasPluginData(profileId, pluginName);

    return {
      name: pluginName,
      ...(displayName !== undefined ? { displayName } : {}),
      ...(version !== undefined ? { version } : {}),
      ...(description !== undefined ? { description } : {}),
      enabled,
      path: pluginDir,
      hasData,
    };
  }

  private async scanPluginDirectory(pluginsBaseDir: string): Promise<HostPluginInfo[]> {
    let entries;
    try {
      entries = await fs.readdir(pluginsBaseDir, { withFileTypes: true });
    } catch (err) {
      if (isErrnoException(err) && err.code === 'ENOENT') {
        return [];
      }
      throw err;
    }

    const discovered: HostPluginInfo[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      const pluginDir = path.join(pluginsBaseDir, entry.name);
      const manifest = await readManifestFromDir(pluginDir);
      if (!manifest) {
        continue;
      }

      const manifestName = readOptionalString(manifest.name);
      const rawIdentifier = manifestName ?? entry.name;
      const id = isSafePluginId(rawIdentifier)
        ? rawIdentifier
        : normalizePluginId(rawIdentifier);
      const displayName = readOptionalString(manifest.displayName);
      const version = readOptionalString(manifest.version);
      const description = readOptionalString(manifest.description);

      discovered.push({
        id,
        sourceDirName: entry.name,
        name: manifestName ?? id,
        ...(displayName !== undefined ? { displayName } : {}),
        ...(version !== undefined ? { version } : {}),
        ...(description !== undefined ? { description } : {}),
        path: pluginDir,
      });
    }

    discovered.sort((a, b) => a.id.localeCompare(b.id) || a.sourceDirName.localeCompare(b.sourceDirName));
    return discovered;
  }

  async listHostPlugins(): Promise<HostPluginInfo[]> {
    return this.scanPluginDirectory(this.paths.hostPluginsDir);
  }

  async listProfilePlugins(profileId: string): Promise<PluginSummary[]> {
    await this.profileStore.getProfile(profileId);
    const pluginsDir = this.profilePluginsDir(profileId);
    let entries;
    try {
      entries = await fs.readdir(pluginsDir, { withFileTypes: true });
    } catch (err) {
      if (isErrnoException(err) && err.code === 'ENOENT') {
        return [];
      }
      throw err;
    }

    const config = await this.readProfileConfigJson(profileId);
    const pluginFlags = config.plugins ?? {};
    const summaries: PluginSummary[] = [];

    for (const entry of entries) {
      if (!entry.isDirectory() || !isSafePluginId(entry.name)) {
        continue;
      }
      const pluginDir = path.join(pluginsDir, entry.name);
      const enabledFlag = pluginFlags[entry.name]?.enabled;
      const enabled = typeof enabledFlag === 'boolean' ? enabledFlag : true;
      summaries.push(await this.buildPluginSummary(profileId, entry.name, pluginDir, enabled));
    }

    summaries.sort((a, b) => a.name.localeCompare(b.name));
    return summaries;
  }

  async cloneFromHost(
    profileId: string,
    input: { pluginName: string; overwrite?: boolean; force?: boolean },
  ): Promise<PluginSummary> {
    await this.profileStore.getProfile(profileId);
    assertSafeLookupName(input.pluginName);

    const hostPlugins = await this.listHostPlugins();
    const hostPlugin = hostPlugins.find(
      (p) => p.id === input.pluginName || p.sourceDirName === input.pluginName,
    );
    if (!hostPlugin) {
      throw new AppError('NOT_FOUND', `Host plugin "${input.pluginName}" not found`);
    }

    const targetId = hostPlugin.id;
    const destDir = path.join(this.profilePluginsDir(profileId), targetId);

    let exists = false;
    try {
      await fs.access(destDir);
      exists = true;
    } catch {
      exists = false;
    }

    if (exists && !input.overwrite) {
      throw new AppError(
        'CONFLICT',
        `Plugin "${targetId}" is already installed in profile "${profileId}"`,
      );
    }

    if (exists) {
      await this.ensureProfileUnlocked?.(profileId, {
        force: input.force,
        reason: `overwrite plugin "${targetId}"`,
      });
      await fs.rm(destDir, RM_OPTIONS);
    }

    await copyPluginCodeWithoutData(hostPlugin.path, destDir);

    const config = await this.readProfileConfigJson(profileId);
    const pluginsMap = config.plugins ? { ...config.plugins } : {};
    pluginsMap[targetId] = { enabled: true };
    await this.writeProfileConfigJson(profileId, { ...config, plugins: pluginsMap });

    await this.profileStore.bumpConfigRevision(profileId);
    return this.buildPluginSummary(profileId, targetId, destDir, true);
  }

  async installPlugin(
    profileId: string,
    input: { target: string; overwrite?: boolean; force?: boolean },
  ): Promise<{ installed: PluginSummary[] }> {
    await this.profileStore.getProfile(profileId);
    const target = input.target?.trim() ?? '';
    if (!target) {
      throw new AppError('VALIDATION_ERROR', 'Plugin install target must not be empty');
    }

    const stageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-plugin-stage-'));
    try {
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        USERPROFILE: stageDir,
        HOME: stageDir,
      };

      const result = await this.runAgyCommand(['plugin', 'install', target], {
        env,
        timeoutMs: this.installTimeoutMs,
      });

      if (result.exitCode !== 0) {
        const detail = (result.stderr || result.stdout || `exit code ${result.exitCode}`).trim();
        throw new AppError('RUNTIME_ERROR', `Plugin install failed: ${detail}`);
      }

      const stagedPluginsDir = path.join(stageDir, '.gemini', 'config', 'plugins');
      const stagedPlugins = await this.scanPluginDirectory(stagedPluginsDir);
      if (stagedPlugins.length === 0) {
        throw new AppError(
          'RUNTIME_ERROR',
          `No valid plugins found in staging output for target "${target}"`,
        );
      }

      const existingConflicts: string[] = [];
      for (const plugin of stagedPlugins) {
        const destDir = path.join(this.profilePluginsDir(profileId), plugin.id);
        try {
          await fs.access(destDir);
          existingConflicts.push(plugin.id);
        } catch {
          // Not present
        }
      }

      if (existingConflicts.length > 0 && !input.overwrite) {
        throw new AppError(
          'CONFLICT',
          `Plugin(s) already installed in profile "${profileId}": ${existingConflicts.join(', ')}`,
        );
      }

      if (existingConflicts.length > 0) {
        await this.ensureProfileUnlocked?.(profileId, {
          force: input.force,
          reason: `overwrite plugin(s) ${existingConflicts.join(', ')}`,
        });
      }

      const config = await this.readProfileConfigJson(profileId);
      const pluginsMap = config.plugins ? { ...config.plugins } : {};
      const installed: PluginSummary[] = [];

      for (const plugin of stagedPlugins) {
        const destDir = path.join(this.profilePluginsDir(profileId), plugin.id);
        if (existingConflicts.includes(plugin.id)) {
          await fs.rm(destDir, RM_OPTIONS);
        }
        await copyPluginCodeWithoutData(plugin.path, destDir);
        pluginsMap[plugin.id] = { enabled: true };
        installed.push(await this.buildPluginSummary(profileId, plugin.id, destDir, true));
      }

      await this.writeProfileConfigJson(profileId, { ...config, plugins: pluginsMap });
      await this.profileStore.bumpConfigRevision(profileId);

      return { installed };
    } finally {
      await fs.rm(stageDir, RM_OPTIONS).catch(() => undefined);
    }
  }

  async setPluginEnabled(
    profileId: string,
    pluginName: string,
    enabled: boolean,
  ): Promise<PluginSummary> {
    await this.profileStore.getProfile(profileId);
    assertValidPluginId(pluginName);

    const pluginDir = path.join(this.profilePluginsDir(profileId), pluginName);
    try {
      await fs.access(pluginDir);
    } catch {
      throw new AppError(
        'NOT_FOUND',
        `Plugin "${pluginName}" is not installed in profile "${profileId}"`,
      );
    }

    const config = await this.readProfileConfigJson(profileId);
    const pluginsMap = config.plugins ? { ...config.plugins } : {};
    pluginsMap[pluginName] = { enabled };
    await this.writeProfileConfigJson(profileId, { ...config, plugins: pluginsMap });

    await this.profileStore.bumpConfigRevision(profileId);
    return this.buildPluginSummary(profileId, pluginName, pluginDir, enabled);
  }

  async uninstallPlugin(
    profileId: string,
    pluginName: string,
    opts?: { purgeData?: boolean; force?: boolean },
  ): Promise<void> {
    await this.profileStore.getProfile(profileId);
    assertValidPluginId(pluginName);

    const pluginDir = path.join(this.profilePluginsDir(profileId), pluginName);
    try {
      await fs.access(pluginDir);
    } catch {
      throw new AppError(
        'NOT_FOUND',
        `Plugin "${pluginName}" is not installed in profile "${profileId}"`,
      );
    }

    await this.ensureProfileUnlocked?.(profileId, {
      force: opts?.force,
      reason: `uninstall plugin "${pluginName}"`,
    });

    await fs.rm(pluginDir, RM_OPTIONS);

    const config = await this.readProfileConfigJson(profileId);
    if (config.plugins && pluginName in config.plugins) {
      const pluginsMap = { ...config.plugins };
      delete pluginsMap[pluginName];
      await this.writeProfileConfigJson(profileId, { ...config, plugins: pluginsMap });
    }

    if (opts?.purgeData === true) {
      await fs.rm(this.profilePluginDataDir(profileId, pluginName), RM_OPTIONS);
    }

    await this.profileStore.bumpConfigRevision(profileId);
  }
}
