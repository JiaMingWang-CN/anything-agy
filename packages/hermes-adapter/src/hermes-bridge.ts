import {
  AppError,
  type AgentMode,
  type ApprovalPolicy,
  type ApprovalRecord,
  type NormalizedSessionEvent,
  type ProfileSettingsPatch,
  type PromptImage,
  type PromptSyncResult,
  type SessionRecord,
  type ThoughtLevel,
  type ToolPermission,
} from '@anything-agy/protocol';
import { AnythingAgyClient, type AnythingAgyClientOptions } from './client.js';

export interface HermesDispatchTask {
  /** Target isolated Profile ID (e.g. "dev-bot", "review-bot"). */
  profileId: string;
  /** Absolute path to the workspace directory. */
  workspacePath: string;
  /** Optional additional workspace directories. */
  additionalDirs?: string[];
  /** Prompt text (optional when `images` is provided). */
  prompt?: string;
  /** Optional base64 image attachments (max 8). */
  images?: PromptImage[];
  /** Reuse an explicit existing session ID instead of creating a new one. */
  sessionId?: string;
  /** Logical key cached by this bridge instance to reuse sessions across turns. */
  sessionKey?: string;
  /** Optional session title when creating a new session. */
  title?: string;
  modelId?: string;
  thoughtLevel?: ThoughtLevel;
  mode?: string;
  approvalPolicy?: ApprovalPolicy;
  /** Timeout in ms for synchronous waiting (default 120000, max 600000). */
  timeoutMs?: number;
  /** Cancel the active turn on HTTP disconnect (default false). */
  cancelOnDisconnect?: boolean;
  /** Soft-close the session after this turn finishes (preserves history/audit). */
  closeAfterRun?: boolean;
  /** Optional callback receiving real-time normalized session events during the turn. */
  onEvent?: (event: NormalizedSessionEvent) => void | Promise<void>;
  /**
   * Optional approval handler for `interactive` sessions.
   * Return an `optionId` string to resolve automatically, or `null`/`undefined` to leave
   * pending for human review in the Web workbench.
   */
  onApprovalRequested?: (
    approval: ApprovalRecord,
  ) => string | null | undefined | Promise<string | null | undefined>;
  signal?: AbortSignal;
}

export interface HermesDispatchResult {
  session: SessionRecord;
  result: PromptSyncResult;
  reusedSession: boolean;
}

export interface HermesHandoffOptions {
  /** Existing session ID to hand off from. */
  sessionId: string;
  /** Target Profile ID (e.g. switch from "dev-bot" to "review-bot"). */
  targetProfileId: string;
  /** Prompt for the target Profile to execute with prior conversation context. */
  prompt?: string;
  images?: PromptImage[];
  timeoutMs?: number;
  cancelOnDisconnect?: boolean;
  closeAfterRun?: boolean;
  onEvent?: (event: NormalizedSessionEvent) => void | Promise<void>;
  onApprovalRequested?: (
    approval: ApprovalRecord,
  ) => string | null | undefined | Promise<string | null | undefined>;
  signal?: AbortSignal;
}

export interface HermesHandoffResult {
  session: SessionRecord;
  forked: boolean;
  result: PromptSyncResult;
}

export interface HermesToolDefinition {
  name: string;
  description: string;
  parameters: {
    type: 'object';
    properties: Record<string, Record<string, unknown>>;
    required?: string[];
  };
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function requireString(obj: Record<string, unknown>, key: string): string {
  const val = obj[key];
  if (typeof val !== 'string' || val.trim().length === 0) {
    throw new AppError('VALIDATION_ERROR', `Missing or invalid "${key}"`);
  }
  return val.trim();
}

function optionalString(obj: Record<string, unknown>, key: string): string | undefined {
  const val = obj[key];
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : undefined;
}

function optionalNumber(obj: Record<string, unknown>, key: string): number | undefined {
  const val = obj[key];
  return typeof val === 'number' && Number.isFinite(val) ? val : undefined;
}

function optionalBoolean(obj: Record<string, unknown>, key: string): boolean | undefined {
  const val = obj[key];
  return typeof val === 'boolean' ? val : undefined;
}

/**
 * High-level orchestrator bridge tailored for Hermes multi-bot workflows:
 * manages session reuse, real-time event/approval streaming, cross-profile handoff,
 * and standard function-calling tool definitions.
 */
export class HermesBridge {
  readonly client: AnythingAgyClient;
  private readonly sessionKeyMap = new Map<string, string>();

