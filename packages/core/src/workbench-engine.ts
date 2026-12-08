import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  AppError,
  type ApprovalRecord,
  type CreateSessionInput,
  type ProfileView,
  type PromptImage,
  type PromptSyncResult,
  type SessionEventType,
  type SessionRecord,
  type SlashCommandItem,
  type ThoughtLevel,
  type WorkspaceContextEntry,
} from '@anything-agy/protocol';
import type { AcpClient, AcpServerPermissionRequest, AcpSessionUpdate } from './acp-client.js';
import { AcpManager } from './acp-manager.js';
import { ApprovalBroker, type PermissionDecision } from './approval-broker.js';
import { WorkbenchEventBus } from './event-bus.js';
import { resolveStoragePaths, type StoragePaths } from './paths.js';
import { PluginService, type PluginCommandRunner } from './plugin-service.js';
import { ProfileStore } from './profile-store.js';
import { SessionStore } from './session-store.js';
import { discoverSessionCommands, searchWorkspaceEntries } from './workspace-context.js';

export type { PromptSyncResult };

export interface WorkbenchEngineOptions {
  homeDir?: string;
  agyBinPath?: string;
  idleTimeoutMs?: number;
  approvalTimeoutMs?: number;
  spawnFn?: typeof import('node:child_process').spawn;
  runAgyCommand?: PluginCommandRunner;
}

interface ActiveTurn {
  turnId: string;
  sessionId: string;
  acpSessionId: string;
  profileId: string;
  finalText: string;
  usage?: Record<string, number>;
  toolCalls: Array<Record<string, unknown>>;
  approvals: ApprovalRecord[];
  cancelled: boolean;
  processExited: boolean;
  settled: boolean;
  donePromise: Promise<PromptSyncResult>;
  resolveDone: (result: PromptSyncResult) => void;
}

const KNOWN_ACP_SESSION_UPDATES = new Set<SessionEventType>([
  'agent_thought_chunk',
  'agent_message_chunk',
  'tool_call',
  'tool_call_update',
  'session_info_update',
  'usage_update',
  'available_commands_update',
]);

const DEFAULT_WAIT_TIMEOUT_MS = 120_000;
const MAX_WAIT_TIMEOUT_MS = 600_000;

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function readOptionalNonEmptyString(val: unknown): string | undefined {
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : undefined;
}

function extractChunkText(update: Record<string, unknown>): string {
  if (typeof update.text === 'string') {
    return update.text;
  }
  if (isPlainObject(update.content)) {
    if (update.content.type === 'text' && typeof update.content.text === 'string') {
      return update.content.text;
    }
  }
  if (Array.isArray(update.content)) {
    let text = '';
    for (const part of update.content) {
      if (isPlainObject(part) && part.type === 'text' && typeof part.text === 'string') {
        text += part.text;
      }
    }
    return text;
  }
  return '';
}

function extractNumericUsage(raw: unknown): Record<string, number> | undefined {
  if (!isPlainObject(raw)) {
    return undefined;
  }
  const usage: Record<string, number> = {};
  let hasAny = false;
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'number' && Number.isFinite(v)) {
      usage[k] = v;
      hasAny = true;
    }
  }
  return hasAny ? usage : undefined;
}

const HANDOFF_MAX_MESSAGES = 12;
const HANDOFF_MAX_CHARS = 12_000;

function deriveSessionTitleFromPrompt(
  text: string,
  images?: PromptImage[],
): string | null {
  const firstLine = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);

  if (firstLine) {
    return firstLine.length > 40 ? `${firstLine.slice(0, 40)}…` : firstLine;
  }

  if (images && images.length > 0) {
    const firstName = images[0]?.name?.trim();
    const label = firstName ? `[图片] ${firstName}` : '[图片] 附件';
    return label.length > 40 ? `${label.slice(0, 40)}…` : label;
  }

  return null;
}

function formatPriorContext(
  events: Array<{ seq: number; eventType: SessionEventType; payload: Record<string, unknown> }>,
): string | null {
  const entries: Array<{ role: 'user' | 'assistant'; text: string }> = [];
  for (const ev of events) {
    if (ev.eventType === 'user_message') {
      const baseText =
        typeof ev.payload.text === 'string'
          ? ev.payload.text.trim()
          : extractChunkText(ev.payload).trim();
      const imageCount = Array.isArray(ev.payload.images) ? ev.payload.images.length : 0;
      const imageNote = imageCount > 0 ? `[附 ${imageCount} 张图片]` : '';
      const text = [baseText, imageNote].filter(Boolean).join(' ').trim();
      if (text) {
        entries.push({ role: 'user', text });
      }
    } else if (ev.eventType === 'agent_message_chunk') {
      const chunk = extractChunkText(ev.payload);
      if (chunk) {
        const last = entries[entries.length - 1];
        if (last && last.role === 'assistant') {
          last.text += chunk;
        } else {
          entries.push({ role: 'assistant', text: chunk });
        }
      }
    }
  }

  const nonEmpty = entries
    .map((e) => ({ role: e.role, text: e.text.trim() }))
    .filter((e) => e.text.length > 0);
  if (nonEmpty.length === 0) {
    return null;
  }

  const sliced = nonEmpty.slice(-HANDOFF_MAX_MESSAGES);
  const lines: string[] = [];
  let remaining = HANDOFF_MAX_CHARS;
  for (const item of sliced) {
    const prefix = item.role === 'user' ? '[用户]' : '[助手]';
    const body = item.text.length > 3000 ? `${item.text.slice(0, 3000)}…` : item.text;
    const line = `${prefix}: ${body}`;
    if (line.length > remaining && lines.length > 0) {
      break;
    }
    lines.push(line.slice(0, remaining));
    remaining -= line.length;
    if (remaining <= 0) break;
  }

  if (lines.length === 0) {
    return null;
  }

  return `<prior_conversation_context>\n[以下是本会话切换到当前 Profile 前的对话记录，请衔接上下文继续工作]\n${lines.join('\n\n')}\n</prior_conversation_context>`;
}

