import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue, type SQLOutputValue } from 'node:sqlite';
import {
  AppError,
  type ApprovalOption,
  type ApprovalPolicy,
  type ApprovalRecord,
  type ApprovalStatus,
  type NormalizedSessionEvent,
  type SessionEventType,
  type SessionRecord,
  type SessionSource,
  type SessionStatus,
  type ThoughtLevel,
} from '@anything-agy/protocol';

export interface SessionRuntimeBinding {
  acpSessionId: string | null;
  profileAcpSessions: Record<string, string>;
  profileSyncedSeq: Record<string, number>;
}

type SqlRow = Record<string, SQLOutputValue>;

function rowToSession(row: SqlRow): SessionRecord {
  const rec: SessionRecord = {
    id: String(row.id),
    profileId: String(row.profile_id),
    workspacePath: String(row.workspace_path),
    additionalDirs: JSON.parse(String(row.additional_dirs_json)) as string[],
    title: String(row.title),
    approvalPolicy: String(row.approval_policy) as ApprovalPolicy,
    status: String(row.status) as SessionStatus,
    source: String(row.source) as 'web' | 'api',
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };

  if (row.model_id !== null && row.model_id !== undefined) {
    rec.modelId = String(row.model_id);
  }
  if (row.thought_level !== null && row.thought_level !== undefined) {
    rec.thoughtLevel = String(row.thought_level) as ThoughtLevel;
  }
  if (row.mode !== null && row.mode !== undefined) {
    rec.mode = String(row.mode);
  }

  return rec;
}

function rowToEvent(row: SqlRow): NormalizedSessionEvent {
  return {
    seq: Number(row.seq),
    sessionId: String(row.session_id),
    eventType: String(row.event_type) as SessionEventType,
    payload: JSON.parse(String(row.payload_json)) as Record<string, unknown>,
    createdAt: String(row.created_at),
  };
}

function rowToApproval(row: SqlRow): ApprovalRecord {
  const rec: ApprovalRecord = {
    id: String(row.id),
    sessionId: String(row.session_id),
    profileId: String(row.profile_id),
    rpcRequestId: JSON.parse(String(row.rpc_request_id)) as string | number,
    toolName: String(row.tool_name),
    toolTitle: String(row.tool_title),
    toolKind: String(row.tool_kind),
    rawInput: JSON.parse(String(row.raw_input_json)) as unknown,
    options: JSON.parse(String(row.options_json)) as ApprovalOption[],
    status: String(row.status) as ApprovalStatus,
    createdAt: String(row.created_at),
  };

  if (row.selected_option_id !== null && row.selected_option_id !== undefined) {
    rec.selectedOptionId = String(row.selected_option_id);
  }
  if (row.resolved_by !== null && row.resolved_by !== undefined) {
    rec.resolvedBy = String(row.resolved_by) as NonNullable<ApprovalRecord['resolvedBy']>;
  }
  if (row.resolved_at !== null && row.resolved_at !== undefined) {
    rec.resolvedAt = String(row.resolved_at);
  }

  return rec;
}

/**
 * SQLite-backed store for session metadata, normalized session events, and approval audit records.
 * Never stores profile configuration copies.
 */
