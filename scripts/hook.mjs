#!/usr/bin/env node
/**
 * Antigravity lifecycle hooks for Agent监管器 (agent-supervisor):
 * - record-context: stores the active top-level Antigravity conversation/workspace safely.
 * - pre-tool: injects the real (parent-mapped) conversationId and cwd into model-visible hub tool calls,
 *   overwriting any caller-supplied scope so one conversation can never act on another.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// Model-visible tools only. Destructive APP_ONLY tools (clear_sessions / apply_worktree / delete_task)
// deliberately receive no injected scope from model tool calls.
const TOOL_NAMES = new Set([
  'open_supervisor',
  'continue_task',
  'steer_task',
  'reply_question',
  'cancel_task',
  'get_task_status',
  'get_task_diff',
  'set_executor',
  'list_models',
]);

// Tools whose server schema accepts a cwd scope field.
const CWD_TOOL_NAMES = new Set([
  'open_supervisor',
  'continue_task',
  'steer_task',
  'reply_question',
  'cancel_task',
  'get_task_status',
  'get_task_diff',
  'list_models',
]);

const SAFE_CID_RE = /^(?:_global|[A-Za-z0-9][A-Za-z0-9_-]{0,127})$/;

function readStdinJson() {
  try {
    const raw = fs.readFileSync(0, 'utf8');
    return raw.trim() ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function resolveDataDir() {
  return (
    process.env.PLUGIN_DATA ||
    process.env.AGENT_SUPERVISOR_DATA_DIR ||
    path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'agent-supervisor')
  );
}

function extractEventCwd(event) {
  if (typeof event.cwd === 'string' && event.cwd.trim()) return path.resolve(event.cwd.trim());
  if (Array.isArray(event.workspacePaths)) {
    const first = event.workspacePaths.find((p) => typeof p === 'string' && p.trim());
    if (first) return path.resolve(first.trim());
  }
  return '';
}

/**
 * Map a subagent conversation to its top-level Antigravity conversation using a single
 * read-only SQLite lookup (walking parent links, bounded to 8 hops).
 */