async function assertExistingAbsoluteDirectory(
  rawPath: string,
  fieldName: string,
): Promise<string> {
  if (!rawPath || !path.isAbsolute(rawPath)) {
    throw new AppError('VALIDATION_ERROR', `${fieldName} must be an absolute path: "${rawPath}"`);
  }
  const resolved = path.resolve(rawPath);
  let stat;
  try {
    stat = await fs.stat(resolved);
  } catch {
    throw new AppError('VALIDATION_ERROR', `${fieldName} does not exist: "${rawPath}"`);
  }
  if (!stat.isDirectory()) {
    throw new AppError(
      'VALIDATION_ERROR',
      `${fieldName} must be an existing directory: "${rawPath}"`,
    );
  }
  return resolved;
}

/**
 * Unified orchestration facade coordinating ProfileStore, PluginService, SessionStore,
 * ApprovalBroker, AcpManager, and WorkbenchEventBus.
 */
export class WorkbenchEngine {
  readonly paths: StoragePaths;
  readonly profiles: ProfileStore;
  readonly plugins: PluginService;
  readonly sessions: SessionStore;
  readonly approvals: ApprovalBroker;
  readonly acp: AcpManager;
  readonly events: WorkbenchEventBus;

  private readonly loadedSessions = new Map<string, { profileId: string; acpSessionId: string }>();
  private readonly acpToWorkbenchSession = new Map<string, string>();
  private readonly loadingPromises = new Map<string, Promise<string>>();
  private readonly activeTurns = new Map<string, ActiveTurn>();
  private readonly startingPrompts = new Set<string>();
  private closed = false;

  constructor(opts?: WorkbenchEngineOptions) {
    this.paths = resolveStoragePaths(opts?.homeDir);
    this.events = new WorkbenchEventBus();
    this.sessions = new SessionStore(this.paths.dbPath);
    this.sessions.recoverOrphanedStates();

    this.profiles = new ProfileStore(this.paths, {
      onConfigChanged: (id) => this.handleProfileConfigChanged(id),
    });

    this.acp = new AcpManager({
      paths: this.paths,
      profileStore: this.profiles,
      ...(opts?.agyBinPath !== undefined ? { agyBinPath: opts.agyBinPath } : {}),
      ...(opts?.idleTimeoutMs !== undefined ? { idleTimeoutMs: opts.idleTimeoutMs } : {}),
      ...(opts?.spawnFn !== undefined ? { spawnFn: opts.spawnFn } : {}),
      onSessionUpdate: (profileId, ev) => this.handleSessionUpdate(profileId, ev),
      onPermissionRequest: (profileId, req) => this.handlePermissionRequest(profileId, req),
      onProcessExit: (profileId, info) => this.handleProcessExit(profileId, info),
      isProfileBusy: (profileId) => this.isProfileBusy(profileId),
    });

    this.plugins = new PluginService({
      paths: this.paths,
      profileStore: this.profiles,
      ensureProfileUnlocked: (id, lockOpts) => this.acp.ensureUnlocked(id, lockOpts),
      ...(opts?.runAgyCommand !== undefined ? { runAgyCommand: opts.runAgyCommand } : {}),
    });

    this.approvals = new ApprovalBroker({
      store: this.sessions,
      ...(opts?.approvalTimeoutMs !== undefined ? { timeoutMs: opts.approvalTimeoutMs } : {}),
      onApprovalRequested: (rec) => this.handleApprovalRequested(rec),
      onApprovalResolved: (rec) => this.handleApprovalResolved(rec),
    });
  }

  private publishProfileStatus(profileId: string): void {
    this.events.publish({
      type: 'profile_status',
      profileId,
      status: this.acp.getRuntimeStatus(profileId),
    });
  }

  private async handleProfileConfigChanged(profileId: string): Promise<void> {
    await this.acp.notifyConfigChanged(profileId);
    if (this.acp.getRuntimeStatus(profileId) === 'stopped') {
      this.clearLoadedSessionsForProfile(profileId);
    }
    this.publishProfileStatus(profileId);
  }

  private isProfileBusy(profileId: string): boolean {
    if (this.closed) {
      return false;
    }
    const sessions = this.sessions.listSessions({ profileId });
    if (sessions.some((s) => s.status === 'running' || s.status === 'waiting_approval')) {
      return true;
    }
    if (this.approvals.hasPendingForProfile(profileId)) {
      return true;
    }
    for (const turn of this.activeTurns.values()) {
      if (turn.profileId === profileId && !turn.settled) {
        return true;
      }
    }
    return false;
  }

  private clearLoadedSessionsForProfile(profileId: string): void {
    for (const [sid, entry] of this.loadedSessions.entries()) {
      if (entry.profileId === profileId) {
        this.loadedSessions.delete(sid);
        this.acpToWorkbenchSession.delete(entry.acpSessionId);
      }
    }
  }

  private resolveWorkbenchSessionId(acpOrWorkbenchId: string): string | undefined {
    if (this.closed || !acpOrWorkbenchId) {
      return undefined;
    }
    const mapped = this.acpToWorkbenchSession.get(acpOrWorkbenchId);
    if (mapped) {
      return mapped;
    }
    const direct = this.tryGetSession(acpOrWorkbenchId);
    if (direct) {
      return direct.id;
    }
    return this.sessions.findSessionIdByAcpSessionId(acpOrWorkbenchId);
  }

  private tryGetSession(sessionId: string): SessionRecord | undefined {
    if (this.closed) {
      return undefined;
    }
    try {
      return this.sessions.getSession(sessionId);
    } catch {
      return undefined;
    }
  }

