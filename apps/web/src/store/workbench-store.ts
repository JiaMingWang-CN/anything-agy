import { createContext, createElement, useContext, type ReactNode } from 'react';
import { createStore, useStore } from 'zustand';
import type {
  ApprovalRecord,
  CloneProfileInput,
  CreateProfileInput,
  CreateSessionInput,
  GlobalSseEvent,
  ModelDiscoveryResult,
  NormalizedSessionEvent,
  ProfileView,
  PromptInput,
  SessionRecord,
  UpdateProfileInput,
  UpdateSessionConfigInput,
} from '@anything-agy/protocol';
import {
  ApiClientError,
  defaultApiClient,
  type HealthResponse,
  type StreamHandle,
  type WorkbenchApiClient,
} from '../api/client';

export interface WorkbenchState {
  health: HealthResponse | null;
  authToken: string | null;
  authRequired: boolean;
  authError: string | null;
  initialized: boolean;
  loading: boolean;
  error: string | null;

  profiles: ProfileView[];
  activeProfileId: string | null;
  sessions: SessionRecord[];
  activeSessionId: string | null;
  pendingApprovals: ApprovalRecord[];
  messagesBySession: Record<string, NormalizedSessionEvent[]>;
  modelsByProfile: Record<string, ModelDiscoveryResult>;
  modelsErrorByProfile: Record<string, string | null>;

  initialize: () => Promise<void>;
  submitAuthToken: (token: string) => Promise<boolean>;
  clearAuthToken: () => void;
  clearError: () => void;

  setActiveProfile: (profileId: string | null) => void;
  fetchProfiles: () => Promise<void>;
  createProfile: (input: CreateProfileInput) => Promise<ProfileView>;
  updateProfile: (id: string, patch: UpdateProfileInput) => Promise<ProfileView>;
  cloneProfile: (id: string, input: CloneProfileInput) => Promise<ProfileView>;
  deleteProfile: (id: string, opts?: { force?: boolean }) => Promise<void>;
  restartProfile: (id: string) => Promise<ProfileView>;
  fetchModels: (profileId: string, opts?: { refresh?: boolean }) => Promise<ModelDiscoveryResult | null>;

  fetchSessions: (profileId?: string) => Promise<void>;
  createSession: (input: CreateSessionInput) => Promise<SessionRecord>;
  selectSession: (sessionId: string | null) => Promise<void>;
  closeSession: (sessionId: string, opts?: { force?: boolean }) => Promise<SessionRecord>;
  deleteSession: (sessionId: string, opts?: { force?: boolean }) => Promise<void>;
  sendPrompt: (sessionId: string, input: PromptInput) => Promise<void>;
  cancelSession: (sessionId: string) => Promise<void>;
  updateSessionConfig: (sessionId: string, patch: UpdateSessionConfigInput) => Promise<SessionRecord>;
  switchSessionProfile: (sessionId: string, profileId: string) => Promise<SessionRecord>;

  fetchApprovals: () => Promise<void>;
  resolveApproval: (approvalId: string, optionId: string) => Promise<ApprovalRecord>;

  appendSessionEvent: (event: NormalizedSessionEvent) => void;
  handleGlobalEvent: (event: GlobalSseEvent) => void;
  disposeStreams: () => void;
}

export type WorkbenchStore = ReturnType<typeof createWorkbenchStore>;

function isUnauthorizedError(err: unknown): boolean {
  if (err instanceof ApiClientError && err.statusCode === 401) {
    return true;
  }
  if (
    typeof err === 'object' &&
    err !== null &&
    'statusCode' in err &&
    (err as { statusCode?: unknown }).statusCode === 401
  ) {
    return true;
  }
  return false;
}

function getErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function upsertProfileList(list: ProfileView[], updated: ProfileView): ProfileView[] {
  const idx = list.findIndex((p) => p.id === updated.id);
  if (idx === -1) {
    return [...list, updated];
  }
  const next = list.slice();
  next[idx] = updated;
  return next;
}

function upsertSessionList(list: SessionRecord[], updated: SessionRecord): SessionRecord[] {
  const idx = list.findIndex((s) => s.id === updated.id);
  if (idx === -1) {
    return [updated, ...list];
  }
  const next = list.slice();
  next[idx] = updated;
  return next;
}

