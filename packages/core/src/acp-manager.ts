import fs from 'node:fs/promises';
import { AppError, type ModelDiscoveryResult } from '@anything-agy/protocol';
import {
  AcpClient,
  type AcpServerPermissionRequest,
  type AcpSessionUpdate,
} from './acp-client.js';
import type { PermissionDecision } from './approval-broker.js';
import type { StoragePaths } from './paths.js';
import type { ProfileStore } from './profile-store.js';

export type ProfileRuntimeStatus = 'stopped' | 'running' | 'restart_pending';

const DEFAULT_IDLE_TIMEOUT_MS = 900_000;

interface ManagedEntry {
  client?: AcpClient;
  starting?: Promise<AcpClient>;
  stopping?: Promise<void>;
  restartPending: boolean;
  idleTimer?: ReturnType<typeof setTimeout>;
  modelCache?: {
    configRevision: number;
    result: ModelDiscoveryResult;
  };
}

export interface AcpManagerDeps {
  paths: StoragePaths;
  profileStore: ProfileStore;
  agyBinPath?: string;
  idleTimeoutMs?: number;
  spawnFn?: typeof import('node:child_process').spawn;
  onSessionUpdate: (profileId: string, ev: AcpSessionUpdate) => void;
  onPermissionRequest: (
    profileId: string,
    req: AcpServerPermissionRequest,
  ) => Promise<PermissionDecision>;
  onProcessExit: (
    profileId: string,
    info: { code: number | null; signal: NodeJS.Signals | null; stderrTail: string },
  ) => void;
  isProfileBusy: (profileId: string) => boolean;
}

/**
 * Manages at most one lazy-started `agy acp` process per Profile, including model discovery
 * caching, config change restarts, idle reclamation, and file-lock guards.
 */
export class AcpManager {
  private readonly deps: AcpManagerDeps;
  private readonly idleTimeoutMs: number;
  private readonly entries = new Map<string, ManagedEntry>();

  constructor(deps: AcpManagerDeps) {
    this.deps = deps;
    this.idleTimeoutMs = deps.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  }

  private getOrCreateEntry(profileId: string): ManagedEntry {
    let entry = this.entries.get(profileId);
    if (!entry) {
      entry = { restartPending: false };
      this.entries.set(profileId, entry);
    }
    return entry;
  }

  private clearIdleTimer(entry: ManagedEntry): void {
    if (entry.idleTimer !== undefined) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
  }

  private resetIdleTimer(profileId: string, entry: ManagedEntry): void {
    this.clearIdleTimer(entry);
    if (!entry.client?.isAlive || this.idleTimeoutMs <= 0 || !Number.isFinite(this.idleTimeoutMs)) {
      return;
    }
    const timer = setTimeout(() => {
      if (!this.deps.isProfileBusy(profileId)) {
        void this.shutdownEntry(profileId);
      }
    }, this.idleTimeoutMs);
    timer.unref?.();
    entry.idleTimer = timer;
  }

  private async shutdownEntry(profileId: string): Promise<void> {
    const entry = this.entries.get(profileId);
    if (!entry) {
      return;
    }
    this.clearIdleTimer(entry);

    if (entry.stopping) {
      return entry.stopping;
    }

    const runStop = async () => {
      if (entry.starting) {
        try {
          const startedClient = await entry.starting;
          await startedClient.shutdown();
        } catch {
          // Ignore startup failure during shutdown
        }
      }

      const client = entry.client;
      if (client) {
        await client.shutdown().catch(() => undefined);
      }

      if (entry.client === client) {
        entry.client = undefined;
      }
      entry.restartPending = false;
      this.clearIdleTimer(entry);
    };

    const stopping = runStop().finally(() => {
      if (entry.stopping === stopping) {
        entry.stopping = undefined;
      }
    });
    entry.stopping = stopping;
    return stopping;
  }

  getRuntimeStatus(profileId: string): ProfileRuntimeStatus {
    const entry = this.entries.get(profileId);
    if (!entry?.client?.isAlive) {
      return 'stopped';
    }
    return entry.restartPending ? 'restart_pending' : 'running';
  }