  constructor(clientOrOptions: AnythingAgyClient | AnythingAgyClientOptions = {}) {
    this.client =
      clientOrOptions instanceof AnythingAgyClient
        ? clientOrOptions
        : new AnythingAgyClient(clientOrOptions);
  }

  /** Returns the cached session ID for a logical sessionKey, if any. */
  getCachedSessionId(sessionKey: string): string | undefined {
    return this.sessionKeyMap.get(sessionKey);
  }

  /** Clears a single logical sessionKey or all cached session mappings. */
  clearSessionCache(sessionKey?: string): void {
    if (sessionKey !== undefined) {
      this.sessionKeyMap.delete(sessionKey);
    } else {
      this.sessionKeyMap.clear();
    }
  }

  private async runWithOptionalStream(
    sessionId: string,
    opts: {
      prompt?: string;
      images?: PromptImage[];
      timeoutMs?: number;
      cancelOnDisconnect?: boolean;
      onEvent?: (event: NormalizedSessionEvent) => void | Promise<void>;
      onApprovalRequested?: (
        approval: ApprovalRecord,
      ) => string | null | undefined | Promise<string | null | undefined>;
      signal?: AbortSignal;
    },
  ): Promise<PromptSyncResult> {
    const needsStream = Boolean(opts.onEvent || opts.onApprovalRequested);
    let streamController: AbortController | undefined;
    let streamTask: Promise<void> | undefined;

    if (needsStream) {
      let afterSeq = 0;
      try {
        const snapshot = await this.client.getSessionMessages(sessionId, opts.signal);
        afterSeq = snapshot.events[snapshot.events.length - 1]?.seq ?? 0;
      } catch {
        afterSeq = 0;
      }

      streamController = new AbortController();
      const forwardAbort = () => streamController?.abort();
      if (opts.signal) {
        if (opts.signal.aborted) {
          streamController.abort();
        } else {
          opts.signal.addEventListener('abort', forwardAbort, { once: true });
        }
      }

      const handledApprovalIds = new Set<string>();
      streamTask = (async () => {
        try {
          for await (const ev of this.client.streamSessionEvents(sessionId, {
            afterSeq,
            signal: streamController.signal,
          })) {
            if (opts.onEvent) {
              await opts.onEvent(ev);
            }
            if (
              ev.eventType === 'approval_requested' &&
              opts.onApprovalRequested &&
              isPlainObject(ev.payload.approval)
            ) {
              const approval = ev.payload.approval as unknown as ApprovalRecord;
              if (typeof approval.id === 'string' && !handledApprovalIds.has(approval.id)) {
                handledApprovalIds.add(approval.id);
                const optionId = await opts.onApprovalRequested(approval);
                if (typeof optionId === 'string' && optionId.trim().length > 0) {
                  await this.client
                    .resolveApproval(approval.id, optionId.trim(), streamController.signal)
                    .catch(() => undefined);
                }
              }
            }
          }
        } catch {
          // Stream aborted on turn completion or caller cancellation
        } finally {
          if (opts.signal) {
            opts.signal.removeEventListener('abort', forwardAbort);
          }
        }
      })();
    }

    try {
      return await this.client.sendPrompt(sessionId, {
        text: opts.prompt ?? '',
        ...(opts.images !== undefined ? { images: opts.images } : {}),
        wait: true,
        ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
        ...(opts.cancelOnDisconnect !== undefined
          ? { cancelOnDisconnect: opts.cancelOnDisconnect }
          : {}),
        ...(opts.signal ? { signal: opts.signal } : {}),
      });
    } finally {
      if (streamController) {
        streamController.abort();
      }
      if (streamTask) {
        await streamTask.catch(() => undefined);
      }
    }
  }

