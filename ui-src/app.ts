import {
  App,
  applyDocumentTheme,
} from '@modelcontextprotocol/ext-apps';
import hljs from 'highlight.js/lib/core';
import type { AttachmentUpload, TaskStreamVersions } from '../src/types.js';
import langTs from 'highlight.js/lib/languages/typescript';
import langJs from 'highlight.js/lib/languages/javascript';
import langPy from 'highlight.js/lib/languages/python';
import langJson from 'highlight.js/lib/languages/json';
import langCss from 'highlight.js/lib/languages/css';
import langXml from 'highlight.js/lib/languages/xml';
import langBash from 'highlight.js/lib/languages/bash';
import langGo from 'highlight.js/lib/languages/go';
import langRust from 'highlight.js/lib/languages/rust';
import langSql from 'highlight.js/lib/languages/sql';
import langYaml from 'highlight.js/lib/languages/yaml';
import langMd from 'highlight.js/lib/languages/markdown';
import type {
  ChatSettings,
  CodexApproval,
  CodexQuota,
  CodexSandbox,
  CodexSpeed,
  DiffFile,
  DispatchRecord,
  Executor,
  GlobalDefaults,
  ModelDescriptor,
  OpenCodeQuota,
  OpenCodeUsageStats,
  PendingQuestion,
  PlanStep,
  QuotaWindow,
  SessionTurnMessage,
  SupervisorSnapshot,
  WorkspaceMode,
} from '../src/types.js';

hljs.registerLanguage('typescript', langTs);
hljs.registerLanguage('javascript', langJs);
hljs.registerLanguage('python', langPy);
hljs.registerLanguage('json', langJson);
hljs.registerLanguage('css', langCss);
hljs.registerLanguage('xml', langXml);
hljs.registerLanguage('bash', langBash);
hljs.registerLanguage('go', langGo);
hljs.registerLanguage('rust', langRust);
hljs.registerLanguage('sql', langSql);
hljs.registerLanguage('yaml', langYaml);
hljs.registerLanguage('markdown', langMd);

const EXT_LANG_MAP: Record<string, string> = {
  ts: 'typescript', tsx: 'typescript', mts: 'typescript', cts: 'typescript',
  js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript',
  py: 'python', json: 'json', jsonc: 'json',
  css: 'css', scss: 'css', less: 'css',
  html: 'xml', htm: 'xml', xml: 'xml', svg: 'xml', vue: 'xml', svelte: 'xml',
  sh: 'bash', bash: 'bash', zsh: 'bash',
  go: 'go', rs: 'rust', sql: 'sql', yml: 'yaml', yaml: 'yaml', md: 'markdown',
};

function langForFilePath(filePath: string): string | null {
  const ext = filePath.split('.').pop()?.toLowerCase() || '';
  return EXT_LANG_MAP[ext] || null;
}

type ActiveTab = 'tasks' | 'diff' | 'native';
type PopoverKind = 'none' | 'model' | 'agent' | 'permission';

const app = new App({ name: 'Agent监管器', version: '1.0.0' }, {});

let state: SupervisorSnapshot | null = null;
let activeTab: ActiveTab = 'tasks';
let selectedByExecutor: Record<Executor, string> = { codex: '', opencode: '' };
let pinnedConversationId = '';
let pinnedCwd = '';
let searchQuery = '';
let diffFilter = '';
let diffExpandAll = true;
let openPopover: PopoverKind = 'none';
let modelSearch = '';
let pollTimer: number | null = null;
let pollInFlight = false;
let pollQueued = false;
let pollQueuedForce = false;
let streamTimer: number | null = null;
let streamInFlight = false;
let effortSaveTimer: number | null = null;
let settingsSaveTimer: number | null = null;
let settingsSaveInFlight: Promise<void> | null = null;
let settingsDirtyChat = false;
let settingsDirtyGlobal = false;
let settingsFailRetries = 0;
const streamVersionsByTask = new Map<string, TaskStreamVersions>();
const taskDetailLoadingIds = new Set<string>();
let sessionDeleteNative = true;
let sessionFeedback: { text: string; tone: 'info' | 'ok' | 'err' } | null = null;
let armedClearKey = '';
let armedClearTimer: number | null = null;
let armedWorktreeKey = '';
let armedWorktreeTimer: number | null = null;
let armedRevertKey = '';
let armedRevertTimer: number | null = null;
let composerSubmitting = false;
let composerAttachments: File[] = [];
let clearingSessions = false;
const deletingTaskIds = new Set<string>();
const stoppingTaskIds = new Set<string>();
const questionErrors = new Map<string, string>();
let panelErrorTimer: number | null = null;
let workspaceDiffs: DiffFile[] = [];
let quotaFeedback = '';
let steerDelivery: 'steer' | 'queue' = 'steer';
let ocCommandArgs = '';
const sessionHistoryCache = new Map<string, SessionTurnMessage[]>();
const historyLoadingIds = new Set<string>();
const multiFieldSelections = new Map<string, Record<string, string>>();
const userOpenKeys = new Set<string>();
const userClosedDiffKeys = new Set<string>();
const userClosedPlanKeys = new Set<string>();
const selectedExtTurnById = new Map<string, number>();
let turnJumpOpen = false;
let lastTurnJumpHtml = '';
let convBindOpen = false;
let lastConvBindHtml = '';
let autoFocusOnConvSwitch = false;
let taskPickerOpen = false;
let sidebarCollapsed = false;
let renderedTaskId = '';
let renderedTaskStatus = '';
let renderedQuestionSig = '';
let renderedHeroSig = '';

// Active slider state
let sliderStops: string[] = ['', 'low', 'medium', 'high', 'xhigh'];
let sliderIndex = 0;
let sliderDragging = false;

const $ = <T extends HTMLElement = HTMLElement>(sel: string) => document.querySelector<T>(sel)!;

function esc(str: unknown): string {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function showActionError(msg: string, ms = 8000): void {
  const bar = document.getElementById('panel-error-bar');
  const txt = document.getElementById('panel-error-text');
  if (!bar || !txt) return;
  const text = String(msg || '').trim();
  if (!text) {
    clearActionError();
    return;
  }
  txt.textContent = text;
  bar.hidden = false;
  if (panelErrorTimer) clearTimeout(panelErrorTimer);
  if (ms > 0) {
    panelErrorTimer = window.setTimeout(() => {
      panelErrorTimer = null;
      bar.hidden = true;
    }, ms);
  }
}

function clearActionError(): void {
  if (panelErrorTimer) {
    clearTimeout(panelErrorTimer);
    panelErrorTimer = null;
  }
  const bar = document.getElementById('panel-error-bar');
  const txt = document.getElementById('panel-error-text');
  if (txt) txt.textContent = '';
  if (bar) bar.hidden = true;
}

function describeCodexPermission(
  sandbox: CodexSandbox = 'inherit',
  approval: CodexApproval = 'inherit',
  defaultSandbox?: string | null,
  defaultApproval?: string | null,
): { label: string; tone: string; summary: string; presetId: string } {
  const defSb = defaultSandbox || 'workspace-write';
  const defAp = defaultApproval || 'on-request';
  if (sandbox === 'inherit' && approval === 'inherit') {
    return {
      label: '默认权限',
      tone: '',
      summary: `跟随 CLI 默认 (${defSb} · ${defAp})`,
      presetId: 'inherit',
    };
  }
  if (sandbox === 'danger-full-access' && (approval === 'never' || approval === 'inherit')) {
    return {
      label: '完全访问',
      tone: 'tone-full',
      summary: '无沙盒 · 免审批直接执行',
      presetId: 'full-access',
    };
  }
  if (sandbox === 'workspace-write' && approval === 'never') {
    return {
      label: '自动放行',
      tone: 'tone-auto',
      summary: '工作区可写 · 命令与改文件免审批',
      presetId: 'workspace-auto',
    };
  }
  if (sandbox === 'read-only' && (approval === 'on-request' || approval === 'inherit')) {
    return {
      label: '只读保护',
      tone: 'tone-safe',
      summary: '只读沙盒 · 禁止写文件',
      presetId: approval === 'on-request' ? 'read-only' : 'custom',
    };
  }
  if (sandbox === 'workspace-write' && approval === 'on-request') {
    return {
      label: '按需审批',
      tone: 'tone-safe',
      summary: '工作区可写 · 敏感操作弹窗确认',
      presetId: 'workspace-safe',
    };
  }
  if (approval === 'never') {
    return {
      label: sandbox === 'read-only' ? '只读免审批' : '免审批',
      tone: sandbox === 'read-only' ? 'tone-safe' : 'tone-auto',
      summary: `${sandbox === 'inherit' ? `默认沙盒(${defSb})` : sandbox} · 免审批`,
      presetId: 'custom',
    };
  }
  if (approval === 'untrusted') {
    return {
      label: '严格审批',
      tone: 'tone-strict',
      summary: `${sandbox === 'inherit' ? `默认沙盒(${defSb})` : sandbox} · 除安全只读外均需审批`,
      presetId: 'custom',
    };
  }
  if (sandbox === 'read-only') {
    return {
      label: '只读保护',
      tone: 'tone-safe',
      summary: `只读沙盒 · ${approval}`,
      presetId: 'custom',
    };
  }
  if (sandbox === 'danger-full-access') {
    return {
      label: '完全访问',
      tone: 'tone-full',
      summary: `无沙盒 · 审批 ${approval}`,
      presetId: 'custom',
    };
  }
  return {
    label: approval === 'on-request' ? '按需审批' : '工作区写',
    tone: 'tone-safe',
    summary: `${sandbox === 'inherit' ? `默认沙盒(${defSb})` : sandbox} · ${approval === 'inherit' ? `默认审批(${defAp})` : approval}`,
    presetId: 'custom',
  };
}

function fmtTokens(n?: number | null): string {
  if (!n || !Number.isFinite(n)) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.round(n));
}

function fmtDuration(ms: number): string {
  if (ms < 0) ms = 0;
  const sec = Math.floor(ms / 1000);
  const min = Math.floor(sec / 60);
  const hr = Math.floor(min / 60);
  if (hr > 0) return `${hr}h ${min % 60}m`;
  if (min > 0) return `${min}m ${sec % 60}s`;
  return `${sec}s`;
}

function fmtResetCountdown(resetsAtMs: number | null, nowMs: number): string {
  if (!resetsAtMs) return '重置时间未知';
  const diff = resetsAtMs - nowMs;
  if (diff <= 0) return '已到重置点 · 待刷新';
  const mins = Math.ceil(diff / 60_000);
  const hrs = Math.floor(mins / 60);
  if (hrs >= 24) return `${Math.floor(hrs / 24)}天${hrs % 24}小时后重置`;
  if (hrs > 0) return `${hrs}小时${mins % 60}分后重置`;
  return `${mins}分钟后重置`;
}

function activeExecutor(): Executor {
  const s = state?.settings;
  if (s?.executor === 'codex' || s?.executor === 'opencode') return s.executor;
  if (state?.executors.codex.available) return 'codex';
  return 'opencode';
}

function getSelectedId(exec: Executor = activeExecutor()): string {
  return selectedByExecutor[exec] || '';
}

function setSelectedId(id: string, exec: Executor = activeExecutor()): void {
  selectedByExecutor[exec] = id;
}

function allVisibleTasks(exec: Executor = activeExecutor()): DispatchRecord[] {
  if (!state) return [];
  return state.tasks.filter((t) => t.executor === exec);
}

/**
 * Deduplicate multi-turn internal dispatches sharing the same nativeSessionId
 * so the sidebar and selector show one clean thread entry with turn counts.
 */
function groupedVisibleTasks(exec: Executor = activeExecutor()): Array<{ task: DispatchRecord; turnCount: number }> {
  const all = allVisibleTasks(exec);
  const bySession = new Map<string, { task: DispatchRecord; turnCount: number }>();
  const out: Array<{ task: DispatchRecord; turnCount: number }> = [];
  for (const t of all) {
    if (!t.external && t.nativeSessionId) {
      const key = `${t.executor}:${t.nativeSessionId}`;
      const existing = bySession.get(key);
      if (existing) {
        existing.turnCount += 1;
        // Keep the newest turn (prefer running, otherwise higher createdMs)
        if (t.status === 'running' || (existing.task.status !== 'running' && t.createdMs > existing.task.createdMs)) {
          existing.task = t;
        }
        continue;
      }
      const entry = { task: t, turnCount: 1 };
      bySession.set(key, entry);
      out.push(entry);
    } else {
      out.push({ task: t, turnCount: 1 });
    }
  }
  return out;
}

function getSelectedTask(exec: Executor = activeExecutor()): DispatchRecord | null {
  const list = allVisibleTasks(exec);
  if (!list.length) return null;
  const curId = selectedByExecutor[exec];
  if (curId) {
    const found = list.find((t) => t.dispatchId === curId);
    if (found) return found;
  }
  const grouped = groupedVisibleTasks(exec);
  return grouped[0]?.task || list[0];
}

interface ExternalTurnPair {
  userText: string;
  assistantText: string;
  model?: string;
}

function groupExternalMessagesIntoTurns(msgs: SessionTurnMessage[]): ExternalTurnPair[] {
  const turns: ExternalTurnPair[] = [];
  for (const m of msgs) {
    if (m.role === 'user') {
      turns.push({ userText: m.text, assistantText: '', model: m.model });
    } else {
      if (turns.length === 0) {
        turns.push({ userText: '', assistantText: m.text, model: m.model });
      } else {
        const cur = turns[turns.length - 1];
        cur.assistantText = cur.assistantText ? `${cur.assistantText}\n\n${m.text}` : m.text;
        if (m.model) cur.model = m.model;
      }
    }
  }
  return turns;
}

interface TurnJumpEntry {
  kind: 'dispatch' | 'ext-turn';
  dispatchId: string;
  turnIndex: number;
  label: string;
  isActive: boolean;
  running?: boolean;
}

function getSessionTurnEntries(task: DispatchRecord | null): TurnJumpEntry[] {
  if (!task || !state) return [];
  if (task.external) {
    const msgs = sessionHistoryCache.get(task.dispatchId) || [];
    const pairs = groupExternalMessagesIntoTurns(msgs);
    if (pairs.length === 0) {
      return [
        {
          kind: 'ext-turn',
          dispatchId: task.dispatchId,
          turnIndex: 0,
          label: task.title || task.prompt || '当前会话',
          isActive: true,
        },
      ];
    }
    const activeIdx = Math.max(0, Math.min(pairs.length - 1, selectedExtTurnById.get(task.dispatchId) ?? pairs.length - 1));
    return pairs.map((p, i) => ({
      kind: 'ext-turn',
      dispatchId: task.dispatchId,
      turnIndex: i,
      label: (p.userText || p.assistantText || `第 ${i + 1} 轮`).replace(/\s+/g, ' ').trim(),
      isActive: i === activeIdx,
    }));
  }

  // Internal session: collect all turns sharing the same nativeSessionId (oldest -> newest)
  let lineage: DispatchRecord[];
  if (task.nativeSessionId && task.executor) {
    lineage = state.tasks
      .filter((t) => t.executor === task.executor && t.nativeSessionId === task.nativeSessionId)
      .sort((a, b) => a.createdMs - b.createdMs);
    if (!lineage.some((t) => t.dispatchId === task.dispatchId)) lineage.push(task);
  } else {
    lineage = [task];
  }
  return lineage.map((t, i) => ({
    kind: 'dispatch',
    dispatchId: t.dispatchId,
    turnIndex: i,
    label: (t.prompt || t.title || `第 ${i + 1} 轮`).replace(/\s+/g, ' ').trim(),
    isActive: t.dispatchId === task.dispatchId,
    running: t.status === 'running',
  }));
}