  async getClient(profileId: string): Promise<AcpClient> {
    const entry = this.getOrCreateEntry(profileId);

    if (entry.stopping) {
      await entry.stopping;
    }

    if (entry.client?.isAlive) {
      this.resetIdleTimer(profileId, entry);
      return entry.client;
    }

    if (entry.starting) {
      return entry.starting;
    }

    const startPromise = (async () => {
      const profile = await this.deps.profileStore.getProfile(profileId);

      const args = [
        'acp',
        '--gemini-dir',
        this.deps.paths.profileGeminiRelDir(profileId),
        '--app-data-dir',
        'antigravity-cli',
        '--process-per-session',
        '--disable-telemetry',
      ];
      if (profile.includeDefaultCustomizations === false) {
        args.push('--include-default-customizations=false');
      }

      const env: NodeJS.ProcessEnv = { ...process.env };
      if (profile.authMode === 'gemini_api_key') {
        const apiKey = await this.deps.profileStore.readApiKey(profileId);
        if (apiKey) {
          env.GEMINI_API_KEY = apiKey;
        }
      }

      await fs.mkdir(this.deps.paths.appRootDir, { recursive: true });
      const command = this.deps.agyBinPath ?? process.env.AGY_BIN ?? 'agy';

      const client = new AcpClient({
        command,
        args,
        cwd: this.deps.paths.appRootDir,
        env,
        spawnFn: this.deps.spawnFn,
        onSessionUpdate: (ev) => this.deps.onSessionUpdate(profileId, ev),
        onPermissionRequest: (req) => this.deps.onPermissionRequest(profileId, req),
        onExit: (info) => {
          if (entry.client === client) {
            entry.client = undefined;
            entry.restartPending = false;
            this.clearIdleTimer(entry);
          }
          this.deps.onProcessExit(profileId, info);
        },
      });

      try {
        await client.initialize();
      } catch (err) {
        await client.shutdown(1000).catch(() => undefined);
        throw err;
      }

      entry.client = client;
      entry.restartPending = false;
      this.resetIdleTimer(profileId, entry);
      return client;
    })().finally(() => {
      if (entry.starting === startPromise) {
        entry.starting = undefined;
      }
    });

    entry.starting = startPromise;
    return startPromise;
  }

  async discoverModels(profileId: string, refresh = false): Promise<ModelDiscoveryResult> {
    const profile = await this.deps.profileStore.getProfile(profileId);
    const entry = this.getOrCreateEntry(profileId);

    if (
      !refresh &&
      entry.modelCache &&
      entry.modelCache.configRevision === profile.configRevision
    ) {
      return entry.modelCache.result;
    }

    await fs.mkdir(this.deps.paths.probeEmptyDir, { recursive: true });
    const client = await this.getClient(profileId);
    const { sessionId, discovery } = await client.sessionNew({
      cwd: this.deps.paths.probeEmptyDir,
    });

    try {
      entry.modelCache = {
        configRevision: profile.configRevision,
        result: discovery,
      };
      this.resetIdleTimer(profileId, entry);
      return discovery;
    } finally {
      await client.sessionClose(sessionId).catch(() => undefined);
    }
  }

  async notifyConfigChanged(profileId: string): Promise<void> {
    const entry = this.entries.get(profileId);
    if (!entry) {
      return;
    }

    entry.modelCache = undefined;

    if (!entry.client?.isAlive && !entry.starting) {
      return;
    }

    if (!this.deps.isProfileBusy(profileId) && !entry.starting) {
      await this.shutdownEntry(profileId);
    } else {
      entry.restartPending = true;
    }
  }

  async onTurnSettled(profileId: string): Promise<void> {
    const entry = this.entries.get(profileId);
    if (!entry) {
      return;
    }
    if (!entry.client?.isAlive) {
      this.clearIdleTimer(entry);
      entry.restartPending = false;
      return;
    }

    if (!this.deps.isProfileBusy(profileId) && entry.restartPending) {
      entry.restartPending = false;
      await this.shutdownEntry(profileId);
      return;
    }

    this.resetIdleTimer(profileId, entry);
  }

  async ensureUnlocked(
    profileId: string,
    opts: { force?: boolean; reason: string },
  ): Promise<void> {
    const entry = this.entries.get(profileId);
    const hasProcess = Boolean(entry?.client?.isAlive || entry?.starting || entry?.stopping);
    const busy = this.deps.isProfileBusy(profileId);

    if (!hasProcess && !busy) {
      return;
    }

    if (!opts.force) {
      throw new AppError(
        'CONFLICT',
        `Profile "${profileId}" has an active runtime or busy session while attempting to ${opts.reason}`,
      );
    }

    await this.shutdownEntry(profileId);
  }

  async restartProfile(profileId: string): Promise<void> {
    await this.deps.profileStore.getProfile(profileId);
    const entry = this.getOrCreateEntry(profileId);
    entry.modelCache = undefined;
    await this.shutdownEntry(profileId);
    await this.getClient(profileId);
  }

  async shutdownAll(): Promise<void> {
    const profileIds = [...this.entries.keys()];
    for (const profileId of profileIds) {
      const entry = this.entries.get(profileId);
      if (entry) {
        this.clearIdleTimer(entry);
      }
    }
    await Promise.all(profileIds.map((id) => this.shutdownEntry(id)));
  }
}