  private upsertTurnApproval(turn: ActiveTurn, rec: ApprovalRecord): void {
    const idx = turn.approvals.findIndex((a) => a.id === rec.id);
    if (idx >= 0) {
      turn.approvals[idx] = rec;
    } else {
      turn.approvals.push(rec);
    }
  }

  private finishTurn(turn: ActiveTurn, result: PromptSyncResult): void {
    if (turn.settled) {
      return;
    }
    turn.settled = true;
    if (this.activeTurns.get(turn.sessionId) === turn) {
      this.activeTurns.delete(turn.sessionId);
    }
    turn.resolveDone(result);
  }

  private handleSessionUpdate(_profileId: string, ev: AcpSessionUpdate): void {
    if (this.closed || !ev.sessionId) {
      return;
    }
    const rawType = typeof ev.update.sessionUpdate === 'string' ? ev.update.sessionUpdate : '';
    if (!KNOWN_ACP_SESSION_UPDATES.has(rawType as SessionEventType)) {
      return;
    }
    const eventType = rawType as SessionEventType;

    const workbenchSessionId = this.resolveWorkbenchSessionId(ev.sessionId);
    if (!workbenchSessionId || !this.tryGetSession(workbenchSessionId)) {
      return;
    }

    const stored = this.sessions.appendEvent(workbenchSessionId, eventType, ev.update);
    this.events.publish({ type: 'session_event', event: stored });

    const turn = this.activeTurns.get(workbenchSessionId);
    if (!turn || turn.settled) {
      return;
    }

    if (eventType === 'agent_message_chunk') {
      const chunk = extractChunkText(ev.update);
      if (chunk) {
        turn.finalText += chunk;
      }
    } else if (eventType === 'tool_call') {
      turn.toolCalls.push({ ...ev.update });
    } else if (eventType === 'tool_call_update') {
      const toolCallId =
        typeof ev.update.toolCallId === 'string' ? ev.update.toolCallId : undefined;
      if (toolCallId) {
        const existingIdx = turn.toolCalls.findIndex((tc) => tc.toolCallId === toolCallId);
        if (existingIdx >= 0) {
          turn.toolCalls[existingIdx] = { ...turn.toolCalls[existingIdx], ...ev.update };
        } else {
          turn.toolCalls.push({ ...ev.update });
        }
      } else {
        turn.toolCalls.push({ ...ev.update });
      }
    } else if (eventType === 'usage_update') {
      const usageSource = isPlainObject(ev.update.usage) ? ev.update.usage : ev.update;
      const parsedUsage = extractNumericUsage(usageSource);
      if (parsedUsage) {
        turn.usage = { ...(turn.usage ?? {}), ...parsedUsage };
      }
    }
  }

  private handleApprovalRequested(rec: ApprovalRecord): void {
    if (this.closed) {
      return;
    }
    if (this.tryGetSession(rec.sessionId)) {
      const event = this.sessions.appendEvent(rec.sessionId, 'approval_requested', {
        approval: rec,
      });
      this.events.publish({ type: 'session_event', event });
    }
    const turn = this.activeTurns.get(rec.sessionId);
    if (turn) {
      this.upsertTurnApproval(turn, rec);
    }
    this.events.publish({ type: 'approval_requested', approval: rec });
  }

  private handleApprovalResolved(rec: ApprovalRecord): void {
    if (this.closed) {
      return;
    }
    if (this.tryGetSession(rec.sessionId)) {
      const event = this.sessions.appendEvent(rec.sessionId, 'approval_resolved', {
        approval: rec,
      });
      this.events.publish({ type: 'session_event', event });
    }
    const turn = this.activeTurns.get(rec.sessionId);
    if (turn) {
      this.upsertTurnApproval(turn, rec);
    }
    this.events.publish({ type: 'approval_resolved', approval: rec });
  }

  private async handlePermissionRequest(
    profileId: string,
    req: AcpServerPermissionRequest,
  ): Promise<PermissionDecision> {
    const workbenchSessionId = this.resolveWorkbenchSessionId(req.sessionId);
    const session = workbenchSessionId ? this.tryGetSession(workbenchSessionId) : undefined;
    if (!session) {
      return { outcome: { outcome: 'cancelled' } };
    }

    const tc = req.toolCall;
    const toolName =
      readOptionalNonEmptyString(tc.name) ??
      readOptionalNonEmptyString(tc.toolName) ??
      readOptionalNonEmptyString(tc.kind) ??
      readOptionalNonEmptyString(tc.title) ??
      'tool';
    const toolTitle = readOptionalNonEmptyString(tc.title) ?? toolName;
    const toolKind = readOptionalNonEmptyString(tc.kind) ?? 'other';
    const rawInput = tc.rawInput !== undefined ? tc.rawInput : tc;

    if (session.approvalPolicy === 'interactive' && session.status === 'running') {
      this.sessions.updateSession(session.id, { status: 'waiting_approval' });
    }

    try {
      return await this.approvals.handlePermissionRequest({
        sessionId: session.id,
        profileId,
        policy: session.approvalPolicy,
        rpcRequestId: req.id,
        toolName,
        toolTitle,
        toolKind,
        rawInput,
        options: req.options,
      });
    } finally {
      if (!this.closed) {
        const latest = this.tryGetSession(session.id);
        if (
          latest &&
          latest.status === 'waiting_approval' &&
          this.sessions.listApprovals({ sessionId: session.id, status: 'pending' }).length === 0
        ) {
          this.sessions.updateSession(session.id, { status: 'running' });
        }
      }
    }
  }