  /**
   * Dispatches a task to an isolated Anything-AGY Profile, creating or reusing a `source: "api"` session.
   */
  async dispatch(task: HermesDispatchTask): Promise<HermesDispatchResult> {
    let session: SessionRecord | undefined;
    let reusedSession = false;

    const candidateSessionId =
      task.sessionId ?? (task.sessionKey ? this.sessionKeyMap.get(task.sessionKey) : undefined);

    if (candidateSessionId) {
      try {
        const existing = await this.client.getSession(candidateSessionId, task.signal);
        if (existing.profileId === task.profileId) {
          session = existing;
          reusedSession = true;
        }
      } catch (err) {
        if (!(err instanceof AppError && err.code === 'NOT_FOUND')) {
          throw err;
        }
        if (task.sessionKey) {
          this.sessionKeyMap.delete(task.sessionKey);
        }
      }
    }

    if (!session) {
      session = await this.client.createSession(
        {
          profileId: task.profileId,
          workspacePath: task.workspacePath,
          ...(task.additionalDirs !== undefined ? { additionalDirs: task.additionalDirs } : {}),
          ...(task.title !== undefined ? { title: task.title } : {}),
          ...(task.modelId !== undefined ? { modelId: task.modelId } : {}),
          ...(task.thoughtLevel !== undefined ? { thoughtLevel: task.thoughtLevel } : {}),
          ...(task.mode !== undefined ? { mode: task.mode } : {}),
          ...(task.approvalPolicy !== undefined ? { approvalPolicy: task.approvalPolicy } : {}),
          source: 'api',
        },
        task.signal,
      );
      if (task.sessionKey) {
        this.sessionKeyMap.set(task.sessionKey, session.id);
      }
    }

    const result = await this.runWithOptionalStream(session.id, {
      ...(task.prompt !== undefined ? { prompt: task.prompt } : {}),
      ...(task.images !== undefined ? { images: task.images } : {}),
      ...(task.timeoutMs !== undefined ? { timeoutMs: task.timeoutMs } : {}),
      ...(task.cancelOnDisconnect !== undefined
        ? { cancelOnDisconnect: task.cancelOnDisconnect }
        : {}),
      ...(task.onEvent ? { onEvent: task.onEvent } : {}),
      ...(task.onApprovalRequested ? { onApprovalRequested: task.onApprovalRequested } : {}),
      ...(task.signal ? { signal: task.signal } : {}),
    });

    if (task.closeAfterRun && result.timedOut !== true) {
      session = await this.client.closeSession(session.id, { signal: task.signal });
      if (task.sessionKey && this.sessionKeyMap.get(task.sessionKey) === session.id) {
        this.sessionKeyMap.delete(task.sessionKey);
      }
    } else {
      session = await this.client.getSession(session.id, task.signal).catch(() => session!);
    }

    return { session, result, reusedSession };
  }

