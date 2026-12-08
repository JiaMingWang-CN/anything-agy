import {
  AppError,
  type ApprovalRecord,
  type ApprovalStatus,
  type CloneProfileInput,
  type CreateProfileInput,
  type CreateSessionInput,
  type ErrorCode,
  type GlobalSseEvent,
  type ModelDiscoveryResult,
  type NormalizedSessionEvent,
  type PluginSummary,
  type ProfileSettingsPatch,
  type ProfileView,
  type PromptAsyncResult,
  type PromptImage,
  type PromptSyncResult,
  type SessionRecord,
  type SessionSource,
  type SessionStatus,
  type SlashCommandItem,
  type UpdateProfileInput,
  type UpdateSessionConfigInput,
  type WorkspaceContextEntry,
} from '@anything-agy/protocol';
import { parseSseStream } from './sse.js';

export interface AnythingAgyClientOptions {
  /** Base URL of the local Anything-AGY daemon (default: http://127.0.0.1:4318). */
  baseUrl?: string;
  /** Optional static Bearer token matching AGY_WORKBENCH_TOKEN or daemon.json authTokenHash. */
  token?: string;
  /** Custom fetch implementation for testing or non-default runtimes. */
  fetchFn?: typeof fetch;
}

export interface DaemonHealth {
  status: 'ok';
  agyVersion: string | null;
  authRequired: boolean;
  directoryPickerMode?: 'native' | 'browse';
}

export interface SessionMessagesResult {
  session: SessionRecord;
  events: NormalizedSessionEvent[];
  approvals: ApprovalRecord[];
}

export interface SwitchProfileResult {
  session: SessionRecord;
  forked: boolean;
}

export interface SendPromptOptions {
  text?: string;
  images?: PromptImage[];
  wait?: boolean;
  timeoutMs?: number;
  cancelOnDisconnect?: boolean;
  signal?: AbortSignal;
}

const KNOWN_ERROR_CODES = new Set<ErrorCode>([
  'VALIDATION_ERROR',
  'NOT_FOUND',
  'CONFLICT',
  'UNAUTHORIZED',
  'FORBIDDEN',
  'TIMEOUT',
  'RUNTIME_ERROR',
  'INTERNAL_ERROR',
]);

function mapStatusToErrorCode(status: number): ErrorCode {
  if (status === 400) return 'VALIDATION_ERROR';
  if (status === 401) return 'UNAUTHORIZED';
  if (status === 403) return 'FORBIDDEN';
  if (status === 404) return 'NOT_FOUND';
  if (status === 409) return 'CONFLICT';
  if (status === 408 || status === 504) return 'TIMEOUT';
  if (status === 502 || status === 503) return 'RUNTIME_ERROR';
  return 'INTERNAL_ERROR';
}

function normalizeBaseUrl(raw?: string): string {
  const fallback = 'http://127.0.0.1:4318';
  const trimmed = (raw ?? fallback).trim();
  return trimmed.replace(/\/+$/, '');
}

/**
 * Typed HTTP + SSE client for external orchestrators (such as Hermes) communicating
 * with the local Anything-AGY daemon over loopback REST + SSE.
 */
export class AnythingAgyClient {
  readonly baseUrl: string;
  private readonly token: string | undefined;
  private readonly fetchFn: typeof fetch;

  constructor(options: AnythingAgyClientOptions = {}) {
    this.baseUrl = normalizeBaseUrl(options.baseUrl);
    this.token = options.token?.trim() ? options.token.trim() : undefined;
    this.fetchFn = options.fetchFn ?? globalThis.fetch.bind(globalThis);
  }

