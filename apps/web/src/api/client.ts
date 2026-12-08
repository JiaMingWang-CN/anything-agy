import type {
  ApprovalRecord,
  ApprovalStatus,
  ClonePluginInput,
  CloneProfileInput,
  CreateProfileInput,
  CreateSessionInput,
  ErrorCode,
  GlobalSseEvent,
  InstallPluginInput,
  ModelDiscoveryResult,
  NormalizedSessionEvent,
  PluginSummary,
  ProfileSettingsPatch,
  ProfileView,
  PromptInput,
  PutMcpInput,
  SessionEventType,
  SessionRecord,
  SessionStatus,
  SlashCommandItem,
  UpdateProfileInput,
  UpdateSessionConfigInput,
  WorkspaceContextEntry,
} from '@anything-agy/protocol';

export type DirectoryPickerMode = 'native' | 'browse';

export interface HealthResponse {
  status: 'ok';
  agyVersion: string | null;
  authRequired: boolean;
  directoryPickerMode?: DirectoryPickerMode;
}

export interface SseTicketResponse {
  ticket: string;
  expiresInMs: number;
}

export interface FsEntry {
  name: string;
  path: string;
  isDirectory: true;
}

export interface FsListResponse {
  currentPath: string | null;
  parentPath: string | null;
  entries: FsEntry[];
}

export interface HostPluginInfo {
  id: string;
  sourceDirName: string;
  name: string;
  displayName?: string;
  version?: string;
  description?: string;
  path: string;
}

export interface SessionMessagesResponse {
  session: SessionRecord;
  events: NormalizedSessionEvent[];
  approvals: ApprovalRecord[];
}

export interface PromptAsyncResponse {
  turnId: string;
  status: string;
}

export interface PromptSyncResponse {
  turnId: string;
  sessionId: string;
  status: 'completed' | 'running' | 'error' | 'cancelled';
  timedOut?: boolean;
  stopReason?: string;
  finalText: string;
  usage?: Record<string, number>;
  toolCalls: Array<Record<string, unknown>>;
  approvals: ApprovalRecord[];
  pendingApprovals?: ApprovalRecord[];
  error?: string;
}

export interface StreamHandle {
  close: () => void;
}

export interface SessionStreamHandlers {
  initialAfterSeq?: number;
  authRequired?: boolean;
  onEvent: (event: NormalizedSessionEvent) => void;
  onOpen?: () => void;
  onError?: (err: unknown) => void;
}

export interface GlobalStreamHandlers {
  authRequired?: boolean;
  onEvent: (event: GlobalSseEvent) => void;
  onOpen?: () => void;
  onError?: (err: unknown) => void;
}

export interface WorkbenchApiClientOptions {
  baseUrl?: string;
  tokenStorageKey?: string;
  storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
  fetchImpl?: typeof fetch;
  eventSourceImpl?: typeof EventSource;
  reconnectBaseDelayMs?: number;
  reconnectMaxDelayMs?: number;
}

export class ApiClientError extends Error {
  readonly code: ErrorCode;
  readonly statusCode: number;
  readonly details?: unknown;

  constructor(code: ErrorCode, statusCode: number, message: string, details?: unknown) {
    super(message);
    this.name = 'ApiClientError';
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }
}

const DEFAULT_TOKEN_KEY = 'anything-agy.authToken';

const SESSION_EVENT_TYPES: readonly SessionEventType[] = [
  'user_message',
  'agent_thought_chunk',
  'agent_message_chunk',
  'tool_call',
  'tool_call_update',
  'session_info_update',
  'usage_update',
  'available_commands_update',
  'approval_requested',
  'approval_resolved',
  'turn_completed',
  'runtime_error',
];

const GLOBAL_EVENT_TYPES: readonly GlobalSseEvent['type'][] = [
  'session_event',
  'approval_requested',
  'approval_resolved',
  'profile_status',
];

