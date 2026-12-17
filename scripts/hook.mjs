#!/usr/bin/env node
/**
 * Antigravity lifecycle hooks for Agent监管器 (agent-supervisor):
 * - pre-tool: Automatically injects the real Antigravity conversationId into hub tool calls.
 * - post-schedule: Tracks one-shot timers beginning with "Supervisor-Task: <dispatch_id>".
 * - pre-invocation: Delivers concise status / pending-question notices on wake.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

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
  'clear_sessions',
  'apply_worktree',
]);

function readStdinJson() {
  try {
    const raw = fs.readFileSync(0, 'utf8');
    return raw.trim() ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function receiptFileName(dispatchId) {
  const h = crypto.createHash('sha256').update(dispatchId).digest('hex').slice(0, 16);
  return `supervisor-receipt-${h}.json`;
}

function extractTaskIdFromPrompt(prompt) {
  if (typeof prompt !== 'string' || !prompt.trim()) return null;
  let text = prompt;
  if (text.startsWith('"')) {
    try {
      text = JSON.parse(text);
    } catch {
      return null;
    }
  }
  const first = String(text).split(/\r?\n/)[0]?.trim() || '';
  const m = first.match(/^Supervisor-Task:\s*([A-Za-z0-9][A-Za-z0-9._:-]{0,127})$/);
  return m ? m[1] : null;
}

const CWD_TOOL_NAMES = new Set(['open_supervisor', 'get_task_diff', 'list_models', 'clear_sessions']);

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

function isSubagentConversation(cid) {
  if (!cid) return false;
  const dbPath =
    process.env.AGENT_SUPERVISOR_CONVERSATION_DB ||
    path.join(os.homedir(), '.gemini', 'antigravity', 'conversation_summaries.db');
  if (!fs.existsSync(dbPath)) return false;
  let db = null;
  try {
    db = new DatabaseSync(dbPath, { open: true, readOnly: true });
    db.exec('PRAGMA busy_timeout = 1000;');
    const row = db
      .prepare('SELECT parent_conversation_id, nesting_depth FROM conversation_summaries WHERE conversation_id = ?')
      .get(cid);
    if (!row) return false;
    return Boolean(row.parent_conversation_id) || Number(row.nesting_depth || 0) > 0;
  } catch {
    return false;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

function recordActiveContext(event) {
  const cid = typeof event.conversationId === 'string' ? event.conversationId.trim() : '';
  const cwd = extractEventCwd(event);
  if (!cid && !cwd) return;
  // Never let child subagent hooks hijack the user's active top-level Antigravity conversation
  if (event.parentConversationId || (cid && isSubagentConversation(cid))) return;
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
  recordActiveContext(event);
  const cid = event.conversationId;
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

function handlePostSchedule(event) {
  const call = event.toolCall || {};
  const args = call.args || {};
  if (event.error || call.name !== 'schedule' || !args.DurationSeconds || args.CronExpression) {
    return {};
  }
  const dispatchId = extractTaskIdFromPrompt(args.Prompt);
  const artDir = event.artifactDirectoryPath;
  if (!dispatchId || !artDir || !fs.existsSync(artDir)) return {};
  try {
    const watchDir = path.join(artDir, '.supervisor-watches');
    fs.mkdirSync(watchDir, { recursive: true });
    const watchFile = path.join(watchDir, `${crypto.createHash('sha256').update(dispatchId).digest('hex').slice(0, 16)}.json`);
    fs.writeFileSync(watchFile, JSON.stringify({ dispatchId, createdMs: Date.now() }), 'utf8');
  } catch {
    // ignore
  }
  return {};
}

function handlePreInvocation(event) {
  const artDir = event.artifactDirectoryPath;
  const target = extractTaskIdFromPrompt(event.lastUserInput);
  if (!artDir || !fs.existsSync(artDir)) return {};
  const watchDir = path.join(artDir, '.supervisor-watches');
  if (!fs.existsSync(watchDir)) return {};

  const steps = [];
  try {
    for (const file of fs.readdirSync(watchDir)) {
      if (!file.endsWith('.json')) continue;
      const watchPath = path.join(watchDir, file);
      const watch = JSON.parse(fs.readFileSync(watchPath, 'utf8'));
      const dispatchId = watch.dispatchId;
      if (!dispatchId) continue;
      if (Date.now() - (watch.createdMs || 0) > 24 * 3600 * 1000) {
        fs.rmSync(watchPath, { force: true });
        continue;
      }
      const receiptName = receiptFileName(dispatchId);
      const receiptPath = path.join(artDir, receiptName);
      if (!fs.existsSync(receiptPath)) continue;
      const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
      const terminal = receipt.status === 'completed' || receipt.status === 'failed' || receipt.status === 'aborted';
      if (dispatchId === target || terminal) {
        steps.push({
          systemMessage: {
            systemMessage:
              `Agent监管器任务回执 ${dispatchId}：状态=${receipt.status}，执行器=${receipt.executor || '未选定'}。` +
              `请读取本对话目录中的 ${receiptName}，并可使用 get_task_diff 审查代码变更。`,
          },
        });
        if (terminal) fs.rmSync(watchPath, { force: true });
      }
    }
  } catch {
    // ignore hook errors
  }

  return steps.length > 0 ? { injectSteps: steps } : {};
}

const mode = process.argv[2] || 'pre-tool';
const event = readStdinJson();
let output = {};
if (mode === 'record-context') {
  recordActiveContext(event);
  output = {};
} else if (mode === 'pre-tool') output = handlePreTool(event);
else if (mode === 'post-schedule') output = handlePostSchedule(event);
else if (mode === 'pre-invocation') output = handlePreInvocation(event);
process.stdout.write(JSON.stringify(output));