  private handleProcessExit(
    profileId: string,
    info: { code: number | null; signal: NodeJS.Signals | null; stderrTail: string },
  ): void {
    this.clearLoadedSessionsForProfile(profileId);
    if (this.closed) {
      return;
    }

    const affected = this.sessions
      .listSessions({ profileId })
      .filter((s) => s.status === 'running' || s.status === 'waiting_approval');

    const msg = info.stderrTail
      ? `ACP process exited unexpectedly (code=${String(info.code)}, signal=${String(info.signal)}): ${info.stderrTail}`
      : `ACP process exited unexpectedly (code=${String(info.code)}, signal=${String(info.signal)})`;

    for (const session of affected) {
      const turn = this.activeTurns.get(session.id);
      if (turn) {
        turn.processExited = true;
      }

      this.approvals.cancelPendingForSession(session.id, 'system');
      this.sessions.updateSession(session.id, { status: 'error' });

      const ev = this.sessions.appendEvent(session.id, 'runtime_error', {
        ...(turn ? { turnId: turn.turnId } : {}),
        message: msg,
        code: info.code,
        signal: info.signal,
        stderrTail: info.stderrTail,
      });
      this.events.publish({ type: 'session_event', event: ev });

      if (turn && !turn.settled) {
        this.finishTurn(turn, {
          turnId: turn.turnId,
          sessionId: session.id,
          status: 'error',
          finalText: turn.finalText,
          ...(turn.usage !== undefined ? { usage: turn.usage } : {}),
          toolCalls: [...turn.toolCalls],
          approvals: [...turn.approvals],
          error: msg,
        });
      }
    }

    this.publishProfileStatus(profileId);
  }

  private async applyConfigSequence(
    client: AcpClient,
    sessionId: string,
    cfg: { modelId?: string; thoughtLevel?: ThoughtLevel; mode?: string },
  ): Promise<void> {
    if (cfg.modelId !== undefined) {
      await client.sessionSetConfigOption({
        sessionId,
        configId: 'model',
        value: cfg.modelId,
      });
    }
    if (cfg.thoughtLevel !== undefined) {
      await client.sessionSetConfigOption({
        sessionId,
        configId: 'thought_level',
        value: cfg.thoughtLevel,
      });
    }
    if (cfg.mode !== undefined) {
      await client.sessionSetConfigOption({
        sessionId,
        configId: 'mode',
        value: cfg.mode,
      });
    }
  }

  private async ensureSessionLoaded(session: SessionRecord): Promise<string> {
    const existing = this.loadedSessions.get(session.id);
    if (
      existing &&
      existing.profileId === session.profileId &&
      this.acp.getRuntimeStatus(session.profileId) !== 'stopped'
    ) {
      return existing.acpSessionId;
    }

    const existingLoad = this.loadingPromises.get(session.id);
    if (existingLoad) {
      return existingLoad;
    }

    const loadPromise = (async (): Promise<string> => {
      const prevEntry = this.loadedSessions.get(session.id);
      if (prevEntry) {
        this.loadedSessions.delete(session.id);
        this.acpToWorkbenchSession.delete(prevEntry.acpSessionId);
      }

      const client = await this.acp.getClient(session.profileId);
      this.publishProfileStatus(session.profileId);

      const binding = this.sessions.getSessionRuntimeBinding(session.id);
      let targetAcpId = binding.acpSessionId ?? binding.profileAcpSessions[session.profileId] ?? null;

      if (targetAcpId) {
        try {
          await client.sessionLoad({
            sessionId: targetAcpId,
            cwd: session.workspacePath,
            mcpServers: [],
          });
        } catch (err) {
          if (err instanceof AppError && err.code === 'RUNTIME_ERROR') {
            throw err;
          }
          const message = err instanceof Error ? err.message : String(err);
          throw new AppError('RUNTIME_ERROR', `Failed to load ACP session "${session.id}": ${message}`);
        }
      } else {
        const created = await client.sessionNew({
          cwd: session.workspacePath,
          additionalDirectories: session.additionalDirs,
          mcpServers: [],
        });
        targetAcpId = created.sessionId;
        binding.acpSessionId = targetAcpId;
        binding.profileAcpSessions[session.profileId] = targetAcpId;
        this.sessions.updateSessionRuntimeBinding(session.id, binding);
      }

      await this.applyConfigSequence(client, targetAcpId, {
        ...(session.modelId !== undefined ? { modelId: session.modelId } : {}),
        ...(session.thoughtLevel !== undefined ? { thoughtLevel: session.thoughtLevel } : {}),
        ...(session.mode !== undefined ? { mode: session.mode } : {}),
      });

      this.loadedSessions.set(session.id, {
        profileId: session.profileId,
        acpSessionId: targetAcpId,
      });
      this.acpToWorkbenchSession.set(targetAcpId, session.id);
      return targetAcpId;
    })().finally(() => {
      if (this.loadingPromises.get(session.id) === loadPromise) {
        this.loadingPromises.delete(session.id);
      }
    });

    this.loadingPromises.set(session.id, loadPromise);
    return loadPromise;
  }

  async listProfilesWithStatus(): Promise<ProfileView[]> {
    const list = await this.profiles.listProfiles();
    return list.map((p) => ({
      ...p,
      runtimeStatus: this.acp.getRuntimeStatus(p.id),
    }));
  }

  async getProfileWithStatus(profileId: string): Promise<ProfileView> {
    const profile = await this.profiles.getProfile(profileId);
    return {
      ...profile,
      runtimeStatus: this.acp.getRuntimeStatus(profile.id),
    };
  }

  async cloneProfileSafe(
    sourceId: string,
    input: { newId: string; name: string; includePluginData?: boolean },
  ): Promise<ProfileView> {
    if (input.includePluginData === true) {
      await this.acp.ensureUnlocked(sourceId, {
        force: false,
        reason: 'clone_with_plugin_data',
      });
    }
    const cloned = await this.profiles.cloneProfile(sourceId, input);
    return {
      ...cloned,
      runtimeStatus: this.acp.getRuntimeStatus(cloned.id),
    };
  }

