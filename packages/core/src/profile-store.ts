import fs from 'node:fs/promises';
import path from 'node:path';
import {
  AppError,
  CloneProfileInputSchema,
  CreateProfileInputSchema,
  PROFILE_ID_REGEX,
  ProfileSettingsPatchSchema,
  PutMcpInputSchema,
  PutRulesInputSchema,
  SetSecretInputSchema,
  UpdateProfileInputSchema,
  type CreateProfileInput,
  type ProfileMeta,
  type ProfileSettingsPatch,
  type ProfileView,
  type UpdateProfileInput,
} from '@anything-agy/protocol';
import type { StoragePaths } from './paths.js';

const RM_OPTIONS = { recursive: true, force: true, maxRetries: 5, retryDelay: 150 } as const;

export const DEFAULT_PROFILE_SETTINGS = {
  agentMode: 'auto',
  toolPermission: 'always-proceed',
  enableTerminalSandbox: true,
  allowNonWorkspaceAccess: true,
} as const;

interface SecretsPayload {
  geminiApiKey?: string;
}

function isErrnoException(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && 'code' in err;
}

function assertValidProfileId(profileId: string): void {
  if (!PROFILE_ID_REGEX.test(profileId)) {
    throw new AppError('VALIDATION_ERROR', `Invalid profileId: "${profileId}"`);
  }
}

export class ProfileStore {
  private readonly paths: StoragePaths;
  private readonly onConfigChanged?: (profileId: string) => void | Promise<void>;

  constructor(
    paths: StoragePaths,
    opts?: { onConfigChanged?: (profileId: string) => void | Promise<void> },
  ) {
    this.paths = paths;
    this.onConfigChanged = opts?.onConfigChanged;
  }

  private metaPath(profileId: string): string {
    return path.join(this.paths.profileDir(profileId), 'profile.meta.json');
  }

  private secretsPath(profileId: string): string {
    return path.join(this.paths.profileDir(profileId), 'secrets.json');
  }

  private rulesPath(profileId: string): string {
    return path.join(this.paths.profileDir(profileId), 'AGENTS.md');
  }

  private configJsonPath(profileId: string): string {
    return path.join(this.paths.profileDir(profileId), 'config', 'config.json');
  }

  private mcpConfigPath(profileId: string): string {
    return path.join(this.paths.profileDir(profileId), 'config', 'mcp_config.json');
  }

  private settingsPath(profileId: string): string {
    return path.join(this.paths.profileDir(profileId), 'antigravity-cli', 'settings.json');
  }

  private async readJsonOrNull<T>(filePath: string): Promise<T | null> {
    try {
      const raw = await fs.readFile(filePath, 'utf8');
      return JSON.parse(raw) as T;
    } catch (err) {
      if (isErrnoException(err) && err.code === 'ENOENT') {
        return null;
      }
      if (err instanceof SyntaxError) {
        throw new AppError('INTERNAL_ERROR', `Corrupted JSON file: ${filePath}`);
      }
      throw err;
    }
  }

  private async writeJson(
    filePath: string,
    data: unknown,
    opts?: { mode?: number },
  ): Promise<void> {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    const content = `${JSON.stringify(data, null, 2)}\n`;
    if (opts?.mode !== undefined) {
      await fs.writeFile(filePath, content, { encoding: 'utf8', mode: opts.mode });
      await fs.chmod(filePath, opts.mode).catch(() => undefined);
    } else {
      await fs.writeFile(filePath, content, 'utf8');
    }
  }

  private async readMeta(profileId: string): Promise<ProfileMeta> {
    assertValidProfileId(profileId);
    const meta = await this.readJsonOrNull<ProfileMeta>(this.metaPath(profileId));
    if (!meta) {
      throw new AppError('NOT_FOUND', `Profile "${profileId}" not found`);
    }
    return meta;
  }