  private buildUrl(
    pathname: string,
    query?: Record<string, string | number | boolean | undefined>,
  ): string {
    const url = new URL(pathname, `${this.baseUrl}/`);
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined) {
          url.searchParams.set(k, String(v));
        }
      }
    }
    return url.toString();
  }

  private buildHeaders(extra?: Record<string, string>): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      ...extra,
    };
    if (this.token) {
      headers.Authorization = `Bearer ${this.token}`;
    }
    return headers;
  }

  private async throwResponseError(res: Response): Promise<never> {
    let payload: unknown;
    try {
      payload = await res.json();
    } catch {
      payload = undefined;
    }

    if (
      payload &&
      typeof payload === 'object' &&
      'error' in payload &&
      payload.error &&
      typeof payload.error === 'object'
    ) {
      const errObj = payload.error as {
        code?: unknown;
        message?: unknown;
        details?: unknown;
      };
      const code =
        typeof errObj.code === 'string' && KNOWN_ERROR_CODES.has(errObj.code as ErrorCode)
          ? (errObj.code as ErrorCode)
          : mapStatusToErrorCode(res.status);
      const message =
        typeof errObj.message === 'string' && errObj.message.length > 0
          ? errObj.message
          : `Request failed with HTTP ${res.status}`;
      throw new AppError(code, message, errObj.details);
    }

    throw new AppError(
      mapStatusToErrorCode(res.status),
      `Request failed with HTTP ${res.status}`,
    );
  }

  private async requestJson<T>(
    method: string,
    pathname: string,
    opts?: {
      query?: Record<string, string | number | boolean | undefined>;
      body?: unknown;
      signal?: AbortSignal;
    },
  ): Promise<T> {
    const url = this.buildUrl(pathname, opts?.query);
    const hasBody = opts?.body !== undefined;
    const res = await this.fetchFn(url, {
      method,
      headers: this.buildHeaders(hasBody ? { 'Content-Type': 'application/json' } : undefined),
      ...(hasBody ? { body: JSON.stringify(opts.body) } : {}),
      ...(opts?.signal ? { signal: opts.signal } : {}),
    });

    if (!res.ok) {
      await this.throwResponseError(res);
    }

    return (await res.json()) as T;
  }

  async health(signal?: AbortSignal): Promise<DaemonHealth> {
    return this.requestJson<DaemonHealth>('GET', '/api/v1/health', {
      ...(signal ? { signal } : {}),
    });
  }

  async listProfiles(signal?: AbortSignal): Promise<ProfileView[]> {
    const res = await this.requestJson<{ profiles: ProfileView[] }>('GET', '/api/v1/profiles', {
      ...(signal ? { signal } : {}),
    });
    return res.profiles;
  }

  async getProfile(profileId: string, signal?: AbortSignal): Promise<ProfileView> {
    const res = await this.requestJson<{ profile: ProfileView }>(
      'GET',
      `/api/v1/profiles/${encodeURIComponent(profileId)}`,
      { ...(signal ? { signal } : {}) },
    );
    return res.profile;
  }

  async createProfile(
    input: Omit<CreateProfileInput, 'apiKey'>,
    signal?: AbortSignal,
  ): Promise<ProfileView> {
    const res = await this.requestJson<{ profile: ProfileView }>('POST', '/api/v1/profiles', {
      body: input,
      ...(signal ? { signal } : {}),
    });
    return res.profile;
  }

  async updateProfile(
    profileId: string,
    input: Omit<UpdateProfileInput, 'apiKey'>,
    signal?: AbortSignal,
  ): Promise<ProfileView> {
    const res = await this.requestJson<{ profile: ProfileView }>(
      'PATCH',
      `/api/v1/profiles/${encodeURIComponent(profileId)}`,
      {
        body: input,
        ...(signal ? { signal } : {}),
      },
    );
    return res.profile;
  }

  async cloneProfile(
    sourceProfileId: string,
    input: CloneProfileInput,
    signal?: AbortSignal,
  ): Promise<ProfileView> {
    const res = await this.requestJson<{ profile: ProfileView }>(
      'POST',
      `/api/v1/profiles/${encodeURIComponent(sourceProfileId)}/clone`,
      {
        body: input,
        ...(signal ? { signal } : {}),
      },
    );
    return res.profile;
  }

  async getProfileRules(profileId: string, signal?: AbortSignal): Promise<string> {
    const res = await this.requestJson<{ content: string }>(
      'GET',
      `/api/v1/profiles/${encodeURIComponent(profileId)}/rules`,
      { ...(signal ? { signal } : {}) },
    );
    return res.content;
  }

  async putProfileRules(
    profileId: string,
    content: string,
    signal?: AbortSignal,
  ): Promise<ProfileView> {
    const res = await this.requestJson<{ profile: ProfileView }>(
      'PUT',
      `/api/v1/profiles/${encodeURIComponent(profileId)}/rules`,
      {
        body: { content },
        ...(signal ? { signal } : {}),
      },
    );
    return res.profile;
  }

  async getProfileSettings(
    profileId: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const res = await this.requestJson<{ settings: Record<string, unknown> }>(
      'GET',
      `/api/v1/profiles/${encodeURIComponent(profileId)}/settings`,
      { ...(signal ? { signal } : {}) },
    );
    return res.settings;
  }

  async putProfileSettings(
    profileId: string,
    patch: ProfileSettingsPatch,
    signal?: AbortSignal,
  ): Promise<{ settings: Record<string, unknown>; profile: ProfileView }> {
    return this.requestJson<{ settings: Record<string, unknown>; profile: ProfileView }>(
      'PUT',
      `/api/v1/profiles/${encodeURIComponent(profileId)}/settings`,
      {
        body: patch,
        ...(signal ? { signal } : {}),
      },
    );
  }

  async listHostPlugins(signal?: AbortSignal): Promise<PluginSummary[]> {
    const res = await this.requestJson<{ plugins: PluginSummary[] }>(
      'GET',
      '/api/v1/host/plugins',
      { ...(signal ? { signal } : {}) },
    );
    return res.plugins;
  }

  async listProfilePlugins(
    profileId: string,
    signal?: AbortSignal,
  ): Promise<PluginSummary[]> {
    const res = await this.requestJson<{ plugins: PluginSummary[] }>(
      'GET',
      `/api/v1/profiles/${encodeURIComponent(profileId)}/plugins`,
      { ...(signal ? { signal } : {}) },
    );
    return res.plugins;
  }

  async cloneHostPlugin(
    profileId: string,
    input: { pluginName: string; overwrite?: boolean },
    signal?: AbortSignal,
  ): Promise<PluginSummary> {
    const res = await this.requestJson<{ plugin: PluginSummary }>(
      'POST',
      `/api/v1/profiles/${encodeURIComponent(profileId)}/plugins/clone-from-host`,
      {
        body: input,
        ...(signal ? { signal } : {}),
      },
    );
    return res.plugin;
  }

  async getProfileModels(
    profileId: string,
    opts?: { refresh?: boolean; signal?: AbortSignal },
  ): Promise<ModelDiscoveryResult> {
    return this.requestJson<ModelDiscoveryResult>(
      'GET',
      `/api/v1/profiles/${encodeURIComponent(profileId)}/models`,
      {
        query: opts?.refresh ? { refresh: true } : undefined,
        ...(opts?.signal ? { signal: opts.signal } : {}),
      },
    );
  }

  async listSessions(filter?: {
    profileId?: string;
    status?: SessionStatus;
    source?: SessionSource;
    signal?: AbortSignal;
  }): Promise<SessionRecord[]> {
    const res = await this.requestJson<{ sessions: SessionRecord[] }>('GET', '/api/v1/sessions', {
      query: {
        profileId: filter?.profileId,
        status: filter?.status,
        source: filter?.source,
      },
      ...(filter?.signal ? { signal: filter.signal } : {}),
    });
    return res.sessions;
  }

  async createSession(
    input: Omit<CreateSessionInput, 'source'> & { source?: SessionSource },
    signal?: AbortSignal,
  ): Promise<SessionRecord> {
    const res = await this.requestJson<{ session: SessionRecord }>('POST', '/api/v1/sessions', {
      body: {
        ...input,
        source: input.source ?? 'api',
      },
      ...(signal ? { signal } : {}),
    });
    return res.session;
  }

  async getSession(sessionId: string, signal?: AbortSignal): Promise<SessionRecord> {
    const res = await this.requestJson<{ session: SessionRecord }>(
      'GET',
      `/api/v1/sessions/${encodeURIComponent(sessionId)}`,
      { ...(signal ? { signal } : {}) },
    );
    return res.session;
  }

  async getSessionMessages(
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<SessionMessagesResult> {
    return this.requestJson<SessionMessagesResult>(
      'GET',
      `/api/v1/sessions/${encodeURIComponent(sessionId)}/messages`,
      { ...(signal ? { signal } : {}) },
    );
  }

  async sendPrompt(
    sessionId: string,
    input: SendPromptOptions & { wait: true },
  ): Promise<PromptSyncResult>;
  async sendPrompt(
    sessionId: string,
    input: SendPromptOptions & { wait?: false | undefined },
  ): Promise<PromptAsyncResult>;
  async sendPrompt(
    sessionId: string,
    input: SendPromptOptions,
  ): Promise<PromptSyncResult | PromptAsyncResult>;
  async sendPrompt(
    sessionId: string,
    input: SendPromptOptions,
  ): Promise<PromptSyncResult | PromptAsyncResult> {
    const { signal, ...body } = input;
    return this.requestJson<PromptSyncResult | PromptAsyncResult>(
      'POST',
      `/api/v1/sessions/${encodeURIComponent(sessionId)}/prompt`,
      {
        body,
        ...(signal ? { signal } : {}),
      },
    );
  }

  async cancelSession(sessionId: string, signal?: AbortSignal): Promise<void> {
    await this.requestJson<{ ok: boolean }>(
      'POST',
      `/api/v1/sessions/${encodeURIComponent(sessionId)}/cancel`,
      { ...(signal ? { signal } : {}) },
    );
  }

  async closeSession(
    sessionId: string,
    opts?: { force?: boolean; signal?: AbortSignal },
  ): Promise<SessionRecord> {
    const res = await this.requestJson<{ session: SessionRecord }>(
      'POST',
      `/api/v1/sessions/${encodeURIComponent(sessionId)}/close`,
      {
        query: opts?.force ? { force: true } : undefined,
        ...(opts?.signal ? { signal: opts.signal } : {}),
      },
    );
    return res.session;
  }

  async deleteSession(
    sessionId: string,
    opts?: { force?: boolean; signal?: AbortSignal },
  ): Promise<void> {
    await this.requestJson<{ ok: boolean }>(
      'DELETE',
      `/api/v1/sessions/${encodeURIComponent(sessionId)}`,
      {
        query: opts?.force ? { force: true } : undefined,
        ...(opts?.signal ? { signal: opts.signal } : {}),
      },
    );
  }

  async updateSessionConfig(
    sessionId: string,
    patch: UpdateSessionConfigInput,
    signal?: AbortSignal,
  ): Promise<SessionRecord> {
    const res = await this.requestJson<{ session: SessionRecord }>(
      'PATCH',
      `/api/v1/sessions/${encodeURIComponent(sessionId)}/config`,
      {
        body: patch,
        ...(signal ? { signal } : {}),
      },
    );
    return res.session;
  }

  async switchSessionProfile(
    sessionId: string,
    profileId: string,
    signal?: AbortSignal,
  ): Promise<SwitchProfileResult> {
    return this.requestJson<SwitchProfileResult>(
      'POST',
      `/api/v1/sessions/${encodeURIComponent(sessionId)}/switch-profile`,
      {
        body: { profileId },
        ...(signal ? { signal } : {}),
      },
    );
  }

  async searchSessionFiles(
    sessionId: string,
    opts?: {
      query?: string;
      kind?: 'all' | 'file' | 'directory';
      limit?: number;
      signal?: AbortSignal;
    },
  ): Promise<WorkspaceContextEntry[]> {
    const res = await this.requestJson<{ entries: WorkspaceContextEntry[] }>(
      'GET',
      `/api/v1/sessions/${encodeURIComponent(sessionId)}/context/files`,
      {
        query: {
          query: opts?.query,
          kind: opts?.kind,
          limit: opts?.limit,
        },
        ...(opts?.signal ? { signal: opts.signal } : {}),
      },
    );
    return res.entries;
  }

  async listSessionCommands(
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<SlashCommandItem[]> {
    const res = await this.requestJson<{ commands: SlashCommandItem[] }>(
      'GET',
      `/api/v1/sessions/${encodeURIComponent(sessionId)}/context/commands`,
      { ...(signal ? { signal } : {}) },
    );
    return res.commands;
  }

  async listApprovals(filter?: {
    status?: ApprovalStatus;
    sessionId?: string;
    profileId?: string;
    signal?: AbortSignal;
  }): Promise<ApprovalRecord[]> {
    const res = await this.requestJson<{ approvals: ApprovalRecord[] }>('GET', '/api/v1/approvals', {
      query: {
        status: filter?.status,
        sessionId: filter?.sessionId,
        profileId: filter?.profileId,
      },
      ...(filter?.signal ? { signal: filter.signal } : {}),
    });
    return res.approvals;
  }

  async resolveApproval(
    approvalId: string,
    optionId: string,
    signal?: AbortSignal,
  ): Promise<ApprovalRecord> {
    const res = await this.requestJson<{ approval: ApprovalRecord }>(
      'POST',
      `/api/v1/approvals/${encodeURIComponent(approvalId)}/resolve`,
      {
        body: { optionId },
        ...(signal ? { signal } : {}),
      },
    );
    return res.approval;
  }

  /**
   * Streams normalized session events via SSE using Bearer auth directly (no browser ticket needed).
   * Supports resuming from `afterSeq` / `Last-Event-ID`.
   */
  async *streamSessionEvents(
    sessionId: string,
    opts?: { afterSeq?: number; signal?: AbortSignal },
  ): AsyncGenerator<NormalizedSessionEvent> {
    const url = this.buildUrl(`/api/v1/sessions/${encodeURIComponent(sessionId)}/events`, {
      afterSeq: opts?.afterSeq !== undefined && opts.afterSeq > 0 ? opts.afterSeq : undefined,
    });
    const extraHeaders: Record<string, string> = {
      Accept: 'text/event-stream',
    };
    if (opts?.afterSeq !== undefined && opts.afterSeq > 0) {
      extraHeaders['Last-Event-ID'] = String(opts.afterSeq);
    }

    const res = await this.fetchFn(url, {
      method: 'GET',
      headers: this.buildHeaders(extraHeaders),
      ...(opts?.signal ? { signal: opts.signal } : {}),
    });

    if (!res.ok) {
      await this.throwResponseError(res);
    }
    if (!res.body) {
      throw new AppError('RUNTIME_ERROR', 'SSE response body is empty');
    }

    for await (const frame of parseSseStream(res.body, opts?.signal)) {
      if (!frame.data) continue;
      yield JSON.parse(frame.data) as NormalizedSessionEvent;
    }
  }

  /**
   * Streams global daemon events via SSE (optionally scoped by `profileId` or `sessionId`).
   */
  async *streamGlobalEvents(opts?: {
    profileId?: string;
    sessionId?: string;
    signal?: AbortSignal;
  }): AsyncGenerator<GlobalSseEvent> {
    const url = this.buildUrl('/api/v1/events', {
      profileId: opts?.profileId,
      sessionId: opts?.sessionId,
    });
    const res = await this.fetchFn(url, {
      method: 'GET',
      headers: this.buildHeaders({ Accept: 'text/event-stream' }),
      ...(opts?.signal ? { signal: opts.signal } : {}),
    });

    if (!res.ok) {
      await this.throwResponseError(res);
    }
    if (!res.body) {
      throw new AppError('RUNTIME_ERROR', 'SSE response body is empty');
    }

    for await (const frame of parseSseStream(res.body, opts?.signal)) {
      if (!frame.data) continue;
      yield JSON.parse(frame.data) as GlobalSseEvent;
    }
  }
}