export class SessionStore {
  private readonly db: DatabaseSync;
  private closed = false;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }

    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA foreign_keys = ON;');
    if (dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL;');
    }

    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        profile_id TEXT NOT NULL,
        workspace_path TEXT NOT NULL,
        additional_dirs_json TEXT NOT NULL,
        title TEXT NOT NULL,
        model_id TEXT,
        thought_level TEXT,
        mode TEXT,
        approval_policy TEXT NOT NULL,
        status TEXT NOT NULL,
        source TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_sessions_profile_updated
        ON sessions(profile_id, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_sessions_status
        ON sessions(status);

      CREATE TABLE IF NOT EXISTS session_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_session_events_session_seq
        ON session_events(session_id, seq);

      CREATE TABLE IF NOT EXISTS approvals (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        profile_id TEXT NOT NULL,
        rpc_request_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        tool_title TEXT NOT NULL,
        tool_kind TEXT NOT NULL,
        raw_input_json TEXT NOT NULL,
        options_json TEXT NOT NULL,
        status TEXT NOT NULL,
        selected_option_id TEXT,
        resolved_by TEXT,
        created_at TEXT NOT NULL,
        resolved_at TEXT,
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_approvals_session_status
        ON approvals(session_id, status);
      CREATE INDEX IF NOT EXISTS idx_approvals_profile_status
        ON approvals(profile_id, status);
      CREATE INDEX IF NOT EXISTS idx_approvals_status_created
        ON approvals(status, created_at);
    `);
    this.ensureRuntimeBindingColumns();
  }

  private ensureRuntimeBindingColumns(): void {
    const cols = this.db.prepare('PRAGMA table_info(sessions)').all();
    const names = new Set(cols.map((c) => String(c.name)));
    if (!names.has('acp_session_id')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN acp_session_id TEXT');
    }
    if (!names.has('profile_acp_sessions_json')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN profile_acp_sessions_json TEXT');
    }
    if (!names.has('profile_synced_seq_json')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN profile_synced_seq_json TEXT');
    }
  }

  close(): void {
    if (!this.closed) {
      this.db.close();
      this.closed = true;
    }
  }

  createSession(rec: Omit<SessionRecord, 'createdAt' | 'updatedAt'>): SessionRecord {
    const existing = this.db.prepare('SELECT id FROM sessions WHERE id = ?').get(rec.id);
    if (existing) {
      throw new AppError('CONFLICT', `Session already exists: ${rec.id}`);
    }

    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO sessions (
          id, profile_id, workspace_path, additional_dirs_json, title,
          model_id, thought_level, mode, approval_policy, status, source,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        rec.id,
        rec.profileId,
        rec.workspacePath,
        JSON.stringify(rec.additionalDirs),
        rec.title,
        rec.modelId ?? null,
        rec.thoughtLevel ?? null,
        rec.mode ?? null,
        rec.approvalPolicy,
        rec.status,
        rec.source,
        now,
        now,
      );

    return this.getSession(rec.id);
  }

  getSession(sessionId: string): SessionRecord {
    const row = this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId);
    if (!row) {
      throw new AppError('NOT_FOUND', `Session not found: ${sessionId}`);
    }
    return rowToSession(row);
  }

  listSessions(filter?: {
    profileId?: string;
    status?: SessionStatus;
    source?: SessionSource;
  }): SessionRecord[] {
    const clauses: string[] = [];
    const params: SQLInputValue[] = [];

    if (filter?.profileId !== undefined) {
      clauses.push('profile_id = ?');
      params.push(filter.profileId);
    }
    if (filter?.status !== undefined) {
      clauses.push('status = ?');
      params.push(filter.status);
    }
    if (filter?.source !== undefined) {
      clauses.push('source = ?');
      params.push(filter.source);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`SELECT * FROM sessions ${where} ORDER BY updated_at DESC, rowid DESC`)
      .all(...params);

    return rows.map(rowToSession);
  }

  updateSession(
    sessionId: string,
    patch: Partial<
      Pick<SessionRecord, 'profileId' | 'approvalPolicy' | 'title' | 'modelId' | 'thoughtLevel' | 'mode' | 'status'>
    >,
  ): SessionRecord {
    this.getSession(sessionId);
    const now = new Date().toISOString();
    const sets: string[] = [];
    const params: SQLInputValue[] = [];

    if (patch.profileId !== undefined) {
      sets.push('profile_id = ?');
      params.push(patch.profileId);
    }
    if (patch.approvalPolicy !== undefined) {
      sets.push('approval_policy = ?');
      params.push(patch.approvalPolicy);
    }
    if (patch.title !== undefined) {
      sets.push('title = ?');
      params.push(patch.title);
    }
    if (patch.modelId !== undefined) {
      sets.push('model_id = ?');
      params.push(patch.modelId);
    }
    if (patch.thoughtLevel !== undefined) {
      sets.push('thought_level = ?');
      params.push(patch.thoughtLevel);
    }
    if (patch.mode !== undefined) {
      sets.push('mode = ?');
      params.push(patch.mode);
    }
    if (patch.status !== undefined) {
      sets.push('status = ?');
      params.push(patch.status);
    }

    sets.push('updated_at = ?');
    params.push(now, sessionId);

    this.db.prepare(`UPDATE sessions SET ${sets.join(', ')} WHERE id = ?`).run(...params);
    return this.getSession(sessionId);
  }

  getSessionRuntimeBinding(sessionId: string): SessionRuntimeBinding {
    const row = this.db
      .prepare(
        'SELECT id, profile_id, acp_session_id, profile_acp_sessions_json, profile_synced_seq_json FROM sessions WHERE id = ?',
      )
      .get(sessionId);
    if (!row) {
      throw new AppError('NOT_FOUND', `Session not found: ${sessionId}`);
    }

    const rowId = String(row.id);
    const profileId = String(row.profile_id);
    let profileAcpSessions: Record<string, string> = {};
    if (typeof row.profile_acp_sessions_json === 'string' && row.profile_acp_sessions_json) {
      try {
        const parsed = JSON.parse(row.profile_acp_sessions_json) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          profileAcpSessions = parsed as Record<string, string>;
        }
      } catch {
        profileAcpSessions = {};
      }
    }

    let profileSyncedSeq: Record<string, number> = {};
    if (typeof row.profile_synced_seq_json === 'string' && row.profile_synced_seq_json) {
      try {
        const parsed = JSON.parse(row.profile_synced_seq_json) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          profileSyncedSeq = parsed as Record<string, number>;
        }
      } catch {
        profileSyncedSeq = {};
      }
    }

    let acpSessionId: string | null;
    if (row.acp_session_id === null || row.acp_session_id === undefined) {
      acpSessionId = rowId;
      if (!profileAcpSessions[profileId]) {
        profileAcpSessions[profileId] = rowId;
      }
    } else {
      const raw = String(row.acp_session_id);
      acpSessionId = raw.length > 0 ? raw : null;
    }

    return { acpSessionId, profileAcpSessions, profileSyncedSeq };
  }

  updateSessionRuntimeBinding(sessionId: string, binding: SessionRuntimeBinding): void {
    this.getSession(sessionId);
    this.db
      .prepare(
        'UPDATE sessions SET acp_session_id = ?, profile_acp_sessions_json = ?, profile_synced_seq_json = ? WHERE id = ?',
      )
      .run(
        binding.acpSessionId ?? '',
        JSON.stringify(binding.profileAcpSessions),
        JSON.stringify(binding.profileSyncedSeq),
        sessionId,
      );
  }

  findSessionIdByAcpSessionId(acpSessionId: string): string | undefined {
    const row = this.db
      .prepare('SELECT id FROM sessions WHERE acp_session_id = ? OR id = ? LIMIT 1')
      .get(acpSessionId, acpSessionId);
    return row ? String(row.id) : undefined;
  }

  deleteSession(sessionId: string): void {
    this.db.prepare('DELETE FROM sessions WHERE id = ?').run(sessionId);
  }

  deleteSessionsByProfile(profileId: string): void {
    this.db.prepare('DELETE FROM sessions WHERE profile_id = ?').run(profileId);
  }

  appendEvent(
    sessionId: string,
    eventType: SessionEventType,
    payload: Record<string, unknown>,
  ): NormalizedSessionEvent {
    const now = new Date().toISOString();
    const result = this.db
      .prepare(
        `INSERT INTO session_events (session_id, event_type, payload_json, created_at)
         VALUES (?, ?, ?, ?)`,
      )
      .run(sessionId, eventType, JSON.stringify(payload), now);

    return {
      seq: Number(result.lastInsertRowid),
      sessionId,
      eventType,
      payload,
      createdAt: now,
    };
  }

  listEvents(
    sessionId: string,
    opts?: { afterSeq?: number; limit?: number },
  ): NormalizedSessionEvent[] {
    const clauses: string[] = ['session_id = ?'];
    const params: SQLInputValue[] = [sessionId];

    if (opts?.afterSeq !== undefined) {
      clauses.push('seq > ?');
      params.push(opts.afterSeq);
    }

    let sql = `SELECT seq, session_id, event_type, payload_json, created_at
      FROM session_events
      WHERE ${clauses.join(' AND ')}
      ORDER BY seq ASC`;

    if (opts?.limit !== undefined) {
      sql += ' LIMIT ?';
      params.push(opts.limit);
    }

    const rows = this.db.prepare(sql).all(...params);
    return rows.map(rowToEvent);
  }

  recoverOrphanedStates(): { recoveredSessions: string[]; cancelledApprovals: number } {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const now = new Date().toISOString();
      const activeRows = this.db
        .prepare("SELECT id FROM sessions WHERE status IN ('running', 'waiting_approval')")
        .all();
      const recoveredSessions = activeRows.map((row) => String(row.id));

      if (recoveredSessions.length > 0) {
        this.db
          .prepare(
            "UPDATE sessions SET status = 'error', updated_at = ? WHERE status IN ('running', 'waiting_approval')",
          )
          .run(now);

        for (const sessionId of recoveredSessions) {
          this.appendEvent(sessionId, 'runtime_error', {
            message: 'Daemon restarted while session was active',
            recovered: true,
          });
        }
      }

      const approvalResult = this.db
        .prepare(
          "UPDATE approvals SET status = 'cancelled', resolved_by = 'system', resolved_at = ? WHERE status = 'pending'",
        )
        .run(now);

      this.db.exec('COMMIT');
      return {
        recoveredSessions,
        cancelledApprovals: Number(approvalResult.changes),
      };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  createApproval(input: Omit<ApprovalRecord, 'status' | 'createdAt'>): ApprovalRecord {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO approvals (
          id, session_id, profile_id, rpc_request_id, tool_name, tool_title, tool_kind,
          raw_input_json, options_json, status, selected_option_id, resolved_by,
          created_at, resolved_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.sessionId,
        input.profileId,
        JSON.stringify(input.rpcRequestId),
        input.toolName,
        input.toolTitle,
        input.toolKind,
        JSON.stringify(input.rawInput ?? null),
        JSON.stringify(input.options),
        input.selectedOptionId ?? null,
        input.resolvedBy ?? null,
        now,
        input.resolvedAt ?? null,
      );

    return this.getApproval(input.id);
  }

  getApproval(approvalId: string): ApprovalRecord {
    const row = this.db.prepare('SELECT * FROM approvals WHERE id = ?').get(approvalId);
    if (!row) {
      throw new AppError('NOT_FOUND', `Approval not found: ${approvalId}`);
    }
    return rowToApproval(row);
  }

  listApprovals(filter?: {
    status?: ApprovalStatus;
    sessionId?: string;
    profileId?: string;
  }): ApprovalRecord[] {
    const clauses: string[] = [];
    const params: SQLInputValue[] = [];

    if (filter?.status !== undefined) {
      clauses.push('status = ?');
      params.push(filter.status);
    }
    if (filter?.sessionId !== undefined) {
      clauses.push('session_id = ?');
      params.push(filter.sessionId);
    }
    if (filter?.profileId !== undefined) {
      clauses.push('profile_id = ?');
      params.push(filter.profileId);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`SELECT * FROM approvals ${where} ORDER BY created_at ASC, rowid ASC`)
      .all(...params);

    return rows.map(rowToApproval);
  }

  resolveApprovalRow(
    approvalId: string,
    patch: {
      status: Exclude<ApprovalStatus, 'pending'>;
      selectedOptionId?: string;
      resolvedBy: 'user' | 'policy' | 'timeout' | 'system';
    },
  ): ApprovalRecord {
    const existing = this.getApproval(approvalId);
    const resolvedAt = new Date().toISOString();

    const result = this.db
      .prepare(
        `UPDATE approvals
         SET status = ?, selected_option_id = ?, resolved_by = ?, resolved_at = ?
         WHERE id = ? AND status = 'pending'`,
      )
      .run(
        patch.status,
        patch.selectedOptionId ?? null,
        patch.resolvedBy,
        resolvedAt,
        approvalId,
      );

    if (Number(result.changes) !== 1) {
      throw new AppError('CONFLICT', `Approval already resolved: ${approvalId}`, {
        status: existing.status,
      });
    }

    return this.getApproval(approvalId);
  }
}