  async deleteProfile(profileId: string, opts?: { force?: boolean }): Promise<void> {
    await this.profiles.getProfile(profileId);
    await this.acp.ensureUnlocked(profileId, {
      force: opts?.force,
      reason: 'delete_profile',
    });

    for (const turn of [...this.activeTurns.values()]) {
      if (turn.profileId === profileId) {
        turn.cancelled = true;
        this.approvals.cancelPendingForSession(turn.sessionId, 'system');
        this.finishTurn(turn, {
          turnId: turn.turnId,
          sessionId: turn.sessionId,
          status: 'cancelled',
          stopReason: 'cancelled',
          finalText: turn.finalText,
          ...(turn.usage !== undefined ? { usage: turn.usage } : {}),
          toolCalls: [...turn.toolCalls],
          approvals: [...turn.approvals],
        });
      }
    }

    this.clearLoadedSessionsForProfile(profileId);
    this.sessions.deleteSessionsByProfile(profileId);
    await this.profiles.deleteProfileDir(profileId);
    this.publishProfileStatus(profileId);
  }

  async createSession(input: CreateSessionInput): Promise<SessionRecord> {
    const profile = await this.profiles.getProfile(input.profileId);
    const resolvedWorkspace = await assertExistingAbsoluteDirectory(
      input.workspacePath,
      'workspacePath',
    );

    const resolvedAdditionalDirs: string[] = [];
    for (const dir of input.additionalDirs ?? []) {
      resolvedAdditionalDirs.push(await assertExistingAbsoluteDirectory(dir, 'additionalDirs'));
    }

    const client = await this.acp.getClient(input.profileId);
    this.publishProfileStatus(input.profileId);

    const { sessionId } = await client.sessionNew({
      cwd: resolvedWorkspace,
      additionalDirectories: resolvedAdditionalDirs,
      mcpServers: [],
    });

    const modelId = input.modelId ?? profile.defaultModelId;
    const thoughtLevel = input.thoughtLevel ?? profile.defaultThoughtLevel;
    const mode = input.mode;
    const approvalPolicy = input.approvalPolicy ?? profile.defaultApprovalPolicy;
    const title = input.title?.trim() || path.basename(resolvedWorkspace) || resolvedWorkspace;

    try {
      await this.applyConfigSequence(client, sessionId, {
        ...(modelId !== undefined ? { modelId } : {}),
        ...(thoughtLevel !== undefined ? { thoughtLevel } : {}),
        ...(mode !== undefined ? { mode } : {}),
      });

      const created = this.sessions.createSession({
        id: sessionId,
        profileId: input.profileId,
        workspacePath: resolvedWorkspace,
        additionalDirs: resolvedAdditionalDirs,
        title,
        ...(modelId !== undefined ? { modelId } : {}),
        ...(thoughtLevel !== undefined ? { thoughtLevel } : {}),
        ...(mode !== undefined ? { mode } : {}),
        approvalPolicy,
        status: 'idle',
        source: input.source ?? 'api',
      });

      this.sessions.updateSessionRuntimeBinding(sessionId, {
        acpSessionId: sessionId,
        profileAcpSessions: { [input.profileId]: sessionId },
        profileSyncedSeq: {},
      });
      this.loadedSessions.set(sessionId, {
        profileId: input.profileId,
        acpSessionId: sessionId,
      });
      this.acpToWorkbenchSession.set(sessionId, sessionId);
      return created;
    } catch (err) {
      await client.sessionClose(sessionId).catch(() => undefined);
      throw err;
    }
  }

  async switchSessionProfile(sessionId: string, targetProfileId: string): Promise<SessionRecord> {
    const session = this.sessions.getSession(sessionId);
    const targetProfile = await this.profiles.getProfile(targetProfileId);
    if (session.profileId === targetProfileId) {
      return session;
    }

    if (
      session.status === 'running' ||
      session.status === 'waiting_approval' ||
      this.activeTurns.has(sessionId) ||
      this.startingPrompts.has(sessionId)
    ) {
      throw new AppError('CONFLICT', 'Cannot switch profile while session is active');
    }

    const sourceEvents = this.sessions.listEvents(sessionId);
    const hasUserMessage = sourceEvents.some((ev) => ev.eventType === 'user_message');

    // Branch A: New empty conversation -> update profile in-place
    if (!hasUserMessage) {
      const binding = this.sessions.getSessionRuntimeBinding(sessionId);
      if (binding.acpSessionId && !binding.profileAcpSessions[session.profileId]) {
        binding.profileAcpSessions[session.profileId] = binding.acpSessionId;
      }
      const nextAcpId = binding.profileAcpSessions[targetProfileId] ?? null;
      this.sessions.updateSessionRuntimeBinding(sessionId, {
        ...binding,
        acpSessionId: nextAcpId,
      });

      const prevEntry = this.loadedSessions.get(sessionId);
      if (prevEntry) {
        this.loadedSessions.delete(sessionId);
        this.acpToWorkbenchSession.delete(prevEntry.acpSessionId);
      }

      return this.sessions.updateSession(sessionId, {
        profileId: targetProfileId,
        approvalPolicy: targetProfile.defaultApprovalPolicy,
        ...(targetProfile.defaultModelId !== undefined
          ? { modelId: targetProfile.defaultModelId }
          : {}),
        ...(targetProfile.defaultThoughtLevel !== undefined
          ? { thoughtLevel: targetProfile.defaultThoughtLevel }
          : {}),
      });
    }

    // Branch B: Existing conversation -> keep original session intact and fork to target Profile
    let fromProfileName = session.profileId;
    try {
      fromProfileName = (await this.profiles.getProfile(session.profileId)).name;
    } catch {
      // Fallback to raw ID if source profile was removed
    }

    const newSessionId = crypto.randomUUID();
    const forkedModelId = targetProfile.defaultModelId ?? session.modelId;
    const forkedThoughtLevel = targetProfile.defaultThoughtLevel ?? session.thoughtLevel;

    const created = this.sessions.createSession({
      id: newSessionId,
      profileId: targetProfileId,
      workspacePath: session.workspacePath,
      additionalDirs: [...session.additionalDirs],
      title: session.title,
      ...(forkedModelId !== undefined ? { modelId: forkedModelId } : {}),
      ...(forkedThoughtLevel !== undefined ? { thoughtLevel: forkedThoughtLevel } : {}),
      ...(session.mode !== undefined ? { mode: session.mode } : {}),
      approvalPolicy: targetProfile.defaultApprovalPolicy,
      status: 'idle',
      source: session.source,
    });

    for (const ev of sourceEvents) {
      if (ev.eventType === 'usage_update' || ev.eventType === 'available_commands_update') {
        continue;
      }
      this.sessions.appendEvent(newSessionId, ev.eventType, ev.payload);
    }

    this.sessions.appendEvent(newSessionId, 'session_info_update', {
      sessionUpdate: 'session_info_update',
      profileSwitch: {
        fromProfileId: session.profileId,
        fromProfileName,
        toProfileId: targetProfile.id,
        toProfileName: targetProfile.name,
        forkedFromSessionId: session.id,
      },
    });

    this.sessions.updateSessionRuntimeBinding(newSessionId, {
      acpSessionId: null,
      profileAcpSessions: { [session.profileId]: session.id },
      profileSyncedSeq: {},
    });

    return created;
  }