function mergeSessionEvents(
  existing: NormalizedSessionEvent[],
  incoming: NormalizedSessionEvent[],
): NormalizedSessionEvent[] {
  if (incoming.length === 0) return existing;
  const bySeq = new Map<number, NormalizedSessionEvent>();
  for (const ev of existing) {
    bySeq.set(ev.seq, ev);
  }
  for (const ev of incoming) {
    bySeq.set(ev.seq, ev);
  }
  return Array.from(bySeq.values()).sort((a, b) => a.seq - b.seq);
}

/**
 * Creates an isolated Zustand store bound to a specific WorkbenchApiClient instance.
 */
export function createWorkbenchStore(client: WorkbenchApiClient = defaultApiClient) {
  let globalStream: StreamHandle | null = null;
  let sessionStream: StreamHandle | null = null;

  const stopGlobalStream = () => {
    globalStream?.close();
    globalStream = null;
  };

  const stopSessionStream = () => {
    sessionStream?.close();
    sessionStream = null;
  };

  const store = createStore<WorkbenchState>((set, get) => {
    const startGlobalStream = () => {
      stopGlobalStream();
      if (typeof globalThis.EventSource === 'undefined') {
        return;
      }
      try {
        globalStream = client.openGlobalEventStream({
          authRequired: get().authRequired,
          onEvent: (ev) => get().handleGlobalEvent(ev),
        });
      } catch {
        // Ignore if EventSource unavailable
      }
    };

    const startSessionStream = (sessionId: string, initialAfterSeq: number) => {
      stopSessionStream();
      if (typeof globalThis.EventSource === 'undefined') {
        return;
      }
      try {
        sessionStream = client.openSessionEventStream(sessionId, {
          authRequired: get().authRequired,
          initialAfterSeq,
          onEvent: (ev) => get().appendSessionEvent(ev),
        });
      } catch {
        // Ignore if EventSource unavailable
      }
    };

    const loadAuthenticatedData = async () => {
      const [profiles, sessions, approvals] = await Promise.all([
        client.listProfiles(),
        client.listSessions(),
        client.listApprovals({ status: 'pending' }),
      ]);

      const currentActiveProfile = get().activeProfileId;
      const nextActiveProfile =
        currentActiveProfile && profiles.some((p) => p.id === currentActiveProfile)
          ? currentActiveProfile
          : (profiles[0]?.id ?? null);

      const currentActiveSession = get().activeSessionId;
      const nextActiveSession =
        currentActiveSession && sessions.some((s) => s.id === currentActiveSession)
          ? currentActiveSession
          : null;

      set({
        profiles,
        activeProfileId: nextActiveProfile,
        sessions,
        activeSessionId: nextActiveSession,
        pendingApprovals: approvals,
        authError: null,
        error: null,
      });

      startGlobalStream();
    };

    return {
      health: null,
      authToken: client.getToken(),
      authRequired: false,
      authError: null,
      initialized: false,
      loading: false,
      error: null,

      profiles: [],
      activeProfileId: null,
      sessions: [],
      activeSessionId: null,
      pendingApprovals: [],
      messagesBySession: {},
      modelsByProfile: {},
      modelsErrorByProfile: {},

      initialize: async () => {
        set({ loading: true, error: null, authError: null });
        try {
          const health = await client.getHealth();
          const token = client.getToken();
          set({
            health,
            authRequired: health.authRequired,
            authToken: token,
          });

          if (health.authRequired && !token) {
            set({ initialized: true, loading: false });
            return;
          }

          await loadAuthenticatedData();
          set({ initialized: true, loading: false });
        } catch (err) {
          if (isUnauthorizedError(err)) {
            client.clearToken();
            set({
              authToken: null,
              authRequired: true,
              authError: '认证令牌无效或已过期，请重新输入 Bearer Token',
              initialized: true,
              loading: false,
            });
            return;
          }
          set({
            error: getErrorMessage(err),
            initialized: true,
            loading: false,
          });
        }
      },

      submitAuthToken: async (token: string) => {
        const trimmed = token.trim();
        if (!trimmed) {
          set({ authError: '请输入 Bearer Token' });
          return false;
        }
        client.setToken(trimmed);
        set({ loading: true, authError: null, error: null });
        try {
          await loadAuthenticatedData();
          set({ authToken: trimmed, loading: false });
          return true;
        } catch (err) {
          client.clearToken();
          const msg = isUnauthorizedError(err)
            ? '令牌无效（Unauthorized），请核对后重试'
            : getErrorMessage(err);
          set({ authToken: null, authError: msg, loading: false });
          return false;
        }
      },

      clearAuthToken: () => {
        stopGlobalStream();
        stopSessionStream();
        client.clearToken();
        set({
          authToken: null,
          profiles: [],
          sessions: [],
          pendingApprovals: [],
          activeProfileId: null,
          activeSessionId: null,
        });
      },

      clearError: () => set({ error: null }),

      setActiveProfile: (profileId) => set({ activeProfileId: profileId }),

      fetchProfiles: async () => {
        const profiles = await client.listProfiles();
        set((state) => ({
          profiles,
          activeProfileId:
            state.activeProfileId && profiles.some((p) => p.id === state.activeProfileId)
              ? state.activeProfileId
              : (profiles[0]?.id ?? null),
        }));
      },

      createProfile: async (input) => {
        const created = await client.createProfile(input);
        set((state) => ({
          profiles: upsertProfileList(state.profiles, created),
          activeProfileId: created.id,
        }));
        return created;
      },

      updateProfile: async (id, patch) => {
        const updated = await client.updateProfile(id, patch);
        set((state) => ({
          profiles: upsertProfileList(state.profiles, updated),
        }));
        return updated;
      },

      cloneProfile: async (id, input) => {
        const cloned = await client.cloneProfile(id, input);
        set((state) => ({
          profiles: upsertProfileList(state.profiles, cloned),
          activeProfileId: cloned.id,
        }));
        return cloned;
      },

      deleteProfile: async (id, opts) => {
        await client.deleteProfile(id, opts);
        set((state) => {
          const profiles = state.profiles.filter((p) => p.id !== id);
          const sessions = state.sessions.filter((s) => s.profileId !== id);
          const activeProfileId =
            state.activeProfileId === id ? (profiles[0]?.id ?? null) : state.activeProfileId;
          const activeSessionId =
            state.activeSessionId && sessions.some((s) => s.id === state.activeSessionId)
              ? state.activeSessionId
              : null;
          if (state.activeSessionId && activeSessionId === null) {
            stopSessionStream();
          }
          return { profiles, sessions, activeProfileId, activeSessionId };
        });
      },

      restartProfile: async (id) => {
        const updated = await client.restartProfile(id);
        set((state) => ({
          profiles: upsertProfileList(state.profiles, updated),
        }));
        return updated;
      },

      fetchModels: async (profileId, opts) => {
        try {
          const result = await client.getProfileModels(profileId, opts);
          set((state) => ({
            modelsByProfile: { ...state.modelsByProfile, [profileId]: result },
            modelsErrorByProfile: { ...state.modelsErrorByProfile, [profileId]: null },
          }));
          return result;
        } catch (err) {
          set((state) => ({
            modelsErrorByProfile: {
              ...state.modelsErrorByProfile,
              [profileId]: getErrorMessage(err),
            },
          }));
          return null;
        }
      },

      fetchSessions: async (profileId) => {
        const sessions = await client.listSessions(profileId ? { profileId } : undefined);
        set({ sessions });
      },

      createSession: async (input) => {
        const session = await client.createSession(input);
        set((state) => ({
          sessions: upsertSessionList(state.sessions, session),
          activeProfileId: session.profileId,
          activeSessionId: session.id,
          messagesBySession: {
            ...state.messagesBySession,
            [session.id]: state.messagesBySession[session.id] ?? [],
          },
        }));
        startSessionStream(session.id, 0);
        return session;
      },

      selectSession: async (sessionId) => {
        stopSessionStream();
        if (!sessionId) {
          set({ activeSessionId: null });
          return;
        }
        set({ activeSessionId: sessionId });
        const data = await client.getSessionMessages(sessionId);
        if (get().activeSessionId !== sessionId) {
          return;
        }
        const lastSeq = data.events[data.events.length - 1]?.seq ?? 0;
        set((state) => ({
          sessions: upsertSessionList(state.sessions, data.session),
          activeProfileId: data.session.profileId,
          messagesBySession: {
            ...state.messagesBySession,
            [sessionId]: data.events,
          },
        }));
        startSessionStream(sessionId, lastSeq);
      },

      closeSession: async (sessionId, opts) => {
        const session = await client.closeSession(sessionId, opts);
        set((state) => ({
          sessions: upsertSessionList(state.sessions, session),
        }));
        return session;
      },

      deleteSession: async (sessionId, opts) => {
        await client.deleteSession(sessionId, opts);
        if (get().activeSessionId === sessionId) {
          stopSessionStream();
        }
        set((state) => {
          const nextMessages = { ...state.messagesBySession };
          delete nextMessages[sessionId];
          return {
            sessions: state.sessions.filter((s) => s.id !== sessionId),
            activeSessionId: state.activeSessionId === sessionId ? null : state.activeSessionId,
            pendingApprovals: state.pendingApprovals.filter((a) => a.sessionId !== sessionId),
            messagesBySession: nextMessages,
          };
        });
      },

      sendPrompt: async (sessionId, input) => {
        await client.sendPrompt(sessionId, input);
        set((state) => ({
          sessions: state.sessions.map((s) =>
            s.id === sessionId ? { ...s, status: 'running' } : s,
          ),
        }));
      },

      cancelSession: async (sessionId) => {
        await client.cancelSession(sessionId);
      },

      updateSessionConfig: async (sessionId, patch) => {
        const session = await client.updateSessionConfig(sessionId, patch);
        set((state) => ({
          sessions: upsertSessionList(state.sessions, session),
        }));
        return session;
      },

      switchSessionProfile: async (sessionId, profileId) => {
        const session = await client.switchSessionProfile(sessionId, profileId);
        const isForked = session.id !== sessionId;
        set((state) => ({
          sessions: upsertSessionList(state.sessions, session),
          activeProfileId: session.profileId,
        }));
        if (isForked) {
          await get().selectSession(session.id);
        }
        if (!get().modelsByProfile[session.profileId] && !get().modelsErrorByProfile[session.profileId]) {
          void get().fetchModels(session.profileId);
        }
        return session;
      },

      fetchApprovals: async () => {
        const pendingApprovals = await client.listApprovals({ status: 'pending' });
        set({ pendingApprovals });
      },

      resolveApproval: async (approvalId, optionId) => {
        const resolved = await client.resolveApproval(approvalId, optionId);
        set((state) => ({
          pendingApprovals: state.pendingApprovals.filter((a) => a.id !== approvalId),
        }));
        return resolved;
      },

      appendSessionEvent: (event) => {
        set((state) => {
          const current = state.messagesBySession[event.sessionId] ?? [];
          const merged = mergeSessionEvents(current, [event]);
          let nextSessions = state.sessions;
          let nextPendingApprovals = state.pendingApprovals;
          const payloadApproval =
            event.payload &&
            typeof event.payload === 'object' &&
            'approval' in event.payload &&
            event.payload.approval &&
            typeof event.payload.approval === 'object'
              ? (event.payload.approval as ApprovalRecord)
              : undefined;

          if (event.eventType === 'user_message') {
            const payloadTitle =
              event.payload &&
              typeof event.payload === 'object' &&
              'sessionTitle' in event.payload &&
              typeof event.payload.sessionTitle === 'string' &&
              event.payload.sessionTitle.trim().length > 0
                ? event.payload.sessionTitle.trim()
                : undefined;
            nextSessions = state.sessions.map((s) =>
              s.id === event.sessionId
                ? {
                    ...s,
                    ...(s.status !== 'waiting_approval' ? { status: 'running' as const } : {}),
                    ...(payloadTitle ? { title: payloadTitle } : {}),
                  }
                : s,
            );
          } else if (event.eventType === 'turn_completed') {
            nextSessions = state.sessions.map((s) =>
              s.id === event.sessionId ? { ...s, status: 'idle' } : s,
            );
          } else if (event.eventType === 'runtime_error') {
            nextSessions = state.sessions.map((s) =>
              s.id === event.sessionId ? { ...s, status: 'error' } : s,
            );
          } else if (event.eventType === 'approval_requested') {
            nextSessions = state.sessions.map((s) =>
              s.id === event.sessionId ? { ...s, status: 'waiting_approval' } : s,
            );
            if (
              payloadApproval &&
              payloadApproval.status === 'pending' &&
              !nextPendingApprovals.some((a) => a.id === payloadApproval.id)
            ) {
              nextPendingApprovals = [...nextPendingApprovals, payloadApproval];
            }
          } else if (event.eventType === 'approval_resolved') {
            nextSessions = state.sessions.map((s) =>
              s.id === event.sessionId && s.status === 'waiting_approval'
                ? { ...s, status: 'running' }
                : s,
            );
            if (payloadApproval) {
              nextPendingApprovals = nextPendingApprovals.filter(
                (a) => a.id !== payloadApproval.id,
              );
            }
          } else if (
            event.eventType === 'session_info_update' &&
            event.payload &&
            typeof event.payload === 'object' &&
            'title' in event.payload &&
            typeof event.payload.title === 'string' &&
            event.payload.title.trim().length > 0
          ) {
            const nextTitle = event.payload.title.trim();
            nextSessions = state.sessions.map((s) =>
              s.id === event.sessionId ? { ...s, title: nextTitle } : s,
            );
          }
          return {
            sessions: nextSessions,
            pendingApprovals: nextPendingApprovals,
            messagesBySession: {
              ...state.messagesBySession,
              [event.sessionId]: merged,
            },
          };
        });
      },

      handleGlobalEvent: (event) => {
        if (event.type === 'profile_status') {
          set((state) => ({
            profiles: state.profiles.map((p) =>
              p.id === event.profileId ? { ...p, runtimeStatus: event.status } : p,
            ),
          }));
          return;
        }
        if (event.type === 'approval_requested') {
          set((state) => {
            if (state.pendingApprovals.some((a) => a.id === event.approval.id)) {
              return state;
            }
            return {
              pendingApprovals: [...state.pendingApprovals, event.approval],
              sessions: state.sessions.map((s) =>
                s.id === event.approval.sessionId
                  ? { ...s, status: 'waiting_approval' }
                  : s,
              ),
            };
          });
          return;
        }
        if (event.type === 'approval_resolved') {
          set((state) => ({
            pendingApprovals: state.pendingApprovals.filter(
              (a) => a.id !== event.approval.id,
            ),
          }));
          return;
        }
        if (event.type === 'session_event') {
          if (get().activeSessionId === event.event.sessionId) {
            get().appendSessionEvent(event.event);
          } else if (
            event.event.payload &&
            typeof event.event.payload === 'object'
          ) {
            const rawTitle =
              event.event.eventType === 'session_info_update' && 'title' in event.event.payload
                ? event.event.payload.title
                : event.event.eventType === 'user_message' && 'sessionTitle' in event.event.payload
                  ? event.event.payload.sessionTitle
                  : undefined;
            if (typeof rawTitle === 'string' && rawTitle.trim().length > 0) {
              const nextTitle = rawTitle.trim();
              set((state) => ({
                sessions: state.sessions.map((s) =>
                  s.id === event.event.sessionId ? { ...s, title: nextTitle } : s,
                ),
              }));
            }
          }
        }
      },

      disposeStreams: () => {
        stopGlobalStream();
        stopSessionStream();
      },
    };
  });

  return Object.assign(store, { client });
}

export const defaultWorkbenchStore = createWorkbenchStore(defaultApiClient);

const WorkbenchStoreContext = createContext<WorkbenchStore>(defaultWorkbenchStore);

export function WorkbenchStoreProvider({
  store = defaultWorkbenchStore,
  children,
}: {
  store?: WorkbenchStore;
  children: ReactNode;
}) {
  return createElement(WorkbenchStoreContext.Provider, { value: store }, children);
}

export function useWorkbenchStore<T>(
  selector: (state: WorkbenchState) => T,
  overrideStore?: WorkbenchStore,
): T {
  const ctxStore = useContext(WorkbenchStoreContext);
  return useStore(overrideStore ?? ctxStore, selector);
}

export function useWorkbenchClient(): WorkbenchApiClient {
  const ctxStore = useContext(WorkbenchStoreContext);
  return ctxStore.client;
}