function getDefaultStorage(): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | undefined {
  if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis) {
    try {
      return globalThis.localStorage;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function getDefaultFetch(): typeof fetch {
  return (...args) => globalThis.fetch(...args);
}

function getDefaultEventSource(): typeof EventSource | undefined {
  return typeof globalThis !== 'undefined' && 'EventSource' in globalThis
    ? globalThis.EventSource
    : undefined;
}

/**
 * Typed REST + SSE client for `/api/v1/*` endpoints.
 * Handles Bearer token storage and SSE ticket rotation on reconnect.
 */
export class WorkbenchApiClient {
  private readonly baseUrl: string;
  private readonly tokenStorageKey: string;
  private readonly storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
  private readonly fetchImpl: typeof fetch;
  private readonly eventSourceImpl?: typeof EventSource;
  private readonly reconnectBaseDelayMs: number;
  private readonly reconnectMaxDelayMs: number;
  private lastAuthRequired?: boolean;

  constructor(opts: WorkbenchApiClientOptions = {}) {
    this.baseUrl = (opts.baseUrl ?? '').replace(/\/+$/, '');
    this.tokenStorageKey = opts.tokenStorageKey ?? DEFAULT_TOKEN_KEY;
    this.storage = opts.storage ?? getDefaultStorage();
    this.fetchImpl = opts.fetchImpl ?? getDefaultFetch();
    this.eventSourceImpl = opts.eventSourceImpl ?? getDefaultEventSource();
    this.reconnectBaseDelayMs = opts.reconnectBaseDelayMs ?? 1000;
    this.reconnectMaxDelayMs = opts.reconnectMaxDelayMs ?? 30_000;
  }

  getToken(): string | null {
    try {
      const val = this.storage?.getItem(this.tokenStorageKey);
      return val && val.trim().length > 0 ? val : null;
    } catch {
      return null;
    }
  }

  setToken(token: string): void {
    const trimmed = token.trim();
    if (!trimmed) {
      this.clearToken();
      return;
    }
    this.storage?.setItem(this.tokenStorageKey, trimmed);
  }

  clearToken(): void {
    this.storage?.removeItem(this.tokenStorageKey);
  }

  private buildUrl(path: string, query?: Record<string, string | number | boolean | undefined>): string {
    const params = new URLSearchParams();
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined && v !== '') {
          params.set(k, String(v));
        }
      }
    }
    const qs = params.toString();
    return `${this.baseUrl}${path}${qs ? `?${qs}` : ''}`;
  }

  private async request<T>(
    method: string,
    path: string,
    opts?: {
      body?: unknown;
      query?: Record<string, string | number | boolean | undefined>;
      skipAuth?: boolean;
      signal?: AbortSignal;
    },
  ): Promise<T> {
    const headers: Record<string, string> = {};
    if (opts?.body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    if (!opts?.skipAuth) {
      const token = this.getToken();
      if (token) {
        headers['Authorization'] = `Bearer ${token}`;
      }
    }

    const res = await this.fetchImpl(this.buildUrl(path, opts?.query), {
      method,
      headers,
      ...(opts?.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
      ...(opts?.signal !== undefined ? { signal: opts.signal } : {}),
    });

    const text = await res.text();
    let parsed: unknown = undefined;
    if (text.length > 0) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = undefined;
      }
    }

    if (!res.ok) {
      const errBody =
        parsed && typeof parsed === 'object' && 'error' in parsed
          ? (parsed as { error?: { code?: ErrorCode; message?: string; details?: unknown } }).error
          : undefined;
      const fallbackCode: ErrorCode =
        res.status === 401
          ? 'UNAUTHORIZED'
          : res.status === 403
            ? 'FORBIDDEN'
            : res.status === 404
              ? 'NOT_FOUND'
              : res.status === 409
                ? 'CONFLICT'
                : 'INTERNAL_ERROR';
      throw new ApiClientError(
        errBody?.code ?? fallbackCode,
        res.status,
        errBody?.message ?? (text || `HTTP ${res.status}`),
        errBody?.details,
      );
    }

    return (parsed as T) ?? ({} as T);
  }

  async getHealth(): Promise<HealthResponse> {
    const health = await this.request<HealthResponse>('GET', '/api/v1/health', { skipAuth: true });
    this.lastAuthRequired = health.authRequired;
    return health;
  }

  async issueSseTicket(): Promise<SseTicketResponse> {
    return this.request<SseTicketResponse>('POST', '/api/v1/auth/sse-ticket');
  }

  async listFs(dirPath?: string): Promise<FsListResponse> {
    return this.request<FsListResponse>('GET', '/api/v1/fs/list', {
      query: dirPath ? { path: dirPath } : undefined,
    });
  }

  async pickDirectory(
    opts?: {
      initialPath?: string;
      title?: string;
    },
    requestOpts?: {
      signal?: AbortSignal;
    },
  ): Promise<{ path: string | null; cancelled: boolean }> {
    return this.request<{ path: string | null; cancelled: boolean }>(
      'POST',
      '/api/v1/fs/pick-directory',
      {
        body: opts ?? {},
        ...(requestOpts?.signal !== undefined ? { signal: requestOpts.signal } : {}),
      },
    );
  }

  async listHostPlugins(): Promise<HostPluginInfo[]> {
    const res = await this.request<{ plugins: HostPluginInfo[] }>('GET', '/api/v1/host/plugins');
    return res.plugins;
  }

  async listProfiles(): Promise<ProfileView[]> {
    const res = await this.request<{ profiles: ProfileView[] }>('GET', '/api/v1/profiles');
    return res.profiles;
  }

  async getProfile(id: string): Promise<ProfileView> {
    const res = await this.request<{ profile: ProfileView }>(
      'GET',
      `/api/v1/profiles/${encodeURIComponent(id)}`,
    );
    return res.profile;
  }

  async createProfile(input: CreateProfileInput): Promise<ProfileView> {
    const res = await this.request<{ profile: ProfileView }>('POST', '/api/v1/profiles', {
      body: input,
    });
    return res.profile;
  }

  async updateProfile(id: string, patch: UpdateProfileInput): Promise<ProfileView> {
    const res = await this.request<{ profile: ProfileView }>(
      'PATCH',
      `/api/v1/profiles/${encodeURIComponent(id)}`,
      { body: patch },
    );
    return res.profile;
  }

  async cloneProfile(id: string, input: CloneProfileInput): Promise<ProfileView> {
    const res = await this.request<{ profile: ProfileView }>(
      'POST',
      `/api/v1/profiles/${encodeURIComponent(id)}/clone`,
      { body: input },
    );
    return res.profile;
  }

  async deleteProfile(id: string, opts?: { force?: boolean }): Promise<void> {
    await this.request<{ ok: true }>('DELETE', `/api/v1/profiles/${encodeURIComponent(id)}`, {
      query: opts?.force ? { force: true } : undefined,
    });
  }

  async getProfileModels(id: string, opts?: { refresh?: boolean }): Promise<ModelDiscoveryResult> {
    return this.request<ModelDiscoveryResult>(
      'GET',
      `/api/v1/profiles/${encodeURIComponent(id)}/models`,
      { query: opts?.refresh ? { refresh: true } : undefined },
    );
  }

  async restartProfile(id: string): Promise<ProfileView> {
    const res = await this.request<{ profile: ProfileView }>(
      'POST',
      `/api/v1/profiles/${encodeURIComponent(id)}/restart`,
    );
    return res.profile;
  }

  async getRules(id: string): Promise<string> {
    const res = await this.request<{ content: string }>(
      'GET',
      `/api/v1/profiles/${encodeURIComponent(id)}/rules`,
    );
    return res.content;
  }

  async putRules(id: string, content: string): Promise<ProfileView> {
    const res = await this.request<{ profile: ProfileView }>(
      'PUT',
      `/api/v1/profiles/${encodeURIComponent(id)}/rules`,
      { body: { content } },
    );
    return res.profile;
  }

  async getMcpConfig(id: string): Promise<Record<string, unknown>> {
    const res = await this.request<{ config: Record<string, unknown> }>(
      'GET',
      `/api/v1/profiles/${encodeURIComponent(id)}/mcp`,
    );
    return res.config;
  }

  async putMcpConfig(id: string, config: PutMcpInput): Promise<ProfileView> {
    const res = await this.request<{ profile: ProfileView }>(
      'PUT',
      `/api/v1/profiles/${encodeURIComponent(id)}/mcp`,
      { body: config },
    );
    return res.profile;
  }

  async getSettings(id: string): Promise<Record<string, unknown>> {
    const res = await this.request<{ settings: Record<string, unknown> }>(
      'GET',
      `/api/v1/profiles/${encodeURIComponent(id)}/settings`,
    );
    return res.settings;
  }

  async putSettings(
    id: string,
    patch: ProfileSettingsPatch,
  ): Promise<{ settings: Record<string, unknown>; profile: ProfileView }> {
    return this.request<{ settings: Record<string, unknown>; profile: ProfileView }>(
      'PUT',
      `/api/v1/profiles/${encodeURIComponent(id)}/settings`,
      { body: patch },
    );
  }

  async setSecret(id: string, apiKey: string): Promise<ProfileView> {
    const res = await this.request<{ profile: ProfileView }>(
      'PUT',
      `/api/v1/profiles/${encodeURIComponent(id)}/secret`,
      { body: { apiKey } },
    );
    return res.profile;
  }

  async deleteSecret(id: string): Promise<ProfileView> {
    const res = await this.request<{ profile: ProfileView }>(
      'DELETE',
      `/api/v1/profiles/${encodeURIComponent(id)}/secret`,
    );
    return res.profile;
  }

  async listProfilePlugins(id: string): Promise<PluginSummary[]> {
    const res = await this.request<{ plugins: PluginSummary[] }>(
      'GET',
      `/api/v1/profiles/${encodeURIComponent(id)}/plugins`,
    );
    return res.plugins;
  }

  async clonePluginFromHost(id: string, input: ClonePluginInput): Promise<PluginSummary> {
    const res = await this.request<{ plugin: PluginSummary }>(
      'POST',
      `/api/v1/profiles/${encodeURIComponent(id)}/plugins/clone-from-host`,
      { body: input },
    );
    return res.plugin;
  }

  async installPlugin(
    id: string,
    input: InstallPluginInput,
  ): Promise<{ installed: PluginSummary[] }> {
    return this.request<{ installed: PluginSummary[] }>(
      'POST',
      `/api/v1/profiles/${encodeURIComponent(id)}/plugins/install`,
      { body: input },
    );
  }

  async togglePlugin(id: string, name: string, enabled: boolean): Promise<PluginSummary> {
    const res = await this.request<{ plugin: PluginSummary }>(
      'PATCH',
      `/api/v1/profiles/${encodeURIComponent(id)}/plugins/${encodeURIComponent(name)}`,
      { body: { enabled } },
    );
    return res.plugin;
  }

  async uninstallPlugin(
    id: string,
    name: string,
    opts?: { purgeData?: boolean; force?: boolean },
  ): Promise<void> {
    await this.request<{ ok: true }>(
      'DELETE',
      `/api/v1/profiles/${encodeURIComponent(id)}/plugins/${encodeURIComponent(name)}`,
      {
        query: {
          ...(opts?.purgeData !== undefined ? { purgeData: opts.purgeData } : {}),
          ...(opts?.force !== undefined ? { force: opts.force } : {}),
        },
      },
    );
  }

  async listSessions(filter?: {
    profileId?: string;
    status?: SessionStatus;
  }): Promise<SessionRecord[]> {
    const res = await this.request<{ sessions: SessionRecord[] }>('GET', '/api/v1/sessions', {
      query: filter,
    });
    return res.sessions;
  }

  async createSession(input: CreateSessionInput): Promise<SessionRecord> {
    const res = await this.request<{ session: SessionRecord }>('POST', '/api/v1/sessions', {
      body: input,
    });
    return res.session;
  }

  async getSession(id: string): Promise<SessionRecord> {
    const res = await this.request<{ session: SessionRecord }>(
      'GET',
      `/api/v1/sessions/${encodeURIComponent(id)}`,
    );
    return res.session;
  }

  async closeSession(id: string, opts?: { force?: boolean }): Promise<SessionRecord> {
    const res = await this.request<{ session: SessionRecord }>(
      'POST',
      `/api/v1/sessions/${encodeURIComponent(id)}/close`,
      { query: opts?.force ? { force: true } : undefined },
    );
    return res.session;
  }

  async deleteSession(id: string, opts?: { force?: boolean }): Promise<void> {
    await this.request<{ ok: true }>('DELETE', `/api/v1/sessions/${encodeURIComponent(id)}`, {
      query: opts?.force ? { force: true } : undefined,
    });
  }

  async getSessionMessages(id: string): Promise<SessionMessagesResponse> {
    return this.request<SessionMessagesResponse>(
      'GET',
      `/api/v1/sessions/${encodeURIComponent(id)}/messages`,
    );
  }

  async sendPrompt(
    id: string,
    input: PromptInput,
  ): Promise<PromptAsyncResponse | PromptSyncResponse> {
    return this.request<PromptAsyncResponse | PromptSyncResponse>(
      'POST',
      `/api/v1/sessions/${encodeURIComponent(id)}/prompt`,
      { body: input },
    );
  }

  async cancelSession(id: string): Promise<void> {
    await this.request<{ ok: true }>(
      'POST',
      `/api/v1/sessions/${encodeURIComponent(id)}/cancel`,
    );
  }

  async updateSessionConfig(
    id: string,
    patch: UpdateSessionConfigInput,
  ): Promise<SessionRecord> {
    const res = await this.request<{ session: SessionRecord }>(
      'PATCH',
      `/api/v1/sessions/${encodeURIComponent(id)}/config`,
      { body: patch },
    );
    return res.session;
  }

  async switchSessionProfile(id: string, profileId: string): Promise<SessionRecord> {
    const res = await this.request<{ session: SessionRecord }>(
      'POST',
      `/api/v1/sessions/${encodeURIComponent(id)}/switch-profile`,
      { body: { profileId } },
    );
    return res.session;
  }

  async listSessionContextFiles(
    id: string,
    opts?: { query?: string; kind?: 'all' | 'file' | 'directory'; limit?: number },
  ): Promise<WorkspaceContextEntry[]> {
    const res = await this.request<{ entries: WorkspaceContextEntry[] }>(
      'GET',
      `/api/v1/sessions/${encodeURIComponent(id)}/context/files`,
      {
        query: {
          ...(opts?.query !== undefined ? { query: opts.query } : {}),
          ...(opts?.kind !== undefined ? { kind: opts.kind } : {}),
          ...(opts?.limit !== undefined ? { limit: opts.limit } : {}),
        },
      },
    );
    return res.entries;
  }

  async listSessionCommands(id: string): Promise<SlashCommandItem[]> {
    const res = await this.request<{ commands: SlashCommandItem[] }>(
      'GET',
      `/api/v1/sessions/${encodeURIComponent(id)}/context/commands`,
    );
    return res.commands;
  }

  async listApprovals(filter?: {
    status?: ApprovalStatus;
    sessionId?: string;
    profileId?: string;
  }): Promise<ApprovalRecord[]> {
    const res = await this.request<{ approvals: ApprovalRecord[] }>('GET', '/api/v1/approvals', {
      query: filter,
    });
    return res.approvals;
  }

  async resolveApproval(approvalId: string, optionId: string): Promise<ApprovalRecord> {
    const res = await this.request<{ approval: ApprovalRecord }>(
      'POST',
      `/api/v1/approvals/${encodeURIComponent(approvalId)}/resolve`,
      { body: { optionId } },
    );
    return res.approval;
  }

  private openReconnectingSse<TEvent>(opts: {
    eventTypes: readonly string[];
    authRequired?: boolean;
    buildPath: (ticket?: string) => string;
    onParsedEvent: (ev: TEvent) => void;
    onOpen?: () => void;
    onError?: (err: unknown) => void;
  }): StreamHandle {
    const EventSourceCtor = this.eventSourceImpl;
    if (!EventSourceCtor) {
      throw new Error('EventSource is not available in this environment');
    }

    let closed = false;
    let currentSource: EventSource | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let attempt = 0;

    const needsTicket = (): boolean => {
      if (opts.authRequired !== undefined) {
        return opts.authRequired;
      }
      return this.lastAuthRequired === true || this.getToken() !== null;
    };

    const scheduleReconnect = () => {
      if (closed) return;
      const delay = Math.min(
        this.reconnectMaxDelayMs,
        this.reconnectBaseDelayMs * 2 ** attempt,
      );
      attempt += 1;
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        void connect();
      }, delay);
    };

    const connect = async () => {
      if (closed) return;

      let ticket: string | undefined;
      if (needsTicket()) {
        try {
          const issued = await this.issueSseTicket();
          ticket = issued.ticket;
        } catch (err) {
          opts.onError?.(err);
          scheduleReconnect();
          return;
        }
      }

      if (closed) return;

      const url = opts.buildPath(ticket);
      const es = new EventSourceCtor(url);
      currentSource = es;

      const handleMessage = (rawEvent: MessageEvent) => {
        if (closed || currentSource !== es) return;
        try {
          const parsed = JSON.parse(String(rawEvent.data)) as TEvent;
          opts.onParsedEvent(parsed);
        } catch {
          // Ignore malformed SSE payload
        }
      };

      for (const evType of opts.eventTypes) {
        es.addEventListener(evType, handleMessage as EventListener);
      }

      es.onopen = () => {
        if (closed || currentSource !== es) return;
        attempt = 0;
        opts.onOpen?.();
      };

      es.onerror = (err) => {
        if (closed || currentSource !== es) return;
        // Immediately close old EventSource so native retry never reuses stale one-time ticket
        es.close();
        currentSource = null;
        opts.onError?.(err);
        scheduleReconnect();
      };
    };

    void connect();

    return {
      close: () => {
        closed = true;
        if (reconnectTimer !== null) {
          clearTimeout(reconnectTimer);
          reconnectTimer = null;
        }
        if (currentSource !== null) {
          currentSource.close();
          currentSource = null;
        }
      },
    };
  }

  openSessionEventStream(sessionId: string, handlers: SessionStreamHandlers): StreamHandle {
    let lastSeq = handlers.initialAfterSeq ?? 0;

    return this.openReconnectingSse<NormalizedSessionEvent>({
      eventTypes: SESSION_EVENT_TYPES,
      authRequired: handlers.authRequired,
      buildPath: (ticket) =>
        this.buildUrl(`/api/v1/sessions/${encodeURIComponent(sessionId)}/events`, {
          afterSeq: lastSeq,
          ...(ticket ? { ticket } : {}),
        }),
      onParsedEvent: (ev) => {
        if (typeof ev.seq === 'number' && ev.seq > lastSeq) {
          lastSeq = ev.seq;
        }
        handlers.onEvent(ev);
      },
      onOpen: handlers.onOpen,
      onError: handlers.onError,
    });
  }

  openGlobalEventStream(handlers: GlobalStreamHandlers): StreamHandle {
    return this.openReconnectingSse<GlobalSseEvent>({
      eventTypes: GLOBAL_EVENT_TYPES,
      authRequired: handlers.authRequired,
      buildPath: (ticket) =>
        this.buildUrl('/api/v1/events', ticket ? { ticket } : undefined),
      onParsedEvent: (ev) => {
        handlers.onEvent(ev);
      },
      onOpen: handlers.onOpen,
      onError: handlers.onError,
    });
  }
}

export const defaultApiClient = new WorkbenchApiClient();