function renderTurnJumpButtonAndPopover(): void {
  const btn = $('#btn-turn-jump');
  const pop = $('#turn-jump-popover');
  const task = getSelectedTask();
  if (!task || activeTab !== 'tasks') {
    btn.hidden = true;
    turnJumpOpen = false;
    pop.hidden = true;
    btn.setAttribute('aria-expanded', 'false');
    return;
  }
  const entries = getSessionTurnEntries(task);
  btn.hidden = false;
  btn.title = `对话历史跳转（共 ${entries.length} 轮）`;
  btn.setAttribute('aria-expanded', String(turnJumpOpen));
  if (!turnJumpOpen) {
    pop.hidden = true;
    return;
  }
  pop.hidden = false;
  const nextHtml = entries
    .map(
      (e) => `<button type="button" class="turn-jump-item ${e.isActive ? 'active' : ''}" data-jump-turn-kind="${e.kind}" data-jump-turn-id="${esc(e.dispatchId)}" data-jump-turn-idx="${e.turnIndex}" title="${esc(e.label)}">
        ${e.running ? '<span class="dot pulse"></span>' : ''}
        <span class="turn-jump-label">${esc(e.label)}</span>
        ${entries.length > 1 ? `<span class="turn-jump-meta">#${e.turnIndex + 1}</span>` : ''}
      </button>`,
    )
    .join('');
  if (nextHtml !== lastTurnJumpHtml) {
    pop.innerHTML = nextHtml;
    lastTurnJumpHtml = nextHtml;
  }
}

function closeTurnJump(): void {
  if (!turnJumpOpen) return;
  turnJumpOpen = false;
  lastTurnJumpHtml = '';
  $('#turn-jump-popover').hidden = true;
  $('#btn-turn-jump').setAttribute('aria-expanded', 'false');
}

function closeTaskPicker(): void {
  if (!taskPickerOpen) return;
  taskPickerOpen = false;
  const menu = document.getElementById('task-picker-menu');
  const btn = document.getElementById('btn-task-picker');
  if (menu) menu.hidden = true;
  if (btn) btn.setAttribute('aria-expanded', 'false');
}

function ensureSessionHistory(task: DispatchRecord | null): void {
  if (!task) return;
  const needFetch = Boolean(task.external || task.parentDispatchId);
  if (!needFetch) return;
  const cacheKey = task.dispatchId;
  if (sessionHistoryCache.has(cacheKey) || historyLoadingIds.has(cacheKey)) return;
  const boundCid = pinnedConversationId || state?.conversationId || '';
  if (!boundCid) return;
  historyLoadingIds.add(cacheKey);
  void callTool<{ messages?: SessionTurnMessage[] }>('get_session_history', {
    dispatch_id: task.dispatchId,
    conversation_id: boundCid,
    cwd: pinnedCwd || state?.activeCwd || undefined,
  })
    .then((res) => {
      if (sessionHistoryCache.size >= 40) {
        const oldest = sessionHistoryCache.keys().next().value;
        if (oldest) sessionHistoryCache.delete(oldest);
      }
      sessionHistoryCache.set(cacheKey, res.ok && Array.isArray(res.data?.messages) ? res.data.messages : []);
    })
    .catch(() => {
      sessionHistoryCache.set(cacheKey, []);
    })
    .finally(() => {
      historyLoadingIds.delete(cacheKey);
      if (getSelectedTask()?.dispatchId === task.dispatchId && activeTab === 'tasks') {
        renderTurnJumpButtonAndPopover();
        renderTasksTabPreservingScroll();
      }
    });
}

function statusLabel(st: DispatchRecord['status']): { text: string; cls: string } {
  switch (st) {
    case 'running':
      return { text: '运行中', cls: 'blue' };
    case 'pending':
      return { text: '待选执行器', cls: 'yellow' };
    case 'completed':
      return { text: '已完成', cls: 'green' };
    case 'failed':
      return { text: '失败', cls: 'red' };
    case 'aborted':
      return { text: '已中止', cls: '' };
  }
}

function workspaceLabel(m: WorkspaceMode): string {
  if (m === 'worktree') return 'Worktree';
  if (m === 'in-place') return '原地目录';
  return '智能工作区';
}

function effortTone(level: string): string {
  const v = level.toLowerCase();
  if (!v) return 'auto';
  if (v === 'low' || v === 'minimal' || v === 'none') return 'low';
  if (v === 'medium' || v === 'default' || v === 'balanced') return 'medium';
  if (v === 'high') return 'high';
  if (v === 'xhigh') return 'xhigh';
  if (v === 'persistent') return 'persistent';
  return 'max';
}

function effortDisplay(level: string): string {
  if (!level) return '默认';
  return level;
}

function currentModelEfforts(exec: Executor): string[] {
  if (!state) return ['', 'low', 'medium', 'high', 'xhigh'];
  const st = state.settings;
  const models = exec === 'codex' ? state.codexModels : state.opencodeModels;
  const chosenId =
    exec === 'codex'
      ? st.codexPolicy === 'custom' && st.codexModel
        ? st.codexModel
        : state.executors.codex.defaultModel || ''
      : st.opencodePolicy === 'custom' && st.opencodeModel
        ? st.opencodeModel
        : state.executors.opencode.defaultModel || '';
  const modelObj =
    models.find((m) => m.id === chosenId) ||
    models.find((m) => m.isDefault) ||
    models[0];
  const raw = modelObj?.efforts?.length
    ? modelObj.efforts
    : exec === 'codex'
      ? ['low', 'medium', 'high', 'xhigh']
      : ['low', 'medium', 'high', 'max'];
  return ['', ...Array.from(new Set(raw))];
}

function formatInlineMd(raw: string): string {
  const codeSpans: string[] = [];
  let html = esc(raw).replace(/`([^`]+)`/g, (_m, inner: string) => {
    const idx = codeSpans.push(`<code>${inner}</code>`) - 1;
    return `\u0000CODE${idx}\u0000`;
  });
  html = html.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  return html.replace(/\u0000CODE(\d+)\u0000/g, (_m, i: string) => codeSpans[Number(i)] || '');
}

async function copyText(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below for sandboxed iframes without clipboard-write permission
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', 'true');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    ta.style.pointerEvents = 'none';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return Boolean(ok);
  } catch {
    return false;
  }
}

function splitTableCells(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((c) => c.trim());
}

function isTableSeparator(line: string): boolean {
  const t = line.trim();
  if (!t.includes('|') || !t.includes('-')) return false;
  return /^\|?(\s*:?-+:?\s*\|)+\s*:?-+:?\s*\|?$/.test(t);
}

function renderSimpleMarkdown(text: string): string {
  if (!text) return '';
  const blocks: string[] = [];
  const parts = text.split(/(```[\s\S]*?```)/g);
  for (const part of parts) {
    if (part.startsWith('```') && part.endsWith('```')) {
      const inner = part.slice(3, -3).replace(/^[a-zA-Z0-9_-]*\n/, '');
      blocks.push(`<pre><code>${esc(inner)}</code></pre>`);
    } else {
      const rawLines = part.split('\n');
      const out: string[] = [];
      for (let i = 0; i < rawLines.length; i++) {
        const line = rawLines[i];
        // Markdown table block detection
        if (line.includes('|') && i + 1 < rawLines.length && isTableSeparator(rawLines[i + 1])) {
          const headers = splitTableCells(line);
          const rows: string[][] = [];
          i += 2;
          while (i < rawLines.length && rawLines[i].trim().includes('|') && !/^\s*$/.test(rawLines[i])) {
            rows.push(splitTableCells(rawLines[i]));
            i++;
          }
          i -= 1;
          out.push(
            `<div class="md-table-wrap"><table class="md-table"><thead><tr>${headers.map((h) => `<th>${formatInlineMd(h)}</th>`).join('')}</tr></thead><tbody>${rows
              .map((r) => `<tr>${headers.map((_, ci) => `<td>${formatInlineMd(r[ci] ?? '')}</td>`).join('')}</tr>`)
              .join('')}</tbody></table></div>`,
          );
          continue;
        }
        const html = formatInlineMd(line);
        if (/^###\s+/.test(line)) out.push(`<h4 style="margin:10px 0 4px">${html.replace(/^###\s+/, '')}</h4>`);
        else if (/^##\s+/.test(line)) out.push(`<h3 style="margin:12px 0 6px">${html.replace(/^##\s+/, '')}</h3>`);
        else if (/^#\s+/.test(line)) out.push(`<h3 style="margin:12px 0 6px">${html.replace(/^#\s+/, '')}</h3>`);
        else if (/^[-*]\s+/.test(line)) out.push(`<div style="padding-left:12px">• ${html.replace(/^[-*]\s+/, '')}</div>`);
        else if (html) out.push(`<p style="margin:4px 0">${html}</p>`);
      }
      blocks.push(out.join(''));
    }
  }
  return blocks.join('');
}

async function callTool<T = Record<string, unknown>>(
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ ok: boolean; data?: T; error?: string }> {
  try {
    const res = await app.callServerTool({ name, arguments: args });
    const structured = (res as unknown as { structuredContent?: Record<string, unknown> }).structuredContent;
    if (res.isError) {
      const text =
        (structured?.error as string) ||
        (res.content?.find((c) => c.type === 'text') as { text?: string } | undefined)?.text ||
        '操作失败';
      return { ok: false, error: text };
    }
    return { ok: true, data: structured as T };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function taskDiffCount(task: DispatchRecord | null | undefined): number {
  if (!task) return 0;
  const loaded = Array.isArray(task.diffs) ? task.diffs.length : 0;
  return loaded || task.diffCount || 0;
}

interface StreamPayload {
  changed?: boolean;
  dispatchId?: string;
  revision?: number;
  status?: DispatchRecord['status'] | 'missing';
  versions?: TaskStreamVersions;
  events?: DispatchRecord['events'];
  planSteps?: DispatchRecord['planSteps'];
  planExplanation?: string;
  nativeSessionId?: string;
  finalMessage?: string;
  diffs?: DiffFile[];
  contextUsage?: DispatchRecord['contextUsage'];
  tokens?: DispatchRecord['tokens'];
  compactingState?: DispatchRecord['compactingState'];
  compactingError?: string;
  error?: string;
  startedMs?: number | null;
  endedMs?: number | null;
  pendingQuestions?: PendingQuestion[];
}

function applyStreamDelta(task: DispatchRecord, d: StreamPayload): void {
  if (typeof d.revision === 'number') task.revision = d.revision;
  if (d.status && d.status !== 'missing') {
    task.status = d.status;
    if (d.status !== 'running') stoppingTaskIds.delete(task.dispatchId);
  }
  if (d.events) {
    task.events = d.events;
    task.eventCount = d.events.length;
  }
  if (Array.isArray(d.planSteps)) task.planSteps = d.planSteps;
  if (typeof d.planExplanation === 'string') task.planExplanation = d.planExplanation;
  if (typeof d.nativeSessionId === 'string' && d.nativeSessionId) task.nativeSessionId = d.nativeSessionId;
  if (typeof d.finalMessage === 'string') task.finalMessage = d.finalMessage;
  if (d.diffs) {
    task.diffs = d.diffs;
    task.diffCount = d.diffs.length;
  }
  if (d.contextUsage !== undefined) task.contextUsage = d.contextUsage;
  if (d.tokens !== undefined) task.tokens = d.tokens;
  if (d.compactingState !== undefined) task.compactingState = d.compactingState;
  if (d.compactingError !== undefined) task.compactingError = d.compactingError;
  if (typeof d.error === 'string') task.error = d.error;
  if (d.startedMs !== undefined) task.startedMs = d.startedMs;
  if (d.endedMs !== undefined) task.endedMs = d.endedMs;
  task.summaryOnly = false;
}

function ensureTaskDetail(task: DispatchRecord | null | undefined): void {
  if (!task || !task.summaryOnly || taskDetailLoadingIds.has(task.dispatchId)) return;
  const cid = pinnedConversationId || state?.conversationId || '';
  const cwd = pinnedCwd || state?.activeCwd || '';
  if (!cid) return;
  const taskId = task.dispatchId;
  taskDetailLoadingIds.add(taskId);
  void callTool<StreamPayload>('stream_task', {
    dispatch_id: taskId,
    last_revision: 0,
    conversation_id: cid,
    cwd: cwd || undefined,
  })
    .then((res) => {
      if (!res.ok || !res.data || res.data.status === 'missing') return;
      const live = state?.tasks.find((t) => t.dispatchId === taskId);
      if (!live) return;
      applyStreamDelta(live, res.data);
      if (res.data.versions) streamVersionsByTask.set(taskId, res.data.versions);
      if (getSelectedTask()?.dispatchId === taskId && activeTab !== 'native') renderAll(false);
    })
    .finally(() => {
      taskDetailLoadingIds.delete(taskId);
    });
}

function buildSettingsPayload(scope: 'chat' | 'global'): Record<string, unknown> | null {
  if (!state) return null;
  const cid = pinnedConversationId || state.conversationId || '';
  if (!cid) return null;
  const src = scope === 'chat' ? state.settings : state.globalDefaults;
  return {
    conversation_id: cid,
    scope,
    executor: src.executor,
    workspace_mode: src.workspaceMode,
    codex_policy: src.codexPolicy,
    codex_model: src.codexModel,
    codex_effort: src.codexEffort,
    codex_speed: src.codexSpeed,
    codex_sandbox: src.codexSandbox,
    codex_approval: src.codexApproval,
    opencode_policy: src.opencodePolicy,
    opencode_model: src.opencodeModel,
    opencode_variant: src.opencodeVariant,
    opencode_agent: src.opencodeAgent,
  };
}

function hasPendingSettingsSave(): boolean {
  return (
    settingsDirtyChat ||
    settingsDirtyGlobal ||
    settingsSaveInFlight !== null ||
    settingsSaveTimer !== null
  );
}

/**
 * Serialized, coalesced settings persistence:
 * - UI updates optimistically (0ms).
 * - Bursts of rapid changes collapse into at most one in-flight save per scope.
 * - A failed intermediate save is never silently overwritten by a later success.
 */
async function flushSettingsSaves(): Promise<void> {
  if (settingsSaveTimer !== null) {
    clearTimeout(settingsSaveTimer);
    settingsSaveTimer = null;
  }
  if (settingsSaveInFlight) {
    await settingsSaveInFlight;
    if (!settingsDirtyChat && !settingsDirtyGlobal) return;
  }
  if (!state || (!settingsDirtyChat && !settingsDirtyGlobal)) return;
  const run = (async () => {
    while (state && (settingsDirtyChat || settingsDirtyGlobal)) {
      const scope: 'chat' | 'global' = settingsDirtyChat ? 'chat' : 'global';
      if (scope === 'chat') settingsDirtyChat = false;
      else settingsDirtyGlobal = false;
      const payload = buildSettingsPayload(scope);
      if (!payload) continue;
      const res = await callTool<{ settings?: ChatSettings; globalDefaults?: GlobalDefaults }>('save_settings', payload);
      if (res.ok && res.data) {
        settingsFailRetries = 0;
        clearActionError();
        if (res.data.settings) state.settings = res.data.settings;
        if (res.data.globalDefaults) state.globalDefaults = res.data.globalDefaults;
        continue;
      }
      // Retry a failed save up to two times; keep other/新 changes queued.
      if (scope === 'chat') settingsDirtyChat = true;
      else settingsDirtyGlobal = true;
      settingsFailRetries += 1;
      if (settingsFailRetries <= 2) {
        // Surface the failure immediately, then retry with a small backoff (never silently swallow it).
        showActionError(
          `配置保存失败：${res.error || '请稍后重试'}（正在自动重试 ${settingsFailRetries}/2…）`,
        );
        await new Promise((r) => window.setTimeout(r, 300 * settingsFailRetries));
        continue;
      }
      showActionError(`配置保存失败：${res.error || '请稍后重试'}`);
      if (scope === 'chat') settingsDirtyChat = false;
      else settingsDirtyGlobal = false;
      settingsFailRetries = 0;
      if (state) state.fingerprint = '';
      void pollNow(false);
      break;
    }
  })();
  settingsSaveInFlight = run;
  try {
    await run;
  } finally {
    if (settingsSaveInFlight === run) settingsSaveInFlight = null;
  }
}

function applySettingsOptimistic(
  patch: Partial<Omit<ChatSettings, 'conversationId' | 'updatedMs'>>,
  scope: 'chat' | 'global' = 'chat',
  _notice?: string,
): void {
  if (!state) return;
  if (scope === 'chat') {
    state.settings = { ...state.settings, ...patch, updatedMs: Date.now() };
  } else {
    state.globalDefaults = { ...state.globalDefaults, ...(patch as Partial<GlobalDefaults>) };
  }

  // Paint affected UI synchronously (0ms!)
  if (patch.executor !== undefined) {
    renderAll();
  } else {
    renderHeaderAndBar();
    renderComposerControls();
    if (openPopover !== 'none') renderPopover();
    if (activeTab === 'native') renderNativeTab($('#pane-inner'));
  }

  if (scope === 'chat') settingsDirtyChat = true;
  else settingsDirtyGlobal = true;
  settingsFailRetries = 0;
  if (settingsSaveTimer !== null) clearTimeout(settingsSaveTimer);
  settingsSaveTimer = window.setTimeout(() => {
    settingsSaveTimer = null;
    void flushSettingsSaves();
  }, 30);
}

async function openFileInAntigravity(workdir: string, relPath: string): Promise<void> {
  if (!workdir || !relPath) return;
  const full = relPath.startsWith('/') ? relPath : `${workdir.replace(/\/+$/, '')}/${relPath.replace(/^\/+/, '')}`;
  const uri = 'file://' + full.split('/').map((seg) => encodeURIComponent(seg)).join('/');
  try {
    const passthrough = {
      '~standard': { version: 1 as const, vendor: 'agent-supervisor', validate: (value: unknown) => ({ value }) },
      safeParse: (value: unknown) => ({ success: true as const, data: value }),
      parse: (value: unknown) => value,
    };
    const res = (await app.request(
      {
        method: 'com.google.antigravity/toggle-aux-pane',
        params: { tabType: 'fileView', uri },
      },
      passthrough as never,
    )) as { isError?: boolean } | undefined;
    if (res?.isError) showActionError(`当前视图不支持直接打开文件预览：${full}`);
  } catch {
    showActionError(`无法自动打开文件预览，请手动查看：${full}`);
  }
}

function applyTheme(theme: 'light' | 'dark'): void {
  document.documentElement.dataset.theme = theme;
  try {
    applyDocumentTheme(theme);
  } catch {
    // ignore
  }
}

// ── Header, Tabs & Effort Slider Rendering ───────────────────────────────────
function renderHeaderAndBar(): void {
  if (!state) return;
  const exec = activeExecutor();
  const hasRunning = state.tasks.some((t) => t.status === 'running');

  $('#spectrum-bar').classList.toggle('is-running', hasRunning);
  $('#running-pulse').hidden = !hasRunning;

  const cx = state.executors.codex;
  const oc = state.executors.opencode;
  $('#dot-codex').className = `dot ${cx.available ? 'ok' : 'off'}`;
  $('#dot-opencode').className = `dot ${oc.available ? 'ok' : 'off'}`;
  $('#exec-switch').dataset.active = exec;
  $('#btn-exec-codex').classList.toggle('active', exec === 'codex');
  $('#btn-exec-opencode').classList.toggle('active', exec === 'opencode');

  // Compact quiet Quota pill (shows active executor's primary/secondary cleanly)
  const qBtn = $('#btn-quota');
  let qText = '—';
  let qTone = '';
  if (exec === 'codex' && state.codexQuota) {
    const p = state.codexQuota.primary;
    const s = state.codexQuota.secondary;
    const segs: string[] = [];
    if (p) segs.push(`${Math.round(p.remainingPercent)}%`);
    if (s) segs.push(`${s.label} ${Math.round(s.remainingPercent)}%`);
    qText = segs.join(' · ') || '—';
    const minRem = Math.min(p?.remainingPercent ?? 100, s?.remainingPercent ?? 100);
    qTone = minRem < 15 ? 'tone-low' : minRem <= 30 ? 'tone-warn' : 'tone-ok';
  } else if (exec === 'opencode') {
    if (state.opencodeQuota?.windows?.length) {
      const w0 = state.opencodeQuota.windows[0];
      qText = `${w0.label} ${Math.round(w0.remainingPercent)}%`;
      qTone = w0.remainingPercent < 15 ? 'tone-low' : w0.remainingPercent <= 30 ? 'tone-warn' : 'tone-ok';
    } else if (state.opencodeStats7d) {
      qText = `7d ${fmtTokens(state.opencodeStats7d.tokens.input + state.opencodeStats7d.tokens.output)}`;
      qTone = 'tone-ok';
    }
  }
  qBtn.className = `quiet-pill ${qTone}`;
  $('#quota-val').textContent = qText;

  // Workspace pill in subbar
  $('#ws-val').textContent = workspaceLabel(state.settings.workspaceMode);

  // Tab counts (scoped to active executor + pending choices awaiting executor selection)
  const cxCount = groupedVisibleTasks('codex').length;
  const ocCount = groupedVisibleTasks('opencode').length;
  const cxCntEl = document.getElementById('cnt-codex');
  const ocCntEl = document.getElementById('cnt-opencode');
  if (cxCntEl) {
    cxCntEl.hidden = cxCount === 0;
    if (cxCount > 0) cxCntEl.textContent = String(cxCount);
  }
  if (ocCntEl) {
    ocCntEl.hidden = ocCount === 0;
    if (ocCount > 0) ocCntEl.textContent = String(ocCount);
  }

  const grouped = groupedVisibleTasks(exec);
  const runningCnt = state.tasks.filter(
    (t) => (t.executor === exec && t.status === 'running') || t.status === 'pending',
  ).length;
  $('#badge-tasks').textContent = runningCnt > 0 ? `${runningCnt} 运行` : String(grouped.length);

  const task = getSelectedTask(exec);
  const diffs = task ? task.diffs || [] : workspaceDiffs;
  const diffCount = task ? taskDiffCount(task) : workspaceDiffs.length;
  if (diffCount > 0) {
    const add = diffs.reduce((a, f) => a + f.additions, 0);
    const del = diffs.reduce((a, f) => a + f.deletions, 0);
    const badgeEl = $('#badge-diff');
    const nextHtml = `${diffCount} <span class="diff-add-num">+${add}</span> <span class="diff-del-num">-${del}</span>`;
    if (badgeEl.dataset.sig !== nextHtml) {
      badgeEl.dataset.sig = nextHtml;
      badgeEl.innerHTML = nextHtml;
    }
  } else {
    const badgeEl = $('#badge-diff');
    if (badgeEl.dataset.sig !== '0') {
      badgeEl.dataset.sig = '0';
      badgeEl.textContent = '0';
    }
  }
  renderConvBindControl();
  renderTurnJumpButtonAndPopover();
}

function closeConvBind(): void {
  if (!convBindOpen) return;
  convBindOpen = false;
  const pop = document.getElementById('conv-bind-popover');
  const btn = document.getElementById('btn-conv-bind');
  if (pop) pop.hidden = true;
  if (btn) btn.setAttribute('aria-expanded', 'false');
}

function renderConvBindControl(): void {
  const btn = document.getElementById('btn-conv-bind');
  const lbl = document.getElementById('conv-bind-label');
  const dot = document.getElementById('conv-bind-hint-dot');
  const pop = document.getElementById('conv-bind-popover');
  if (!btn || !lbl || !dot || !pop || !state) return;

  const curCid = state.conversationId || '';
  const curTitle = state.conversationTitle || (state.activeCwd ? state.activeCwd.split('/').filter(Boolean).pop() || '当前对话' : '当前对话');
  const shortDir = state.activeCwd ? state.activeCwd.split('/').filter(Boolean).slice(-2).join('/') : '';
  lbl.textContent = curTitle;
  btn.title = `当前已登记反重力对话：${curTitle}${shortDir ? `\n工作目录：${state.activeCwd}` : ''}\n点击可切换查看其他反重力对话（各对话严格隔离）`;
  btn.setAttribute('aria-expanded', String(convBindOpen));

  const convs = state.conversations || [];
  const otherHasActivity = convs.some(
    (c) => c.conversationId !== curCid && (c.runningTaskCount > 0 || c.conversationId === state?.latestActiveConversationId),
  );
  dot.hidden = !otherHasActivity;

  if (!convBindOpen) {
    pop.hidden = true;
    return;
  }

  const nextHtml = `<div class="conv-bind-head">
      <span>已登记反重力对话 · 独立隔离</span>
      <span>${convs.length} 个对话</span>
    </div>
    ${
      convs.length
        ? convs
            .map((c) => {
              const isAct = c.conversationId === curCid;
              const dirShort = c.cwd ? c.cwd.split('/').filter(Boolean).slice(-2).join('/') : '';
              const statusDot = c.runningTaskCount > 0 ? 'pulse' : c.taskCount > 0 ? 'ok' : '';
              return `<button type="button" class="conv-bind-item ${isAct ? 'active' : ''}" data-bind-conv="${esc(c.conversationId)}" data-bind-cwd="${esc(c.cwd || '')}">
                <span class="dot ${statusDot}"></span>
                <div class="conv-bind-item-body">
                  <div class="conv-bind-item-title" title="${esc(c.title)}">${esc(c.title)}</div>
                  <div class="conv-bind-item-meta">
                    ${dirShort ? `<span class="conv-bind-dir" title="${esc(c.cwd)}">${esc(dirShort)}</span>` : ''}
                    ${c.runningTaskCount > 0 ? `<span class="conv-bind-tag run">${c.runningTaskCount} 运行中</span>` : ''}
                    ${c.codexCount > 0 ? `<span class="conv-bind-tag cx">Codex ${c.codexCount}</span>` : ''}
                    ${c.opencodeCount > 0 ? `<span class="conv-bind-tag oc">OpenCode ${c.opencodeCount}</span>` : ''}
                    ${c.taskCount === 0 ? '<span class="conv-bind-tag">暂无任务</span>' : c.codexCount === 0 && c.opencodeCount === 0 ? `<span class="conv-bind-tag">${c.taskCount} 待选</span>` : ''}
                    ${c.isLatestActive && !isAct ? '<span class="conv-bind-tag live">刚活跃</span>' : ''}
                  </div>
                </div>
                ${isAct ? '<span class="task-picker-check">✓</span>' : ''}
              </button>`;
            })
            .join('')
        : `<div style="padding:12px;text-align:center;font-size:12px;color:var(--ink-3)">暂无其他反重力对话记录</div>`
    }`;

  pop.hidden = false;
  if (nextHtml !== lastConvBindHtml) {
    pop.innerHTML = nextHtml;
    lastConvBindHtml = nextHtml;
  }
}

function switchBoundConversation(targetCid: string, targetCwd: string): void {
  if (!targetCid) return;
  closeConvBind();
  closeTurnJump();
  closeTaskPicker();
  closePopover();
  // Flush pending settings against the old conversation before changing the bound scope.
  void flushSettingsSaves();
  pinnedConversationId = targetCid;
  pinnedCwd = targetCwd || '';
  autoFocusOnConvSwitch = true;
  // Jump to Progress tab immediately so the selected conversation's tasks are visible right away
  if (activeTab !== 'tasks') {
    activeTab = 'tasks';
    document.querySelectorAll<HTMLButtonElement>('.nav-tab').forEach((b) => {
      const on = b.dataset.tab === 'tasks';
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', String(on));
    });
  }
  selectedByExecutor = { codex: '', opencode: '' };
  workspaceDiffs = [];
  renderedTaskId = '';
  renderedTaskStatus = '';
  renderedQuestionSig = '';
  renderedHeroSig = '';
  sessionHistoryCache.clear();
  searchQuery = '';
  const searchEl = document.querySelector<HTMLInputElement>('#side-search');
  if (searchEl) searchEl.value = '';
  if (state) state.fingerprint = '';
  void pollNow(false);
}

function paintEffortSlider(animatePop = false): void {
  const wrap = $('#effort-slider-wrap');
  const track = $('#effort-track');
  const ticksEl = $('#effort-ticks');
  const readout = $('#effort-readout');

  const count = Math.max(2, sliderStops.length);
  const clamped = Math.max(0, Math.min(count - 1, sliderIndex));
  const ratio = count > 1 ? clamped / (count - 1) : 0;
  const level = sliderStops[clamped] || '';

  wrap.dataset.tone = effortTone(level);
  wrap.style.setProperty('--eff-ratio', String(ratio));
  track.setAttribute('aria-valuemax', String(count - 1));
  track.setAttribute('aria-valuenow', String(clamped));
  track.setAttribute('aria-valuetext', effortDisplay(level));

  if (ticksEl.childElementCount !== count) {
    ticksEl.innerHTML = sliderStops
      .map((_, i) => {
        const r = count > 1 ? i / (count - 1) : 0;
        return `<span class="effort-tick ${i <= clamped ? 'passed' : ''}" style="left:calc(11px + (100% - 22px) * ${r})"></span>`;
      })
      .join('');
  } else {
    Array.from(ticksEl.children).forEach((el, i) => {
      el.classList.toggle('passed', i <= clamped);
    });
  }

  const label = effortDisplay(level);
  if (readout.textContent !== label) {
    readout.textContent = label;
    if (animatePop) {
      readout.classList.remove('pop');
      void readout.offsetWidth;
      readout.classList.add('pop');
    }
  }
}

function renderComposerControls(): void {
  if (!state) return;
  const exec = activeExecutor();
  const st = state.settings;
  const cx = state.executors.codex;
  const oc = state.executors.opencode;
  const task = getSelectedTask();

  // Inline model label
  if (exec === 'codex') {
    const model = st.codexPolicy === 'custom' && st.codexModel ? st.codexModel : cx.defaultModel || 'CLI默认';
    $('#pick-model-label').textContent = model;
    const fastOn = st.codexSpeed === 'fast' || (st.codexSpeed === 'inherit' && cx.defaultSpeed === 'fast');
    const extraBtn = $('#btn-exec-extra');
    extraBtn.className = `inline-trigger ${fastOn ? 'is-on' : ''}`;
    extraBtn.title = '一键切换 Codex Fast 加速';
    $('#exec-extra-label').textContent = fastOn ? '⚡ Fast' : '⚡ 标准';
  } else {
    const model = st.opencodePolicy === 'custom' && st.opencodeModel ? st.opencodeModel : oc.defaultModel || 'CLI默认';
    $('#pick-model-label').textContent = model.includes('/') ? model.split('/')[1] : model;
    const agent = st.opencodeAgent || oc.defaultAgent || 'build';
    const extraBtn = $('#btn-exec-extra');
    extraBtn.className = 'inline-trigger is-oc';
    extraBtn.title = '切换 OpenCode 原生 Agent';
    $('#exec-extra-label').textContent = `${agent} ▾`;
  }

  // Sync Effort Slider stops with active model (never clobber thumb position mid-drag)
  if (!sliderDragging) {
    sliderStops = currentModelEfforts(exec);
    const currentLevel = exec === 'codex' ? st.codexEffort || '' : st.opencodeVariant || '';
    const idx = sliderStops.indexOf(currentLevel);
    sliderIndex = idx >= 0 ? idx : 0;
    paintEffortSlider(false);
  }

  // Codex session permission pill (visible directly in composer controls when Codex is active)
  const permBtn = document.getElementById('btn-codex-perm');
  const permLbl = document.getElementById('codex-perm-label');
  if (permBtn && permLbl) {
    permBtn.hidden = exec !== 'codex';
    if (exec === 'codex') {
      const perm = describeCodexPermission(st.codexSandbox, st.codexApproval, cx.defaultSandbox, cx.defaultApproval);
      permBtn.className = `inline-trigger perm-trigger ${perm.tone}`.trim();
      permLbl.textContent = perm.label;
      permBtn.title = `Codex 会话权限：${perm.summary}\n点击切换免审批 / 按需审批 / 只读 / 完全访问`;
      permBtn.setAttribute('aria-expanded', String(openPopover === 'permission'));
    }
  }

  // OpenCode steer/queue toggle & send button
  const isRunningOc = Boolean(task && task.status === 'running' && task.executor === 'opencode');
  const deliveryBtn = $('#btn-steer-delivery');
  deliveryBtn.hidden = !isRunningOc;
  if (isRunningOc) {
    $('#steer-delivery-label').textContent = steerDelivery === 'queue' ? '排队' : '插队';
    deliveryBtn.className = `quiet-pill ${steerDelivery === 'queue' ? 'tone-ok' : ''}`;
  }

  const input = $<HTMLTextAreaElement>('#composer-input');
  const sendBtn = $('#composer-send');
  const sendLbl = $('#composer-send-label');
  const exName = exec === 'codex' ? 'Codex' : 'OpenCode';
  sendBtn.className = `send-btn ${exec === 'opencode' ? 'opencode' : ''}`;

  if (task && task.status === 'running') {
    if (isRunningOc && steerDelivery === 'queue') {
      input.placeholder = '输入指令排队执行，或直接点右侧「停止」中止当前任务…';
      sendLbl.textContent = '排队';
    } else {
      input.placeholder = `输入内容中途插队，或直接点右侧「停止」中止 ${task.executor === 'opencode' ? 'OpenCode' : 'Codex'}…`;
      sendLbl.textContent = '插队';
    }
  } else if (task && task.nativeSessionId && task.status !== 'pending') {
    input.placeholder = `在当前 ${task.executor === 'opencode' ? 'OpenCode' : 'Codex'} 会话继续追问…`;
    sendLbl.textContent = '追问';
  } else {
    input.placeholder = `输入任务指令派给 ${exName}… (Ctrl+Enter)`;
    sendLbl.textContent = '发送';
  }

  syncComposerActionButtons();
  $('#btn-pick-model').setAttribute('aria-expanded', String(openPopover === 'model'));
}

function syncComposerActionButtons(): void {
  const input = $<HTMLTextAreaElement>('#composer-input');
  const sendBtn = $<HTMLButtonElement>('#composer-send');
  const stopBtn = $<HTMLButtonElement>('#composer-stop');
  const stopLbl = $('#composer-stop-label');
  const exec = activeExecutor();
  const task = getSelectedTask(exec);
  const stoppable = Boolean(task && (task.status === 'running' || task.status === 'pending'));
  const hasDraft = Boolean(input.value.trim() || composerAttachments.length);

  if (!stoppable || !task) {
    stopBtn.hidden = true;
    stopBtn.disabled = false;
    stopBtn.dataset.stopId = '';
    sendBtn.hidden = false;
    return;
  }

  const isStopping = task.status === 'running' && stoppingTaskIds.has(task.dispatchId);
  stopBtn.hidden = false;
  stopBtn.disabled = isStopping;
  stopBtn.dataset.stopId = task.dispatchId;
  stopLbl.textContent = isStopping ? '停止中…' : task.status === 'pending' ? '撤销' : '停止';
  stopBtn.title = isStopping
    ? '已向执行器发送中止请求，等待执行器确认停止…'
    : task.status === 'pending'
      ? '撤销当前待确认任务'
      : '立即停止当前运行中的任务';

  // ChatGPT / Codex style: when idle input, show prominent red Stop button alone;
  // once the user types steer/queue text, pair compact Stop + Send!
  const showSendToo = hasDraft;
  sendBtn.hidden = !showSendToo;
  stopBtn.classList.toggle('is-compact', showSendToo);
}

function showComposerError(message = ''): void {
  const error = $('#composer-error');
  error.textContent = message;
  error.hidden = !message;
}

function renderComposerAttachments(): void {
  const list = $('#composer-attachments');
  list.replaceChildren();
  list.hidden = composerAttachments.length === 0;
  composerAttachments.forEach((file, index) => {
    const chip = document.createElement('div');
    chip.className = 'composer-attachment';
    chip.title = file.name;
    const label = document.createElement('span');
    label.textContent = file.name;
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.textContent = '×';
    remove.disabled = composerSubmitting;
    remove.setAttribute('aria-label', '移除附件 ' + file.name);
    remove.addEventListener('click', () => {
      if (composerSubmitting) return;
      composerAttachments.splice(index, 1);
      showComposerError();
      renderComposerAttachments();
      $<HTMLTextAreaElement>('#composer-input').focus();
    });
    chip.append(label, remove);
    list.append(chip);
  });
  syncComposerActionButtons();
}

function addComposerAttachments(files: File[]): void {
  if (composerSubmitting || !files.length) return;
  // No count/size limit: all selected files are kept and encoded sequentially at send time.
  composerAttachments = [...composerAttachments, ...files];
  showComposerError();
  renderComposerAttachments();
  $<HTMLTextAreaElement>('#composer-input').focus();
}

function readFileBytes(file: File): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    const failed = () => reject(new Error('无法读取附件：' + file.name));
    reader.onerror = failed;
    reader.onabort = failed;
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.readAsArrayBuffer(file);
  });
}

async function encodeAttachment(file: File): Promise<AttachmentUpload> {
  try {
    const bytes = await readFileBytes(file);
    // Encode in 24 KiB (multiple of 3) chunks to avoid giant intermediate binary strings / call stack issues.
    const chunkSize = 24576;
    const parts: string[] = [];
    for (let i = 0; i < bytes.length; i += chunkSize) {
      const sub = bytes.subarray(i, Math.min(bytes.length, i + chunkSize));
      let binary = '';
      for (let j = 0; j < sub.length; j += 4096) {
        binary += String.fromCharCode(...sub.subarray(j, Math.min(sub.length, j + 4096)));
      }
      parts.push(btoa(binary));
    }
    return { name: file.name, data: parts.join('') };
  } catch {
    throw new Error('无法读取附件：' + file.name);
  }
}

// ── Upward Floating Model / Agent Popover ────────────────────────────────────
function togglePopover(kind: PopoverKind): void {
  const next: PopoverKind = openPopover === kind ? 'none' : kind;
  if (next !== 'none') {
    closeTurnJump();
    closeConvBind();
    closeTaskPicker();
  }
  openPopover = next;
  if (openPopover === 'model') modelSearch = '';
  renderPopover();
  $('#btn-pick-model').setAttribute('aria-expanded', String(openPopover === 'model'));
  document.getElementById('btn-codex-perm')?.setAttribute('aria-expanded', String(openPopover === 'permission'));
  if (openPopover === 'model') {
    window.setTimeout(() => document.getElementById('pop-model-search')?.focus(), 20);
  }
}

function closePopover(): void {
  if (openPopover === 'none') return;
  openPopover = 'none';
  $('#composer-popover').hidden = true;
  $('#btn-pick-model').setAttribute('aria-expanded', 'false');
  document.getElementById('btn-codex-perm')?.setAttribute('aria-expanded', 'false');
}

function buildModelListHtml(): string {
  if (!state) return '';
  const exec = activeExecutor();
  const st = state.settings;
  const isCx = exec === 'codex';
  const models: ModelDescriptor[] = isCx ? state.codexModels : state.opencodeModels;
  const policy = isCx ? st.codexPolicy : st.opencodePolicy;
  const chosen = isCx ? st.codexModel : st.opencodeModel;
  const defaultM = isCx ? state.executors.codex.defaultModel : state.executors.opencode.defaultModel;
  const q = modelSearch.trim().toLowerCase();
  const filtered = q
    ? models.filter(
        (m) =>
          m.id.toLowerCase().includes(q) ||
          m.displayName.toLowerCase().includes(q) ||
          (m.providerId || '').toLowerCase().includes(q),
      )
    : models;
  return filtered.length
    ? filtered
        .map((m) => {
          const isAct = policy === 'custom' ? chosen === m.id : defaultM === m.id;
          const ctx = m.contextWindow ? `${fmtTokens(m.contextWindow)}` : '';
          return `<button type="button" class="model-opt ${isAct ? 'active' : ''}" data-pick-model="${esc(m.id)}">
            <div style="min-width:0">
              <div class="model-opt-name">${esc(m.displayName)}${m.isDefault ? ' <span class="badge blue" style="margin-left:4px">默认</span>' : ''}</div>
              <div class="model-opt-sub">${esc(m.id)}</div>
            </div>
            <div style="text-align:right;font-size:10.5px;color:var(--ink-3);flex-shrink:0">
              <div>${ctx}</div>
              <div>${m.efforts.length ? `${m.efforts.length}档思考` : ''}</div>
            </div>
          </button>`;
        })
        .join('')
    : `<div style="padding:12px;text-align:center;font-size:12px;color:var(--ink-3)">未找到匹配模型</div>`;
}

function renderPopover(listOnly = false): void {
  const pop = $('#composer-popover');
  if (!state || openPopover === 'none') {
    pop.hidden = true;
    return;
  }
  const exec = activeExecutor();
  const st = state.settings;
  pop.hidden = false;

  if (openPopover === 'permission') {
    const cx = state.executors.codex;
    const perm = describeCodexPermission(st.codexSandbox, st.codexApproval, cx.defaultSandbox, cx.defaultApproval);
    const presets: Array<{
      id: string;
      title: string;
      badge?: { text: string; cls: string };
      desc: string;
      cls?: string;
    }> = [
      {
        id: 'workspace-auto',
        title: '工作区自动（免审批）',
        badge: { text: '推荐', cls: 'green' },
        desc: '工作区内读写与命令直接自动放行，不再反复弹审批确认',
        cls: 'is-auto',
      },
      {
        id: 'full-access',
        title: '完全访问（无沙盒 · 免审批）',
        badge: { text: '高权限', cls: 'yellow' },
        desc: '解除目录与沙盒限制且不弹审批，仅建议用于可信本地项目',
        cls: 'is-full',
      },
      {
        id: 'workspace-safe',
        title: '工作区安全（按需审批）',
        desc: '工作区内读写，需要提权或越界操作时弹窗请示确认',
      },
      {
        id: 'read-only',
        title: '只读保护（禁止写文件）',
        desc: '仅允许查看代码和执行只读审查，不允许修改文件',
      },
    ];
    const sandboxOpts: Array<{ value: CodexSandbox; label: string; warn?: boolean }> = [
      { value: 'inherit', label: 'CLI默认' },
      { value: 'read-only', label: '只读' },
      { value: 'workspace-write', label: '工作区写' },
      { value: 'danger-full-access', label: '完全访问', warn: true },
    ];
    const approvalOpts: Array<{ value: CodexApproval; label: string; warn?: boolean }> = [
      { value: 'inherit', label: 'CLI默认' },
      { value: 'never', label: '免审批', warn: true },
      { value: 'on-request', label: '按需审批' },
      { value: 'untrusted', label: '严格审批' },
    ];

    pop.innerHTML = `
      <div class="pop-head">
        <strong style="font-size:12.5px">Codex 会话权限</strong>
        <div style="display:flex;align-items:center;gap:4px">
          <button type="button" class="btn sm ${perm.presetId === 'inherit' ? 'primary' : 'subtle'}" data-pick-perm-preset="inherit">跟随CLI默认</button>
          <button type="button" class="ghost-btn" data-close-pop="1">✕</button>
        </div>
      </div>
      <div class="pop-body">
        <div class="perm-cli-note">
          <span>当前本机 CLI 默认</span>
          <code>${esc(cx.defaultSandbox || 'workspace-write')} · ${esc(cx.defaultApproval || 'on-request')}</code>
        </div>
        <div class="perm-preset-list">
          ${presets
            .map(
              (p) => `<button type="button" class="perm-preset ${perm.presetId === p.id ? `active ${p.cls || ''}` : ''}" data-pick-perm-preset="${p.id}">
                <div style="min-width:0">
                  <div class="perm-preset-title">${esc(p.title)}${p.badge ? `<span class="badge ${p.badge.cls}">${esc(p.badge.text)}</span>` : ''}</div>
                  <div class="perm-preset-desc">${esc(p.desc)}</div>
                </div>
                ${perm.presetId === p.id ? '<span class="badge blue" style="flex-shrink:0">当前</span>' : ''}
              </button>`,
            )
            .join('')}
        </div>
        <div class="perm-fine-box">
          <div class="perm-fine-row">
            <span class="perm-fine-label">沙盒范围</span>
            <div class="perm-pills">
              ${sandboxOpts
                .map(
                  (o) => `<button type="button" class="perm-pill ${st.codexSandbox === o.value ? `active ${o.warn ? 'warn' : ''}` : ''}" data-set-sandbox="${o.value}">${esc(o.label)}</button>`,
                )
                .join('')}
            </div>
          </div>
          <div class="perm-fine-row">
            <span class="perm-fine-label">审批策略</span>
            <div class="perm-pills">
              ${approvalOpts
                .map(
                  (o) => `<button type="button" class="perm-pill ${st.codexApproval === o.value ? `active ${o.warn ? 'warn' : ''}` : ''}" data-set-approval="${o.value}">${esc(o.label)}</button>`,
                )
                .join('')}
            </div>
          </div>
        </div>
      </div>
      <div class="pop-foot">
        <span style="font-size:11px;color:var(--ink-3)">新任务与续聊立即生效，不改动 ~/.codex/config.toml</span>
        <button type="button" class="btn sm subtle" data-save-perm-global="1">设为全局默认</button>
      </div>`;
    return;
  }

  if (openPopover === 'agent') {
    const agents = state.opencodeCapabilities.agents;
    const cur = st.opencodeAgent || state.executors.opencode.defaultAgent || 'build';
    pop.innerHTML = `
      <div class="pop-head">
        <strong style="font-size:12.5px">OpenCode Agent</strong>
        <button type="button" class="ghost-btn" data-close-pop="1">✕</button>
      </div>
      <div class="pop-body">
        <div class="model-list">
          ${agents
            .map(
              (a) => `<button type="button" class="model-opt ${cur === a.id ? 'active' : ''}" data-pick-agent="${esc(a.id)}">
                <div>
                  <div class="model-opt-name">${esc(a.name || a.id)}</div>
                  ${a.description ? `<div class="model-opt-sub" style="font-family:var(--sans)">${esc(a.description.slice(0, 72))}</div>` : ''}
                </div>
                ${cur === a.id ? '<span class="badge green">当前</span>' : ''}
              </button>`,
            )
            .join('')}
        </div>
      </div>`;
    return;
  }

  // Model Popover (update only #pop-model-list in-place when searching/refreshing to preserve CJK IME & focus)
  if (listOnly) {
    const listEl = document.getElementById('pop-model-list');
    if (listEl) {
      listEl.innerHTML = buildModelListHtml();
      return;
    }
  }

  const isCx = exec === 'codex';
  const models: ModelDescriptor[] = isCx ? state.codexModels : state.opencodeModels;
  const policy = isCx ? st.codexPolicy : st.opencodePolicy;

  pop.innerHTML = `
    <div class="pop-head">
      <strong style="font-size:12.5px">${isCx ? 'Codex' : 'OpenCode'} 模型选择 (${models.length})</strong>
      <div style="display:flex;align-items:center;gap:4px">
        <button type="button" class="btn sm ${policy === 'inherit' ? 'primary' : 'subtle'}" data-pick-inherit="1">跟随CLI默认</button>
        <button type="button" class="ghost-btn" data-close-pop="1">✕</button>
      </div>
    </div>
    <div class="pop-body">
      <input type="search" class="search-input" id="pop-model-search" placeholder="搜索模型名称或供应商…" value="${esc(modelSearch)}" />
      <div class="model-list" id="pop-model-list">${buildModelListHtml()}</div>
    </div>
    <div class="pop-foot">
      ${
        isCx
          ? (() => {
              const perm = describeCodexPermission(
                st.codexSandbox,
                st.codexApproval,
                state.executors.codex.defaultSandbox,
                state.executors.codex.defaultApproval,
              );
              return `<button type="button" class="btn sm subtle" data-open-perm-pop="1">权限: ${esc(perm.label)} ▸</button>`;
            })()
          : `<span style="font-size:11px;color:var(--ink-3)">切换立即生效，保留原有配置</span>`
      }
      <button type="button" class="btn sm subtle" data-save-as-global="1">设为全局默认</button>
    </div>`;
}

// ── Sidebar List & Main Tabs ─────────────────────────────────────────────────
function renderSidebarList(): void {
  const exec = activeExecutor();
  const list = groupedVisibleTasks(exec);
  const sel = getSelectedTask(exec);
  const el = $('#side-list');
  const exName = exec === 'codex' ? 'Codex' : 'OpenCode';
  if (!list.length) {
    el.innerHTML = `<div class="empty-state" style="padding:20px 8px"><p>${exName} 暂无对话</p></div>`;
    return;
  }
  el.innerHTML = list
    .map(({ task: t, turnCount }) => {
      const active =
        sel?.dispatchId === t.dispatchId ||
        (!t.external && t.nativeSessionId && sel?.nativeSessionId === t.nativeSessionId)
          ? 'active'
          : '';
      const dotCls = t.status === 'running' ? 'pulse' : t.status === 'completed' ? 'ok' : t.status === 'failed' ? 'off' : '';
      return `<button type="button" class="side-item ${active}" data-select-task="${esc(t.dispatchId)}">
        <div class="side-item-top">
          <span class="side-item-title">${esc(t.title)}</span>
          <span class="dot ${dotCls}"></span>
        </div>
        <div class="side-item-meta">
          ${t.external ? '<span>外部会话</span><span>·</span>' : turnCount > 1 ? `<span>${turnCount}轮</span><span>·</span>` : ''}
          <span>${esc(t.model ? t.model.split('/').pop() : '默认')}</span>
          ${taskDiffCount(t) ? `<span>· ${taskDiffCount(t)}文件</span>` : ''}
        </div>
      </button>`;
    })
    .join('');
}

const COMPACT_RING_SVG =
  '<svg viewBox="0 0 16 16" aria-hidden="true"><circle class="compact-ring-track" cx="8" cy="8" r="6"></circle><circle class="compact-ring-arc" cx="8" cy="8" r="6"></circle></svg>';

function renderCompactRing(extraClass = ''): string {
  return `<span class="compact-ring${extraClass ? ` ${extraClass}` : ''}" aria-hidden="true">${COMPACT_RING_SVG}</span>`;
}

function renderContextMeter(task: DispatchRecord): string {
  const ctx = task.contextUsage;
  const used = ctx?.usedTokens || 0;
  const limit = ctx?.limitTokens || 0;
  const pct = ctx?.percent ?? (limit > 0 ? Math.min(100, Math.round((used / limit) * 1000) / 10) : null);
  const fillCls = pct != null && pct >= 85 ? 'crit' : pct != null && pct >= 70 ? 'warn' : '';
  const cacheHit = ctx && (ctx.cacheRead || 0) > 0 && used > 0 ? ` · 缓存 ${Math.round(((ctx.cacheRead || 0) / used) * 100)}%` : '';
  const compactCount = ctx?.compactions ? ` · 压缩×${ctx.compactions}` : '';

  const canCompact = Boolean(task.nativeSessionId && !task.external && (task.executor === 'codex' || task.executor === 'opencode'));
  const isCompacting = task.compactingState === 'running';
  let compactBtn = '';
  if (canCompact) {
    if (task.compactingState === 'queued') {
      compactBtn = `<button type="button" class="btn sm subtle" data-compact="${esc(task.dispatchId)}" data-caction="cancel" title="将在当前轮次完成后自动压缩上下文">取消排队</button>`;
    } else if (isCompacting) {
      compactBtn = `<button type="button" class="btn sm subtle compact-status-btn" disabled aria-label="正在压缩上下文">${renderCompactRing()}<span>压缩中…</span></button>`;
    } else {
      const act = task.status === 'running' && task.executor === 'codex' ? 'queue' : 'start';
      compactBtn = `<button type="button" class="btn sm subtle" data-compact="${esc(task.dispatchId)}" data-caction="${act}">${act === 'queue' ? '完成后压缩' : '压缩上下文'}</button>`;
    }
  }

  return `<div class="ctx-inline${isCompacting ? ' is-compacting' : ''}"${isCompacting ? ' aria-busy="true"' : ''}>
    <div class="ctx-row">
      <span>上下文 <strong>${used > 0 ? `${fmtTokens(used)}${limit > 0 ? ` / ${fmtTokens(limit)}` : ''}${pct != null ? ` (${pct}%)` : ''}` : '待上报'}</strong>${cacheHit}${compactCount}</span>
      <span style="display:inline-flex;gap:5px">
        ${compactBtn}
        ${task.nativeSessionId && !task.external ? `<button type="button" class="btn sm subtle" data-fork="${esc(task.dispatchId)}">分叉</button>` : ''}
      </span>
    </div>
    ${pct != null ? `<div class="ctx-bar"><div class="ctx-bar-fill ${fillCls}" style="width:${Math.min(100, Math.max(2, pct))}%"></div></div>` : ''}
    ${task.compactingError ? `<div style="font-size:11px;color:var(--g-red-ink)">${esc(task.compactingError)}</div>` : ''}
  </div>`;
}

function renderQuestionCard(q: PendingQuestion): string {
  const fields = q.fields && q.fields.length > 0 ? q.fields : null;
  const qErr = questionErrors.get(q.questionId) || '';
  const qErrHtml = qErr ? `<div class="q-inline-error" role="alert">${esc(qErr)}</div>` : '';
  const permHintHtml =
    q.executor === 'codex' && q.kind === 'approval'
      ? `<div class="q-perm-hint">
          <span>不想每次手动点审批？可为 Codex 开启工作区免审批</span>
          <button type="button" class="btn sm subtle" data-open-perm-pop="1">设置会话权限</button>
        </div>`
      : '';
  if (fields && fields.length > 1) {
    const selMap = multiFieldSelections.get(q.questionId) || {};
    const fieldsHtml = fields
      .map((f) => {
        const chosen = selMap[f.id] || '';
        const optBtns = (f.options || [])
          .map(
            (o) =>
              `<button type="button" class="btn sm subtle q-opt-btn ${chosen === o.value ? 'selected' : ''}" data-qf-pick="${esc(q.questionId)}" data-qf-id="${esc(f.id)}" data-qf-val="${esc(o.value)}">${esc(o.label)}</button>`,
          )
          .join('');
        return `<div class="q-field">
          <div class="q-field-label">${esc(f.label)}${f.prompt && f.prompt !== f.label ? ` · <span style="font-weight:400;color:var(--ink-2)">${esc(f.prompt)}</span>` : ''}</div>
          ${optBtns ? `<div class="q-field-opts">${optBtns}</div>` : ''}
          <input type="text" class="search-input" data-qf-input="${esc(q.questionId)}" data-qf-id="${esc(f.id)}" placeholder="或输入自定义回答…" value="${esc(chosen)}" />
        </div>`;
      })
      .join('');
    return `<div class="alert-card">
      <div class="alert-title">${esc(q.title)} <span class="badge yellow">${q.executor === 'codex' ? 'Codex' : 'OpenCode'}</span></div>
      ${q.prompt ? `<div class="alert-body">${esc(q.prompt)}</div>` : ''}
      ${fieldsHtml}
      ${qErrHtml}
      <div class="action-row">
        <button type="button" class="btn sm primary" data-qf-submit="${esc(q.questionId)}">提交全部回答</button>
      </div>
    </div>`;
  }

  const singleFieldId = fields?.[0]?.id || '';
  const optsHtml = (q.options || [])
    .map(
      (o) =>
        `<button type="button" class="btn sm ${o.value === 'decline' || o.value === 'reject' ? 'danger' : 'primary'}" data-q-reply="${esc(q.questionId)}" data-q-field="${esc(singleFieldId)}" data-q-val="${esc(o.value)}">${esc(o.label)}</button>`,
    )
    .join('');

  return `<div class="alert-card">
    <div class="alert-title">${esc(q.title)} <span class="badge yellow">${q.executor === 'codex' ? 'Codex' : 'OpenCode'}</span></div>
    <div class="alert-body">${esc(q.prompt)}</div>
    ${qErrHtml}
    <div class="action-row">${optsHtml}</div>
    ${
      q.allowFreeText !== false
        ? `<div style="display:flex;gap:6px;margin-top:4px">
            <input type="text" class="search-input" data-q-input="${esc(q.questionId)}" data-q-field="${esc(singleFieldId)}" placeholder="输入自定义回复…" />
            <button type="button" class="btn sm primary" data-q-submit="${esc(q.questionId)}" data-q-field="${esc(singleFieldId)}">提交</button>
          </div>`
        : ''
    }
    ${permHintHtml}
  </div>`;
}

const ICO_CHEV = '<svg class="activity-chev" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3.5L10.5 8L6 12.5"/></svg>';
const ICO_TERM = '<svg class="activity-lead-ico" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="1.8" y="2.6" width="12.4" height="10.8" rx="2.2"/><path d="M4.8 6.4L7 8.4L4.8 10.4M8.4 10.4h2.8"/></svg>';
const ICO_THINK = '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round"><circle cx="8" cy="8" r="2.2"/><path d="M8 2.2v1.6M8 12.2v1.6M2.2 8h1.6M12.2 8h1.6M3.9 3.9l1.1 1.1M11 11l1.1 1.1M12.1 3.9L11 5M5 11l-1.1 1.1"/></svg>';
const ICO_SHELL = '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"><rect x="1.8" y="2.8" width="12.4" height="10.4" rx="2"/><path d="M4.8 6.5L6.8 8.2L4.8 9.9M8.2 9.9h2.6"/></svg>';
const ICO_FILE = '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"><path d="M9.5 2H4.2A1.2 1.2 0 0 0 3 3.2v9.6A1.2 1.2 0 0 0 4.2 14h7.6a1.2 1.2 0 0 0 1.2-1.2V5.5L9.5 2z"/><path d="M9.5 2v3.5H13"/></svg>';
const ICO_WARN = '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><circle cx="8" cy="8" r="5.8"/><path d="M8 5.2v3.4M8 11h.01"/></svg>';

function fmtStepDur(ms?: number): string {
  if (!ms || ms <= 0) return '';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function describeEventRow(ev: DispatchRecord['events'][number]): {
  ico: string;
  kindLbl: string;
  oneLine: string;
  dur: string;
  body: string;
  rowCls: string;
  isErr: boolean;
} {
  const isCmd = ev.kind === 'command' || ev.kind === 'tool';
  const isThink = ev.kind === 'reasoning';
  const isCommentary = ev.kind === 'commentary';
  const isFile = ev.kind === 'file_change';
  const isErr = ev.kind === 'error' || ev.status === 'error';
  const ico = isCmd ? ICO_SHELL : isFile ? ICO_FILE : isErr ? ICO_WARN : ICO_THINK;
  const kindLbl =
    ev.kind === 'command'
      ? 'Shell'
      : ev.kind === 'tool'
        ? 'Tool'
        : isThink
          ? '思考'
          : isCommentary
            ? '说明'
            : isFile
              ? '文件'
              : ev.kind === 'steer'
                ? '插队'
                : ev.kind === 'compaction'
                  ? '压缩'
                  : isErr
                    ? '错误'
                    : '步骤';

  // For reasoning & commentary events, show actual text excerpt rather than generic "思考过程"/"过程说明"
  const rawPreview = isThink || isCommentary ? ev.text || ev.title || '' : ev.command || ev.title || ev.text || '';
  const oneLine = rawPreview.replace(/\s+/g, ' ').trim();
  const dur = fmtStepDur(ev.durationMs);
  const body =
    ev.output ||
    ((isThink || isCommentary) && ev.text ? ev.text : ev.text && ev.text.length > 90 ? ev.text : '') ||
    (ev.changes ? ev.changes.map((c) => `[${c.kind}] ${c.path} (+${c.additions}/-${c.deletions})`).join('\n') : '');
  const rowCls = `${isCmd ? 'is-cmd' : ''} ${isFile ? 'is-file' : ''} ${isErr ? 'is-err' : ''} ${body ? '' : 'no-detail'}`.trim();
  return { ico, kindLbl, oneLine, dur, body, rowCls, isErr };
}

function renderSingleActivityRow(ev: DispatchRecord['events'][number]): string {
  const { ico, kindLbl, oneLine, dur, body, rowCls, isErr } = describeEventRow(ev);
  const stepKey = `ev-${ev.id}`;
  const isOpen = userOpenKeys.has(stepKey) ? 'open' : '';
  if (!body) {
    return `<div class="activity-row ${rowCls}" data-ev-id="${esc(ev.id)}">
      <summary>
        <span class="activity-row-ico">${ico}</span>
        <span class="activity-row-kind ${isErr ? 'err' : ''}">${kindLbl}</span>
        <span class="activity-row-dur">${dur}</span>
        <span class="activity-row-text" title="${esc(oneLine)}">${esc(oneLine)}</span>
        <span class="ev-run-slot">${ev.status === 'running' ? '<span class="dot pulse"></span>' : ''}</span>
      </summary>
    </div>`;
  }
  return `<details class="activity-row ${rowCls}" data-ev-id="${esc(ev.id)}" data-step-key="${esc(stepKey)}" ${isOpen}>
    <summary>
      <span class="activity-row-ico">${ico}</span>
      <span class="activity-row-kind ${isErr ? 'err' : ''}">${kindLbl}</span>
      <span class="activity-row-dur">${dur}</span>
      <span class="activity-row-text" title="${esc(oneLine)}">${esc(oneLine)}</span>
      <span class="ev-run-slot">${ev.status === 'running' ? '<span class="dot pulse"></span>' : ''}</span>
    </summary>
    <pre class="activity-detail">${esc(body)}</pre>
  </details>`;
}

function summarizeActivity(task: DispatchRecord): { summaryText: string; liveHint: string } {
  let cmdCount = 0;
  let thinkCount = 0;
  let fileCount = 0;
  for (const ev of task.events) {
    if (ev.kind === 'command' || ev.kind === 'tool') cmdCount += 1;
    else if (ev.kind === 'reasoning') thinkCount += 1;
    else if (ev.kind === 'file_change') fileCount += 1;
  }
  let summaryText = '';
  if (cmdCount > 0 && thinkCount > 0) summaryText = `运行了 ${cmdCount} 条命令 · ${thinkCount} 次思考`;
  else if (cmdCount > 0) summaryText = `运行了 ${cmdCount} 条命令`;
  else if (thinkCount > 0) summaryText = `思考了 ${thinkCount} 次`;
  else if (fileCount > 0) summaryText = `修改了 ${fileCount} 处文件`;
  else summaryText = `执行了 ${task.events.length} 个步骤`;

  const lastEv = task.events[task.events.length - 1];
  const liveRaw = lastEv
    ? lastEv.kind === 'reasoning'
      ? lastEv.text || lastEv.title || ''
      : lastEv.command || lastEv.title || lastEv.text || ''
    : '';
  const liveHint = task.status === 'running' && liveRaw ? liveRaw.replace(/\s+/g, ' ').trim().slice(0, 90) : '';
  return { summaryText, liveHint };
}

interface TaskProgressInfo {
  mode: 'plan' | 'stage';
  pct: number;
  displayPct: number;
  stageKey: 'connecting' | 'thinking' | 'tooling' | 'writing' | 'compacting' | 'waiting' | 'plan' | 'done';
  stageText: string;
  metricText: string;
  completedSteps: number;
  totalSteps: number;
  activeSteps: PlanStep[];
}

function computeTaskProgress(task: DispatchRecord, nowMs = Date.now()): TaskProgressInfo {
  const allSteps = Array.isArray(task.planSteps) ? task.planSteps : [];
  const activeSteps = allSteps.filter((s) => s.status !== 'cancelled');
  const hasOpenQuestion = Boolean(
    state?.pendingQuestions?.some((q) => q.dispatchId === task.dispatchId && q.status === 'open'),
  );

  // Compaction status always takes precedence so manual compaction of an idle/completed task is visible too.
  if (task.compactingState === 'running') {
    return {
      mode: 'stage',
      pct: 100,
      displayPct: 100,
      stageKey: 'compacting',
      stageText: '正在压缩上下文…',
      metricText: '压缩中…',
      completedSteps: 0,
      totalSteps: 0,
      activeSteps: [],
    };
  }

  // Priority 1: Real Plan / Todo checklist reported by Codex (update_plan) or OpenCode (todowrite / checklist)
  if (activeSteps.length > 0) {
    const total = activeSteps.length;
    const completed = activeSteps.filter((s) => s.status === 'completed').length;
    const inProg = activeSteps.find((s) => s.status === 'in_progress');
    const nextPending = activeSteps.find((s) => s.status === 'pending');
    const rawPct = Math.round((completed / total) * 100);

    if (task.status === 'running') {
      if (hasOpenQuestion) {
        return {
          mode: 'plan',
          pct: Math.max(8, rawPct),
          displayPct: rawPct,
          stageKey: 'waiting',
          stageText: '等待你的审批 / 回复…',
          metricText: `${completed}/${total} · ${rawPct}%`,
          completedSteps: completed,
          totalSteps: total,
          activeSteps,
        };
      }
      if (completed >= total) {
        return {
          mode: 'plan',
          pct: 100,
          displayPct: 100,
          stageKey: 'writing',
          stageText: task.finalMessage ? '计划步骤已完成，正在输出总结…' : '计划步骤已完成，正在收尾…',
          metricText: `${completed}/${total} · 100%`,
          completedSteps: completed,
          totalSteps: total,
          activeSteps,
        };
      }
      const focusStep = inProg?.step || nextPending?.step || '';
      const stageText = focusStep
        ? inProg
          ? `进行中：${focusStep}`
          : `下一步：${focusStep}`
        : '按执行计划推进中…';
      return {
        mode: 'plan',
        pct: rawPct === 0 ? 8 : Math.min(98, rawPct),
        displayPct: rawPct,
        stageKey: 'plan',
        stageText,
        metricText: `${completed}/${total} · ${rawPct}%`,
        completedSteps: completed,
        totalSteps: total,
        activeSteps,
      };
    }

    const terminalPct = task.status === 'completed' && completed === total ? 100 : rawPct;
    return {
      mode: 'plan',
      pct: terminalPct,
      displayPct: terminalPct,
      stageKey: 'done',
      stageText: task.status === 'completed' ? `计划已完成（${completed}/${total} 步）` : `已执行 ${completed}/${total} 步`,
      metricText: `${completed}/${total} · ${terminalPct}%`,
      completedSteps: completed,
      totalSteps: total,
      activeSteps,
    };
  }

  // Priority 2: Real execution-stage progress for simple chats without a plan checklist
  const elapsed = task.startedMs ? Math.max(0, (task.endedMs || nowMs) - task.startedMs) : 0;
  if (task.status !== 'running') {
    const terminalPct = task.status === 'completed' ? 100 : 0;
    return {
      mode: 'stage',
      pct: terminalPct,
      displayPct: terminalPct,
      stageKey: 'done',
      stageText: '',
      metricText: '',
      completedSteps: 0,
      totalSteps: 0,
      activeSteps: [],
    };
  }

  const actionEvents = task.events.filter(
    (e) => e.kind === 'command' || e.kind === 'tool' || e.kind === 'file_change',
  );
  const doneActions = actionEvents.filter((e) => e.status === 'ok' || e.status === 'error').length;
  const runningAction = [...actionEvents].reverse().find((e) => e.status === 'running');
  const reasoningEvents = task.events.filter((e) => e.kind === 'reasoning');
  const runningReasoning = reasoningEvents.some((e) => e.status === 'running');
  const totalReasoningChars = reasoningEvents.reduce((acc, e) => acc + (e.text?.length || 0), 0);

  if (hasOpenQuestion) {
    const pct = Math.max(35, Math.min(80, 45 + doneActions * 8));
    return {
      mode: 'stage',
      pct,
      displayPct: pct,
      stageKey: 'waiting',
      stageText: '等待你的审批 / 回复…',
      metricText: `等待确认 · ${pct}%`,
      completedSteps: 0,
      totalSteps: 0,
      activeSteps: [],
    };
  }

  if (runningAction) {
    const rawHint = (runningAction.command || runningAction.title || '').replace(/\s+/g, ' ').trim();
    const hint = rawHint.length > 42 ? `${rawHint.slice(0, 42)}…` : rawHint;
    const pct = Math.min(
      82,
      46 + Math.round((1 - Math.exp(-(doneActions * 0.7 + actionEvents.length * 0.25) / 2.2)) * 36),
    );
    const stageText =
      runningAction.kind === 'file_change'
        ? `正在修改文件${hint ? ` · ${hint}` : '…'}`
        : runningAction.kind === 'command'
          ? `正在执行命令${hint ? ` · ${hint}` : '…'}`
          : `正在调用工具${hint ? ` · ${hint}` : '…'}`;
    return {
      mode: 'stage',
      pct,
      displayPct: pct,
      stageKey: 'tooling',
      stageText,
      metricText: `工具执行 (${doneActions}/${actionEvents.length}) · ${pct}%`,
      completedSteps: 0,
      totalSteps: 0,
      activeSteps: [],
    };
  }

  if (task.finalMessage && task.finalMessage.length > 0) {
    const pct = Math.min(96, 82 + Math.round((1 - Math.exp(-task.finalMessage.length / 500)) * 14));
    return {
      mode: 'stage',
      pct,
      displayPct: pct,
      stageKey: 'writing',
      stageText: '正在输出回复…',
      metricText: `输出回复 · ${pct}%`,
      completedSteps: 0,
      totalSteps: 0,
      activeSteps: [],
    };
  }

  if (actionEvents.length > 0) {
    const pct = Math.min(80, 50 + Math.round((1 - Math.exp(-doneActions / 2.5)) * 30));
    return {
      mode: 'stage',
      pct,
      displayPct: pct,
      stageKey: 'tooling',
      stageText: runningReasoning
        ? `分析执行结果中（已完成 ${doneActions} 步）…`
        : `处理工具结果（已完成 ${doneActions} 步）…`,
      metricText: `已执行 ${doneActions} 步 · ${pct}%`,
      completedSteps: 0,
      totalSteps: 0,
      activeSteps: [],
    };
  }

  if (reasoningEvents.length > 0) {
    const boost = Math.round((1 - Math.exp(-(totalReasoningChars / 450 + elapsed / 12_000))) * 22);
    const pct = Math.min(54, 30 + boost);
    return {
      mode: 'stage',
      pct,
      displayPct: pct,
      stageKey: 'thinking',
      stageText: '正在思考分析…',
      metricText: `思考中 · ${pct}%`,
      completedSteps: 0,
      totalSteps: 0,
      activeSteps: [],
    };
  }

  if (task.nativeSessionId) {
    const pct = Math.min(28, 18 + Math.round((1 - Math.exp(-elapsed / 6000)) * 10));
    return {
      mode: 'stage',
      pct,
      displayPct: pct,
      stageKey: 'connecting',
      stageText: '已发送指令，等待模型响应…',
      metricText: `等待响应 · ${pct}%`,
      completedSteps: 0,
      totalSteps: 0,
      activeSteps: [],
    };
  }

  const pct = Math.min(18, 10 + Math.round((1 - Math.exp(-elapsed / 4000)) * 8));
  return {
    mode: 'stage',
    pct,
    displayPct: pct,
    stageKey: 'connecting',
    stageText: '正在连接执行器…',
    metricText: `连接中 · ${pct}%`,
    completedSteps: 0,
    totalSteps: 0,
    activeSteps: [],
  };
}

function renderPlanChecklistItems(steps: PlanStep[], isRunning = true): string {
  return steps
    .map((s) => {
      const cls =
        s.status === 'completed'
          ? 'is-completed'
          : s.status === 'in_progress'
            ? 'is-in-progress'
            : s.status === 'cancelled'
              ? 'is-cancelled'
              : 'is-pending';
      const ico =
        s.status === 'completed'
          ? '✓'
          : s.status === 'in_progress'
            ? isRunning
              ? '<span class="dot pulse"></span>'
              : '<span class="dot"></span>'
            : s.status === 'cancelled'
              ? '–'
              : '○';
      return `<div class="plan-item ${cls}"><span class="plan-item-ico">${ico}</span><span class="plan-item-text">${esc(s.step)}</span></div>`;
    })
    .join('');
}

function planListSig(steps: PlanStep[], isRunning: boolean): string {
  return `${isRunning ? '1' : '0'}|${steps.map((s) => `${s.status}:${s.step}`).join('\u001f')}`;
}

function renderPlanFoldInner(task: DispatchRecord, info: TaskProgressInfo): string {
  const allSteps = Array.isArray(task.planSteps) ? task.planSteps : [];
  if (!info.activeSteps.length) return '';
  const planKey = `plan-${task.dispatchId}`;
  const isRunning = task.status === 'running';
  const sig = planListSig(allSteps, isRunning);
  // Show real plan checklist expanded by default (matching screenshot UX); remember if user manually collapses it
  const isOpen = !userClosedPlanKeys.has(planKey) ? 'open' : '';
  return `<details class="plan-fold" data-plan-key="${esc(planKey)}" ${isOpen}>
    <summary>
      <svg class="plan-chev" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m6 4 4 4-4 4"/></svg>
      <span id="live-plan-summary">执行计划清单（${info.completedSteps}/${info.totalSteps}）</span>
    </summary>
    <div class="plan-list" id="live-plan-list" data-plan-sig="${esc(sig)}">${renderPlanChecklistItems(allSteps, isRunning)}</div>
  </details>`;
}

function paintCompactingUi(task: DispatchRecord): void {
  if (activeTab === 'tasks' && renderedTaskId === task.dispatchId) {
    patchLiveProgressDom(task);
    const ctxHost = document.getElementById('live-ctx-host');
    if (ctxHost) {
      ctxHost.dataset.ctxSig = contextMeterSig(task);
      ctxHost.innerHTML = renderContextMeter(task);
    }
  }
  renderHeaderAndBar();
  scheduleNextPoll();
}

function renderTaskProgress(task: DispatchRecord, nowMs = Date.now()): string {
  const info = computeTaskProgress(task, nowMs);
  const isCompacting = info.stageKey === 'compacting';
  const isActive = task.status === 'running' || isCompacting || task.compactingState === 'queued';
  const showBar = isActive || info.mode === 'plan';
  if (!showBar) return '';
  const fillCls =
    info.stageKey === 'waiting'
      ? 'progress-fill waiting'
      : isActive
        ? 'progress-fill running'
        : 'progress-fill completed';
  const dotHtml = isCompacting
    ? `<span class="compact-ring progress-compact-ring" id="live-progress-dot" aria-hidden="true">${COMPACT_RING_SVG}</span>`
    : `<span class="progress-stage-dot stage-${info.stageKey}${isActive ? ' is-pulse' : ''}" id="live-progress-dot"></span>`;
  return `<div class="progress-block"${isCompacting ? ' aria-busy="true"' : ''}>
    <div class="progress-head">
      <span class="progress-stage">
        ${dotHtml}
        <span class="progress-stage-text" id="live-progress-stage" title="${esc(info.stageText)}">${esc(info.stageText)}</span>
      </span>
      <span class="progress-metric" id="live-progress-metric">${esc(info.metricText)}</span>
    </div>
    <div class="progress-rail">
      <div class="${fillCls}" id="live-progress-fill" style="width:${info.pct}%"></div>
    </div>
    <div id="live-plan-fold-host">${renderPlanFoldInner(task, info)}</div>
  </div>`;
}

function patchLiveProgressDom(task: DispatchRecord): void {
  const host = document.getElementById('live-progress-host');
  if (!host) return;
  const info = computeTaskProgress(task, Date.now());
  const isCompacting = info.stageKey === 'compacting';
  const isActive = task.status === 'running' || isCompacting || task.compactingState === 'queued';
  const showBar = isActive || info.mode === 'plan';
  if (!showBar) {
    if (host.innerHTML) host.innerHTML = '';
    return;
  }
  const fillEl = document.getElementById('live-progress-fill');
  const stageEl = document.getElementById('live-progress-stage');
  const metricEl = document.getElementById('live-progress-metric');
  const dotEl = document.getElementById('live-progress-dot');
  const planHost = document.getElementById('live-plan-fold-host');
  if (!fillEl || !stageEl || !metricEl || !dotEl || !planHost) {
    host.innerHTML = renderTaskProgress(task, Date.now());
    return;
  }

  const nextFillCls =
    info.stageKey === 'waiting'
      ? 'progress-fill waiting'
      : isActive
        ? 'progress-fill running'
        : 'progress-fill completed';
  if (fillEl.className !== nextFillCls) fillEl.className = nextFillCls;
  const nextW = `${info.pct}%`;
  if (fillEl.style.width !== nextW) fillEl.style.width = nextW;

  const nextDotCls = isCompacting
    ? 'compact-ring progress-compact-ring'
    : `progress-stage-dot stage-${info.stageKey}${isActive ? ' is-pulse' : ''}`;
  if (dotEl.className !== nextDotCls) dotEl.className = nextDotCls;
  if (isCompacting) {
    if (!dotEl.firstElementChild) dotEl.innerHTML = COMPACT_RING_SVG;
  } else if (dotEl.firstElementChild) {
    dotEl.innerHTML = '';
  }

  if (stageEl.textContent !== info.stageText) {
    stageEl.textContent = info.stageText;
    stageEl.setAttribute('title', info.stageText);
  }
  if (metricEl.textContent !== info.metricText) {
    metricEl.textContent = info.metricText;
  }

  if (info.activeSteps.length > 0) {
    const planListEl = document.getElementById('live-plan-list');
    const planSumEl = document.getElementById('live-plan-summary');
    const allSteps = Array.isArray(task.planSteps) ? task.planSteps : [];
    if (planListEl && planSumEl) {
      const nextSum = `执行计划清单（${info.completedSteps}/${info.totalSteps}）`;
      if (planSumEl.textContent !== nextSum) planSumEl.textContent = nextSum;
      const nextSig = planListSig(allSteps, isActive);
      if (planListEl.dataset.planSig !== nextSig) {
        planListEl.dataset.planSig = nextSig;
        planListEl.innerHTML = renderPlanChecklistItems(allSteps, isActive);
      }
    } else {
      planHost.innerHTML = renderPlanFoldInner(task, info);
    }
  } else if (planHost.innerHTML) {
    planHost.innerHTML = '';
  }
}

function renderActivityFold(task: DispatchRecord): string {
  if (!task.events.length) return '<div id="live-activity-host"></div>';
  const { summaryText, liveHint } = summarizeActivity(task);
  const foldKey = `fold-${task.dispatchId}`;
  const isOpen = userOpenKeys.has(foldKey) ? 'open' : '';
  const livePreview =
    task.status === 'running'
      ? `<span class="dot pulse" id="live-act-dot"></span><span class="activity-live-hint" id="live-act-hint">${esc(liveHint)}</span>`
      : '';
  return `<div id="live-activity-host"><details class="activity-fold" data-step-key="${esc(foldKey)}" ${isOpen}>
    <summary>
      ${ICO_CHEV}
      ${ICO_TERM}
      <span class="activity-summary-text" id="live-act-summary">${summaryText}</span>
      ${livePreview}
    </summary>
    <div class="activity-list" id="live-act-list">${task.events.map(renderSingleActivityRow).join('')}</div>
  </details></div>`;
}

function renderTasksTab(container: HTMLElement): void {
  if (!state) return;
  const exec = activeExecutor();
  const exName = exec === 'codex' ? 'Codex' : 'OpenCode';
  const grouped = groupedVisibleTasks(exec);
  const task = getSelectedTask(exec);
  const nowMs = Date.now();
  ensureTaskDetail(task);
  ensureSessionHistory(task);

  const activeGroup = grouped.find(
    ({ task: t }) =>
      task &&
      (t.dispatchId === task.dispatchId || (!t.external && t.nativeSessionId && t.nativeSessionId === task.nativeSessionId)),
  );
  const pickerDot = activeGroup
    ? activeGroup.task.status === 'running'
      ? 'pulse'
      : activeGroup.task.status === 'completed'
        ? 'ok'
        : activeGroup.task.status === 'failed'
          ? 'off'
          : ''
    : '';
  const pickerTag = activeGroup
    ? activeGroup.task.external
      ? '<span class="task-picker-tag ext">外部</span>'
      : activeGroup.turnCount > 1
        ? `<span class="task-picker-tag turns">${activeGroup.turnCount}轮</span>`
        : ''
    : '';
  const pickerLabel = activeGroup ? activeGroup.task.title : `${exName} 暂无对话`;

  const compactBar = `<div class="compact-task-bar">
    <div class="task-picker" id="task-picker">
      <button type="button" class="task-picker-btn" id="btn-task-picker" aria-expanded="${String(taskPickerOpen)}" ${grouped.length ? '' : 'disabled'}>
        ${pickerDot ? `<span class="dot ${pickerDot}"></span>` : ''}
        ${pickerTag}
        <span class="task-picker-title">${esc(pickerLabel)}</span>
        <svg class="chev" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m4 6 4 4 4-4"/></svg>
      </button>
      <div class="task-picker-menu" id="task-picker-menu" ${taskPickerOpen && grouped.length ? '' : 'hidden'}>
        ${grouped
          .map(({ task: t, turnCount }) => {
            const isAct = Boolean(
              task && (t.dispatchId === task.dispatchId || (!t.external && t.nativeSessionId && t.nativeSessionId === task.nativeSessionId)),
            );
            const dotCls = t.status === 'running' ? 'pulse' : t.status === 'completed' ? 'ok' : t.status === 'failed' ? 'off' : '';
            const tag = t.external
              ? '<span class="task-picker-tag ext">外部</span>'
              : turnCount > 1
                ? `<span class="task-picker-tag turns">${turnCount}轮</span>`
                : '';
            const modelShort = t.model ? t.model.split('/').pop() : 'CLI默认';
            return `<button type="button" class="task-picker-opt ${isAct ? 'active' : ''}" data-pick-session="${esc(t.dispatchId)}">
              <span class="dot ${dotCls}"></span>
              <div class="task-picker-opt-body">
                <div class="task-picker-opt-title">${esc(t.title)}</div>
                <div class="task-picker-opt-meta">
                  ${tag}
                  <span>${esc(modelShort)}</span>
                  ${taskDiffCount(t) ? `<span>· ${taskDiffCount(t)}文件</span>` : ''}
                </div>
              </div>
              ${isAct ? '<span class="task-picker-check">✓</span>' : ''}
            </button>`;
          })
          .join('')}
      </div>
    </div>
  </div>`;

  const pendingHtml = state.tasks
    .filter((t) => t.status === 'pending')
    .map(
      (p) => `<div class="alert-card choice">
        <div class="alert-title">待选择执行器 · ${esc(p.title)}</div>
        <div class="alert-body">${esc(p.prompt.slice(0, 260))}${p.prompt.length > 260 ? '…' : ''}</div>
        <div class="action-row">
          ${state!.executors.codex.available ? `<button type="button" class="btn sm primary" data-confirm-exec="codex" data-confirm-id="${esc(p.dispatchId)}">派给 Codex</button>` : ''}
          ${state!.executors.opencode.available ? `<button type="button" class="btn sm green" data-confirm-exec="opencode" data-confirm-id="${esc(p.dispatchId)}">派给 OpenCode</button>` : ''}
          <button type="button" class="btn sm danger" data-cancel-task="${esc(p.dispatchId)}">撤销</button>
        </div>
      </div>`,
    )
    .join('');

  const questionsHtml = (state.pendingQuestions || [])
    .filter((q) => q.executor === exec)
    .map(renderQuestionCard)
    .join('');

  if (!task) {
    renderedTaskId = '';
    renderedTaskStatus = '';
    renderedQuestionSig = '';
    renderedHeroSig = '';
    container.innerHTML = `${compactBar}${pendingHtml}${questionsHtml}
      <div class="empty-state">
        ${$('#brand-logo').innerHTML}
        <h4>${exName} 暂无对话</h4>
        <p>在下方选择 ${exName} 模型、滑动思考强度并输入指令，即可独立派单，与另一执行器对话互不干扰。</p>
      </div>`;
    return;
  }

  const st = statusLabel(task.status);
  const elapsed = task.startedMs ? (task.endedMs || nowMs) - task.startedMs : 0;

  const metaParts: string[] = [
    task.executor === 'opencode' ? `OpenCode${task.opencodeAgent ? ` (${task.opencodeAgent})` : ''}` : 'Codex',
    task.model ? task.model.split('/').pop()! : 'CLI 默认',
    task.effort || '默认思考',
    task.workspaceKind === 'worktree' ? 'Worktree' : '原地',
  ];
  if (task.executor === 'codex' && (task.codexSandbox !== 'inherit' || task.codexApproval !== 'inherit')) {
    const taskPerm = describeCodexPermission(task.codexSandbox, task.codexApproval);
    metaParts.push(taskPerm.label);
  }

  const diffTotal = taskDiffCount(task);
  const isWorktreeActionable = task.workspaceKind === 'worktree' && task.status !== 'running';
  const applyKey = `apply:${task.dispatchId}`;
  const discardKey = `discard:${task.dispatchId}`;
  const worktreeBtns = isWorktreeActionable
    ? `<button type="button" class="btn sm ${armedWorktreeKey === applyKey ? 'green' : 'subtle'}" data-wt-act="apply_and_cleanup" data-wt-id="${esc(task.dispatchId)}" data-wt-key="${esc(applyKey)}">${armedWorktreeKey === applyKey ? '确认应用回主目录？' : '应用回主目录'}</button>
       <button type="button" class="btn sm ${armedWorktreeKey === discardKey ? 'danger-solid' : 'danger'}" data-wt-act="discard" data-wt-id="${esc(task.dispatchId)}" data-wt-key="${esc(discardKey)}">${armedWorktreeKey === discardKey ? '确认丢弃？' : '丢弃 Worktree'}</button>`
    : '';

  const heroHtml = `<section class="card">
    <div class="hero-head">
      <h2 class="hero-title">${esc(task.title)}</h2>
      <span class="badge ${st.cls}">${task.status === 'running' ? '<span class="dot pulse"></span>' : ''}${st.text}</span>
    </div>
    <div class="hero-meta-line">
      ${metaParts.map((m) => `<span>${esc(m)}</span>`).join('<span class="meta-sep">·</span>')}
      ${
        task.status === 'running' && task.startedMs
          ? `<span class="meta-sep">·</span><span data-live-timer="${task.startedMs}">⏱ ${fmtDuration(elapsed)}</span>`
          : elapsed > 0
            ? `<span class="meta-sep">·</span><span>⏱ ${fmtDuration(elapsed)}</span>`
            : ''
      }
    </div>
    <div id="live-progress-host">${renderTaskProgress(task, nowMs)}</div>
    <div id="live-ctx-host" data-ctx-sig="${esc(contextMeterSig(task))}">${renderContextMeter(task)}</div>
    <div class="action-row">
      ${diffTotal > 0 ? `<button type="button" class="btn sm primary" data-jump-diff="1">查看 Diff (${diffTotal})</button>` : ''}
      ${worktreeBtns}
      ${task.status === 'running' ? `<button type="button" class="btn sm danger" data-cancel-task="${esc(task.dispatchId)}" ${stoppingTaskIds.has(task.dispatchId) ? 'disabled' : ''}>${stoppingTaskIds.has(task.dispatchId) ? '停止中…' : '中止'}</button>` : ''}
      ${task.status !== 'running' ? `<button type="button" class="btn sm subtle" data-delete-task="${esc(task.dispatchId)}" title="${task.external ? '从原生存储彻底删除该会话' : '删除记录并同步清除原生会话'}">删除</button>` : ''}
      ${task.workdir ? `<span style="font-size:11px;color:var(--ink-3);font-family:var(--mono);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:100%" title="${esc(task.workdir)}">${esc(task.workdir.split('/').slice(-2).join('/'))}</span>` : ''}
    </div>
  </section>`;

  // Single-turn focused view: show ONLY the currently selected (default latest) turn;
  // earlier turns are cleanly accessible via the top-bar history jump menu!
  const cacheKey = task.dispatchId;
  const cachedHistory = sessionHistoryCache.get(cacheKey);
  const turnEntries = getSessionTurnEntries(task);
  const activeEntryIdx = Math.max(0, turnEntries.findIndex((e) => e.isActive));
  const latestEntry = turnEntries[turnEntries.length - 1];
  const isViewingOlderTurn = turnEntries.length > 1 && activeEntryIdx < turnEntries.length - 1;
  const turnNavTag =
    turnEntries.length > 1
      ? `<span style="display:inline-flex;align-items:center;gap:6px">
           <span>第 ${activeEntryIdx + 1}/${turnEntries.length} 轮</span>
           ${
             isViewingOlderTurn && latestEntry
               ? `<button type="button" class="btn sm subtle" data-jump-turn-kind="${latestEntry.kind}" data-jump-turn-id="${esc(latestEntry.dispatchId)}" data-jump-turn-idx="${latestEntry.turnIndex}">回到最新</button>`
               : ''
           }
         </span>`
      : `<span>${task.mode === 'read-only' ? '只读审查' : '写代码'}</span>`;

  let threadHtml = '';
  let extHasPairReply = false;
  if (task.external) {
    if (cachedHistory && cachedHistory.length > 0) {
      const pairs = groupExternalMessagesIntoTurns(cachedHistory);
      const idx = Math.max(0, Math.min(pairs.length - 1, selectedExtTurnById.get(task.dispatchId) ?? pairs.length - 1));
      const curPair = pairs[idx];
      if (curPair) {
        extHasPairReply = Boolean(curPair.assistantText);
        threadHtml = `${
          curPair.userText
            ? `<div class="msg-bubble user">
                <div class="msg-bubble-head"><strong>当前指令</strong>${turnNavTag}</div>
                <div class="msg-bubble-body">${esc(curPair.userText)}</div>
              </div>`
            : ''
        }${
          curPair.assistantText
            ? `<section class="reply-box ${task.executor === 'opencode' ? 'opencode' : ''}">
                <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:5px">
                  <strong style="font-size:11.5px;color:var(--ink-2)">${task.executor === 'opencode' ? 'OpenCode 回复' : 'Codex 回复'}${curPair.model ? ` · ${esc(curPair.model.split('/').pop())}` : ''}</strong>
                  <button type="button" class="btn sm subtle" data-copy-ext-reply="${idx}">复制</button>
                </div>
                <div class="reply-content">${renderSimpleMarkdown(curPair.assistantText)}</div>
              </section>`
            : ''
        }`;
      }
    } else if (historyLoadingIds.has(cacheKey)) {
      threadHtml = `<div class="card" style="font-size:12px;color:var(--ink-3)">正在读取原生会话历史消息…</div>`;
    }
  } else {
    const promptHtml =
      task.prompt && task.prompt.trim()
        ? `<div class="msg-bubble user">
            <div class="msg-bubble-head"><strong>${isViewingOlderTurn ? '历史指令' : '当前指令'}</strong>${turnNavTag}</div>
            <div class="msg-bubble-body">${esc(task.prompt)}</div>
          </div>`
        : '';
    threadHtml = promptHtml;
  }

  const eventsHtml = renderActivityFold(task);

  const errorHtml = task.error
    ? `<div class="alert-card err">
        <div class="alert-title" style="color:var(--g-red-ink)">执行异常</div>
        <div class="alert-body" style="color:var(--ink)">${esc(task.error)}</div>
      </div>`
    : '';

  const showFinalReply = Boolean((task.finalMessage || task.status === 'running') && !extHasPairReply);
  const caret = task.status === 'running' ? '<span class="stream-caret"></span>' : '';
  const replyHtml = showFinalReply
    ? `<div id="live-reply-host">${
        task.finalMessage
          ? `<section class="reply-box ${task.executor === 'opencode' ? 'opencode' : ''}">
              <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:5px">
                <strong style="font-size:11.5px;color:var(--ink-2)">${task.executor === 'opencode' ? 'OpenCode 回复' : 'Codex 回复'}</strong>
                <button type="button" class="btn sm subtle" data-copy-reply="1">复制</button>
              </div>
              <div class="reply-content" id="live-reply-content" data-reply-sig="${esc(`${task.dispatchId}|${task.status}|${task.finalMessage.length}|${task.finalMessage.slice(-80)}`)}">${renderSimpleMarkdown(task.finalMessage)}${caret}</div>
            </section>`
          : ''
      }</div>`
    : '<div id="live-reply-host"></div>';

  container.innerHTML = `${compactBar}${pendingHtml}${questionsHtml}${heroHtml}${threadHtml}${eventsHtml}${errorHtml}${replyHtml}`;
  renderedTaskId = task.dispatchId;
  renderedTaskStatus = task.status;
  renderedQuestionSig = (state.pendingQuestions || [])
    .filter((q) => q.executor === exec)
    .map((q) => `${q.questionId}:${q.status}:${questionErrors.get(q.questionId) || ''}`)
    .join(',');
  renderedHeroSig = computeTaskHeroSig(exec, task);
}

function contextMeterSig(task: DispatchRecord): string {
  const c = task.contextUsage;
  return [
    task.dispatchId,
    task.status,
    task.nativeSessionId,
    task.compactingState,
    task.compactingError || '',
    c?.usedTokens || 0,
    c?.limitTokens || 0,
    c?.percent ?? '',
    c?.cacheRead || 0,
    c?.compactions || 0,
  ].join('|');
}

function computeTaskHeroSig(exec: Executor, task: DispatchRecord): string {
  const pendingIds = (state?.tasks || [])
    .filter((t) => t.status === 'pending')
    .map((t) => t.dispatchId)
    .join(',');
  const groupSig = groupedVisibleTasks(exec)
    .map((g) => `${g.task.dispatchId}:${g.turnCount}:${g.task.status}`)
    .join(',');
  return [
    pendingIds,
    groupSig,
    taskDiffCount(task),
    task.error || '',
    task.workspaceKind,
    armedWorktreeKey,
    stoppingTaskIds.has(task.dispatchId) ? 'stopping' : '',
  ].join('|');
}

function renderTasksTabPreservingScroll(): void {
  const scroller = $('#pane-main');
  const inner = $('#pane-inner');
  const prevScroll = scroller.scrollTop;
  renderTasksTab(inner);
  scroller.scrollTop = prevScroll;
}

/**
 * Zero-flicker in-place streaming DOM patcher:
 * Updates live thinking/command steps and streaming markdown reply directly in-place
 * without destroying expanded <details> elements or hijacking the user's scroll position!
 */
function patchLiveTaskDom(task: DispatchRecord): boolean {
  if (activeTab !== 'tasks' || renderedTaskId !== task.dispatchId) return false;
  const actHost = document.getElementById('live-activity-host');
  const replyHost = document.getElementById('live-reply-host');
  if (!actHost || !replyHost) return false;
  const scroller = $('#pane-main');
  const wasNearBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= 90;

  // 0. In-place Progress Bar, Real Plan Checklist & Context Meter update (zero flicker)
  patchLiveProgressDom(task);
  const ctxHost = document.getElementById('live-ctx-host');
  if (ctxHost) {
    const nextCtxSig = contextMeterSig(task);
    if (ctxHost.dataset.ctxSig !== nextCtxSig) {
      ctxHost.dataset.ctxSig = nextCtxSig;
      ctxHost.innerHTML = renderContextMeter(task);
    }
  }

  // 1. In-place Activity Fold & Steps update
  if (task.events.length > 0) {
    let listEl = document.getElementById('live-act-list');
    if (!listEl) {
      actHost.outerHTML = renderActivityFold(task);
      listEl = document.getElementById('live-act-list');
    } else {
      const { summaryText, liveHint } = summarizeActivity(task);
      const sumEl = document.getElementById('live-act-summary');
      if (sumEl && sumEl.textContent !== summaryText) sumEl.textContent = summaryText;
      const hintEl = document.getElementById('live-act-hint');
      if (hintEl && hintEl.textContent !== liveHint) hintEl.textContent = liveHint;

      const validIds = new Set(task.events.map((e) => e.id));
      Array.from(listEl.children).forEach((child) => {
        const cid = (child as HTMLElement).dataset?.evId;
        if (cid && !validIds.has(cid)) child.remove();
      });

      for (const ev of task.events) {
        const existingRow = listEl.querySelector<HTMLElement>(`[data-ev-id="${CSS.escape(ev.id)}"]`);
        const { oneLine, dur, body } = describeEventRow(ev);
        if (!existingRow) {
          const tpl = document.createElement('template');
          tpl.innerHTML = renderSingleActivityRow(ev);
          if (tpl.content.firstElementChild) listEl.appendChild(tpl.content.firstElementChild);
        } else {
          // If row upgraded from plain <div> (no body) to expandable <details> (now has body), swap once
          if (existingRow.tagName === 'DIV' && body) {
            const tpl = document.createElement('template');
            tpl.innerHTML = renderSingleActivityRow(ev);
            if (tpl.content.firstElementChild) existingRow.replaceWith(tpl.content.firstElementChild);
            continue;
          }
          existingRow.classList.toggle('is-err', ev.status === 'error');
          const txtEl = existingRow.querySelector('.activity-row-text');
          if (txtEl && txtEl.textContent !== oneLine) {
            txtEl.textContent = oneLine;
            txtEl.setAttribute('title', oneLine);
          }
          const durEl = existingRow.querySelector('.activity-row-dur');
          if (durEl && durEl.textContent !== dur) durEl.textContent = dur;
          const runSlot = existingRow.querySelector('.ev-run-slot');
          if (runSlot) {
            const wantRunning = ev.status === 'running';
            if (wantRunning && !runSlot.firstElementChild) runSlot.innerHTML = '<span class="dot pulse"></span>';
            else if (!wantRunning && runSlot.firstElementChild) runSlot.innerHTML = '';
          }
          const detEl = existingRow.querySelector<HTMLElement>('.activity-detail');
          if (detEl && body && detEl.textContent !== body) {
            const detNearBottom = detEl.scrollHeight - detEl.scrollTop - detEl.clientHeight <= 36;
            detEl.textContent = body;
            if (detNearBottom) detEl.scrollTop = detEl.scrollHeight;
          }
        }
      }
    }
  }

  // 2. In-place Streaming Reply update (only rewrite DOM when reply text or running status actually changed)
  if (task.finalMessage) {
    const caret = task.status === 'running' ? '<span class="stream-caret"></span>' : '';
    const replySig = `${task.dispatchId}|${task.status}|${task.finalMessage.length}|${task.finalMessage.slice(-80)}`;
    const contentEl = document.getElementById('live-reply-content');
    if (contentEl) {
      if (contentEl.dataset.replySig !== replySig) {
        contentEl.dataset.replySig = replySig;
        contentEl.innerHTML = renderSimpleMarkdown(task.finalMessage) + caret;
      }
    } else {
      replyHost.innerHTML = `<section class="reply-box ${task.executor === 'opencode' ? 'opencode' : ''}">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:5px">
          <strong style="font-size:11.5px;color:var(--ink-2)">${task.executor === 'opencode' ? 'OpenCode 回复' : 'Codex 回复'}</strong>
          <button type="button" class="btn sm subtle" data-copy-reply="1">复制</button>
        </div>
        <div class="reply-content" id="live-reply-content" data-reply-sig="${esc(replySig)}">${renderSimpleMarkdown(task.finalMessage)}${caret}</div>
      </section>`;
    }
  }

  if (wasNearBottom) {
    scroller.scrollTop = scroller.scrollHeight;
  }
  return true;
}

// ── Diff Tab (Dual Line Numbers + Syntax Highlighting + Copy Patch) ──────────
function highlightCodeLine(code: string, lang: string | null): string {
  if (!lang || !code || code.length > 600) return esc(code);
  try {
    return hljs.highlight(code, { language: lang, ignoreIllegals: true }).value;
  } catch {
    return esc(code);
  }
}

function renderDiffLines(patch: string, filePath = ''): string {
  if (!patch) return '<div class="diff-line meta">（无文本差异）</div>';
  const lang = langForFilePath(filePath);
  let oldLn = 0;
  let newLn = 0;
  let inHunk = false;
  const rawLines = patch.split('\n');
  if (rawLines.length > 1 && rawLines[rawLines.length - 1] === '') rawLines.pop();
  return rawLines
    .map((line) => {
      if (line.startsWith('diff --git ')) {
        inHunk = false;
        return `<div class="diff-line meta">${esc(line)}</div>`;
      }
      if (line.startsWith('@@')) {
        inHunk = true;
        const m = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
        if (m) {
          oldLn = Number(m[1]);
          newLn = Number(m[2]);
        }
        return `<div class="diff-line hunk">${esc(line)}</div>`;
      }
      if (!inHunk) {
        return `<div class="diff-line meta">${esc(line)}</div>`;
      }
      if (line.startsWith('\\ ')) {
        return `<div class="diff-line meta">${esc(line)}</div>`;
      }
      if (line.startsWith('+')) {
        const lnStr = newLn > 0 ? String(newLn++) : '';
        return `<div class="diff-line add"><span class="diff-ln"></span><span class="diff-ln">${lnStr}</span><span class="diff-sign">+</span><span class="diff-txt">${highlightCodeLine(line.slice(1), lang)}</span></div>`;
      }
      if (line.startsWith('-')) {
        const lnStr = oldLn > 0 ? String(oldLn++) : '';
        return `<div class="diff-line del"><span class="diff-ln">${lnStr}</span><span class="diff-ln"></span><span class="diff-sign">-</span><span class="diff-txt">${highlightCodeLine(line.slice(1), lang)}</span></div>`;
      }
      const oStr = oldLn > 0 ? String(oldLn++) : '';
      const nStr = newLn > 0 ? String(newLn++) : '';
      const body = line.startsWith(' ') ? line.slice(1) : line;
      return `<div class="diff-line"><span class="diff-ln">${oStr}</span><span class="diff-ln">${nStr}</span><span class="diff-sign"> </span><span class="diff-txt">${highlightCodeLine(body, lang)}</span></div>`;
    })
    .join('');
}

function buildDiffCardsHtml(task: DispatchRecord | null, filtered: DiffFile[]): string {
  if (!filtered.length) {
    return `<div class="empty-state">
      <h4>暂无代码变更</h4>
      <p>点击「刷新」扫描当前工作区，或在下方派发写代码任务后在此审查红绿 Diff。</p>
    </div>`;
  }
  const openDir = task?.workdir || state?.activeCwd || '';
  return filtered
    .map((f, idx) => {
      const km =
        f.kind === 'added'
          ? { text: 'A', cls: 'green' }
          : f.kind === 'deleted'
            ? { text: 'D', cls: 'red' }
            : f.kind === 'renamed'
              ? { text: 'R', cls: 'yellow' }
              : { text: 'M', cls: 'blue' };
      const diffKey = `diff:${task?.dispatchId || '_ws'}:${f.path}`;
      const isOpen = diffExpandAll ? !userClosedDiffKeys.has(diffKey) : userOpenKeys.has(diffKey);
      return `<details class="diff-file-card" data-diff-key="${esc(diffKey)}" ${isOpen ? 'open' : ''}>
        <summary class="diff-file-head">
          <span class="badge ${km.cls}">${km.text}</span>
          <span class="diff-file-path" title="${esc(f.path)}">${esc(f.oldPath ? `${f.oldPath} → ${f.path}` : f.path)}</span>
          <span class="badge green">+${f.additions}</span>
          <span class="badge red">-${f.deletions}</span>
          <button type="button" class="btn sm subtle" data-copy-patch="${idx}">复制</button>
          ${openDir ? `<button type="button" class="btn sm subtle" data-open-file="${esc(f.path)}">打开</button>` : ''}
        </summary>
        <div class="diff-code">${renderDiffLines(f.patch, f.path)}</div>
      </details>`;
    })
    .join('');
}

function renderDiffTab(container: HTMLElement, cardsOnly = false): void {
  renderedTaskId = '';
  renderedTaskStatus = '';
  renderedQuestionSig = '';
  renderedHeroSig = '';
  const task = getSelectedTask();
  if (task?.summaryOnly) ensureTaskDetail(task);
  const diffs: DiffFile[] = task ? task.diffs || [] : workspaceDiffs;
  const filtered = diffFilter.trim()
    ? diffs.filter((d) => d.path.toLowerCase().includes(diffFilter.trim().toLowerCase()))
    : diffs;
  const totalAdd = filtered.reduce((a, f) => a + f.additions, 0);
  const totalDel = filtered.reduce((a, f) => a + f.deletions, 0);

  if (cardsOnly) {
    const host = document.getElementById('diff-cards-host');
    const cFiles = document.getElementById('diff-cnt-files');
    const cAdd = document.getElementById('diff-cnt-add');
    const cDel = document.getElementById('diff-cnt-del');
    if (host) {
      if (cFiles) cFiles.textContent = `${filtered.length} 文件`;
      if (cAdd) cAdd.textContent = `+${totalAdd}`;
      if (cDel) cDel.textContent = `-${totalDel}`;
      host.innerHTML = buildDiffCardsHtml(task, filtered);
      return;
    }
  }

  const revertCommitKey = task ? `revert:${task.dispatchId}` : '';
  const ocRevert =
    task?.executor === 'opencode' && task.nativeSessionId
      ? `<button type="button" class="btn sm subtle" data-oc-act="revert_stage">暂存回滚</button>
         <button type="button" class="btn sm subtle" data-oc-act="revert_clear">取消暂存</button>
         <button type="button" class="btn sm ${armedRevertKey === revertCommitKey ? 'danger-solid' : 'danger'}" data-oc-act="revert_commit" data-oc-key="${esc(revertCommitKey)}">${armedRevertKey === revertCommitKey ? '确认提交回滚？' : '提交回滚'}</button>`
      : '';
  const wtApply =
    task?.workspaceKind === 'worktree' && task.status !== 'running'
      ? `<button type="button" class="btn sm ${armedWorktreeKey === `apply:${task.dispatchId}` ? 'green' : 'primary'}" data-wt-act="apply_and_cleanup" data-wt-id="${esc(task.dispatchId)}" data-wt-key="apply:${esc(task.dispatchId)}">${armedWorktreeKey === `apply:${task.dispatchId}` ? '确认应用回主目录？' : '应用回主目录'}</button>`
      : '';

  const toolbar = `<div class="card">
    <div class="diff-toolbar">
      <span class="badge blue" id="diff-cnt-files">${filtered.length} 文件</span>
      <span class="badge green" id="diff-cnt-add">+${totalAdd}</span>
      <span class="badge red" id="diff-cnt-del">-${totalDel}</span>
      <input type="search" class="search-input" id="diff-filter-input" style="flex:1;min-width:110px;max-width:200px;margin-left:auto" placeholder="筛选文件…" value="${esc(diffFilter)}" />
      <button type="button" class="btn sm subtle" id="btn-diff-refresh">刷新</button>
      <button type="button" class="btn sm subtle" id="btn-diff-toggle">${diffExpandAll ? '折叠' : '展开'}</button>
      ${wtApply}
      ${ocRevert}
    </div>
  </div>`;

  container.innerHTML = `${toolbar}<div id="diff-cards-host">${buildDiffCardsHtml(task, filtered)}</div>`;
}

// ── Native Capabilities & Quota ──────────────────────────────────────────────
function renderQuotaWindowBar(w: QuotaWindow, nowMs: number): string {
  const fillCls = w.remainingPercent < 15 ? 'low' : w.remainingPercent <= 30 ? 'warn' : '';
  return `<div class="quota-meter">
    <div class="quota-head">
      <span>${esc(w.label)} 窗口</span>
      <span>剩余 ${Math.round(w.remainingPercent)}%</span>
    </div>
    <div class="quota-bar"><div class="quota-fill ${fillCls}" style="width:${Math.max(2, Math.min(100, w.remainingPercent))}%"></div></div>
    <div style="font-size:11px;color:var(--ink-3)">${fmtResetCountdown(w.resetsAtMs, nowMs)}</div>
  </div>`;
}

function renderQuotaDetailsHtml(
  cxQ: CodexQuota | null,
  ocQ: OpenCodeQuota | null,
  st7: OpenCodeUsageStats | null,
  st0: OpenCodeUsageStats | null,
): string {
  const nowMs = Date.now();
  const creditsLine = cxQ?.credits
    ? cxQ.credits.unlimited
      ? '<span class="badge green">Credits 无限</span>'
      : cxQ.credits.balance
        ? `<span class="badge blue">Credits ${esc(cxQ.credits.balance)}</span>`
        : ''
    : '';
  const cxHtml = cxQ
    ? `<div style="display:flex;flex-direction:column;gap:7px">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:6px">
          <strong>Codex 实时额度</strong>
          <span style="display:inline-flex;gap:5px;align-items:center">${creditsLine}<span class="badge blue">${esc((cxQ.planType || 'ChatGPT').toUpperCase())}</span></span>
        </div>
        ${cxQ.primary ? renderQuotaWindowBar(cxQ.primary, nowMs) : ''}
        ${cxQ.secondary ? renderQuotaWindowBar(cxQ.secondary, nowMs) : ''}
      </div>`
    : `<div style="font-size:12px;color:var(--ink-3)">暂未读取到 Codex 额度。</div>`;

  const ocQuotaHtml = ocQ?.windows?.length
    ? `<div style="display:flex;flex-direction:column;gap:7px;margin-top:8px">
        <div style="display:flex;justify-content:space-between;align-items:center">
          <strong>OpenCode 额度</strong>
          <span class="badge green">${esc(ocQ.plan || 'OpenCode')}</span>
        </div>
        ${ocQ.windows.map((w) => renderQuotaWindowBar(w, nowMs)).join('')}
      </div>`
    : '';

  const ocStatsHtml = st7
    ? `<div style="display:flex;flex-direction:column;gap:6px;margin-top:10px;padding-top:10px;border-top:1px solid var(--border-soft)">
        <div style="display:flex;justify-content:space-between;align-items:center">
          <strong>OpenCode 统计（近 7 天）</strong>
          <span class="badge green">${st7.sessions} 会话 · ${st7.steps} 步</span>
        </div>
        <div class="hero-meta-line">
          <span>输入 ${fmtTokens(st7.tokens.input)}</span><span class="meta-sep">·</span>
          <span>输出 ${fmtTokens(st7.tokens.output)}</span><span class="meta-sep">·</span>
          <span>缓存 ${fmtTokens(st7.tokens.cacheRead)}</span>
          ${st7.cost > 0 ? `<span class="meta-sep">·</span><span>$${st7.cost.toFixed(4)}</span>` : ''}
        </div>
        ${st0 ? `<div style="font-size:11px;color:var(--ink-3)">今日：${st0.sessions} 会话 · ${st0.prompts} 提问 · ${fmtTokens(st0.tokens.input + st0.tokens.output)} Token</div>` : ''}
      </div>`
    : '';

  return cxHtml + ocQuotaHtml + ocStatsHtml + (quotaFeedback ? `<div class="sess-feedback ok" style="margin-top:4px">${esc(quotaFeedback)}</div>` : '');
}

function renderNativeTab(container: HTMLElement): void {
  if (!state) return;
  renderedTaskId = '';
  renderedTaskStatus = '';
  renderedQuestionSig = '';
  renderedHeroSig = '';
  const cx = state.executors.codex;
  const oc = state.executors.opencode;
  const caps = state.opencodeCapabilities;
  const task = getSelectedTask();
  const hasOcSession = Boolean(task?.executor === 'opencode' && task.nativeSessionId);
  const st7 = state.opencodeStats7d;

  const modelTableHtml =
    st7?.models?.length
      ? `<section class="card">
          <div style="font-size:12px;font-weight:700">OpenCode 分模型用量排行（近 7 天）</div>
          <table class="stat-table">
            <thead><tr><th>模型</th><th class="num">步数</th><th class="num">Token</th><th class="num">费用</th></tr></thead>
            <tbody>
              ${st7.models
                .slice(0, 8)
                .map(
                  (m) => `<tr>
                    <td class="mono" title="${esc(m.model)}">${esc(m.model)}</td>
                    <td class="num">${m.steps}</td>
                    <td class="num">${fmtTokens(m.tokens)}</td>
                    <td class="num">${m.cost > 0 ? `$${m.cost.toFixed(4)}` : '—'}</td>
                  </tr>`,
                )
                .join('')}
            </tbody>
          </table>
        </section>`
      : '';

  const toolTableHtml =
    st7?.tools?.length
      ? `<section class="card">
          <div style="font-size:12px;font-weight:700">OpenCode 工具调用与 P50 耗时（近 7 天）</div>
          <table class="stat-table">
            <thead><tr><th>工具</th><th class="num">调用</th><th class="num">成功率</th><th class="num">P50</th></tr></thead>
            <tbody>
              ${st7.tools
                .slice(0, 8)
                .map((t) => {
                  const rate = t.calls > 0 ? `${Math.round((t.succeeded / t.calls) * 100)}%` : '—';
                  const p50 = t.durationP50 ? fmtStepDur(t.durationP50) : '—';
                  return `<tr>
                    <td class="mono">${esc(t.name)}</td>
                    <td class="num">${t.calls}</td>
                    <td class="num">${rate}</td>
                    <td class="num">${p50}</td>
                  </tr>`;
                })
                .join('')}
            </tbody>
          </table>
        </section>`
      : '';

  container.innerHTML = `
    <div class="cap-grid">
      <section class="card">
        <div style="display:flex;justify-content:space-between;align-items:center">
          <strong>Codex</strong>
          <span class="badge ${cx.available ? 'blue' : 'red'}">${cx.available ? esc(cx.version || '就绪') : '未安装'}</span>
        </div>
        <div class="hero-meta-line" style="margin-top:8px">
          <span>${state.codexModels.length} 模型</span><span class="meta-sep">·</span>
          <span>默认 ${esc(cx.defaultModel || '-')}</span><span class="meta-sep">·</span>
          <span>CLI沙盒 ${esc(cx.defaultSandbox || '-')}</span><span class="meta-sep">·</span>
          <span>CLI审批 ${esc(cx.defaultApproval || '-')}</span>
        </div>
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:8px;padding-top:8px;border-top:1px solid var(--border-soft);font-size:11.5px;color:var(--ink-2)">
          <span>当前会话权限：<strong>${esc(describeCodexPermission(state.settings.codexSandbox, state.settings.codexApproval, cx.defaultSandbox, cx.defaultApproval).summary)}</strong></span>
          <button type="button" class="btn sm subtle" data-open-perm-pop="1">修改权限</button>
        </div>
      </section>
      <section class="card">
        <div style="display:flex;justify-content:space-between;align-items:center">
          <strong>OpenCode</strong>
          <span class="badge ${oc.available ? 'green' : 'red'}">${oc.available ? esc(oc.version || '就绪') : '未安装'}</span>
        </div>
        <div class="hero-meta-line" style="margin-top:8px">
          <span>${state.opencodeModels.length} 模型</span><span class="meta-sep">·</span>
          <span>${caps.agents.length} Agent</span><span class="meta-sep">·</span>
          <span>${caps.plugins.length} 插件</span>
        </div>
      </section>
    </div>

    <section class="card" style="display:flex;align-items:center;justify-content:space-between;gap:8px">
      <div>
        <strong style="font-size:12px">后台完成自动通知 Sidecar</strong>
        <div style="font-size:11px;color:var(--ink-3)">任务完成或需要审批时自动唤醒原对话并回报详情（零轮询省 Token）</div>
      </div>
      <span class="badge ${state.notifierActive ? 'green' : 'yellow'}">
        <span class="dot ${state.notifierActive ? 'ok' : ''}"></span>
        ${state.notifierActive ? '运行中' : '未启用'}
      </span>
    </section>

    <section class="card">
      ${renderQuotaDetailsHtml(state.codexQuota, state.opencodeQuota, state.opencodeStats7d, state.opencodeStatsToday)}
    </section>

    ${modelTableHtml}
    ${toolTableHtml}

    <section class="card">
      <div style="font-size:12px;font-weight:700;margin-bottom:7px">OpenCode 原生斜杠命令${hasOcSession ? '' : '（选中 OpenCode 会话可用）'}</div>
      <input type="text" class="search-input" id="oc-cmd-args" style="margin-bottom:8px" placeholder="可选命令参数（如目标文件或说明）…" value="${esc(ocCommandArgs)}" ${hasOcSession ? '' : 'disabled'} />
      <div class="tag-cloud">
        ${caps.commands.map((c) => `<button type="button" class="btn sm subtle" data-run-oc-cmd="${esc(c.name)}" title="${esc(c.description || '')}" ${hasOcSession ? '' : 'disabled'}>/${esc(c.name)}</button>`).join('') || '<span style="font-size:11.5px;color:var(--ink-3)">暂无命令</span>'}
      </div>
      ${
        caps.skills.length || caps.plugins.length || caps.mcps.length
          ? `<div style="font-size:12px;font-weight:700;margin:12px 0 7px">原生生态（完整保留）</div>
             <div class="tag-cloud">
               ${caps.skills.map((s) => `<span class="badge blue">${esc(s.name)}</span>`).join('')}
               ${caps.plugins.map((p) => `<span class="badge green">${esc(p.name || p.id)}</span>`).join('')}
               ${caps.mcps.map((m) => `<span class="badge yellow">MCP:${esc(m.name)}</span>`).join('')}
             </div>`
          : ''
      }
    </section>`;
}

function renderSessionsModal(): void {
  const body = $('#modal-sessions-body');
  if (!state) return;
  const exec = activeExecutor();
  const exName = exec === 'codex' ? 'Codex' : 'OpenCode';
  const groupedCx = groupedVisibleTasks('codex');
  const groupedOc = groupedVisibleTasks('opencode');
  const pendingTasks = (state.tasks || []).filter((t) => !t.executor).map((task) => ({ task, turnCount: 1 }));
  const groupedAll = [...groupedCx, ...groupedOc, ...pendingTasks].sort(
    (a, b) => b.task.updatedMs - a.task.updatedMs,
  );
  const cwdFull = state.activeCwd || '';
  const cwdShort = cwdFull ? cwdFull.split('/').filter(Boolean).pop() || cwdFull : '当前目录';
  const convTitle = state.conversationTitle || '当前反重力对话';

  const clearBtn = (key: string, label: string, targetExec: string) => {
    const armed = armedClearKey === key;
    return `<button type="button" class="btn sm ${armed ? 'danger-solid' : 'danger'}" data-clear-key="${key}" data-clear-scope="current_chat" data-clear-exec="${targetExec}" ${clearingSessions ? 'disabled' : ''}>${clearingSessions ? '清理中…' : armed ? `确认${label}？` : label}</button>`;
  };

  body.innerHTML = `
    <div class="sess-bound-banner">
      <strong title="${esc(convTitle)}">已登记对话：${esc(convTitle)}</strong>
      ${cwdFull ? `<code title="${esc(cwdFull)}">${esc(cwdShort)}</code>` : ''}
    </div>
    <div class="sess-stats">
      <span class="badge blue">当前会话 ${groupedAll.length}</span>
      <span class="badge">Codex ${groupedCx.length}</span>
      <span class="badge green">OpenCode ${groupedOc.length}</span>
      ${cwdFull ? `<span class="badge" title="${esc(cwdFull)}" style="font-family:var(--mono);max-width:160px;overflow:hidden;text-overflow:ellipsis">${esc(cwdShort)}</span>` : ''}
    </div>

    <label class="sess-check">
      <input type="checkbox" id="chk-delete-native" ${sessionDeleteNative ? 'checked' : ''} />
      <span>
        <strong>同步从 Codex / OpenCode 原生彻底清除</strong>
        <small>仅管理当前反重力对话与当前目录（${esc(cwdShort)}）下由本插件发起的会话；绝不会影响其他对话、其他目录或其他应用/终端的会话，也不触碰配置与登录凭据。</small>
      </span>
    </label>

    <div class="sess-actions">
      ${clearBtn('exec', `清空当前 ${exName} 会话`, exec)}
      ${clearBtn('all', '清空当前全部会话', 'all')}
    </div>
    ${sessionFeedback ? `<div class="sess-feedback ${sessionFeedback.tone}">${esc(sessionFeedback.text)}</div>` : ''}

    <div style="font-size:11.5px;font-weight:700;color:var(--ink-2);margin-top:2px">当前对话目录会话（${groupedAll.length}）</div>
    <div class="sess-list">
      ${
        groupedAll.length
          ? groupedAll
              .map(({ task: t, turnCount }) => {
                const tag =
                  t.executor === 'opencode'
                    ? '<span class="badge green">OpenCode</span>'
                    : t.executor === 'codex'
                      ? '<span class="badge blue">Codex</span>'
                      : '<span class="badge">待选</span>';
                const running = t.status === 'running';
                const deleting = deletingTaskIds.has(t.dispatchId);
                return `<div class="sess-row">
                  <div class="sess-row-info">
                    <div class="sess-row-title" title="${esc(t.title)}">${esc(t.title)}</div>
                    <div class="sess-row-meta">
                      ${tag}
                      ${turnCount > 1 ? `<span>${turnCount}轮</span><span>·</span>` : ''}
                      <span>${esc(t.model ? t.model.split('/').pop() : '默认')}</span>
                    </div>
                  </div>
                  <button type="button" class="btn sm ${running || deleting ? 'subtle' : 'danger'}" data-delete-task="${esc(t.dispatchId)}" ${running || deleting || clearingSessions ? 'disabled' : ''}>${running ? '运行中' : deleting ? '删除中…' : '删除'}</button>
                </div>`;
              })
              .join('')
          : `<div style="padding:18px;text-align:center;font-size:12px;color:var(--ink-3)">当前对话与目录下暂无插件会话</div>`
      }
    </div>`;
}

// ── Full Paint & State Sync ──────────────────────────────────────────────────
function renderAll(allowInPlace = false): void {
  if (!state) return;
  renderHeaderAndBar();
  renderSidebarList();
  renderComposerControls();
  if (openPopover !== 'none') renderPopover(true);

  const exec = activeExecutor();
  const task = getSelectedTask(exec);
  const qSig = (state.pendingQuestions || [])
    .filter((q) => q.executor === exec)
    .map((q) => `${q.questionId}:${q.status}:${questionErrors.get(q.questionId) || ''}`)
    .join(',');

  // Zero-flicker fast path: ONLY for an actively running task whose structural hero/pending/questions did not change
  if (
    allowInPlace &&
    activeTab === 'tasks' &&
    task &&
    task.status === 'running' &&
    task.dispatchId === renderedTaskId &&
    task.status === renderedTaskStatus &&
    qSig === renderedQuestionSig &&
    computeTaskHeroSig(exec, task) === renderedHeroSig
  ) {
    if (patchLiveTaskDom(task)) {
      syncStreamLoop();
      return;
    }
  }

  const scroller = $('#pane-main');
  const inner = $('#pane-inner');
  const prevScroll = scroller.scrollTop;

  if (activeTab === 'tasks') renderTasksTab(inner);
  else if (activeTab === 'diff') {
    const filterActive = document.activeElement?.id === 'diff-filter-input';
    renderDiffTab(inner, filterActive);
  } else renderNativeTab(inner);

  scroller.scrollTop = prevScroll;
  syncStreamLoop();
}

function applySnapshot(incoming: SupervisorSnapshot): void {
  if (!incoming || typeof incoming !== 'object') return;
  // Lock this panel instance to its first resolved Antigravity conversation so background hooks in other tabs never hijack it!
  if (!pinnedConversationId && incoming.conversationId && incoming.conversationId !== '_global') {
    pinnedConversationId = incoming.conversationId;
    if (!pinnedCwd && incoming.activeCwd) pinnedCwd = incoming.activeCwd;
  }
  if (!incoming.changed && state) {
    state.fingerprint = incoming.fingerprint;
    state.serverTimeMs = incoming.serverTimeMs;
    if (incoming.conversations) state.conversations = incoming.conversations;
    if (incoming.latestActiveConversationId) state.latestActiveConversationId = incoming.latestActiveConversationId;
    if (incoming.conversationTitle) state.conversationTitle = incoming.conversationTitle;
    renderConvBindControl();
    syncStreamLoop();
    return;
  }
  const prevCid = state?.conversationId || '';
  const prevCwd = state?.activeCwd || '';
  const contextChanged = Boolean(state && (prevCid !== incoming.conversationId || prevCwd !== incoming.activeCwd));
  const preserveSettings =
    !contextChanged && state && (hasPendingSettingsSave() || effortSaveTimer !== null) ? state.settings : null;
  state = incoming;
  const runningTaskIds = new Set(state.tasks.filter((t) => t.status === 'running').map((t) => t.dispatchId));
  for (const sid of Array.from(streamVersionsByTask.keys())) {
    if (!runningTaskIds.has(sid)) streamVersionsByTask.delete(sid);
  }
  const allTaskIds = new Set(state.tasks.map((t) => t.dispatchId));
  for (const sid of Array.from(taskDetailLoadingIds)) {
    if (!allTaskIds.has(sid)) taskDetailLoadingIds.delete(sid);
  }
  // Clear stopping markers once backend confirms a task has actually left 'running' state
  for (const sid of Array.from(stoppingTaskIds)) {
    const matched = state.tasks.find((t) => t.dispatchId === sid);
    if (!matched || matched.status !== 'running') stoppingTaskIds.delete(sid);
  }
  const openQIds = new Set((state.pendingQuestions || []).filter((q) => q.status === 'open').map((q) => q.questionId));
  for (const qid of Array.from(questionErrors.keys())) {
    if (!openQIds.has(qid)) questionErrors.delete(qid);
  }
  for (const qid of Array.from(multiFieldSelections.keys())) {
    if (!openQIds.has(qid)) multiFieldSelections.delete(qid);
  }
  if (contextChanged) {
    closeTaskPicker();
    closeTurnJump();
    closeConvBind();
    armedClearKey = '';
    sessionFeedback = null;
    workspaceDiffs = [];
  }
  if (preserveSettings) {
    state.settings = preserveSettings;
  }
  // When switching Antigravity conversations, if the current executor tab has 0 tasks while the other has tasks,
  // auto-focus the executor that actually holds sessions for this conversation!
  if (autoFocusOnConvSwitch) {
    autoFocusOnConvSwitch = false;
    const curExec = activeExecutor();
    const otherExec: Executor = curExec === 'codex' ? 'opencode' : 'codex';
    const curHas = state.tasks.some((t) => t.executor === curExec);
    const otherHas = state.tasks.some((t) => t.executor === otherExec);
    if (!curHas && otherHas) {
      state.settings = { ...state.settings, executor: otherExec, updatedMs: Date.now() };
      void callTool('save_settings', {
        conversation_id: pinnedConversationId || state.conversationId || '',
        scope: 'chat',
        executor: otherExec,
      });
    }
  }
  if (incoming.focusDispatchId) {
    const focused = incoming.tasks.find((t) => t.dispatchId === incoming.focusDispatchId);
    if (focused && (focused.executor === 'codex' || focused.executor === 'opencode')) {
      setSelectedId(focused.dispatchId, focused.executor);
    }
  }
  renderAll(true);
  if ($<HTMLDialogElement>('#modal-sessions')?.open) renderSessionsModal();
  if ($<HTMLDialogElement>('#modal-quota')?.open) {
    $('#modal-quota-body').innerHTML = renderQuotaDetailsHtml(
      state.codexQuota,
      state.opencodeQuota,
      state.opencodeStats7d,
      state.opencodeStatsToday,
    );
  }
  scheduleNextPoll();
}

function stopStreamLoop(): void {
  if (streamTimer) {
    clearTimeout(streamTimer);
    streamTimer = null;
  }
}

function syncStreamLoop(): void {
  if (document.hidden || activeTab !== 'tasks') {
    stopStreamLoop();
    return;
  }
  const task = getSelectedTask();
  if (!task || task.status !== 'running' || task.external) {
    stopStreamLoop();
    return;
  }
  if (!streamTimer && !streamInFlight) {
    streamTimer = window.setTimeout(() => void tickStream(), 160);
  }
}

async function tickStream(): Promise<void> {
  streamTimer = null;
  if (document.hidden || activeTab !== 'tasks' || streamInFlight) return;
  const task = getSelectedTask();
  if (!task || task.status !== 'running' || task.external) return;
  const taskId = task.dispatchId;
  const boundCid = pinnedConversationId || state?.conversationId || '';
  if (!boundCid) return;

  streamInFlight = true;
  try {
    const res = await callTool<StreamPayload>('stream_task', {
      dispatch_id: taskId,
      last_revision: task.revision,
      known_versions: streamVersionsByTask.get(taskId) || undefined,
      conversation_id: boundCid,
      cwd: pinnedCwd || state?.activeCwd || undefined,
    });

    if (res.ok && res.data && res.data.changed) {
      // Re-resolve live task from latest state in case applySnapshot replaced state mid-request
      const liveTask = state?.tasks.find((t) => t.dispatchId === taskId);
      if (!liveTask || getSelectedTask()?.dispatchId !== taskId) return;
      const d = res.data;
      const prevStatus = liveTask.status;
      applyStreamDelta(liveTask, d);
      if (d.versions) streamVersionsByTask.set(taskId, d.versions);

      const curQSig = (state?.pendingQuestions || [])
        .filter((q) => q.dispatchId === taskId && q.status === 'open')
        .map((q) => q.questionId)
        .sort()
        .join(',');
      const nextQSig = (Array.isArray(d.pendingQuestions) ? d.pendingQuestions : [])
        .filter((q) => q.status === 'open')
        .map((q) => q.questionId)
        .sort()
        .join(',');
      const qChanged = curQSig !== nextQSig;

      if (liveTask.status !== prevStatus || qChanged) {
        if (state) state.fingerprint = '';
        void pollNow(false);
      } else if (computeTaskHeroSig(activeExecutor(), liveTask) !== renderedHeroSig) {
        renderAll(false);
      } else {
        renderHeaderAndBar();
        if (!patchLiveTaskDom(liveTask)) renderAll(false);
      }
    }
  } finally {
    streamInFlight = false;
    syncStreamLoop();
  }
}

function scheduleNextPoll(): void {
  if (pollTimer) clearTimeout(pollTimer);
  if (document.hidden) return;
  const tasks = state?.tasks || [];
  const hasCompacting = tasks.some((t) => t.compactingState === 'running' || t.compactingState === 'queued');
  const hasActive = tasks.some((t) => t.status === 'running' || t.status === 'pending');
  // Compaction is driven by polling for idle tasks, so refresh faster while a ring/spinner is active.
  const delay = hasCompacting ? 800 : hasActive ? 2500 : 4500;
  pollTimer = window.setTimeout(() => void pollNow(false), delay);
}

async function pollNow(forceCapabilities = false): Promise<void> {
  if (pollInFlight) {
    pollQueued = true;
    if (forceCapabilities) pollQueuedForce = true;
    return;
  }
  pollInFlight = true;
  if (forceCapabilities) $('#btn-refresh').classList.add('spinning');
  try {
    const res = await callTool<SupervisorSnapshot>('poll_state', {
      conversation_id: pinnedConversationId || '',
      history_scope: 'current',
      query: searchQuery,
      cwd: pinnedCwd || '',
      focus_dispatch_id: getSelectedId(),
      last_fingerprint: forceCapabilities ? '' : state?.fingerprint || '',
      refresh_capabilities: forceCapabilities,
    });
    if (res.ok && res.data) {
      applySnapshot(res.data);
    } else if (!res.ok) {
      showActionError(res.error || '刷新状态失败');
      if (!state) {
        $('#pane-inner').innerHTML = `<div class="empty-state" style="padding:36px 16px"><p>加载失败：${esc(res.error || '无法连接 Agent监管器 服务')}</p></div>`;
      }
    }
  } finally {
    pollInFlight = false;
    $('#btn-refresh').classList.remove('spinning');
    if (pollQueued) {
      const nextForce = pollQueuedForce;
      pollQueued = false;
      pollQueuedForce = false;
      void pollNow(nextForce);
    } else {
      scheduleNextPoll();
    }
  }
}

// ── Effort Slider Pointer & Keyboard Interaction ─────────────────────────────
function wireEffortSlider(): void {
  const wrap = $('#effort-slider-wrap');
  const track = $('#effort-track');

  const ratioFromClientX = (clientX: number): number => {
    const rect = track.getBoundingClientRect();
    const usable = rect.width - 22;
    if (usable <= 0) return 0;
    return Math.max(0, Math.min(1, (clientX - rect.left - 11) / usable));
  };

  const indexFromClientX = (clientX: number): number => {
    const count = Math.max(2, sliderStops.length);
    return Math.round(ratioFromClientX(clientX) * (count - 1));
  };

  const commitSlider = (nextIdx: number, immediateSave = false) => {
    const clamped = Math.max(0, Math.min(sliderStops.length - 1, nextIdx));
    if (clamped === sliderIndex && !immediateSave) return;
    const changed = clamped !== sliderIndex;
    sliderIndex = clamped;
    paintEffortSlider(changed);

    const level = sliderStops[sliderIndex] || '';
    const exec = activeExecutor();
    if (state) {
      if (exec === 'codex') state.settings.codexEffort = level;
      else state.settings.opencodeVariant = level;
    }

    if (effortSaveTimer !== null) {
      clearTimeout(effortSaveTimer);
      effortSaveTimer = null;
    }
    const persist = () => {
      effortSaveTimer = null;
      if (exec === 'codex') applySettingsOptimistic({ codexEffort: level }, 'chat');
      else applySettingsOptimistic({ opencodeVariant: level }, 'chat');
    };
    if (immediateSave) persist();
    else effortSaveTimer = window.setTimeout(persist, 160);
  };

  track.addEventListener('pointerdown', (ev) => {
    sliderDragging = true;
    wrap.classList.add('dragging');
    track.setPointerCapture(ev.pointerId);
    if (effortSaveTimer !== null) {
      clearTimeout(effortSaveTimer);
      effortSaveTimer = null;
    }
    const nextIdx = indexFromClientX(ev.clientX);
    const changed = nextIdx !== sliderIndex;
    sliderIndex = nextIdx;
    paintEffortSlider(changed);
  });

  track.addEventListener('pointermove', (ev) => {
    if (!sliderDragging) return;
    const ratio = ratioFromClientX(ev.clientX);
    // Smooth continuous thumb follow during drag + snap tone & readout live
    wrap.style.setProperty('--eff-ratio', String(ratio));
    const nextIdx = Math.round(ratio * Math.max(1, sliderStops.length - 1));
    if (nextIdx !== sliderIndex) {
      sliderIndex = nextIdx;
      const level = sliderStops[sliderIndex] || '';
      wrap.dataset.tone = effortTone(level);
      const readout = $('#effort-readout');
      readout.textContent = effortDisplay(level);
      readout.classList.remove('pop');
      void readout.offsetWidth;
      readout.classList.add('pop');
      Array.from($('#effort-ticks').children).forEach((el, i) => el.classList.toggle('passed', i <= sliderIndex));
    }
  });

  const endDrag = () => {
    if (!sliderDragging) return;
    sliderDragging = false;
    wrap.classList.remove('dragging');
    // Spring-snap smoothly onto exact stop & save
    paintEffortSlider(false);
    commitSlider(sliderIndex, true);
  };
  track.addEventListener('pointerup', endDrag);
  track.addEventListener('pointercancel', endDrag);

  track.addEventListener('keydown', (ev) => {
    if (ev.key === 'ArrowRight' || ev.key === 'ArrowUp') {
      ev.preventDefault();
      commitSlider(sliderIndex + 1, true);
    } else if (ev.key === 'ArrowLeft' || ev.key === 'ArrowDown') {
      ev.preventDefault();
      commitSlider(sliderIndex - 1, true);
    } else if (ev.key === 'Home') {
      ev.preventDefault();
      commitSlider(0, true);
    } else if (ev.key === 'End') {
      ev.preventDefault();
      commitSlider(sliderStops.length - 1, true);
    }
  });
}

// ── Wire All UI Controls ─────────────────────────────────────────────────────
function wireEvents(): void {
  wireEffortSlider();

  // Instant 0ms Executor switch
  for (const id of ['#btn-exec-codex', '#btn-exec-opencode']) {
    $(id).addEventListener('click', (ev) => {
      const target = (ev.currentTarget as HTMLButtonElement).dataset.exec as Executor;
      closePopover();
      applySettingsOptimistic({ executor: target }, 'chat', `已切换为 ${target === 'codex' ? 'Codex' : 'OpenCode'}`);
    });
  }

  // Left session sidebar collapse/expand toggle (wide viewports)
  $('#btn-sidebar-toggle').addEventListener('click', () => {
    sidebarCollapsed = !sidebarCollapsed;
    const bodyEl = $('#main-body');
    const toggleBtn = $('#btn-sidebar-toggle');
    bodyEl.classList.toggle('sidebar-collapsed', sidebarCollapsed);
    toggleBtn.setAttribute('aria-expanded', String(!sidebarCollapsed));
    toggleBtn.title = sidebarCollapsed ? '展开左侧会话历史栏' : '收起左侧会话历史栏';
  });

  // Top-bar Antigravity conversation binding switcher
  $('#btn-conv-bind').addEventListener('click', (ev) => {
    ev.stopPropagation();
    const next = !convBindOpen;
    if (next) {
      closePopover();
      closeTurnJump();
      closeTaskPicker();
    }
    convBindOpen = next;
    renderConvBindControl();
  });

  // Top-bar conversation history jump popover toggle
  $('#btn-turn-jump').addEventListener('click', (ev) => {
    ev.stopPropagation();
    const next = !turnJumpOpen;
    if (next) {
      closePopover();
      closeConvBind();
      closeTaskPicker();
    }
    turnJumpOpen = next;
    renderTurnJumpButtonAndPopover();
  });

  // Instant 0ms Workspace mode cycle
  $('#btn-workspace').addEventListener('click', () => {
    const order: WorkspaceMode[] = ['auto', 'worktree', 'in-place'];
    const cur = state?.settings.workspaceMode || 'auto';
    const next = order[(order.indexOf(cur) + 1) % order.length];
    applySettingsOptimistic({ workspaceMode: next }, 'chat', `工作区：${workspaceLabel(next)}`);
  });

  // Session Management modal
  $('#btn-sessions').addEventListener('click', async () => {
    if (!state) return;
    const dlg = $<HTMLDialogElement>('#modal-sessions');
    if (dlg.open) return;
    closePopover();
    closeTurnJump();
    closeConvBind();
    closeTaskPicker();
    armedClearKey = '';
    sessionFeedback = null;
    // Clear any sidebar search filter so Session Management always shows the full list for current chat & dir
    if (searchQuery) {
      searchQuery = '';
      const searchInput = document.querySelector<HTMLInputElement>('#side-search');
      if (searchInput) searchInput.value = '';
      state.fingerprint = '';
      await pollNow(false);
    }
    renderSessionsModal();
    if (!dlg.open) dlg.showModal();
  });
  $('#modal-sessions-close').addEventListener('click', () => $<HTMLDialogElement>('#modal-sessions').close());
  $('#modal-sessions-ok').addEventListener('click', () => $<HTMLDialogElement>('#modal-sessions').close());
  $('#modal-sessions-refresh').addEventListener('click', async () => {
    if (state) state.fingerprint = '';
    await pollNow(false);
    sessionFeedback = { text: '会话列表已刷新', tone: 'ok' };
    renderSessionsModal();
  });

  // Explicit Refresh
  $('#btn-refresh').addEventListener('click', () => void pollNow(true));

  // Quota dialog
  $('#btn-quota').addEventListener('click', () => {
    if (!state) return;
    const dlg = $<HTMLDialogElement>('#modal-quota');
    if (dlg.open) return;
    quotaFeedback = '';
    $('#modal-quota-body').innerHTML = renderQuotaDetailsHtml(
      state.codexQuota,
      state.opencodeQuota,
      state.opencodeStats7d,
      state.opencodeStatsToday,
    );
    dlg.showModal();
  });
  $('#modal-quota-close').addEventListener('click', () => $<HTMLDialogElement>('#modal-quota').close());
  $('#modal-quota-ok').addEventListener('click', () => $<HTMLDialogElement>('#modal-quota').close());
  $('#modal-quota-refresh').addEventListener('click', async () => {
    await pollNow(true);
    if (state) {
      quotaFeedback = `已于 ${new Date().toLocaleTimeString('zh-CN', { hour12: false })} 刷新`;
      $('#modal-quota-body').innerHTML = renderQuotaDetailsHtml(
        state.codexQuota,
        state.opencodeQuota,
        state.opencodeStats7d,
        state.opencodeStatsToday,
      );
    }
  });

  // Dismiss inline error bar
  $('#panel-error-close').addEventListener('click', () => clearActionError());

  // Bottom inline controls
  $('#btn-pick-model').addEventListener('click', (ev) => {
    ev.stopPropagation();
    togglePopover('model');
  });
  $('#btn-codex-perm').addEventListener('click', (ev) => {
    ev.stopPropagation();
    togglePopover('permission');
  });
  $('#btn-exec-extra').addEventListener('click', (ev) => {
    ev.stopPropagation();
    const exec = activeExecutor();
    if (exec === 'codex') {
      const st = state?.settings;
      const cx = state?.executors.codex;
      const fastOn = Boolean(st && (st.codexSpeed === 'fast' || (st.codexSpeed === 'inherit' && cx?.defaultSpeed === 'fast')));
      const next: CodexSpeed = fastOn ? 'standard' : 'fast';
      applySettingsOptimistic({ codexSpeed: next }, 'chat');
    } else {
      togglePopover('agent');
    }
  });
  $('#btn-steer-delivery').addEventListener('click', () => {
    steerDelivery = steerDelivery === 'steer' ? 'queue' : 'steer';
    renderComposerControls();
  });

  // Tabs (pure local 0ms switch!)
  document.querySelectorAll<HTMLButtonElement>('.nav-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      activeTab = (btn.dataset.tab as ActiveTab) || 'tasks';
      document.querySelectorAll<HTMLButtonElement>('.nav-tab').forEach((b) => {
        const on = b.dataset.tab === activeTab;
        b.classList.toggle('active', on);
        b.setAttribute('aria-selected', String(on));
      });
      renderAll();
    });
  });

  // Sidebar search (non-blocking cached poll)
  let searchTimer: number | null = null;
  $('#side-search').addEventListener('input', (ev) => {
    searchQuery = (ev.target as HTMLInputElement).value;
    if (searchTimer) clearTimeout(searchTimer);
    searchTimer = window.setTimeout(() => void pollNow(false), 180);
  });

  // Persist user's manual expand/collapse choices on every <details data-step-key> and <details data-diff-key>
  document.addEventListener(
    'toggle',
    (ev) => {
      const el = ev.target as HTMLElement | null;
      if (!el || el.tagName !== 'DETAILS') return;
      const isOpen = (el as HTMLDetailsElement).open;
      if (el.dataset.stepKey) {
        if (isOpen) userOpenKeys.add(el.dataset.stepKey);
        else userOpenKeys.delete(el.dataset.stepKey);
      }
      if (el.dataset.planKey) {
        if (isOpen) userClosedPlanKeys.delete(el.dataset.planKey);
        else userClosedPlanKeys.add(el.dataset.planKey);
      } else if (el.dataset.diffKey) {
        const dk = el.dataset.diffKey;
        if (diffExpandAll) {
          if (isOpen) userClosedDiffKeys.delete(dk);
          else userClosedDiffKeys.add(dk);
        } else {
          if (isOpen) userOpenKeys.add(dk);
          else userOpenKeys.delete(dk);
        }
      }
    },
    true,
  );

  // Dismiss popovers on outside click / Escape
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      closePopover();
      closeTurnJump();
      closeConvBind();
      if (taskPickerOpen) {
        taskPickerOpen = false;
        const menu = document.getElementById('task-picker-menu');
        const btn = document.getElementById('btn-task-picker');
        if (menu) menu.hidden = true;
        if (btn) btn.setAttribute('aria-expanded', 'false');
      }
    }
  });

  document.addEventListener('click', async (ev) => {
    const target = ev.target as HTMLElement;

    if (
      openPopover !== 'none' &&
      !target.closest('#composer-popover') &&
      !target.closest('#btn-pick-model') &&
      !target.closest('#btn-exec-extra') &&
      !target.closest('#btn-codex-perm') &&
      !target.closest('[data-open-perm-pop]')
    ) {
      closePopover();
    }
    if (turnJumpOpen && !target.closest('#turn-jump-popover') && !target.closest('#btn-turn-jump')) {
      closeTurnJump();
    }
    if (convBindOpen && !target.closest('#conv-bind-popover') && !target.closest('#btn-conv-bind')) {
      closeConvBind();
    }
    if (taskPickerOpen && !target.closest('#task-picker')) {
      taskPickerOpen = false;
      const menu = document.getElementById('task-picker-menu');
      const btn = document.getElementById('btn-task-picker');
      if (menu) menu.hidden = true;
      if (btn) btn.setAttribute('aria-expanded', 'false');
    }

    // Switch bound Antigravity conversation
    const bindConvBtn = target.closest<HTMLButtonElement>('[data-bind-conv]');
    if (bindConvBtn?.dataset.bindConv) {
      switchBoundConversation(bindConvBtn.dataset.bindConv, bindConvBtn.dataset.bindCwd || '');
      return;
    }

    // Custom dark session dropdown toggle & pick
    if (target.closest('#btn-task-picker')) {
      ev.stopPropagation();
      const next = !taskPickerOpen;
      if (next) {
        closePopover();
        closeTurnJump();
        closeConvBind();
      }
      taskPickerOpen = next;
      const menu = document.getElementById('task-picker-menu');
      const btn = document.getElementById('btn-task-picker');
      if (menu) menu.hidden = !taskPickerOpen;
      if (btn) btn.setAttribute('aria-expanded', String(taskPickerOpen));
      return;
    }
    const pickSessBtn = target.closest<HTMLButtonElement>('[data-pick-session]');
    if (pickSessBtn?.dataset.pickSession) {
      taskPickerOpen = false;
      setSelectedId(pickSessBtn.dataset.pickSession);
      renderAll(false);
      return;
    }

    // Jump to a specific turn in the current session
    const jumpBtn = target.closest<HTMLButtonElement>('[data-jump-turn-kind]');
    if (jumpBtn?.dataset.jumpTurnKind && jumpBtn.dataset.jumpTurnId) {
      const kind = jumpBtn.dataset.jumpTurnKind;
      const did = jumpBtn.dataset.jumpTurnId;
      const idx = Number(jumpBtn.dataset.jumpTurnIdx || 0);
      closeTurnJump();
      if (kind === 'dispatch') {
        setSelectedId(did);
        renderAll(false);
      } else {
        selectedExtTurnById.set(did, idx);
        renderTurnJumpButtonAndPopover();
        renderTasksTabPreservingScroll();
      }
      $('#pane-main').scrollTop = 0;
      return;
    }

    const copyExtBtn = target.closest<HTMLButtonElement>('[data-copy-ext-reply]');
    if (copyExtBtn?.dataset.copyExtReply !== undefined) {
      const t = getSelectedTask();
      if (t) {
        const pairs = groupExternalMessagesIntoTurns(sessionHistoryCache.get(t.dispatchId) || []);
        const pair = pairs[Number(copyExtBtn.dataset.copyExtReply)];
        if (pair?.assistantText) {
          const ok = await copyText(pair.assistantText);
          if (!ok) showActionError('复制失败，请手动选中文本复制');
        }
      }
      return;
    }

    if (target.closest('[data-close-pop]')) {
      closePopover();
      return;
    }

    // Popover: select model (0ms instant + align effort to new model's supported stops)
    const pickModel = target.closest<HTMLButtonElement>('[data-pick-model]');
    if (pickModel?.dataset.pickModel) {
      const mId = pickModel.dataset.pickModel;
      const exec = activeExecutor();
      closePopover();
      if (exec === 'codex') {
        const mObj = state?.codexModels.find((m) => m.id === mId);
        const curEff = state?.settings.codexEffort || '';
        const nextEff = curEff && mObj?.efforts?.length && !mObj.efforts.includes(curEff) ? '' : curEff;
        applySettingsOptimistic(
          { codexPolicy: 'custom', codexModel: mId, codexEffort: nextEff },
          'chat',
          `模型：${mId}`,
        );
      } else {
        const mObj = state?.opencodeModels.find((m) => m.id === mId);
        const curVar = state?.settings.opencodeVariant || '';
        const nextVar = curVar && mObj?.efforts?.length && !mObj.efforts.includes(curVar) ? '' : curVar;
        applySettingsOptimistic(
          { opencodePolicy: 'custom', opencodeModel: mId, opencodeVariant: nextVar },
          'chat',
          `模型：${mId.split('/').pop()}`,
        );
      }
      return;
    }

    // Popover: inherit default model (0ms instant + align effort to default model's supported stops)
    if (target.closest('[data-pick-inherit]')) {
      const exec = activeExecutor();
      closePopover();
      if (exec === 'codex') {
        const defId = state?.executors.codex.defaultModel || '';
        const defObj = state?.codexModels.find((m) => m.id === defId) || state?.codexModels.find((m) => m.isDefault);
        const curEff = state?.settings.codexEffort || '';
        const nextEff = curEff && defObj?.efforts?.length && !defObj.efforts.includes(curEff) ? '' : curEff;
        applySettingsOptimistic({ codexPolicy: 'inherit', codexModel: '', codexEffort: nextEff }, 'chat', '已切回 Codex CLI 默认模型');
      } else {
        const defId = state?.executors.opencode.defaultModel || '';
        const defObj = state?.opencodeModels.find((m) => m.id === defId) || state?.opencodeModels.find((m) => m.isDefault);
        const curVar = state?.settings.opencodeVariant || '';
        const nextVar = curVar && defObj?.efforts?.length && !defObj.efforts.includes(curVar) ? '' : curVar;
        applySettingsOptimistic({ opencodePolicy: 'inherit', opencodeModel: '', opencodeVariant: nextVar }, 'chat', '已切回 OpenCode CLI 默认模型');
      }
      return;
    }

    // Popover: OpenCode Agent (0ms instant!)
    const pickAgent = target.closest<HTMLButtonElement>('[data-pick-agent]');
    if (pickAgent?.dataset.pickAgent) {
      const ag = pickAgent.dataset.pickAgent;
      closePopover();
      applySettingsOptimistic({ opencodeAgent: ag }, 'chat', `Agent：${ag}`);
      return;
    }

    // Open Codex session permission popover from approval card / model popover / native tab
    if (target.closest('[data-open-perm-pop]')) {
      ev.stopPropagation();
      if (state && activeExecutor() !== 'codex') {
        applySettingsOptimistic({ executor: 'codex' }, 'chat');
      }
      openPopover = 'permission';
      closeTurnJump();
      closeConvBind();
      closeTaskPicker();
      renderPopover();
      $('#btn-pick-model').setAttribute('aria-expanded', 'false');
      document.getElementById('btn-codex-perm')?.setAttribute('aria-expanded', 'true');
      return;
    }

    // Popover: Codex permission presets & fine-grained sandbox / approval (0ms instant!)
    const pickPermPreset = target.closest<HTMLButtonElement>('[data-pick-perm-preset]');
    if (pickPermPreset?.dataset.pickPermPreset) {
      const pid = pickPermPreset.dataset.pickPermPreset;
      const presetMap: Record<string, { codexSandbox: CodexSandbox; codexApproval: CodexApproval }> = {
        inherit: { codexSandbox: 'inherit', codexApproval: 'inherit' },
        'workspace-auto': { codexSandbox: 'workspace-write', codexApproval: 'never' },
        'full-access': { codexSandbox: 'danger-full-access', codexApproval: 'never' },
        'workspace-safe': { codexSandbox: 'workspace-write', codexApproval: 'on-request' },
        'read-only': { codexSandbox: 'read-only', codexApproval: 'on-request' },
      };
      const patch = presetMap[pid];
      if (patch) {
        applySettingsOptimistic(patch, 'chat');
      }
      return;
    }
    const setSbBtn = target.closest<HTMLButtonElement>('[data-set-sandbox]');
    if (setSbBtn?.dataset.setSandbox) {
      applySettingsOptimistic({ codexSandbox: setSbBtn.dataset.setSandbox as CodexSandbox }, 'chat');
      return;
    }
    const setApBtn = target.closest<HTMLButtonElement>('[data-set-approval]');
    if (setApBtn?.dataset.setApproval) {
      applySettingsOptimistic({ codexApproval: setApBtn.dataset.setApproval as CodexApproval }, 'chat');
      return;
    }
    if (target.closest('[data-save-perm-global]') && state) {
      applySettingsOptimistic(
        { codexSandbox: state.settings.codexSandbox, codexApproval: state.settings.codexApproval },
        'global',
      );
      closePopover();
      return;
    }
    if (target.closest('[data-save-as-global]') && state) {
      const { conversationId: _c, updatedMs: _u, ...rest } = state.settings;
      applySettingsOptimistic(rest, 'global');
      closePopover();
      return;
    }

    // Select task
    const selBtn = target.closest<HTMLButtonElement>('[data-select-task]');
    if (selBtn?.dataset.selectTask) {
      setSelectedId(selBtn.dataset.selectTask);
      renderAll();
      return;
    }

    // Confirm pending / Cancel / Delete / Compact / Fork / Questions / Diff / OpenCode actions
    const confBtn = target.closest<HTMLButtonElement>('[data-confirm-exec]');
    if (confBtn?.dataset.confirmExec && confBtn.dataset.confirmId) {
      confBtn.disabled = true;
      try {
        const res = await callTool('confirm_pending', {
          dispatch_id: confBtn.dataset.confirmId,
          executor: confBtn.dataset.confirmExec,
          conversation_id: pinnedConversationId || state?.conversationId || '',
          cwd: pinnedCwd || state?.activeCwd || '',
        });
        if (res.ok) clearActionError();
        else showActionError(`启动任务失败：${res.error || '未知错误'}`);
        if (state) state.fingerprint = '';
        await pollNow(false);
      } finally {
        confBtn.disabled = false;
      }
      return;
    }
    const cancelBtn = target.closest<HTMLButtonElement>('[data-cancel-task]');
    if (cancelBtn?.dataset.cancelTask) {
      const stopId = cancelBtn.dataset.cancelTask;
      if (stoppingTaskIds.has(stopId)) return;
      stoppingTaskIds.add(stopId);
      cancelBtn.disabled = true;
      cancelBtn.textContent = '停止中…';
      syncComposerActionButtons();
      const res = await callTool<{ ok?: boolean; status?: string; stopping?: boolean }>('cancel_task', {
        dispatch_id: stopId,
        conversation_id: pinnedConversationId || state?.conversationId || '',
        cwd: pinnedCwd || state?.activeCwd || '',
      });
      if (res.ok) {
        clearActionError();
        const confirmed = Boolean(res.data?.status && res.data.status !== 'running');
        if (confirmed) {
          stoppingTaskIds.delete(stopId);
          const hit = state?.tasks.find((t) => t.dispatchId === stopId);
          if (hit) hit.status = res.data!.status as DispatchRecord['status'];
        }
        renderAll(false);
        if (state) state.fingerprint = '';
        await pollNow(false);
        syncStreamLoop();
      } else {
        stoppingTaskIds.delete(stopId);
        showActionError(`停止任务失败：${res.error || '未知错误'}`);
        renderAll(false);
      }
      return;
    }
    const delBtn = target.closest<HTMLButtonElement>('[data-delete-task]');
    if (delBtn?.dataset.deleteTask) {
      const targetId = delBtn.dataset.deleteTask;
      if (deletingTaskIds.has(targetId) || clearingSessions) return;
      deletingTaskIds.add(targetId);
      delBtn.disabled = true;
      sessionFeedback = { text: '正在删除会话…', tone: 'info' };
      if ($<HTMLDialogElement>('#modal-sessions').open) renderSessionsModal();
      try {
        const res = await callTool<{ ok?: boolean; message?: string }>('delete_task', {
          dispatch_id: targetId,
          cleanup_worktree: true,
          delete_native: sessionDeleteNative,
          conversation_id: pinnedConversationId || state?.conversationId || '',
          cwd: pinnedCwd || state?.activeCwd || '',
        });
        const succeeded = Boolean(res.ok && res.data?.ok !== false);
        if (succeeded) {
          if (state) {
            const targetRec = state.tasks.find((t) => t.dispatchId === targetId);
            state.tasks = state.tasks.filter(
              (t) =>
                t.dispatchId !== targetId &&
                !(targetRec?.nativeSessionId && t.executor === targetRec.executor && t.nativeSessionId === targetRec.nativeSessionId),
            );
            state.externalSessions = [];
            state.fingerprint = '';
          }
          if (selectedByExecutor.codex === targetId) selectedByExecutor.codex = '';
          if (selectedByExecutor.opencode === targetId) selectedByExecutor.opencode = '';
          const msg = res.data?.message || '已彻底删除';
          sessionFeedback = { text: msg, tone: 'ok' };
          clearActionError();
          renderAll(false);
          if ($<HTMLDialogElement>('#modal-sessions').open) renderSessionsModal();
          await pollNow(false);
        } else {
          const errMsg = res.data?.message || res.error || '删除失败（请先在插件管理中重载 Agent监管器 MCP 服务）';
          sessionFeedback = { text: errMsg, tone: 'err' };
          if (!$<HTMLDialogElement>('#modal-sessions').open) showActionError(errMsg);
        }
      } finally {
        deletingTaskIds.delete(targetId);
        delBtn.disabled = false;
        if ($<HTMLDialogElement>('#modal-sessions').open) renderSessionsModal();
      }
      return;
    }

    const clearBtnEl = target.closest<HTMLButtonElement>('[data-clear-scope]');
    if (clearBtnEl?.dataset.clearScope) {
      if (clearingSessions) return;
      const key = clearBtnEl.dataset.clearKey || '';
      if (armedClearKey !== key) {
        armedClearKey = key;
        if (armedClearTimer) clearTimeout(armedClearTimer);
        armedClearTimer = window.setTimeout(() => {
          armedClearKey = '';
          if ($<HTMLDialogElement>('#modal-sessions').open) renderSessionsModal();
        }, 4000);
        renderSessionsModal();
        return;
      }
      armedClearKey = '';
      if (armedClearTimer) clearTimeout(armedClearTimer);
      clearingSessions = true;
      const targetExec = clearBtnEl.dataset.clearExec || 'all';
      sessionFeedback = { text: '正在彻底清除历史会话…', tone: 'info' };
      if ($<HTMLDialogElement>('#modal-sessions').open) renderSessionsModal();
      try {
        const res = await callTool<{ message?: string }>('clear_sessions', {
          scope: targetExec === 'all' ? 'current_chat' : 'executor',
          executor: targetExec,
          delete_native: sessionDeleteNative,
          cleanup_worktrees: true,
          conversation_id: pinnedConversationId || state?.conversationId || '',
          cwd: pinnedCwd || state?.activeCwd || '',
        });
        if (res.ok) {
          if (state) {
            state.tasks = state.tasks.filter(
              (t) =>
                t.status === 'running' ||
                (targetExec !== 'all' && t.executor !== targetExec),
            );
            state.externalSessions = [];
            state.fingerprint = '';
          }
          if (targetExec === 'all' || targetExec === 'codex') selectedByExecutor.codex = '';
          if (targetExec === 'all' || targetExec === 'opencode') selectedByExecutor.opencode = '';
          const msg = res.data?.message || '历史已清除';
          sessionFeedback = { text: msg, tone: 'ok' };
          clearActionError();
          renderAll(false);
          if ($<HTMLDialogElement>('#modal-sessions').open) renderSessionsModal();
          await pollNow(false);
        } else {
          const errMsg = res.error || '清除失败（后端 MCP 服务可能尚未重载，请刷新 MCP 服务后重试）';
          sessionFeedback = { text: errMsg, tone: 'err' };
          if (!$<HTMLDialogElement>('#modal-sessions').open) showActionError(errMsg);
        }
      } finally {
        clearingSessions = false;
        if ($<HTMLDialogElement>('#modal-sessions').open) renderSessionsModal();
      }
      return;
    }
    const cmpBtn = target.closest<HTMLButtonElement>('[data-compact]');
    if (cmpBtn?.dataset.compact) {
      const compactDid = cmpBtn.dataset.compact;
      const compactAction = cmpBtn.dataset.caction || 'start';
      const compactTask = state?.tasks.find((t) => t.dispatchId === compactDid);
      if (compactTask) {
        // Optimistically paint the circular progress ring immediately for both Codex and OpenCode.
        compactTask.compactingState =
          compactAction === 'cancel' ? 'idle' : compactAction === 'queue' ? 'queued' : 'running';
        compactTask.compactingError = '';
        if (state) state.fingerprint = '';
        paintCompactingUi(compactTask);
      }
      cmpBtn.disabled = true;
      try {
        const res = await callTool('compact_context', {
          dispatch_id: compactDid,
          action: compactAction,
          conversation_id: pinnedConversationId || state?.conversationId || '',
          cwd: pinnedCwd || state?.activeCwd || '',
        });
        if (res.ok) clearActionError();
        else showActionError(`压缩上下文失败：${res.error || '未知错误'}`);
        if (state) state.fingerprint = '';
        await pollNow(false);
      } finally {
        cmpBtn.disabled = false;
      }
      return;
    }
    const forkBtn = target.closest<HTMLButtonElement>('[data-fork]');
    if (forkBtn?.dataset.fork) {
      forkBtn.disabled = true;
      try {
        const res = await callTool<{ newDispatchId?: string }>('fork_session', {
          dispatch_id: forkBtn.dataset.fork,
          conversation_id: pinnedConversationId || state?.conversationId || '',
          cwd: pinnedCwd || state?.activeCwd || '',
        });
        if (res.ok) {
          clearActionError();
          if (res.data?.newDispatchId) setSelectedId(res.data.newDispatchId);
          if (state) state.fingerprint = '';
          await pollNow(false);
        } else {
          showActionError(`分叉会话失败：${res.error || '未知错误'}`);
        }
      } finally {
        forkBtn.disabled = false;
      }
      return;
    }
    // Multi-field question option pick & submit
    const qfPick = target.closest<HTMLButtonElement>('[data-qf-pick]');
    if (qfPick?.dataset.qfPick && qfPick.dataset.qfId) {
      const qid = qfPick.dataset.qfPick;
      const fid = qfPick.dataset.qfId;
      const val = qfPick.dataset.qfVal || '';
      const map = multiFieldSelections.get(qid) || {};
      map[fid] = val;
      multiFieldSelections.set(qid, map);
      questionErrors.delete(qid);
      const inp = document.querySelector<HTMLInputElement>(
        `[data-qf-input="${CSS.escape(qid)}"][data-qf-id="${CSS.escape(fid)}"]`,
      );
      if (inp) inp.value = val;
      renderTasksTabPreservingScroll();
      return;
    }
    const qfSub = target.closest<HTMLButtonElement>('[data-qf-submit]');
    if (qfSub?.dataset.qfSubmit) {
      const qid = qfSub.dataset.qfSubmit;
      const payload: Record<string, string[]> = {};
      document.querySelectorAll<HTMLInputElement>(`[data-qf-input="${CSS.escape(qid)}"]`).forEach((inp) => {
        const fid = inp.dataset.qfId;
        const val = inp.value.trim();
        if (fid && val) payload[fid] = [val];
      });
      if (Object.keys(payload).length === 0) {
        questionErrors.set(qid, '请至少填写或选择一项回答');
        showActionError('请至少填写或选择一项回答');
        renderTasksTabPreservingScroll();
        return;
      }
      qfSub.disabled = true;
      try {
        const res = await callTool('reply_question', {
          question_id: qid,
          answers: payload,
          conversation_id: pinnedConversationId || state?.conversationId || '',
          cwd: pinnedCwd || state?.activeCwd || '',
        });
        if (res.ok) {
          multiFieldSelections.delete(qid);
          questionErrors.delete(qid);
          clearActionError();
        } else {
          const errMsg = `回复送达失败：${res.error || '未知错误'}`;
          questionErrors.set(qid, errMsg);
          showActionError(errMsg);
          renderTasksTabPreservingScroll();
        }
        if (state) state.fingerprint = '';
        await pollNow(false);
      } finally {
        qfSub.disabled = false;
      }
      return;
    }

    const qBtn = target.closest<HTMLButtonElement>('[data-q-reply]');
    if (qBtn?.dataset.qReply) {
      const qid = qBtn.dataset.qReply;
      const fid = qBtn.dataset.qField;
      const val = qBtn.dataset.qVal || '';
      const answers = fid ? { [fid]: [val] } : val;
      qBtn.disabled = true;
      try {
        const res = await callTool('reply_question', {
          question_id: qid,
          answers,
          conversation_id: pinnedConversationId || state?.conversationId || '',
          cwd: pinnedCwd || state?.activeCwd || '',
        });
        if (res.ok) {
          questionErrors.delete(qid);
          clearActionError();
        } else {
          const errMsg = `审批/回复送达失败：${res.error || '未知错误'}`;
          questionErrors.set(qid, errMsg);
          showActionError(errMsg);
          renderTasksTabPreservingScroll();
        }
        if (state) state.fingerprint = '';
        await pollNow(false);
      } finally {
        qBtn.disabled = false;
      }
      return;
    }
    const qSub = target.closest<HTMLButtonElement>('[data-q-submit]');
    if (qSub?.dataset.qSubmit) {
      const qid = qSub.dataset.qSubmit;
      const inp = document.querySelector<HTMLInputElement>(`[data-q-input="${CSS.escape(qid)}"]`);
      const val = inp?.value.trim() || '';
      if (!val) {
        questionErrors.set(qid, '请输入回复内容后再提交');
        showActionError('请输入回复内容后再提交');
        renderTasksTabPreservingScroll();
        return;
      }
      const fid = qSub.dataset.qField;
      const answers = fid ? { [fid]: [val] } : val;
      qSub.disabled = true;
      try {
        const res = await callTool('reply_question', {
          question_id: qid,
          answers,
          conversation_id: pinnedConversationId || state?.conversationId || '',
          cwd: pinnedCwd || state?.activeCwd || '',
        });
        if (res.ok) {
          questionErrors.delete(qid);
          clearActionError();
        } else {
          const errMsg = `回复送达失败：${res.error || '未知错误'}`;
          questionErrors.set(qid, errMsg);
          showActionError(errMsg);
          renderTasksTabPreservingScroll();
        }
        if (state) state.fingerprint = '';
        await pollNow(false);
      } finally {
        qSub.disabled = false;
      }
      return;
    }

    // Worktree one-click apply / discard with safe 2-step confirmation
    const wtBtn = target.closest<HTMLButtonElement>('[data-wt-act]');
    if (wtBtn?.dataset.wtAct && wtBtn.dataset.wtId) {
      const key = wtBtn.dataset.wtKey || '';
      if (armedWorktreeKey !== key) {
        armedWorktreeKey = key;
        if (armedWorktreeTimer) clearTimeout(armedWorktreeTimer);
        armedWorktreeTimer = window.setTimeout(() => {
          armedWorktreeKey = '';
          renderAll(false);
        }, 4000);
        renderAll(false);
        return;
      }
      armedWorktreeKey = '';
      if (armedWorktreeTimer) clearTimeout(armedWorktreeTimer);
      wtBtn.disabled = true;
      try {
        const res = await callTool<{ ok?: boolean; message?: string }>('apply_worktree', {
          dispatch_id: wtBtn.dataset.wtId,
          action: wtBtn.dataset.wtAct,
          conversation_id: pinnedConversationId || state?.conversationId || '',
          cwd: pinnedCwd || state?.activeCwd || '',
        });
        const succeeded = Boolean(res.ok && res.data?.ok !== false);
        if (succeeded) clearActionError();
        else showActionError(res.data?.message || res.error || 'Worktree 操作失败');
        if (state) state.fingerprint = '';
        await pollNow(false);
        renderAll(false);
      } finally {
        wtBtn.disabled = false;
      }
      return;
    }

    if (target.closest('[data-jump-diff]')) {
      $('#tab-diff').click();
      return;
    }
    if (target.closest('[data-copy-reply]')) {
      const t = getSelectedTask();
      if (t?.finalMessage) {
        const ok = await copyText(t.finalMessage);
        if (!ok) showActionError('复制失败，请手动选中文本复制');
      }
      return;
    }
    const copyPatchBtn = target.closest<HTMLButtonElement>('[data-copy-patch]');
    if (copyPatchBtn?.dataset.copyPatch !== undefined) {
      ev.preventDefault();
      ev.stopPropagation();
      const t = getSelectedTask();
      const sourceDiffs = t ? t.diffs || [] : workspaceDiffs;
      const filtered = diffFilter.trim()
        ? sourceDiffs.filter((d) => d.path.toLowerCase().includes(diffFilter.trim().toLowerCase()))
        : sourceDiffs;
      const item = filtered[Number(copyPatchBtn.dataset.copyPatch)];
      if (item?.patch) {
        const ok = await copyText(item.patch);
        if (!ok) showActionError(`复制 ${item.path} 的 Diff 失败`);
      }
      return;
    }
    const openFileBtn = target.closest<HTMLButtonElement>('[data-open-file]');
    if (openFileBtn?.dataset.openFile) {
      ev.preventDefault();
      ev.stopPropagation();
      const t = getSelectedTask();
      const dir = t?.workdir || state?.activeCwd || '';
      if (dir) await openFileInAntigravity(dir, openFileBtn.dataset.openFile);
      return;
    }
    if (target.id === 'btn-diff-refresh') {
      const t = getSelectedTask();
      const res = await callTool<{ files?: DiffFile[] }>('get_task_diff', {
        dispatch_id: t?.dispatchId || undefined,
        cwd: pinnedCwd || state?.activeCwd || undefined,
        conversation_id: pinnedConversationId || state?.conversationId || '',
      });
      if (res.ok && res.data?.files) {
        clearActionError();
        if (t) t.diffs = res.data.files;
        else workspaceDiffs = res.data.files;
        renderAll(false);
      } else {
        showActionError(`刷新 Diff 失败：${res.error || '未知错误'}`);
      }
      return;
    }
    if (target.id === 'btn-diff-toggle') {
      diffExpandAll = !diffExpandAll;
      userClosedDiffKeys.clear();
      renderDiffTab($('#pane-inner'));
      return;
    }
    const ocActBtn = target.closest<HTMLButtonElement>('[data-oc-act]');
    if (ocActBtn?.dataset.ocAct) {
      const t = getSelectedTask();
      if (!t) return;
      const act = ocActBtn.dataset.ocAct;
      if (act === 'revert_commit') {
        const key = ocActBtn.dataset.ocKey || `revert:${t.dispatchId}`;
        if (armedRevertKey !== key) {
          armedRevertKey = key;
          if (armedRevertTimer) clearTimeout(armedRevertTimer);
          armedRevertTimer = window.setTimeout(() => {
            armedRevertKey = '';
            if (activeTab === 'diff') renderDiffTab($('#pane-inner'));
          }, 4000);
          renderDiffTab($('#pane-inner'));
          return;
        }
        armedRevertKey = '';
        if (armedRevertTimer) clearTimeout(armedRevertTimer);
      }
      const res = await callTool<{ message?: string }>('run_opencode_action', {
        dispatch_id: t.dispatchId,
        action: act,
        conversation_id: pinnedConversationId || state?.conversationId || '',
        cwd: pinnedCwd || state?.activeCwd || '',
      });
      if (res.ok) {
        clearActionError();
        const diffRes = await callTool<{ files?: DiffFile[] }>('get_task_diff', {
          dispatch_id: t.dispatchId,
          cwd: pinnedCwd || state?.activeCwd || undefined,
          conversation_id: pinnedConversationId || state?.conversationId || '',
        });
        if (diffRes.ok && diffRes.data?.files) t.diffs = diffRes.data.files;
      } else {
        showActionError(`OpenCode 操作失败：${res.error || '未知错误'}`);
      }
      if (state) state.fingerprint = '';
      await pollNow(false);
      renderAll(false);
      return;
    }
    const ocCmdBtn = target.closest<HTMLButtonElement>('[data-run-oc-cmd]');
    if (ocCmdBtn?.dataset.runOcCmd) {
      const t = getSelectedTask();
      if (!t) return;
      const cmdName = ocCmdBtn.dataset.runOcCmd;
      const res = await callTool('run_opencode_action', {
        dispatch_id: t.dispatchId,
        action: 'command',
        command_name: cmdName,
        command_args: ocCommandArgs.trim(),
        conversation_id: pinnedConversationId || state?.conversationId || '',
        cwd: pinnedCwd || state?.activeCwd || '',
      });
      if (res.ok) {
        clearActionError();
        ocCommandArgs = '';
        $('#tab-tasks').click();
        if (state) state.fingerprint = '';
        await pollNow(false);
      } else {
        showActionError(`执行 /${cmdName} 失败：${res.error || '未知错误'}`);
      }
      return;
    }
  });

  document.addEventListener('change', (ev) => {
    const t = ev.target as HTMLElement;
    if (t.id === 'chk-delete-native') {
      sessionDeleteNative = (t as HTMLInputElement).checked;
    }
  });

  document.addEventListener('input', (ev) => {
    const t = ev.target as HTMLElement;
    if (t.id === 'diff-filter-input') {
      diffFilter = (t as HTMLInputElement).value;
      renderDiffTab($('#pane-inner'), true);
    } else if (t.id === 'pop-model-search') {
      modelSearch = (t as HTMLInputElement).value;
      renderPopover(true);
    } else if (t.id === 'oc-cmd-args') {
      ocCommandArgs = (t as HTMLInputElement).value;
    } else if (t.dataset.qfInput && t.dataset.qfId) {
      const map = multiFieldSelections.get(t.dataset.qfInput) || {};
      map[t.dataset.qfId] = (t as HTMLInputElement).value;
      multiFieldSelections.set(t.dataset.qfInput, map);
    }
  });

  // Auto-grow composer textarea smoothly & toggle Stop/Send ChatGPT-style in real time
  const compInput = $<HTMLTextAreaElement>('#composer-input');
  compInput.addEventListener('input', () => {
    compInput.style.height = '34px';
    compInput.style.height = `${Math.min(112, Math.max(34, compInput.scrollHeight))}px`;
    syncComposerActionButtons();
  });

  const composerCard = $('#composer-card');
  const fileInput = $<HTMLInputElement>('#composer-file');
  const attachButton = $<HTMLButtonElement>('#composer-attach');
  attachButton.addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', () => {
    addComposerAttachments(Array.from(fileInput.files || []));
    fileInput.value = '';
  });
  compInput.addEventListener('paste', (event) => {
    const clipboard = event.clipboardData;
    if (!clipboard) return;
    const files = Array.from(clipboard.files);
    if (!files.length) {
      for (const item of Array.from(clipboard.items)) {
        if (item.kind !== 'file') continue;
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    }
    if (!files.length) return;
    event.preventDefault();
    addComposerAttachments(files);
  });
  const isFileDrag = (event: DragEvent) => event.dataTransfer?.types.includes('Files');
  document.addEventListener('dragover', (event) => {
    if (!isFileDrag(event) || !event.dataTransfer) return;
    event.preventDefault();
    const overComposer = !composerSubmitting && event.target instanceof Node && composerCard.contains(event.target);
    composerCard.classList.toggle('is-dragging', overComposer);
    event.dataTransfer.dropEffect = overComposer ? 'copy' : 'none';
  });
  composerCard.addEventListener('dragleave', (event) => {
    if (!(event.relatedTarget instanceof Node) || !composerCard.contains(event.relatedTarget)) {
      composerCard.classList.remove('is-dragging');
    }
  });
  document.addEventListener('drop', (event) => {
    composerCard.classList.remove('is-dragging');
    if (!isFileDrag(event) || !event.dataTransfer) return;
    event.preventDefault();
    if (!(event.target instanceof Node) || !composerCard.contains(event.target)) return;
    addComposerAttachments(Array.from(event.dataTransfer.files));
  });

  // Prominent bottom Stop button (ChatGPT / Codex style; stays in "停止中…" until executor confirms)
  $('#composer-stop').addEventListener('click', async () => {
    const stopBtn = $<HTMLButtonElement>('#composer-stop');
    const stopId = stopBtn.dataset.stopId;
    if (!stopId || stoppingTaskIds.has(stopId)) return;
    stoppingTaskIds.add(stopId);
    syncComposerActionButtons();
    renderAll(false);
    try {
      const res = await callTool<{ ok?: boolean; status?: string; stopping?: boolean }>('cancel_task', {
        dispatch_id: stopId,
        conversation_id: pinnedConversationId || state?.conversationId || '',
        cwd: pinnedCwd || state?.activeCwd || '',
      });
      if (res.ok) {
        clearActionError();
        const confirmed = Boolean(res.data?.status && res.data.status !== 'running');
        if (confirmed) {
          stoppingTaskIds.delete(stopId);
          const hit = state?.tasks.find((t) => t.dispatchId === stopId);
          if (hit) hit.status = res.data!.status as DispatchRecord['status'];
        }
        renderAll(false);
        if (state) state.fingerprint = '';
        await pollNow(false);
        syncStreamLoop();
      } else {
        stoppingTaskIds.delete(stopId);
        showActionError(`停止任务失败：${res.error || '未知错误'}`);
        renderAll(false);
      }
    } catch (err) {
      stoppingTaskIds.delete(stopId);
      showActionError(`停止任务失败：${err instanceof Error ? err.message : String(err)}`);
      renderAll(false);
    } finally {
      syncComposerActionButtons();
    }
  });

  // Send composer (always enforces live bottom-bar model & thinking effort)
  const submitComposer = async () => {
    if (composerSubmitting) return;
    const text = compInput.value.trim();
    if (!text && !composerAttachments.length) return;
    if (state && pinnedConversationId && state.conversationId !== pinnedConversationId) {
      showComposerError('正在切换对话，请等会话列表刷新后再发送。');
      return;
    }
    composerSubmitting = true;
    const sendBtn = $<HTMLButtonElement>('#composer-send');
    sendBtn.disabled = true;
    attachButton.disabled = true;
    compInput.readOnly = true;
    showComposerError();
    renderComposerAttachments();
    closePopover();
    try {
      const exec = activeExecutor();
      const task = getSelectedTask(exec);

      // Flush any debounced effort slider save so backend & dispatch match 100%
      if (effortSaveTimer !== null) {
        clearTimeout(effortSaveTimer);
        effortSaveTimer = null;
        const level = sliderStops[sliderIndex] ?? '';
        if (exec === 'codex') applySettingsOptimistic({ codexEffort: level }, 'chat');
        else applySettingsOptimistic({ opencodeVariant: level }, 'chat');
      }
      // Codex sandbox/approval & OpenCode agent come only from the user's saved settings (never model args).
      await flushSettingsSaves();
      const st = state?.settings;

      const liveModel =
        exec === 'codex'
          ? st?.codexPolicy === 'custom'
            ? st.codexModel || ''
            : ''
          : st?.opencodePolicy === 'custom'
            ? st.opencodeModel || ''
            : '';
      // Index 0 ("默认") intentionally maps to '' (never fall back to stale unsupported effort!)
      const liveEffort = sliderStops[sliderIndex] ?? '';
      const liveSpeed = exec === 'codex' ? st?.codexSpeed : undefined;

      let res;
      const boundCid = pinnedConversationId || state?.conversationId || '';
      const boundCwd = pinnedCwd || state?.activeCwd || '';
      if (!boundCid) {
        showComposerError('尚未绑定当前对话，请等待会话信息加载完成。');
        return;
      }
      const delivery = steerDelivery;
      // Encode sequentially to keep peak memory close to a single attachment instead of all files at once.
      let attachments: AttachmentUpload[] | undefined;
      if (composerAttachments.length) {
        const encoded: AttachmentUpload[] = [];
        for (const file of [...composerAttachments]) {
          encoded.push(await encodeAttachment(file));
        }
        attachments = encoded;
      }
      if (boundCid !== (pinnedConversationId || state?.conversationId || '') ||
          boundCwd !== (pinnedCwd || state?.activeCwd || '')) {
        showComposerError('发送前切换了对话或目录，草稿已保留。');
        return;
      }
      if (task && task.status === 'running') {
        res = await callTool<{ childDispatchId?: string }>('steer_task', {
          dispatch_id: task.dispatchId,
          conversation_id: boundCid,
          cwd: boundCwd,
          message: text,
          attachments,
          delivery_mode: task.executor === 'opencode' ? delivery : 'steer',
          fallback: 'continue',
          notify_parent: false,
        });
        if (res.ok && res.data?.childDispatchId) setSelectedId(res.data.childDispatchId, exec);
      } else if (task && task.nativeSessionId && task.status !== 'pending') {
        res = await callTool<{ receipt?: { dispatchId?: string } }>('continue_task', {
          parent_dispatch_id: task.dispatchId,
          conversation_id: boundCid,
          cwd: boundCwd,
          reply: text,
          attachments,
          model: liveModel,
          effort: liveEffort,
          codex_speed: liveSpeed,
          notify_parent: false,
        });
        if (res.ok && res.data?.receipt?.dispatchId) setSelectedId(res.data.receipt.dispatchId, exec);
      } else {
        res = await callTool<{ receipt?: { dispatchId?: string } }>('open_supervisor', {
          conversation_id: boundCid,
          prompt: text,
          attachments,
          cwd: boundCwd,
          executor: exec,
          model: liveModel,
          effort: liveEffort,
          codex_speed: liveSpeed,
          notify_parent: false,
        });
        if (res.ok && res.data?.receipt?.dispatchId) setSelectedId(res.data.receipt.dispatchId, exec);
      }
      if (res.ok) {
        compInput.value = '';
        compInput.style.height = '34px';
        composerAttachments = [];
        renderComposerAttachments();
        activeTab = 'tasks';
        document.querySelectorAll<HTMLButtonElement>('.nav-tab').forEach((b) => {
          const on = b.dataset.tab === 'tasks';
          b.classList.toggle('active', on);
          b.setAttribute('aria-selected', String(on));
        });
        renderAll(false);
        clearActionError();
        if (state) state.fingerprint = '';
        await pollNow(false);
      } else {
        showComposerError(res.error || '发送失败');
      }
    } catch (error) {
      showComposerError(error instanceof Error ? error.message : '发送失败');
    } finally {
      composerSubmitting = false;
      sendBtn.disabled = false;
      attachButton.disabled = false;
      compInput.readOnly = false;
      renderComposerAttachments();
    }
  };

  $('#composer-send').addEventListener('click', () => void submitComposer());
  compInput.addEventListener('keydown', (ev) => {
    if (ev.isComposing || ev.keyCode === 229 || composerSubmitting) return;
    if ((ev.ctrlKey || ev.metaKey) && ev.key === 'Enter') {
      ev.preventDefault();
      void submitComposer();
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      void pollNow(false);
      syncStreamLoop();
    } else {
      if (pollTimer) clearTimeout(pollTimer);
      stopStreamLoop();
    }
  });

  // Live 1s ticker for running task elapsed timer & smooth stage progress
  window.setInterval(() => {
    if (document.hidden) return;
    document.querySelectorAll<HTMLElement>('[data-live-timer]').forEach((el) => {
      const startMs = Number(el.dataset.liveTimer || 0);
      if (startMs > 0) el.textContent = `⏱ ${fmtDuration(Date.now() - startMs)}`;
    });
    if (activeTab === 'tasks' && state) {
      const curTask = getSelectedTask();
      if (curTask && curTask.status === 'running' && curTask.dispatchId === renderedTaskId) {
        patchLiveProgressDom(curTask);
      }
    }
  }, 1000);
}

