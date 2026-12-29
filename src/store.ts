import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { alive, birth, liveGroup, RuntimeOwnership, type Recovery } from './ownership.js';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { BatchStore } from './batches.js';
import { isDatabaseBusy } from './startup.js';
import { attachmentKey, legacyAttachmentKey, removeDispatchAttachments } from './attachments.js';
import type { UpdateComponent, UpdateJob } from './update-types.js';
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
  TurnMetadata,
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
  | 'dispatchId' | 'instanceId' | 'conversationId' | 'parentDispatchId' | 'executor' | 'status' | 'title'
  | 'requestedExecutor' | 'needsWorkspaceConfirmation'
  | 'sourceCwd' | 'workdir' | 'workspaceKind' | 'nativeSessionId' | 'nativeOwned'
  | 'compactingState' | 'createdMs' | 'updatedMs'
>;

// Keep per-turn binding and observed permission metadata small. Scope, identity
// and native session fields always come from the typed dispatch columns.
function turnMetadata(rec:TurnMetadata):string {
  const {batchMemberId,effectiveSandbox,effectiveApproval,reviewTarget,reviewStale,resultStale,memberQueued,outputVersion,codeSource,checkoutOwner}=rec;
  return JSON.stringify({batchMemberId,effectiveSandbox,effectiveApproval,reviewTarget,reviewStale,resultStale,memberQueued,outputVersion,codeSource,checkoutOwner});
}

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
  get isClosed(): boolean { return this.closed; }
  private inWrite = false;
  readonly ownership: RuntimeOwnership;
  readonly batchRows: BatchStore;

  constructor(dataDir?: string) {
    this.dataDir = dataDir || resolveDataDir();
    fs.mkdirSync(this.dataDir, { recursive: true });
    this.dbPath = path.join(this.dataDir, 'supervisor.sqlite');
    this.db = new DatabaseSync(this.dbPath);
    try {
      this.batchRows = this.initializeDatabase();
      this.ownership = new RuntimeOwnership(this.db);
    } catch (error) {
      try { this.db.close(); } catch { /* Keep the initialization error. */ }
      throw error;
    }
  }

  private initializeDatabase(): BatchStore {
    // WAL negotiation must precede BEGIN and may return BUSY without invoking
    // SQLite's busy handler. Wait only during startup, never during normal RPCs.
    const deadline = performance.now() + 5000;
    const sleeper = new Int32Array(new SharedArrayBuffer(4));
    let delay = 10;
    this.db.exec('PRAGMA busy_timeout = 200; PRAGMA foreign_keys = ON;');
    for (;;) {
      try {
        this.db.exec('PRAGMA journal_mode = WAL;');
        const batches = this.withWriteLock(() => {
          this.initSchema();
          return new BatchStore(this.db);
        });
        this.db.exec('PRAGMA busy_timeout = 5000;');
        return batches;
      } catch (error) {
        const remaining = deadline - performance.now();
        if (!isDatabaseBusy(error) || remaining <= 0) throw error;
        // The connection holds no transaction while backing off. Stagger
        // hosts that started together so they do not contend in lockstep.
        Atomics.wait(sleeper, 0, 0, Math.min(remaining, delay + Math.random() * delay));
        delay = Math.min(delay * 2, 100);
      }
    }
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
      CREATE TABLE IF NOT EXISTS attachment_cleanup (
        directory_key TEXT PRIMARY KEY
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
        requested_executor TEXT NOT NULL DEFAULT '',
        automation_json TEXT NOT NULL DEFAULT '',
        batch_id TEXT NOT NULL DEFAULT '',
        turn_meta TEXT NOT NULL DEFAULT '{}',
        mode TEXT NOT NULL DEFAULT 'write',
        prompt TEXT NOT NULL,
        title TEXT NOT NULL,
        source_cwd TEXT NOT NULL DEFAULT '',
        workdir TEXT NOT NULL DEFAULT '',
        workspace_kind TEXT NOT NULL DEFAULT 'in-place',
        worktree_identity TEXT NOT NULL DEFAULT '',
        source_identity TEXT NOT NULL DEFAULT '',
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
      CREATE TABLE IF NOT EXISTS batch_notification_members (
        notification_id TEXT NOT NULL REFERENCES notifications(id) ON DELETE CASCADE,
        instance_id TEXT NOT NULL,
        PRIMARY KEY(instance_id, notification_id)
      );
      CREATE INDEX IF NOT EXISTS idx_batch_notification_id ON batch_notification_members(notification_id);

      CREATE TABLE IF NOT EXISTS managed_workers (
        owner_pid INTEGER NOT NULL, owner_birth TEXT NOT NULL, pid INTEGER PRIMARY KEY,
        birth TEXT NOT NULL, role TEXT NOT NULL, kind TEXT NOT NULL, stopping_ms INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS pending_reverts (
        native_session_id TEXT PRIMARY KEY, dispatch_id TEXT NOT NULL UNIQUE, stage_id TEXT NOT NULL,
        snapshot_digest TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS session_operations (
        executor TEXT NOT NULL, native_session_id TEXT NOT NULL, operation TEXT NOT NULL,
        token TEXT NOT NULL UNIQUE, owner_pid INTEGER NOT NULL, owner_birth TEXT NOT NULL,
        dispatch_id TEXT NOT NULL, PRIMARY KEY(executor, native_session_id)
      );
      CREATE INDEX IF NOT EXISTS idx_session_operations_dispatch ON session_operations(dispatch_id);
      CREATE TABLE IF NOT EXISTS notifier_instances (
        pid INTEGER PRIMARY KEY, birth TEXT NOT NULL, port INTEGER NOT NULL, updated_ms INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS chat_revisions (
        conversation_id TEXT PRIMARY KEY, revision INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_dispatch_status ON dispatches(status);
      CREATE INDEX IF NOT EXISTS idx_dispatch_compaction ON dispatches(compacting_state);
      CREATE TABLE IF NOT EXISTS notifier_listener (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        port INTEGER NOT NULL,
        pid INTEGER NOT NULL,
        updated_ms INTEGER NOT NULL
      );
    `);

    // The same write transaction covers base tables, migrations and group tables.
    const tableCols = (table: string): Set<string> =>
      new Set(
        (this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: string }>).map((c) => String(c.name || '')),
      );
    const addColIfMissing = (cols: Set<string>, col: string, ddl: string): boolean => {
      if (cols.has(col)) return false;
      this.db.exec(ddl);
      cols.add(col);
      return true;
    };

    // Invalidate only the affected chat, even for writes by a second MCP process.
    for (const table of ['dispatches', 'questions']) {
      for (const verb of ['INSERT','UPDATE','DELETE']) {
        const row = verb === 'DELETE' ? 'OLD' : 'NEW';
        this.db.exec(`CREATE TRIGGER IF NOT EXISTS rev_${table}_${verb} AFTER ${verb} ON ${table}
          BEGIN
            INSERT INTO chat_revisions VALUES (${row}.conversation_id,1)
            ON CONFLICT(conversation_id) DO UPDATE SET revision=revision+1;
          END;`);
      }
    }
    const qCols = tableCols('questions');
    addColIfMissing(qCols, 'fields_json', "ALTER TABLE questions ADD COLUMN fields_json TEXT NOT NULL DEFAULT '[]'");

    const nCols = tableCols('notifications');
    addColIfMissing(nCols, 'retry_count', 'ALTER TABLE notifications ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 0');
    addColIfMissing(nCols, 'last_error', "ALTER TABLE notifications ADD COLUMN last_error TEXT NOT NULL DEFAULT ''");

    addColIfMissing(nCols, 'delivery_id', "ALTER TABLE notifications ADD COLUMN delivery_id TEXT NOT NULL DEFAULT ''");
    this.db.exec(`UPDATE notifications SET delivery_id=lower(hex(randomblob(16))) WHERE delivery_id='';
      CREATE TRIGGER IF NOT EXISTS notification_delivery_id AFTER INSERT ON notifications
      WHEN NEW.delivery_id='' BEGIN
        UPDATE notifications SET delivery_id=lower(hex(randomblob(16))) WHERE id=NEW.id;
      END;`);
    addColIfMissing(nCols, 'lease_token', "ALTER TABLE notifications ADD COLUMN lease_token TEXT NOT NULL DEFAULT ''");
    addColIfMissing(nCols, 'lease_until_ms', 'ALTER TABLE notifications ADD COLUMN lease_until_ms INTEGER NOT NULL DEFAULT 0');

    const dCols = tableCols('dispatches');
    if (addColIfMissing(dCols, 'instance_id', "ALTER TABLE dispatches ADD COLUMN instance_id TEXT NOT NULL DEFAULT ''")) {
      this.db.exec("UPDATE dispatches SET instance_id=lower(hex(randomblob(16)))");
    }
    // Also identify inserts by a different window still running the old build.
    this.db.exec(`CREATE TRIGGER IF NOT EXISTS identify_dispatch AFTER INSERT ON dispatches
      WHEN NEW.instance_id='' BEGIN
        UPDATE dispatches SET instance_id=lower(hex(randomblob(16))) WHERE dispatch_id=NEW.dispatch_id;
      END;`);
    addColIfMissing(dCols, 'owner_birth', "ALTER TABLE dispatches ADD COLUMN owner_birth TEXT NOT NULL DEFAULT ''");
    addColIfMissing(dCols, 'owner_pid', 'ALTER TABLE dispatches ADD COLUMN owner_pid INTEGER NOT NULL DEFAULT 0');
    addColIfMissing(dCols, 'diff_warning', "ALTER TABLE dispatches ADD COLUMN diff_warning TEXT NOT NULL DEFAULT ''");
    addColIfMissing(dCols, 'request_hash', "ALTER TABLE dispatches ADD COLUMN request_hash TEXT NOT NULL DEFAULT ''");
    addColIfMissing(dCols, 'needs_workspace_confirmation', 'ALTER TABLE dispatches ADD COLUMN needs_workspace_confirmation INTEGER NOT NULL DEFAULT 0');
    addColIfMissing(dCols, 'requested_executor', "ALTER TABLE dispatches ADD COLUMN requested_executor TEXT NOT NULL DEFAULT ''");
    addColIfMissing(dCols, 'automation_json', "ALTER TABLE dispatches ADD COLUMN automation_json TEXT NOT NULL DEFAULT ''");
    addColIfMissing(dCols, 'source_identity', "ALTER TABLE dispatches ADD COLUMN source_identity TEXT NOT NULL DEFAULT ''");
    addColIfMissing(dCols, 'worktree_identity', "ALTER TABLE dispatches ADD COLUMN worktree_identity TEXT NOT NULL DEFAULT ''");
    addColIfMissing(dCols, 'turn_meta', "ALTER TABLE dispatches ADD COLUMN turn_meta TEXT NOT NULL DEFAULT '{}'");
    addColIfMissing(dCols, 'batch_id', "ALTER TABLE dispatches ADD COLUMN batch_id TEXT NOT NULL DEFAULT ''");
    addColIfMissing(dCols, 'stop_requested', 'ALTER TABLE dispatches ADD COLUMN stop_requested INTEGER NOT NULL DEFAULT 0');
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

    if (tableCols('task_batches').has('snapshot')) this.migrateBatchNotifications();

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
  }

  getGlobalDefaults(): GlobalDefaults & {updatedMs:number} {
    const row = this.db.prepare('SELECT data_json, updated_ms FROM global_defaults WHERE id = 1').get() as
      | { data_json: string; updated_ms: number }
      | undefined;
    return {
      ...DEFAULT_GLOBAL_SETTINGS,
      ...safeJson<Partial<GlobalDefaults>>(row?.data_json, {}),
      updatedMs: Number(row?.updated_ms || 0),
    };
  }

  saveGlobalDefaults(patch: Partial<GlobalDefaults>): GlobalDefaults & {updatedMs:number} {
    const {updatedMs, ...current} = this.getGlobalDefaults();
    const next: GlobalDefaults = { ...current, ...patch };
    this.db
      .prepare('UPDATE global_defaults SET data_json = ?, updated_ms = MAX(updated_ms + 1, ?) WHERE id = 1')
      .run(JSON.stringify(next), Date.now());
    return this.getGlobalDefaults();
  }

  private storedChatSettings(cid: string): ChatSettings | undefined {
    if (cid === '_global') return;
    const row = this.db
      .prepare('SELECT data_json, updated_ms FROM chat_settings WHERE conversation_id = ?')
      .get(cid) as { data_json: string; updated_ms: number } | undefined;
    if (!row) return;
    return {
      ...DEFAULT_GLOBAL_SETTINGS,
      ...safeJson<Partial<ChatSettings>>(row.data_json, {}),
      conversationId: cid,
      updatedMs: row.updated_ms,
    };
  }

  getChatSettings(conversationId: string): ChatSettings {
    const cid = conversationId || '_global';
    return this.storedChatSettings(cid) ?? { ...this.getGlobalDefaults(), conversationId: cid };
  }

  // Equal settings or timestamps do not imply inheritance. Only the presence
  // of a per-chat row determines whether a global save affects this chat.
  getSettingsSnapshot(conversationId: string) {
    const stored = this.storedChatSettings(conversationId);
    const globalDefaults = this.getGlobalDefaults();
    return {
      settings: stored ?? { ...globalDefaults, conversationId },
      globalDefaults,
      inheritsGlobalDefaults: !stored,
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
      automation: row.automation_json ? JSON.parse(String(row.automation_json)) : undefined,
      ...safeJson<TurnMetadata>(row.turn_meta,{}),
      batchId: String(row.batch_id || '') || undefined,
      instanceId: String(row.instance_id),
      dispatchId: String(row.dispatch_id),
      conversationId: String(row.conversation_id),
      parentDispatchId: String(row.parent_dispatch_id || ''),
      executor: (row.executor as Executor | '') || '',
      status: row.status as TaskStatus,
      mode: (row.mode as TaskMode) || 'write',
      prompt: String(row.prompt || ''),
      attachmentNames: safeJson<string[]>(row.attachments_json, []),
      needsWorkspaceConfirmation: Boolean(row.needs_workspace_confirmation),
      requestedExecutor: (row.requested_executor as Executor) || undefined,
      diffWarning: String(row.diff_warning || ''),
      title: String(row.title || ''),
      sourceCwd: String(row.source_cwd || ''),
      workdir: String(row.workdir || ''),
      workspaceKind: (row.workspace_kind as WorkspaceKind) || 'in-place',
      sourceIdentity: row.source_identity ? String(row.source_identity) : undefined,
      worktreeIdentity: row.worktree_identity ? String(row.worktree_identity) : undefined,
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

  // Terminal callbacks can be replayed from memory. Do not spend the normal
  // five-second busy timeout blocking unrelated RPCs while another writer runs.
  tryWrite(fn: () => void): boolean {
    if (this.inWrite) {
      fn();
      return true;
    }
    const timeout = Number(this.db.prepare('PRAGMA busy_timeout').get()?.timeout ?? 5000);
    this.db.exec('PRAGMA busy_timeout=0');
    try {
      this.withWriteLock(fn);
      return true;
    } catch (err) {
      if (isDatabaseBusy(err)) return false;
      throw err;
    } finally {
      this.db.exec('PRAGMA busy_timeout=' + timeout);
    }
  }

  // Callbacks are synchronous: no lock is held while waiting for a CLI or network.
  withWriteLock<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    this.inWrite = true;
    try {
      const value = fn();
      this.db.exec('COMMIT');
      return value;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    } finally {
      this.inWrite = false;
    }
  }

  createDispatch(rec: DispatchRecord, instanceId = randomUUID()): DispatchRecord {
    this.batchRows.checkReservation(rec.dispatchId, instanceId);
    this.db
      .prepare(
        `INSERT INTO dispatches (
          instance_id, dispatch_id, conversation_id, parent_dispatch_id, executor, status, mode,
          prompt, title, source_cwd, workdir, workspace_kind, workspace_mode_requested,
          base_commit, model, effort, codex_speed, codex_sandbox, codex_approval,
          opencode_agent, native_session_id, native_turn_id, native_owned, native_owned_verified,
          events_json, plan_json, plan_explanation, diffs_json, context_json, tokens_json,
          final_message, error, compacting_state, compacting_error,
          created_ms, started_ms, ended_ms, updated_ms, revision, notify_parent,
          event_count, diff_count, attachments_json, owner_pid, owner_birth, diff_warning, request_hash, needs_workspace_confirmation, requested_executor,
          automation_json, batch_id, worktree_identity, source_identity, turn_meta
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, 1,
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
        )`,
      )
      .run(
        instanceId,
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
        rec.status === 'running' ? birth : '',
        rec.diffWarning || '',
        rec.requestHash || '',
        rec.needsWorkspaceConfirmation ? 1 : 0,
        rec.requestedExecutor || '',
        rec.automation ? JSON.stringify(rec.automation) : '',
        rec.batchId || '',
        rec.worktreeIdentity || '',
        rec.sourceIdentity || '',
        turnMetadata(rec),
      );
    rec.instanceId = instanceId;
    return rec;
  }

  updateJob(): UpdateJob | null {
    const job = this.getKV<UpdateJob>('updates.job')?.value;
    if (!job || !Array.isArray(job.components) || !alive(job.owner, job.birth)) return null;
    return job;
  }

  isUpdating(executor: string): boolean {
    const job = this.updateJob();
    if (job?.kind === 'install' && (job.components.includes('supervisor') ||
        (executor === 'codex' || executor === 'opencode') && job.components.includes(executor))) return true;
    // If an updater died, its installer group may outlive the database lease.
    // Keep dispatches fenced until owner recovery confirms the group is gone.
    const workers = this.db.prepare("SELECT pid,birth FROM managed_workers WHERE kind='update' AND role=?").all(executor);
    return workers.some(w => alive(Number(w.pid),String(w.birth)) || liveGroup(Number(w.pid)));
  }

  assertUpdateIdle(executor: string): void {
    if (this.isUpdating(executor)) throw new Error('正在更新组件，请稍后重试。');
  }

  // Read again inside the same BEGIN IMMEDIATE that reserves the updater.
  // Pending approvals and operations in *any* window protect their CLI.
  updateBlock(component: UpdateComponent): string | undefined {
    if (this.batchRows.isBusy()) return '有任务组正在运行或等待确认，请先完成或停止任务组。';
    const all = component === 'supervisor';
    const where = all ? '' : ' AND executor=?';
    const args = all ? [] : [component];
    if (this.db.prepare(`SELECT 1 FROM dispatches WHERE (status='running'
          OR compacting_state IN ('running','queued'))${where} LIMIT 1`).get(...args) ||
        this.db.prepare("SELECT 1 FROM questions WHERE status='open'" + where + ' LIMIT 1').get(...args) ||
        this.db.prepare('SELECT 1 FROM session_operations WHERE owner_pid>0' + where + ' LIMIT 1').get(...args)) {
      return '有任务、审批或会话操作尚未完成。';
    }
    if (component !== 'codex' && this.db.prepare('SELECT 1 FROM pending_reverts LIMIT 1').get()) {
      return '有待处理的 OpenCode 回滚，请先在原任务的 Diff 页核对。';
    }
    const workers = this.db.prepare("SELECT owner_pid, role, kind, pid, birth FROM managed_workers" +
      (all ? '' : ' WHERE role=?')).all(...args);
    for (const worker of workers) {
      if (worker.owner_pid === process.pid && worker.role === 'opencode' && worker.kind === 'serve') continue;
      if (!alive(Number(worker.pid), String(worker.birth)) && !liveGroup(Number(worker.pid))) continue;
      return worker.owner_pid === process.pid ? '正在使用该组件，请稍后重试。' :
        '其他窗口正在使用该组件，请等待任务完成或在对应窗口释放空闲进程。';
    }
  }

  changeStamp(conversationId: string): number {
    return Number(this.db.prepare('SELECT revision FROM chat_revisions WHERE conversation_id=?')
      .get(conversationId)?.revision || 0);
  }

  // A native stage mutates the checkout before the final commit. The
  // reservation must survive both daemon recycling and MCP process exits.
  pendingRevert(sessionId: string) {
    return this.db.prepare(`SELECT dispatch_id AS dispatchId, stage_id AS stageId,
      snapshot_digest AS digest FROM pending_reverts WHERE native_session_id=?`).get(sessionId) as
      {dispatchId:string;stageId:string;digest:string} | undefined;
  }

  stagedRevertIds(): Set<string> {
    return new Set(this.db.prepare('SELECT dispatch_id FROM pending_reverts').all().map(row => String(row.dispatch_id)));
  }

  holdRevert(rec: Pick<DispatchRecord,'nativeSessionId'|'dispatchId'>, digest = ''): string {
    const prior = this.pendingRevert(rec.nativeSessionId);
    if (prior?.dispatchId === rec.dispatchId && (prior.digest === digest || !digest)) return prior.stageId;
    if (prior && prior.dispatchId !== rec.dispatchId) throw new Error('请在原派单中核对已暂存的回滚。');
    const stageId = randomUUID();
    this.db.prepare(`INSERT INTO pending_reverts(native_session_id,dispatch_id,stage_id,snapshot_digest)
      VALUES (?,?,?,?) ON CONFLICT(native_session_id) DO UPDATE SET
      stage_id=excluded.stage_id,snapshot_digest=excluded.snapshot_digest`)
      .run(rec.nativeSessionId,rec.dispatchId,stageId,digest);
    this.db.prepare('UPDATE dispatches SET revision=revision+1 WHERE dispatch_id=?').run(rec.dispatchId);
    return stageId;
  }

  releaseRevert(rec: Pick<DispatchRecord,'nativeSessionId'|'dispatchId'>): void {
    const changed = this.db.prepare('DELETE FROM pending_reverts WHERE native_session_id=? AND dispatch_id=?')
      .run(rec.nativeSessionId,rec.dispatchId);
    if (changed.changes) this.db.prepare('UPDATE dispatches SET revision=revision+1 WHERE dispatch_id=?').run(rec.dispatchId);
  }

  // All claim/check/commit operations are made inside a synchronous write transaction.
  assertSessionsFree(rows: readonly {executor: string; nativeSessionId: string}[], resolvingRevert?: string): void {
    const stmt = this.db.prepare('SELECT operation FROM session_operations WHERE executor=? AND native_session_id=?');
    for (const rec of rows) {
      if (!rec.nativeSessionId || !rec.executor) continue;
      const pending = rec.executor === 'opencode' && this.pendingRevert(rec.nativeSessionId);
      if (pending && pending.dispatchId !== resolvingRevert) {
        throw new Error('会话有待处理的回滚，请先在原任务的 Diff 页核对并提交或取消。');
      }
      const current = stmt.get(rec.executor, rec.nativeSessionId);
      if (current) throw new Error(current.operation === 'delete'
        ? '该原生会话正在清理或上次清理中断，请核对清理结果后重试。' : '该原生会话正在压缩或执行其他操作，请稍后重试。');
    }
  }

  claimSession(rec: Pick<DispatchSummary, 'executor' | 'nativeSessionId' | 'dispatchId'>,
    operation: 'delete' | 'compact' | 'fork' | 'revert'): string {
    if (!rec.executor || !rec.nativeSessionId) throw new Error('缺少原生会话。');
    this.assertUpdateIdle(rec.executor);
    if (operation === 'delete') this.clearInterruptedDeletion(rec);
    this.assertSessionsFree([rec],operation === 'revert' ? rec.dispatchId : undefined);
    const token = randomUUID();
    this.db.prepare('INSERT INTO session_operations VALUES (?,?,?,?,?,?,?)')
      .run(rec.executor, rec.nativeSessionId, operation, token, process.pid, birth, rec.dispatchId);
    return token;
  }

  clearInterruptedDeletion(rec: Pick<DispatchSummary, 'executor' | 'nativeSessionId'>): void {
    this.db.prepare(`DELETE FROM session_operations WHERE executor=? AND native_session_id=?
      AND operation='delete' AND owner_pid=0`).run(rec.executor,rec.nativeSessionId);
  }

  markDeletionUncertain(token:string): void {
    if (this.closed) return;
    this.withWriteLock(() => {
      this.db.prepare(`UPDATE dispatches SET error='上次原生清理未确认，请核对后重新清理。', updated_ms=?,revision=revision+1
        WHERE dispatch_id=(SELECT dispatch_id FROM session_operations WHERE token=? AND operation='delete')`).run(Date.now(),token);
      this.db.prepare("UPDATE session_operations SET owner_pid=0 WHERE token=? AND operation='delete'").run(token);
    });
  }

  releaseSession(token: string): void {
    if (!this.closed) this.db.prepare('DELETE FROM session_operations WHERE token=? AND owner_pid=? AND owner_birth=?')
      .run(token,process.pid,birth);
  }

  busySessions(): Set<string> {
    return new Set(this.db.prepare(`SELECT executor,native_session_id FROM session_operations WHERE owner_pid>0
      UNION SELECT 'opencode',native_session_id FROM pending_reverts`)
      .all().map(r => r.executor + ':' + r.native_session_id));
  }

  dispatchVersion(id: string): Pick<DispatchRecord, 'instanceId' | 'conversationId' | 'sourceCwd' | 'workdir' | 'workspaceKind' | 'revision' | 'status' | 'executor' | 'requestedExecutor'> | null {
    if (this.closed) return null;
    const row = this.db.prepare(
      'SELECT instance_id, conversation_id, source_cwd, workdir, workspace_kind, revision, status, executor, requested_executor FROM dispatches WHERE dispatch_id = ?',
    ).get(id);
    return row ? {
      instanceId: String(row.instance_id), conversationId: String(row.conversation_id), sourceCwd: String(row.source_cwd),
      executor: (row.executor as Executor | '') || '',
      requestedExecutor: (row.requested_executor as Executor) || undefined,
      workspaceKind: row.workspace_kind as WorkspaceKind,
      workdir: String(row.workdir), revision: Number(row.revision), status: row.status as TaskStatus,
    } : null;
  }

  suppressAutoContinue(dispatchId: string): void {
    this.db.prepare('UPDATE dispatches SET stop_requested=1 WHERE dispatch_id=?').run(dispatchId);
  }

  canAutoContinue(dispatchId: string): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM dispatches
      WHERE dispatch_id=? AND stop_requested=0 AND status='completed' AND native_session_id<>''`).get(dispatchId));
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
          executor = ?, status = ?, mode = ?, workdir = ?, workspace_kind = ?, base_commit = ?, turn_meta = ?,
          model = ?, effort = ?, codex_speed = ?, codex_sandbox = ?, codex_approval = ?,
          opencode_agent = ?, native_session_id = ?, native_turn_id = ?, native_owned = ?, native_owned_verified = 1,
          events_json = ?, plan_json = ?, plan_explanation = ?, diffs_json = ?, context_json = ?, tokens_json = ?,
          final_message = ?, error = ?, compacting_state = ?, compacting_error = ?,
          started_ms = ?, ended_ms = ?, updated_ms = ?, revision = ?,
          event_count = ?, diff_count = ?, attachments_json = ?, diff_warning = ?, needs_workspace_confirmation = ?,
          worktree_identity = CASE WHEN status = 'pending' AND ? = 'running' THEN ? ELSE worktree_identity END,
          owner_birth = CASE WHEN status = 'pending' AND ? = 'running' THEN ? ELSE owner_birth END,
          owner_pid = CASE WHEN status = 'pending' AND ? = 'running' THEN ? ELSE owner_pid END
        WHERE dispatch_id = ?`,
      )
      .run(
        current.executor,
        current.status,
        current.mode,
        current.workdir,
        current.workspaceKind,
        current.baseCommit,
        turnMetadata(current),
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
        current.worktreeIdentity || '',
        current.status,
        birth,
        current.status,
        process.pid,
        dispatchId,
      );
    return current;
  }

  private mapDispatchSummaryRow(row: Record<string, unknown>): DispatchRecord {
    return {
      automation: row.automation_json ? JSON.parse(String(row.automation_json)) : undefined,
      ...safeJson<TurnMetadata>(row.turn_meta,{}),
      batchId: String(row.batch_id || '') || undefined,
      instanceId: String(row.instance_id),
      dispatchId: String(row.dispatch_id),
      conversationId: String(row.conversation_id),
      parentDispatchId: String(row.parent_dispatch_id || ''),
      executor: (row.executor as Executor | '') || '',
      status: row.status as TaskStatus,
      mode: (row.mode as TaskMode) || 'write',
      prompt: String(row.prompt || ''),
      attachmentNames: safeJson<string[]>(row.attachments_json, []),
      needsWorkspaceConfirmation: Boolean(row.needs_workspace_confirmation),
      requestedExecutor: (row.requested_executor as Executor) || undefined,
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
          executor = ?, status = ?, mode = ?, workdir = ?, workspace_kind = ?, base_commit = ?, turn_meta = ?,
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
        rec.mode,
        rec.workdir,
        rec.workspaceKind,
        rec.baseCommit,
        turnMetadata(rec),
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
    priorityOnly?: boolean;
    priorityFocus?: string;
    /** Return lightweight metadata rows (no events/diffs/finalMessage/context JSON parsing). */
    summary?: boolean;
    /** When summary=true, fetch full payload only for these dispatch IDs (e.g. selected/focused task). */
    includeFullIds?: Set<string>;
  } = {}): DispatchRecord[] {
    const limit = opts.noLimit ? Number.POSITIVE_INFINITY : Math.max(1, Math.min(opts.limit ?? 50, 100001));
    const q = opts.query?.trim().toLowerCase() || '';
    const summary = Boolean(opts.summary);
    const includeFullIds = opts.includeFullIds;
    const needsFullScan = Boolean(q || opts.filter || opts.noLimit || opts.priorityOnly);
    const summaryCols = `dispatch_id, instance_id, conversation_id, parent_dispatch_id, executor, status, mode, automation_json, batch_id, turn_meta,
      CASE WHEN status = 'pending' THEN prompt ELSE substr(prompt, 1, 400) END AS prompt,
      attachments_json, diff_warning, needs_workspace_confirmation, requested_executor, title, source_cwd, workdir, workspace_kind, workspace_mode_requested,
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
    const priority = opts.priorityOnly ? `AND (status IN ('running','pending') OR compacting_state IN ('running','queued')
      OR dispatch_id=? OR dispatch_id IN (SELECT dispatch_id FROM pending_reverts)
      OR dispatch_id IN (SELECT dispatch_id FROM questions WHERE conversation_id=? AND status='open'))` : '';
    const metaRows = this.db.prepare(
      'SELECT ' + metaCols + ' FROM dispatches ' +
      (opts.conversationId ? 'WHERE conversation_id = ? ' + priority + ' ORDER BY created_ms DESC, rowid DESC' : 'ORDER BY updated_ms DESC, rowid DESC'),
    ).iterate(...(opts.conversationId ? [opts.conversationId, ...(priority ? [opts.priorityFocus || '',opts.conversationId] : [])] : []));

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

  listDispatchesByNativeSession(executor: string, nativeSessionId: string): DispatchSummary[] {
    if (!executor || !nativeSessionId) return [];
    return this.listDispatchSummaries(undefined, { executor, nativeSessionId });
  }

  hasOtherNativeSessionReference(executor: string, nativeSessionId: string, excludingIds: Set<string>): boolean {
    if (!executor || !nativeSessionId) return false;
    const rows = this.db
      .prepare('SELECT dispatch_id FROM dispatches WHERE executor = ? AND native_session_id = ?')
      .all(executor, nativeSessionId) as Array<{ dispatch_id: string }>;
    return rows.some((r) => !excludingIds.has(String(r.dispatch_id)));
  }

  listDispatchSummaries(conversationId?: string, session?: {executor:string; nativeSessionId:string}): DispatchSummary[] {
    const rows = this.db
      .prepare(
        `SELECT dispatch_id, instance_id, conversation_id, parent_dispatch_id, executor, status, title,
                requested_executor, needs_workspace_confirmation,
                source_cwd, workdir, workspace_kind, native_session_id, native_owned,
                native_owned_verified, compacting_state, created_ms, updated_ms
         FROM dispatches ${session ? 'WHERE executor=? AND native_session_id=?' : conversationId ? 'WHERE conversation_id = ?' : ''}
         ORDER BY created_ms DESC, rowid DESC`,
      )
      .all(...(session ? [session.executor,session.nativeSessionId] : conversationId ? [conversationId] : [])) as Record<string, unknown>[];
    return rows.map((r) => ({
      dispatchId: String(r.dispatch_id || ''),
      instanceId: String(r.instance_id),
      conversationId: String(r.conversation_id || ''),
      parentDispatchId: String(r.parent_dispatch_id || ''),
      executor: (r.executor || '') as Executor | '',
      requestedExecutor: (r.requested_executor as Executor) || undefined,
      needsWorkspaceConfirmation: Boolean(r.needs_workspace_confirmation),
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

  batchResult(conversationId: string, cwd: string, batchId: string, dispatchId: string, instanceId: string, limit: number): string | undefined {
    // Read only the bounded result, never the full event or patch payload.
    const row = this.db.prepare(`SELECT substr(final_message, 1, ?) AS result FROM dispatches
      WHERE conversation_id=? AND source_cwd=? AND batch_id=? AND dispatch_id=? AND instance_id=? AND status='completed'
        AND NOT coalesce(json_extract(turn_meta,'$.reviewStale'),0)
        AND NOT coalesce(json_extract(turn_meta,'$.resultStale'),0)`)
      .get(limit, conversationId, cwd, batchId, dispatchId, instanceId);
    return row && String(row.result ?? '');
  }

  listRunningDispatches() {
    return this.db.prepare(`SELECT dispatch_id AS dispatchId, executor, native_session_id AS nativeSessionId, mode,
      workdir, workspace_kind AS workspaceKind, source_cwd AS sourceCwd,
      json_type(turn_meta,'$.reviewTarget')='object' AS reviewing FROM dispatches
      WHERE status='running' OR dispatch_id IN (SELECT dispatch_id FROM session_operations WHERE operation='revert')
        OR dispatch_id IN (SELECT dispatch_id FROM pending_reverts)`)
      .all() as Array<{reviewing?:number} & Pick<DispatchRecord,'dispatchId'|'executor'|'nativeSessionId'|'mode'|'workdir'|'workspaceKind'|'sourceCwd'>>;
  }

  latestRevertTarget(rec: DispatchRecord): DispatchRecord | null {
    // A failed resume rejected before it got a native message (including
    // discovery of a legacy stage) must not make the real target unreachable.
    const latest = this.db.prepare(`SELECT dispatch_id FROM dispatches WHERE conversation_id=?
      AND executor='opencode' AND native_session_id=? AND NOT (status='failed' AND native_turn_id='')
      ORDER BY created_ms DESC, rowid DESC LIMIT 1`).get(rec.conversationId,rec.nativeSessionId);
    return latest ? this.getDispatch(String(latest.dispatch_id)) : null;
  }

  findLatestInLineage(
    dispatchId: string,
    dirFilter?: (rec: Pick<DispatchRecord, 'sourceCwd' | 'workdir'>) => boolean,
  ): DispatchRecord | null {
    const start = this.db.prepare('SELECT conversation_id, executor, native_session_id FROM dispatches WHERE dispatch_id=?').get(dispatchId);
    if (!start) return null;
    if (start.native_session_id) {
      const rows = this.db.prepare(`SELECT dispatch_id, source_cwd, workdir FROM dispatches
        WHERE conversation_id=? AND executor=? AND native_session_id=? ORDER BY created_ms DESC, rowid DESC`)
        .iterate(start.conversation_id, start.executor, start.native_session_id);
      for (const row of rows) {
        if (!dirFilter || dirFilter({sourceCwd:String(row.source_cwd),workdir:String(row.workdir)})) {
          return this.getDispatch(String(row.dispatch_id));
        }
      }
    }
    return this.getDispatch(dispatchId);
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

  recoverOwners(): Recovery {
    return this.withWriteLock(() => {
      const result = this.ownership.reconcile();
      for (const id of result.recovered) {
        this.expireQuestionsForDispatch(id);
        this.cancelPendingNotificationsForDispatch(id);
      }
      return result;
    });
  }

  deleteDispatch(dispatchId: string): boolean {
    return this.deleteDispatches([dispatchId]) > 0;
  }

  deleteDispatches(ids: string[], verify?: () => void): number {
    const deleted = this.withWriteLock(() => {
      verify?.();
      return this.deleteRows(ids);
    });
    this.retryAttachmentCleanup();
    return deleted.length;
  }

  // Queue in the same transaction as cancellation or deletion. A crash after
  // commit must leave enough information to clean only this instance later.
  queueAttachmentCleanup(row: Pick<DispatchRecord,'dispatchId'|'instanceId'|'conversationId'|'requestHash'>): void {
    const keys = [attachmentKey(row)];
    if (!row.requestHash?.startsWith('v2:')) keys.push(legacyAttachmentKey(row.dispatchId));
    for (const key of keys) {
      try {
        if (!fs.lstatSync(path.join(this.dataDir, 'attachments', key), {throwIfNoEntry:false})) continue;
      } catch { /* Permission failures also need a durable retry. */ }
      this.db.prepare('INSERT OR IGNORE INTO attachment_cleanup VALUES (?)').run(key);
    }
  }

  retryAttachmentCleanup(): number {
    const rows = this.db.prepare('SELECT directory_key FROM attachment_cleanup').all();
    const finished: string[] = [];
    for (const {directory_key} of rows) {
      const key = String(directory_key);
      try {
        removeDispatchAttachments(this.dataDir, key);
        finished.push(key);
      } catch { /* Remain queued for the next cleanup or restart. */ }
    }
    if (finished.length) this.tryWrite(() => {
      const drop = this.db.prepare('DELETE FROM attachment_cleanup WHERE directory_key=?');
      for (const key of finished) drop.run(key);
    });
    return rows.length - finished.length;
  }

  /** Caller holds the write lock. File cleanup must wait until the commit succeeds. */
  deleteRows(ids: string[]): string[] {
    const questions = this.db.prepare('DELETE FROM questions WHERE dispatch_id = ?');
    const notifications = this.db.prepare('DELETE FROM notifications WHERE dispatch_id = ?');
    const summaries = this.db.prepare(`DELETE FROM notifications WHERE id IN
      (SELECT notification_id FROM batch_notification_members WHERE instance_id=?)`);
    const dispatch = this.db.prepare('DELETE FROM dispatches WHERE dispatch_id = ? RETURNING conversation_id, instance_id, request_hash');
    const deleted: string[] = [];
    for (const id of ids) {
      questions.run(id);
      notifications.run(id);
      const row = dispatch.get(id);
      if (row) {
        // The group history may already have aged out. Its outbox still
        // contains an excerpt from this precise instance until retired.
        summaries.run(row.instance_id);
        this.queueAttachmentCleanup({ dispatchId:id, conversationId:String(row.conversation_id),
          instanceId:String(row.instance_id), requestHash:String(row.request_hash || '') });
        deleted.push(id);
      }
    }
    return deleted;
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

  cancelNotification(id: string, deliveryId?: string): void {
    if (this.closed) return;
    this.db.prepare("UPDATE notifications SET status = 'cancelled' WHERE id = ? AND status = 'pending' AND (? IS NULL OR delivery_id=?)").run(id,deliveryId ?? null,deliveryId ?? null);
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

  // Older task groups attached the report to one arbitrary dispatch. Only
  // migrate a pending report if its revision and every member still match.
  private migrateBatchNotifications(): void {
    const pending = this.db.prepare(`SELECT id, conversation_id FROM notifications WHERE status='pending'
      AND id GLOB 'batch:*' AND dispatch_id NOT GLOB '@batch:*'`).all();
    if (!pending.length) return;
    const group = this.db.prepare(`SELECT snapshot FROM task_batches
      WHERE batch_id=? AND conversation_id=? AND active=0`);
    const member = this.db.prepare(`SELECT 1 FROM dispatches
      WHERE dispatch_id=? AND instance_id=? AND batch_id=? AND conversation_id=?`);
    for (const row of pending) {
      const id = String(row.id);
      const batchId = id.slice('batch:'.length, id.lastIndexOf(':'));
      const snapshot = group.get(batchId, row.conversation_id)?.snapshot;
      const g = safeJson<{ revision:number; tasks:{dispatchId:string; instanceId?:string}[] } | null>(snapshot, null);
      if (!g || id !== 'batch:' + batchId + ':' + g.revision || !Array.isArray(g.tasks) || !g.tasks.length ||
          g.tasks.some(t => !t || typeof t.dispatchId !== 'string' || (t.instanceId != null &&
            (typeof t.instanceId !== 'string' || !member.get(t.dispatchId,t.instanceId,batchId,row.conversation_id))))) {
        this.db.prepare('DELETE FROM notifications WHERE id=?').run(id);
        continue;
      }
      this.db.prepare('UPDATE notifications SET dispatch_id=? WHERE id=?').run('@batch:' + batchId,id);
      this.linkBatchNotification(id, g.tasks.flatMap(t => t.instanceId ? [t.instanceId] : []));
    }
  }

  private linkBatchNotification(id: string, instances: string[]): void {
    const add = this.db.prepare(`INSERT OR IGNORE INTO batch_notification_members
      (notification_id,instance_id) VALUES (?,?)`);
    for (const instance of instances) add.run(id, instance);
  }

  // Called inside the transaction that commits the terminal batch snapshot.
  enqueueBatchNotification(entry: {
    batchId: string; revision: number; instances: string[];
    conversationId: string; kind: 'completed' | 'failed'; message: string;
  }): void {
    if (!this.inWrite) throw new Error('任务组通知必须与任务组状态在同一事务中保存。');
    const id = 'batch:' + entry.batchId + ':' + entry.revision;
    // '@' cannot occur in a dispatch ID, even when group and task names match.
    this.enqueueNotification({ id, dispatchId:'@batch:' + entry.batchId, conversationId:entry.conversationId,
      kind:entry.kind, message:entry.message });
    this.linkBatchNotification(id, entry.instances);
  }

  withdrawBatchNotification(batchId: string, revision: number): void {
    this.db.prepare("DELETE FROM notifications WHERE status='pending' AND id=?").run('batch:' + batchId + ':' + revision);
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
        `INSERT OR IGNORE INTO notifications (id, dispatch_id, conversation_id, kind, message, status, attempted_ms, created_ms, delivery_id)
         VALUES (?, ?, ?, ?, ?, 'pending', 0, ?, lower(hex(randomblob(16))))`,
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
    deliveryId: string;
    attemptedMs: number;
    leaseUntilMs: number;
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
      deliveryId: String(r.delivery_id),
      attemptedMs: Number(r.attempted_ms || 0),
      leaseUntilMs: Number(r.lease_until_ms || 0),
      retryCount: Number(r.retry_count || 0),
      createdMs: Number(r.created_ms || 0),
    }));
  }

  // Allow the agentapi timeout (60s), termination and the acknowledgement
  // write to finish even when a replacement notifier is already listening.
  claimNotification(id: string, expectedAttemptedMs: number, deliveryId: string): string | null {
    if (this.closed) return null;
    const token = randomUUID();
    const now = Date.now();
    const res = this.db.prepare(`UPDATE notifications SET attempted_ms=?, lease_token=?, lease_until_ms=?
      WHERE id=? AND status='pending' AND attempted_ms=? AND lease_until_ms<=? AND delivery_id=?`)
      .run(now, token, now + 90_000, id, expectedAttemptedMs, now, deliveryId);
    return Number(res.changes) === 1 ? token : null;
  }

  notificationClaimActive(id: string, token: string): boolean {
    return !this.closed && !!this.db.prepare(`SELECT 1 FROM notifications
      WHERE id=? AND status='pending' AND lease_token=?`).get(id,token);
  }

  markNotificationDelivered(id: string, token: string): boolean {
    if (this.closed) return false;
    const result = this.db.prepare(`UPDATE notifications
      SET status='delivered', last_error='', lease_token='', lease_until_ms=0
      WHERE id=? AND status='pending' AND lease_token=?`).run(id,token);
    return Number(result.changes) === 1;
  }

  markNotificationRetryFailed(id: string, errMsg: string, maxRetries = 10, token = ''): boolean {
    if (this.closed) return false;
    const result = this.db.prepare(`UPDATE notifications SET retry_count=retry_count+1,
      last_error=?, status=CASE WHEN retry_count+1 >= ? THEN 'failed' ELSE 'pending' END,
      attempted_ms=?, lease_token='', lease_until_ms=0
      WHERE id=? AND status='pending' AND lease_token=? RETURNING status`)
      .get(errMsg.slice(0, 500), maxRetries, Date.now(), id, token);
    return result?.status === 'failed';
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
    this.withWriteLock(() => {
      const now = Date.now();
      this.db.prepare('INSERT OR REPLACE INTO notifier_instances VALUES(?,?,?,?)').run(pid,birth,port,now);
      // Preserve the endpoint for still-running servers from previous releases.
      this.db.prepare('INSERT OR REPLACE INTO notifier_listener VALUES (1,?,?,?)').run(port,pid,now);
    });
  }

  unregisterNotifierListener(pid: number): void {
    this.withWriteLock(() => {
      this.db.prepare('DELETE FROM notifier_instances WHERE pid=? AND birth=?').run(pid,birth);
      if (this.db.prepare('DELETE FROM notifier_listener WHERE id=1 AND pid=?').run(pid).changes) {
        const next = this.getActiveNotifierListener();
        if (next) this.db.prepare('INSERT INTO notifier_listener VALUES(1,?,?,?)').run(next.port,next.pid,Date.now());
      }
    });
  }

  getActiveNotifierListener(): { port: number; pid: number } | null {
    if (this.closed) return null;
    const instances = this.db.prepare(`SELECT pid,port,birth FROM notifier_instances ORDER BY updated_ms DESC, pid DESC`).all();
    for (const row of instances) {
      if (alive(Number(row.pid),String(row.birth))) return {pid:Number(row.pid),port:Number(row.port)};
      this.db.prepare('DELETE FROM notifier_instances WHERE pid=? AND birth=?').run(row.pid,row.birth);
      this.db.prepare('DELETE FROM notifier_listener WHERE pid=? AND port=?').run(row.pid,row.port);
    }
    const legacy = this.db.prepare('SELECT port,pid FROM notifier_listener WHERE id=1').get();
    return legacy && alive(Number(legacy.pid)) ? {pid:Number(legacy.pid),port:Number(legacy.port)} : null;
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