  /**
   * Hands off an existing conversation to another isolated Profile (via `switch-profile` fork/switch)
   * and executes the follow-up prompt with automatic prior-context injection.
   */
  async handoff(opts: HermesHandoffOptions): Promise<HermesHandoffResult> {
    const switched = await this.client.switchSessionProfile(
      opts.sessionId,
      opts.targetProfileId,
      opts.signal,
    );

    const result = await this.runWithOptionalStream(switched.session.id, {
      ...(opts.prompt !== undefined ? { prompt: opts.prompt } : {}),
      ...(opts.images !== undefined ? { images: opts.images } : {}),
      ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
      ...(opts.cancelOnDisconnect !== undefined
        ? { cancelOnDisconnect: opts.cancelOnDisconnect }
        : {}),
      ...(opts.onEvent ? { onEvent: opts.onEvent } : {}),
      ...(opts.onApprovalRequested ? { onApprovalRequested: opts.onApprovalRequested } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });

    let finalSession = switched.session;
    if (opts.closeAfterRun && result.timedOut !== true) {
      finalSession = await this.client.closeSession(switched.session.id, { signal: opts.signal });
    } else {
      finalSession = await this.client
        .getSession(switched.session.id, opts.signal)
        .catch(() => switched.session);
    }

    return {
      session: finalSession,
      forked: switched.forked,
      result,
    };
  }

  /**
   * Returns standard JSON Schema tool definitions for registering Anything-AGY
   * inside Hermes or any function-calling agent orchestrator.
   */
  getToolDefinitions(): HermesToolDefinition[] {
    return [
      {
        name: 'agy_list_profiles',
        description:
          'List all physically isolated Anything-AGY Profiles along with their runtime status and default settings.',
        parameters: {
          type: 'object',
          properties: {},
        },
      },
      {
        name: 'agy_create_profile',
        description:
          'Create a new physically isolated Anything-AGY Profile under ~/.anything-agy/profiles/<id>/ using host OAuth (never exposes or accepts API keys).',
        parameters: {
          type: 'object',
          properties: {
            id: {
              type: 'string',
              description: 'Profile ID matching ^[a-z0-9][a-z0-9_-]{0,63}$ (e.g. "review-bot").',
            },
            name: {
              type: 'string',
              description: 'Human-readable display name (e.g. "Review Bot").',
            },
            description: {
              type: 'string',
              description: 'Optional role description.',
            },
            defaultModelId: { type: 'string' },
            defaultThoughtLevel: {
              type: 'string',
              enum: ['low', 'medium', 'high', 'xhigh', 'max'],
            },
            defaultApprovalPolicy: {
              type: 'string',
              enum: ['interactive', 'auto_deny', 'auto_allow'],
              description: 'Default approval policy for sessions (defaults to "interactive").',
            },
            includeDefaultCustomizations: {
              type: 'boolean',
              description: 'Whether to include read-only host default customizations (default true).',
            },
          },
          required: ['id', 'name'],
        },
      },
      {
        name: 'agy_clone_profile',
        description:
          'Clone an existing isolated Profile (rules, plugins, MCP, settings) into a new Profile ID without copying secrets or plugin_data memory.',
        parameters: {
          type: 'object',
          properties: {
            sourceProfileId: {
              type: 'string',
              description: 'Existing Profile ID to clone from.',
            },
            newId: {
              type: 'string',
              description: 'New Profile ID matching ^[a-z0-9][a-z0-9_-]{0,63}$.',
            },
            name: {
              type: 'string',
              description: 'Display name for the cloned Profile.',
            },
          },
          required: ['sourceProfileId', 'newId', 'name'],
        },
      },
      {
        name: 'agy_put_profile_rules',
        description:
          'Write the isolated AGENTS.md system rules for a specific Profile (stored solely inside ~/.anything-agy/profiles/<id>/AGENTS.md).',
        parameters: {
          type: 'object',
          properties: {
            profileId: { type: 'string' },
            content: {
              type: 'string',
              description: 'Full Markdown content of the Profile AGENTS.md.',
            },
          },
          required: ['profileId', 'content'],
        },
      },
      {
        name: 'agy_update_profile_settings',
        description:
          'Update allowlisted CLI settings (antigravity-cli/settings.json) and/or profile defaults (approval policy, model, thought level) without touching secrets or trustedWorkspaces.',
        parameters: {
          type: 'object',
          properties: {
            profileId: { type: 'string' },
            agentMode: {
              type: 'string',
              enum: ['', 'default', 'accept-edits', 'auto', 'plan'],
            },
            toolPermission: {
              type: 'string',
              enum: ['request-review', 'proceed-in-sandbox', 'always-proceed', 'strict'],
            },
            enableTerminalSandbox: { type: 'boolean' },
            allowNonWorkspaceAccess: { type: 'boolean' },
            defaultApprovalPolicy: {
              type: 'string',
              enum: ['interactive', 'auto_deny', 'auto_allow'],
            },
            defaultModelId: { type: 'string' },
            defaultThoughtLevel: {
              type: 'string',
              enum: ['low', 'medium', 'high', 'xhigh', 'max'],
            },
          },
          required: ['profileId'],
        },
      },
      {
        name: 'agy_list_host_plugins',
        description:
          'Read-only list of host plugins available to clone cleanly (without plugin_data), plus optionally the plugins already installed in a target Profile.',
        parameters: {
          type: 'object',
          properties: {
            profileId: {
              type: 'string',
              description: 'Optional Profile ID to also return its installed plugins.',
            },
          },
        },
      },
      {
        name: 'agy_clone_host_plugin',
        description:
          'Clone a host plugin cleanly into an isolated Profile (code only; never copies host plugin_data/memory).',
        parameters: {
          type: 'object',
          properties: {
            profileId: { type: 'string' },
            pluginName: { type: 'string' },
            overwrite: {
              type: 'boolean',
              description: 'Overwrite if already installed in target Profile (default false).',
            },
          },
          required: ['profileId', 'pluginName'],
        },
      },
      {
        name: 'agy_run_task',
        description:
          'Run a prompt against a specific isolated Anything-AGY Profile in a local workspace directory. Supports reusing an existing sessionId or sessionKey, overriding approvalPolicy, and waiting synchronously for completion.',
        parameters: {
          type: 'object',
          properties: {
            profileId: {
              type: 'string',
              description: 'Target isolated Profile ID (e.g. "dev-bot", "review-bot").',
            },
            workspacePath: {
              type: 'string',
              description: 'Absolute path to the target local workspace directory.',
            },
            prompt: {
              type: 'string',
              description: 'Instruction text to send to the agent.',
            },
            sessionId: {
              type: 'string',
              description: 'Optional existing session ID to continue.',
            },
            sessionKey: {
              type: 'string',
              description: 'Optional logical key to reuse a cached session across calls.',
            },
            approvalPolicy: {
              type: 'string',
              enum: ['interactive', 'auto_deny', 'auto_allow'],
              description: 'Optional per-session approval policy override.',
            },
            timeoutMs: {
              type: 'number',
              description: 'Synchronous wait timeout in milliseconds (default 120000, max 600000).',
            },
            closeAfterRun: {
              type: 'boolean',
              description: 'Soft-close the session after completion (history preserved).',
            },
          },
          required: ['profileId', 'workspacePath', 'prompt'],
        },
      },
      {
        name: 'agy_handoff_profile',
        description:
          'Hand off an existing session to a different isolated Profile (forking with automatic prior-context injection) and run a follow-up prompt.',
        parameters: {
          type: 'object',
          properties: {
            sessionId: {
              type: 'string',
              description: 'Source session ID to hand off from.',
            },
            targetProfileId: {
              type: 'string',
              description: 'Destination isolated Profile ID.',
            },
            prompt: {
              type: 'string',
              description: 'Follow-up prompt for the target Profile.',
            },
            timeoutMs: {
              type: 'number',
              description: 'Synchronous wait timeout in milliseconds.',
            },
          },
          required: ['sessionId', 'targetProfileId', 'prompt'],
        },
      },
      {
        name: 'agy_list_approvals',
        description:
          'List pending or historical tool permission approvals across Anything-AGY sessions.',
        parameters: {
          type: 'object',
          properties: {
            status: {
              type: 'string',
              enum: ['pending', 'allowed', 'denied', 'timed_out', 'cancelled'],
            },
            profileId: { type: 'string' },
            sessionId: { type: 'string' },
          },
        },
      },
      {
        name: 'agy_resolve_approval',
        description:
          'Resolve a pending interactive permission approval by selecting one of its offered optionIds.',
        parameters: {
          type: 'object',
          properties: {
            approvalId: { type: 'string' },
            optionId: { type: 'string' },
          },
          required: ['approvalId', 'optionId'],
        },
      },
      {
        name: 'agy_session_context',
        description:
          'Inspect workspace files or available slash commands/skills for an existing session.',
        parameters: {
          type: 'object',
          properties: {
            sessionId: { type: 'string' },
            kind: {
              type: 'string',
              enum: ['files', 'commands'],
              description: 'Whether to query workspace files or available slash commands/skills.',
            },
            query: {
              type: 'string',
              description: 'Optional substring filter when kind is "files".',
            },
            limit: {
              type: 'number',
              description: 'Optional maximum entries when kind is "files" (1..100).',
            },
          },
          required: ['sessionId', 'kind'],
        },
      },
    ];
  }

  /**
   * Executes one of the standard tool definitions returned by `getToolDefinitions()`.
   */
  async invokeTool(
    toolName: string,
    rawArgs: Record<string, unknown> = {},
    signal?: AbortSignal,
  ): Promise<unknown> {
    const args = isPlainObject(rawArgs) ? rawArgs : {};

    switch (toolName) {
      case 'agy_list_profiles': {
        const profiles = await this.client.listProfiles(signal);
        return { profiles };
      }

      case 'agy_create_profile': {
        const id = requireString(args, 'id');
        const name = requireString(args, 'name');
        const description = optionalString(args, 'description');
        const defaultModelId = optionalString(args, 'defaultModelId');
        const defaultThoughtLevel = optionalString(args, 'defaultThoughtLevel') as
          | ThoughtLevel
          | undefined;
        const defaultApprovalPolicy = (optionalString(args, 'defaultApprovalPolicy') ??
          'interactive') as ApprovalPolicy;
        const includeDefaultCustomizations = optionalBoolean(args, 'includeDefaultCustomizations');
        const profile = await this.client.createProfile(
          {
            id,
            name,
            ...(description !== undefined ? { description } : {}),
            ...(defaultModelId !== undefined ? { defaultModelId } : {}),
            ...(defaultThoughtLevel !== undefined ? { defaultThoughtLevel } : {}),
            defaultApprovalPolicy,
            ...(includeDefaultCustomizations !== undefined ? { includeDefaultCustomizations } : {}),
          },
          signal,
        );
        return { profile };
      }

      case 'agy_clone_profile': {
        const sourceProfileId = requireString(args, 'sourceProfileId');
        const newId = requireString(args, 'newId');
        const name = requireString(args, 'name');
        const profile = await this.client.cloneProfile(
          sourceProfileId,
          { newId, name, includePluginData: false },
          signal,
        );
        return { profile };
      }

      case 'agy_put_profile_rules': {
        const profileId = requireString(args, 'profileId');
        const content = typeof args.content === 'string' ? args.content : undefined;
        if (content === undefined) {
          throw new AppError('VALIDATION_ERROR', 'Missing or invalid "content"');
        }
        const profile = await this.client.putProfileRules(profileId, content, signal);
        return { profile };
      }

      case 'agy_update_profile_settings': {
        const profileId = requireString(args, 'profileId');
        const settingsPatch: ProfileSettingsPatch = {};
        if (typeof args.agentMode === 'string') {
          settingsPatch.agentMode = args.agentMode as AgentMode;
        }
        if (typeof args.toolPermission === 'string') {
          settingsPatch.toolPermission = args.toolPermission as ToolPermission;
        }
        const enableTerminalSandbox = optionalBoolean(args, 'enableTerminalSandbox');
        if (enableTerminalSandbox !== undefined) {
          settingsPatch.enableTerminalSandbox = enableTerminalSandbox;
        }
        const allowNonWorkspaceAccess = optionalBoolean(args, 'allowNonWorkspaceAccess');
        if (allowNonWorkspaceAccess !== undefined) {
          settingsPatch.allowNonWorkspaceAccess = allowNonWorkspaceAccess;
        }

        const defaultApprovalPolicy = optionalString(args, 'defaultApprovalPolicy') as
          | ApprovalPolicy
          | undefined;
        const defaultModelId = optionalString(args, 'defaultModelId');
        const defaultThoughtLevel = optionalString(args, 'defaultThoughtLevel') as
          | ThoughtLevel
          | undefined;

        let settings: Record<string, unknown> | undefined;
        let profile = await this.client.getProfile(profileId, signal);

        if (Object.keys(settingsPatch).length > 0) {
          const updated = await this.client.putProfileSettings(profileId, settingsPatch, signal);
          settings = updated.settings;
          profile = updated.profile;
        }
        if (
          defaultApprovalPolicy !== undefined ||
          defaultModelId !== undefined ||
          defaultThoughtLevel !== undefined
        ) {
          profile = await this.client.updateProfile(
            profileId,
            {
              ...(defaultApprovalPolicy !== undefined ? { defaultApprovalPolicy } : {}),
              ...(defaultModelId !== undefined ? { defaultModelId } : {}),
              ...(defaultThoughtLevel !== undefined ? { defaultThoughtLevel } : {}),
            },
            signal,
          );
        }
        if (settings === undefined) {
          settings = await this.client.getProfileSettings(profileId, signal);
        }
        return { profile, settings };
      }

      case 'agy_list_host_plugins': {
        const hostPlugins = await this.client.listHostPlugins(signal);
        const profileId = optionalString(args, 'profileId');
        if (profileId !== undefined) {
          const profilePlugins = await this.client.listProfilePlugins(profileId, signal);
          return { hostPlugins, profilePlugins };
        }
        return { hostPlugins };
      }

      case 'agy_clone_host_plugin': {
        const profileId = requireString(args, 'profileId');
        const pluginName = requireString(args, 'pluginName');
        const overwrite = optionalBoolean(args, 'overwrite');
        const plugin = await this.client.cloneHostPlugin(
          profileId,
          {
            pluginName,
            ...(overwrite !== undefined ? { overwrite } : {}),
          },
          signal,
        );
        return { plugin };
      }

      case 'agy_run_task': {
        const profileId = requireString(args, 'profileId');
        const workspacePath = requireString(args, 'workspacePath');
        const prompt = requireString(args, 'prompt');
        const sessionId = optionalString(args, 'sessionId');
        const sessionKey = optionalString(args, 'sessionKey');
        const approvalPolicy = optionalString(args, 'approvalPolicy') as
          | ApprovalPolicy
          | undefined;
        const timeoutMs = optionalNumber(args, 'timeoutMs');
        const closeAfterRun = optionalBoolean(args, 'closeAfterRun');
        return this.dispatch({
          profileId,
          workspacePath,
          prompt,
          ...(sessionId !== undefined ? { sessionId } : {}),
          ...(sessionKey !== undefined ? { sessionKey } : {}),
          ...(approvalPolicy !== undefined ? { approvalPolicy } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          ...(closeAfterRun !== undefined ? { closeAfterRun } : {}),
          ...(signal ? { signal } : {}),
        });
      }

      case 'agy_handoff_profile': {
        const sessionId = requireString(args, 'sessionId');
        const targetProfileId = requireString(args, 'targetProfileId');
        const prompt = requireString(args, 'prompt');
        const timeoutMs = optionalNumber(args, 'timeoutMs');
        return this.handoff({
          sessionId,
          targetProfileId,
          prompt,
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          ...(signal ? { signal } : {}),
        });
      }

      case 'agy_list_approvals': {
        const status = optionalString(args, 'status') as ApprovalRecord['status'] | undefined;
        const profileId = optionalString(args, 'profileId');
        const sessionId = optionalString(args, 'sessionId');
        const approvals = await this.client.listApprovals({
          ...(status !== undefined ? { status } : {}),
          ...(profileId !== undefined ? { profileId } : {}),
          ...(sessionId !== undefined ? { sessionId } : {}),
          ...(signal ? { signal } : {}),
        });
        return { approvals };
      }

      case 'agy_resolve_approval': {
        const approvalId = requireString(args, 'approvalId');
        const optionId = requireString(args, 'optionId');
        const approval = await this.client.resolveApproval(approvalId, optionId, signal);
        return { approval };
      }

      case 'agy_session_context': {
        const sessionId = requireString(args, 'sessionId');
        const kind = requireString(args, 'kind');
        if (kind === 'files') {
          const query = optionalString(args, 'query');
          const limit = optionalNumber(args, 'limit');
          const entries = await this.client.searchSessionFiles(sessionId, {
            ...(query !== undefined ? { query } : {}),
            ...(limit !== undefined ? { limit } : {}),
            ...(signal ? { signal } : {}),
          });
          return { entries };
        }
        if (kind === 'commands') {
          const commands = await this.client.listSessionCommands(sessionId, signal);
          return { commands };
        }
        throw new AppError('VALIDATION_ERROR', `Unsupported context kind: "${kind}"`);
      }

      default:
        throw new AppError('NOT_FOUND', `Unknown Hermes tool: "${toolName}"`);
    }
  }
}
