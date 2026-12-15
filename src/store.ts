import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  ChatSettings,
  CodexApproval,
  CodexSandbox,
  CodexSpeed,
  ContextUsage,
  DefaultExecutor,
  DiffFile,
  DispatchRecord,
  Executor,
  GlobalDefaults,
  ModelPolicy,
  PendingQuestion,
  PlanStep,
  TaskMode,
  TaskStatus,
  TimelineEvent,
  TokenUsage,
  WorkspaceKind,
  WorkspaceMode,
} from './types.js';

export function resolveDataDir(): string {
  const fromEnv = process.env.AGENT_SUPERVISOR_DATA_DIR?.trim();
  const dir = fromEnv || path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'agent-supervisor');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export const DEFAULT_GLOBAL_SETTINGS: GlobalDefaults = {
  executor: 'ask',
  workspaceMode: 'auto',
  codexPolicy: 'inherit',
  codexModel: '',
  codexEffort: '',
  codexSpeed: 'inherit',
  codexSandbox: 'inherit',
  codexApproval: 'inherit',
  opencodePolicy: 'inherit',
  opencodeModel: '',
  opencodeVariant: '',
  opencodeAgent: '',
};

function safeJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export class SupervisorStore {
  readonly dataDir: string;
  readonly dbPath: string;
  private db: DatabaseSync;
  private closed = false;

  constructor(dataDir?: string) {
    this.dataDir = dataDir || resolveDataDir();
    fs.mkdirSync(this.dataDir, { recursive: true });
    this.dbPath = path.join(this.dataDir, 'supervisor.sqlite');
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS global_defaults (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        data_json TEXT NOT NULL,
        updated_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS chat_settings (
        conversation_id TEXT PRIMARY KEY,
        data_json TEXT NOT NULL,
        updated_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS dispatches (
        dispatch_id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        parent_dispatch_id TEXT NOT NULL DEFAULT '',
        executor TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL,
        mode TEXT NOT NULL DEFAULT 'write',
        prompt TEXT NOT NULL,
        title TEXT NOT NULL,
        source_cwd TEXT NOT NULL DEFAULT '',
        workdir TEXT NOT NULL DEFAULT '',
        workspace_kind TEXT NOT NULL DEFAULT 'in-place',
        workspace_mode_requested TEXT NOT NULL DEFAULT '',
        base_commit TEXT NOT NULL DEFAULT '',
        model TEXT NOT NULL DEFAULT '',
        effort TEXT NOT NULL DEFAULT '',
        codex_speed TEXT NOT NULL DEFAULT 'inherit',
        codex_sandbox TEXT NOT NULL DEFAULT 'inherit',
        codex_approval TEXT NOT NULL DEFAULT 'inherit',
        opencode_agent TEXT NOT NULL DEFAULT '',
        native_session_id TEXT NOT NULL DEFAULT '',
        native_turn_id TEXT NOT NULL DEFAULT '',
        events_json TEXT NOT NULL DEFAULT '[]',
        plan_json TEXT NOT NULL DEFAULT '[]',
        diffs_json TEXT NOT NULL DEFAULT '[]',
        context_json TEXT NOT NULL DEFAULT 'null',
        tokens_json TEXT NOT NULL DEFAULT 'null',
        final_message TEXT NOT NULL DEFAULT '',
        error TEXT NOT NULL DEFAULT '',
        compacting_state TEXT NOT NULL DEFAULT 'idle',
        compacting_error TEXT NOT NULL DEFAULT '',
        created_ms INTEGER NOT NULL,
        started_ms INTEGER,
        ended_ms INTEGER,
        updated_ms INTEGER NOT NULL,
        revision INTEGER NOT NULL DEFAULT 1,
        notify_parent INTEGER NOT NULL DEFAULT 1
      );

      CREATE INDEX IF NOT EXISTS idx_dispatches_conv ON dispatches(conversation_id, created_ms DESC);
      CREATE INDEX IF NOT EXISTS idx_dispatches_updated ON dispatches(updated_ms DESC);
      CREATE INDEX IF NOT EXISTS idx_dispatches_session ON dispatches(executor, native_session_id);

      CREATE TABLE IF NOT EXISTS questions (
        question_id TEXT PRIMARY KEY,
        dispatch_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        executor TEXT NOT NULL,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        prompt TEXT NOT NULL,
        details_json TEXT NOT NULL DEFAULT '{}',
        options_json TEXT NOT NULL DEFAULT '[]',
        allow_free_text INTEGER NOT NULL DEFAULT 1,
        native_request_id TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'open',
        answer_summary TEXT NOT NULL DEFAULT '',
        created_ms INTEGER NOT NULL,
        answered_ms INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_questions_conv ON questions(conversation_id, status, created_ms ASC);
      CREATE INDEX IF NOT EXISTS idx_questions_dispatch ON questions(dispatch_id, status);

      CREATE TABLE IF NOT EXISTS kv (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS notifications (
        id TEXT PRIMARY KEY,
        dispatch_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        message TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        attempted_ms INTEGER NOT NULL DEFAULT 0,
        retry_count INTEGER NOT NULL DEFAULT 0,
        last_error TEXT NOT NULL DEFAULT '',
        created_ms INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_notifications_pending ON notifications(status, created_ms ASC);

      CREATE TABLE IF NOT EXISTS notifier_listener (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        port INTEGER NOT NULL,
        pid INTEGER NOT NULL,
        updated_ms INTEGER NOT NULL
      );
    `);

    // Safe idempotent column migrations for existing databases
    const safeAlter = (sql: string) => {
      try {
        this.db.exec(sql);
      } catch {
        // column already exists
      }
    };
    safeAlter("ALTER TABLE questions ADD COLUMN fields_json TEXT NOT NULL DEFAULT '[]'");
    safeAlter('ALTER TABLE notifications ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 0');
    safeAlter("ALTER TABLE notifications ADD COLUMN last_error TEXT NOT NULL DEFAULT ''");
    safeAlter('ALTER TABLE dispatches ADD COLUMN notify_parent INTEGER NOT NULL DEFAULT 1');
    safeAlter("ALTER TABLE dispatches ADD COLUMN plan_json TEXT NOT NULL DEFAULT '[]'");

    const row = this.db.prepare('SELECT id FROM global_defaults WHERE id = 1').get();
    if (!row) {
      this.db
        .prepare('INSERT INTO global_defaults (id, data_json, updated_ms) VALUES (1, ?, ?)')
        .run(JSON.stringify(DEFAULT_GLOBAL_SETTINGS), Date.now());
    }
  }

  getGlobalDefaults(): GlobalDefaults {
    const row = this.db.prepare('SELECT data_json FROM global_defaults WHERE id = 1').get() as
      | { data_json: string }
      | undefined;
    return { ...DEFAULT_GLOBAL_SETTINGS, ...safeJson<Partial<GlobalDefaults>>(row?.data_json, {}) };
  }

  saveGlobalDefaults(patch: Partial<GlobalDefaults>): GlobalDefaults {
    const next: GlobalDefaults = { ...this.getGlobalDefaults(), ...patch };
    this.db
      .prepare('UPDATE global_defaults SET data_json = ?, updated_ms = ? WHERE id = 1')
      .run(JSON.stringify(next), Date.now());
    return next;
  }

  getChatSettings(conversationId: string): ChatSettings {
    const cid = conversationId || '_global';
    const row = this.db
      .prepare('SELECT data_json, updated_ms FROM chat_settings WHERE conversation_id = ?')
      .get(cid) as { data_json: string; updated_ms: number } | undefined;
    if (row) {
      const parsed = safeJson<Partial<ChatSettings>>(row.data_json, {});
      return {
        ...DEFAULT_GLOBAL_SETTINGS,
        ...parsed,
        conversationId: cid,
        updatedMs: row.updated_ms,
      };
    }
    const defaultsRow = this.db.prepare('SELECT data_json, updated_ms FROM global_defaults WHERE id = 1').get() as
      | { data_json: string; updated_ms: number }
      | undefined;
    const defaults = { ...DEFAULT_GLOBAL_SETTINGS, ...safeJson<Partial<GlobalDefaults>>(defaultsRow?.data_json, {}) };
    return {
      ...defaults,
      conversationId: cid,
      updatedMs: Number(defaultsRow?.updated_ms || 0),
    };
  }

  saveChatSettings(conversationId: string, patch: Partial<Omit<ChatSettings, 'conversationId' | 'updatedMs'>>): ChatSettings {
    const cid = conversationId || '_global';
    const current = this.getChatSettings(cid);
    const now = Date.now();
    const next: ChatSettings = {
      ...current,
      ...patch,
      conversationId: cid,
      updatedMs: now,
    };
    this.db
      .prepare(
        `INSERT INTO chat_settings (conversation_id, data_json, updated_ms)
         VALUES (?, ?, ?)
         ON CONFLICT(conversation_id) DO UPDATE SET data_json = excluded.data_json, updated_ms = excluded.updated_ms`,
      )
      .run(cid, JSON.stringify(next), now);
    // Keep global_defaults in sync when editing from the global panel (_global)
    // so newly opened conversations inherit the user's latest bottom-bar selections.
    if (cid === '_global') {
      const { conversationId: _c, updatedMs: _u, ...globalPatch } = next;
      this.saveGlobalDefaults(globalPatch);
    }
    return next;
  }

  private mapDispatchRow(row: Record<string, unknown>): DispatchRecord {
    return {
      dispatchId: String(row.dispatch_id),
      conversationId: String(row.conversation_id),
      parentDispatchId: String(row.parent_dispatch_id || ''),
      executor: (row.executor as Executor | '') || '',
      status: row.status as TaskStatus,
      mode: (row.mode as TaskMode) || 'write',
      prompt: String(row.prompt || ''),
      title: String(row.title || ''),
      sourceCwd: String(row.source_cwd || ''),
      workdir: String(row.workdir || ''),
      workspaceKind: (row.workspace_kind as WorkspaceKind) || 'in-place',
      workspaceModeRequested: (row.workspace_mode_requested as WorkspaceMode | '') || '',
      baseCommit: String(row.base_commit || ''),
      model: String(row.model || ''),
      effort: String(row.effort || ''),
      codexSpeed: (row.codex_speed as CodexSpeed) || 'inherit',
      codexSandbox: (row.codex_sandbox as CodexSandbox) || 'inherit',
      codexApproval: (row.codex_approval as CodexApproval) || 'inherit',
      opencodeAgent: String(row.opencode_agent || ''),
      nativeSessionId: String(row.native_session_id || ''),
      nativeTurnId: String(row.native_turn_id || ''),
      events: safeJson<TimelineEvent[]>(row.events_json, []),
      planSteps: safeJson<PlanStep[]>(row.plan_json, []),
      diffs: safeJson<DiffFile[]>(row.diffs_json, []),
      contextUsage: safeJson<ContextUsage | null>(row.context_json, null),
      tokens: safeJson<TokenUsage | null>(row.tokens_json, null),
      finalMessage: String(row.final_message || ''),
      error: String(row.error || ''),
      compactingState: (row.compacting_state as DispatchRecord['compactingState']) || 'idle',
      compactingError: String(row.compacting_error || ''),
      createdMs: Number(row.created_ms || 0),
      startedMs: row.started_ms == null ? null : Number(row.started_ms),
      endedMs: row.ended_ms == null ? null : Number(row.ended_ms),
      updatedMs: Number(row.updated_ms || 0),
      revision: Number(row.revision || 1),
      notifyParent: row.notify_parent == null ? true : Number(row.notify_parent) !== 0,
    };
  }

  createDispatch(rec: DispatchRecord): DispatchRecord {
    this.db
      .prepare(
        `INSERT INTO dispatches (
          dispatch_id, conversation_id, parent_dispatch_id, executor, status, mode,
          prompt, title, source_cwd, workdir, workspace_kind, workspace_mode_requested,
          base_commit, model, effort, codex_speed, codex_sandbox, codex_approval,
          opencode_agent, native_session_id, native_turn_id,
          events_json, plan_json, diffs_json, context_json, tokens_json,
          final_message, error, compacting_state, compacting_error,
          created_ms, started_ms, ended_ms, updated_ms, revision, notify_parent
        ) VALUES (
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?
        )`,
      )
      .run(
        rec.dispatchId,
        rec.conversationId,
        rec.parentDispatchId,
        rec.executor,
        rec.status,
        rec.mode,
        rec.prompt,
        rec.title,
        rec.sourceCwd,
        rec.workdir,
        rec.workspaceKind,
        rec.workspaceModeRequested,
        rec.baseCommit,
        rec.model,
        rec.effort,
        rec.codexSpeed,
        rec.codexSandbox,
        rec.codexApproval,
        rec.opencodeAgent,
        rec.nativeSessionId,
        rec.nativeTurnId,
        JSON.stringify(rec.events),
        JSON.stringify(rec.planSteps || []),
        JSON.stringify(rec.diffs),
        JSON.stringify(rec.contextUsage),
        JSON.stringify(rec.tokens),
        rec.finalMessage,
        rec.error,
        rec.compactingState,
        rec.compactingError,
        rec.createdMs,
        rec.startedMs,
        rec.endedMs,
        rec.updatedMs,
        rec.revision,
        rec.notifyParent === false ? 0 : 1,
      );
    return rec;
  }

  getDispatch(dispatchId: string): DispatchRecord | null {
    if (this.closed) return null;
    const row = this.db.prepare('SELECT * FROM dispatches WHERE dispatch_id = ?').get(dispatchId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapDispatchRow(row) : null;
  }

  updateDispatch(
    dispatchId: string,
    mutator: (rec: DispatchRecord) => void,
    minRevision = 0,
  ): DispatchRecord | null {
    if (this.closed) return null;
    const current = this.getDispatch(dispatchId);
    if (!current) return null;
    mutator(current);
    current.updatedMs = Date.now();
    current.revision = Math.max(current.revision + 1, minRevision);
    // Keep events bounded so SQLite rows never blow up
    if (current.events.length > 260) {
      current.events = current.events.slice(-260);
    }
    this.db
      .prepare(
        `UPDATE dispatches SET
          executor = ?, status = ?, workdir = ?, workspace_kind = ?, base_commit = ?,
          model = ?, effort = ?, codex_speed = ?, codex_sandbox = ?, codex_approval = ?,
          opencode_agent = ?, native_session_id = ?, native_turn_id = ?,
          events_json = ?, plan_json = ?, diffs_json = ?, context_json = ?, tokens_json = ?,
          final_message = ?, error = ?, compacting_state = ?, compacting_error = ?,
          started_ms = ?, ended_ms = ?, updated_ms = ?, revision = ?
        WHERE dispatch_id = ?`,
      )
      .run(
        current.executor,
        current.status,
        current.workdir,
        current.workspaceKind,
        current.baseCommit,
        current.model,
        current.effort,
        current.codexSpeed,
        current.codexSandbox,
        current.codexApproval,
        current.opencodeAgent,
        current.nativeSessionId,
        current.nativeTurnId,
        JSON.stringify(current.events),
        JSON.stringify(current.planSteps || []),
        JSON.stringify(current.diffs),
        JSON.stringify(current.contextUsage),
        JSON.stringify(current.tokens),
        current.finalMessage,
        current.error,
        current.compactingState,
        current.compactingError,
        current.startedMs,
        current.endedMs,
        current.updatedMs,
        current.revision,
        dispatchId,
      );
    return current;
  }

  listDispatches(opts: { conversationId?: string; query?: string; limit?: number } = {}): DispatchRecord[] {
    const limit = Math.max(1, Math.min(opts.limit ?? 50, 5000));
    let rows: Record<string, unknown>[];
    if (opts.conversationId) {
      rows = this.db
        .prepare('SELECT * FROM dispatches WHERE conversation_id = ? ORDER BY created_ms DESC LIMIT ?')
        .all(opts.conversationId, limit) as Record<string, unknown>[];
    } else {
      rows = this.db
        .prepare('SELECT * FROM dispatches ORDER BY updated_ms DESC LIMIT ?')
        .all(limit) as Record<string, unknown>[];
    }
    let items = rows.map((r) => this.mapDispatchRow(r));
    const q = opts.query?.trim().toLowerCase();
    if (q) {
      items = items.filter(
        (d) =>
          d.title.toLowerCase().includes(q) ||
          d.prompt.toLowerCase().includes(q) ||
          d.model.toLowerCase().includes(q) ||
          d.sourceCwd.toLowerCase().includes(q) ||
          d.workdir.toLowerCase().includes(q) ||
          d.executor.toLowerCase().includes(q) ||
          d.dispatchId.toLowerCase().includes(q),
      );
    }
    return items;
  }

  listRunningDispatches(): DispatchRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM dispatches WHERE status = 'running' ORDER BY started_ms ASC")
      .all() as Record<string, unknown>[];
    return rows.map((r) => this.mapDispatchRow(r));
  }

  findLatestInLineage(dispatchId: string): DispatchRecord | null {
    const start = this.getDispatch(dispatchId);
    if (!start) return null;
    if (!start.nativeSessionId) return start;
    const row = this.db
      .prepare(
        `SELECT * FROM dispatches
         WHERE conversation_id = ? AND executor = ? AND native_session_id = ?
         ORDER BY created_ms DESC LIMIT 1`,
      )
      .get(start.conversationId, start.executor, start.nativeSessionId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapDispatchRow(row) : start;
  }

  listSessionLineage(dispatchId: string): DispatchRecord[] {
    const start = this.getDispatch(dispatchId);
    if (!start) return [];
    if (start.nativeSessionId && start.executor) {
      const rows = this.db
        .prepare(
          `SELECT * FROM dispatches
           WHERE conversation_id = ? AND executor = ? AND native_session_id = ?
           ORDER BY created_ms ASC`,
        )
        .all(start.conversationId, start.executor, start.nativeSessionId) as Record<string, unknown>[];
      if (rows.length > 0) return rows.map((r) => this.mapDispatchRow(r));
    }
    return [start];
  }

  markOrphanedRunningAsAborted(activeDispatchIds: Set<string>): void {
    const running = this.listRunningDispatches();
    const now = Date.now();
    for (const rec of running) {
      if (!activeDispatchIds.has(rec.dispatchId)) {
        this.updateDispatch(rec.dispatchId, (d) => {
          d.status = 'aborted';
          d.endedMs = now;
          if (!d.error) d.error = 'MCP 服务重启，先前的后台进程已结束。';
        });
      }
    }
  }

  deleteDispatch(dispatchId: string): boolean {
    this.db.prepare('DELETE FROM questions WHERE dispatch_id = ?').run(dispatchId);
    this.db.prepare('DELETE FROM notifications WHERE dispatch_id = ?').run(dispatchId);
    const res = this.db.prepare('DELETE FROM dispatches WHERE dispatch_id = ?').run(dispatchId);
    return Number(res.changes) > 0;
  }

  createQuestion(q: PendingQuestion): PendingQuestion {
    if (this.closed) return q;
    this.db
      .prepare(
        `INSERT OR REPLACE INTO questions (
          question_id, dispatch_id, conversation_id, executor, kind, title, prompt,
          details_json, options_json, fields_json, allow_free_text, native_request_id, status,
          answer_summary, created_ms, answered_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        q.questionId,
        q.dispatchId,
        q.conversationId,
        q.executor,
        q.kind,
        q.title,
        q.prompt,
        JSON.stringify(q.details ?? {}),
        JSON.stringify(q.options ?? []),
        JSON.stringify(q.fields ?? []),
        q.allowFreeText === false ? 0 : 1,
        q.nativeRequestId ?? '',
        q.status,
        q.answerSummary ?? '',
        q.createdMs,
        q.answeredMs ?? null,
      );
    return q;
  }

  getQuestion(questionId: string): PendingQuestion | null {
    if (this.closed) return null;
    const row = this.db.prepare('SELECT * FROM questions WHERE question_id = ?').get(questionId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapQuestionRow(row) : null;
  }

  private mapQuestionRow(row: Record<string, unknown>): PendingQuestion {
    return {
      questionId: String(row.question_id),
      dispatchId: String(row.dispatch_id),
      conversationId: String(row.conversation_id),
      executor: row.executor as Executor,
      kind: row.kind as PendingQuestion['kind'],
      title: String(row.title || ''),
      prompt: String(row.prompt || ''),
      details: safeJson<Record<string, unknown>>(row.details_json, {}),
      options: safeJson<PendingQuestion['options']>(row.options_json, []),
      fields: safeJson<PendingQuestion['fields']>(row.fields_json, []),
      allowFreeText: Number(row.allow_free_text) !== 0,
      nativeRequestId: String(row.native_request_id || ''),
      status: row.status as PendingQuestion['status'],
      answerSummary: String(row.answer_summary || ''),
      createdMs: Number(row.created_ms || 0),
      answeredMs: row.answered_ms == null ? undefined : Number(row.answered_ms),
    };
  }

  markQuestionAnswered(questionId: string, summary: string): void {
    if (this.closed) return;
    this.db
      .prepare("UPDATE questions SET status = 'answered', answer_summary = ?, answered_ms = ? WHERE question_id = ?")
      .run(summary, Date.now(), questionId);
  }

  expireQuestionsForDispatch(dispatchId: string): void {
    if (this.closed) return;
    this.db
      .prepare("UPDATE questions SET status = 'expired' WHERE dispatch_id = ? AND status = 'open'")
      .run(dispatchId);
  }

  listOpenQuestions(conversationId?: string): PendingQuestion[] {
    const rows = conversationId
      ? (this.db
          .prepare("SELECT * FROM questions WHERE conversation_id = ? AND status = 'open' ORDER BY created_ms ASC")
          .all(conversationId) as Record<string, unknown>[])
      : (this.db
          .prepare("SELECT * FROM questions WHERE status = 'open' ORDER BY created_ms ASC")
          .all() as Record<string, unknown>[]);
    return rows.map((r) => this.mapQuestionRow(r));
  }

  listQuestionsForDispatch(dispatchId: string): PendingQuestion[] {
    const rows = this.db
      .prepare('SELECT * FROM questions WHERE dispatch_id = ? ORDER BY created_ms ASC')
      .all(dispatchId) as Record<string, unknown>[];
    return rows.map((r) => this.mapQuestionRow(r));
  }

  setKV(key: string, value: unknown): void {
    this.db
      .prepare(
        `INSERT INTO kv (key, value_json, updated_ms) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_ms = excluded.updated_ms`,
      )
      .run(key, JSON.stringify(value), Date.now());
  }

  getKV<T>(key: string): { value: T; updatedMs: number } | null {
    const row = this.db.prepare('SELECT value_json, updated_ms FROM kv WHERE key = ?').get(key) as
      | { value_json: string; updated_ms: number }
      | undefined;
    if (!row) return null;
    const value = safeJson<T | null>(row.value_json, null);
    if (value === null) return null;
    return { value, updatedMs: Number(row.updated_ms) };
  }

  enqueueNotification(entry: {
    id: string;
    dispatchId: string;
    conversationId: string;
    kind: 'completed' | 'failed' | 'aborted' | 'question';
    message: string;
  }): void {
    if (this.closed) return;
    this.db
      .prepare(
        `INSERT OR IGNORE INTO notifications (id, dispatch_id, conversation_id, kind, message, status, attempted_ms, created_ms)
         VALUES (?, ?, ?, ?, ?, 'pending', 0, ?)`,
      )
      .run(entry.id, entry.dispatchId, entry.conversationId, entry.kind, entry.message, Date.now());
  }

  listPendingNotifications(limit = 20): Array<{
    id: string;
    dispatchId: string;
    conversationId: string;
    kind: string;
    message: string;
    attemptedMs: number;
    retryCount: number;
    createdMs: number;
  }> {
    const rows = this.db
      .prepare("SELECT * FROM notifications WHERE status = 'pending' ORDER BY created_ms ASC LIMIT ?")
      .all(limit) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: String(r.id),
      dispatchId: String(r.dispatch_id),
      conversationId: String(r.conversation_id),
      kind: String(r.kind),
      message: String(r.message),
      attemptedMs: Number(r.attempted_ms || 0),
      retryCount: Number(r.retry_count || 0),
      createdMs: Number(r.created_ms || 0),
    }));
  }

  claimNotification(id: string, expectedAttemptedMs: number): boolean {
    if (this.closed) return false;
    const res = this.db
      .prepare("UPDATE notifications SET attempted_ms = ? WHERE id = ? AND status = 'pending' AND attempted_ms = ?")
      .run(Date.now(), id, expectedAttemptedMs);
    return Number(res.changes || 0) === 1;
  }

  markNotificationAttempted(id: string): void {
    if (this.closed) return;
    this.db.prepare('UPDATE notifications SET attempted_ms = ? WHERE id = ?').run(Date.now(), id);
  }

  markNotificationDelivered(id: string): void {
    if (this.closed) return;
    this.db.prepare("UPDATE notifications SET status = 'delivered', last_error = '' WHERE id = ?").run(id);
  }

  markNotificationRetryFailed(id: string, errMsg: string, maxRetries = 10): boolean {
    if (this.closed) return false;
    const row = this.db.prepare('SELECT retry_count FROM notifications WHERE id = ?').get(id) as
      | { retry_count?: number }
      | undefined;
    const nextRetry = Number(row?.retry_count || 0) + 1;
    const finalStatus = nextRetry >= maxRetries ? 'failed' : 'pending';
    this.db
      .prepare('UPDATE notifications SET retry_count = ?, last_error = ?, status = ?, attempted_ms = ? WHERE id = ?')
      .run(nextRetry, errMsg.slice(0, 500), finalStatus, Date.now(), id);
    return finalStatus === 'failed';
  }

  expireStaleNotifications(ttlMs = 24 * 3600 * 1000): number {
    const cutoff = Date.now() - ttlMs;
    const res = this.db
      .prepare("UPDATE notifications SET status = 'expired' WHERE status = 'pending' AND created_ms < ?")
      .run(cutoff);
    return Number(res.changes || 0);
  }

  registerNotifierListener(port: number, pid: number): void {
    this.db
      .prepare(
        `INSERT INTO notifier_listener (id, port, pid, updated_ms) VALUES (1, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET port = excluded.port, pid = excluded.pid, updated_ms = excluded.updated_ms`,
      )
      .run(port, pid, Date.now());
  }

  unregisterNotifierListener(pid: number): void {
    this.db.prepare('DELETE FROM notifier_listener WHERE id = 1 AND pid = ?').run(pid);
  }

  getActiveNotifierListener(): { port: number; pid: number } | null {
    if (this.closed) return null;
    const row = this.db.prepare('SELECT port, pid FROM notifier_listener WHERE id = 1').get() as
      | { port: number; pid: number }
      | undefined;
    if (!row || !row.pid || !row.port) return null;
    try {
      process.kill(row.pid, 0);
      return { port: Number(row.port), pid: Number(row.pid) };
    } catch {
      return null;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.db.close();
    } catch {
      // ignore
    }
  }
}

export type { DefaultExecutor, ModelPolicy };