  async updateSessionConfig(
    sessionId: string,
    patch: { modelId?: string; thoughtLevel?: ThoughtLevel; mode?: string },
  ): Promise<SessionRecord> {
    const session = this.sessions.getSession(sessionId);
    const acpSessionId = await this.ensureSessionLoaded(session);

    const client = await this.acp.getClient(session.profileId);
    await this.applyConfigSequence(client, acpSessionId, patch);

    return this.sessions.updateSession(sessionId, patch);
  }

  async searchSessionWorkspaceFiles(
    sessionId: string,
    opts?: { query?: string; kind?: 'all' | 'file' | 'directory'; limit?: number },
  ): Promise<WorkspaceContextEntry[]> {
    const session = this.sessions.getSession(sessionId);
    return searchWorkspaceEntries({
      workspacePath: session.workspacePath,
      additionalDirs: session.additionalDirs,
      query: opts?.query,
      kind: opts?.kind,
      limit: opts?.limit,
    });
  }

  async listSessionCommands(sessionId: string): Promise<SlashCommandItem[]> {
    const session = this.sessions.getSession(sessionId);
    const profile = await this.profiles.getProfile(session.profileId);
    const plugins = await this.plugins.listProfilePlugins(session.profileId);
    const events = this.sessions.listEvents(sessionId);

    return discoverSessionCommands({
      workspacePath: session.workspacePath,
      additionalDirs: session.additionalDirs,
      profileDir: this.paths.profileDir(session.profileId),
      enabledPlugins: plugins,
      includeDefaultCustomizations: profile.includeDefaultCustomizations,
      hostGeminiDir: this.paths.hostGeminiDir,
      acpEvents: events,
    });
  }