  private async readApiKeyInternal(profileId: string): Promise<string | undefined> {
    const secrets = await this.readJsonOrNull<SecretsPayload>(this.secretsPath(profileId));
    if (secrets && typeof secrets.geminiApiKey === 'string' && secrets.geminiApiKey.trim().length > 0) {
      return secrets.geminiApiKey;
    }
    return undefined;
  }

  private async toView(meta: ProfileMeta): Promise<ProfileView> {
    const apiKey = await this.readApiKeyInternal(meta.id);
    return {
      ...meta,
      hasApiKey: apiKey !== undefined,
    };
  }

  private async syncModelProviderSetting(
    profileId: string,
    authMode: ProfileMeta['authMode'],
  ): Promise<void> {
    const file = this.settingsPath(profileId);
    const current = (await this.readJsonOrNull<Record<string, unknown>>(file)) ?? {};
    if (authMode === 'gemini_api_key') {
      if (current.modelProvider !== 'gemini') {
        current.modelProvider = 'gemini';
        await this.writeJson(file, current);
      }
    } else if ('modelProvider' in current) {
      delete current.modelProvider;
      await this.writeJson(file, current);
    }
  }

  async listProfiles(): Promise<ProfileView[]> {
    let entries;
    try {
      entries = await fs.readdir(this.paths.profilesDir, { withFileTypes: true });
    } catch (err) {
      if (isErrnoException(err) && err.code === 'ENOENT') {
        return [];
      }
      throw err;
    }

    const views: ProfileView[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !PROFILE_ID_REGEX.test(entry.name)) {
        continue;
      }
      const meta = await this.readJsonOrNull<ProfileMeta>(this.metaPath(entry.name));
      if (meta) {
        views.push(await this.toView(meta));
      }
    }
    views.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    return views;
  }

  async getProfile(profileId: string): Promise<ProfileView> {
    const meta = await this.readMeta(profileId);
    return this.toView(meta);
  }

  async createProfile(input: CreateProfileInput): Promise<ProfileView> {
    const parsed = CreateProfileInputSchema.safeParse(input);
    if (!parsed.success) {
      throw new AppError('VALIDATION_ERROR', 'Invalid profile creation input', parsed.error.flatten());
    }
    const data = parsed.data;
    const profileDir = this.paths.profileDir(data.id);

    try {
      await fs.access(profileDir);
      throw new AppError('CONFLICT', `Profile "${data.id}" already exists`);
    } catch (err) {
      if (err instanceof AppError) {
        throw err;
      }
      if (!isErrnoException(err) || err.code !== 'ENOENT') {
        throw err;
      }
    }

    const authMode = data.authMode ?? 'oauth';
    if (authMode === 'gemini_api_key' && !data.apiKey) {
      throw new AppError(
        'VALIDATION_ERROR',
        'apiKey is required when creating a profile with authMode "gemini_api_key"',
      );
    }

    const now = new Date().toISOString();
    const meta: ProfileMeta = {
      id: data.id,
      name: data.name,
      description: data.description ?? '',
      ...(data.defaultModelId !== undefined ? { defaultModelId: data.defaultModelId } : {}),
      ...(data.defaultThoughtLevel !== undefined
        ? { defaultThoughtLevel: data.defaultThoughtLevel }
        : {}),
      defaultApprovalPolicy: data.defaultApprovalPolicy ?? 'interactive',
      authMode,
      includeDefaultCustomizations: data.includeDefaultCustomizations ?? true,
      configRevision: 1,
      createdAt: now,
      updatedAt: now,
    };

    try {
      await fs.mkdir(path.join(profileDir, 'config', 'plugins'), { recursive: true });
      await fs.mkdir(path.join(profileDir, 'config', 'skills'), { recursive: true });
      await fs.mkdir(path.join(profileDir, 'config', 'agents'), { recursive: true });
      await fs.mkdir(path.join(profileDir, 'antigravity-cli'), { recursive: true });

      await fs.writeFile(this.rulesPath(data.id), '', 'utf8');
      await this.writeJson(this.configJsonPath(data.id), { plugins: {} });
      await this.writeJson(this.mcpConfigPath(data.id), { mcpServers: {} });
      await this.writeJson(
        this.settingsPath(data.id),
        authMode === 'gemini_api_key'
          ? { ...DEFAULT_PROFILE_SETTINGS, modelProvider: 'gemini' }
          : { ...DEFAULT_PROFILE_SETTINGS },
      );
      if (data.apiKey) {
        await this.writeJson(
          this.secretsPath(data.id),
          { geminiApiKey: data.apiKey },
          { mode: 0o600 },
        );
      }
      await this.writeJson(this.metaPath(data.id), meta);
    } catch (err) {
      await fs.rm(profileDir, RM_OPTIONS).catch(() => undefined);
      throw err;
    }

    return this.toView(meta);
  }

  async updateProfile(profileId: string, patch: UpdateProfileInput): Promise<ProfileView> {
    assertValidProfileId(profileId);
    const parsed = UpdateProfileInputSchema.safeParse(patch);
    if (!parsed.success) {
      throw new AppError('VALIDATION_ERROR', 'Invalid profile update input', parsed.error.flatten());
    }
    const data = parsed.data;
    const meta = await this.readMeta(profileId);

    const nextAuthMode = data.authMode ?? meta.authMode;
    const existingKey = await this.readApiKeyInternal(profileId);
    if (nextAuthMode === 'gemini_api_key' && !data.apiKey && !existingKey) {
      throw new AppError(
        'VALIDATION_ERROR',
        'Cannot switch authMode to "gemini_api_key" without an API key',
      );
    }

    if (data.apiKey !== undefined) {
      await this.writeJson(
        this.secretsPath(profileId),
        { geminiApiKey: data.apiKey },
        { mode: 0o600 },
      );
    }

    await this.syncModelProviderSetting(profileId, nextAuthMode);

    const nextMeta: ProfileMeta = {
      ...meta,
      name: data.name ?? meta.name,
      description: data.description ?? meta.description,
      defaultApprovalPolicy: data.defaultApprovalPolicy ?? meta.defaultApprovalPolicy,
      authMode: nextAuthMode,
      includeDefaultCustomizations:
        data.includeDefaultCustomizations ?? meta.includeDefaultCustomizations,
      configRevision: meta.configRevision + 1,
      updatedAt: new Date().toISOString(),
    };

    if (data.defaultModelId === null) {
      delete nextMeta.defaultModelId;
    } else if (data.defaultModelId !== undefined) {
      nextMeta.defaultModelId = data.defaultModelId;
    }

    if (data.defaultThoughtLevel === null) {
      delete nextMeta.defaultThoughtLevel;
    } else if (data.defaultThoughtLevel !== undefined) {
      nextMeta.defaultThoughtLevel = data.defaultThoughtLevel;
    }

    await this.writeJson(this.metaPath(profileId), nextMeta);
    await this.onConfigChanged?.(profileId);
    return this.toView(nextMeta);
  }

  async cloneProfile(
    sourceId: string,
    input: { newId: string; name: string; includePluginData?: boolean },
  ): Promise<ProfileView> {
    assertValidProfileId(sourceId);
    const parsed = CloneProfileInputSchema.safeParse(input);
    if (!parsed.success) {
      throw new AppError('VALIDATION_ERROR', 'Invalid profile clone input', parsed.error.flatten());
    }
    const { newId, name, includePluginData = false } = parsed.data;
    const sourceMeta = await this.readMeta(sourceId);

    const sourceDir = this.paths.profileDir(sourceId);
    const targetDir = this.paths.profileDir(newId);

    try {
      await fs.access(targetDir);
      throw new AppError('CONFLICT', `Profile "${newId}" already exists`);
    } catch (err) {
      if (err instanceof AppError) {
        throw err;
      }
      if (!isErrnoException(err) || err.code !== 'ENOENT') {
        throw err;
      }
    }

    try {
      await fs.cp(sourceDir, targetDir, {
        recursive: true,
        filter: (srcPath) => {
          const rel = path.relative(sourceDir, srcPath).replace(/\\/g, '/');
          if (!rel) return true;
          if (rel === 'secrets.json') return false;
          if (
            rel === 'antigravity-cli/conversations' ||
            rel.startsWith('antigravity-cli/conversations/')
          ) {
            return false;
          }
          if (rel === 'antigravity-cli/log' || rel.startsWith('antigravity-cli/log/')) {
            return false;
          }
          if (rel === 'antigravity-cli/history.jsonl') return false;
          if (rel.startsWith('antigravity-cli/conversation_summaries.db')) return false;
          if (
            !includePluginData &&
            (rel === 'antigravity-cli/plugin_data' ||
              rel.startsWith('antigravity-cli/plugin_data/'))
          ) {
            return false;
          }
          return true;
        },
      });

      await fs.mkdir(path.join(targetDir, 'config', 'plugins'), { recursive: true });
      await fs.mkdir(path.join(targetDir, 'config', 'skills'), { recursive: true });
      await fs.mkdir(path.join(targetDir, 'config', 'agents'), { recursive: true });
      await fs.mkdir(path.join(targetDir, 'antigravity-cli'), { recursive: true });

      await this.syncModelProviderSetting(newId, 'oauth');

      const now = new Date().toISOString();
      const clonedMeta: ProfileMeta = {
        ...sourceMeta,
        id: newId,
        name,
        authMode: 'oauth',
        configRevision: 1,
        createdAt: now,
        updatedAt: now,
      };
      await this.writeJson(this.metaPath(newId), clonedMeta);
      return this.toView(clonedMeta);
    } catch (err) {
      await fs.rm(targetDir, RM_OPTIONS).catch(() => undefined);
      throw err;
    }
  }

  async deleteProfileDir(profileId: string): Promise<void> {
    const dir = this.paths.profileDir(profileId);
    await fs.rm(dir, RM_OPTIONS);
  }

  async getRules(profileId: string): Promise<string> {
    await this.readMeta(profileId);
    try {
      return await fs.readFile(this.rulesPath(profileId), 'utf8');
    } catch (err) {
      if (isErrnoException(err) && err.code === 'ENOENT') {
        return '';
      }
      throw err;
    }
  }

  async putRules(profileId: string, content: string): Promise<ProfileView> {
    assertValidProfileId(profileId);
    const parsed = PutRulesInputSchema.safeParse({ content });
    if (!parsed.success) {
      throw new AppError('VALIDATION_ERROR', 'Invalid rules content', parsed.error.flatten());
    }
    await this.readMeta(profileId);
    const file = this.rulesPath(profileId);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, parsed.data.content, 'utf8');
    return this.bumpConfigRevision(profileId);
  }

  async getMcpConfig(profileId: string): Promise<Record<string, unknown>> {
    await this.readMeta(profileId);
    const cfg = await this.readJsonOrNull<Record<string, unknown>>(this.mcpConfigPath(profileId));
    return cfg ?? { mcpServers: {} };
  }

  async putMcpConfig(profileId: string, config: Record<string, unknown>): Promise<ProfileView> {
    assertValidProfileId(profileId);
    const parsed = PutMcpInputSchema.safeParse(config);
    if (!parsed.success) {
      throw new AppError('VALIDATION_ERROR', 'Invalid MCP config JSON', parsed.error.flatten());
    }
    await this.readMeta(profileId);
    await this.writeJson(this.mcpConfigPath(profileId), parsed.data);
    return this.bumpConfigRevision(profileId);
  }

  async getSettings(profileId: string): Promise<Record<string, unknown>> {
    await this.readMeta(profileId);
    const settings = await this.readJsonOrNull<Record<string, unknown>>(
      this.settingsPath(profileId),
    );
    return settings ?? {};
  }

  async putSettings(
    profileId: string,
    patch: ProfileSettingsPatch,
  ): Promise<{ settings: Record<string, unknown>; profile: ProfileView }> {
    assertValidProfileId(profileId);
    const parsed = ProfileSettingsPatchSchema.safeParse(patch);
    if (!parsed.success) {
      throw new AppError('VALIDATION_ERROR', 'Invalid profile settings patch', parsed.error.flatten());
    }
    const meta = await this.readMeta(profileId);
    const current =
      (await this.readJsonOrNull<Record<string, unknown>>(this.settingsPath(profileId))) ?? {};
    const data = parsed.data;

    if (data.agentMode !== undefined) {
      current.agentMode = data.agentMode;
    }
    if (data.toolPermission !== undefined) {
      current.toolPermission = data.toolPermission;
    }
    if (data.enableTerminalSandbox !== undefined) {
      current.enableTerminalSandbox = data.enableTerminalSandbox;
    }
    if (data.allowNonWorkspaceAccess !== undefined) {
      current.allowNonWorkspaceAccess = data.allowNonWorkspaceAccess;
    }
    if (data.permissions !== undefined) {
      const existingPerms =
        current.permissions && typeof current.permissions === 'object' && !Array.isArray(current.permissions)
          ? { ...(current.permissions as Record<string, unknown>) }
          : {};
      if (data.permissions.allow !== undefined) existingPerms.allow = data.permissions.allow;
      if (data.permissions.ask !== undefined) existingPerms.ask = data.permissions.ask;
      if (data.permissions.deny !== undefined) existingPerms.deny = data.permissions.deny;
      current.permissions = existingPerms;
    }

    // Enforce single source of truth for modelProvider derived from authMode
    if (meta.authMode === 'gemini_api_key') {
      current.modelProvider = 'gemini';
    } else {
      delete current.modelProvider;
    }

    await this.writeJson(this.settingsPath(profileId), current);
    const profile = await this.bumpConfigRevision(profileId);
    return { settings: current, profile };
  }

  async setApiKey(profileId: string, apiKey: string): Promise<ProfileView> {
    assertValidProfileId(profileId);
    const parsed = SetSecretInputSchema.safeParse({ apiKey });
    if (!parsed.success) {
      throw new AppError('VALIDATION_ERROR', 'Invalid API key', parsed.error.flatten());
    }
    await this.readMeta(profileId);
    await this.writeJson(
      this.secretsPath(profileId),
      { geminiApiKey: parsed.data.apiKey },
      { mode: 0o600 },
    );
    return this.bumpConfigRevision(profileId);
  }

  async deleteApiKey(profileId: string): Promise<ProfileView> {
    assertValidProfileId(profileId);
    const meta = await this.readMeta(profileId);
    const hadKey = (await this.readApiKeyInternal(profileId)) !== undefined;
    await fs.rm(this.secretsPath(profileId), { force: true, maxRetries: 5, retryDelay: 150 });

    if (meta.authMode === 'gemini_api_key') {
      await this.syncModelProviderSetting(profileId, 'oauth');
      const nextMeta: ProfileMeta = {
        ...meta,
        authMode: 'oauth',
        configRevision: meta.configRevision + 1,
        updatedAt: new Date().toISOString(),
      };
      await this.writeJson(this.metaPath(profileId), nextMeta);
      await this.onConfigChanged?.(profileId);
      return this.toView(nextMeta);
    }

    if (hadKey) {
      return this.bumpConfigRevision(profileId);
    }

    return this.toView(meta);
  }

  async readApiKey(profileId: string): Promise<string | undefined> {
    await this.readMeta(profileId);
    return this.readApiKeyInternal(profileId);
  }

  async bumpConfigRevision(profileId: string): Promise<ProfileView> {
    const meta = await this.readMeta(profileId);
    const nextMeta: ProfileMeta = {
      ...meta,
      configRevision: meta.configRevision + 1,
      updatedAt: new Date().toISOString(),
    };
    await this.writeJson(this.metaPath(profileId), nextMeta);
    await this.onConfigChanged?.(profileId);
    return this.toView(nextMeta);
  }
}
