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

// Model-visible tools ONLY. APP_ONLY tools (reply_question / save_settings / clear_sessions / apply_worktree /
// delete_task / confirm_pending / compact_context / fork_session / run_opencode_action / poll_state / stream_task /
// get_session_history / list_dispatch_conversations / ui_handshake / resource_monitor / manage_updates / stage_attachment) are explicitly DENIED if a model attempts to invoke them via call_mcp_tool or direct tool call.
const TOOL_NAMES = new Set([
  'dispatch_batch',
  'get_batch_status',
  'open_supervisor',
  'continue_task',
  'steer_task',
  'cancel_task',
  'get_task_status',
  'get_task_diff',
  'list_models',
]);

// Tools whose server schema accepts a cwd scope field.
const CWD_TOOL_NAMES = new Set([
  'dispatch_batch',
  'get_batch_status',
  'open_supervisor',
  'continue_task',
  'steer_task',
  'cancel_task',
  'get_task_status',
  'get_task_diff',
  'list_models',
]);

const OVERBROAD_ROOTS = new Set([
  '/',
  '/etc',
  '/proc',
  '/sys',
  '/dev',
  '/var',
  '/usr',
  '/bin',
  '/sbin',
  '/boot',
  '/root',
  '/lib',
  '/lib64',
  '/home',
  '/Users',
]);

function normalizePathSafe(p) {
  const s = typeof p === 'string' ? p.trim() : '';
  if (!s) return '';
  try {
    return fs.realpathSync(s);
  } catch {
    return path.resolve(s);
  }
}

function isSameOrSub(child, base) {
  const c = normalizePathSafe(child);
  const b = normalizePathSafe(base);
  if (!c || !b) return false;
  if (c === b) return true;
  const rel = path.relative(b, c);
  return Boolean(rel && !rel.startsWith('..') && !path.isAbsolute(rel));
}

function isOverbroadOrAncestor(requestedCwd, workspacePaths) {
  const norm = normalizePathSafe(requestedCwd);
  if (!norm) return false;
  const home = normalizePathSafe(os.homedir());
  if (norm === path.parse(norm).root || norm === home || OVERBROAD_ROOTS.has(norm)) return true;
  // Block strict ancestors of any active workspace root (prevents parent-dir broadening like cwd="/mnt/d/work" for "/mnt/d/work/game")
  for (const wp of workspacePaths) {
    const wNorm = normalizePathSafe(wp);
    if (wNorm && wNorm !== norm && isSameOrSub(wNorm, norm)) return true;
  }
  return false;
}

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
    process.env.AGENT_SUPERVISOR_DATA_DIR ||
    process.env.PLUGIN_DATA ||
    path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'agent-supervisor')
  );
}

// A launch inside the installed plugin is not a project binding. Keep
// workspaceKnown even when every path in the supplied list is filtered.
const internalRoots = ['plugins','plugin-backups'].map(name =>
  normalizePathSafe(path.join(os.homedir(), '.gemini/config', name, 'agent-supervisor')));
const hookRoot = path.resolve(import.meta.dirname, '..');
if (!fs.existsSync(path.join(hookRoot, 'src/server.ts'))) internalRoots.push(hookRoot);

function projectPath(value) {
  const dir = normalizePathSafe(value);
  return !!dir && !internalRoots.some(root => dir === root || dir.startsWith(root + path.sep));
}