  async sendPrompt(
    sessionId: string,
    input: {
      text: string;
      images?: PromptImage[];
      wait?: boolean;
      timeoutMs?: number;
      cancelOnDisconnect?: boolean;
      signal?: AbortSignal;
    },
  ): Promise<{ turnId: string } | PromptSyncResult> {
    const session = this.sessions.getSession(sessionId);
    if (
      session.status === 'running' ||
      session.status === 'waiting_approval' ||
      this.activeTurns.has(sessionId) ||
      this.startingPrompts.has(sessionId)
    ) {
      throw new AppError('CONFLICT', `Session "${sessionId}" is already running a turn`);
    }

    const defaultWorkspaceTitle = path.basename(session.workspacePath) || session.workspacePath;
    const hasPriorUserMessage = this.sessions
      .listEvents(sessionId)
      .some((ev) => ev.eventType === 'user_message');
    const autoTitle =
      !hasPriorUserMessage && session.title === defaultWorkspaceTitle
        ? deriveSessionTitleFromPrompt(input.text, input.images)
        : null;

    this.startingPrompts.add(sessionId);
    let client: AcpClient;
    let acpSessionId: string;
    try {
      acpSessionId = await this.ensureSessionLoaded(session);
      client = await this.acp.getClient(session.profileId);
      this.publishProfileStatus(session.profileId);
    } finally {
      this.startingPrompts.delete(sessionId);
    }

    const turnId = crypto.randomUUID();
    let resolveDone!: (result: PromptSyncResult) => void;
    const donePromise = new Promise<PromptSyncResult>((resolve) => {
      resolveDone = resolve;
    });

    const turn: ActiveTurn = {
      turnId,
      sessionId,
      acpSessionId,
      profileId: session.profileId,
      finalText: '',
      toolCalls: [],
      approvals: [],
      cancelled: false,
      processExited: false,
      settled: false,
      donePromise,
      resolveDone,
    };

    this.activeTurns.set(sessionId, turn);
    this.sessions.updateSession(sessionId, {
      status: 'running',
      ...(autoTitle ? { title: autoTitle } : {}),
    });

    const sanitizedImages =
      input.images && input.images.length > 0
        ? input.images.map((img) => ({
            mimeType: img.mimeType,
            data: img.data,
            ...(img.name ? { name: img.name } : {}),
          }))
        : undefined;

    const userEvent = this.sessions.appendEvent(sessionId, 'user_message', {
      turnId,
      text: input.text,
      ...(autoTitle ? { sessionTitle: autoTitle } : {}),
      ...(sanitizedImages ? { images: sanitizedImages } : {}),
    });
    this.events.publish({ type: 'session_event', event: userEvent });

    let outboundText = input.text;
    const binding = this.sessions.getSessionRuntimeBinding(sessionId);
    const hasCrossProfileHistory = Object.keys(binding.profileAcpSessions).length > 1;
    if (hasCrossProfileHistory) {
      const lastSyncedSeq = binding.profileSyncedSeq[session.profileId] ?? 0;
      const unsyncedEvents = this.sessions
        .listEvents(sessionId, { afterSeq: lastSyncedSeq })
        .filter((e) => e.seq < userEvent.seq);
      const priorContext = formatPriorContext(unsyncedEvents);
      if (priorContext) {
        outboundText = input.text
          ? `${priorContext}\n\n${input.text}`
          : priorContext;
      }
    }

    void this.runTurn(turn, client, outboundText, sanitizedImages);

    if (input.wait !== true) {
      return { turnId };
    }

    const rawTimeout = input.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
    const timeoutMs = Math.min(Math.max(rawTimeout, 1), MAX_WAIT_TIMEOUT_MS);

    return new Promise<PromptSyncResult>((resolve) => {
      let finished = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const onAbort = input.signal
        ? () => {
            if (input.cancelOnDisconnect === true) {
              void this.cancelSession(sessionId).catch(() => undefined);
            }
          }
        : undefined;

      const cleanup = () => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        if (input.signal && onAbort) {
          input.signal.removeEventListener('abort', onAbort);
        }
      };

      if (input.signal && onAbort) {
        if (input.signal.aborted) {
          onAbort();
        } else {
          input.signal.addEventListener('abort', onAbort, { once: true });
        }
      }

      timer = setTimeout(() => {
        if (finished) return;
        finished = true;
        cleanup();
        const pendingApprovals = this.tryGetSession(sessionId)
          ? this.sessions.listApprovals({ sessionId, status: 'pending' })
          : [];
        resolve({
          turnId: turn.turnId,
          sessionId,
          status: 'running',
          timedOut: true,
          finalText: turn.finalText,
          ...(turn.usage !== undefined ? { usage: turn.usage } : {}),
          toolCalls: [...turn.toolCalls],
          approvals: [...turn.approvals],
          pendingApprovals,
        });
      }, timeoutMs);

      void turn.donePromise.then((res) => {
        if (finished) return;
        finished = true;
        cleanup();
        resolve(res);
      });
    });
  }

  private async runTurn(
    turn: ActiveTurn,
    client: AcpClient,
    text: string,
    images?: PromptImage[],
  ): Promise<void> {
    let resultToFinish: PromptSyncResult | undefined;
    try {
      const promptRes = await client.sessionPrompt({
        sessionId: turn.acpSessionId,
        text,
        ...(images && images.length > 0 ? { images } : {}),
      });
      const mergedUsage = promptRes.usage ?? turn.usage;

      if (turn.cancelled) {
        resultToFinish = {
          turnId: turn.turnId,
          sessionId: turn.sessionId,
          status: 'cancelled',
          stopReason: promptRes.stopReason ?? 'cancelled',
          finalText: turn.finalText,
          ...(mergedUsage !== undefined ? { usage: mergedUsage } : {}),
          toolCalls: [...turn.toolCalls],
          approvals: [...turn.approvals],
        };
      } else {
        const current = this.tryGetSession(turn.sessionId);
        if (current && (current.status === 'running' || current.status === 'waiting_approval')) {
          const completedEvent = this.sessions.appendEvent(turn.sessionId, 'turn_completed', {
            turnId: turn.turnId,
            stopReason: promptRes.stopReason,
            ...(mergedUsage !== undefined ? { usage: mergedUsage } : {}),
          });
          this.events.publish({ type: 'session_event', event: completedEvent });
          this.sessions.updateSession(turn.sessionId, { status: 'idle' });
          try {
            const binding = this.sessions.getSessionRuntimeBinding(turn.sessionId);
            binding.profileSyncedSeq[turn.profileId] = completedEvent.seq;
            this.sessions.updateSessionRuntimeBinding(turn.sessionId, binding);
          } catch {
            // Ignore if session was deleted concurrently
          }
        }

        resultToFinish = {
          turnId: turn.turnId,
          sessionId: turn.sessionId,
          status: 'completed',
          stopReason: promptRes.stopReason,
          finalText: turn.finalText,
          ...(mergedUsage !== undefined ? { usage: mergedUsage } : {}),
          toolCalls: [...turn.toolCalls],
          approvals: [...turn.approvals],
        };
      }
    } catch (err) {
      if (turn.cancelled) {
        resultToFinish = {
          turnId: turn.turnId,
          sessionId: turn.sessionId,
          status: 'cancelled',
          stopReason: 'cancelled',
          finalText: turn.finalText,
          ...(turn.usage !== undefined ? { usage: turn.usage } : {}),
          toolCalls: [...turn.toolCalls],
          approvals: [...turn.approvals],
        };
      } else {
        const message = err instanceof Error ? err.message : String(err);
        if (!turn.processExited) {
          const current = this.tryGetSession(turn.sessionId);
          if (current && current.status !== 'closed') {
            if (current.status !== 'error') {
              this.sessions.updateSession(turn.sessionId, { status: 'error' });
            }
            const errEvent = this.sessions.appendEvent(turn.sessionId, 'runtime_error', {
              turnId: turn.turnId,
              message,
            });
            this.events.publish({ type: 'session_event', event: errEvent });
          }
        }

        resultToFinish = {
          turnId: turn.turnId,
          sessionId: turn.sessionId,
          status: 'error',
          finalText: turn.finalText,
          ...(turn.usage !== undefined ? { usage: turn.usage } : {}),
          toolCalls: [...turn.toolCalls],
          approvals: [...turn.approvals],
          error: message,
        };
      }
    } finally {
      if (this.activeTurns.get(turn.sessionId) === turn) {
        this.activeTurns.delete(turn.sessionId);
      }
      if (!this.closed) {
        await this.acp.onTurnSettled(turn.profileId).catch(() => undefined);
        this.publishProfileStatus(turn.profileId);
      }
      if (resultToFinish) {
        this.finishTurn(turn, resultToFinish);
      }
    }
  }

  async cancelSession(sessionId: string): Promise<void> {
    const session = this.sessions.getSession(sessionId);
    const turn = this.activeTurns.get(sessionId);
    if (turn) {
      turn.cancelled = true;
    }

    const loadedEntry = this.loadedSessions.get(sessionId);
    if (
      loadedEntry &&
      loadedEntry.profileId === session.profileId &&
      this.acp.getRuntimeStatus(session.profileId) !== 'stopped'
    ) {
      try {
        const client = await this.acp.getClient(session.profileId);
        client.sessionCancel(loadedEntry.acpSessionId);
      } catch {
        // Ignore if runtime exited concurrently
      }
    }

    this.approvals.cancelPendingForSession(sessionId, 'cancelled');

    const latest = this.tryGetSession(sessionId);
    if (latest && (latest.status === 'running' || latest.status === 'waiting_approval')) {
      const completedEvent = this.sessions.appendEvent(sessionId, 'turn_completed', {
        ...(turn ? { turnId: turn.turnId } : {}),
        stopReason: 'cancelled',
      });
      this.events.publish({ type: 'session_event', event: completedEvent });
      this.sessions.updateSession(sessionId, { status: 'idle' });
    }

    if (turn && !turn.settled) {
      this.finishTurn(turn, {
        turnId: turn.turnId,
        sessionId,
        status: 'cancelled',
        stopReason: 'cancelled',
        finalText: turn.finalText,
        ...(turn.usage !== undefined ? { usage: turn.usage } : {}),
        toolCalls: [...turn.toolCalls],
        approvals: [...turn.approvals],
      });
    }

    await this.acp.onTurnSettled(session.profileId).catch(() => undefined);
    this.publishProfileStatus(session.profileId);
  }

  async closeSession(sessionId: string, opts?: { force?: boolean }): Promise<SessionRecord> {
    const session = this.sessions.getSession(sessionId);
    const isBusy =
      session.status === 'running' ||
      session.status === 'waiting_approval' ||
      this.activeTurns.has(sessionId);

    if (isBusy) {
      if (!opts?.force) {
        throw new AppError(
          'CONFLICT',
          `Session "${sessionId}" is active; pass force=true or cancel before closing`,
        );
      }
      await this.cancelSession(sessionId);
    }

    const loadedEntry = this.loadedSessions.get(sessionId);
    if (
      loadedEntry &&
      loadedEntry.profileId === session.profileId &&
      this.acp.getRuntimeStatus(session.profileId) !== 'stopped'
    ) {
      try {
        const client = await this.acp.getClient(session.profileId);
        await client.sessionClose(loadedEntry.acpSessionId);
      } catch {
        // Ignore close RPC failures during soft close
      }
    }

    if (loadedEntry) {
      this.loadedSessions.delete(sessionId);
      this.acpToWorkbenchSession.delete(loadedEntry.acpSessionId);
    }
    return this.sessions.updateSession(sessionId, { status: 'closed' });
  }

  async deleteSession(sessionId: string, opts?: { force?: boolean }): Promise<void> {
    const session = this.sessions.getSession(sessionId);
    const isBusy =
      session.status === 'running' ||
      session.status === 'waiting_approval' ||
      this.activeTurns.has(sessionId);

    if (isBusy) {
      if (!opts?.force) {
        throw new AppError(
          'CONFLICT',
          `Session "${sessionId}" is active; pass force=true or cancel before deleting`,
        );
      }
      await this.cancelSession(sessionId);
    }

    const loadedEntry = this.loadedSessions.get(sessionId);
    if (
      loadedEntry &&
      loadedEntry.profileId === session.profileId &&
      this.acp.getRuntimeStatus(session.profileId) !== 'stopped'
    ) {
      try {
        const client = await this.acp.getClient(session.profileId);
        await client.sessionClose(loadedEntry.acpSessionId);
      } catch {
        // Ignore close RPC failures during delete
      }
    }

    if (loadedEntry) {
      this.loadedSessions.delete(sessionId);
      this.acpToWorkbenchSession.delete(loadedEntry.acpSessionId);
    }
    this.sessions.deleteSession(sessionId);
  }

  resolveApproval(approvalId: string, optionId: string): ApprovalRecord {
    const updated = this.approvals.resolve(approvalId, optionId);
    const session = this.tryGetSession(updated.sessionId);
    if (
      session &&
      session.status === 'waiting_approval' &&
      this.sessions.listApprovals({ sessionId: session.id, status: 'pending' }).length === 0
    ) {
      this.sessions.updateSession(session.id, { status: 'running' });
    }
    return updated;
  }

  async shutdown(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;

    for (const turn of [...this.activeTurns.values()]) {
      turn.cancelled = true;
      this.approvals.cancelPendingForSession(turn.sessionId, 'system');
      this.finishTurn(turn, {
        turnId: turn.turnId,
        sessionId: turn.sessionId,
        status: 'cancelled',
        stopReason: 'cancelled',
        finalText: turn.finalText,
        ...(turn.usage !== undefined ? { usage: turn.usage } : {}),
        toolCalls: [...turn.toolCalls],
        approvals: [...turn.approvals],
      });
    }

    await this.acp.shutdownAll();
    this.loadedSessions.clear();
    this.acpToWorkbenchSession.clear();
    this.sessions.close();
  }
}