// ── Boot MCP App ─────────────────────────────────────────────────────────────
async function boot(): Promise<void> {
  applyTheme('dark');
  wireEvents();
  $('#pane-inner').innerHTML = `<div class="empty-state" style="padding:36px 16px"><p>正在加载会话与模型配置…</p></div>`;

  app.ontoolinput = (ev) => {
    const args = (ev as unknown as { arguments?: { conversation_id?: string; cwd?: string } })?.arguments;
    if (args?.conversation_id && args.conversation_id !== '_global') {
      if (pinnedConversationId !== args.conversation_id) {
        pinnedCwd = '';
        selectedByExecutor = { codex: '', opencode: '' };
        workspaceDiffs = [];
        renderedTaskId = '';
        renderedHeroSig = '';
      }
      pinnedConversationId = args.conversation_id;
    }
    if (args?.cwd) {
      pinnedCwd = args.cwd;
    }
  };
  app.ontoolresult = (result) => {
    const sc = (result as unknown as { structuredContent?: SupervisorSnapshot }).structuredContent;
    if (sc && 'executors' in sc) applySnapshot(sc);
    else void pollNow(false);
  };
  app.onhostcontextchanged = () => {
    applyTheme('dark');
  };

  try {
    await app.connect();
    applyTheme('dark');
    if (!state) await pollNow(false);
  } catch {
    // Offline browser preview
  }
}

void boot();