function extractEventCwd(event) {
  const candidates = [event.cwd, ...(Array.isArray(event.workspacePaths) ? event.workspacePaths : [])];
  const first = candidates.find(projectPath);
  return first ? path.resolve(first.trim()) : '';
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
    // Keep explicit workspace changes across interleaved windows. A partial
    // hook carries no new authority and must not overwrite a newer snapshot.
    const scoped = cid ? path.join(dataDir, 'workspace-contexts', cid + '.json') : '';
    const supplied = Array.isArray(event.workspacePaths);
    let prev = {};
    try {
      const prior = scoped && fs.existsSync(scoped) ? scoped : file;
      if (fs.existsSync(prior)) prev = JSON.parse(fs.readFileSync(prior, 'utf8'));
    } catch {
      prev = {};
    }
    const sameChat = cid && prev.conversationId === cid;
    const paths = (supplied ? event.workspacePaths : sameChat && Array.isArray(prev.workspacePaths) ? prev.workspacePaths : [])
      .filter(projectPath).map(p => path.resolve(p.trim()));
    const workspaceKnown = supplied || Boolean(sameChat && prev.workspaceKnown);
    const current = cwd || (!supplied && sameChat && prev.workspaceKnown !== undefined && projectPath(prev.cwd) ? prev.cwd : '') || '';
    const next = {
      conversationId: cid,
      cwd: workspaceKnown && !paths.some(p => isSameOrSub(current, p)) ? paths[0] || '' : current,
      workspacePaths: paths,
      workspaceKnown,
      updatedMs: Date.now(),
    };
    const publish = target => {
      const tmp = `${target}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(next), {mode:0o600});
      fs.renameSync(tmp, target);
    };
    if (scoped && supplied) {
      fs.mkdirSync(path.dirname(scoped), {recursive:true, mode:0o700});
      publish(scoped);
    }
    publish(file);
    return true;
  } catch {
    return false;
  }
}

const EXPECTED_SERVER = 'agent-supervisor_hub';

function canonicalKey(key) {
  return String(key || '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

/**
 * Case-insensitive, separator-insensitive lookup across outer tool args (matches Go encoding/json
 * case-insensitive field binding). Detects conflicting duplicate keys (e.g. ServerName + servername)
 * so callers cannot smuggle a different value past hook inspection.
 */
function lookupArgKey(obj, canonicalName) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return { found: false, conflict: false, key: '', value: undefined };
  }
  const matches = [];
  for (const [k, v] of Object.entries(obj)) {
    if (canonicalKey(k) === canonicalName) {
      matches.push([k, v]);
    }
  }
  if (matches.length === 0) return { found: false, conflict: false, key: '', value: undefined };
  if (matches.length > 1) return { found: true, conflict: true, key: matches[0][0], value: matches[0][1] };
  return { found: true, conflict: false, key: matches[0][0], value: matches[0][1] };
}

function isTargetHubServer(raw) {
  if (typeof raw !== 'string') return false;
  const cleaned = raw.trim().replace(/^["']|["']$/g, '').trim().toLowerCase();
  return cleaned === EXPECTED_SERVER;
}

function parseArgsObject(rawArgs) {
  if (rawArgs == null) return { ok: true, value: {}, encoded: false };
  if (typeof rawArgs === 'string') {
    if (!rawArgs.trim()) return { ok: true, value: {}, encoded: true };
    try {
      const parsed = JSON.parse(rawArgs);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return { ok: true, value: parsed, encoded: true };
      }
      return { ok: false, value: null, encoded: true };
    } catch {
      return { ok: false, value: null, encoded: true };
    }
  }
  if (typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
    return { ok: true, value: rawArgs, encoded: false };
  }
  return { ok: false, value: null, encoded: false };
}

function stripUiTokenKeys(obj) {
  let removed = false;
  for (const k of Object.keys(obj)) {
    if (canonicalKey(k) === 'uitoken') {
      delete obj[k];
      removed = true;
    }
  }
  return removed;
}

function handlePreTool(event) {
  const rawCid = typeof event.conversationId === 'string' ? event.conversationId.trim() : '';
  const hierarchy = resolveConversationHierarchy(rawCid, event.parentConversationId);
  const recorded = recordActiveContext(event, hierarchy);
  const needsWorkspace = tool => recorded === false && Array.isArray(event.workspacePaths) &&
    ['open_supervisor','continue_task','steer_task','get_task_diff','dispatch_batch'].includes(tool);
  const denyStaleWorkspace = {decision:'deny', reason:'未能保存当前工作区，请检查插件数据目录后重试。'};
  const cid = hierarchy.callCid;
  const eventCwd = extractEventCwd(event);
  const wsPaths = [
    ...(Array.isArray(event.workspacePaths) ? event.workspacePaths.filter(projectPath) : []),
    ...(eventCwd ? [eventCwd] : []),
  ];
  const call = event.toolCall || {};
  const callName = String(call.name || '');
  const parsedOuter = parseArgsObject(call.args);

  // Block model access to MCP resources of agent-supervisor_hub (e.g. ui://agent-supervisor/app.html)
  if (callName === 'read_resource' || callName === 'list_resources') {
    if (!parsedOuter.ok) {
      const rawStr = String(call.args ?? '').toLowerCase();
      if (rawStr.includes(EXPECTED_SERVER) || rawStr.includes('ui://agent-supervisor/')) {
        return { decision: 'deny', reason: 'Agent监管器 UI 资源仅供面板宿主加载，已拒绝模型直接读取。' };
      }
      return { decision: 'allow' };
    }
    const srv = lookupArgKey(parsedOuter.value, 'servername');
    const uri = lookupArgKey(parsedOuter.value, 'uri');
    if (srv.conflict || uri.conflict) {
      return { decision: 'deny', reason: '检测到重复的参数键（ServerName/Uri），已拒绝资源访问。' };
    }
    const cleanUri = typeof uri.value === 'string' ? uri.value.trim().toLowerCase() : '';
    if (isTargetHubServer(srv.value) || cleanUri.startsWith('ui://agent-supervisor/')) {
      return { decision: 'deny', reason: 'Agent监管器 UI 资源仅供面板宿主加载，已拒绝模型直接读取。' };
    }
    return { decision: 'allow' };
  }

  if (callName === 'call_mcp_tool') {
    if (!parsedOuter.ok) {
      return { decision: 'deny', reason: 'call_mcp_tool 参数格式无效，已拒绝。' };
    }
    const outer = parsedOuter.value;
    const srv = lookupArgKey(outer, 'servername');
    const tool = lookupArgKey(outer, 'toolname');
    const argsEntry = lookupArgKey(outer, 'arguments');
    if (srv.conflict || tool.conflict || argsEntry.conflict) {
      return { decision: 'deny', reason: '检测到重复的 call_mcp_tool 外层参数键，已拒绝调用。' };
    }
    if (!isTargetHubServer(srv.value)) {
      return { decision: 'allow' };
    }
    const cleanTool = typeof tool.value === 'string' ? tool.value.trim().replace(/^["']|["']$/g, '').trim() : '';
    if (needsWorkspace(cleanTool)) return denyStaleWorkspace;
    if (!TOOL_NAMES.has(cleanTool)) {
      return {
        decision: 'deny',
        reason: `工具 ${cleanTool || '(unknown)'} 仅允许 Agent监管器 侧边栏面板由用户本人操作，已拒绝模型直接调用。`,
      };
    }
    if (typeof cid !== 'string' || !cid) {
      return { decision: 'deny', reason: '缺少有效 conversation_id 上下文，已拒绝调用 Agent监管器 工具。' };
    }

    const parsedNested = parseArgsObject(argsEntry.found ? argsEntry.value : {});
    if (!parsedNested.ok) {
      return { decision: 'deny', reason: 'Agent监管器 工具参数 JSON 解析失败，已拒绝调用。' };
    }
    const updated = { ...parsedNested.value };
    let changed = false;
    if (updated.conversation_id !== cid) {
      updated.conversation_id = cid;
      changed = true;
    }
    if (stripUiTokenKeys(updated)) changed = true;

    if (CWD_TOOL_NAMES.has(cleanTool)) {
      const reqCwd = typeof updated.cwd === 'string' ? updated.cwd.trim() : '';
      if (reqCwd && isOverbroadOrAncestor(reqCwd, wsPaths)) {
        return {
          decision: 'deny',
          reason: `已拒绝过宽或工作区上级目录 cwd="${reqCwd}"，请使用当前项目目录。`,
        };
      }
      if (cleanTool === 'get_task_diff' && !updated.dispatch_id && eventCwd && (!reqCwd || !wsPaths.some((w) => isSameOrSub(reqCwd, w)))) {
        updated.cwd = eventCwd;
        changed = true;
      } else if (eventCwd && !reqCwd) {
        updated.cwd = eventCwd;
        changed = true;
      }
    }
    if (changed) {
      const outKey = argsEntry.found ? argsEntry.key : 'Arguments';
      return {
        decision: 'allow',
        overwrite: { [outKey]: parsedNested.encoded ? JSON.stringify(updated) : updated },
      };
    }
    return { decision: 'allow' };
  }

  // Direct MCP tool calls MUST explicitly match the agent-supervisor_hub prefix (NEVER match unrelated built-in tools!)
  const hubPrefixMatch = callName.match(/agent-supervisor[_.:/-]+hub[_.:/-]+([a-z0-9_]+)$/i);
  if (!hubPrefixMatch) {
    return { decision: 'allow' };
  }
  const directTool = hubPrefixMatch[1];
  if (needsWorkspace(directTool)) return denyStaleWorkspace;
  if (!TOOL_NAMES.has(directTool)) {
    return {
      decision: 'deny',
      reason: `工具 ${directTool} 仅允许 Agent监管器 侧边栏面板由用户本人操作，已拒绝模型直接调用。`,
    };
  }
  if (typeof cid !== 'string' || !cid) {
    return { decision: 'deny', reason: '缺少有效 conversation_id 上下文，已拒绝调用 Agent监管器 工具。' };
  }
  if (!parsedOuter.ok) {
    return { decision: 'deny', reason: 'Agent监管器 工具参数无效，已拒绝调用。' };
  }

  const args = parsedOuter.value;
  const overwrite = {};
  if (args.conversation_id !== cid) overwrite.conversation_id = cid;
  for (const k of Object.keys(args)) {
    if (canonicalKey(k) === 'uitoken') overwrite[k] = '';
  }
  if (CWD_TOOL_NAMES.has(directTool)) {
    const reqCwd = typeof args.cwd === 'string' ? args.cwd.trim() : '';
    if (reqCwd && isOverbroadOrAncestor(reqCwd, wsPaths)) {
      return {
        decision: 'deny',
        reason: `已拒绝过宽或工作区上级目录 cwd="${reqCwd}"，请使用当前项目目录。`,
      };
    }
    if (directTool === 'get_task_diff' && !args.dispatch_id && eventCwd && (!reqCwd || !wsPaths.some((w) => isSameOrSub(reqCwd, w)))) {
      overwrite.cwd = eventCwd;
    } else if (eventCwd && !reqCwd) {
      overwrite.cwd = eventCwd;
    }
  }
  if (Object.keys(overwrite).length > 0) {
    return { decision: 'allow', overwrite };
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
