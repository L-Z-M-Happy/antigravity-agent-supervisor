import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { removeDispatchAttachments } from './attachments.js';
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
  const fromEnv = process.env.AGENT_SUPERVISOR_DATA_DIR?.trim() || process.env.PLUGIN_DATA?.trim();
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

/** Scalar fields for history and cleanup. Never load prompts, events or patches for every turn. */
export type DispatchSummary = Pick<DispatchRecord,
  | 'dispatchId' | 'conversationId' | 'parentDispatchId' | 'executor' | 'status' | 'title'
  | 'sourceCwd' | 'workdir' | 'workspaceKind' | 'nativeSessionId' | 'nativeOwned'
  | 'compactingState' | 'createdMs' | 'updatedMs'
>;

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
        owner_pid INTEGER NOT NULL DEFAULT 0,
        diff_warning TEXT NOT NULL DEFAULT '',
        request_hash TEXT NOT NULL DEFAULT '',
        needs_workspace_confirmation INTEGER NOT NULL DEFAULT 0,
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
        native_owned INTEGER NOT NULL DEFAULT 0,
        native_owned_verified INTEGER NOT NULL DEFAULT 0,
        events_json TEXT NOT NULL DEFAULT '[]',
        plan_json TEXT NOT NULL DEFAULT '[]',
        plan_explanation TEXT NOT NULL DEFAULT '',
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
        notify_parent INTEGER NOT NULL DEFAULT 1,
        event_count INTEGER NOT NULL DEFAULT 0,
        diff_count INTEGER NOT NULL DEFAULT 0,
        attachments_json TEXT NOT NULL DEFAULT '[]'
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
      CREATE INDEX IF NOT EXISTS idx_notifications_dispatch ON notifications(dispatch_id);

      CREATE TABLE IF NOT EXISTS notifier_listener (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        port INTEGER NOT NULL,
        pid INTEGER NOT NULL,
        updated_ms INTEGER NOT NULL
      );
    `);

    // Safe idempotent column migrations wrapped in BEGIN IMMEDIATE so concurrent
    // server.mjs + notifier.mjs startups never collide on ALTER TABLE or global_defaults.
    const tableCols = (table: string): Set<string> =>
      new Set(
        (this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: string }>).map((c) => String(c.name || '')),
      );
    const addColIfMissing = (cols: Set<string>, col: string, ddl: string): boolean => {
      if (cols.has(col)) return false;
      try {
        this.db.exec(ddl);
        cols.add(col);
        return true;
      } catch (err) {
        if (/duplicate column name/i.test(err instanceof Error ? err.message : String(err))) {
          cols.add(col);
          return false;
        }
        throw err;
      }
    };
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const qCols = tableCols('questions');
      addColIfMissing(qCols, 'fields_json', "ALTER TABLE questions ADD COLUMN fields_json TEXT NOT NULL DEFAULT '[]'");

      const nCols = tableCols('notifications');
      addColIfMissing(nCols, 'retry_count', 'ALTER TABLE notifications ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 0');
      addColIfMissing(nCols, 'last_error', "ALTER TABLE notifications ADD COLUMN last_error TEXT NOT NULL DEFAULT ''");

      const dCols = tableCols('dispatches');
      addColIfMissing(dCols, 'owner_pid', 'ALTER TABLE dispatches ADD COLUMN owner_pid INTEGER NOT NULL DEFAULT 0');
      addColIfMissing(dCols, 'diff_warning', "ALTER TABLE dispatches ADD COLUMN diff_warning TEXT NOT NULL DEFAULT ''");
      addColIfMissing(dCols, 'request_hash', "ALTER TABLE dispatches ADD COLUMN request_hash TEXT NOT NULL DEFAULT ''");
      addColIfMissing(dCols, 'needs_workspace_confirmation', 'ALTER TABLE dispatches ADD COLUMN needs_workspace_confirmation INTEGER NOT NULL DEFAULT 0');
      const needCountBackfill = !dCols.has('event_count') || !dCols.has('diff_count');
      addColIfMissing(dCols, 'notify_parent', 'ALTER TABLE dispatches ADD COLUMN notify_parent INTEGER NOT NULL DEFAULT 1');
      addColIfMissing(dCols, 'plan_json', "ALTER TABLE dispatches ADD COLUMN plan_json TEXT NOT NULL DEFAULT '[]'");
      addColIfMissing(dCols, 'plan_explanation', "ALTER TABLE dispatches ADD COLUMN plan_explanation TEXT NOT NULL DEFAULT ''");
      // Conservative default 0 on legacy DB upgrades so pre-upgrade resumed external sessions are never auto-deleted!
      addColIfMissing(dCols, 'native_owned', 'ALTER TABLE dispatches ADD COLUMN native_owned INTEGER NOT NULL DEFAULT 0');
      addColIfMissing(dCols, 'native_owned_verified', 'ALTER TABLE dispatches ADD COLUMN native_owned_verified INTEGER NOT NULL DEFAULT 0');
      addColIfMissing(dCols, 'event_count', 'ALTER TABLE dispatches ADD COLUMN event_count INTEGER NOT NULL DEFAULT 0');
      addColIfMissing(dCols, 'diff_count', 'ALTER TABLE dispatches ADD COLUMN diff_count INTEGER NOT NULL DEFAULT 0');
      addColIfMissing(dCols, 'attachments_json', "ALTER TABLE dispatches ADD COLUMN attachments_json TEXT NOT NULL DEFAULT '[]'");

      if (needCountBackfill) {
        this.db.exec(`
          UPDATE dispatches SET
            event_count = CASE WHEN json_valid(events_json) THEN json_array_length(events_json) ELSE 0 END,
            diff_count = CASE WHEN json_valid(diffs_json) THEN json_array_length(diffs_json) ELSE 0 END
        `);
      }

      this.db
        .prepare('INSERT OR IGNORE INTO global_defaults (id, data_json, updated_ms) VALUES (1, ?, ?)')
        .run(JSON.stringify(DEFAULT_GLOBAL_SETTINGS), Date.now());
      this.db.exec('COMMIT');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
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
      .prepare('UPDATE global_defaults SET data_json = ?, updated_ms = MAX(updated_ms + 1, ?) WHERE id = 1')
      .run(JSON.stringify(next), Date.now());
    return next;
  }

  getChatSettings(conversationId: string): ChatSettings {
    const cid = conversationId || '_global';
    const row = cid === '_global' ? undefined : this.db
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
    if (cid === '_global') {
      this.saveGlobalDefaults(patch);
      return this.getChatSettings(cid);
    }
    const current = this.getChatSettings(cid);
    const now = Math.max(Date.now(), current.updatedMs + 1);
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
      attachmentNames: safeJson<string[]>(row.attachments_json, []),
      needsWorkspaceConfirmation: Boolean(row.needs_workspace_confirmation),
      diffWarning: String(row.diff_warning || ''),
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
      nativeOwned: Number(row.native_owned ?? 0) !== 0 && Number(row.native_owned_verified ?? 0) !== 0,
      events: safeJson<TimelineEvent[]>(row.events_json, []),
      planSteps: safeJson<PlanStep[]>(row.plan_json, []),
      planExplanation: String(row.plan_explanation || ''),
      requestHash: String(row.request_hash || ''),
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
      eventCount: Number(row.event_count ?? safeJson<TimelineEvent[]>(row.events_json, []).length),
      diffCount: Number(row.diff_count ?? safeJson<DiffFile[]>(row.diffs_json, []).length),
    };
  }

  // Callbacks are synchronous: no lock is held while waiting for a CLI or network.
  withWriteLock<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const value = fn();
      this.db.exec('COMMIT');
      return value;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  createDispatch(rec: DispatchRecord): DispatchRecord {
    this.db
      .prepare(
        `INSERT INTO dispatches (
          dispatch_id, conversation_id, parent_dispatch_id, executor, status, mode,
          prompt, title, source_cwd, workdir, workspace_kind, workspace_mode_requested,
          base_commit, model, effort, codex_speed, codex_sandbox, codex_approval,
          opencode_agent, native_session_id, native_turn_id, native_owned, native_owned_verified,
          events_json, plan_json, plan_explanation, diffs_json, context_json, tokens_json,
          final_message, error, compacting_state, compacting_error,
          created_ms, started_ms, ended_ms, updated_ms, revision, notify_parent,
          event_count, diff_count, attachments_json, owner_pid, diff_warning, request_hash, needs_workspace_confirmation
        ) VALUES (
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, 1,
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?, ?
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
        rec.nativeOwned === false ? 0 : 1,
        JSON.stringify(rec.events),
        JSON.stringify(rec.planSteps || []),
        rec.planExplanation || '',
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
        rec.events.length,
        rec.diffs.length,
        JSON.stringify(rec.attachmentNames || []),
        rec.status === 'running' ? process.pid : 0,
        rec.diffWarning || '',
        rec.requestHash || '',
        rec.needsWorkspaceConfirmation ? 1 : 0,
      );
    return rec;
  }

  // Changes through this connection and commits from other windows both matter.
  changeStamp(): string {
    const row = this.db.prepare('SELECT total_changes() AS local, data_version AS external FROM pragma_data_version').get()!;
    return String(row.local) + ':' + String(row.external);
  }

  dispatchVersion(id: string): Pick<DispatchRecord, 'conversationId' | 'sourceCwd' | 'workdir' | 'revision' | 'status'> | null {
    if (this.closed) return null;
    const row = this.db.prepare(
      'SELECT conversation_id, source_cwd, workdir, revision, status FROM dispatches WHERE dispatch_id = ?',
    ).get(id);
    return row ? {
      conversationId: String(row.conversation_id), sourceCwd: String(row.source_cwd),
      workdir: String(row.workdir), revision: Number(row.revision), status: row.status as TaskStatus,
    } : null;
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
          opencode_agent = ?, native_session_id = ?, native_turn_id = ?, native_owned = ?, native_owned_verified = 1,
          events_json = ?, plan_json = ?, plan_explanation = ?, diffs_json = ?, context_json = ?, tokens_json = ?,
          final_message = ?, error = ?, compacting_state = ?, compacting_error = ?,
          started_ms = ?, ended_ms = ?, updated_ms = ?, revision = ?,
          event_count = ?, diff_count = ?, attachments_json = ?, diff_warning = ?, needs_workspace_confirmation = ?,
          owner_pid = CASE WHEN status = 'pending' AND ? = 'running' THEN ? ELSE owner_pid END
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
        current.nativeOwned === false ? 0 : 1,
        JSON.stringify(current.events),
        JSON.stringify(current.planSteps || []),
        current.planExplanation || '',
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
        current.events.length,
        current.diffs.length,
        JSON.stringify(current.attachmentNames || []),
        current.diffWarning || '',
        current.needsWorkspaceConfirmation ? 1 : 0,
        current.status,
        process.pid,
        dispatchId,
      );
    return current;
  }

  private mapDispatchSummaryRow(row: Record<string, unknown>): DispatchRecord {
    return {
      dispatchId: String(row.dispatch_id),
      conversationId: String(row.conversation_id),
      parentDispatchId: String(row.parent_dispatch_id || ''),
      executor: (row.executor as Executor | '') || '',
      status: row.status as TaskStatus,
      mode: (row.mode as TaskMode) || 'write',
      prompt: String(row.prompt || ''),
      attachmentNames: safeJson<string[]>(row.attachments_json, []),
      needsWorkspaceConfirmation: Boolean(row.needs_workspace_confirmation),
      diffWarning: String(row.diff_warning || ''),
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
      nativeOwned: Number(row.native_owned ?? 0) !== 0 && Number(row.native_owned_verified ?? 0) !== 0,
      events: [],
      planSteps: [],
      diffs: [],
      contextUsage: null,
      tokens: null,
      finalMessage: '',
      error: String(row.error || ''),
      compactingState: (row.compacting_state as DispatchRecord['compactingState']) || 'idle',
      compactingError: String(row.compacting_error || ''),
      createdMs: Number(row.created_ms || 0),
      startedMs: row.started_ms == null ? null : Number(row.started_ms),
      endedMs: row.ended_ms == null ? null : Number(row.ended_ms),
      updatedMs: Number(row.updated_ms || 0),
      revision: Number(row.revision || 1),
      notifyParent: row.notify_parent == null ? true : Number(row.notify_parent) !== 0,
      summaryOnly: true,
      eventCount: Number(row.event_count || 0),
      diffCount: Number(row.diff_count || 0),
    };
  }

  /**
   * Fast path for live task persistence: writes the in-memory live record directly without
   * reading/parsing the previous events/diffs JSON blob from SQLite.
   */
  saveLiveDispatch(rec: DispatchRecord): void {
    if (this.closed) return;
    const events = rec.events.length > 260 ? rec.events.slice(-260) : rec.events;
    this.db
      .prepare(
        `UPDATE dispatches SET
          executor = ?, status = ?, workdir = ?, workspace_kind = ?, base_commit = ?,
          model = ?, effort = ?, codex_speed = ?, codex_sandbox = ?, codex_approval = ?,
          opencode_agent = ?, native_session_id = ?, native_turn_id = ?, native_owned = ?, native_owned_verified = 1,
          events_json = ?, plan_json = ?, plan_explanation = ?, diffs_json = ?, context_json = ?, tokens_json = ?,
          final_message = ?, error = ?, compacting_state = ?, compacting_error = ?,
          started_ms = ?, ended_ms = ?, updated_ms = ?,
          event_count = ?, diff_count = ?, diff_warning = ?,
          revision = CASE WHEN revision + 1 > ? THEN revision + 1 ELSE ? END
        WHERE dispatch_id = ?`,
      )
      .run(
        rec.executor,
        rec.status,
        rec.workdir,
        rec.workspaceKind,
        rec.baseCommit,
        rec.model,
        rec.effort,
        rec.codexSpeed,
        rec.codexSandbox,
        rec.codexApproval,
        rec.opencodeAgent,
        rec.nativeSessionId,
        rec.nativeTurnId,
        rec.nativeOwned === false ? 0 : 1,
        JSON.stringify(events),
        JSON.stringify(rec.planSteps || []),
        rec.planExplanation || '',
        JSON.stringify(rec.diffs),
        JSON.stringify(rec.contextUsage),
        JSON.stringify(rec.tokens),
        rec.finalMessage,
        rec.error,
        rec.compactingState,
        rec.compactingError,
        rec.startedMs,
        rec.endedMs,
        Date.now(),
        events.length,
        rec.diffs.length,
        rec.diffWarning || '',
        rec.revision,
        rec.revision,
        rec.dispatchId,
      );
  }

  listDispatches(opts: {
    conversationId?: string;
    query?: string;
    filter?: (row: {
      dispatchId: string;
      conversationId: string;
      sourceCwd: string;
      workdir: string;
      executor: string;
      nativeSessionId: string;
      status: string;
    }) => boolean;
    limit?: number;
    noLimit?: boolean;
    /** Return lightweight metadata rows (no events/diffs/finalMessage/context JSON parsing). */
    summary?: boolean;
    /** When summary=true, fetch full payload only for these dispatch IDs (e.g. selected/focused task). */
    includeFullIds?: Set<string>;
  } = {}): DispatchRecord[] {
    const limit = opts.noLimit ? Number.POSITIVE_INFINITY : Math.max(1, Math.min(opts.limit ?? 50, 5000));
    const q = opts.query?.trim().toLowerCase() || '';
    const summary = Boolean(opts.summary);
    const includeFullIds = opts.includeFullIds;
    const needsFullScan = Boolean(q || opts.filter || opts.noLimit);
    const summaryCols = `dispatch_id, conversation_id, parent_dispatch_id, executor, status, mode,
      CASE WHEN status = 'pending' THEN prompt ELSE substr(prompt, 1, 400) END AS prompt,
      attachments_json, diff_warning, needs_workspace_confirmation, title, source_cwd, workdir, workspace_kind, workspace_mode_requested,
      base_commit, model, effort, codex_speed, codex_sandbox, codex_approval,
      opencode_agent, native_session_id, native_turn_id, native_owned, native_owned_verified,
      compacting_state, compacting_error, error, created_ms, started_ms, ended_ms,
      updated_ms, revision, notify_parent, event_count, diff_count`;

    if (!needsFullScan) {
      const cols = summary ? summaryCols : '*';
      const rows = opts.conversationId
        ? (this.db
            .prepare(`SELECT ${cols} FROM dispatches WHERE conversation_id = ? ORDER BY created_ms DESC LIMIT ?`)
            .all(opts.conversationId, limit) as Record<string, unknown>[])
        : (this.db
            .prepare(`SELECT ${cols} FROM dispatches ORDER BY updated_ms DESC LIMIT ?`)
            .all(limit) as Record<string, unknown>[]);
      if (!summary || !includeFullIds || includeFullIds.size === 0) {
        return rows.map((r) => (summary ? this.mapDispatchSummaryRow(r) : this.mapDispatchRow(r)));
      }
      const fetchIds = rows
        .map((r) => String(r.dispatch_id || ''))
        .filter((id) => Boolean(id) && includeFullIds.has(id));
      const fullById = new Map<string, DispatchRecord>();
      if (fetchIds.length > 0) {
        const placeholders = fetchIds.map(() => '?').join(',');
        const fullRows = this.db
          .prepare(`SELECT * FROM dispatches WHERE dispatch_id IN (${placeholders})`)
          .all(...fetchIds) as Record<string, unknown>[];
        for (const fr of fullRows) {
          const mapped = this.mapDispatchRow(fr);
          fullById.set(mapped.dispatchId, mapped);
        }
      }
      return rows.map((r) => {
        const id = String(r.dispatch_id || '');
        return fullById.get(id) || this.mapDispatchSummaryRow(r);
      });
    }

    // Filter lightweight scalar metadata rows BEFORE applying LIMIT so older matching tasks
    // and tasks from other directories never get truncated by LIMIT 200.
    const metaCols = summary
      ? summaryCols + (q ? ', prompt AS search_prompt' : '')
      : 'dispatch_id, conversation_id, parent_dispatch_id, title, prompt, model, source_cwd, workdir, executor, native_session_id, status';
    // Iterate scalar rows and stop as soon as the page is full. The search
    // column is discarded immediately, including on matches.
    const metaRows = this.db.prepare(
      'SELECT ' + metaCols + ' FROM dispatches ' +
      (opts.conversationId ? 'WHERE conversation_id = ? ORDER BY created_ms DESC, rowid DESC' : 'ORDER BY updated_ms DESC, rowid DESC'),
    ).iterate(...(opts.conversationId ? [opts.conversationId] : []));

    const metaById = summary ? new Map<string, Record<string, unknown>>() : null;
    const matchedIds: string[] = [];
    for (const r of metaRows) {
      const dispatchId = String(r.dispatch_id || '');
      const conversationId = String(r.conversation_id || '');
      const title = String(r.title || '');
      const prompt = String(r.search_prompt || r.prompt || '');
      if (q && summary) delete r.search_prompt;
      const model = String(r.model || '');
      const sourceCwd = String(r.source_cwd || '');
      const workdir = String(r.workdir || '');
      const executor = String(r.executor || '');
      const nativeSessionId = String(r.native_session_id || '');
      const status = String(r.status || '');

      if (q) {
        const hit =
          title.toLowerCase().includes(q) ||
          prompt.toLowerCase().includes(q) ||
          model.toLowerCase().includes(q) ||
          sourceCwd.toLowerCase().includes(q) ||
          workdir.toLowerCase().includes(q) ||
          executor.toLowerCase().includes(q) ||
          dispatchId.toLowerCase().includes(q);
        if (!hit) continue;
      }
      if (
        opts.filter &&
        !opts.filter({
          dispatchId,
          conversationId,
          sourceCwd,
          workdir,
          executor,
          nativeSessionId,
          status,
        })
      ) {
        continue;
      }
      matchedIds.push(dispatchId);
      if (summary) metaById!.set(dispatchId, r);
      if (matchedIds.length >= limit) break;
    }

    if (matchedIds.length === 0) return [];
    const byId = new Map<string, DispatchRecord>();
    const fetchIds = summary ? matchedIds.filter((id) => includeFullIds?.has(id)) : matchedIds;
    const chunkSize = 400;
    for (let i = 0; i < fetchIds.length; i += chunkSize) {
      const chunk = fetchIds.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => '?').join(',');
      const fullRows = this.db
        .prepare(`SELECT * FROM dispatches WHERE dispatch_id IN (${placeholders})`)
        .all(...chunk) as Record<string, unknown>[];
      for (const fr of fullRows) {
        const mapped = this.mapDispatchRow(fr);
        byId.set(mapped.dispatchId, mapped);
      }
    }
    const out: DispatchRecord[] = [];
    for (const id of matchedIds) {
      const full = byId.get(id);
      if (full) {
        out.push(full);
        continue;
      }
      if (summary) {
        const meta = metaById?.get(id);
        if (meta) out.push(this.mapDispatchSummaryRow(meta));
      }
    }
    return out;
  }

  listDispatchesByNativeSession(executor: string, nativeSessionId: string): DispatchRecord[] {
    if (!executor || !nativeSessionId) return [];
    const rows = this.db
      .prepare('SELECT * FROM dispatches WHERE executor = ? AND native_session_id = ? ORDER BY created_ms ASC')
      .all(executor, nativeSessionId) as Record<string, unknown>[];
    return rows.map((r) => this.mapDispatchRow(r));
  }

  hasOtherNativeSessionReference(executor: string, nativeSessionId: string, excludingIds: Set<string>): boolean {
    if (!executor || !nativeSessionId) return false;
    const rows = this.db
      .prepare('SELECT dispatch_id FROM dispatches WHERE executor = ? AND native_session_id = ?')
      .all(executor, nativeSessionId) as Array<{ dispatch_id: string }>;
    return rows.some((r) => !excludingIds.has(String(r.dispatch_id)));
  }

  listDispatchSummaries(conversationId?: string): DispatchSummary[] {
    const rows = this.db
      .prepare(
        `SELECT dispatch_id, conversation_id, parent_dispatch_id, executor, status, title,
                source_cwd, workdir, workspace_kind, native_session_id, native_owned,
                native_owned_verified, compacting_state, created_ms, updated_ms
         FROM dispatches ${conversationId ? 'WHERE conversation_id = ?' : ''}
         ORDER BY created_ms DESC, rowid DESC`,
      )
      .all(...(conversationId ? [conversationId] : [])) as Record<string, unknown>[];
    return rows.map((r) => ({
      dispatchId: String(r.dispatch_id || ''),
      conversationId: String(r.conversation_id || ''),
      parentDispatchId: String(r.parent_dispatch_id || ''),
      executor: (r.executor || '') as Executor | '',
      status: r.status as TaskStatus,
      title: String(r.title || ''),
      sourceCwd: String(r.source_cwd || ''),
      workdir: String(r.workdir || ''),
      workspaceKind: r.workspace_kind as WorkspaceKind,
      nativeSessionId: String(r.native_session_id || ''),
      nativeOwned: Boolean(r.native_owned && r.native_owned_verified),
      compactingState: r.compacting_state as DispatchRecord['compactingState'],
      createdMs: Number(r.created_ms || 0),
      updatedMs: Number(r.updated_ms || 0),
    }));
  }

  listRunningDispatches(): DispatchRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM dispatches WHERE status = 'running' ORDER BY started_ms ASC")
      .all() as Record<string, unknown>[];
    return rows.map((r) => this.mapDispatchRow(r));
  }

  findLatestInLineage(
    dispatchId: string,
    dirFilter?: (rec: Pick<DispatchRecord, 'sourceCwd' | 'workdir'>) => boolean,
  ): DispatchRecord | null {
    const start = this.getDispatch(dispatchId);
    if (!start) return null;
    if (!start.nativeSessionId) return start;
    const rows = this.db
      .prepare(
        `SELECT * FROM dispatches
         WHERE conversation_id = ? AND executor = ? AND native_session_id = ?
         ORDER BY created_ms DESC, rowid DESC`,
      )
      .all(start.conversationId, start.executor, start.nativeSessionId) as Record<string, unknown>[];
    for (const row of rows) {
      const mapped = this.mapDispatchRow(row);
      if (!dirFilter || dirFilter(mapped)) return mapped;
    }
    return start;
  }

  listSessionLineage(
    dispatchId: string,
    dirFilter?: (rec: Pick<DispatchRecord, 'sourceCwd' | 'workdir'>) => boolean,
  ): DispatchRecord[] {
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
      const mapped = rows.map((r) => this.mapDispatchRow(r)).filter((r) => !dirFilter || dirFilter(r));
      if (mapped.length > 0) return mapped;
    }
    return [start];
  }

  // Multiple Antigravity windows share this DB. A missing local handle says nothing
  // about a task owned by another server. Keep legacy rows without a known PID.
  markOrphanedRunningAsAborted(): string[] {
    const recovered: string[] = [];
    const running = this.db.prepare(
      "SELECT dispatch_id, owner_pid FROM dispatches WHERE status = 'running' AND owner_pid > 0",
    ).all() as Array<{ dispatch_id: string; owner_pid: number }>;
    for (const { dispatch_id: id, owner_pid: pid } of running) {
      try {
        process.kill(pid, 0);
        continue;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ESRCH') continue;
      }
      const now = Date.now();
      const result = this.db.prepare(
        `UPDATE dispatches SET status = 'aborted', ended_ms = ?, updated_ms = ?, revision = revision + 1,
          compacting_state = 'idle', error = '派单所属 MCP 进程已退出。'
         WHERE dispatch_id = ? AND status = 'running' AND owner_pid = ?`,
      ).run(now, now, id, pid);
      if (result.changes) {
        this.expireQuestionsForDispatch(id);
        this.cancelPendingNotificationsForDispatch(id);
        recovered.push(id);
      }
    }
    return recovered;
  }

  deleteDispatch(dispatchId: string): boolean {
    return this.deleteDispatches([dispatchId]) > 0;
  }

  deleteDispatches(dispatchIds: string[], verifyPreview?: () => void): number {
    if (!dispatchIds.length) return 0;
    const deleted: string[] = [];
    this.db.exec('BEGIN IMMEDIATE');
    try {
      // Recheck after acquiring the write lock, particularly if a native deletion awaited HTTP.
      verifyPreview?.();
      const questions = this.db.prepare('DELETE FROM questions WHERE dispatch_id = ?');
      const notifications = this.db.prepare('DELETE FROM notifications WHERE dispatch_id = ?');
      const dispatch = this.db.prepare('DELETE FROM dispatches WHERE dispatch_id = ?');
      for (const id of dispatchIds) {
        questions.run(id);
        notifications.run(id);
        if (dispatch.run(id).changes) deleted.push(id);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    for (const id of deleted) removeDispatchAttachments(this.dataDir, id);
    return deleted.length;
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
    // Never wake the originating Antigravity conversation for an approval that is already answered.
    this.cancelNotification(`q:${questionId}`);
  }

  expireQuestionsForDispatch(dispatchId: string): void {
    if (this.closed) return;
    this.db
      .prepare("UPDATE questions SET status = 'expired' WHERE dispatch_id = ? AND status = 'open'")
      .run(dispatchId);
    this.db
      .prepare(
        `UPDATE notifications SET status = 'cancelled'
         WHERE status = 'pending'
           AND id IN (SELECT 'q:' || question_id FROM questions WHERE dispatch_id = ? AND status = 'expired')`,
      )
      .run(dispatchId);
  }

  isQuestionOpen(questionId: string): boolean {
    if (this.closed) return false;
    const row = this.db.prepare('SELECT status FROM questions WHERE question_id = ?').get(questionId) as
      | { status?: string }
      | undefined;
    return row?.status === 'open';
  }

  cancelNotification(id: string): void {
    if (this.closed) return;
    this.db.prepare("UPDATE notifications SET status = 'cancelled' WHERE id = ? AND status = 'pending'").run(id);
  }

  cancelPendingNotificationsForDispatch(dispatchId: string): void {
    if (this.closed) return;
    this.db
      .prepare("UPDATE notifications SET status = 'cancelled' WHERE dispatch_id = ? AND status = 'pending'")
      .run(dispatchId);
  }

  getDispatchStatus(dispatchId: string): string | null {
    if (this.closed) return null;
    const row = this.db.prepare('SELECT status FROM dispatches WHERE dispatch_id = ?').get(dispatchId) as
      | { status?: string }
      | undefined;
    return row?.status ? String(row.status) : null;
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

  listPendingNotifications(
    limit = 20,
    cursorOrOffset?: { createdMs: number; id: string } | number,
  ): Array<{
    id: string;
    dispatchId: string;
    conversationId: string;
    kind: string;
    message: string;
    attemptedMs: number;
    retryCount: number;
    createdMs: number;
  }> {
    let rows: Record<string, unknown>[];
    if (cursorOrOffset && typeof cursorOrOffset === 'object') {
      rows = this.db
        .prepare(
          `SELECT * FROM notifications
           WHERE status = 'pending'
             AND (created_ms > ? OR (created_ms = ? AND id > ?))
           ORDER BY created_ms ASC, id ASC
           LIMIT ?`,
        )
        .all(cursorOrOffset.createdMs, cursorOrOffset.createdMs, cursorOrOffset.id, limit) as Record<string, unknown>[];
    } else if (typeof cursorOrOffset === 'number' && cursorOrOffset > 0) {
      rows = this.db
        .prepare("SELECT * FROM notifications WHERE status = 'pending' ORDER BY created_ms ASC, id ASC LIMIT ? OFFSET ?")
        .all(limit, cursorOrOffset) as Record<string, unknown>[];
    } else {
      rows = this.db
        .prepare("SELECT * FROM notifications WHERE status = 'pending' ORDER BY created_ms ASC, id ASC LIMIT ?")
        .all(limit) as Record<string, unknown>[];
    }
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
    this.db
      .prepare("UPDATE notifications SET status = 'delivered', last_error = '' WHERE id = ? AND status = 'pending'")
      .run(id);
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

  pruneFinishedNotifications(olderThanMs = 7 * 24 * 3600 * 1000): number {
    const cutoff = Date.now() - olderThanMs;
    const res = this.db
      .prepare("DELETE FROM notifications WHERE status != 'pending' AND created_ms < ?")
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