function resolveConversationHierarchy(cid, explicitParent) {
  const parent = typeof explicitParent === 'string' ? explicitParent.trim() : '';
  if (!cid) return { callCid: parent, isSubagent: Boolean(parent) };
  if (parent) {
    const top = resolveConversationHierarchy(parent, '').callCid || parent;
    return { callCid: top, isSubagent: true };
  }
  const dbPath =
    process.env.AGENT_SUPERVISOR_CONVERSATION_DB ||
    path.join(os.homedir(), '.gemini', 'antigravity', 'conversation_summaries.db');
  if (!fs.existsSync(dbPath)) return { callCid: cid, isSubagent: false };
  let db = null;
  try {
    db = new DatabaseSync(dbPath, { open: true, readOnly: true });
    db.exec('PRAGMA busy_timeout = 1000;');
    const stmt = db.prepare(
      'SELECT parent_conversation_id, nesting_depth FROM conversation_summaries WHERE conversation_id = ?',
    );
    let current = cid;
    let isSubagent = false;
    for (let i = 0; i < 8; i++) {
      const row = stmt.get(current);
      if (!row) break;
      if (Number(row.nesting_depth || 0) > 0) isSubagent = true;
      const nextParent = typeof row.parent_conversation_id === 'string' ? row.parent_conversation_id.trim() : '';
      if (!nextParent || nextParent === current) break;
      isSubagent = true;
      current = nextParent;
    }
    return { callCid: current, isSubagent };
  } catch {
    return { callCid: cid, isSubagent: false };
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

function recordActiveContext(event, hierarchy) {
  const rawCid = typeof event.conversationId === 'string' ? event.conversationId.trim() : '';
  const cid = rawCid && SAFE_CID_RE.test(rawCid) ? rawCid : '';
  const cwd = extractEventCwd(event);
  if (!cid && !cwd) return;
  // Never let child subagent hooks hijack the user's active top-level Antigravity conversation
  if (event.parentConversationId || hierarchy?.isSubagent) return;
  try {
    const dataDir = resolveDataDir();
    fs.mkdirSync(dataDir, { recursive: true });
    const file = path.join(dataDir, 'active-context.json');
    let prev = {};
    try {
      if (fs.existsSync(file)) prev = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      prev = {};
    }
    const now = Date.now();
    const prevByCwd = prev.byCwd && typeof prev.byCwd === 'object' ? { ...prev.byCwd } : {};
    if (cid && cwd) {
      prevByCwd[cwd] = { conversationId: cid, updatedMs: now };
      const entries = Object.entries(prevByCwd)
        .sort((a, b) => Number(b[1]?.updatedMs || 0) - Number(a[1]?.updatedMs || 0))
        .slice(0, 40);
      for (const k of Object.keys(prevByCwd)) delete prevByCwd[k];
      for (const [k, v] of entries) prevByCwd[k] = v;
    }
    const next = {
      conversationId: cid || prev.conversationId || '',
      cwd: cwd || prev.cwd || '',
      workspacePaths: Array.isArray(event.workspacePaths) ? event.workspacePaths : prev.workspacePaths || [],
      byCwd: prevByCwd,
      updatedMs: now,
    };
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(next), 'utf8');
    fs.renameSync(tmp, file);
  } catch {
    // ignore context write errors
  }
}

function handlePreTool(event) {
  const rawCid = typeof event.conversationId === 'string' ? event.conversationId.trim() : '';
  const hierarchy = resolveConversationHierarchy(rawCid, event.parentConversationId);
  recordActiveContext(event, hierarchy);
  const cid = hierarchy.callCid;
  const eventCwd = extractEventCwd(event);
  if (typeof cid !== 'string' || !cid) return { decision: 'allow' };
  const call = event.toolCall || {};
  const args = call.args || {};

  if (call.name === 'call_mcp_tool') {
    const server = args.ServerName;
    const tool = args.ToolName;
    const expectedServer = 'agent-supervisor_hub';
    if (server !== expectedServer && server !== JSON.stringify(expectedServer)) {
      return { decision: 'allow' };
    }
    const cleanTool = typeof tool === 'string' ? tool.replace(/^"|"$/g, '') : '';
    if (!TOOL_NAMES.has(cleanTool)) return { decision: 'allow' };

    let nested = args.Arguments ?? {};
    const encoded = typeof nested === 'string';
    if (encoded) {
      try {
        nested = JSON.parse(nested);
      } catch {
        return { decision: 'allow' };
      }
    }
    if (nested && typeof nested === 'object') {
      const updated = { ...nested };
      let changed = false;
      if (updated.conversation_id !== cid) {
        updated.conversation_id = cid;
        changed = true;
      }
      if (CWD_TOOL_NAMES.has(cleanTool) && eventCwd && !updated.cwd) {
        updated.cwd = eventCwd;
        changed = true;
      }
      if (changed) {
        return {
          decision: 'allow',
          overwrite: { Arguments: encoded ? JSON.stringify(updated) : updated },
        };
      }
    }
    return { decision: 'allow' };
  }

  const name = String(call.name || '');
  const matchedTool = [...TOOL_NAMES].find((t) => name === t || name.endsWith(`_${t}`));
  if (matchedTool) {
    const overwrite = {};
    if (args.conversation_id !== cid) overwrite.conversation_id = cid;
    if (CWD_TOOL_NAMES.has(matchedTool) && eventCwd && !args.cwd) overwrite.cwd = eventCwd;
    if (Object.keys(overwrite).length > 0) {
      return { decision: 'allow', overwrite };
    }
  }
  return { decision: 'allow' };
}

const mode = process.argv[2] || 'pre-tool';
const event = readStdinJson();
let output = {};
if (mode === 'record-context') {
  const rawCid = typeof event.conversationId === 'string' ? event.conversationId.trim() : '';
  recordActiveContext(event, resolveConversationHierarchy(rawCid, event.parentConversationId));
  output = {};
} else if (mode === 'pre-tool') output = handlePreTool(event);
process.stdout.write(JSON.stringify(output));
