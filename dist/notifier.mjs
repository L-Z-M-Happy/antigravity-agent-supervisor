import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);

// src/notifier.ts
import { execFile } from "node:child_process";
import dgram from "node:dgram";
import fs3 from "node:fs";
import os2 from "node:os";
import path3 from "node:path";
import { DatabaseSync as DatabaseSync2 } from "node:sqlite";

// src/store.ts
import fs2 from "node:fs";
import os from "node:os";
import path2 from "node:path";
import { DatabaseSync } from "node:sqlite";

// src/attachments.ts
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
function dispatchDirectory(dataDir, dispatchId) {
  const key = createHash("sha256").update(dispatchId).digest("hex");
  return path.resolve(dataDir, "attachments", key);
}
function removeAttachments(directory) {
  try {
    fs.rmSync(directory, { recursive: true, force: true });
  } catch (error) {
    console.error("Agent\u76D1\u7BA1\u5668\u6E05\u7406\u9644\u4EF6\u5931\u8D25:", error);
  }
}
function removeDispatchAttachments(dataDir, dispatchId) {
  removeAttachments(dispatchDirectory(dataDir, dispatchId));
}

// src/store.ts
function resolveDataDir() {
  const fromEnv = process.env.AGENT_SUPERVISOR_DATA_DIR?.trim();
  const dir = fromEnv || path2.join(os.homedir(), ".gemini", "antigravity", "plugin_data", "agent-supervisor");
  fs2.mkdirSync(dir, { recursive: true });
  return dir;
}
var DEFAULT_GLOBAL_SETTINGS = {
  executor: "ask",
  workspaceMode: "auto",
  codexPolicy: "inherit",
  codexModel: "",
  codexEffort: "",
  codexSpeed: "inherit",
  codexSandbox: "inherit",
  codexApproval: "inherit",
  opencodePolicy: "inherit",
  opencodeModel: "",
  opencodeVariant: "",
  opencodeAgent: ""
};
function safeJson(raw, fallback) {
  if (typeof raw !== "string" || !raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}
var SupervisorStore = class {
  dataDir;
  dbPath;
  db;
  closed = false;
  constructor(dataDir) {
    this.dataDir = dataDir || resolveDataDir();
    fs2.mkdirSync(this.dataDir, { recursive: true });
    this.dbPath = path2.join(this.dataDir, "supervisor.sqlite");
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.initSchema();
  }
  initSchema() {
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
        native_owned INTEGER NOT NULL DEFAULT 1,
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
    const safeAlter = (sql) => {
      try {
        this.db.exec(sql);
      } catch {
      }
    };
    safeAlter("ALTER TABLE questions ADD COLUMN fields_json TEXT NOT NULL DEFAULT '[]'");
    safeAlter("ALTER TABLE notifications ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 0");
    safeAlter("ALTER TABLE notifications ADD COLUMN last_error TEXT NOT NULL DEFAULT ''");
    safeAlter("ALTER TABLE dispatches ADD COLUMN notify_parent INTEGER NOT NULL DEFAULT 1");
    safeAlter("ALTER TABLE dispatches ADD COLUMN plan_json TEXT NOT NULL DEFAULT '[]'");
    safeAlter("ALTER TABLE dispatches ADD COLUMN native_owned INTEGER NOT NULL DEFAULT 1");
    const row = this.db.prepare("SELECT id FROM global_defaults WHERE id = 1").get();
    if (!row) {
      this.db.prepare("INSERT INTO global_defaults (id, data_json, updated_ms) VALUES (1, ?, ?)").run(JSON.stringify(DEFAULT_GLOBAL_SETTINGS), Date.now());
    }
  }
  getGlobalDefaults() {
    const row = this.db.prepare("SELECT data_json FROM global_defaults WHERE id = 1").get();
    return { ...DEFAULT_GLOBAL_SETTINGS, ...safeJson(row?.data_json, {}) };
  }
  saveGlobalDefaults(patch) {
    const next = { ...this.getGlobalDefaults(), ...patch };
    this.db.prepare("UPDATE global_defaults SET data_json = ?, updated_ms = ? WHERE id = 1").run(JSON.stringify(next), Date.now());
    return next;
  }
  getChatSettings(conversationId) {
    const cid = conversationId || "_global";
    const row = this.db.prepare("SELECT data_json, updated_ms FROM chat_settings WHERE conversation_id = ?").get(cid);
    if (row) {
      const parsed = safeJson(row.data_json, {});
      return {
        ...DEFAULT_GLOBAL_SETTINGS,
        ...parsed,
        conversationId: cid,
        updatedMs: row.updated_ms
      };
    }
    const defaultsRow = this.db.prepare("SELECT data_json, updated_ms FROM global_defaults WHERE id = 1").get();
    const defaults = { ...DEFAULT_GLOBAL_SETTINGS, ...safeJson(defaultsRow?.data_json, {}) };
    return {
      ...defaults,
      conversationId: cid,
      updatedMs: Number(defaultsRow?.updated_ms || 0)
    };
  }
  saveChatSettings(conversationId, patch) {
    const cid = conversationId || "_global";
    const current = this.getChatSettings(cid);
    const now = Date.now();
    const next = {
      ...current,
      ...patch,
      conversationId: cid,
      updatedMs: now
    };
    this.db.prepare(
      `INSERT INTO chat_settings (conversation_id, data_json, updated_ms)
         VALUES (?, ?, ?)
         ON CONFLICT(conversation_id) DO UPDATE SET data_json = excluded.data_json, updated_ms = excluded.updated_ms`
    ).run(cid, JSON.stringify(next), now);
    if (cid === "_global") {
      const { conversationId: _c, updatedMs: _u, ...globalPatch } = next;
      this.saveGlobalDefaults(globalPatch);
    }
    return next;
  }
  mapDispatchRow(row) {
    return {
      dispatchId: String(row.dispatch_id),
      conversationId: String(row.conversation_id),
      parentDispatchId: String(row.parent_dispatch_id || ""),
      executor: row.executor || "",
      status: row.status,
      mode: row.mode || "write",
      prompt: String(row.prompt || ""),
      title: String(row.title || ""),
      sourceCwd: String(row.source_cwd || ""),
      workdir: String(row.workdir || ""),
      workspaceKind: row.workspace_kind || "in-place",
      workspaceModeRequested: row.workspace_mode_requested || "",
      baseCommit: String(row.base_commit || ""),
      model: String(row.model || ""),
      effort: String(row.effort || ""),
      codexSpeed: row.codex_speed || "inherit",
      codexSandbox: row.codex_sandbox || "inherit",
      codexApproval: row.codex_approval || "inherit",
      opencodeAgent: String(row.opencode_agent || ""),
      nativeSessionId: String(row.native_session_id || ""),
      nativeTurnId: String(row.native_turn_id || ""),
      nativeOwned: row.native_owned == null ? true : Number(row.native_owned) !== 0,
      events: safeJson(row.events_json, []),
      planSteps: safeJson(row.plan_json, []),
      diffs: safeJson(row.diffs_json, []),
      contextUsage: safeJson(row.context_json, null),
      tokens: safeJson(row.tokens_json, null),
      finalMessage: String(row.final_message || ""),
      error: String(row.error || ""),
      compactingState: row.compacting_state || "idle",
      compactingError: String(row.compacting_error || ""),
      createdMs: Number(row.created_ms || 0),
      startedMs: row.started_ms == null ? null : Number(row.started_ms),
      endedMs: row.ended_ms == null ? null : Number(row.ended_ms),
      updatedMs: Number(row.updated_ms || 0),
      revision: Number(row.revision || 1),
      notifyParent: row.notify_parent == null ? true : Number(row.notify_parent) !== 0
    };
  }
  createDispatch(rec) {
    this.db.prepare(
      `INSERT INTO dispatches (
          dispatch_id, conversation_id, parent_dispatch_id, executor, status, mode,
          prompt, title, source_cwd, workdir, workspace_kind, workspace_mode_requested,
          base_commit, model, effort, codex_speed, codex_sandbox, codex_approval,
          opencode_agent, native_session_id, native_turn_id, native_owned,
          events_json, plan_json, diffs_json, context_json, tokens_json,
          final_message, error, compacting_state, compacting_error,
          created_ms, started_ms, ended_ms, updated_ms, revision, notify_parent
        ) VALUES (
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?
        )`
    ).run(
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
      rec.notifyParent === false ? 0 : 1
    );
    return rec;
  }
  getDispatch(dispatchId) {
    if (this.closed) return null;
    const row = this.db.prepare("SELECT * FROM dispatches WHERE dispatch_id = ?").get(dispatchId);
    return row ? this.mapDispatchRow(row) : null;
  }
  updateDispatch(dispatchId, mutator, minRevision = 0) {
    if (this.closed) return null;
    const current = this.getDispatch(dispatchId);
    if (!current) return null;
    mutator(current);
    current.updatedMs = Date.now();
    current.revision = Math.max(current.revision + 1, minRevision);
    if (current.events.length > 260) {
      current.events = current.events.slice(-260);
    }
    this.db.prepare(
      `UPDATE dispatches SET
          executor = ?, status = ?, workdir = ?, workspace_kind = ?, base_commit = ?,
          model = ?, effort = ?, codex_speed = ?, codex_sandbox = ?, codex_approval = ?,
          opencode_agent = ?, native_session_id = ?, native_turn_id = ?, native_owned = ?,
          events_json = ?, plan_json = ?, diffs_json = ?, context_json = ?, tokens_json = ?,
          final_message = ?, error = ?, compacting_state = ?, compacting_error = ?,
          started_ms = ?, ended_ms = ?, updated_ms = ?, revision = ?
        WHERE dispatch_id = ?`
    ).run(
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
      dispatchId
    );
    return current;
  }
  mapDispatchSummaryRow(row) {
    return {
      dispatchId: String(row.dispatch_id),
      conversationId: String(row.conversation_id),
      parentDispatchId: String(row.parent_dispatch_id || ""),
      executor: row.executor || "",
      status: row.status,
      mode: row.mode || "write",
      prompt: String(row.prompt || ""),
      title: String(row.title || ""),
      sourceCwd: String(row.source_cwd || ""),
      workdir: String(row.workdir || ""),
      workspaceKind: row.workspace_kind || "in-place",
      workspaceModeRequested: row.workspace_mode_requested || "",
      baseCommit: String(row.base_commit || ""),
      model: String(row.model || ""),
      effort: String(row.effort || ""),
      codexSpeed: row.codex_speed || "inherit",
      codexSandbox: row.codex_sandbox || "inherit",
      codexApproval: row.codex_approval || "inherit",
      opencodeAgent: String(row.opencode_agent || ""),
      nativeSessionId: String(row.native_session_id || ""),
      nativeTurnId: String(row.native_turn_id || ""),
      nativeOwned: row.native_owned == null ? true : Number(row.native_owned) !== 0,
      events: [],
      planSteps: [],
      diffs: [],
      contextUsage: null,
      tokens: null,
      finalMessage: "",
      error: String(row.error || ""),
      compactingState: row.compacting_state || "idle",
      compactingError: String(row.compacting_error || ""),
      createdMs: Number(row.created_ms || 0),
      startedMs: row.started_ms == null ? null : Number(row.started_ms),
      endedMs: row.ended_ms == null ? null : Number(row.ended_ms),
      updatedMs: Number(row.updated_ms || 0),
      revision: Number(row.revision || 1),
      notifyParent: row.notify_parent == null ? true : Number(row.notify_parent) !== 0,
      summaryOnly: true,
      eventCount: Number(row.event_count || 0),
      diffCount: Number(row.diff_count || 0)
    };
  }
  /**
   * Fast path for live task persistence: writes the in-memory live record directly without
   * reading/parsing the previous events/diffs JSON blob from SQLite.
   */
  saveLiveDispatch(rec) {
    if (this.closed) return;
    const events = rec.events.length > 260 ? rec.events.slice(-260) : rec.events;
    this.db.prepare(
      `UPDATE dispatches SET
          executor = ?, status = ?, workdir = ?, workspace_kind = ?, base_commit = ?,
          model = ?, effort = ?, codex_speed = ?, codex_sandbox = ?, codex_approval = ?,
          opencode_agent = ?, native_session_id = ?, native_turn_id = ?, native_owned = ?,
          events_json = ?, plan_json = ?, diffs_json = ?, context_json = ?, tokens_json = ?,
          final_message = ?, error = ?, compacting_state = ?, compacting_error = ?,
          started_ms = ?, ended_ms = ?, updated_ms = ?,
          revision = CASE WHEN revision + 1 > ? THEN revision + 1 ELSE ? END
        WHERE dispatch_id = ?`
    ).run(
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
      rec.revision,
      rec.revision,
      rec.dispatchId
    );
  }
  listDispatches(opts = {}) {
    const limit = opts.noLimit ? Number.POSITIVE_INFINITY : Math.max(1, Math.min(opts.limit ?? 50, 5e3));
    const q = opts.query?.trim().toLowerCase() || "";
    const summary = Boolean(opts.summary);
    const includeFullIds = opts.includeFullIds;
    const needsFullScan = Boolean(q || opts.filter || opts.noLimit);
    const summaryCols = `dispatch_id, conversation_id, parent_dispatch_id, executor, status, mode,
      prompt, title, source_cwd, workdir, workspace_kind, workspace_mode_requested,
      base_commit, model, effort, codex_speed, codex_sandbox, codex_approval,
      opencode_agent, native_session_id, native_turn_id, native_owned,
      compacting_state, compacting_error, error, created_ms, started_ms, ended_ms,
      updated_ms, revision, notify_parent,
      CASE WHEN json_valid(events_json) THEN json_array_length(events_json) ELSE 0 END AS event_count,
      CASE WHEN json_valid(diffs_json) THEN json_array_length(diffs_json) ELSE 0 END AS diff_count`;
    if (!needsFullScan) {
      const cols = summary ? summaryCols : "*";
      const rows = opts.conversationId ? this.db.prepare(`SELECT ${cols} FROM dispatches WHERE conversation_id = ? ORDER BY created_ms DESC LIMIT ?`).all(opts.conversationId, limit) : this.db.prepare(`SELECT ${cols} FROM dispatches ORDER BY updated_ms DESC LIMIT ?`).all(limit);
      return rows.map((r) => summary ? this.mapDispatchSummaryRow(r) : this.mapDispatchRow(r));
    }
    const metaCols = summary ? summaryCols : "dispatch_id, conversation_id, parent_dispatch_id, title, prompt, model, source_cwd, workdir, executor, native_session_id, status";
    const metaRows = opts.conversationId ? this.db.prepare(
      `SELECT ${metaCols}
             FROM dispatches WHERE conversation_id = ? ORDER BY created_ms DESC`
    ).all(opts.conversationId) : this.db.prepare(
      `SELECT ${metaCols}
             FROM dispatches ORDER BY updated_ms DESC`
    ).all();
    const metaById = summary ? /* @__PURE__ */ new Map() : null;
    const matchedIds = [];
    for (const r of metaRows) {
      const dispatchId = String(r.dispatch_id || "");
      const conversationId = String(r.conversation_id || "");
      const title = String(r.title || "");
      const prompt = String(r.prompt || "");
      const model = String(r.model || "");
      const sourceCwd = String(r.source_cwd || "");
      const workdir = String(r.workdir || "");
      const executor = String(r.executor || "");
      const nativeSessionId = String(r.native_session_id || "");
      const status = String(r.status || "");
      if (q) {
        const hit = title.toLowerCase().includes(q) || prompt.toLowerCase().includes(q) || model.toLowerCase().includes(q) || sourceCwd.toLowerCase().includes(q) || workdir.toLowerCase().includes(q) || executor.toLowerCase().includes(q) || dispatchId.toLowerCase().includes(q);
        if (!hit) continue;
      }
      if (opts.filter && !opts.filter({
        dispatchId,
        conversationId,
        sourceCwd,
        workdir,
        executor,
        nativeSessionId,
        status
      })) {
        continue;
      }
      matchedIds.push(dispatchId);
      if (summary) metaById.set(dispatchId, r);
      if (matchedIds.length >= limit) break;
    }
    if (matchedIds.length === 0) return [];
    const byId = /* @__PURE__ */ new Map();
    const fetchIds = summary ? matchedIds.filter((id) => includeFullIds?.has(id)) : matchedIds;
    const chunkSize = 400;
    for (let i = 0; i < fetchIds.length; i += chunkSize) {
      const chunk = fetchIds.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => "?").join(",");
      const fullRows = this.db.prepare(`SELECT * FROM dispatches WHERE dispatch_id IN (${placeholders})`).all(...chunk);
      for (const fr of fullRows) {
        const mapped = this.mapDispatchRow(fr);
        byId.set(mapped.dispatchId, mapped);
      }
    }
    const out = [];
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
  listDispatchesByNativeSession(executor, nativeSessionId) {
    if (!executor || !nativeSessionId) return [];
    const rows = this.db.prepare("SELECT * FROM dispatches WHERE executor = ? AND native_session_id = ? ORDER BY created_ms ASC").all(executor, nativeSessionId);
    return rows.map((r) => this.mapDispatchRow(r));
  }
  hasOtherNativeSessionReference(executor, nativeSessionId, excludingIds) {
    if (!executor || !nativeSessionId) return false;
    const rows = this.db.prepare("SELECT dispatch_id FROM dispatches WHERE executor = ? AND native_session_id = ?").all(executor, nativeSessionId);
    return rows.some((r) => !excludingIds.has(String(r.dispatch_id)));
  }
  listDispatchSummaries() {
    const rows = this.db.prepare(
      `SELECT dispatch_id, conversation_id, executor, status, title, source_cwd, workdir, native_session_id, updated_ms
         FROM dispatches ORDER BY updated_ms DESC`
    ).all();
    return rows.map((r) => ({
      dispatchId: String(r.dispatch_id || ""),
      conversationId: String(r.conversation_id || ""),
      executor: r.executor || "",
      status: r.status,
      title: String(r.title || ""),
      sourceCwd: String(r.source_cwd || ""),
      workdir: String(r.workdir || ""),
      nativeSessionId: String(r.native_session_id || ""),
      updatedMs: Number(r.updated_ms || 0)
    }));
  }
  listRunningDispatches() {
    const rows = this.db.prepare("SELECT * FROM dispatches WHERE status = 'running' ORDER BY started_ms ASC").all();
    return rows.map((r) => this.mapDispatchRow(r));
  }
  findLatestInLineage(dispatchId) {
    const start = this.getDispatch(dispatchId);
    if (!start) return null;
    if (!start.nativeSessionId) return start;
    const row = this.db.prepare(
      `SELECT * FROM dispatches
         WHERE conversation_id = ? AND executor = ? AND native_session_id = ?
         ORDER BY created_ms DESC LIMIT 1`
    ).get(start.conversationId, start.executor, start.nativeSessionId);
    return row ? this.mapDispatchRow(row) : start;
  }
  listSessionLineage(dispatchId) {
    const start = this.getDispatch(dispatchId);
    if (!start) return [];
    if (start.nativeSessionId && start.executor) {
      const rows = this.db.prepare(
        `SELECT * FROM dispatches
           WHERE conversation_id = ? AND executor = ? AND native_session_id = ?
           ORDER BY created_ms ASC`
      ).all(start.conversationId, start.executor, start.nativeSessionId);
      if (rows.length > 0) return rows.map((r) => this.mapDispatchRow(r));
    }
    return [start];
  }
  markOrphanedRunningAsAborted(activeDispatchIds) {
    const running = this.listRunningDispatches();
    const now = Date.now();
    for (const rec of running) {
      if (!activeDispatchIds.has(rec.dispatchId)) {
        this.updateDispatch(rec.dispatchId, (d) => {
          d.status = "aborted";
          d.endedMs = now;
          if (!d.error) d.error = "MCP \u670D\u52A1\u91CD\u542F\uFF0C\u5148\u524D\u7684\u540E\u53F0\u8FDB\u7A0B\u5DF2\u7ED3\u675F\u3002";
        });
      }
    }
  }
  deleteDispatch(dispatchId) {
    this.db.prepare("DELETE FROM questions WHERE dispatch_id = ?").run(dispatchId);
    this.db.prepare("DELETE FROM notifications WHERE dispatch_id = ?").run(dispatchId);
    const res = this.db.prepare("DELETE FROM dispatches WHERE dispatch_id = ?").run(dispatchId);
    const deleted = Number(res.changes) > 0;
    if (deleted) removeDispatchAttachments(this.dataDir, dispatchId);
    return deleted;
  }
  createQuestion(q) {
    if (this.closed) return q;
    this.db.prepare(
      `INSERT OR REPLACE INTO questions (
          question_id, dispatch_id, conversation_id, executor, kind, title, prompt,
          details_json, options_json, fields_json, allow_free_text, native_request_id, status,
          answer_summary, created_ms, answered_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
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
      q.nativeRequestId ?? "",
      q.status,
      q.answerSummary ?? "",
      q.createdMs,
      q.answeredMs ?? null
    );
    return q;
  }
  getQuestion(questionId) {
    if (this.closed) return null;
    const row = this.db.prepare("SELECT * FROM questions WHERE question_id = ?").get(questionId);
    return row ? this.mapQuestionRow(row) : null;
  }
  mapQuestionRow(row) {
    return {
      questionId: String(row.question_id),
      dispatchId: String(row.dispatch_id),
      conversationId: String(row.conversation_id),
      executor: row.executor,
      kind: row.kind,
      title: String(row.title || ""),
      prompt: String(row.prompt || ""),
      details: safeJson(row.details_json, {}),
      options: safeJson(row.options_json, []),
      fields: safeJson(row.fields_json, []),
      allowFreeText: Number(row.allow_free_text) !== 0,
      nativeRequestId: String(row.native_request_id || ""),
      status: row.status,
      answerSummary: String(row.answer_summary || ""),
      createdMs: Number(row.created_ms || 0),
      answeredMs: row.answered_ms == null ? void 0 : Number(row.answered_ms)
    };
  }
  markQuestionAnswered(questionId, summary) {
    if (this.closed) return;
    this.db.prepare("UPDATE questions SET status = 'answered', answer_summary = ?, answered_ms = ? WHERE question_id = ?").run(summary, Date.now(), questionId);
    this.cancelNotification(`q:${questionId}`);
  }
  expireQuestionsForDispatch(dispatchId) {
    if (this.closed) return;
    this.db.prepare("UPDATE questions SET status = 'expired' WHERE dispatch_id = ? AND status = 'open'").run(dispatchId);
    this.db.prepare(
      `UPDATE notifications SET status = 'cancelled'
         WHERE status = 'pending'
           AND id IN (SELECT 'q:' || question_id FROM questions WHERE dispatch_id = ? AND status = 'expired')`
    ).run(dispatchId);
  }
  isQuestionOpen(questionId) {
    if (this.closed) return false;
    const row = this.db.prepare("SELECT status FROM questions WHERE question_id = ?").get(questionId);
    return row?.status === "open";
  }
  cancelNotification(id) {
    if (this.closed) return;
    this.db.prepare("UPDATE notifications SET status = 'cancelled' WHERE id = ? AND status = 'pending'").run(id);
  }
  listOpenQuestions(conversationId) {
    const rows = conversationId ? this.db.prepare("SELECT * FROM questions WHERE conversation_id = ? AND status = 'open' ORDER BY created_ms ASC").all(conversationId) : this.db.prepare("SELECT * FROM questions WHERE status = 'open' ORDER BY created_ms ASC").all();
    return rows.map((r) => this.mapQuestionRow(r));
  }
  listQuestionsForDispatch(dispatchId) {
    const rows = this.db.prepare("SELECT * FROM questions WHERE dispatch_id = ? ORDER BY created_ms ASC").all(dispatchId);
    return rows.map((r) => this.mapQuestionRow(r));
  }
  setKV(key, value) {
    this.db.prepare(
      `INSERT INTO kv (key, value_json, updated_ms) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_ms = excluded.updated_ms`
    ).run(key, JSON.stringify(value), Date.now());
  }
  getKV(key) {
    const row = this.db.prepare("SELECT value_json, updated_ms FROM kv WHERE key = ?").get(key);
    if (!row) return null;
    const value = safeJson(row.value_json, null);
    if (value === null) return null;
    return { value, updatedMs: Number(row.updated_ms) };
  }
  enqueueNotification(entry) {
    if (this.closed) return;
    this.db.prepare(
      `INSERT OR IGNORE INTO notifications (id, dispatch_id, conversation_id, kind, message, status, attempted_ms, created_ms)
         VALUES (?, ?, ?, ?, ?, 'pending', 0, ?)`
    ).run(entry.id, entry.dispatchId, entry.conversationId, entry.kind, entry.message, Date.now());
  }
  listPendingNotifications(limit = 20) {
    const rows = this.db.prepare("SELECT * FROM notifications WHERE status = 'pending' ORDER BY created_ms ASC LIMIT ?").all(limit);
    return rows.map((r) => ({
      id: String(r.id),
      dispatchId: String(r.dispatch_id),
      conversationId: String(r.conversation_id),
      kind: String(r.kind),
      message: String(r.message),
      attemptedMs: Number(r.attempted_ms || 0),
      retryCount: Number(r.retry_count || 0),
      createdMs: Number(r.created_ms || 0)
    }));
  }
  claimNotification(id, expectedAttemptedMs) {
    if (this.closed) return false;
    const res = this.db.prepare("UPDATE notifications SET attempted_ms = ? WHERE id = ? AND status = 'pending' AND attempted_ms = ?").run(Date.now(), id, expectedAttemptedMs);
    return Number(res.changes || 0) === 1;
  }
  markNotificationAttempted(id) {
    if (this.closed) return;
    this.db.prepare("UPDATE notifications SET attempted_ms = ? WHERE id = ?").run(Date.now(), id);
  }
  markNotificationDelivered(id) {
    if (this.closed) return;
    this.db.prepare("UPDATE notifications SET status = 'delivered', last_error = '' WHERE id = ? AND status = 'pending'").run(id);
  }
  markNotificationRetryFailed(id, errMsg, maxRetries = 10) {
    if (this.closed) return false;
    const row = this.db.prepare("SELECT retry_count FROM notifications WHERE id = ?").get(id);
    const nextRetry = Number(row?.retry_count || 0) + 1;
    const finalStatus = nextRetry >= maxRetries ? "failed" : "pending";
    this.db.prepare("UPDATE notifications SET retry_count = ?, last_error = ?, status = ?, attempted_ms = ? WHERE id = ?").run(nextRetry, errMsg.slice(0, 500), finalStatus, Date.now(), id);
    return finalStatus === "failed";
  }
  expireStaleNotifications(ttlMs = 24 * 3600 * 1e3) {
    const cutoff = Date.now() - ttlMs;
    const res = this.db.prepare("UPDATE notifications SET status = 'expired' WHERE status = 'pending' AND created_ms < ?").run(cutoff);
    return Number(res.changes || 0);
  }
  pruneFinishedNotifications(olderThanMs = 7 * 24 * 3600 * 1e3) {
    const cutoff = Date.now() - olderThanMs;
    const res = this.db.prepare("DELETE FROM notifications WHERE status != 'pending' AND created_ms < ?").run(cutoff);
    return Number(res.changes || 0);
  }
  registerNotifierListener(port, pid) {
    this.db.prepare(
      `INSERT INTO notifier_listener (id, port, pid, updated_ms) VALUES (1, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET port = excluded.port, pid = excluded.pid, updated_ms = excluded.updated_ms`
    ).run(port, pid, Date.now());
  }
  unregisterNotifierListener(pid) {
    this.db.prepare("DELETE FROM notifier_listener WHERE id = 1 AND pid = ?").run(pid);
  }
  getActiveNotifierListener() {
    if (this.closed) return null;
    const row = this.db.prepare("SELECT port, pid FROM notifier_listener WHERE id = 1").get();
    if (!row || !row.pid || !row.port) return null;
    try {
      process.kill(row.pid, 0);
      return { port: Number(row.port), pid: Number(row.pid) };
    } catch {
      return null;
    }
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    try {
      this.db.close();
    } catch {
    }
  }
};

// src/notifier.ts
var store = new SupervisorStore();
var idleSince = /* @__PURE__ */ new Map();
var busy = false;
var pendingWakeup = false;
var shuttingDown = false;
var listenReady = false;
var activeQueuePromise = null;
var retryTimer = null;
var lastMaintenanceMs = 0;
function resolveAgentApiBin() {
  const localBin = path3.join(os2.homedir(), ".gemini", "antigravity", "bin", "agentapi");
  if (fs3.existsSync(localBin)) return localBin;
  return "agentapi";
}
function isConversationIdle(conversationId) {
  const summaryDbPath = process.env.AGENT_SUPERVISOR_CONVERSATION_DB?.trim() || path3.join(os2.homedir(), ".gemini", "antigravity", "conversation_summaries.db");
  if (!fs3.existsSync(summaryDbPath)) return true;
  let db = null;
  try {
    db = new DatabaseSync2(summaryDbPath, { readOnly: true });
    db.exec("PRAGMA busy_timeout = 2000;");
    const row = db.prepare("SELECT status, not_fully_idle FROM conversation_summaries WHERE conversation_id = ?").get(conversationId);
    if (!row || !row.status) return true;
    return row.status === "CASCADE_RUN_STATUS_IDLE" && !Number(row.not_fully_idle || 0);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/BUSY|LOCKED/i.test(msg)) return false;
    return true;
  } finally {
    try {
      db?.close();
    } catch {
    }
  }
}
function sendViaAgentApi(conversationId, content) {
  return new Promise((resolve, reject) => {
    execFile(
      resolveAgentApiBin(),
      ["send-message", conversationId, content],
      { timeout: 6e4, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(`agentapi failed: ${err.message}${stderr ? ` (${stderr.trim()})` : ""}`));
          return;
        }
        try {
          const parsed = JSON.parse(stdout);
          if (parsed?.response?.sendMessage?.recipientId === conversationId) {
            resolve();
            return;
          }
        } catch {
        }
        resolve();
      }
    );
  });
}
async function processQueue() {
  if (shuttingDown) return;
  if (busy) {
    pendingWakeup = true;
    return;
  }
  busy = true;
  let needsQuickRetry = false;
  const run = (async () => {
    try {
      const nowTick = Date.now();
      if (nowTick - lastMaintenanceMs >= 6e4) {
        lastMaintenanceMs = nowTick;
        store.expireStaleNotifications(24 * 3600 * 1e3);
        store.pruneFinishedNotifications(7 * 24 * 3600 * 1e3);
      }
      if (idleSince.size > 200) {
        for (const key of Array.from(idleSince.keys()).slice(0, idleSince.size - 100)) idleSince.delete(key);
      }
      const pending = store.listPendingNotifications(20);
      for (const item of pending) {
        if (shuttingDown) break;
        if (item.id.startsWith("q:")) {
          const qid = item.id.slice(2);
          if (!store.isQuestionOpen(qid)) {
            store.cancelNotification(item.id);
            idleSince.delete(item.conversationId);
            continue;
          }
        }
        const now = Date.now();
        const backoffMs = item.retryCount > 0 ? Math.min(9e4, 1e4 * item.retryCount) : 9e4;
        if (item.attemptedMs && now - item.attemptedMs < backoffMs) {
          needsQuickRetry = true;
          continue;
        }
        if (!isConversationIdle(item.conversationId)) {
          idleSince.delete(item.conversationId);
          needsQuickRetry = true;
          continue;
        }
        const firstIdle = idleSince.get(item.conversationId);
        if (!firstIdle) {
          idleSince.set(item.conversationId, now);
          needsQuickRetry = true;
          continue;
        }
        if (now - firstIdle < 600) {
          needsQuickRetry = true;
          continue;
        }
        if (!store.claimNotification(item.id, item.attemptedMs)) {
          continue;
        }
        if (item.id.startsWith("q:") && !store.isQuestionOpen(item.id.slice(2))) {
          store.cancelNotification(item.id);
          idleSince.delete(item.conversationId);
          continue;
        }
        try {
          await sendViaAgentApi(item.conversationId, item.message);
          store.markNotificationDelivered(item.id);
          idleSince.delete(item.conversationId);
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          const exhausted = store.markNotificationRetryFailed(item.id, errMsg, 10);
          console.error(
            `[agent-supervisor-notifier] delivery ${exhausted ? "permanently failed" : "failed"} for ${item.id} (retry ${item.retryCount + 1}/10):`,
            errMsg
          );
          if (!exhausted) needsQuickRetry = true;
        }
      }
    } catch (err) {
      if (!shuttingDown) {
        console.error("[agent-supervisor-notifier] queue error:", err instanceof Error ? err.message : String(err));
        needsQuickRetry = true;
      }
    } finally {
      busy = false;
      activeQueuePromise = null;
      if (!shuttingDown) {
        if (pendingWakeup) {
          pendingWakeup = false;
          setImmediate(() => void processQueue());
        } else if (needsQuickRetry) {
          if (retryTimer) clearTimeout(retryTimer);
          retryTimer = setTimeout(() => void processQueue(), 1200);
        }
      }
    }
  })();
  activeQueuePromise = run;
  await run;
}
var sock = dgram.createSocket("udp4");
sock.on("message", () => {
  void processQueue();
});
sock.on("error", (err) => {
  console.error("[agent-supervisor-notifier] udp error:", err);
  if (!listenReady) {
    process.exit(1);
  }
});
sock.bind(0, "127.0.0.1", () => {
  listenReady = true;
  const addr = sock.address();
  store.registerNotifierListener(addr.port, process.pid);
  void processQueue();
});
var fallbackInterval = setInterval(() => {
  void processQueue();
}, 8e3);
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(fallbackInterval);
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
  try {
    store.unregisterNotifierListener(process.pid);
  } catch {
  }
  try {
    sock.close();
  } catch {
  }
  const finishExit = () => {
    store.close();
    process.exit(0);
  };
  if (activeQueuePromise) {
    const grace = setTimeout(finishExit, 5e3);
    void activeQueuePromise.finally(() => {
      clearTimeout(grace);
      finishExit();
    });
  } else {
    finishExit();
  }
}
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
