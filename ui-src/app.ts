import { version as PLUGIN_VERSION } from '../package.json';
import {
  App,
  applyDocumentTheme,
} from './mcp-app-client.js';
import { closeWorktreeDialog, reviewWorktree } from './worktree.js';
import { wireResourceMonitor } from './resource-monitor.js';
import type { BatchTaskView, BatchView } from '../src/automation-types.js';
import { openCodeProviderName, taskAccess, taskPolicyLabel, wireAutomationPanel } from './automation-panel.js';
import { relatedSettings } from '../src/settings.js';
import { wireUpdates } from './updates.js';
import { exactTokens, fmtTokens } from './tokens.js';
import type { UpdateSnapshot } from '../src/update-types.js';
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
  DispatchConversation,
  DispatchRecord,
  Executor,
  GlobalDefaults,
  ModelDescriptor,
  OpenCodeQuota,
  OpenCodeUsageStats,
  PendingQuestion,
  QuestionField,
  PlanStep,
  QuotaWindow,
  ResourceSnapshot,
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

type ActiveTab = 'tasks' | 'diff' | 'native' | 'groups' | 'changes' | 'stats';
type PopoverKind = 'none' | 'model' | 'agent' | 'permission';
type ComposerMode = 'auto' | 'new-write' | 'new-readonly';

const MAX_ATTACHMENT_COUNT = 20;
const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const MAX_TOTAL_ATTACHMENT_BYTES = 40 * 1024 * 1024;
// Bound retained File references across unsent drafts without evicting user content.
const MAX_DRAFT_ATTACHMENT_BYTES = 80 * 1024 * 1024;
const INLINE_ATTACHMENT_BYTES = 512 * 1024;
const UPLOAD_CHUNK_BYTES = 384 * 1024; // 512 KiB after base64

const app = new App({ name: 'Agent监管器', version: PLUGIN_VERSION }, {});

let state: SupervisorSnapshot | null = null;
let activeTab: ActiveTab = 'tasks';
let selectedByExecutor: Record<Executor, string> = { codex: '', opencode: '' };
let pinnedConversationId = '';
let pinnedCwd = '';
let hostContextId = '';
let awaitingExplicitBinding = false;
let scopeEpoch = 0;
let automationPanel: ReturnType<typeof wireAutomationPanel>;
let batchReceiptVersion = 0;
// Executor selection is local to this panel. A send identifies its CLI explicitly.
let focusedExecutor: Executor | null = null;
let pendingMember: {groupId:string;created:number;id:string;instance:string;dispatchId:string;executor:Executor} | undefined;
const memberScroll = new Map<string, number>();
let pendingScroll: string | undefined;
let summaryMarkup='';
interface ComposerDraft {
  target: {
    key: string; scope: string; exec: Executor; id?: string; instanceId?: string; session?: string;
    workdir?: string; kind?: DispatchRecord['workspaceKind']; mode?: DispatchRecord['mode'];
    title: string; policy: string; openCodeModel?: string;
  };
  text: string;
  attachments: File[];
  mode: ComposerMode;
  delivery: 'queue' | 'steer';
  requestId?: string;
  receipt?: { continuation: boolean; readOnly: boolean };
  error?: string;
  job?: { reason?: string };
}
const drafts = new Map<string, ComposerDraft>();
const lastDraft = new Map<string, string>();
let currentDraft: ComposerDraft | null = null;
let searchQuery = '';
const HISTORY_PAGE_SIZE = 200;
const HISTORY_MAX = 100_000;
let historyLimit = HISTORY_PAGE_SIZE;
let historyLoading = false;
let diffFilter = '';
let diffExpandAll: boolean | null = null;
let diffViewKey = '';
const diffCardFiles = new WeakMap<HTMLElement, DiffFile>();
let openPopover: PopoverKind = 'none';
// An unbound panel can only edit defaults. Require an explicit save there.
let globalPermissionDraft: {
  base: Pick<GlobalDefaults, 'codexSandbox' | 'codexApproval'>;
  selected: SupervisorSnapshot['globalDefaults'];
} | null = null;
let modelSearch = '';
let pollTimer: number | null = null;
let pollInFlight = false;
let pollQueued = false;
let pollQueuedForce = false;
let queuedCatalog: Executor | undefined;
let checkingCatalog: Executor | undefined;
let streamTimer: number | null = null;
let streamInFlight = false;
let streamTarget = '';
let unchangedTicks = 0;
let panelClosed = false;
let effortSaveTimer: number | null = null;
let settingsSaveTimer: number | null = null;
let settingsSaveInFlight: Promise<void> | null = null;
type SettingsJob = {
  cid: string;
  scope: 'chat' | 'global';
  base: GlobalDefaults & {updatedMs: number};
  patch: Partial<GlobalDefaults>;
};
let pendingEffort: Partial<GlobalDefaults> | undefined;
// While unbound, state.settings is the editable view. Never use it as the
// revision or write payload for a global save, including permission changes.
let defaultsDraft: Pick<SettingsJob, 'base' | 'patch'> | null = null;
// Keep each conversation's write independent, even when another save is retrying.
const settingsQueue = new Map<string, SettingsJob>();
const failedSettings = new Set<string>();
let settingsEditVersion = 0;
let savedSettingsVersion = 0;
let composerMode: ComposerMode = 'auto';
const composerPreviewUrls = new Map<File, string>();
const streamVersionsByTask = new Map<string, TaskStreamVersions>();
const loadingDetails = new Map<string, DispatchRecord>();
let sessionDeleteNative = false;
let showAllConversations = false;
let globalDeleteNative = false;
let previewLoading = false;
let sessionViewEpoch = 0;
let sessionsDialogActive = false;
type DispatchPreview = { conversations: DispatchConversation[]; fingerprint: string };
let dispatchPreview: DispatchPreview | null = null;
let armedClearScope = '';
let sessionFeedback: { text: string; tone: 'info' | 'ok' | 'err' } | null = null;
let armedClearKey = '';
let armedClearTimer: number | null = null;
let armedDeleteKey = '';
type SingleDeletePreview = { dispatchId:string; createdMs:number; turnCount:number; fingerprint:string };
let singleDeletePreview: SingleDeletePreview | undefined;
let previewingDeleteId = '';
let armedDeleteTimer: number | null = null;
let armedRevertKey = '';
let armedRevertTimer: number | null = null;
let composerAttachments: File[] = [];
let clearingSessions = false;
const deletingTaskIds = new Set<string>();
// A dispatch ID is reusable after cleanup. Never let an old stop response
// clear or disable the controls for the replacement instance.
const stoppingTasks = new Map<string, string>();
const questionErrors = new Map<string, string>();
let panelErrorTimer: number | null = null;
interface DiffResult {
  files: DiffFile[];
  warning?: string;
}
let workspaceDiff: (DiffResult & { dispatchId?: string; workdir: string }) | null = null;
let diffRequestVersion = 0;
const pendingRememberedDirs = new Map<string, string>();
const confirmingIds = new Set<string>();
type RevertReview = {
  messageId: string; files: string[]; message: string; staged: boolean; previewFingerprint?: string;
};
const stagedReverts = new Map<string, RevertReview & { instanceId?: string }>();
const pendingOcActions = new Set<string>();
let quotaFeedback = '';
let steerDelivery: 'steer' | 'queue' = 'steer';
// Command parameters are scoped to one turn. A search may change the
// visible fallback without the user ever choosing it as a destination.
const ocCommandDrafts = new Map<string, string>();
let ocCommandTarget = '';
const sessionHistoryCache = new Map<string, SessionTurnMessage[]>();
const historyLoadingIds = new Set<string>();
const answeringQuestions = new Set<string>();
const userOpenKeys = new Set<string>();
const userClosedDiffKeys = new Set<string>();
const userClosedPlanKeys = new Set<string>();
const selectedExtTurnById = new Map<string, number>();
let turnJumpOpen = false;
let lastTurnJumpHtml = '';
let taskPickerOpen = false;
let sidebarCollapsed = false;
let renderedTaskId = '';
let renderedTaskStatus = '';
let renderedQuestionSig = '';
let renderedHeroSig = '';
const renderedReplies = new WeakMap<Element, string>();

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

function codexCliPermissions(sandbox?: string | null, approval?: string | null): string {
  return sandbox || approval ? `${sandbox || '沙盒未确认'} · ${approval || '审批未确认'}` : 'CLI 未确认';
}

function describeCodexPermission(
  sandbox: CodexSandbox = 'inherit',
  approval: CodexApproval = 'inherit',
  defaultSandbox?: string | null,
  defaultApproval?: string | null,
): { label: string; tone: string; summary: string; presetId: string } {
  const defSb = defaultSandbox || 'CLI 未确认';
  const defAp = defaultApproval || 'CLI 未确认';
  if (sandbox === 'inherit' && approval === 'inherit') {
    return {
      label: '默认权限',
      tone: '',
      summary: `跟随 CLI 默认 (${codexCliPermissions(defaultSandbox, defaultApproval)})`,
      presetId: 'inherit',
    };
  }
  if (sandbox === 'danger-full-access' && approval === 'never') {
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
  if (sandbox === 'read-only') {
    return {
      label: '只读保护',
      tone: 'tone-safe',
      summary: '只读沙盒 · 禁止写文件和提权',
      presetId: 'read-only',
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
      label: '免审批',
      tone: 'tone-auto',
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
  if (sandbox === 'danger-full-access') {
    return {
      label: '完全访问',
      tone: 'tone-full',
      summary: approval === 'inherit'
        ? `无沙盒 · 跟随 CLI 默认审批 (${defAp})`
        : `无沙盒 · 审批 ${approval}`,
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
  if (focusedExecutor) return focusedExecutor;
  if (state?.executors.opencode.available && !state.executors.codex.available) return 'opencode';
  return 'codex';
}

function directoryExecutor(task: DispatchRecord): Executor | undefined {
  const requested = task.requestedExecutor;
  return task.status === 'pending' && task.needsWorkspaceConfirmation &&
    (requested === 'codex' || requested === 'opencode') ? requested : undefined;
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
  // A waiting approval can predate the entire page of regular history.
  const approvals = new Set(state?.pendingQuestions.map(q => q.dispatchId));
  const priority = (t: DispatchRecord) => approvals.has(t.dispatchId) ? 0 : t.status === 'running' ? 1 : 2;
  return out.sort((a, b) => priority(a.task) - priority(b.task));
}

function getSelectedTask(exec: Executor = activeExecutor()): DispatchRecord | null {
  if (inOverview()) return null;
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

function historyPageButton(): string {
  if (!state?.hasMore) return '';
  if (historyLimit >= HISTORY_MAX) return '<div class="sess-note">请使用搜索查找更早的派单。</div>';
  return `<button class="btn sm subtle load-history" type="button" data-load-history ${historyLoading ? 'disabled' : ''}>
    ${historyLoading ? '正在读取历史…' : '加载更早的派单'}
  </button>`;
}

async function loadMoreHistory(): Promise<void> {
  if (!state?.hasMore || historyLoading || historyLimit >= HISTORY_MAX) return;
  const epoch = scopeEpoch;
  const query = searchQuery;
  const previous = historyLimit;
  historyLoading = true;
  historyLimit = Math.min(HISTORY_MAX, historyLimit + HISTORY_PAGE_SIZE);
  document.querySelectorAll<HTMLButtonElement>('[data-load-history]').forEach(btn => { btn.disabled = true; });
  const result = await pollNow(false);
  if (epoch !== scopeEpoch || query !== searchQuery) return;
  historyLoading = false;
  if (!result.ok) historyLimit = previous;
  renderAll(false);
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
  btn.title = `对话历史跳转（已加载 ${entries.length} 轮）`;
  btn.setAttribute('aria-expanded', String(turnJumpOpen));
  if (!turnJumpOpen) {
    pop.hidden = true;
    return;
  }
  pop.hidden = false;
  const nextHtml = historyPageButton() + entries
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
  // Internal multi-turn sessions already render from state.tasks directly; only external sessions need get_session_history.
  const needFetch = Boolean(task.external);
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
  if (level) return level;
  if (state && activeExecutor() === 'opencode' && !automaticTurn() && state.settings.opencodePolicy === 'inherit') {
    const variant = openCodeDefaults(state.settings).variant;
    if (variant) return '默认 · ' + variant;
  }
  return '默认';
}

// Mirrors the native bridge. Read-only tasks use plan unless explore was selected.
function openCodeDefaults(settings: GlobalDefaults, readOnly = hasReadOnlyMode(getSelectedTask())) {
  const status = state!.executors.opencode;
  const agent = readOnly ? (settings.opencodeAgent === 'explore' ? 'explore' : 'plan')
    : settings.opencodeAgent || status.defaultAgent || 'build';
  const declared = state!.opencodeCapabilities.agents.find(a => a.id === agent);
  return { agent, model: declared?.model || status.defaultModel || '', variant: declared?.model ? declared.variant : undefined };
}

function currentModelId(exec: Executor): string {
  if (!state) return '';
  const bound = automaticTurn();
  if (bound?.executor === exec) return bound.model;
  const st = state.settings;
  const custom = exec === 'codex'
    ? st.codexPolicy === 'custom' && st.codexModel
    : st.opencodePolicy === 'custom' && st.opencodeModel;
  return custom || (exec === 'opencode' ? openCodeDefaults(st).model : state.executors.codex.defaultModel || '');
}

// Composer settings can be changed while a turn is running. Never substitute
// them for the model reported by that turn.
function modelName(executor: Executor | '', id: string): string {
  return executor === 'opencode' ? id.slice(id.indexOf('/') + 1) : id;
}

function taskModelLabel(task: DispatchRecord): string {
  if (!task.model) return task.status === 'running' ? '模型确认中' : task.status === 'pending' ? '待确认' : '模型未记录';
  return modelName(task.executor,task.model);
}

// A cold or failed inspection cannot prove that a saved provider disappeared.
function openCodeSelectionIssue(settings: GlobalDefaults, readOnly?: boolean): string {
  const status = state?.executors.opencode;
  if (!state?.opencodeModels.length || !status?.available || status.error) return '';
  const inherited = settings.opencodePolicy === 'inherit' ? openCodeDefaults(settings,readOnly) : undefined;
  const id = inherited?.model ?? settings.opencodeModel;
  if (!id) return '';
  const model = state.opencodeModels.find(m => m.id === id);
  if (!model) return `当前 OpenCode 列表中没有「${id}」，请核对供应商并重新选择模型。`;
  const level = settings.opencodeVariant || inherited?.variant;
  if (!level || level === 'default' || model.efforts.includes(level)) return '';
  return settings.opencodeVariant
    ? `当前模型未列出思考强度「${level}」，请用滑块重新选择或移到最左侧恢复默认。`
    : `当前模型不支持 Agent 的默认档位「${level}」，请重新选择模型、Agent 或可用档位。`;
}

function missingPendingOpenCode(task: DispatchRecord): string {
  // A permission request for another directory has its own native catalog.
  if (!state || task.automation || (task.sourceCwd || task.workdir) !== state.activeCwd) return '';
  return openCodeSelectionIssue(state.settings, task.mode === 'read-only');
}

function invalidDefaultsDraft(): string {
  const patch = defaultsDraft?.patch;
  return state?.conversationId === '_global' && patch && ('opencodeModel' in patch || 'opencodePolicy' in patch || 'opencodeAgent' in patch || 'opencodeVariant' in patch)
    ? openCodeSelectionIssue(state.settings) : '';
}

function currentModelEfforts(exec: Executor): string[] | undefined {
  if (!state) return;
  const models = exec === 'codex' ? state.codexModels : state.opencodeModels;
  const chosenId = currentModelId(exec);
  // A partial catalog may contain a different model's capabilities.
  const model = chosenId ? models.find(m => m.id === chosenId) : models.find(m => m.isDefault);
  return model?.efforts;
}

function applyInlineEmphasis(escaped: string): string {
  let html = escaped;
  html = html.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  html = html.replace(/~~([^~]+)~~/g, '<del>$1</del>');
  html = html.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');
  return html;
}

function formatInlineMd(raw: string): string {
  const placeholders: string[] = [];
  // Strip any NUL bytes from input so placeholder sentinels can never collide with user text.
  let html = esc(raw.replace(/\u0000/g, '')).replace(/`([^`]+)`/g, (_m, inner: string) => {
    const idx = placeholders.push(`<code>${inner}</code>`) - 1;
    return `\u0000PH${idx}\u0000`;
  });
  // Protect Markdown links with placeholders BEFORE emphasis regexes so URLs containing '*' or '~~' never corrupt HTML attributes!
  html = html.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, label: string, url: string) => {
    const formattedLabel = applyInlineEmphasis(label);
    const idx = placeholders.push(`<span class="md-link" title="${url}">${formattedLabel}</span>`) - 1;
    return `\u0000PH${idx}\u0000`;
  });
  html = applyInlineEmphasis(html);
  return html.replace(/\u0000PH(\d+)\u0000/g, (_m, i: string) => placeholders[Number(i)] || '');
}

const MD_LANG_ALIASES: Record<string, string> = {
  ts: 'typescript', tsx: 'typescript', typescript: 'typescript',
  js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript', javascript: 'javascript',
  py: 'python', python: 'python',
  json: 'json', jsonc: 'json',
  css: 'css', scss: 'css', less: 'css',
  html: 'xml', htm: 'xml', xml: 'xml', svg: 'xml', vue: 'xml', svelte: 'xml',
  sh: 'bash', bash: 'bash', shell: 'bash', zsh: 'bash',
  go: 'go', golang: 'go',
  rs: 'rust', rust: 'rust',
  sql: 'sql',
  yml: 'yaml', yaml: 'yaml',
  md: 'markdown', markdown: 'markdown',
};

function renderFencedCodeBlock(rawLang: string, code: string): string {
  const cleanLang = rawLang.trim().toLowerCase();
  const hlLang = MD_LANG_ALIASES[cleanLang] || '';
  let highlighted = '';
  if (hlLang && code.length > 0 && code.length <= 12_000) {
    try {
      highlighted = hljs.highlight(code, { language: hlLang, ignoreIllegals: true }).value;
    } catch {
      highlighted = esc(code);
    }
  } else {
    highlighted = esc(code);
  }
  const langTag = cleanLang || 'text';
  return `<div class="md-code-block"><div class="md-code-head"><span class="md-code-lang">${esc(langTag)}</span><button type="button" class="md-code-copy" data-copy-code="1">复制</button></div><pre><code>${highlighted}</code></pre></div>`;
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
  const rawParts = text.split(/(```[\s\S]*?```)/g);
  // Handle an unclosed trailing fenced code block cleanly during streaming so lines don't thrash as headings/lists.
  const parts: string[] = [];
  for (let idx = 0; idx < rawParts.length; idx++) {
    const p = rawParts[idx];
    if (idx === rawParts.length - 1 && !(p.startsWith('```') && p.endsWith('```') && p.length >= 6)) {
      const openMatch = p.match(/(^|\n)```([^\n]*)\n([\s\S]*)$/);
      if (openMatch && openMatch.index !== undefined) {
        const before = p.slice(0, openMatch.index + (openMatch[1] ? openMatch[1].length : 0));
        if (before) parts.push(before);
        parts.push(`\`\`\`${openMatch[2]}\n${openMatch[3]}\`\`\``);
        continue;
      }
    }
    parts.push(p);
  }
  for (const part of parts) {
    if (part.startsWith('```') && part.endsWith('```') && part.length >= 6) {
      const body = part.slice(3, -3);
      const nlIdx = body.indexOf('\n');
      const rawLang = nlIdx >= 0 ? body.slice(0, nlIdx).trim() : '';
      const code = nlIdx >= 0 ? body.slice(nlIdx + 1) : body;
      blocks.push(renderFencedCodeBlock(/^[a-zA-Z0-9_+#.-]{0,24}$/.test(rawLang) ? rawLang : '', code));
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
        // Horizontal rule
        if (/^\s*(?:---+|___+|\*\*\*+)\s*$/.test(line)) {
          out.push('<hr class="md-hr" />');
          continue;
        }
        // Blockquote
        if (/^>\s?/.test(line)) {
          const qLines: string[] = [];
          while (i < rawLines.length && /^>\s?/.test(rawLines[i])) {
            qLines.push(formatInlineMd(rawLines[i].replace(/^>\s?/, '')));
            i++;
          }
          i -= 1;
          out.push(`<blockquote class="md-quote">${qLines.join('<br/>')}</blockquote>`);
          continue;
        }
        // Ordered list item
        const olMatch = line.match(/^\s*(\d+)\.\s+(.*)$/);
        if (olMatch) {
          out.push(`<div class="md-ol-row"><span class="md-ol-num">${esc(olMatch[1])}.</span><span>${formatInlineMd(olMatch[2])}</span></div>`);
          continue;
        }
        const html = formatInlineMd(line);
        if (/^###\s+/.test(line)) out.push(`<h4 style="margin:10px 0 4px">${html.replace(/^###\s+/, '')}</h4>`);
        else if (/^##\s+/.test(line)) out.push(`<h3 style="margin:12px 0 6px">${html.replace(/^##\s+/, '')}</h3>`);
        else if (/^#\s+/.test(line)) out.push(`<h3 style="margin:12px 0 6px">${html.replace(/^#\s+/, '')}</h3>`);
        else if (/^\s*[-*]\s+/.test(line)) out.push(`<div style="padding-left:12px">• ${formatInlineMd(line.replace(/^\s*[-*]\s+/, ''))}</div>`);
        else if (html) out.push(`<p style="margin:4px 0">${html}</p>`);
      }
      blocks.push(out.join(''));
    }
  }
  return blocks.join('');
}

let uiSessionToken = '';
let uiHandshakeError = '';
let uiHandshakePromise: Promise<string> | null = null;

async function ensureUiToken(force = false): Promise<string> {
  if (uiSessionToken && !force) return uiSessionToken;
  if (force) uiSessionToken = '';
  if (!uiHandshakePromise) {
    uiHandshakePromise = (async () => {
      try {
        const res = await app.callServerTool({ name: 'ui_handshake', arguments: {} });
        const sc = (res as unknown as { structuredContent?: { uiToken?: string; serverVersion?: string } })?.structuredContent;
        if (res.isError || !sc?.uiToken?.trim()) throw new Error('未收到监管器面板授权。');
        if (sc.serverVersion !== PLUGIN_VERSION) {
          throw new Error(`面板 v${PLUGIN_VERSION} 与正在运行的服务（${sc.serverVersion || '旧版'}）不匹配。请在反重力插件管理中重载 Agent监管器，再重新打开面板。`);
        }
        uiSessionToken = sc.uiToken.trim();
        uiHandshakeError = '';
        $('#btn-refresh').title = `刷新模型与额度 · 已连接服务 v${sc.serverVersion}`;
      } catch (error) {
        uiHandshakeError = error instanceof Error ? error.message : '面板握手失败，请刷新。';
        showActionError(uiHandshakeError, 0);
      } finally {
        uiHandshakePromise = null;
      }
      return uiSessionToken;
    })();
  }
  return uiHandshakePromise;
}

async function callTool<T = Record<string, unknown>>(
  name: string,
  args: Record<string, unknown> = {},
  guard?: () => void,
): Promise<{ ok: boolean; data?: T; error?: string }> {
  // Bind before awaiting the handshake. A token refresh must not retarget
  // a pending action to a new task with the same caller-supplied ID.
  if (name !== 'open_supervisor' && !args.expected_instance_id && state) {
    const id = args.parent_dispatch_id || args.dispatch_id ||
      (args.question_id && state.pendingQuestions.find(q => q.questionId === args.question_id)?.dispatchId);
    const task = id ? state.tasks.find(t => t.dispatchId === id) : undefined;
    if (task?.instanceId) args = { ...args, expected_instance_id:task.instanceId };
  }
  const invokeOnce = async () => {
    if (!uiSessionToken && name !== 'ui_handshake') {
      if (!await ensureUiToken()) throw new Error(uiHandshakeError || '无法确认服务版本，请重载监管器。');
    }
    guard?.();
    const wireArgs = uiSessionToken ? { ...args, _ui_token: uiSessionToken } : args;
    const res = await app.callServerTool({ name, arguments: wireArgs });
    const structured = (res as unknown as { structuredContent?: Record<string, unknown> }).structuredContent;
    if (res.isError) {
      const text =
        (structured?.error as string) ||
        (res.content?.find((c) => c.type === 'text') as { text?: string } | undefined)?.text ||
        '操作失败';
      return { ok: false as const, error: text };
    }
    return { ok: true as const, data: structured as T };
  };
  try {
    const first = await invokeOnce();
    // Auto-rehandshake once if the MCP server process restarted and rotated UI_SESSION_TOKEN.
    if (!first.ok && name !== 'ui_handshake' && name !== 'manage_updates' && first.error && first.error.includes('侧边栏面板内触发')) {
      const refreshed = await ensureUiToken(true);
      if (refreshed) return await invokeOnce();
    }
    return first;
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
  prompt?: string;
  dispatchId?: string;
  revision?: number;
  status?: DispatchRecord['status'] | 'missing';
  versions?: TaskStreamVersions;
  events?: DispatchRecord['events'];
  eventDelta?: { ids:string[]; upserts:DispatchRecord['events'] };
  baseRevision?: number;
  textAppend?: { offset:number; text:string };
  planSteps?: DispatchRecord['planSteps'];
  planExplanation?: string;
  nativeSessionId?: string;
  effectiveSandbox?: CodexSandbox;
  effectiveApproval?: CodexApproval;
  reviewStale?: boolean;
  memberQueued?: boolean;
  model?: string;
  effort?: string;
  opencodeAgent?: string;
  finalMessage?: string;
  diffs?: DiffFile[];
  diffWarning?: string;
  contextUsage?: DispatchRecord['contextUsage'];
  tokens?: DispatchRecord['tokens'];
  compactingState?: DispatchRecord['compactingState'];
  compactingError?: string;
  error?: string;
  startedMs?: number | null;
  endedMs?: number | null;
  pendingQuestions?: PendingQuestion[];
}

const TERMINAL_STATUSES = new Set<DispatchRecord['status']>(['completed', 'failed', 'aborted']);

function applyStreamDelta(task: DispatchRecord, d: StreamPayload): boolean {
  // Never let an older out-of-order stream/detail response regress a newer revision or revert a terminal status to running!
  if (typeof d.revision === 'number' && d.revision < task.revision) {
    return false;
  }
  if (TERMINAL_STATUSES.has(task.status) && (d.status === 'running' || d.status === 'pending')) {
    return false;
  }
  const resetStream = () => {
    streamVersionsByTask.delete(task.dispatchId);
    return false;
  };
  if (d.baseRevision !== undefined && d.baseRevision !== task.revision) return resetStream();
  if (d.textAppend && d.textAppend.offset !== task.finalMessage.length) return resetStream();
  if (d.eventDelta) {
    const current = new Map((task.events || []).map(e => [e.id,e]));
    for (const e of d.eventDelta.upserts) current.set(e.id,e);
    if (!d.eventDelta.ids.every(id => current.has(id))) return resetStream();
    d.events = d.eventDelta.ids.map(id => current.get(id)!);
  }
  if (d.textAppend) task.finalMessage += d.textAppend.text;
  if (typeof d.revision === 'number') task.revision = Math.max(task.revision, d.revision);
  if (d.status && d.status !== 'missing') {
    task.status = d.status;
    if (d.status !== 'running' && taskStopping(task)) stoppingTasks.delete(task.dispatchId);
  }
  if (d.events) {
    task.events = d.events;
    task.eventCount = d.events.length;
  }
  if (Array.isArray(d.planSteps)) task.planSteps = d.planSteps;
  if (typeof d.planExplanation === 'string') task.planExplanation = d.planExplanation;
  if (typeof d.nativeSessionId === 'string' && d.nativeSessionId) task.nativeSessionId = d.nativeSessionId;
  if (d.effectiveSandbox !== undefined) task.effectiveSandbox = d.effectiveSandbox;
  if (d.effectiveApproval !== undefined) task.effectiveApproval = d.effectiveApproval;
  if (d.reviewStale !== undefined) task.reviewStale = d.reviewStale;
  if (d.memberQueued !== undefined) task.memberQueued = d.memberQueued;
  if (typeof d.model === 'string') task.model = d.model;
  if (typeof d.effort === 'string') task.effort = d.effort;
  if (typeof d.opencodeAgent === 'string') task.opencodeAgent = d.opencodeAgent;
  if (d.prompt !== undefined) task.prompt = d.prompt;
  if (typeof d.finalMessage === 'string') task.finalMessage = d.finalMessage;
  if (d.diffWarning !== undefined) task.diffWarning = d.diffWarning;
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
  return true;
}

function ensureTaskDetail(task: DispatchRecord | null | undefined, retry = true): void {
  if (!task?.summaryOnly) return;
  const pending = loadingDetails.get(task.dispatchId);
  if (pending && sameTaskInstance(pending,task)) return;
  const cid = pinnedConversationId || state?.conversationId || '';
  const cwd = pinnedCwd || state?.activeCwd || '';
  if (!cid) return;
  const taskId = task.dispatchId;
  const epoch = scopeEpoch;
  let stale = false;
  loadingDetails.set(taskId,task);
  void callTool<StreamPayload>('stream_task', {
    dispatch_id: taskId,
    last_revision: 0,
    conversation_id: cid,
    cwd: cwd || undefined,
  })
    .then((res) => {
      if (epoch !== scopeEpoch || (pinnedConversationId || state?.conversationId || '') !== cid) return;
      const live = state?.tasks.find(t => t.dispatchId === taskId);
      if (!live || !sameTaskInstance(task, live)) return;
      if (!res.ok) {
        if (res.error?.includes('已删除或替换')) void pollNow(false);
        showActionError(`加载任务详情失败：${res.error || '请稍后重试'}`);
        return;
      }
      if (!res.data || res.data.status === 'missing') return;
      const applied = applyStreamDelta(live, res.data);
      stale = !applied && !!live.summaryOnly;
      if (applied && res.data.versions) streamVersionsByTask.set(taskId, res.data.versions);
      if (applied && getSelectedTask()?.dispatchId === taskId && activeTab !== 'native') renderAll(false);
    })
    .finally(() => {
      if (loadingDetails.get(taskId) !== task) return;
      loadingDetails.delete(taskId);
      if (stale && retry && epoch === scopeEpoch) {
        const selected = getSelectedTask();
        if (selected && sameTaskInstance(task, selected)) ensureTaskDetail(selected, false);
      }
    });
}

function buildSettingsPayload(job: SettingsJob, patch: Partial<GlobalDefaults>) {
  const changes = Object.fromEntries(Object.entries(patch).map(([key, value]) =>
    [key.replace(/[A-Z]/g, c => '_' + c.toLowerCase()), value]));
  return {
    conversation_id: job.cid,
    scope: job.scope,
    settings_revision: job.base.updatedMs,
    base_values: Object.fromEntries(relatedSettings(patch).map(k => [k, job.base[k]])),
    ...changes,
  };
}

function hasPendingChatSettingsSave(): boolean {
  return Boolean(state && settingsQueue.has(state.conversationId));
}

async function drainSettingsQueue(): Promise<void> {
  while (settingsQueue.size) {
    const [key, job] = settingsQueue.entries().next().value!;
    // Edits made while the request is pending go into a separate patch.
    const patch = job.patch;
    job.patch = {};
    const payload = buildSettingsPayload(job, patch);
    for (let attempt = 0; attempt < 3; attempt++) {
      const res = await callTool<Pick<SupervisorSnapshot,'settings'|'globalDefaults'|'inheritsGlobalDefaults'>>('save_settings', payload);
      const saved = res.data?.settings;
      const defaults = res.data?.globalDefaults;
      const current = state?.conversationId === job.cid;
      if (res.ok && saved?.conversationId === job.cid && Number.isSafeInteger(saved.updatedMs) &&
          (job.scope !== 'global' || Number.isSafeInteger(defaults?.updatedMs))) {
        const result = job.scope === 'global' ? defaults : saved;
        const pending = Object.keys(job.patch).length > 0;
        if (!pending) settingsQueue.delete(key);
        else if (result) {
          // Only rebase the fields this request changed. An intervening
          // edit to a different pending field must still trigger a conflict.
          const expected = {...job.base, ...patch};
          const unchanged = relatedSettings(job.patch).every(k => expected[k] === result[k]);
          job.base = unchanged ? {...result} : expected;
        }
        failedSettings.delete(key);
        savedSettingsVersion++;
        if (state && defaults && !settingsQueue.has('_global')) state.globalDefaults = defaults;
        // A global save can finish after the panel binds to a new chat.
        // Only a chat still using the defaults follows that acknowledgement.
        const inherited = job.scope === 'global' && state?.inheritsGlobalDefaults;
        if (state && (current || inherited || state.conversationId === '_global') && !hasPendingChatSettingsSave()) {
          if (current) {
            state.settings = { ...saved, ...pendingEffort };
            state.inheritsGlobalDefaults = res.data?.inheritsGlobalDefaults ?? state.inheritsGlobalDefaults;
          } else if (inherited && defaults && !pending && defaults.updatedMs >= state.settings.updatedMs) {
            state.settings = { ...defaults, conversationId: state.conversationId, ...pendingEffort };
          }
          if (current && !failedSettings.has(job.cid)) clearActionError();
          refreshDefaultsDraft();
          renderAll(false);
        }
        break;
      }
      const message = res.error || '服务未确认配置版本';
      if (attempt < 2 && !message.includes('配置冲突')) {
        if (current) showActionError(`配置保存失败：${message}（正在自动重试 ${attempt + 1}/2…）`);
        await new Promise((resolve) => window.setTimeout(resolve, 300 * (attempt + 1)));
      } else {
        settingsQueue.delete(key);
        failedSettings.add(key);
        if (state && (current || key === '_global')) {
          // A modal backdrop would otherwise obscure the save error.
          if ($<HTMLDialogElement>('#native-permissions').open &&
              ('codexSandbox' in patch || 'codexApproval' in patch)) closePopover();
          showActionError(`配置保存失败：${message}。请重新选择并保存设置。`, 0);
          if (state.conversationId === '_global') {
            if (state.globalDefaults.updatedMs === job.base.updatedMs) state.globalDefaults = job.base;
            refreshDefaultsDraft();
            renderAll();
          }
          state.fingerprint = '';
          void pollNow(false);
        }
        break;
      }
    }
  }
}

async function flushSettingsSaves(): Promise<void> {
  if (settingsSaveTimer !== null) {
    clearTimeout(settingsSaveTimer);
    settingsSaveTimer = null;
  }
  while (settingsQueue.size || settingsSaveInFlight) {
    settingsSaveInFlight ??= drainSettingsQueue().finally(() => { settingsSaveInFlight = null; });
    await settingsSaveInFlight;
  }
}

function persistDebouncedEffort(): void {
  if (!state || effortSaveTimer === null) return;
  clearTimeout(effortSaveTimer);
  effortSaveTimer = null;
  const patch = pendingEffort;
  pendingEffort = undefined;
  if (patch) applySettingsOptimistic(patch, 'chat');
}

// Never dispatch with a stale server-side sandbox, agent, or workspace policy.
async function confirmedDispatchSettings(epoch: number): Promise<ChatSettings | null> {
  if (!state || epoch !== scopeEpoch) return null;
  persistDebouncedEffort();
  const version = settingsEditVersion;
  // Bind this send to the save it is waiting for. A historical failure must
  // not block later sends or chats with their own settings.
  const waitingForDefaults = state.inheritsGlobalDefaults !== false && settingsQueue.has('_global');
  const {updatedMs, conversationId, ...expected} = state.settings;
  await flushSettingsSaves();
  if (!state || epoch !== scopeEpoch) return null;
  if (waitingForDefaults && failedSettings.has('_global')) {
    showActionError('全局默认设置未保存，已暂停派单。请核对当前对话的权限和模型后再发送。', 0);
    return null;
  }
  if (failedSettings.has(state.conversationId)) {
    showActionError('配置未保存，已阻止派单。请重新选择权限或其他设置并保存后再试。', 0);
    return null;
  }
  // A field merged from a second panel may change the chosen workspace,
  // executor or permissions. A send in progress must not silently adopt it.
  const saved = state.settings;
  if (version !== settingsEditVersion || effortSaveTimer !== null || hasPendingChatSettingsSave() ||
      (Object.keys(expected) as (keyof GlobalDefaults)[]).some(k => saved[k] !== expected[k])) {
    showActionError('提交期间设置发生变化，请核对配置后重新发送。');
    return null;
  }
  return { ...state.settings };
}

function refreshDefaultsDraft(): void {
  if (state?.conversationId !== '_global') return;
  const defaults = state.globalDefaults;
  const draft = defaultsDraft;
  if (draft && relatedSettings(draft.patch).some(k => draft.base[k] !== defaults[k])) {
    defaultsDraft = null;
    closePopover();
    showActionError('其他窗口已更改相同的默认设置，已加载最新值，请重新选择。');
  }
  state.settings = { ...defaults, conversationId: '_global', ...defaultsDraft?.patch };
}

function editDefaults(patch: Partial<GlobalDefaults>): void {
  if (state?.conversationId !== '_global') return;
  const base = state.globalDefaults;
  const changes = { ...defaultsDraft?.patch, ...patch };
  for (const key of Object.keys(changes) as (keyof GlobalDefaults)[]) {
    if (changes[key] === base[key]) delete changes[key];
  }
  defaultsDraft = Object.keys(changes).length ? { base, patch: changes } : null;
  refreshDefaultsDraft();
  renderHeaderAndBar();
  renderComposerControls();
}

function applySettingsOptimistic(
  patch: Partial<Omit<ChatSettings, 'conversationId' | 'updatedMs'>>,
  scope: 'chat' | 'global' = 'chat',
  _notice?: string,
): void {
  if (!state) return;
  // Never mutate or persist chat settings against a mismatched conversation snapshot mid-switch!
  if (scope === 'chat' && pinnedConversationId && state.conversationId && state.conversationId !== pinnedConversationId) {
    return;
  }
  if (effortSaveTimer !== null) persistDebouncedEffort();
  if (scope === 'chat' && state.conversationId === '_global') {
    editDefaults(patch);
    return;
  }
  const targetCid = state.conversationId;
  const key = scope === 'chat' ? targetCid : '_global';
  const base = scope === 'chat' ? state.settings : state.globalDefaults;
  const editingDraft = currentDraft && draftTargetMatches(currentDraft, getSelectedTask()) &&
    currentDraft.target.policy === draftPolicy() && !currentDraft.job;
  const job: SettingsJob = settingsQueue.get(key) ?? {
    cid:targetCid, scope, base:{...base}, patch:{},
  };
  Object.assign(job.patch, patch);
  settingsQueue.set(key, job);
  settingsEditVersion++;
  if (scope === 'chat') {
    state.settings = { ...state.settings, ...patch };
    if (editingDraft && currentDraft) {
      currentDraft.target.policy = draftPolicy();
      if (currentDraft.target.exec === 'opencode' && ('opencodeModel' in patch || 'opencodePolicy' in patch || 'opencodeAgent' in patch)) {
        currentDraft.target.openCodeModel = currentModelId('opencode');
      }
    }
  } else {
    state.globalDefaults = { ...state.globalDefaults, ...(patch as Partial<GlobalDefaults>) };
    if (targetCid === '_global') {
      state.settings = { ...state.settings, ...patch };
    }
  }

  renderHeaderAndBar();
  renderComposerControls();
  if (openPopover !== 'none') renderPopover();
  if (activeTab === 'native') renderNativeTab($('#pane-inner'));

  if (settingsSaveTimer !== null) clearTimeout(settingsSaveTimer);
  settingsSaveTimer = window.setTimeout(() => {
    settingsSaveTimer = null;
    void flushSettingsSaves();
  }, 30);
}

async function openFileInAntigravity(workdir: string, relPath: string): Promise<void> {
  if (!workdir || !relPath) return;
  const epoch = scopeEpoch;
  // Prevent untrusted diff paths from escaping the task's workdir via absolute paths, drive letters, or '..' segments.
  if (
    !relPath ||
    relPath.startsWith('/') ||
    relPath.startsWith('\\') ||
    /^[A-Za-z]:/.test(relPath) ||
    /[\x00-\x1f\x7f]/.test(relPath) ||
    relPath.split(/[\\/]+/).some((seg) => seg === '..')
  ) {
    showActionError(`已拒绝打开工作区外的非法路径：${relPath}`);
    return;
  }
  const cleanRel = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const full = `${workdir.replace(/\/+$/, '')}/${cleanRel}`;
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
    if (epoch === scopeEpoch && res?.isError) showActionError(`当前视图不支持直接打开文件预览：${full}`);
  } catch {
    if (epoch === scopeEpoch) showActionError(`无法自动打开文件预览，请手动查看：${full}`);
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
// Collaboration is a peer of the two personal views. It never establishes
// a destination for chat, attachments or per-turn destructive actions.
function inOverview(): boolean {
  return activeTab === 'groups' || activeTab === 'changes' || activeTab === 'stats';
}

function needsAttention(group: BatchView): boolean {
  return ['awaiting','queued','running','stopping'].includes(group.status) ||
    (!group.stopped && (group.status!=='aborted'||group.stopped===false) && group.tasks.some(t => t.reviewStale || t.resultStale));
}

function memberOf(task: DispatchRecord | null) {
  if (!task?.instanceId || !task.batchId) return;
  const group = state?.batches?.find(g => g.batchId === task.batchId);
  if (!group) return;
  const index = group.tasks.findIndex(t => t.config.executor === task.executor &&
    (t.instanceId === task.instanceId && t.dispatchId === task.dispatchId ||
      task.batchMemberId && t.id === task.batchMemberId && task.createdMs >= group.createdMs));
  if (index < 0) return;
  return { group, index, member:group.tasks[index] };
}

function recordFor(item: BatchTaskView, group: BatchView): DispatchRecord | undefined {
  return item.instanceId ? state?.tasks.find(t => t.dispatchId === item.dispatchId &&
    t.instanceId === item.instanceId && t.executor === item.config.executor && t.batchId === group.batchId &&
    (!t.batchMemberId || t.batchMemberId === item.id)) : undefined;
}
const memberNumber = (n: number) => String(n+1).padStart(2,'0');
function accessTag(item: DispatchRecord | BatchTaskView, actual?: DispatchRecord) {
  const access = taskAccess(item, actual);
  return `<span class="batch-access ${access.tone}" title="${esc(access.detail)}">${esc(access.label)}</span>`;
}

function sourceOfReview(task: DispatchRecord) {
  const target = task.reviewTarget;
  if (!target || task.reviewStale) return;
  const current = memberOf(task);
  if (current?.member.reviewStale) return;
  return current?.group.tasks.find(item => item.id===target.memberId &&
    item.dispatchId===target.dispatchId && item.instanceId===target.instanceId);
}

function reviewOrigin(task: DispatchRecord) {
  const target = task.reviewTarget;
  if (!target) return '';
  const name = memberOf(task)?.group.tasks.find(item=>item.id===target.memberId)?.title || target.memberId;
  const button=sourceOfReview(task)
    ? `<button type="button" class="btn sm subtle" data-review-source="${esc(target.instanceId)}">查看该轮 Diff</button>` : '';
  return `<div class="review-origin"><span>审查对象 · ${esc(name)} · 第 ${esc(target.turn)} 轮</span>${button}</div>`;
}

function memberStatus(item: BatchTaskView, actual?:DispatchRecord) {
  if (item.stopping) return '停止中';
  if (item.reviewStale) return '需复审';
  if (item.resultStale && item.status==='completed') return '待更新';
  if (actual?.memberQueued) return '排队中';
  if (actual && state?.pendingQuestions.some(q => q.dispatchId === actual.dispatchId && q.status === 'open')) return '待答复';
  return {awaiting:'待确认',queued:'排队中',starting:'启动中',pending:'待确认',running:'运行中',
    completed:'已完成',failed:'失败',aborted:'已停止',blocked:'依赖受阻'}[item.status];
}

function closeMemberMenu() {
  $('#member-menu').hidden=true;
  const menu=$('#member-menu');
  if(menu.childNodes.length)menu.replaceChildren();
  delete menu.dataset.signature;
  delete menu.dataset.batch;
  $('#btn-member-switch').setAttribute('aria-expanded','false');
}

function renderMemberMenu(): void {
  const current=memberOf(getSelectedTask());
  const menu=$('#member-menu');
  $('#member-bar').hidden=!current;
  if(!current) {
    closeMemberMenu();
    return;
  }
  const {group,member,index}=current;
  $('#member-label').textContent=memberNumber(index)+' '+(member.title || member.id);
  $('#member-pos').textContent=(index+1)+' / '+group.tasks.length;
  $('#btn-member-switch').title=group.title+' · 切换本组成员';
  if(menu.hidden)return;
  const markup=group.tasks.map((item,i)=>{
    const record=recordFor(item,group);
    const canOpen=!!item.instanceId && !['awaiting','blocked'].includes(item.status);
    const model=record?.model || item.config.model || '等待模型回报';
    return `<button type="button" class="task-picker-opt${index===i?' active':''}" data-member-index="${i}" ${canOpen?'':'disabled'}
      aria-current="${index===i}" title="${esc(canOpen?model:'成员尚未启动，可返回协作查看详情')}">
      <span class="task-picker-opt-body">
        <span class="task-picker-opt-title">${memberNumber(i)}　${esc(item.title||item.id)}</span>
        <span class="task-picker-opt-meta">${item.config.executor==='codex'?'Codex':'OpenCode'} · ${esc(model)} · ${memberStatus(item,record)}</span>
      </span>${accessTag(item,record)}</button>`;
  }).join('');
  if(menu.dataset.batch===group.batchId && menu.dataset.signature===markup)return;
  menu.dataset.batch=group.batchId;
  menu.dataset.signature=markup;
  const scroll=menu.scrollTop;
  menu.innerHTML=markup;
  menu.scrollTop=scroll;
  menu.querySelectorAll<HTMLButtonElement>('[data-member-index]').forEach((button,i)=>{
    button.onclick=()=>{
      if(menu.hidden || !button.isConnected)return;
      closeMemberMenu();
      void enterMember(group.tasks[i]);
    };
  });
}

function rememberMemberScroll() {
  const task=getSelectedTask();
  if(activeTab!=='tasks' || !task?.instanceId || !task.batchId)return;
  const key=task.instanceId;
  if(pendingScroll===key && task.summaryOnly)return;
  memberScroll.delete(key);
  memberScroll.set(key,$('#pane-main').scrollTop);
  if(memberScroll.size>64)memberScroll.delete(memberScroll.keys().next().value!);
}

function prepareViewSwitch() {
  // A late history fetch for the outgoing member must not take focus back.
  batchReceiptVersion++;
  pendingMember=undefined;
  closeMemberMenu();
  closePopover();
  closeTaskPicker();
  closeTurnJump();
  rememberMemberScroll();
  pendingScroll=undefined;
  if(!inOverview()){
    persistDebouncedEffort();
    if(state?.conversationId!=='_global')parkDraft();
  }
  ++diffRequestVersion;
  workspaceDiff=null;
  diffFilter='';
}

function enterOverview(groupId?:string) {
  if(!state?.batches?.length)return;
  prepareViewSwitch();
  setActiveTab('groups');
  renderAll();
  if(groupId)automationPanel.focusGroup(groupId);
  else $('#pane-main').scrollTop=0;
}

async function enterMember(item:BatchTaskView, tab:'tasks'|'diff'='tasks') {
  const group=state?.batches?.find(g=>g.tasks.some(t=>t.dispatchId===item.dispatchId && t.instanceId===item.instanceId));
  if(!state || !group || !item.instanceId)return;
  const target={ groupId:group.batchId, created:group.createdMs, id:item.id, dispatchId:item.dispatchId,
    instance:item.instanceId, executor:item.config.executor };
  pendingMember=target;
  // Ask for one pinned result. Loading all earlier history to find a member
  // would force unrelated prompts and patches into the panel.
  if(!recordFor(item,group)){
    state.fingerprint='';
    await pollNow(false);
  }
  if(pendingMember!==target || panelClosed || !state)return;
  pendingMember=undefined;
  const current=state.batches?.find(g=>g.batchId===target.groupId && g.createdMs===target.created)
    ?.tasks.find(t=>t.id===target.id && t.instanceId===target.instance &&
      t.dispatchId===target.dispatchId && t.config.executor===target.executor);
  const task=current && recordFor(current,group);
  if(!task?.executor) {
    showActionError('成员已变化或记录已清理，请刷新后选择当前轮次。');
    return;
  }
  prepareViewSwitch();
  if(searchQuery){
    searchQuery='';
    $<HTMLInputElement>('#side-search').value='';
    historyLimit=HISTORY_PAGE_SIZE;
    historyLoading=false;
    state.fingerprint='';
  }
  focusedExecutor=task.executor;
  setSelectedId(task.dispatchId,task.executor);
  ocCommandTarget='';
  setActiveTab(tab);
  renderAll();
  const position=tab==='tasks'?memberScroll.get(target.instance) || 0:0;
  $('#pane-main').scrollTop=position;
  if(task.summaryOnly && position)pendingScroll=target.instance;
  if(tab==='tasks')$('#btn-member-switch').focus({preventScroll:true});
  void pollNow(false);
}

// Group views render lightweight summaries only. Patches and native history
// are fetched on demand after the user enters the exact member.
function renderCollaborationSummary(container:HTMLElement) {
  if(!state)return;
  const stats=activeTab==='stats';
  // Bound the index to members in the visible slice, not the full history.
  const linked=new Set(state.batches.flatMap(group=>group.tasks.map(t=>t.instanceId)));
  const found=new Map<string,DispatchRecord>();
  for(const t of state.tasks) if(t.instanceId && linked.has(t.instanceId))found.set(t.instanceId,t);
  const markup=state.batches.map(group=>{
    const rows=group.tasks.map((item,i)=>{
      const hit=item.instanceId && found.get(item.instanceId);
      const record=hit && hit.batchId===group.batchId && hit.dispatchId===item.dispatchId &&
        hit.executor===item.config.executor ? hit : undefined;
      const count=taskDiffCount(record || null);
      const when=record?.startedMs && record.endedMs ? ' · 本轮 '+fmtDuration(Math.max(0,record.endedMs-record.startedMs)) : '';
      const workspace=record?.workspaceKind || item.workspaceKind;
      const origin=workspace==='worktree'?'独立工作树':workspace==='discarded'?'工作树已清理':workspace?'原地目录':'尚未启动';
      const tag=stats ? (item.instanceId?item.turnCount || 1:0)+' 轮 · '+fmtTokens(item.tokens)+' tokens'+when :
        item.reviewOf?'审查 '+(group.tasks.find(t=>t.id===item.reviewOf)?.title || item.reviewOf)+' · '+(item.reviewStale?'需要复审':item.reviewTurn?'第 '+item.reviewTurn+' 轮':'等待交接'):
        origin+(record?' · '+count+' 个文件改动':'');
      return `<div class="collab-row"><div><strong>${memberNumber(i)}　${esc(item.title||item.id)}</strong>${accessTag(item,record)}
        <small>${item.config.executor==='codex'?'Codex':'OpenCode'} · ${memberStatus(item,record)} · ${esc(record?.model || item.config.model || '模型未回报')}</small>
        <small${stats ? ` title="${esc(exactTokens(item.tokens ?? 0))}"` : ''}>${esc(tag)}</small></div>
        ${item.instanceId ? `<button type="button" class="btn sm subtle" data-collab-task="${esc(item.instanceId)}">${stats || item.reviewOf?'进入对话':'查看 Diff'}</button>`:''}</div>`;
    }).join('');
    return `<section class="card collab-section"><h3>${esc(group.title)}</h3>
      <div class="collab-summary" title="${esc(exactTokens(group.totalTokens))}">${group.tasks.filter(t=>t.status==='completed' && !t.reviewStale && !t.resultStale).length} / ${group.tasks.length} 完成 · ${fmtTokens(group.totalTokens)} tokens</div>${rows}</section>`;
  }).join('');
  if(summaryMarkup===markup)return;
  summaryMarkup=markup;
  container.innerHTML=markup;
  container.querySelectorAll<HTMLButtonElement>('[data-collab-task]').forEach(button=>{
    button.onclick=()=>{
      if(!button.isConnected || !inOverview())return;
      const item=state?.batches.flatMap(b=>b.tasks).find(t=>t.instanceId===button.dataset.collabTask);
      if(item)void enterMember(item,stats || item.reviewOf?'tasks':'diff');
    };
  });
}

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
  const task = getSelectedTask(exec);
  const overview = inOverview();
  const batches = state.batches || [];
  const active = batches.filter(needsAttention);
  const member = memberOf(task);
  const showGroups = overview || !!member || active.length>0;
  const total = (active.length ? active : member ? [member.group] : batches).reduce((n,g)=>n+g.tasks.length,0);
  $('#exec-switch').dataset.active = overview ? 'collab' : exec;
  $('#exec-switch').classList.toggle('with-groups',showGroups);
  $('#btn-exec-collab').hidden=!showGroups;
  $('#cnt-collab').hidden=!total;
  $('#cnt-collab').textContent=String(total);
  for (const name of ['codex','opencode','collab']) {
    const selected = overview ? name==='collab' : name===exec;
    const button=$('#btn-exec-'+name);
    button.setAttribute('aria-pressed',String(selected));
    button.classList.toggle('active',selected);
  }
  $('#personal-tabs').hidden=overview;
  $('#collab-tabs').hidden=!overview;
  $('#task-sidebar').hidden=$('#btn-sidebar-toggle').hidden=$('#btn-workspace').hidden=overview;
  $('#btn-quota').hidden=overview;
  $('#session-batches').hidden=!batches.length || overview;
  const awaiting=active.filter(g=>g.status==='awaiting').length;
  const stale=active.filter(g=>g.tasks.some(t=>t.reviewStale)).length;
  const badge=$('#badge-groups');
  const outdated=active.filter(g=>g.tasks.some(t=>t.resultStale)).length;
  badge.hidden=!awaiting && !stale && !outdated;
  badge.textContent=awaiting?awaiting+' 待确认':stale?stale+' 需复审':outdated+' 待更新';
  renderMemberMenu();
  if(overview) {
    renderCurrentConversation();
    renderTurnJumpButtonAndPopover();
    return;
  }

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
  qBtn.title = `查看实时额度与用量统计 · ${qText}`;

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

  const pendingCnt = state.tasks.filter(t => t.status === 'pending' && !t.memberQueued).length;
  const runningCnt = state.tasks.filter(t => t.executor === exec && t.status === 'running').length;
  $('#tab-tasks-label').textContent = '进度';
  $('#tab-tasks').title = '查看任务进度';
  $('#badge-tasks').textContent = runningCnt ? `${runningCnt} 运行` :
    pendingCnt ? `${pendingCnt} 待确认` : String(exec==='codex' ? cxCount : ocCount);
  const diffs = task ? task.diffs || [] : workspaceDiff?.dispatchId ? [] : workspaceDiff?.files || [];
  const diffCount = task ? taskDiffCount(task) : diffs.length;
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
  renderCurrentConversation();
  renderTurnJumpButtonAndPopover();
}

function renderCurrentConversation(): void {
  const title = state?.conversationTitle || '当前反重力对话';
  $('#conv-bind-label').textContent = title;
  $('#conv-current').title = state?.activeCwd ? title + '\n' + state.activeCwd : title;
}

function paintEffortSlider(animatePop = false): void {
  const wrap = $('#effort-slider-wrap');
  const track = $('#effort-track');
  const ticksEl = $('#effort-ticks');
  const readout = $('#effort-readout');

  const count = sliderStops.length;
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
  readout.title = label;
  if (readout.textContent !== label) {
    readout.textContent = label;
    if (animatePop) {
      readout.classList.remove('pop');
      void readout.offsetWidth;
      readout.classList.add('pop');
    }
  }
}

function isResumableTask(task: DispatchRecord | null | undefined): boolean {
  return Boolean(
    task && !task.external && task.workspaceKind !== 'discarded' && task.status !== 'pending' && (task.status === 'running' || Boolean(task.nativeSessionId)),
  );
}

function groupConfiguration(task: DispatchRecord | null) {
  return task?.automation?.single ? undefined : task?.automation;
}

function automaticTurn(task = getSelectedTask()) {
  return composerMode === 'auto' && (task?.memberQueued || isResumableTask(task)) ? groupConfiguration(task) : undefined;
}

function hasReadOnlyMode(task: DispatchRecord | null): boolean {
  return composerMode === 'new-readonly' ||
    (composerMode === 'auto' && task?.mode === 'read-only' && (task.status === 'running' || isResumableTask(task)));
}

function draftScope(): string {
  return JSON.stringify([state?.conversationId, state?.activeCwd]);
}

function draftKey(exec: Executor, task: DispatchRecord | null): string {
  return JSON.stringify([draftScope(), exec, task?.dispatchId || '', task?.createdMs, task?.instanceId]);
}

function sameTaskInstance(task: DispatchRecord, other: DispatchRecord): boolean {
  return task.dispatchId === other.dispatchId && task.instanceId === other.instanceId && task.createdMs === other.createdMs;
}

function stopIdentity(task: DispatchRecord): string {
  return task.instanceId || JSON.stringify([task.conversationId, task.sourceCwd, task.createdMs]);
}

function taskStopping(task: DispatchRecord | string): boolean {
  const id = typeof task === 'string' ? task : task.dispatchId;
  const marker = stoppingTasks.get(id);
  if (!marker) return false;
  const target = typeof task === 'string' ? state?.tasks.find(t => t.dispatchId === id) : task;
  return !!target && marker === stopIdentity(target);
}

function commandKey(task: DispatchRecord | null): string {
  if (!task || task.executor !== 'opencode' || !task.nativeSessionId) return '';
  return JSON.stringify([draftKey('opencode', task), task.nativeSessionId, task.workdir, task.workspaceKind, task.mode]);
}

function commandTargetChanged(task: DispatchRecord | null): boolean {
  return Boolean(task && ((ocCommandTarget && ocCommandTarget !== commandKey(task)) ||
    (getSelectedId('opencode') && getSelectedId('opencode') !== task.dispatchId)));
}

function draftPolicy(): string {
  const config = automaticTurn();
  if (config) return JSON.stringify(config);
  const s = state!.settings;
  return JSON.stringify([s.workspaceMode, ...(activeExecutor() === 'codex'
    ? [s.codexSandbox, s.codexApproval] : [s.opencodeAgent])]);
}

// Bind on the first edit, before a search, poll or host focus change can move the target.
// A new edit gets its own identity. A late acknowledgement can only consume its own draft.
function recordDraft(): void {
  if (!state?.activeCwd || inOverview() || state.conversationId === '_global') return;
  const text = $<HTMLTextAreaElement>('#composer-input').value;
  if (!text && !composerAttachments.length) {
    currentDraft = null;
    return;
  }
  const task = getSelectedTask();
  const exec = activeExecutor();
  const target = currentDraft?.target || {
    key: draftKey(exec, task), scope: draftScope(), exec, id: task?.dispatchId, instanceId: task?.instanceId,
    session: task?.nativeSessionId, kind: task?.workspaceKind, workdir: task?.workdir,
    mode: task?.mode, title: task?.title || '新任务', policy: draftPolicy(),
    openCodeModel: exec === 'opencode' ? currentModelId(exec) : undefined,
  };
  currentDraft = { target, text, attachments: composerAttachments, mode: composerMode, delivery: steerDelivery };
}

function resetEditor(): void {
  currentDraft = null;
  const input = $<HTMLTextAreaElement>('#composer-input');
  input.value = '';
  input.style.height = '34px';
  composerMode = 'auto';
  steerDelivery = 'steer';
  $('#composer-upload').textContent = '';
  clearComposerAttachments();
  showComposerError();
  renderComposerAttachments();
}

function parkDraft(remember = false): void {
  if (state && !currentDraft && $<HTMLTextAreaElement>('#composer-input').value) recordDraft();
  if (currentDraft) {
    const {key, scope} = currentDraft.target;
    if (currentDraft.job) currentDraft.job.reason = '提交期间切换了任务，草稿已保留。';
    drafts.set(key, currentDraft);
    if (remember) lastDraft.set(scope, key);
  }
  if (!remember) resetEditor();
}

function restoreDraft(draft: ComposerDraft): void {
  drafts.delete(draft.target.key);
  currentDraft = draft;
  const input = $<HTMLTextAreaElement>('#composer-input');
  input.value = draft.text;
  input.style.height = Math.min(112, Math.max(34, input.scrollHeight)) + 'px';
  composerMode = draft.mode;
  steerDelivery = draft.delivery;
  composerAttachments = draft.attachments;
  renderComposerAttachments();
  showComposerError(draft.error);
}

function forgetParkedDraft(draft: ComposerDraft): void {
  const {key, scope} = draft.target;
  if (drafts.get(key) !== draft) return;
  drafts.delete(key);
  if (lastDraft.get(scope) === key) lastDraft.delete(scope);
}

// A successful dispatch may appear before the RPC acknowledgement, or after
// a timeout. A new edit has a different request ID and cannot be consumed.
function reconcileSentDrafts(): void {
  if (!state) return;
  for (const draft of [currentDraft, ...drafts.values()]) {
    if (!draft?.requestId || !draft.receipt || draft.target.scope !== draftScope()) continue;
    const task = state.tasks.find(t => t.dispatchId === draft.requestId);
    if (!task || task.executor !== draft.target.exec || (draft.receipt.readOnly && task.mode !== 'read-only')) continue;
    if (draft.receipt.continuation) {
      if (!task.parentDispatchId || task.nativeSessionId !== draft.target.session ||
          task.workdir !== draft.target.workdir) continue;
    } else if (task.parentDispatchId || task.sourceCwd !== state.activeCwd) continue;
    const prompt = draft.text.trim() || '请查看本条消息中的附件。';
    if (task.prompt !== prompt && !(task.summaryOnly && Array.from(task.prompt).length === 400 && prompt.startsWith(task.prompt))) continue;
    const names = task.attachmentNames || [];
    if (names.length !== draft.attachments.length || names.some((n, i) => n !== draft.attachments[i].name)) continue;
    forgetParkedDraft(draft);
    if (draft === currentDraft) {
      if (draftTargetMatches(draft, getSelectedTask())) setSelectedId(task.dispatchId, draft.target.exec);
      resetEditor();
    }
  }
}

// History/search pages can omit a task without deleting it. Only detach files
// on explicit removal or after our own confirmed session deletion succeeds.
function draftAttachmentRelease(tasks: DispatchRecord[]) {
  // Old servers cannot report deleted instances. For those only, retain the
  // visible-page fallback on a completely successful deletion.
  const legacy = new Set(tasks.flatMap(t => t.executor ? [draftKey(t.executor, t)] : []));
  const candidates = [...drafts.values(), currentDraft].filter((draft): draft is ComposerDraft =>
    !!draft && !!draft.attachments.length && !!draft.target.id);
  return (ids?: string[], partial = false) => {
    const deleted = ids ? new Set(ids) : null;
    if (deleted) for (const [id, instance] of stoppingTasks) {
      if (deleted.has(instance)) stoppingTasks.delete(id);
    }
    for (const draft of candidates) {
      const matched = deleted
        ? draft.target.instanceId && deleted.has(draft.target.instanceId)
        : !partial && legacy.has(draft.target.key);
      if (!matched) continue;
      if (currentDraft !== draft && drafts.get(draft.target.key) !== draft) continue;
      if (draft.job) draft.job.reason = '原任务已清理，已暂停发送并保留草稿文字。';
      draft.requestId = undefined;
      draft.receipt = undefined;
      draft.attachments = [];
      if (currentDraft === draft) {
        if (!draft.text) resetEditor();
        else {
          clearComposerAttachments();
          renderComposerAttachments();
        }
      } else if (!draft.text) forgetParkedDraft(draft);
    }
    renderParkedDrafts();
    return deleted;
  };
}

function renderParkedDrafts(): void {
  const box = $<HTMLDetailsElement>('#composer-drafts');
  const list = box.querySelector<HTMLElement>('.parked-drafts')!;
  const scope = draftScope();
  const local = [...drafts.values()].filter(d => state && d.target.scope === scope);
  box.hidden = !local.length;
  if (!local.length) box.open = false;
  const bytes = local.reduce((n,d) => n + d.attachments.reduce((a,f) => a + f.size, 0), 0);
  box.querySelector('summary')!.textContent = local.length
    ? `当前对话草稿 · ${local.length} 份` + (bytes ? ' · 附件 ' + fmtBytes(bytes) : '') : '';
  list.replaceChildren();
  if (!box.open) return;
  for (const draft of local) {
    const row = document.createElement('div');
    row.className = 'sess-row';
    const info = document.createElement('div');
    info.className = 'sess-row-info';
    const title = document.createElement('strong');
    title.className = 'sess-row-title';
    title.textContent = (draft.target.exec === 'opencode' ? 'OpenCode' : 'Codex') + ' · ' + draft.target.title;
    const details = document.createElement('div');
    details.className = 'sess-note';
    details.textContent = [draft.text.slice(0, 60), ...draft.attachments.map(f => f.name)].filter(Boolean).join(' · ');
    info.append(title,details);
    const restore = document.createElement('button');
    restore.type = 'button';
    restore.className = 'btn sm subtle';
    restore.textContent = '取回';
    restore.disabled = !!draft.job || !!currentDraft;
    if (currentDraft) restore.title = '请先保存或清空当前输入';
    const valid = () => scope === draftScope() && drafts.get(draft.target.key) === draft && !draft.job;
    restore.onclick = () => {
      if (currentDraft || !valid()) return;
      box.open = false;
      const original = state?.tasks.find(t => t.executor === draft.target.exec &&
        draft.target.key === draftKey(draft.target.exec, t));
      if (original) {
        focusedExecutor = draft.target.exec;
        setSelectedId(original.dispatchId, draft.target.exec);
      }
      restoreDraft(draft);
      renderAll(false);
    };
    const discard = document.createElement('button');
    discard.type = 'button';
    discard.className = 'btn sm danger';
    discard.textContent = draft.job ? '提交中' : '丢弃';
    discard.disabled = !!draft.job;
    let armed = false;
    discard.onclick = () => {
      if (!valid()) return;
      if (!armed) {
        armed = true;
        discard.textContent = '确认丢弃？';
        return;
      }
      forgetParkedDraft(draft);
      showComposerError();
      renderParkedDrafts();
    };
    row.append(info,restore,discard);
    list.append(row);
  }
}

function selectTask(id: string): void {
  pendingMember=undefined;
  if (id !== getSelectedTask()?.dispatchId || currentDraft && id !== currentDraft.target.id) parkDraft();
  setSelectedId(id);
  if (activeExecutor() === 'opencode') ocCommandTarget = '';
}

function draftTargetMatches(d: ComposerDraft, task: DispatchRecord | null): boolean {
  const t = d.target;
  return t.key === draftKey(activeExecutor(), task) && t.kind === task?.workspaceKind &&
    t.workdir === task?.workdir && t.mode === task?.mode && (!t.session || t.session === task?.nativeSessionId);
}

function staleCheckout(task:DispatchRecord | null) {
  if(!task || task.reviewTarget || task.workspaceKind!=='worktree')return false;
  const owner=task.checkoutOwner;
  const original=owner && state?.tasks.find(t=>t.dispatchId===owner.dispatchId && t.instanceId===owner.instanceId);
  const member=memberOf(original || task)?.member;
  return !!(task.resultStale || original?.resultStale || member?.resultStale ||
    (original && member && member.instanceId!==original.instanceId) || (member?.codeFrom && !task.codeSource));
}

const handoffWarning='前置结果已变化或代码来源无法核实。请保留工作树中的改动，核对来源后重新派单。';

function draftModelChanged(task: DispatchRecord | null): boolean {
  return currentDraft?.target.exec === 'opencode' && !!currentDraft.target.openCodeModel &&
    !(composerMode === 'auto' && task?.status === 'running') &&
    currentDraft.target.openCodeModel !== currentModelId('opencode');
}

function composerBlock(task: DispatchRecord | null): string {
  if (!state) return '';
  if (inOverview()) return '请进入具体成员会话后再发送。';
  const member=memberOf(task);
  if (composerMode === 'auto' && task) {
    if (task.memberQueued) return '本轮正在排队，请等待启动或撤销本轮。';
    if (staleCheckout(task)) return handoffWarning;
    if (member?.group.stopped || (member?.group.status==='aborted' && member.group.stopped!==false)) return '此组已停止。请核对已有改动，切换到新会话后再派单。';
    if (task.reviewTarget && !member) return '此审查的任务组已移除，请新建审查。';
    if (task.reviewStale || member?.member.reviewStale) return member ? '审查对象已变化，请返回协作安排复审。' : '审查已过期，请重新发起审查。';
    if (member?.group.status==='stopping' || member?.member.stopping) return '正在停止，已暂停发送。';
    if (member && member.member.instanceId!==task.instanceId) return '正在查看成员历史，请切换到最新一轮再发送。';
    if (member && !isResumableTask(task)) return '此成员没有可用的会话，请返回协作核对状态。';
  }
  if (currentDraft) {
    if (!draftTargetMatches(currentDraft, task)) {
      return '原草稿属于「' + currentDraft.target.title + '」。发送已暂停，请返回原任务或另建只读审查。';
    }
    if (draftModelChanged(task)) return '草稿模型从「' + currentDraft.target.openCodeModel +
      '」变为「' + (currentModelId('opencode') || '待核实') + '」，请核对供应商后再发送。';
    if (currentDraft.target.policy !== draftPolicy()) return '草稿的权限、工作区或 Agent 设置已变化，请核对后继续。';
  }
  if (composerMode === 'auto' && task?.revertPending) return '本会话有未处理的回滚。请先在代码审查中核对。';
  if (composerMode === 'auto' && task?.workspaceKind === 'discarded') return '原工作树已清理。请选择其他任务，或切换到新会话。';
  if (composerMode === 'auto' && task?.mode === 'read-only' && !isResumableTask(task)) {
    return '原只读任务没有可续聊的会话，请切换到新建只读审查。';
  }
  if (composerMode === 'auto' && task && taskStopping(task)) return '正在停止，已暂停发送。';
  const auto = automaticTurn(task);
  if (auto) {
    if (auto.schemaVersion !== 2) return '旧任务缺少本轮配置，请切换到新会话。';
    if (auto.settingsRevision !== state.settings.updatedMs) return '会话设置已变化，请核对后重新派单或切换到新会话。';
    return '';
  }
  if (composerMode !== 'auto' || task?.status !== 'running') {
    const exec = activeExecutor();
    const missing = invalidDefaultsDraft() || (exec === 'opencode' && openCodeSelectionIssue(state.settings));
    if (missing) return missing;
    const level = state.settings.codexEffort;
    if (exec === 'codex' && level) {
      const levels = currentModelEfforts(exec);
      if (levels?.length && !levels.includes(level)) {
        return `当前模型未列出思考强度「${level}」，请用滑块重新选择或移到最左侧恢复默认。`;
      }
    }
  }
  return '';
}

function renderComposerControls(): void {
  if (!state || inOverview()) return;
  const unbound = state.conversationId === '_global';
  $('#dispatch-defaults').hidden = !unbound || (!defaultsDraft && !settingsQueue.has('_global'));
  $('#btn-composer-mode').hidden = unbound || !state.activeCwd;
  if (unbound) {
    $('#defaults-cancel').hidden = !defaultsDraft;
    const save = $<HTMLButtonElement>('#defaults-save');
    const saving = settingsQueue.has('_global');
    save.disabled = saving || !defaultsDraft || !!invalidDefaultsDraft();
    save.textContent = saving ? '保存中…' : '保存全局默认';
  } else if (!currentDraft) {
    const parked = drafts.get(draftKey(activeExecutor(), getSelectedTask()));
    if (parked) restoreDraft(parked);
  }
  const exec = activeExecutor();
  const st = state.settings;
  const cx = state.executors.codex;
  const task = getSelectedTask();
  const readOnlyMode = hasReadOnlyMode(task);
  const fixed = automaticTurn(task);
  const hint = $('#composer-policy');
  hint.hidden = !fixed;
  hint.textContent = fixed ? `沿用任务配置 · ${taskPolicyLabel(fixed)}。切到新会话可调整。` : '';
  for (const id of ['btn-pick-model','btn-exec-extra','btn-codex-perm','btn-workspace']) {
    $<HTMLButtonElement>('#'+id).disabled = !!fixed;
  }
  $('#btn-workspace').title = fixed ? '沿用任务工作区' : '点击切换 Git 工作区策略：智能 / Worktree / 原地';
  $('#ws-val').textContent = fixed ? task?.workspaceKind === 'worktree' ? 'Worktree' : '原地目录' : workspaceLabel(st.workspaceMode);
  if (fixed) {
    sliderDragging = false;
    $('#effort-slider-wrap').classList.remove('dragging');
    if (openPopover !== 'none' && !$<HTMLDialogElement>('#native-permissions').open) closePopover();
  }

  // Inline model label
  const model = currentModelId(exec) || 'CLI默认';
  $('#btn-pick-model').title = `选择模型与配置 · ${model}`;
  $('#pick-model-label').textContent = modelName(exec,model);
  if (exec === 'codex') {
    const speed = fixed ? task?.codexSpeed : st.codexSpeed;
    const fastOn = speed === 'fast' || (speed === 'inherit' && cx.defaultSpeed === 'fast');
    const extraBtn = $('#btn-exec-extra');
    extraBtn.className = `inline-trigger ${fastOn ? 'is-on' : ''}`;
    extraBtn.title = '一键切换 Codex Fast 加速';
    $('#exec-extra-label').textContent = fastOn ? '⚡ Fast' : '⚡ 标准';
  } else {
    const agent = fixed?.agent || openCodeDefaults(st,readOnlyMode).agent;
    const extraBtn = $('#btn-exec-extra');
    extraBtn.className = 'inline-trigger is-oc';
    extraBtn.title = readOnlyMode ? '只读审查使用 plan 或 explore' : '切换 OpenCode 原生 Agent';
    $('#exec-extra-label').textContent = fixed ? agent : `${agent} ▾`;
  }

  // Sync Effort Slider stops with active model (never clobber thumb position mid-drag)
  if (!sliderDragging) {
    const levels = currentModelEfforts(exec);
    const fallback = exec === 'codex' ? ['low', 'medium', 'high', 'xhigh'] : ['low', 'medium', 'high', 'max'];
    const currentLevel = fixed?.effort ?? (exec === 'codex' ? pendingEffort?.codexEffort ?? st.codexEffort : pendingEffort?.opencodeVariant ?? st.opencodeVariant);
    // Keep the saved value visible while the selected directory's catalog loads.
    sliderStops = Array.from(new Set(['', ...(exec === 'codex' && !levels?.length ? fallback : levels ?? fallback), currentLevel]));
    sliderIndex = sliderStops.indexOf(currentLevel);
    paintEffortSlider(false);
  }
  const locked = !!fixed || sliderStops.length === 1;
  $('#effort-track').setAttribute('aria-disabled', String(locked));
  $('#effort-track').tabIndex = locked ? -1 : 0;
  $('#effort-slider-wrap').title = fixed ? '沿用任务思考强度' : locked ? '当前模型仅支持默认档位' : '拖动或点击滑动条切换思考强度';

  // Codex session permission pill (visible directly in composer controls when Codex is active)
  const permBtn = document.getElementById('btn-codex-perm');
  const permLbl = document.getElementById('codex-perm-label');
  if (permBtn && permLbl) {
    permBtn.hidden = exec !== 'codex';
    if (exec === 'codex') {
      const perm = readOnlyMode
        ? describeCodexPermission('read-only', 'never')
        : describeCodexPermission(fixed?.codexSandbox ?? st.codexSandbox, fixed?.codexApproval ?? st.codexApproval, cx.defaultSandbox, cx.defaultApproval);
      permBtn.className = `inline-trigger perm-trigger ${perm.tone}`.trim();
      permLbl.textContent = perm.label;
      permBtn.title = readOnlyMode
        ? '本轮只读审查，固定禁止写入和提权。点击可设置其他任务的权限。'
        : `Codex ${unbound ? '全局默认' : '会话'}权限：${perm.summary}\n点击切换免审批 / 按需审批 / 只读 / 完全访问`;
      permBtn.setAttribute('aria-expanded', String(openPopover === 'permission'));
    }
  }

  if (fixed) {
    $('#btn-pick-model').title = fixed.model;
    $('#btn-exec-extra').title = $('#btn-codex-perm').title = hint.textContent;
  }

  // Composer session mode button (auto follow-up / new write session / new read-only review)
  const modeBtn = document.getElementById('btn-composer-mode');
  const modeLbl = document.getElementById('composer-mode-label');
  const hasResumable = isResumableTask(task);
  const discarded = task?.workspaceKind === 'discarded';
  if (modeBtn && modeLbl) {
    if (composerMode === 'new-write') {
      modeBtn.className = 'inline-trigger mode-trigger is-new';
      modeLbl.textContent = '＋ 新会话';
      modeBtn.title = '当前将开启全新独立会话（点击切换为只读审查）';
    } else if (composerMode === 'new-readonly') {
      modeBtn.className = 'inline-trigger mode-trigger is-ro';
      modeLbl.textContent = '◎ 只读审查';
      modeBtn.title = '新建只读审查。再次点击可切回默认模式。';
    } else if (discarded) {
      modeBtn.className = 'inline-trigger mode-trigger';
      modeLbl.textContent = '已清理';
      modeBtn.title = '工作树已清理，点击切换到新会话。';
    } else {
      modeBtn.className = 'inline-trigger mode-trigger';
      modeLbl.textContent = hasResumable ? (readOnlyMode ? '只读续聊' : '续聊') : '新任务';
      modeBtn.title = hasResumable
        ? '当前继续追问/插队选中会话（点击切换：新建会话 / 只读审查）'
        : '按当前权限新建任务，点击切换为只读审查';
    }
  }

  // OpenCode steer/queue toggle & send button
  const isRunningOc = Boolean(composerMode === 'auto' && task && task.status === 'running' && task.executor === 'opencode');
  const deliveryBtn = $('#btn-steer-delivery');
  deliveryBtn.hidden = !isRunningOc;
  if (isRunningOc) {
    $('#steer-delivery-label').textContent = steerDelivery === 'queue' ? '排队' : '插队';
    deliveryBtn.className = `quiet-pill ${steerDelivery === 'queue' ? 'tone-ok' : ''}`;
  }

  const input = $<HTMLTextAreaElement>('#composer-input');
  const sendBtn = $('#composer-send');
  const sendLbl = $('#composer-send-label');
  sendBtn.className = `send-btn ${exec === 'opencode' ? 'opencode' : ''}`;

  if (composerMode === 'new-readonly') {
    input.placeholder = '新建只读审查，不改文件…';
    sendLbl.textContent = '审查';
  } else if (composerMode === 'new-write') {
    input.placeholder = '输入新任务，开启独立会话…';
    sendLbl.textContent = '新建';
  } else if (task && task.status === 'running') {
    if (exec === 'codex' && task.mode !== 'read-only' && st.codexSandbox === 'read-only') {
      input.placeholder = '当前轮次仍有写权限，请等待结束后再以只读权限续聊。';
      sendLbl.textContent = '插队';
    } else if (isRunningOc && steerDelivery === 'queue') {
      input.placeholder = '输入下一条排队指令…';
      sendLbl.textContent = '排队';
    } else {
      input.placeholder = '给当前任务补充要求…';
      sendLbl.textContent = '插队';
    }
  } else if (isResumableTask(task) && task!.status !== 'running') {
    input.placeholder = '在当前会话继续追问…';
    sendLbl.textContent = '追问';
  } else {
    input.placeholder = '输入任务指令… (Ctrl+Enter)';
    sendLbl.textContent = '发送';
  }

  const membership = memberOf(task);
  if(membership && composerMode==='auto'){
    const label=membership.member.title || membership.member.id;
    input.placeholder=task?.memberQueued?'此轮仍在排队，等待执行…':
      task?.reviewStale || membership.member.reviewStale?'返回协作查看最新代码并复审…':
      `给「${label}」${task?.status==='running'?'补充要求':'继续追问'}…`;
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
  const unbound = !state?.activeCwd || inOverview() || state.conversationId === '_global';
  const busy = unbound || Boolean(currentDraft?.job);
  const paused = composerMode==='auto' && !!(task?.memberQueued || task?.reviewStale || memberOf(task)?.member.reviewStale);
  renderParkedDrafts();
  // A draft may predate the first successful directory lookup.
  if (currentDraft?.target.exec === 'opencode' && !currentDraft.target.openCodeModel &&
      draftTargetMatches(currentDraft, task)) currentDraft.target.openCodeModel = currentModelId('opencode');
  const block = composerBlock(task);
  input.readOnly = busy || paused;
  input.disabled = unbound;
  $<HTMLInputElement>('#composer-file').disabled = unbound;
  sendBtn.disabled = busy || !!block;
  $<HTMLButtonElement>('#composer-attach').disabled = busy || paused;
  $<HTMLButtonElement>('#btn-composer-mode').disabled = busy;
  $<HTMLButtonElement>('#btn-steer-delivery').disabled = busy;
  $('#composer-guard').hidden = !block;
  $('#composer-guard-text').textContent = block;
  $('#composer-review').hidden = busy || !block || !currentDraft ||
    (draftTargetMatches(currentDraft, task) && currentDraft.target.policy === draftPolicy() && !draftModelChanged(task));
  $('#composer-review').textContent = currentDraft && draftTargetMatches(currentDraft, task)
    ? '确认使用当前设置' : '改为新建只读审查';

  if (!stoppable || !task) {
    stopBtn.hidden = true;
    stopBtn.disabled = false;
    stopBtn.dataset.stopId = '';
    sendBtn.hidden = false;
    return;
  }

  const group = memberOf(task);
  const isStopping = taskStopping(task) || group?.group.status === 'stopping' || !!group?.member.stopping;
  stopBtn.hidden = false;
  stopBtn.disabled = isStopping;
  stopBtn.dataset.stopId = task.dispatchId;
  stopLbl.textContent = isStopping ? '停止中…' : task.status === 'pending' ? '撤销' : '停止';
  stopBtn.title = isStopping
    ? '已向执行器发送中止请求，等待执行器确认停止…'
    : task.status === 'pending'
      ? '撤销当前待确认任务'
      : '立即停止当前运行中的任务';

  // ChatGPT / Codex style: when idle input in auto mode, show prominent red Stop button alone;
  // when user types draft OR switches to New Session / Read-only mode, show compact Stop + Send!
  const showSendToo = hasDraft || composerMode !== 'auto';
  sendBtn.hidden = !showSendToo;
  stopBtn.classList.toggle('is-compact', showSendToo);
}

function fmtBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return '';
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} B`;
}

function clearComposerAttachments(): void {
  for (const url of composerPreviewUrls.values()) {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // ignore
    }
  }
  composerPreviewUrls.clear();
  composerAttachments = [];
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
    chip.title = `${file.name} (${fmtBytes(file.size)})`;
    if (file.type?.startsWith('image/') && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
      let url = composerPreviewUrls.get(file);
      if (!url) {
        url = URL.createObjectURL(file);
        composerPreviewUrls.set(file, url);
      }
      const img = document.createElement('img');
      img.className = 'composer-att-thumb';
      img.src = url;
      img.alt = file.name;
      chip.append(img);
    }
    const label = document.createElement('span');
    label.textContent = file.name;
    const size = document.createElement('span');
    size.className = 'composer-att-size';
    size.textContent = fmtBytes(file.size);
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.textContent = '×';
    remove.disabled = !!currentDraft?.job;
    remove.setAttribute('aria-label', '移除附件 ' + file.name);
    remove.addEventListener('click', () => {
      if (currentDraft?.job) return;
      const [removed] = composerAttachments.splice(index, 1);
      if (removed) {
        const preview = composerPreviewUrls.get(removed);
        if (preview) {
          try {
            URL.revokeObjectURL(preview);
          } catch {
            // ignore
          }
          composerPreviewUrls.delete(removed);
        }
      }
      recordDraft();
      showComposerError();
      renderComposerAttachments();
      $<HTMLTextAreaElement>('#composer-input').focus();
    });
    chip.append(label, size, remove);
    list.append(chip);
  });
  syncComposerActionButtons();
}

function addComposerAttachments(files: File[]): void {
  if (!state || inOverview() || state.conversationId === '_global' || currentDraft?.job || !files.length || $<HTMLButtonElement>('#composer-attach').disabled) return;
  const next = [...composerAttachments];
  let totalBytes = next.reduce((sum, f) => sum + (f.size || 0), 0);
  let retained = 0;
  for (const draft of drafts.values()) {
    for (const file of draft.attachments) retained += file.size;
  }
  const errors: string[] = [];
  for (const file of files) {
    if (next.length >= MAX_ATTACHMENT_COUNT) {
      errors.push(`单次最多上传 ${MAX_ATTACHMENT_COUNT} 个附件`);
      break;
    }
    if (file.size > MAX_ATTACHMENT_BYTES) {
      errors.push(`「${file.name}」超过单文件 ${Math.round(MAX_ATTACHMENT_BYTES / (1024 * 1024))} MiB 上限`);
      continue;
    }
    if (totalBytes + file.size > MAX_TOTAL_ATTACHMENT_BYTES) {
      errors.push(`附件总大小超过 ${Math.round(MAX_TOTAL_ATTACHMENT_BYTES / (1024 * 1024))} MiB 上限`);
      break;
    }
    if (retained + totalBytes + file.size > MAX_DRAFT_ATTACHMENT_BYTES) {
      errors.push('本面板各对话的草稿附件合计最多 80 MiB。请在对应对话中管理草稿或移除附件。');
      break;
    }
    next.push(file);
    totalBytes += file.size;
  }
  if (composerAttachments.length !== next.length) {
    composerAttachments = next;
    recordDraft();
  }
  showComposerError(errors.join('；'));
  renderComposerAttachments();
  $<HTMLTextAreaElement>('#composer-input').focus();
}

async function encodeChunk(file: File, start: number, end: number): Promise<string> {
  try {
    const bytes = new Uint8Array(await file.slice(start, end).arrayBuffer());
    let binary = '';
    for (let i = 0; i < bytes.length; i += 4096) {
      binary += String.fromCharCode(...bytes.subarray(i, i + 4096));
    }
    return btoa(binary);
  } catch {
    throw new Error('无法读取附件：' + file.name);
  }
}

// One RPC at a time. Even for a batch of screenshots, only one encoded chunk
// lives in the composer while the backend owns the temporary, scope-bound files.
async function prepareAttachments(
  files: File[],
  scope: { conversation_id: string; cwd: string },
  checkScope: () => void,
  staged: Set<string>,
): Promise<AttachmentUpload[]> {
  const total = files.reduce((sum, file) => sum + file.size, 0);
  const uploads: AttachmentUpload[] = [];
  let sent = 0;
  for (const file of files) {
    checkScope();
    const name = file.name;
    if (total <= INLINE_ATTACHMENT_BYTES || !file.size) {
      uploads.push({ name, data: await encodeChunk(file, 0, file.size) });
      continue;
    }
    let uploadId: string | undefined;
    for (let offset = 0; offset < file.size; offset += UPLOAD_CHUNK_BYTES) {
      const end = Math.min(offset + UPLOAD_CHUNK_BYTES, file.size);
      const data = await encodeChunk(file, offset, end);
      checkScope();
      const final = end === file.size;
      const res = await callTool<{ uploadId: string; offset: number; complete: boolean }>('stage_attachment', {
        ...scope, action: 'append', upload_id: uploadId, name, offset, data, final,
      }, checkScope);
      if (!res.ok || !res.data?.uploadId) throw new Error(res.error || '附件上传失败，请重试。');
      staged.add(res.data.uploadId);
      checkScope();
      if ((uploadId && res.data.uploadId !== uploadId) || res.data.offset !== end || res.data.complete !== final) {
        throw new Error('附件上传进度不一致，请重新发送。');
      }
      uploadId = res.data.uploadId;
      sent += end - offset;
      $('#composer-upload').textContent = `正在上传附件 · ${Math.floor(100 * sent / total)}%`;
    }
    uploads.push({ name, upload_id: uploadId! });
  }
  return uploads;
}

// ── Upward Floating Model / Agent Popover ────────────────────────────────────
function togglePopover(kind: PopoverKind): void {
  const next: PopoverKind = openPopover === kind ? 'none' : kind;
  if (next !== 'none') {
    closeTurnJump();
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
  if (state && (openPopover === 'model' || openPopover === 'agent')) {
    const exec = activeExecutor();
    if (checkingCatalog !== exec && queuedCatalog !== exec) {
      queuedCatalog = exec;
      void pollNow();
    }
  }
}

function closePopover(): void {
  if (openPopover === 'none') return;
  openPopover = 'none';
  globalPermissionDraft = null;
  const dialog = $<HTMLDialogElement>('#native-permissions');
  if (dialog.open) dialog.close();
  dialog.replaceChildren();
  $('#composer-popover').hidden = true;
  $('#btn-pick-model').setAttribute('aria-expanded', 'false');
  document.getElementById('btn-codex-perm')?.setAttribute('aria-expanded', 'false');
}

function openPermissionDialog(): void {
  if (!state) return;
  closePopover();
  closeTurnJump();
  closeTaskPicker();
  $('#composer-popover').replaceChildren();
  if (state.conversationId === '_global') {
    const { codexSandbox, codexApproval } = state.globalDefaults;
    globalPermissionDraft = { base: { codexSandbox, codexApproval }, selected: { ...state.globalDefaults } };
  }
  $<HTMLDialogElement>('#native-permissions').showModal();
  openPopover = 'permission';
  renderPopover();
  document.querySelector<HTMLButtonElement>('#native-permissions [data-close-pop]')?.focus();
  $('#btn-codex-perm').setAttribute('aria-expanded', 'true');
}

function choosePermission(patch: Partial<Pick<ChatSettings, 'codexSandbox' | 'codexApproval'>>): void {
  if (globalPermissionDraft) {
    Object.assign(globalPermissionDraft.selected, patch);
    renderPopover();
  } else if (state && state.conversationId !== '_global') {
    applySettingsOptimistic(patch, 'chat');
  }
}

function catalogWarning(exec: Executor, count: number): string {
  const error = state?.executors[exec].error;
  if (!error) return '';
  const label = count ? '未能核实最新列表，以下选项可能已过期。' : '未能获取列表。';
  return `<div class="policy-warning" role="status" title="${esc(error)}">${label}请稍后点击右上角刷新。</div>`;
}

function buildModelListHtml(): string {
  if (!state) return '';
  const exec = activeExecutor();
  const st = state.settings;
  const isCx = exec === 'codex';
  const models: ModelDescriptor[] = isCx ? state.codexModels : state.opencodeModels;
  const policy = isCx ? st.codexPolicy : st.opencodePolicy;
  const chosen = isCx ? st.codexModel : st.opencodeModel;
  const defaultM = isCx ? state.executors.codex.defaultModel : openCodeDefaults(st).model;
  const q = modelSearch.trim().toLowerCase();
  const missing = !isCx && (openCodeSelectionIssue(st) ||
    (state.conversationId !== '_global' && state.globalDefaults.opencodePolicy === 'custom' && openCodeSelectionIssue(state.globalDefaults)
      ? `全局默认「${state.globalDefaults.opencodeModel}」的模型或档位在当前目录不可用。请核对供应商后按需更新默认模型。` : ''));
  const warning = catalogWarning(exec, models.length) ||
    (missing ? `<div class="policy-warning" role="status">${esc(missing)}</div>` : '');
  if (!models.length && warning) return warning;
  if (!models.length && state.conversationId === '_global') {
    return '<div class="perm-cli-note">尚未获取模型列表，请稍候或点击面板右上角刷新。</div>';
  }
  const filtered = q
    ? models.filter(
        (m) =>
          m.id.toLowerCase().includes(q) ||
          m.displayName.toLowerCase().includes(q) ||
          (!isCx && openCodeProviderName(m.id).toLowerCase().includes(q)) ||
          (m.providerId || '').toLowerCase().includes(q),
      )
    : models;
  return warning + (filtered.length
    ? filtered
        .map((m) => {
          const isDefault = isCx ? m.isDefault : defaultM === m.id;
          const isAct = policy === 'custom' ? chosen === m.id : defaultM === m.id;
          const ctx = m.contextWindow ? `${fmtTokens(m.contextWindow)}` : '';
          return `<button type="button" class="model-opt ${isAct ? 'active' : ''}" data-pick-model="${esc(m.id)}">
            <div style="min-width:0">
              <div class="model-opt-name">${esc(m.displayName)}${isCx ? '' : ` <span class="badge green">${esc(openCodeProviderName(m.id))}</span>`}${isDefault ? ' <span class="badge blue" style="margin-left:4px">默认</span>' : ''}</div>
              <div class="model-opt-sub">${esc(m.id)}</div>
            </div>
            <div style="text-align:right;font-size:10.5px;color:var(--ink-3);flex-shrink:0">
              <div>${ctx}</div>
              <div>${m.efforts.length ? `${m.efforts.length}档思考` : ''}</div>
            </div>
          </button>`;
        })
        .join('')
    : `<div style="padding:12px;text-align:center;font-size:12px;color:var(--ink-3)">未找到匹配模型</div>`);
}

function renderPopover(listOnly = false): void {
  const dialog = $<HTMLDialogElement>('#native-permissions');
  const pop = dialog.open ? dialog : $('#composer-popover');
  if (!state || openPopover === 'none') {
    pop.hidden = true;
    return;
  }
  const exec = activeExecutor();
  const st = globalPermissionDraft?.selected ?? state.settings;
  pop.hidden = false;

  if (openPopover === 'permission') {
    const scrollTop = pop.querySelector('.pop-body')?.scrollTop ?? 0;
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
        <strong id="permission-title" style="font-size:12.5px">Codex ${globalPermissionDraft ? '全局默认权限' : '会话权限'}</strong>
        <div style="display:flex;align-items:center;gap:4px">
          <button type="button" class="btn sm ${perm.presetId === 'inherit' ? 'primary' : 'subtle'}" data-pick-perm-preset="inherit">跟随CLI默认</button>
          <button type="button" class="ghost-btn" aria-label="关闭权限设置" data-close-pop="1">✕</button>
        </div>
      </div>
      <div class="pop-body">
        ${globalPermissionDraft ? '<div class="perm-cli-note">这里只保存 Codex 默认权限，对未单独设置的对话生效。其他改动请在底部保存。</div>' :
          exec === 'codex' && hasReadOnlyMode(getSelectedTask()) ? '<div class="perm-cli-note">本轮固定只读，以下权限仅用于其他任务。</div>' : ''}
        <div class="perm-cli-note">
          <span>当前本机 CLI 默认</span>
          <code>${esc(codexCliPermissions(cx.defaultSandbox, cx.defaultApproval))}</code>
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
              ${st.codexSandbox === 'read-only' ? '<span class="badge blue">禁止提权 · never</span>' : approvalOpts
                .map(
                  (o) => `<button type="button" class="perm-pill ${st.codexApproval === o.value ? `active ${o.warn ? 'warn' : ''}` : ''}" data-set-approval="${o.value}">${esc(o.label)}</button>`,
                )
                .join('')}
            </div>
          </div>
        </div>
      </div>
      <div class="pop-foot">
        ${globalPermissionDraft
          ? '<button type="button" class="btn sm subtle" data-close-pop="1">取消</button><button type="button" class="btn sm primary" data-save-perm-global="1">保存默认权限</button>'
          : '<span style="font-size:11px;color:var(--ink-3)">新任务与续聊立即生效，不改动 ~/.codex/config.toml</span><button type="button" class="btn sm subtle" data-save-perm-global="1">设为全局默认</button>'}
      </div>`;
    pop.querySelector('.pop-body')!.scrollTop = scrollTop;
    return;
  }

  if (openPopover === 'agent') {
    const readOnly = hasReadOnlyMode(getSelectedTask());
    const agents = state.opencodeCapabilities.agents.filter(a => !readOnly || a.id === 'plan' || a.id === 'explore');
    const warning = catalogWarning('opencode', agents.length);
    const cur = openCodeDefaults(st,readOnly).agent;
    pop.innerHTML = `
      <div class="pop-head">
        <strong style="font-size:12.5px">OpenCode Agent${readOnly ? ' · 只读审查' : ''}</strong>
        <button type="button" class="ghost-btn" data-close-pop="1">✕</button>
      </div>
      <div class="pop-body">
        ${state.conversationId === '_global' ? '<div class="perm-cli-note">这里只选择 Agent。需要只读审查时，请在派单时明确指定只读。</div>' : ''}
        <div class="model-list">
          ${warning || (!agents.length && state.conversationId === '_global' ? '<div class="perm-cli-note">尚未获取 Agent 列表，请稍候或点击面板右上角刷新。</div>' : '')}
          ${agents
            .map(
              (a) => `<button type="button" class="model-opt ${cur === a.id ? 'active' : ''}" data-pick-agent="${esc(a.id)}">
                <div>
                  <div class="model-opt-name">${esc(a.name || a.id)}</div>
                  ${a.model ? `<div class="model-opt-sub">默认 · ${esc(a.model)}${a.variant ? ' · ' + esc(a.variant) : ''}</div>` : ''}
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

  const isCx = exec === 'codex';
  const models: ModelDescriptor[] = isCx ? state.codexModels : state.opencodeModels;
  const policy = isCx ? st.codexPolicy : st.opencodePolicy;
  const title = `${isCx ? 'Codex' : 'OpenCode'} 模型选择 (${models.length})`;
  const inheritClass = `btn sm ${policy === 'inherit' ? 'primary' : 'subtle'}`;
  const invalid = !isCx && !!openCodeSelectionIssue(state.settings);
  const permission = isCx ? describeCodexPermission(
    st.codexSandbox, st.codexApproval, state.executors.codex.defaultSandbox, state.executors.codex.defaultApproval,
  ).label : '';

  // Keep the input node, selection and IME composition intact on a background refresh.
  const listEl = listOnly && pop.querySelector<HTMLElement>('#pop-model-list');
  if (listEl) {
    if (listEl.dataset.executor !== exec) {
      closePopover();
      pop.replaceChildren();
      return;
    }
    pop.querySelector('.pop-head strong')!.textContent = title;
    pop.querySelector('[data-pick-inherit]')!.className = inheritClass;
    if (isCx) pop.querySelector('[data-open-perm-pop]')!.textContent = `权限: ${permission} ▸`;
    const promote = pop.querySelector<HTMLButtonElement>('[data-save-as-global]');
    if (promote) promote.disabled = invalid;
    listEl.innerHTML = buildModelListHtml();
    return;
  }

  pop.innerHTML = `
    <div class="pop-head">
      <strong style="font-size:12.5px">${title}</strong>
      <div style="display:flex;align-items:center;gap:4px">
        <button type="button" class="${inheritClass}" data-pick-inherit="1">跟随CLI默认</button>
        <button type="button" class="ghost-btn" data-close-pop="1">✕</button>
      </div>
    </div>
    <div class="pop-body">
      <input type="search" class="search-input" id="pop-model-search" placeholder="搜索模型名称或供应商…" value="${esc(modelSearch)}" />
      <div class="model-list" id="pop-model-list" data-executor="${exec}">${buildModelListHtml()}</div>
    </div>
    <div class="pop-foot">
      ${
        isCx
          ? `<button type="button" class="btn sm subtle" data-open-perm-pop="1">权限: ${esc(permission)} ▸</button>`
          : state.conversationId === '_global' ? '' : `<span style="font-size:11px;color:var(--ink-3)">切换立即生效，保留原有配置</span>`
      }
      ${state.conversationId === '_global'
        ? '<span style="font-size:11px;color:var(--ink-3)">选好后在底部保存全局默认</span>'
        : `<button type="button" class="btn sm subtle" data-save-as-global="1" ${invalid ? 'disabled' : ''} title="仅保存当前执行器的模型和思考强度">设为默认模型</button>`}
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
    el.innerHTML = `<div class="empty-state" style="padding:20px 8px"><p>${exName} 暂无对话</p>${historyPageButton()}</div>`;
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
          <span title="${esc(t.model || '')}">${esc(taskModelLabel(t))}</span>
          ${taskDiffCount(t) ? `<span>· ${taskDiffCount(t)}文件</span>` : ''}
        </div>
      </button>`;
    })
    .join('') + historyPageButton();
}

const COMPACT_RING_SVG =
  '<svg viewBox="0 0 16 16" aria-hidden="true"><circle class="compact-ring-track" cx="8" cy="8" r="6"></circle><circle class="compact-ring-arc" cx="8" cy="8" r="6"></circle></svg>';

function renderCompactRing(extraClass = ''): string {
  return `<span class="compact-ring${extraClass ? ` ${extraClass}` : ''}" aria-hidden="true">${COMPACT_RING_SVG}</span>`;
}

// Compression targets the newest turn even when the user opened a historical one.
// Keep the temporary spinner separate from cached turn data and revision numbers.
const pendingCompactions = new Set<string>();
function compactionKey(task: DispatchRecord): string {
  return JSON.stringify([task.conversationId, task.executor, task.nativeSessionId || task.dispatchId]);
}

function compressionView(task: DispatchRecord): DispatchRecord {
  if (!task.nativeSessionId) return task;
  const pending = pendingCompactions.has(compactionKey(task));
  const latest = state?.tasks.find(t => t.executor === task.executor && t.nativeSessionId === task.nativeSessionId &&
    (t.compactingState === 'running' || t.compactingState === 'queued')) ||
    state?.tasks.find(t => t.executor === task.executor && t.nativeSessionId === task.nativeSessionId) || task;
  if (!pending && latest === task) return task;
  return {
    ...task,
    compactingState: pending ? 'running' : latest.compactingState,
    compactingError: pending ? '' : latest.compactingError,
  };
}

function renderContextMeter(task: DispatchRecord): string {
  task = compressionView(task);
  const ctx = task.contextUsage;
  const used = ctx?.usedTokens || 0;
  const limit = ctx?.limitTokens || 0;
  const pct = ctx?.percent ?? (limit > 0 ? Math.min(100, Math.round((used / limit) * 1000) / 10) : null);
  const fillCls = pct != null && pct >= 85 ? 'crit' : pct != null && pct >= 70 ? 'warn' : '';
  const cacheHit = ctx && (ctx.cacheRead || 0) > 0 && used > 0 ? ` · 缓存 ${Math.round(((ctx.cacheRead || 0) / used) * 100)}%` : '';
  const compactCount = ctx?.compactions ? ` · 压缩×${ctx.compactions}` : '';

  const canCompact = Boolean(!task.memberQueued && task.workspaceKind !== 'discarded' && task.nativeSessionId && !task.external &&
    (task.executor === 'codex' || task.executor === 'opencode'));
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
        ${canCompact && !task.reviewTarget ? `<button type="button" class="btn sm subtle" data-fork="${esc(task.dispatchId)}" ${staleCheckout(task) ? 'disabled title="前置结果已过期，请核对后重新派单"' : isCompacting || task.compactingState === 'queued' ? 'disabled title="请等待压缩结束再分叉"' : ''}>分叉</button>` : ''}
      </span>
    </div>
    ${pct != null ? `<div class="ctx-bar"><div class="ctx-bar-fill ${fillCls}" style="width:${Math.min(100, Math.max(2, pct))}%"></div></div>` : ''}
    ${task.compactingError ? `<div style="font-size:11px;color:var(--g-red-ink)">${esc(task.compactingError)}</div>` : ''}
  </div>`;
}

function renderApprovalDiff(q: PendingQuestion): string {
  if (q.executor !== 'codex' || q.kind !== 'approval') return '';
  const details = q.details || {};
  const changes: Array<{ path?: string; diff?: string; unified_diff?: string; content?: string }> = Array.isArray(details.changes)
    ? details.changes
    : Object.entries(details.fileChanges || {}).map(([path, change]) => ({ ...change, path }));
  const previews = changes.map((change) => {
    if (!change || typeof change !== 'object') return '';
    const patch = change.diff ?? change.unified_diff ?? change.content;
    if (typeof patch !== 'string' || !patch) return '';
    return `<details class="q-preview"><summary>查看拟议修改 · ${esc(change.path)}</summary><pre>${esc(patch)}</pre></details>`;
  });
  return previews.join('');
}

function isMultipleField(field: QuestionField): boolean {
  return field.type === 'multiselect' || field.type === 'array';
}

function renderQuestionField(field: QuestionField, id: string): string {
  const multiple = isMultipleField(field);
  const secret = field.isSecret || field.type === 'password';
  const options = field.type === 'boolean' && !field.options?.length
    ? [{ label: '是', value: 'true' }, { label: '否', value: 'false' }]
    : field.options || [];
  const selection = options.map((option) =>
    `<button type="button" class="btn sm subtle q-opt-btn" aria-pressed="false" data-qf-pick="${esc(id)}"
      data-qf-val="${esc(option.value)}" title="${esc(option.description)}">${esc(option.label)}</button>`,
  ).join('');
  const freeText = !options.length || (field.allowFreeText && field.type !== 'boolean');
  const inputType = secret ? 'password' : field.type === 'number' || field.type === 'integer' ? 'number' : 'text';
  const placeholder = secret ? '输入敏感内容' : multiple ? '自定义值，多项用英文逗号分隔' : options.length ? '或输入自定义回答' : '输入回答';
  return `<div class="q-field" data-qf-id="${esc(field.id)}">
    <div class="q-field-label">${esc(field.label)}${field.required ? '（必填）' : ''}${multiple ? ' · 可多选' : ''}
      ${field.prompt && field.prompt !== field.label ? `<span class="alert-body">${esc(field.prompt)}</span>` : ''}
    </div>
    ${selection ? `<div class="q-field-opts">${selection}</div>` : ''}
    ${freeText ? `<input type="${inputType}" class="search-input" data-qf-input="${esc(id)}"
      aria-label="${esc(field.label)}" placeholder="${placeholder}" autocomplete="off" spellcheck="false"
      ${inputType === 'number' ? `step="${field.type === 'integer' ? '1' : 'any'}"` : ''} />` : ''}
  </div>`;
}

function questionKey(q: PendingQuestion): string {
  return JSON.stringify([q.conversationId, q.dispatchId, q.questionId, q.createdMs]);
}

function questionSignature(exec: Executor): string {
  return JSON.stringify(state?.pendingQuestions.filter(q => q.executor === exec).map(q => [
    questionKey(q), q.status, q.otherWindow, taskStopping(q.dispatchId), questionErrors.get(q.questionId),
  ]));
}

function renderQuestionCard(q: PendingQuestion): string {
  const qErr = questionErrors.get(q.questionId);
  const id = esc(q.questionId);
  const fields = q.fields || [];
  const options = q.options.map((o) =>
    `<button type="button" class="btn sm ${['decline', 'reject', 'cancel'].includes(o.value) ? 'danger' : 'primary'}"
      data-q-reply="${id}" data-q-val="${esc(o.value)}" title="${esc(o.description)}">${esc(o.label)}</button>`,
  ).join('');
  const owner = state?.tasks.find(t => t.dispatchId === q.dispatchId);
  const stopping = taskStopping(q.dispatchId);
  const replying = answeringQuestions.has(questionKey(q)) || q.otherWindow || stopping;
  return `<div class="alert-card" data-question-id="${id}">
    <div class="alert-title">${esc(q.title)} <span class="badge yellow">${q.executor === 'codex' ? 'Codex' : 'OpenCode'}</span></div>
    <div class="alert-body">派单 · ${esc(owner?.title)} <code>${esc(q.dispatchId)}</code>${owner?.workdir ? '<br>目录 · ' + esc(owner.workdir) : ''}</div>
    <div class="alert-body">${esc(q.prompt)}</div>
    ${renderApprovalDiff(q)}
    ${q.otherWindow ? '<div class="alert-body">请在发起任务的窗口中答复。</div>' : stopping ? '<div class="alert-body">正在停止，已暂停答复。</div>' : ''}
    <fieldset class="q-controls" data-request-key="${esc(questionKey(q))}" data-answer-fields="${id}" ${replying ? 'disabled' : ''}>
      ${fields.length
        ? `${fields.map(f => renderQuestionField(f, q.questionId)).join('')}
           <div class="action-row"><button type="button" class="btn sm primary" data-qf-submit="${id}">提交回答</button></div>`
        : `<div class="action-row">${options}</div>
          ${q.allowFreeText !== false ? `<div class="action-row">
            <input type="text" class="search-input" data-q-input="${id}" autocomplete="off" placeholder="输入自定义回复…" />
            <button type="button" class="btn sm primary" data-q-submit="${id}">提交</button>
          </div>` : ''}`}
    </fieldset>
    ${qErr ? `<div class="q-inline-error" role="alert">${esc(qErr)}</div>` : ''}
    ${q.executor === 'codex' && q.kind === 'approval' ? `<div class="q-perm-hint">
        <span>请先核对完整操作范围，再决定是否批准。</span>
        <button type="button" class="btn sm subtle" data-open-perm-pop="1">设置会话权限</button>
      </div>` : ''}
  </div>`;
}

function collectFormAnswers(q: PendingQuestion, controls: HTMLFieldSetElement): Record<string, string[]> {
  const payload: Record<string, string[]> = Object.create(null);
  for (const field of q.fields || []) {
    const host = controls.querySelector<HTMLElement>(`[data-qf-id="${CSS.escape(field.id)}"]`);
    if (!host) throw new Error('问题已更新，请核对后重试。');
    const input = host.querySelector<HTMLInputElement>('[data-qf-input]');
    if (input && !input.validity.valid) throw new Error(`请检查「${field.label}」的数字格式。`);
    const values = Array.from(host.querySelectorAll<HTMLButtonElement>('[data-qf-pick][aria-pressed="true"]'), o => o.dataset.qfVal ?? '');
    const raw = input?.value || '';
    const secret = field.isSecret || field.type === 'password';
    const text = secret ? raw : raw.trim();
    const multiple = isMultipleField(field);
    if (text) {
      if (multiple && !secret) values.push(...text.split(',').map(s => s.trim()).filter(Boolean));
      else values.push(text);
    }
    if (field.required && !values.length) throw new Error(`请先回答「${field.label}」。`);
    if (values.length || multiple) payload[field.id] = [...new Set(values)];
  }
  if (!Object.keys(payload).length) throw new Error('请至少填写或选择一项回答。');
  return payload;
}

async function answerQuestion(q: PendingQuestion, controls: HTMLFieldSetElement, reply?: string): Promise<void> {
  const qid = q.questionId;
  const key = questionKey(q);
  if (!state || q.otherWindow || taskStopping(q.dispatchId) || answeringQuestions.has(key)) return;
  const cwd = state.activeCwd;
  const current = () => state?.activeCwd === cwd && state.conversationId === q.conversationId &&
    state.pendingQuestions.some(item => questionKey(item) === key && item.status === 'open');
  let answers: string | Record<string, string[]>;
  try {
    answers = reply ?? collectFormAnswers(q, controls);
    if (answers === '') throw new Error('请输入回复内容后再提交。');
  } catch (err) {
    questionErrors.set(qid, err instanceof Error ? err.message : '请检查输入。');
    renderTasksTabPreservingScroll();
    return;
  }
  answeringQuestions.add(key);
  controls.disabled = true;
  try {
    const res = await callTool('reply_question', {
      question_id: qid,
      answers,
      conversation_id: state.conversationId,
      cwd: state.activeCwd,
    }, () => {
      if (!current() || taskStopping(q.dispatchId)) throw new Error('问题状态已变化，已暂停发送。');
    });
    if (!current()) return;
    if (res.ok) {
      controls.replaceChildren();
      questionErrors.delete(qid);
      state.pendingQuestions = state.pendingQuestions.filter(item => item.questionId !== qid);
      clearActionError();
    } else {
      // An upstream validation error may quote the user's answer.
      const secret = q.fields?.some(f => f.isSecret || f.type === 'password');
      const message = secret ? '敏感内容未送达，请检查输入后重试。' : `回复送达失败：${res.error || '未知错误'}`;
      questionErrors.set(qid, message);
      showActionError(message);
    }
    if (activeTab === 'tasks') renderTasksTabPreservingScroll();
    state.fingerprint = '';
    await pollNow(false);
  } finally {
    answeringQuestions.delete(key);
    // A host switch may have replaced the entire fieldset while the answer was in flight.
    if (current() && activeTab === 'tasks') renderTasksTabPreservingScroll();
  }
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
    else if (ev.kind === 'file_change' && ev.status === 'ok') fileCount += 1;
  }
  let summaryText = '';
  if (cmdCount > 0 && thinkCount > 0) summaryText = `${cmdCount} 次工具调用 · ${thinkCount} 次思考`;
  else if (cmdCount > 0) summaryText = `${cmdCount} 次工具调用`;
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
    const rawPct = completed < total ? Math.min(99, Math.round((completed / total) * 100)) : 100;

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

    return {
      mode: 'plan',
      pct: rawPct,
      displayPct: rawPct,
      stageKey: 'done',
      stageText: completed === total
        ? `计划已完成（${completed}/${total} 步）`
        : `本轮已结束，计划仍有 ${total - completed} 步未确认完成`,
      metricText: `${completed}/${total} · ${rawPct}%`,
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

// Only suppress a live checklist that is already visible in the plan.
// Keep the terminal answer, arbitrary Markdown and copied text verbatim.
function mirrorsLivePlan(task: DispatchRecord): boolean {
  const steps = task.planSteps;
  if (task.status !== 'running' || task.compactingState === 'running' || !steps?.length ||
      task.finalMessage.length > 4096 || !task.finalMessage.includes('[~]')) return false;
  const lines = task.finalMessage.trim().split(/\r?\n/);
  return lines.length >= 2 && lines.length === steps.length && lines.every((line, i) => {
    const entry = steps[i];
    const mark = entry.status === 'completed' ? 'x' : entry.status === 'in_progress' ? '~' : ' ';
    return line.trim() === `- [${mark}] ${entry.step}`;
  });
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
  task = compressionView(task);
  const info = computeTaskProgress(task, nowMs);
  const isCompacting = info.stageKey === 'compacting';
  const isActive = task.status === 'running' || isCompacting || task.compactingState === 'queued';
  const showBar = isActive || info.mode === 'plan';
  if (!showBar) return '';
  const fillCls =
    info.stageKey === 'waiting' || (!isActive && info.completedSteps < info.totalSteps)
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
  task = compressionView(task);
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
    info.stageKey === 'waiting' || (!isActive && info.completedSteps < info.totalSteps)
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
  const isExpanded = userOpenKeys.has(foldKey);
  const isOpen = isExpanded ? 'open' : '';
  const livePreview =
    task.status === 'running'
      ? `<span class="dot pulse" id="live-act-dot"></span><span class="activity-live-hint" id="live-act-hint">${esc(liveHint)}</span>`
      : '';
  // Lazy-render activity rows ONLY when expanded so collapsed 260-event / 400KB histories mount in 0ms!
  const rowsHtml = isExpanded ? task.events.map(renderSingleActivityRow).join('') : '';
  return `<div id="live-activity-host"><details class="activity-fold" data-step-key="${esc(foldKey)}" data-fold-task="${esc(task.dispatchId)}" ${isOpen}>
    <summary>
      ${ICO_CHEV}
      ${ICO_TERM}
      <span class="activity-summary-text" id="live-act-summary">${summaryText}</span>
      ${livePreview}
    </summary>
    <div class="activity-list" id="live-act-list" data-populated="${isExpanded ? '1' : '0'}">${rowsHtml}</div>
  </details></div>`;
}

// Reuse the header artwork without duplicating the SVG gradient IDs.
const HOME_LOGO = '<svg class="home-logo" viewBox="0 0 128 128" aria-hidden="true"><use href="#agSupervisorMark" width="128" height="128"/></svg>';

function renderTasksTab(container: HTMLElement): void {
  if (!state || inOverview()) return;
  if (state.conversationId === '_global') {
    container.innerHTML = `<div class="empty-state">${HOME_LOGO}<h4>等待绑定当前对话</h4><p>可先在下方设置模型与权限，仅对未单独设置的对话生效。</p><p>只想设置本次对话？在目标对话中说<br>「打开监管器，先不要派单」。</p></div>`;
    return;
  }
  if (!state.activeCwd) {
    container.innerHTML = `<div class="empty-state">${HOME_LOGO}<h4>尚未选择项目目录</h4><p>请在反重力中打开目标项目，再回到当前对话派单。</p><p>你可以先查看模型、调整设置或检查更新。</p></div>`;
    return;
  }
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

  const member = memberOf(task);
  const compactBar = grouped.length && (!member || grouped.length>1)
    ? `<div class="compact-task-bar">
    <div class="task-picker" id="task-picker">
      <button type="button" class="task-picker-btn" id="btn-task-picker" aria-expanded="${String(taskPickerOpen)}">
        ${pickerDot ? `<span class="dot ${pickerDot}"></span>` : ''}
        ${pickerTag}
        <span class="task-picker-title">${esc(pickerLabel)}</span>
        <svg class="chev" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m4 6 4 4 4-4"/></svg>
      </button>
      <div class="task-picker-menu" id="task-picker-menu" ${taskPickerOpen ? '' : 'hidden'}>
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
            const modelShort = taskModelLabel(t);
            return `<button type="button" class="task-picker-opt ${isAct ? 'active' : ''}" data-pick-session="${esc(t.dispatchId)}">
              <span class="dot ${dotCls}"></span>
              <div class="task-picker-opt-body">
                <div class="task-picker-opt-title">${esc(t.title)}</div>
                <div class="task-picker-opt-meta">
                  ${tag}
                  <span title="${esc(t.model || '')}">${esc(modelShort)}</span>
                  ${taskDiffCount(t) ? `<span>· ${taskDiffCount(t)}文件</span>` : ''}
                </div>
              </div>
              ${isAct ? '<span class="task-picker-check">✓</span>' : ''}
            </button>`;
          })
          .join('')}
        ${historyPageButton()}
      </div>
    </div>
  </div>`
    : '';

  const available = state.executors;
  const settings = state.settings;
  const pendingHtml = state.tasks
    .filter((t) => t.status === 'pending' && !t.memberQueued)
    .map((p) => {
      const outside = p.needsWorkspaceConfirmation;
      const cwd = p.sourceCwd || p.workdir;
      const pending = confirmingIds.has(p.dispatchId) || taskStopping(p);
      const requested = directoryExecutor(p);
      const name = requested === 'codex' ? 'Codex' : 'OpenCode';
      const unavailable = requested && !available[requested].available;
      const missing = requested !== 'codex' && missingPendingOpenCode(p);
      const openCodeModel = settings.opencodePolicy === 'custom' ? settings.opencodeModel :
        cwd === state?.activeCwd ? openCodeDefaults(settings,p.mode === 'read-only').model : '';
      const btn = (executor: Executor, label: string) => {
        if (!requested && !available[executor].available) return '';
        return `<button type="button" class="btn sm ${executor === 'codex' ? 'primary' : 'green'}" data-confirm-exec="${executor}" data-confirm-id="${esc(p.dispatchId)}" ${pending || unavailable || (executor === 'opencode' && missing) ? 'disabled' : ''}>${label}</button>`;
      };
      const prefix = outside ? '授权并派给' : '派给';
      return `<div class="alert-card ${outside ? '' : 'choice'}">
        <div class="alert-title">${outside ? '工作区外目录授权' : '待选择执行器'} · ${esc(p.title)}</div>
        <div class="alert-body">${requested ? `执行器：<strong>${name}</strong> · ` : ''}任务模式：${p.mode === 'read-only' ? '只读审查' : '写入任务'}<br>工作目录：<code>${esc(cwd)}</code></div>
        ${p.automation ? `<div class="alert-body">${esc([p.automation.model,p.automation.effort,taskPolicyLabel(p.automation),workspaceLabel(p.automation.workspace)].filter(Boolean).join(' · '))}</div>` : ''}
        ${!p.automation && requested !== 'codex' && available.opencode.available && openCodeModel
          ? `<div class="alert-body">${missing ? esc(missing) : 'OpenCode · ' + esc(openCodeModel)}</div>` : ''}
        <div class="alert-body dispatch-instructions">${esc(p.prompt)}</div>
        ${p.attachmentNames?.length ? `<div class="alert-body">附件：${p.attachmentNames.map(esc).join('、')}</div>` : ''}
        ${outside ? `<label class="sess-check"><input type="checkbox" data-remember-directory="${esc(p.dispatchId)}" ${pendingRememberedDirs.get(p.dispatchId) === cwd ? 'checked' : ''} ${pending ? 'disabled' : ''}/>
          <span><strong>在当前对话中记住此目录及其子目录</strong><small>默认只授权本次派单。勾选后，后续派单到这个范围将不再询问。</small></span>
        </label>` : ''}
        ${unavailable ? `<div class="alert-body" role="alert">${name} 暂不可用，请检查安装后刷新面板。</div>` : ''}
        <div class="action-row">
          ${requested ? btn(requested, '授权目录并启动') : btn('codex', prefix + ' Codex') + btn('opencode', prefix + ' OpenCode')}
          <button type="button" class="btn sm danger" data-cancel-task="${esc(p.dispatchId)}" ${pending ? 'disabled' : ''}>撤销</button>
        </div>
      </div>`;
    })
    .join('');

  // Retain live controls across redraws, including validation errors. Sensitive
  // values stay in password inputs and never become HTML attributes or drafts.
  const previousAnswers = Array.from(container.querySelectorAll<HTMLFieldSetElement>('[data-answer-fields]'));
  const restoreControls = () => {
    for (const fields of previousAnswers) {
      const key = fields.dataset.answerFields;
      if (!key) continue;
      const target = container.querySelector<HTMLFieldSetElement>(`[data-answer-fields="${CSS.escape(key)}"]`);
      if (!target || target.dataset.requestKey !== fields.dataset.requestKey) continue;
      fields.disabled = target.disabled;
      target.replaceWith(fields);
    }
  };
  const questionsHtml = (state.pendingQuestions || [])
    .filter((q) => q.executor === exec && (!member || q.dispatchId===task?.dispatchId))
    .map(renderQuestionCard)
    .join('');

  if (!task) {
    renderedTaskId = '';
    renderedTaskStatus = '';
    renderedQuestionSig = '';
    renderedHeroSig = '';
    const empty = `
      <div class="empty-state">
        ${HOME_LOGO}
        <h4>${exName} 暂无对话</h4>
        ${historyPageButton()}
        <p>在下方选择 ${exName} 模型、滑动思考强度并输入指令，即可独立派单，与另一执行器对话互不干扰。</p>
      </div>`;
    container.innerHTML = compactBar + pendingHtml + questionsHtml + empty;
    restoreControls();
    return;
  }

  const outdated=task.reviewStale || member?.member.reviewStale;
  const resultStale=task.resultStale || member?.member.resultStale;
  const stopping=taskStopping(task) || member?.member.stopping || member?.group.status==='stopping';
  const st = stopping && (task.status==='running'||task.memberQueued) ? {text:'停止中',cls:'yellow'}
    : task.memberQueued ? {text:'排队中',cls:'yellow'} : outdated && task.status==='completed'
      ? {text:'审查过期',cls:'yellow'} : resultStale && task.status==='completed' ? {text:'待更新',cls:'yellow'} : statusLabel(task.status);
  const elapsed = task.startedMs ? (task.endedMs || nowMs) - task.startedMs : 0;

  const metaParts: string[] = [
    task.executor === 'opencode' ? `OpenCode${task.opencodeAgent ? ` (${task.opencodeAgent})` : ''}` : 'Codex',
    taskModelLabel(task),
    task.effort || '默认思考',
    task.workspaceKind === 'worktree' ? task.reviewTarget?'审查工作树':'独立 Worktree' : task.workspaceKind === 'discarded' ? 'Worktree 已清理' : '原地',
  ];
  const groupConfig = groupConfiguration(task);
  if (groupConfig) {
    metaParts[1] = modelName(task.executor,task.model || groupConfig.model);
    const approval=task.effectiveApproval || groupConfig.codexApproval;
    if(task.executor==='codex' && task.mode!=='read-only' && approval!=='inherit') {
      metaParts.push({never:'免审批','on-request':'按需审批',untrusted:'审批命令'}[approval]);
    }
  } else if (task.executor === 'codex' && (task.codexSandbox !== 'inherit' || task.codexApproval !== 'inherit')) {
    const taskPerm = describeCodexPermission(task.effectiveSandbox || task.codexSandbox, task.effectiveApproval || task.codexApproval);
    metaParts.push(taskPerm.label);
  }

  const diffTotal = taskDiffCount(task);
  const isWorktreeActionable = task.workspaceKind === 'worktree' && !task.reviewTarget && !task.memberQueued && task.status !== 'running';
  const worktreeBtns = isWorktreeActionable
    ? `<button type="button" class="btn sm subtle" data-wt-act="preview" data-wt-id="${esc(task.dispatchId)}" ${staleCheckout(task)?'disabled':''}>预览合回</button>
       <button type="button" class="btn sm danger" data-wt-act="preview_discard" data-wt-id="${esc(task.dispatchId)}">清理 Worktree</button>`
    : '';

  const confirmingDelete = singleDeletePreview?.dispatchId === task.dispatchId && armedDeleteKey === task.dispatchId;
  const deleting = deletingTaskIds.has(task.dispatchId);
  const checkingDelete = previewingDeleteId === task.dispatchId;
  const heroHtml = `<section class="card">
    <div class="hero-head">
      <h2 class="hero-title">${esc(task.title)}</h2>
      ${accessTag(task)}
      <span class="badge ${st.cls}">${task.status === 'running' ? '<span class="dot pulse"></span>' : ''}${st.text}</span>
    </div>
    <div class="hero-meta-line">
      ${metaParts.map((m,i) => i === 1
        ? `<span class="task-model" title="${esc(task.model || groupConfig?.model || (task.status === 'running' ? '等待执行器回报本轮模型' : m))}">${esc(m)}</span>`
        : `<span>${esc(m)}</span>`).join('<span class="meta-sep">·</span>')}
      ${
        task.status === 'running' && task.startedMs
          ? `<span class="meta-sep">·</span><span data-live-timer="${task.startedMs}">耗时 ${fmtDuration(elapsed)}</span>`
          : elapsed > 0
            ? `<span class="meta-sep">·</span><span>耗时 ${fmtDuration(elapsed)}</span>`
            : ''
      }
    </div>
    ${reviewOrigin(task)}
    ${staleCheckout(task) ? '<div class="diff-warning" role="alert">'+handoffWarning+'</div>' : resultStale && !outdated ? '<div class="diff-warning" role="alert">前置结果已更新，旧回复仅供参考。请在前置任务完成后追问本成员重新核对。</div>' : ''}
    ${outdated ? '<div class="diff-warning" role="alert">代码已更新，本轮审查已过期。'+
      (member && member.group.status!=='aborted'?'请返回协作安排复审。':'请重新发起审查。')+'</div>' : ''}
    ${task.memberQueued ? `<div class="review-origin">${esc(member?.member.currentStep || member?.group.message || '等待审查结束或并发空位，启动后可继续追加消息。')}</div>` : ''}
    ${task.diffWarning ? `<div class="diff-warning" role="alert">${esc(task.diffWarning)}</div>` : ''}
    ${task.workspaceKind === 'discarded' ? '<div class="diff-warning">原工作树已清理，仅保留历史记录。请核对目录后新建会话。</div>' : ''}
    <div id="live-progress-host">${task.memberQueued?'':renderTaskProgress(task, nowMs)}</div>
    <div id="live-ctx-host" data-ctx-sig="${esc(contextMeterSig(task))}">${renderContextMeter(task)}</div>
    <div class="action-row">
      ${diffTotal > 0 ? `<button type="button" class="btn sm primary" data-jump-diff="1">查看 Diff (${diffTotal})</button>` : ''}
      ${worktreeBtns}
      ${task.status === 'running' ? `<button type="button" class="btn sm danger" data-cancel-task="${esc(task.dispatchId)}" ${taskStopping(task) ? 'disabled' : ''}>${taskStopping(task) ? '停止中…' : '中止'}</button>` : ''}
      ${
        task.status !== 'running' && !task.memberQueued
          ? `<button type="button" class="btn sm ${confirmingDelete ? 'danger' : 'subtle'}" data-delete-task="${esc(task.dispatchId)}" ${checkingDelete || deleting ? 'disabled' : ''} title="仅删除本会话所有轮次的监管器记录及附件副本，保留原生会话和工作树">${deleting ? '删除中…' : checkingDelete ? '正在核对…' : confirmingDelete ? '确认删除整段 ' + singleDeletePreview!.turnCount + ' 轮记录及草稿附件？' : '删除记录'}</button>`
          : ''
      }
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
                  <strong style="font-size:11.5px;color:var(--ink-2)" title="${esc(curPair.model || '')}">回复</strong>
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
    const attHtml =
      task.attachmentNames && task.attachmentNames.length > 0
        ? `<div class="msg-attachments">${task.attachmentNames
            .map((name) => `<span class="msg-att-pill" title="${esc(name)}">📎 ${esc(name)}</span>`)
            .join('')}</div>`
        : '';
    const promptHtml =
      (task.prompt && task.prompt.trim()) || attHtml
        ? `<div class="msg-bubble user">
            <div class="msg-bubble-head"><strong>${isViewingOlderTurn ? '历史指令' : '当前指令'}</strong>${turnNavTag}</div>
            ${task.prompt && task.prompt.trim() ? `<div class="msg-bubble-body">${esc(task.prompt)}</div>` : ''}
            ${attHtml}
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
        task.finalMessage && !mirrorsLivePlan(task)
          ? `<section class="reply-box ${task.executor === 'opencode' ? 'opencode' : ''}">
              <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:5px">
                <strong style="font-size:11.5px;color:var(--ink-2)">回复</strong>
                <button type="button" class="btn sm subtle" data-copy-reply="1">复制</button>
              </div>
              <div class="reply-content" id="live-reply-content">${renderSimpleMarkdown(task.finalMessage)}${caret}</div>
            </section>`
          : ''
      }</div>`
    : '<div id="live-reply-host"></div>';

  container.innerHTML = `${compactBar}${pendingHtml}${questionsHtml}${heroHtml}${threadHtml}${eventsHtml}${errorHtml}${replyHtml}`;
  const renderedReply = container.querySelector('#live-reply-content');
  if (renderedReply) renderedReplies.set(renderedReply, task.finalMessage);
  restoreControls();
  renderedTaskId = task.dispatchId;
  renderedTaskStatus = task.status;
  renderedQuestionSig = questionSignature(exec);
  renderedHeroSig = computeTaskHeroSig(exec, task);
}

function contextMeterSig(task: DispatchRecord): string {
  task = compressionView(task);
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
    .map((t) => [t.dispatchId, t.instanceId, t.revision, t.needsWorkspaceConfirmation, t.requestedExecutor, t.sourceCwd].join(':'))
    .join(',');
  const groupSig = groupedVisibleTasks(exec)
    .map((g) => `${g.task.dispatchId}:${g.turnCount}:${g.task.status}:${g.task.model}`)
    .join(',');
  return [
    pendingIds,
    task.instanceId, task.createdMs,
    pendingIds && state?.executors.codex.available,
    pendingIds && state?.executors.opencode.available,
    pendingIds && state?.settings.opencodeModel, pendingIds && state?.settings.opencodePolicy,
    pendingIds && state && openCodeDefaults(state.settings,true).model,
    pendingIds && state && openCodeDefaults(state.settings,false).model,
    pendingIds && state && openCodeSelectionIssue(state.settings,true),
    pendingIds && state && openCodeSelectionIssue(state.settings,false),
    groupSig,
    state?.hasMore,
    task.summaryOnly ? 'sum' : 'full',
    task.title || '',
    task.model || '',
    task.effort || '', task.opencodeAgent || '', task.automation && JSON.stringify(task.automation),
    task.workdir || '',
    task.endedMs || 0,
    task.mode,
    task.memberQueued, task.reviewStale, task.resultStale, task.effectiveSandbox, task.effectiveApproval,
    task.reviewTarget?.instanceId, task.reviewTarget?.version, memberOf(task)?.group.revision,
    task.prompt.length,
    (task.attachmentNames || []).join(','),
    taskDiffCount(task),
    task.diffWarning || '',
    task.error || '',
    task.workspaceKind,
    armedDeleteKey,
    taskStopping(task) ? 'stopping' : '',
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
  if (!task.events.length) {
    if (actHost.firstChild) actHost.replaceChildren();
  } else {
    const listEl = document.getElementById('live-act-list');
    if (!listEl) {
      actHost.outerHTML = renderActivityFold(task);
    } else {
      const { summaryText, liveHint } = summarizeActivity(task);
      const sumEl = document.getElementById('live-act-summary');
      if (sumEl && sumEl.textContent !== summaryText) sumEl.textContent = summaryText;
      const hintEl = document.getElementById('live-act-hint');
      if (hintEl && hintEl.textContent !== liveHint) hintEl.textContent = liveHint;

      // Skip heavy DOM row diffing while the activity fold is collapsed!
      if (listEl.dataset.populated === '1') {
        const validIds = new Set(task.events.map((e) => e.id));
        const rows = new Map<string, HTMLElement>();
        for (const child of Array.from(listEl.children)) {
          const row = child as HTMLElement;
          const id = row.dataset.evId;
          if (id && validIds.has(id)) rows.set(id, row);
          else row.remove();
        }

        for (const [index, ev] of task.events.entries()) {
          const existingRow = rows.get(ev.id);
          const next = listEl.children.item(index);
          const { kindLbl, oneLine, dur, body, isErr } = describeEventRow(ev);
          if (!existingRow || (existingRow.tagName === 'DETAILS') !== Boolean(body)) {
            const tpl = document.createElement('template');
            tpl.innerHTML = renderSingleActivityRow(ev);
            if (tpl.content.firstElementChild) {
              listEl.insertBefore(tpl.content.firstElementChild, next);
              existingRow?.remove();
            }
          } else {
            if (existingRow !== next) listEl.insertBefore(existingRow, next);
            existingRow.classList.toggle('is-err', isErr);
            const kindEl = existingRow.querySelector('.activity-row-kind');
            if (kindEl) {
              kindEl.classList.toggle('err', isErr);
              if (kindEl.textContent !== kindLbl) kindEl.textContent = kindLbl;
            }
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
  }

  // 2. In-place Streaming Reply update (only rewrite DOM when reply text or running status actually changed)
  if (!task.finalMessage || mirrorsLivePlan(task)) {
    if (replyHost.firstChild) replyHost.replaceChildren();
  } else {
    const caret = task.status === 'running' ? '<span class="stream-caret"></span>' : '';
    const contentEl = document.getElementById('live-reply-content');
    if (contentEl) {
      // A replacement can have the same length and suffix as the previous text.
      if (renderedReplies.get(contentEl) !== task.finalMessage) {
        renderedReplies.set(contentEl, task.finalMessage);
        contentEl.innerHTML = renderSimpleMarkdown(task.finalMessage) + caret;
      }
    } else {
      replyHost.innerHTML = `<section class="reply-box ${task.executor === 'opencode' ? 'opencode' : ''}">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:5px">
          <strong style="font-size:11.5px;color:var(--ink-2)">回复</strong>
          <button type="button" class="btn sm subtle" data-copy-reply="1">复制</button>
        </div>
        <div class="reply-content" id="live-reply-content">${renderSimpleMarkdown(task.finalMessage)}${caret}</div>
      </section>`;
      renderedReplies.set(replyHost.querySelector('#live-reply-content')!, task.finalMessage);
    }
  }

  if (task.status === 'running' && wasNearBottom) {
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

function isOcSessionBusy(task: DispatchRecord, resolvingRevert = false): boolean {
  if (pendingOcActions.has(task.nativeSessionId)) return true;
  if (!resolvingRevert && state?.tasks.some(t => t.revertPending && t.nativeSessionId === task.nativeSessionId)) return true;
  return Boolean(state?.tasks.some(t => t.executor === 'opencode' && t.nativeSessionId === task.nativeSessionId &&
    (t.status === 'running' || t.compactingState === 'running' || t.compactingState === 'queued')));
}

function currentWorkspaceDiff(task: DispatchRecord | null): typeof workspaceDiff {
  if (task?.workspaceKind === 'discarded') return null;
  return workspaceDiff && workspaceDiff.dispatchId === task?.dispatchId &&
    workspaceDiff.workdir === (task?.workdir || state?.activeCwd) ? workspaceDiff : null;
}

async function loadDiff(task: DispatchRecord | null, workspace: boolean): Promise<void> {
  if (!state) return;
  const epoch = scopeEpoch;
  const version = ++diffRequestVersion;
  const workdir = task?.workdir || state.activeCwd;
  const res = await callTool<DiffResult>('get_task_diff', {
    dispatch_id: workspace ? undefined : task?.dispatchId,
    cwd: workspace ? workdir : state.activeCwd,
    conversation_id: state.conversationId,
  });
  const current = getSelectedTask();
  if (epoch !== scopeEpoch || version !== diffRequestVersion || current?.dispatchId !== task?.dispatchId ||
      (task && current && !sameTaskInstance(task, current)) ||
      workdir !== (current?.workdir || state.activeCwd)) return;
  if (!res.ok || !res.data?.files) {
    showActionError(`刷新 Diff 失败：${res.error || '未知错误'}`);
    return;
  }
  clearActionError();
  if (workspace || !current) {
    workspaceDiff = { ...res.data, workdir, dispatchId: task?.dispatchId };
  } else {
    workspaceDiff = null;
    current.diffs = res.data.files;
    current.diffCount = res.data.files.length;
    current.diffWarning = res.data.warning || '';
  }
  renderAll(false);
}

function visibleDiffs(files: DiffFile[]) {
  const q = diffFilter.trim().toLowerCase();
  return q ? files.filter(f => f.path.toLowerCase().includes(q) || f.oldPath?.toLowerCase().includes(q)) : files;
}

function patchCopyWarning(file: DiffFile): string {
  if (file.truncated || !file.patch) return '预览不完整';
  // Older stored snapshots and native patches may have no copyUnavailable flag.
  if (file.copyUnavailable === 'binary' || /^Binary files .* differ$/m.test(file.patch)) return '二进制摘要';
  if (file.copyUnavailable === 'encoding' || file.patch.includes('\uFFFD')) return '编码未确认';
  return '';
}

function renderDiffCards(host: HTMLElement, task: DispatchRecord | null, filtered: DiffFile[], expand: boolean): void {
  // Filtering often returns the exact same files. Preserve those nodes and
  // scroll positions instead of repeating syntax highlighting.
  const cards = host.querySelectorAll<HTMLDetailsElement>('details[data-diff-key]');
  if (filtered.length && filtered.length === cards.length && host.dataset.view === diffViewKey &&
      filtered.every((file, i) => diffCardFiles.get(cards[i]) === file)) return;
  host.dataset.view = diffViewKey;
  host.innerHTML = buildDiffCardsHtml(task, filtered, expand);
  host.querySelectorAll<HTMLElement>('details[data-diff-key]').forEach((card, i) => diffCardFiles.set(card, filtered[i]));
}

function buildDiffCardsHtml(task: DispatchRecord | null, filtered: DiffFile[], expand: boolean): string {
  const workspace = currentWorkspaceDiff(task);
  const warning = workspace ? workspace.warning : task?.diffWarning;
  if (!filtered.length) {
    const message = diffFilter.trim() ? '没有匹配的文件'
      : warning ? '无法完整确认文件变更'
      : !workspace && task?.summaryOnly ? '正在加载本轮变更…'
      : !task && !workspace ? '点击刷新查看当前工作区变更'
      : workspace ? '当前工作区暂无变更' : '本轮暂无代码变更';
    return `<div class="empty-state"><h4>${message}</h4></div>`;
  }
  const openDir = task?.workspaceKind === 'discarded' ? '' : task?.workdir || state?.activeCwd || '';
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
      const diffKey = `diff:${diffViewKey}:${f.path}`;
      const unavailable = patchCopyWarning(f);
      const isOpen = expand ? !userClosedDiffKeys.has(diffKey) : userOpenKeys.has(diffKey);
      return `<details class="diff-file-card" data-diff-key="${esc(diffKey)}" data-auto-open="${expand}" ${isOpen ? 'open' : ''}>
        <summary class="diff-file-head">
          <span class="badge ${km.cls}">${km.text}</span>
          <span class="diff-file-path" title="${esc(f.path)}">${esc(f.oldPath ? `${f.oldPath} → ${f.path}` : f.path)}</span>
          <span class="badge green">+${f.additions}</span>
          <span class="badge red">-${f.deletions}</span>
          ${unavailable ? `<span class="badge yellow" title="此预览不能用作文本补丁">${unavailable}</span>` : `<button type="button" class="btn sm subtle" data-copy-patch="${idx}">复制</button>`}
          ${openDir ? `<button type="button" class="btn sm subtle" data-open-file="${esc(f.path)}">打开</button>` : ''}
        </summary>
        <div class="diff-code">${isOpen ? renderDiffLines(f.patch, f.path) : ''}</div>
      </details>`;
    })
    .join('');
}

function renderDiffTab(container: HTMLElement, cardsOnly = false): void {
  if (!state?.activeCwd) {
    container.innerHTML = '<div class="empty-state"><h4>请先在反重力中打开项目，再查看代码变更。</h4></div>';
    return;
  }
  renderedTaskId = '';
  renderedTaskStatus = '';
  renderedQuestionSig = '';
  renderedHeroSig = '';
  const task = getSelectedTask();
  if (task?.summaryOnly) ensureTaskDetail(task);
  const workspace = currentWorkspaceDiff(task);
  const diffs = workspace?.files ?? task?.diffs ?? [];
  const warning = (workspace ? workspace.warning : task?.diffWarning) ||
    (diffs.some(f => f.truncated) ? '部分文件的补丁预览不完整，请在工作目录核对原文件。' : '');
  const filtered = visibleDiffs(diffs);
  const view = JSON.stringify([scopeEpoch, task?.instanceId, task?.dispatchId, task?.createdMs, task?.workspaceKind, !!workspace]);
  if (diffViewKey !== view) {
    diffViewKey = view;
    diffExpandAll = null;
    userClosedDiffKeys.clear();
    for (const key of userOpenKeys) if (key.startsWith('diff:')) userOpenKeys.delete(key);
  }
  // Open small changes as before. Large patches start with file headers only.
  const expand = diffExpandAll ?? (diffs.length <= 12 &&
    diffs.reduce((n, f) => n + (f.patch?.length || 0), 0) <= 24000 &&
    diffs.reduce((n, f) => n + f.additions + f.deletions, 0) <= 1000);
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
      renderDiffCards(host, task, filtered, expand);
      const toggle = $('#btn-diff-toggle');
      toggle.dataset.expand = String(!expand);
      toggle.textContent = expand ? '折叠' : '展开';
      return;
    }
  }

  const saved = task && stagedReverts.get(task.dispatchId);
  const review = saved && saved.instanceId === task?.instanceId && saved.messageId === task?.nativeTurnId &&
    saved.staged === Boolean(task?.revertPending) ? saved : undefined;
  const busy = task && isOcSessionBusy(task,true);
  const ocRevert = task?.executor === 'opencode' && task.nativeSessionId && task.mode !== 'read-only' && task.workspaceKind !== 'discarded'
    ? `<button type="button" class="btn sm subtle" data-oc-act="revert_preview" ${busy || !task.nativeTurnId ? 'disabled' : ''}>${
      !task.nativeTurnId ? '本轮无回滚目标' : task.revertPending ? '核对暂存状态' : '预览回滚'}</button>`
    : '';
  const decision = (act:string, label:string, confirm:string) => {
    if (!task || !review?.previewFingerprint) return '';
    const key = JSON.stringify([task.dispatchId,act,review.previewFingerprint]);
    const armed = armedRevertKey === key;
    return `<button type="button" data-oc-act="${act}" data-oc-key="${esc(key)}"
      class="btn sm ${armed ? 'danger-solid' : 'danger'}" ${busy ? 'disabled' : ''}>${armed ? confirm : label}</button>`;
  };
  const wtApply =
    task?.workspaceKind === 'worktree' && !task.reviewTarget && !task.memberQueued && task.status !== 'running'
      ? `<button type="button" class="btn sm primary" data-wt-act="preview" data-wt-id="${esc(task.dispatchId)}" ${staleCheckout(task)?'disabled':''}>预览合回</button>`
      : '';

  const toolbar = `<div class="card">
    ${task?.reviewTarget ? reviewOrigin(task) : ''}
    ${staleCheckout(task) ? '<div class="diff-warning" role="alert">'+handoffWarning+'</div>' : ''}
    ${task && (task.reviewStale || memberOf(task)?.member.reviewStale) ? '<div class="diff-warning">代码已更新，审查结论已过期。</div>' : ''}
    <div class="diff-toolbar">
      <strong>${workspace || !task ? '当前工作区' : task.status === 'running' ? '本轮变更' : '本轮结束快照'}</strong>
      ${task && task.workspaceKind !== 'plain' && task.workspaceKind !== 'discarded' ? `<button type="button" class="btn sm subtle" id="btn-diff-scope">${workspace ? '查看本轮变更' : '查看当前工作区'}</button>` : ''}
    </div>
    <div class="diff-toolbar">
      <span class="badge blue" id="diff-cnt-files">${filtered.length} 文件</span>
      <span class="badge green" id="diff-cnt-add">+${totalAdd}</span>
      <span class="badge red" id="diff-cnt-del">-${totalDel}</span>
      <input type="search" class="search-input" id="diff-filter-input" style="flex:1;min-width:110px;max-width:200px;margin-left:auto" placeholder="筛选文件…" value="${esc(diffFilter)}" />
      <button type="button" class="btn sm subtle" id="btn-diff-refresh">刷新</button>
      <button type="button" class="btn sm subtle" id="btn-diff-toggle" data-expand="${!expand}">${expand ? '折叠' : '展开'}</button>
      ${wtApply}
      ${ocRevert}
    </div>
    ${warning ? `<div class="diff-warning" role="alert">${esc(warning)}</div>` : ''}
    ${review ? `<div class="diff-warning" role="status">
      <strong>${review.staged ? '已暂存回滚，目录受保护' : review.previewFingerprint ? '回滚预览，尚未修改文件' : '回滚状态'}</strong>
      <div class="alert-body">${esc(review.message)}</div>
      <div class="alert-body">工作目录 <code>${esc(task!.workdir)}</code></div>
      <div>消息 ID <code>${esc(review.messageId)}</code></div>
      ${review.files.length ? `<div class="alert-body">涉及文件（${review.files.length}）\n${review.files.map(esc).join('\n')}</div>` : ''}
      <div class="action-row">${review.staged
        ? decision('revert_clear','取消暂存','确认恢复文件？') +
          (review.files.length ? decision('revert_commit','提交回滚','确认移除本轮消息？') : '')
        : decision('revert_stage','暂存回滚','确认立即回滚文件？')}</div>
    </div>` : task?.revertPending ? '<div class="diff-warning" role="alert">此会话有待核对的回滚。文件可能已经改变，请先核对暂存状态。</div>' : ''}
  </div>`;

  container.innerHTML = `${toolbar}<div id="diff-cards-host"></div>`;
  renderDiffCards($('#diff-cards-host'), task, filtered, expand);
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

  const qTone = quotaFeedback.startsWith('刷新失败') ? 'err' : 'ok';
  return cxHtml + ocQuotaHtml + ocStatsHtml + (quotaFeedback ? `<div class="sess-feedback ${qTone}" style="margin-top:4px">${esc(quotaFeedback)}</div>` : '');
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
  const isOcSession = task?.executor === 'opencode' && task.workspaceKind !== 'discarded' && task.nativeSessionId;
  const commandTarget = commandKey(task);
  const targetChanged = isOcSession && commandTargetChanged(task);
  const hasOcSession = isOcSession && !groupConfiguration(task) && !targetChanged && !isOcSessionBusy(task);
  const commandArgs = ocCommandDrafts.get(commandTarget) || '';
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
          <span>CLI沙盒 ${esc(cx.defaultSandbox || '未确认')}</span><span class="meta-sep">·</span>
          <span>CLI审批 ${esc(cx.defaultApproval || '未确认')}</span>
        </div>
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:8px;padding-top:8px;border-top:1px solid var(--border-soft);font-size:11.5px;color:var(--ink-2)">
          <span>${state.conversationId === '_global' ? '全局默认权限' : '当前会话权限'}：<strong>${esc(describeCodexPermission(state.settings.codexSandbox, state.settings.codexApproval, cx.defaultSandbox, cx.defaultApproval).summary)}</strong></span>
          <button type="button" class="btn sm subtle" data-open-perm-pop="1" aria-haspopup="dialog" aria-controls="native-permissions">修改权限</button>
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
      <div style="font-size:12px;font-weight:700;margin-bottom:7px">OpenCode 原生斜杠命令${groupConfiguration(task) && isOcSession ? '（协作任务请另建手动会话）' : hasOcSession || targetChanged ? '' : isOcSession ? '（请等待当前轮次结束）' : '（选中 OpenCode 会话可用）'}</div>
      ${isOcSession ? `<div class="sess-note sess-path">${esc(task.title)} · ${task.mode === 'read-only' ? '只读' : '可写'}<br>${esc(task.workdir)}</div>` : ''}
      ${targetChanged ? '<div class="diff-warning">命令目标已变化。请返回原任务，或核对上方目录后切换。 <button type="button" class="btn sm subtle" data-use-command-target>切换到此任务</button></div>' : ''}
      <input type="text" class="search-input" id="oc-cmd-args" style="margin-bottom:8px" placeholder="可选命令参数（如目标文件或说明）…" value="${esc(commandArgs)}" ${hasOcSession ? '' : 'disabled'} />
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

function disarmSessionActions(): void {
  armedClearKey = armedClearScope = armedDeleteKey = '';
  singleDeletePreview = undefined;
  previewingDeleteId = '';
  if (armedClearTimer) clearTimeout(armedClearTimer);
  if (armedDeleteTimer) clearTimeout(armedDeleteTimer);
  armedClearTimer = armedDeleteTimer = null;
}

function resetSessionView(): void {
  sessionViewEpoch++;
  sessionsDialogActive = $<HTMLDialogElement>('#modal-sessions').open;
  disarmSessionActions();
  showAllConversations = globalDeleteNative = sessionDeleteNative = previewLoading = false;
  dispatchPreview = null;
  sessionFeedback = null;
  $('#modal-sessions-body').replaceChildren();
}

async function loadDispatchPreview(): Promise<void> {
  const dialog = $<HTMLDialogElement>('#modal-sessions');
  if (!state || !dialog.open) return;
  const epoch = ++sessionViewEpoch;
  const global = showAllConversations;
  const cid = state.conversationId;
  const cwd = state.activeCwd;
  disarmSessionActions();
  dispatchPreview = null;
  if (!cwd || (!global && cid === '_global')) {
    renderSessionsModal();
    return;
  }
  previewLoading = true;
  renderSessionsModal();
  const res = await callTool<DispatchPreview>('list_dispatch_conversations', {
    scope: global ? 'all_dispatches' : 'current_chat',
    conversation_id: cid,
    cwd,
  });
  if (epoch !== sessionViewEpoch || !dialog.open || global !== showAllConversations) return;
  previewLoading = false;
  if (res.ok && res.data?.fingerprint && Array.isArray(res.data.conversations) &&
      (global || res.data.conversations.every(c => c.conversationId === cid))) {
    dispatchPreview = res.data;
  } else {
    sessionFeedback = { text: res.error || '无法确认派单范围，请刷新列表。', tone: 'err' };
  }
  renderSessionsModal();
}

function clearScopeKey(key: string): string {
  const global = key === 'all_dispatches';
  return JSON.stringify([
    state?.conversationId, state?.activeCwd, key, key === 'exec' ? activeExecutor() : 'all',
    global ? globalDeleteNative : sessionDeleteNative,
    dispatchPreview?.fingerprint,
  ]);
}

type SessionSummary = DispatchConversation['sessions'][number];

function sessionBadges(task: SessionSummary): string {
  const executor = task.executor || task.requestedExecutor;
  const tag = executor === 'opencode' ? '<span class="badge green">OpenCode</span>'
    : executor === 'codex' ? '<span class="badge blue">Codex</span>' : '<span class="badge">待选</span>';
  const label = task.status === 'pending' && task.needsWorkspaceConfirmation && task.requestedExecutor
    ? '待目录授权' : statusLabel(task.status).text;
  return `${tag}<span>${task.turnCount} 轮 · ${label}</span>`;
}

function renderConversationRows(group: HTMLDetailsElement): void {
  const rows = group.querySelector<HTMLElement>('.sess-children');
  if (!rows) return;
  const conversation = dispatchPreview?.conversations[Number(group.dataset.sessionIndex)];
  if (!group.open || !showAllConversations || !conversation || conversation.conversationId !== group.dataset.cid) {
    rows.replaceChildren();
    return;
  }
  if (rows.hasChildNodes() && rows.dataset.native === String(globalDeleteNative)) return;
  rows.dataset.native = String(globalDeleteNative);
  rows.innerHTML = conversation.sessions.map(t => `<div class="sess-row"><div class="sess-row-info">
    <div class="sess-row-title" title="${esc(t.title)}">${esc(t.title)}</div>
    <div class="sess-row-meta">${sessionBadges(t)}
      ${t.busy || t.status === 'running' ? '<span>保留</span>' : globalDeleteNative && t.nativeDeletable ? '<span>同步删除原生</span>' : ''}
    </div>
    <div class="sess-note sess-path" title="${esc(t.cwd)}">${esc(t.cwd)}</div>
  </div></div>`).join('');
}

function renderSessionsModal(): void {
  const body = $('#modal-sessions-body');
  if (!state) return;
  if (!state.activeCwd) {
    body.innerHTML = '<div class="sess-note">请先在反重力中打开项目，再管理派单记录。</div>';
    $<HTMLButtonElement>('#modal-sessions-refresh').disabled = true;
    return;
  }
  const busy = clearingSessions || deletingTaskIds.size > 0;
  const global = showAllConversations;
  const enableNative = global ? globalDeleteNative : sessionDeleteNative;
  const convs = dispatchPreview?.conversations || [];
  const allSessions = convs.flatMap((c) => c.sessions);
  const exec = activeExecutor();
  const protectedSession = (t: typeof allSessions[number]) => t.busy || t.status === 'running';
  const removable = allSessions.filter(t => !protectedSession(t));
  const turns = (list: typeof allSessions) => list.reduce((total, t) => total + t.turnCount, 0);
  const countByExecutor = (executor: Executor) => allSessions.filter(t => (t.executor || t.requestedExecutor) === executor).length;
  const skips = allSessions.length - removable.length;
  const cwd = state.activeCwd;
  const clearBtn = (key: string, label: string) => {
    const armed = armedClearKey === key && armedClearScope === clearScopeKey(key);
    const targets = key === 'exec' ? removable.filter(t => t.executor === exec) : removable;
    const disabled = busy || !dispatchPreview || !targets.length;
    const executor = key === 'exec' ? (exec === 'codex' ? 'Codex ' : 'OpenCode ') : '';
    const confirm = `确认删除 ${targets.length} 个${executor}会话（${turns(targets)} 轮）？`;
    return `<button type="button" class="btn sm ${armed ? 'danger-solid' : 'danger'}" data-clear-key="${key}" data-clear-exec="${exec}" ${disabled ? 'disabled' : ''}>${clearingSessions ? '清理中…' : armed ? confirm : label}</button>`;
  };
  // Changes to confirmations and progress should not rebuild thousands of
  // session rows. The preview epoch changes on every scope switch or reload.
  const previous = body.querySelector<HTMLElement>('.sess-list');
  const reuse = !!dispatchPreview && previous?.dataset.epoch === String(sessionViewEpoch) &&
    (global || previous.dataset.native === String(enableNative));
  const scroll = previous?.scrollTop || 0;
  const localList = global || reuse ? '' : allSessions.map(t => `<div class="sess-row">
    <div class="sess-row-info">
      <div class="sess-row-title" title="${esc(t.title)}">${esc(t.title)}</div>
      <div class="sess-row-meta">${sessionBadges(t)}
        ${enableNative && t.nativeDeletable ? '<span>同步删除原生</span>' : ''}
      </div>
      ${t.cwd !== cwd ? `<div class="sess-note sess-path" title="${esc(t.cwd)}">${esc(t.cwd)}</div>` : ''}
    </div>
    <button type="button" class="btn sm subtle" data-delete-task="${esc(t.dispatchId)}"></button>
  </div>`).join('');
  const globalList = !global || reuse ? '' : convs.map((c,i) =>
    `<details class="sess-conversation" data-session-index="${i}" data-cid="${esc(c.conversationId)}">
      <summary title="${esc(c.conversationId)}">${esc(c.title)}<small>${c.sessions.length} 个会话${c.conversationId === state?.conversationId ? ' · 当前对话' : ''}</small></summary>
      <div class="sess-children"></div>
    </details>`).join('');
  const counts = `${global ? convs.length + ' 个对话 · ' : ''}${allSessions.length} 个会话 · ${turns(allSessions)} 轮`;
  const nativeCount = removable.filter(t => t.nativeDeletable).length;
  const notice = !removable.length ? '当前会话仍在执行、压缩或受关联任务保护。'
    : `可清理 ${removable.length} 个会话及附件副本${enableNative ? `，其中 ${nativeCount} 个可同步删除原生数据` : '，保留原生会话'}。${skips ? `跳过 ${skips} 个正在执行、压缩或关联的会话。` : ''}删除后无法撤销。`;
  const localScope = `<div class="sess-bound-banner"><strong title="${esc(state.conversationTitle)}">${esc(state.conversationTitle || '当前反重力对话')}</strong>
    <code title="${esc(cwd)}">${esc(cwd.split('/').filter(Boolean).pop() || '当前目录')}</code></div>`;
  const empty = !global && state.conversationId === '_global' ? '尚未绑定当前对话。'
    : previewLoading ? '正在核对派单范围…' : dispatchPreview ? '暂无派单记录' : '请刷新列表后再清理';
  const controls = `
    <label class="sess-check sess-scope">
      <input type="checkbox" id="chk-all-conversations" ${global ? 'checked' : ''} ${busy ? 'disabled' : ''} />
      <span><strong>查看所有派单对话</strong>
      <small>${global ? '跨目录显示全部派单，点击对话可展开。' : '仅显示当前对话和目录的派单。'}</small></span>
    </label>
    ${global ? '' : localScope}
    <div class="sess-stats">
      <span class="badge blue">${counts}</span><span class="badge">Codex ${countByExecutor('codex')}</span>
      <span class="badge green">OpenCode ${countByExecutor('opencode')}</span>
    </div>
    <label class="sess-check">
      <input type="checkbox" id="chk-delete-native" ${enableNative ? 'checked' : ''} ${busy ? 'disabled' : ''} />
      <span><strong>同步删除插件创建的原生会话</strong>
      <small>仅限本插件创建且未被保留记录引用的会话。反重力聊天和 Worktree 文件仍会保留。</small></span>
    </label>
    ${dispatchPreview && allSessions.length ? `<div class="sess-note ${removable.length ? 'warn' : ''}">${notice}</div>` : ''}
    ${removable.length ? '<div class="sess-note">同时移除本面板中对应任务的未发送附件，保留草稿文字和原始文件。</div>' : ''}
    <div class="sess-actions">
      ${global
        ? clearBtn('all_dispatches', '清除所有派单对话')
        : (inOverview() ? '' : clearBtn('exec', '清空当前 ' + (exec === 'codex' ? 'Codex' : 'OpenCode') + ' 会话')) +
          clearBtn('all', '清空当前全部会话')}
    </div>
    ${sessionFeedback ? `<div role="status" class="sess-feedback ${sessionFeedback.tone}">${esc(sessionFeedback.text)}</div>` : ''}
    `;
  if (reuse && previous) {
    while (body.firstChild && body.firstChild !== previous) body.firstChild.remove();
    previous.insertAdjacentHTML('beforebegin', controls);
    if (global) previous.querySelectorAll<HTMLDetailsElement>('details[open]').forEach(renderConversationRows);
  } else {
    body.innerHTML = `${controls}<div class="sess-list" data-epoch="${dispatchPreview ? sessionViewEpoch : ''}" data-native="${enableNative}">
      ${(global ? globalList : localList) || `<div class="sess-note">${empty}</div>`}
    </div>`;
    body.querySelector('.sess-list')!.scrollTop = scroll;
  }
  if (!global) body.querySelectorAll<HTMLButtonElement>('[data-delete-task]').forEach((button, i) => {
    const t = allSessions[i];
    const armed = armedDeleteKey === t.dispatchId;
    const running = protectedSession(t);
    const label = running ? '保留' : deletingTaskIds.has(t.dispatchId) ? '删除中…'
      : armed ? `确认删除 ${t.turnCount} 轮及草稿附件？` : '删除';
    button.classList.toggle('danger', armed);
    button.classList.toggle('subtle', !armed);
    button.disabled = !!running || busy;
    if (button.textContent !== label) button.textContent = label;
  });
  $<HTMLButtonElement>('#modal-sessions-refresh').disabled = busy || previewLoading;
}

// ── Full Paint & State Sync ──────────────────────────────────────────────────
function setActiveTab(tab: ActiveTab): void {
  activeTab = tab;
  document.querySelectorAll<HTMLButtonElement>('.nav-tab').forEach(button => {
    const active = button.dataset.tab === tab;
    button.classList.toggle('active', active);
    button.setAttribute('aria-selected', String(active));
  });
}

function renderAll(allowInPlace = false): void {
  if (!state) return;
  if(inOverview() && !state.batches?.length)setActiveTab('tasks');
  const overview=inOverview();
  const inner=$('#pane-inner');
  $('#composer-dock').hidden=overview;
  inner.hidden=activeTab==='groups';
  automationPanel.update(activeTab === 'groups');
  renderHeaderAndBar();
  if(overview){
    stopStreamLoop();
    $('#side-list').replaceChildren();
    renderedTaskId = renderedTaskStatus = renderedQuestionSig = renderedHeroSig = '';
    if(activeTab==='groups'){
      if(inner.childNodes.length)inner.replaceChildren();
      summaryMarkup='';
    }else renderCollaborationSummary(inner);
    return;
  }
  summaryMarkup='';
  renderSidebarList();
  renderComposerControls();
  if (openPopover !== 'none') renderPopover(true);

  const exec = activeExecutor();
  const task = getSelectedTask(exec);
  const qSig = questionSignature(exec);

  // Zero-flicker fast path: works for BOTH running AND completed tasks whose structural hero/pending/questions did not change!
  if (
    allowInPlace &&
    activeTab === 'tasks' &&
    task &&
    task.dispatchId === renderedTaskId &&
    task.status === renderedTaskStatus &&
    qSig === renderedQuestionSig &&
    computeTaskHeroSig(exec, task) === renderedHeroSig
  ) {
    if (task.summaryOnly) ensureTaskDetail(task);
    if (patchLiveTaskDom(task)) {
      syncStreamLoop();
      return;
    }
  }

  const scroller = $('#pane-main');
  const prevScroll = scroller.scrollTop;

  if (activeTab === 'tasks') renderTasksTab(inner);
  else if (activeTab === 'diff') {
    const filterActive = document.activeElement?.id === 'diff-filter-input';
    renderDiffTab(inner, filterActive);
  } else renderNativeTab(inner);

  if (pendingScroll && activeTab==='tasks' && task?.instanceId===pendingScroll && !task.summaryOnly) {
    scroller.scrollTop=memberScroll.get(pendingScroll) || 0;
    pendingScroll=undefined;
  } else scroller.scrollTop = prevScroll;
  syncStreamLoop();
}

function switchPanelScope(cid: string, cwd: string, suspend = false): void {
  if (!suspend && cid === pinnedConversationId && cwd === pinnedCwd) return;
  if (state) {
    persistDebouncedEffort();
    void flushSettingsSaves();
    parkDraft(true);
  }
  scopeEpoch++;
  queuedCatalog = checkingCatalog = undefined;
  pendingMember=undefined;
  pendingScroll=undefined;
  summaryMarkup='';
  memberScroll.clear();
  closeMemberMenu();
  $('#member-label').textContent=$('#member-pos').textContent=$('#cnt-collab').textContent='';
  $('#btn-member-switch').title='';
  $('#member-bar').hidden=$('#btn-exec-collab').hidden=$('#collab-tabs').hidden=true;
  $('#exec-switch').classList.remove('with-groups');
  $('#personal-tabs').hidden=$('#pane-inner').hidden=false;
  if(inOverview())setActiveTab('tasks');
  automationPanel.reset();
  if (pollTimer) clearTimeout(pollTimer);
  pollTimer = null;
  historyLimit = HISTORY_PAGE_SIZE;
  historyLoading = false;
  pinnedConversationId = cid;
  pinnedCwd = cwd;
  state = null;
  defaultsDraft = null;
  sliderDragging = false;
  $('#effort-slider-wrap').classList.remove('dragging');
  focusedExecutor = null;
  selectedByExecutor = { codex: '', opencode: '' };
  workspaceDiff = null;
  diffRequestVersion++;
  pendingRememberedDirs.clear();
  stagedReverts.clear();
  searchQuery = diffFilter = ocCommandTarget = '';
  renderedTaskId = renderedTaskStatus = renderedQuestionSig = renderedHeroSig = '';
  armedRevertKey = '';
  closeWorktreeDialog();
  sessionHistoryCache.clear();
  lastTurnJumpHtml = '';
  questionErrors.clear();
  streamVersionsByTask.clear();
  stopStreamLoop();
  closeTaskPicker();
  closeTurnJump();
  closePopover();
  clearActionError();
  $<HTMLDialogElement>('#modal-sessions').close();
  $<HTMLDialogElement>('#modal-quota').close();
  $<HTMLDialogElement>('#modal-resources').close();
  $<HTMLDialogElement>('#modal-updates').close();
  resetSessionView();
  resetEditor();
  $('.composer-dock').hidden = true;
  $<HTMLInputElement>('#side-search').value = '';
  for (const id of ['side-list', 'turn-jump-popover', 'composer-popover', 'cnt-codex', 'cnt-opencode']) {
    $('#' + id).replaceChildren();
  }
  $('#btn-turn-jump').hidden = $('#running-pulse').hidden = true;
  $('#spectrum-bar').classList.remove('is-running');
  $('#tab-tasks-label').textContent = '进度';
  $('#tab-tasks').title = '查看任务进度';
  $('#badge-tasks').textContent = $('#badge-diff').textContent = '0';
  delete $('#badge-diff').dataset.sig;
  $('#conv-bind-label').textContent = '正在绑定对话…';
  $('#conv-current').title = '';
  $('#pane-inner').innerHTML = '<div class="empty-state">正在加载当前对话…</div>';
}

function applySnapshot(incoming: SupervisorSnapshot & {batch?: {batchId:string};receipt?: unknown}, applyFocus = false): void {
  if (awaitingExplicitBinding || !incoming?.conversationId) return;
  const cid = incoming.conversationId;
  // A result can populate a previously unbound panel, never move it to another
  // chat. Only a host context change or an explicitly scoped input may do that.
  const bound = pinnedConversationId && (pinnedConversationId !== '_global' || hostContextId === '_global');
  if (bound && cid !== pinnedConversationId) return;
  if (applyFocus && bound && pinnedCwd && incoming.activeCwd !== pinnedCwd) return;
  if (cid !== pinnedConversationId || (state && incoming.activeCwd !== state.activeCwd)) {
    switchPanelScope(cid, incoming.activeCwd);
  }
  pinnedCwd = incoming.activeCwd;
  if (!incoming.changed && state) {
    state.fingerprint = incoming.fingerprint;
    state.serverTimeMs = incoming.serverTimeMs;
    if (incoming.conversationTitle) state.conversationTitle = incoming.conversationTitle;
    renderCurrentConversation();
    syncStreamLoop();
    return;
  }
  const firstSnapshot = !state;
  const previousTask=getSelectedTask();
  const previousMember=memberOf(previousTask);
  const previousGroups=state?.batches;
  const preserveSettings = state && (hasPendingChatSettingsSave() || effortSaveTimer !== null) ? state.settings : null;
  const preserveDefaults = state && settingsQueue.has('_global') ? state.globalDefaults : null;
  if (state?.automationPolicy && incoming.automationPolicy &&
      state.automationPolicy.revision > incoming.automationPolicy.revision) {
    incoming.automationPolicy = state.automationPolicy;
  }
  const prevTasksById = state ? new Map(state.tasks.map((t) => [t.dispatchId, t])) : null;
  const tasks = incoming.tasks.filter((t) => cid !== '_global' && t.conversationId === cid && !t.external);
  const ids = new Set(tasks.map((t) => t.dispatchId));
  state = {
    ...incoming, tasks, externalSessions: [],
    pendingQuestions: incoming.pendingQuestions.filter((q) => q.conversationId === cid && ids.has(q.dispatchId)),
  };
  $('.composer-dock').hidden = false;
  // restoreDraft measures scrollHeight before the first full paint.
  $('.composer-input-row').hidden = cid === '_global' || !state.activeCwd;
  // Prevent a slower poll_state from regressing ANY task behind tickStream's newer revision (including terminal states)!
  for (let i = 0; i < state.tasks.length; i++) {
    const next = state.tasks[i];
    const prev = prevTasksById?.get(next.dispatchId);
    if (prev && !sameTaskInstance(next, prev)) {
      streamVersionsByTask.delete(next.dispatchId);
      sessionHistoryCache.delete(next.dispatchId);
      pendingRememberedDirs.delete(next.dispatchId);
      if (workspaceDiff?.dispatchId === next.dispatchId) workspaceDiff = null;
      if (armedDeleteKey === next.dispatchId) disarmSessionActions();
      continue;
    }
    const prevNewer = Boolean(
      prev &&
        (prev.revision > next.revision ||
          (!prev.summaryOnly && prev.revertPending === next.revertPending && next.summaryOnly &&
            next.executor && getSelectedId(next.executor) === next.dispatchId && prev.revision === next.revision) ||
          (TERMINAL_STATUSES.has(prev.status) && (next.status === 'running' || next.status === 'pending'))),
    );
    if (prevNewer && prev) {
      state.tasks[i] = prev;
    } else if (next.status === 'running' && (!prev || next.revision > prev.revision || prev.summaryOnly)) {
      streamVersionsByTask.delete(next.dispatchId);
    }
  }
  const runningTaskIds = new Set(state.tasks.filter((t) => t.status === 'running').map((t) => t.dispatchId));
  for (const sid of Array.from(streamVersionsByTask.keys())) {
    if (!runningTaskIds.has(sid)) streamVersionsByTask.delete(sid);
  }
  const allTaskIds = new Set(state.tasks.map((t) => t.dispatchId));
  for (const [id, dir] of pendingRememberedDirs) {
    if (!state.tasks.some(t => t.dispatchId === id && t.status === 'pending' && (t.sourceCwd || t.workdir) === dir)) {
      pendingRememberedDirs.delete(id);
    }
  }
  for (const sid of loadingDetails.keys()) {
    if (!allTaskIds.has(sid)) loadingDetails.delete(sid);
  }
  // Keep markers for temporarily hidden tasks. Clear terminal and recycled IDs.
  if (stoppingTasks.size) for (const task of state.tasks) {
    if (stoppingTasks.has(task.dispatchId) && (!taskStopping(task) || TERMINAL_STATUSES.has(task.status))) {
      stoppingTasks.delete(task.dispatchId);
    }
  }
  const openQIds = new Set((state.pendingQuestions || []).filter((q) => q.status === 'open').map((q) => q.questionId));
  for (const qid of Array.from(questionErrors.keys())) {
    if (!openQIds.has(qid)) questionErrors.delete(qid);
  }
  if (preserveDefaults) state.globalDefaults = preserveDefaults;
  if (preserveSettings) {
    state.settings = preserveSettings;
  }
  refreshDefaultsDraft();
  const proposal=applyFocus && incoming.batch?.batchId;
  const implicitGroup=!incoming.receipt && !currentDraft && !previousTask && !inOverview() &&
    (firstSnapshot || !previousGroups?.length) && state.batches?.find(needsAttention);
  const openingGroup=proposal || (implicitGroup && implicitGroup.batchId);
  if (openingGroup) {
    // A batch receipt never retargets the composer at the server's fallback.
    prepareViewSwitch();
    setActiveTab('groups');
  } else if (incoming.focusDispatchId && (!inOverview() || (applyFocus && !!incoming.receipt))) {
    if(applyFocus && incoming.receipt) {
      pendingMember=undefined;
      if(inOverview())setActiveTab('tasks');
    }
    const focused = state.tasks.find((t) => t.dispatchId === incoming.focusDispatchId);
    const requested = focused && directoryExecutor(focused);
    const previous = prevTasksById?.get(incoming.focusDispatchId);
    if (focused && requested && (applyFocus || firstSnapshot) && !currentDraft &&
        (!previous || !sameTaskInstance(previous, focused) || directoryExecutor(previous) !== requested)) {
      // Preview the requested CLI without treating a pending grant as a conversation.
      focusedExecutor = requested;
    } else if (focused && (focused.executor === 'codex' || focused.executor === 'opencode')) {
      // Only let host-initiated open_supervisor (applyFocus=true) override an active selection;
      // periodic poll_state only fills an empty selection so it never hijacks a newly clicked/submitted task.
      if (applyFocus || firstSnapshot) focusedExecutor = focused.executor;
      if (applyFocus || !getSelectedId(focused.executor)) {
        setSelectedId(focused.dispatchId, focused.executor);
      }
    }
  }
  // A new turn may replace the same member, but never route a draft to
  // another task, a recycled dispatch ID or a replacement batch.
  if (!searchQuery && !openingGroup && !incoming.receipt && previousTask && previousMember && !inOverview() &&
      previousTask.dispatchId===getSelectedId() && previousMember.member.instanceId===previousTask.instanceId) {
    const group=state.batches?.find(g=>g.batchId===previousMember.group.batchId && g.createdMs===previousMember.group.createdMs);
    const latest=group?.tasks.find(t=>t.id===previousMember.member.id);
    if(group && latest && latest.instanceId!==previousTask.instanceId && latest.instanceId) {
      const rec=recordFor(latest,group);
      if(rec && (rec.parentDispatchId===previousTask.dispatchId ||
          previousTask.parentDispatchId===rec.dispatchId && state.tasks.some(t=>t.instanceId===previousTask.instanceId && t.status==='aborted')) &&
          rec.executor===previousTask.executor &&
          !currentDraft && !pendingMember && rec.executor) {
        setSelectedId(rec.dispatchId,rec.executor);
      }else if(!state.tasks.some(t=>sameTaskInstance(t,previousTask))){
        prepareViewSwitch();
        setActiveTab('groups');
      }
    } else if(!state.tasks.some(t=>sameTaskInstance(t,previousTask)) && !pendingMember){
      prepareViewSwitch();
      if(state.batches?.length)setActiveTab('groups');
    }
  }
  reconcileSentDrafts();
  if (firstSnapshot && !inOverview()) {
    const scope = draftScope();
    const draft = drafts.get(lastDraft.get(scope) || '');
    lastDraft.delete(scope);
    // A new dispatch receipt explicitly selects that task. Its parked draft,
    // if any, will be restored by renderComposerControls.
    if (draft && !('receipt' in incoming)) {
      const target = draft.target;
      focusedExecutor = target.exec;
      setSelectedId(target.id || '', target.exec);
      restoreDraft(draft);
    }
  }
  renderAll(true);
  if (openingGroup) automationPanel.focusGroup(openingGroup);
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
  streamTarget = '';
  unchangedTicks = 0;
  if (streamTimer) {
    clearTimeout(streamTimer);
    streamTimer = null;
  }
}

function syncStreamLoop(): void {
  if (panelClosed || document.hidden || activeTab !== 'tasks') {
    stopStreamLoop();
    return;
  }
  const task = getSelectedTask();
  if (!task || task.status !== 'running' || task.external) {
    stopStreamLoop();
    return;
  }
  if (streamTarget !== task.dispatchId) {
    stopStreamLoop();
    streamTarget = task.dispatchId;
  }
  if (!streamTimer && !streamInFlight) {
    // Keep low latency during live output, back off when a tool runs silently.
    const delay = unchangedTicks < 4 ? 160 : unchangedTicks < 8 ? 320 : 640;
    streamTimer = window.setTimeout(() => void tickStream(), delay);
  }
}

async function tickStream(): Promise<void> {
  streamTimer = null;
  if (panelClosed || document.hidden || activeTab !== 'tasks' || streamInFlight) return;
  const task = getSelectedTask();
  if (!task || task.status !== 'running' || task.external) return;
  const taskId = task.dispatchId;
  const epoch = scopeEpoch;
  const boundCid = pinnedConversationId || state?.conversationId || '';
  if (!boundCid) return;

  streamInFlight = true;
  try {
    const pending = loadingDetails.get(taskId);
    if (task.summaryOnly && pending && sameTaskInstance(pending,task)) return;
    const res = await callTool<StreamPayload>('stream_task', {
      dispatch_id: taskId,
      last_revision: task.summaryOnly ? 0 : task.revision,
      known_versions: task.summaryOnly ? undefined : streamVersionsByTask.get(taskId),
      conversation_id: boundCid,
      cwd: pinnedCwd || state?.activeCwd || undefined,
    });

    if (epoch !== scopeEpoch || streamTarget !== taskId) return;
    if (!res.ok && res.error?.includes('已删除或替换')) {
      stopStreamLoop();
      void pollNow(false);
      return;
    }
    unchangedTicks = res.ok && res.data?.changed ? 0 : Math.min(8, unchangedTicks + 1);
    if (res.ok && res.data && res.data.changed) {
      // Re-resolve live task from latest state in case applySnapshot replaced state mid-request
      const liveTask = state?.tasks.find((t) => t.dispatchId === taskId);
      if (!liveTask || !sameTaskInstance(task, liveTask) || getSelectedTask()?.dispatchId !== taskId) return;
      const d = res.data;
      const prevStatus = liveTask.status;
      const applied = applyStreamDelta(liveTask, d);
      if (!applied) return;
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
  if (panelClosed || document.hidden || awaitingExplicitBinding) return;
  const tasks = state?.tasks || [];
  const hasCompacting = pendingCompactions.size > 0 || tasks.some((t) => t.compactingState === 'running' || t.compactingState === 'queued');
  const hasActive = tasks.some((t) => t.status === 'running' || t.status === 'pending') ||
    state?.batches?.some(b=>['queued','running','stopping'].includes(b.status));
  // Compaction is driven by polling for idle tasks, so refresh faster while a ring/spinner is active.
  const delay = hasCompacting ? 800 : hasActive ? 2500 : 4500;
  pollTimer = window.setTimeout(() => void pollNow(false), delay);
}

let pollQueueWaiters: Array<(res: { ok: boolean; error?: string }) => void> = [];

async function pollNow(forceCapabilities = false): Promise<{ ok: boolean; error?: string }> {
  if (panelClosed) return { ok: false, error: '面板已关闭' };
  if (awaitingExplicitBinding) return { ok: false, error: '尚未确认当前对话。' };
  if (pollInFlight) {
    pollQueued = true;
    if (forceCapabilities) pollQueuedForce = true;
    return new Promise((resolve) => {
      pollQueueWaiters.push(resolve);
    });
  }
  pollInFlight = true;
  // Coalesce menu opens with queued polling. A switch must never wake the old CLI.
  const inspectExecutor = state ? activeExecutor() : undefined;
  checkingCatalog = forceCapabilities || queuedCatalog === inspectExecutor ? inspectExecutor : undefined;
  queuedCatalog = undefined;
  if (forceCapabilities) $('#btn-refresh').classList.add('spinning');
  const epoch = scopeEpoch;
  const savedVersion = savedSettingsVersion;
  const groupsAtRequest = batchReceiptVersion;
  const reqCid = pinnedConversationId || '';
  const reqCwd = pinnedCwd || '';
  const reqQuery = searchQuery;
  const reqLimit = historyLimit;
  let result: { ok: boolean; error?: string } = { ok: true };
  try {
    const selected=getSelectedTask();
    const pinnedMember = pendingMember?.dispatchId ||
      (!reqQuery && selected?.batchId && selected.instanceId ? selected.dispatchId : undefined);
    const focus=pinnedMember || (inOverview()?'':getSelectedId());
    const res = await callTool<SupervisorSnapshot>('poll_state', {
      conversation_id: reqCid,
      history_scope: 'current',
      query: reqQuery,
      history_limit: reqLimit,
      cwd: reqCwd,
      focus_dispatch_id: focus,
      ...(pinnedMember?{member_focus:true}:inOverview()?{overview:true}:{}),
      focus_revision: state?.tasks.find(t => t.dispatchId === focus && !t.summaryOnly)?.revision || undefined,
      last_fingerprint: forceCapabilities || pendingMember ? '' : state?.fingerprint || '',
      refresh_capabilities: forceCapabilities,
      inspect_executor: inspectExecutor,
      ...(checkingCatalog && !forceCapabilities ? { inspect_on_demand: true } : {}),
    });
    const staleContext = epoch !== scopeEpoch || reqQuery !== searchQuery || reqLimit !== historyLimit ||
      (reqCid && (pinnedConversationId || '') !== reqCid) ||
      (reqCwd && (pinnedCwd || '') !== reqCwd) ||
      (!reqCid && Boolean(pinnedConversationId) && Boolean(res.data?.conversationId) && res.data!.conversationId !== pinnedConversationId);
    if (staleContext) {
      result = { ok: true };
    } else if (groupsAtRequest !== batchReceiptVersion) {
      // A new host proposal or confirmed group edit supersedes an older
      // snapshot. Discard it and coalesce a fresh read with queued polling.
      pollQueued = true;
      if (state) state.fingerprint = '';
    } else if (res.ok && res.data) {
      if (state && savedVersion !== savedSettingsVersion) {
        // This poll started before a confirmed save. Keep its task updates only.
        res.data.settings = state.settings;
        res.data.globalDefaults = state.globalDefaults;
        res.data.inheritsGlobalDefaults = state.inheritsGlobalDefaults;
      }
      applySnapshot(res.data, false);
      result = { ok: true };
    } else if (!res.ok) {
      const errMsg = res.error || '刷新状态失败';
      result = { ok: false, error: errMsg };
      showActionError(errMsg);
      if (!state) {
        $('#pane-inner').innerHTML = `<div class="empty-state" style="padding:36px 16px"><p>加载失败：${esc(res.error || '无法连接 Agent监管器 服务')}</p></div>`;
      }
    }
  } finally {
    pollInFlight = false;
    checkingCatalog = undefined;
    $('#btn-refresh').classList.remove('spinning');
    if (pollQueued) {
      const nextForce = pollQueuedForce;
      const waiters = pollQueueWaiters;
      pollQueued = false;
      pollQueuedForce = false;
      pollQueueWaiters = [];
      void pollNow(nextForce).then((nextRes) => {
        for (const w of waiters) w(nextRes);
      });
    } else {
      scheduleNextPoll();
    }
  }
  return result;
}

// ── Effort Slider Pointer & Keyboard Interaction ─────────────────────────────
function wireEffortSlider(): void {
  const wrap = $('#effort-slider-wrap');
  const track = $('#effort-track');

  const ratioFromClientX = (clientX: number): number => {
    const rect = track.getBoundingClientRect();
    const knob = rect.height || 22;
    const usable = rect.width - knob;
    if (usable <= 0) return 0;
    return Math.max(0, Math.min(1, (clientX - rect.left - knob / 2) / usable));
  };

  const indexFromClientX = (clientX: number): number => {
    const count = Math.max(2, sliderStops.length);
    return Math.round(ratioFromClientX(clientX) * (count - 1));
  };

  const commitSlider = (nextIdx: number, immediateSave = false) => {
    if (automaticTurn() || sliderStops.length === 1) return;
    const clamped = Math.max(0, Math.min(sliderStops.length - 1, nextIdx));
    if (clamped === sliderIndex && !immediateSave) return;
    const changed = clamped !== sliderIndex;
    sliderIndex = clamped;
    paintEffortSlider(changed);

    const level = sliderStops[sliderIndex] || '';
    if (!state) return;
    if (effortSaveTimer !== null) clearTimeout(effortSaveTimer);
    pendingEffort = activeExecutor() === 'codex' ? {codexEffort:level} : {opencodeVariant:level};
    effortSaveTimer = window.setTimeout(persistDebouncedEffort, 160);
    if (immediateSave) persistDebouncedEffort();
  };

  track.addEventListener('pointerdown', (ev) => {
    if (automaticTurn() || sliderStops.length === 1) return;
    sliderDragging = true;
    wrap.classList.add('dragging');
    track.setPointerCapture(ev.pointerId);
    persistDebouncedEffort();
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
function wireEvents() {
  wireEffortSlider();
  automationPanel = wireAutomationPanel({
    current: () => state,
    call: callTool,
    copy: copyText,
    sendMessage: async (text:string) => {
      if (!app.getHostCapabilities()?.message || !state || panelClosed || awaitingExplicitBinding ||
          document.hidden || !pinnedConversationId || pinnedConversationId==='_global' ||
          pinnedConversationId!==state.conversationId || (hostContextId && hostContextId!==pinnedConversationId)) return false;
      try {
        const result = await app.request<{isError?:boolean}>({
          method:'ui/message', params:{role:'user', content:[{type:'text',text}]},
        });
        return !!result && !result.isError;
      } catch { return false; }
    },
    beforeOpen: () => { closePopover(); closeTurnJump(); closeTaskPicker(); },
    repaint: () => { batchReceiptVersion++; renderAll(true); },
    refresh: async () => {
      if (state) state.fingerprint = '';
      return (await pollNow(false)).ok;
    },
    view: item => { void enterMember(item); },
  });
  const updates = wireUpdates(
    args => callTool<UpdateSnapshot>('manage_updates', args),
    app,
    () => {
      closePopover();
      closeTurnJump();
      closeTaskPicker();
    },
    () => {
      if (state) state.fingerprint = '';
      void pollNow(false);
    },
  );
  wireResourceMonitor(
    (action, mode) => callTool<ResourceSnapshot>('resource_monitor', { action, mode }),
    () => {
      closePopover();
      closeTurnJump();
      closeTaskPicker();
    },
  );

  $('#defaults-cancel').addEventListener('click', () => {
    if (state?.conversationId !== '_global') return;
    closePopover();
    defaultsDraft = null;
    refreshDefaultsDraft();
    renderAll();
  });
  $('#defaults-save').addEventListener('click', () => {
    if (state?.conversationId !== '_global' || !defaultsDraft || invalidDefaultsDraft() || settingsQueue.has('_global')) return;
    closePopover();
    const { patch } = defaultsDraft;
    defaultsDraft = null;
    applySettingsOptimistic(patch, 'global');
    void flushSettingsSaves();
  });

  $('#btn-exec-collab').onclick=()=>enterOverview(memberOf(getSelectedTask())?.group.batchId);
  $('#btn-member-back').onclick=()=>enterOverview(memberOf(getSelectedTask())?.group.batchId);
  $('#btn-member-switch').onclick=()=>{
    if(!$('#member-menu').hidden){closeMemberMenu();return;}
    closeTaskPicker();closeTurnJump();closePopover();
    $('#member-menu').hidden=false;
    $('#btn-member-switch').setAttribute('aria-expanded','true');
    renderMemberMenu();
    $('#member-menu button[aria-current=true]')?.focus({preventScroll:true});
  };

  // Browsing a different CLI must never mutate chat defaults or invalidate
  // the revision held by a pending confirmation or queued group member.
  for (const id of ['#btn-exec-codex', '#btn-exec-opencode']) {
    $(id).addEventListener('click', ev => {
      if (!state) return;
      const target = (ev.currentTarget as HTMLButtonElement).dataset.exec as Executor;
      const changing = target !== activeExecutor() || inOverview();
      if(changing)prepareViewSwitch();
      else {closePopover();closeTaskPicker();closeTurnJump();closeMemberMenu();pendingMember=undefined;}
      if(inOverview())setActiveTab('tasks');
      focusedExecutor = target;
      renderAll();
      if(changing && activeTab==='tasks')$('#pane-main').scrollTop=memberScroll.get(getSelectedTask()?.instanceId || '') || 0;
      void pollNow(false);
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

  // Top-bar conversation history jump popover toggle
  $('#btn-turn-jump').addEventListener('click', (ev) => {
    ev.stopPropagation();
    const next = !turnJumpOpen;
    if (next) {
      closePopover();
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

  // Only the explicitly expanded cleanup dialog can load cross-conversation data.
  const sessionsDialog = $<HTMLDialogElement>('#modal-sessions');
  $('#btn-sessions').addEventListener('click', () => {
    if (!state || sessionsDialog.open) return;
    closePopover();
    closeTurnJump();
    closeTaskPicker();
    resetSessionView();
    sessionsDialog.showModal();
    sessionsDialogActive = true;
    // Ignore history search and paging here. This is the server's exact deletion scope.
    void loadDispatchPreview();
  });
  // Native close events can arrive after the next click. Clear the old
  // modal's preview now, without invalidating a later quick-delete request.
  const closeSessions = () => {
    if (sessionsDialog.open) sessionsDialog.close();
    if (!sessionsDialogActive) return;
    resetSessionView();
    renderAll(false);
  };
  sessionsDialog.addEventListener('close', () => { if (!sessionsDialog.open) closeSessions(); });
  sessionsDialog.addEventListener('cancel', ev => { ev.preventDefault(); closeSessions(); });
  $('#session-batches').onclick=()=>{
    if(!state?.batches?.length || clearingSessions)return;
    closeSessions();
    enterOverview();
  };
  $('#modal-sessions-close').addEventListener('click', closeSessions);
  $('#modal-sessions-ok').addEventListener('click', closeSessions);
  $('#modal-sessions-refresh').addEventListener('click', () => {
    if (clearingSessions) return;
    sessionFeedback = null;
    void loadDispatchPreview();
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
    const r = await pollNow(true);
    if (state) {
      quotaFeedback = r.ok
        ? `已于 ${new Date().toLocaleTimeString('zh-CN', { hour12: false })} 刷新`
        : `刷新失败：${r.error || '请稍后重试'}`;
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
    if (state?.conversationId === '_global') return openPermissionDialog();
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
    recordDraft();
    renderComposerControls();
  });
  $('#btn-composer-mode').addEventListener('click', () => {
    const task = getSelectedTask();
    const hasResumable = isResumableTask(task) || task?.workspaceKind === 'discarded';
    if (hasResumable) {
      composerMode = composerMode === 'auto' ? 'new-write' : composerMode === 'new-write' ? 'new-readonly' : 'auto';
    } else {
      composerMode = composerMode === 'new-readonly' ? 'auto' : 'new-readonly';
    }
    recordDraft();
    renderComposerControls();
    $<HTMLTextAreaElement>('#composer-input').focus();
  });

  // Tabs (pure local 0ms switch!)
  document.querySelectorAll<HTMLButtonElement>('.nav-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      if(btn.closest('[hidden]'))return;
      pendingMember=undefined;
      closeMemberMenu();
      rememberMemberScroll();
      setActiveTab((btn.dataset.tab as ActiveTab) || 'tasks');
      renderAll();
      if(inOverview())$('#pane-main').scrollTop=0;
      else if(activeTab==='tasks' && memberOf(getSelectedTask())) {
        $('#pane-main').scrollTop=memberScroll.get(getSelectedTask()?.instanceId || '') || 0;
      }
    });
  });

  // Sidebar search (non-blocking cached poll)
  let searchTimer: number | null = null;
  $('#side-search').addEventListener('input', (ev) => {
    pendingMember=undefined;
    searchQuery = (ev.target as HTMLInputElement).value;
    historyLimit = HISTORY_PAGE_SIZE;
    historyLoading = false;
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
      if (el.dataset.sessionIndex !== undefined) {
        renderConversationRows(el as HTMLDetailsElement);
        return;
      }
      if (el.dataset.stepKey) {
        if (isOpen) userOpenKeys.add(el.dataset.stepKey);
        else userOpenKeys.delete(el.dataset.stepKey);
      }
      // Lazy-hydrate collapsed activity rows on first expand!
      if (isOpen && el.dataset.foldTask) {
        const listEl = el.querySelector<HTMLElement>('#live-act-list');
        if (listEl && listEl.dataset.populated === '0') {
          const curTask = state?.tasks.find((t) => t.dispatchId === el.dataset.foldTask) || getSelectedTask();
          if (curTask && curTask.events.length > 0) {
            listEl.innerHTML = curTask.events.map(renderSingleActivityRow).join('');
            listEl.dataset.populated = '1';
          }
        }
      }
      if (el.dataset.planKey) {
        if (isOpen) userClosedPlanKeys.delete(el.dataset.planKey);
        else userClosedPlanKeys.add(el.dataset.planKey);
      } else if (el.dataset.diffKey) {
        const dk = el.dataset.diffKey;
        const file = diffCardFiles.get(el);
        const code = el.querySelector<HTMLElement>('.diff-code');
        if (!file || !code) return;
        if (!isOpen) code.replaceChildren();
        else if (!code.hasChildNodes()) code.innerHTML = renderDiffLines(file.patch, file.path);
        if (el.dataset.autoOpen === 'true') {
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
  $('#native-permissions').addEventListener('cancel', ev => {
    ev.preventDefault();
    closePopover();
  });
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      if(!$('#member-menu').hidden){closeMemberMenu();$('#btn-member-switch').focus();}
      closePopover();
      closeTurnJump();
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
      !target.closest('#native-permissions') &&
      !target.closest('#btn-pick-model') &&
      !target.closest('#btn-exec-extra') &&
      !target.closest('#btn-codex-perm') &&
      !target.closest('[data-open-perm-pop]')
    ) {
      closePopover();
    }
    if(!$('#member-menu').hidden && !target.closest('#member-bar'))closeMemberMenu();
    if (turnJumpOpen && !target.closest('#turn-jump-popover') && !target.closest('#btn-turn-jump')) {
      closeTurnJump();
    }
    if (taskPickerOpen && !target.closest('#task-picker')) {
      taskPickerOpen = false;
      const menu = document.getElementById('task-picker-menu');
      const btn = document.getElementById('btn-task-picker');
      if (menu) menu.hidden = true;
      if (btn) btn.setAttribute('aria-expanded', 'false');
    }

    if (target.closest('[data-load-history]')) {
      await loadMoreHistory();
      return;
    }

    // Custom dark session dropdown toggle & pick
    if (target.closest('#btn-task-picker')) {
      ev.stopPropagation();
      const next = !taskPickerOpen;
      if (next) {
        closePopover();
        closeTurnJump();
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
      selectTask(pickSessBtn.dataset.pickSession);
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
        selectTask(did);
        renderAll(false);
      } else {
        selectedExtTurnById.set(did, idx);
        renderTurnJumpButtonAndPopover();
        renderTasksTabPreservingScroll();
      }
      if (activeTab==='tasks') $('#pane-inner').scrollIntoView({block:'start'});
      else $('#pane-main').scrollTop = 0;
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
        const nextVar = curVar && mObj && !mObj.efforts.includes(curVar) ? '' : curVar;
        applySettingsOptimistic(
          { opencodePolicy: 'custom', opencodeModel: mId, opencodeVariant: nextVar },
          'chat',
          `模型：${mId}`,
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
        const defId = state && openCodeDefaults(state.settings).model;
        const defObj = state?.opencodeModels.find(m => defId ? m.id === defId : m.isDefault);
        const curVar = state?.settings.opencodeVariant || '';
        const nextVar = curVar && defObj && !defObj.efforts.includes(curVar) ? '' : curVar;
        applySettingsOptimistic({ opencodePolicy: 'inherit', opencodeModel: '', opencodeVariant: nextVar }, 'chat', '已切回 OpenCode CLI 默认模型');
      }
      return;
    }

    // Popover: OpenCode Agent (0ms instant!)
    const pickAgent = target.closest<HTMLButtonElement>('[data-pick-agent]');
    if (pickAgent?.dataset.pickAgent) {
      const ag = pickAgent.dataset.pickAgent;
      closePopover();
      const patch: Partial<GlobalDefaults> = { opencodeAgent: ag };
      if (state?.settings.opencodePolicy === 'inherit' && state.settings.opencodeVariant) {
        const id = openCodeDefaults({ ...state.settings, opencodeAgent: ag }).model;
        const selected = state.opencodeModels.find(m => m.id === id);
        if (selected && !selected.efforts.includes(state.settings.opencodeVariant)) patch.opencodeVariant = '';
      }
      applySettingsOptimistic(patch, 'chat', `Agent：${ag}`);
      return;
    }

    // Open Codex session permission popover from approval card / model popover / native tab
    if (target.closest('[data-open-perm-pop]') && state) {
      ev.stopPropagation();
      if (state.conversationId === '_global' || target.closest('[aria-controls="native-permissions"]')) {
        return openPermissionDialog();
      }
      closePopover();
      togglePopover('permission');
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
        'read-only': { codexSandbox: 'read-only', codexApproval: 'never' },
      };
      const patch = presetMap[pid];
      if (patch) {
        choosePermission(patch);
      }
      return;
    }
    const setSbBtn = target.closest<HTMLButtonElement>('[data-set-sandbox]');
    if (setSbBtn?.dataset.setSandbox) {
      const sandbox = setSbBtn.dataset.setSandbox as CodexSandbox;
      const fromReadOnly = (globalPermissionDraft?.selected ?? state?.settings)?.codexSandbox === 'read-only';
      choosePermission({
        codexSandbox: sandbox,
        ...(sandbox === 'read-only' ? { codexApproval: 'never' } : fromReadOnly ? { codexApproval: 'on-request' } : {}),
      });
      return;
    }
    const setApBtn = target.closest<HTMLButtonElement>('[data-set-approval]');
    if (setApBtn?.dataset.setApproval && (globalPermissionDraft?.selected ?? state?.settings)?.codexSandbox !== 'read-only') {
      choosePermission({ codexApproval: setApBtn.dataset.setApproval as CodexApproval });
      return;
    }
    if (target.closest('[data-save-perm-global]') && state) {
      const base = globalPermissionDraft?.base;
      const defaults = state.globalDefaults;
      if (base && (base.codexSandbox !== defaults.codexSandbox || base.codexApproval !== defaults.codexApproval)) {
        const cx = state.executors.codex;
        const latest = describeCodexPermission(defaults.codexSandbox, defaults.codexApproval, cx.defaultSandbox, cx.defaultApproval);
        closePopover();
        showActionError(`其他窗口已修改默认权限，当前为「${latest.summary}」。请重新打开并核对权限。`);
        return;
      }
      const selected = globalPermissionDraft?.selected ?? state.settings;
      closePopover();
      applySettingsOptimistic(
        { codexSandbox: selected.codexSandbox, codexApproval: selected.codexApproval },
        'global',
      );
      return;
    }
    if (target.closest('[data-save-as-global]') && openPopover === 'model' && state && state.conversationId !== '_global') {
      if (activeExecutor() === 'opencode' && openCodeSelectionIssue(state.settings)) return;
      persistDebouncedEffort();
      const { codexPolicy, codexModel, codexEffort, opencodePolicy, opencodeModel, opencodeVariant } = state.settings;
      const model = activeExecutor() === 'codex'
        ? { codexPolicy, codexModel, codexEffort }
        : { opencodePolicy, opencodeModel, opencodeVariant };
      closePopover();
      applySettingsOptimistic(model, 'global');
      return;
    }

    // Select task
    const selBtn = target.closest<HTMLButtonElement>('[data-select-task]');
    if (selBtn?.dataset.selectTask) {
      selectTask(selBtn.dataset.selectTask);
      renderAll();
      return;
    }

    // Confirm pending / Cancel / Delete / Compact / Fork / Questions / Diff / OpenCode actions
    const confBtn = target.closest<HTMLButtonElement>('[data-confirm-exec]');
    if (confBtn?.dataset.confirmExec && confBtn.dataset.confirmId) {
      const id = confBtn.dataset.confirmId;
      const task = state?.tasks.find(t => t.dispatchId === id && t.status === 'pending');
      if (!state || !task || confirmingIds.has(id) || taskStopping(task)) return;
      const epoch = scopeEpoch;
      const executor = confBtn.dataset.confirmExec as Executor;
      const requested = directoryExecutor(task);
      if ((requested && requested !== executor) || !state.executors[executor]?.available) return;
      const targetCwd = task.sourceCwd || task.workdir;
      const remember = Boolean(task.needsWorkspaceConfirmation && pendingRememberedDirs.get(id) === targetCwd);
      confirmingIds.add(id);
      renderTasksTabPreservingScroll();
      try {
        const settings = await confirmedDispatchSettings(epoch);
        if (!settings || epoch !== scopeEpoch) return;
        const res = await callTool('confirm_pending', {
          dispatch_id: id, expected_instance_id:task.instanceId,
          executor,
          conversation_id: state.conversationId,
          cwd: state.activeCwd,
          settings_revision: settings.updatedMs,
          remember_directory: remember,
        }, () => {
          const pending = state?.tasks.find(t => sameTaskInstance(t, task) && t.status === 'pending');
          const missing = pending && executor === 'opencode' && missingPendingOpenCode(pending);
          if (missing) throw new Error(missing);
          if (!state || epoch !== scopeEpoch || !pending || (pending.sourceCwd || pending.workdir) !== targetCwd ||
              pending.needsWorkspaceConfirmation !== task.needsWorkspaceConfirmation ||
              directoryExecutor(pending) !== requested || !state.executors[executor].available) {
            throw new Error('待确认任务已变更，请刷新并核对执行器和工作目录。');
          }
        });
        if (epoch !== scopeEpoch) return;
        if (res.ok) {
          clearActionError();
          pendingRememberedDirs.delete(id);
          if (!currentDraft) {
            focusedExecutor = executor;
            setSelectedId(id, executor);
          }
        } else showActionError(`启动任务失败：${res.error || '未知错误'}`);
        state.fingerprint = '';
        await pollNow(false);
      } finally {
        confirmingIds.delete(id);
        if (epoch === scopeEpoch && activeTab === 'tasks') renderAll(false);
      }
      return;
    }
    const cancelBtn = target.closest<HTMLButtonElement>('[data-cancel-task]');
    if (cancelBtn?.dataset.cancelTask) {
      await stopTask(cancelBtn.dataset.cancelTask);
      return;
    }
    const delBtn = target.closest<HTMLButtonElement>('[data-delete-task]');
    if (delBtn?.dataset.deleteTask) {
      const targetId = delBtn.dataset.deleteTask;
      if (!state || showAllConversations || deletingTaskIds.has(targetId) || clearingSessions || previewingDeleteId) return;
      const inDialog = sessionsDialog.open && sessionsDialog.contains(delBtn);
      if (sessionsDialog.open && (!inDialog || !dispatchPreview)) return;
      if (!inDialog && getSelectedTask()?.dispatchId !== targetId) return;
      const epoch = scopeEpoch;
      const viewEpoch = sessionViewEpoch;
      // Require two-step confirmation for single-task deletion just like bulk clear & worktree actions.
      if (armedDeleteKey !== targetId || (!inDialog && !singleDeletePreview)) {
        disarmSessionActions();
        if (!inDialog) {
          previewingDeleteId = targetId;
          renderAll(false);
          const res = await callTool<SingleDeletePreview>('list_dispatch_conversations', {
            scope: 'current_chat', dispatch_id: targetId, conversation_id: state.conversationId, cwd: state.activeCwd,
          });
          if (epoch !== scopeEpoch || viewEpoch !== sessionViewEpoch || previewingDeleteId !== targetId) return;
          previewingDeleteId = '';
          const selected = getSelectedTask();
          if (selected?.dispatchId !== targetId) return renderAll(false);
          const data = res.data;
          if (!res.ok || !data?.fingerprint || data.dispatchId !== targetId || data.createdMs !== selected.createdMs ||
              !Number.isSafeInteger(data.turnCount) || data.turnCount < 1) {
            showActionError(res.error || '无法确认删除范围，请刷新后重试。');
            return renderAll(false);
          }
          singleDeletePreview = data;
        }
        armedDeleteKey = targetId;
        if (armedDeleteTimer) clearTimeout(armedDeleteTimer);
        armedDeleteTimer = window.setTimeout(() => {
          armedDeleteKey = '';
          singleDeletePreview = undefined;
          armedDeleteTimer = null;
          renderAll(false);
          if ($<HTMLDialogElement>('#modal-sessions').open) renderSessionsModal();
        }, 4000);
        renderAll(false);
        if ($<HTMLDialogElement>('#modal-sessions').open) renderSessionsModal();
        return;
      }
      const confirmed = inDialog ? dispatchPreview?.fingerprint : singleDeletePreview?.fingerprint;
      disarmSessionActions();
      if (!confirmed) return;
      const selected = state.tasks.find(t => t.dispatchId === targetId);
      const releaseDrafts = draftAttachmentRelease(state.tasks.filter(t =>
        t.dispatchId === targetId || (selected?.nativeSessionId && selected.executor === t.executor &&
          t.nativeSessionId === selected.nativeSessionId)));
      deletingTaskIds.add(targetId);
      delBtn.disabled = true;
      sessionFeedback = { text: '正在删除会话…', tone: 'info' };
      if ($<HTMLDialogElement>('#modal-sessions').open) renderSessionsModal();
      try {
        const res = await callTool<{ ok?: boolean; message?: string; deletedInstanceIds?: string[] }>('delete_task', {
          dispatch_id: targetId,
          cleanup_worktree: false,
          delete_native: inDialog && sessionDeleteNative,
          preview_fingerprint: confirmed,
          conversation_id: pinnedConversationId || state?.conversationId || '',
          cwd: pinnedCwd || state?.activeCwd || '',
        });
        const succeeded = res.ok && res.data?.ok !== false;
        const deleted = succeeded ? releaseDrafts(res.data?.deletedInstanceIds) : null;
        if (scopeEpoch !== epoch) return;
        if (viewEpoch !== sessionViewEpoch) {
          state.fingerprint = '';
          void pollNow(false);
          return;
        }
        if (succeeded) {
          if (state) {
            state.tasks = state.tasks.filter(t => deleted
              ? !t.instanceId || !deleted.has(t.instanceId)
              : t.dispatchId !== targetId &&
                !(selected?.nativeSessionId && t.executor === selected.executor && t.nativeSessionId === selected.nativeSessionId));
            state.externalSessions = [];
            state.fingerprint = '';
          }
          if (!state.tasks.some(t => t.dispatchId === targetId)) {
            if (selectedByExecutor.codex === targetId) selectedByExecutor.codex = '';
            if (selectedByExecutor.opencode === targetId) selectedByExecutor.opencode = '';
          }
          const msg = res.data?.message || '已删除会话记录';
          sessionFeedback = { text: msg, tone: 'ok' };
          clearActionError();
          renderAll(false);
          if (inDialog) await loadDispatchPreview();
          if (epoch === scopeEpoch) await pollNow(false);
        } else {
          const errMsg = res.data?.message || res.error || '删除失败（请先在插件管理中重载 Agent监管器 MCP 服务）';
          sessionFeedback = { text: errMsg, tone: 'err' };
          if (inDialog) dispatchPreview = null;
          else showActionError(errMsg);
        }
      } finally {
        deletingTaskIds.delete(targetId);
        delBtn.disabled = false;
        if (!inDialog && scopeEpoch === epoch) renderAll(false);
        if ($<HTMLDialogElement>('#modal-sessions').open) renderSessionsModal();
      }
      return;
    }

    const clearBtnEl = target.closest<HTMLButtonElement>('[data-clear-key]');
    if (clearBtnEl?.dataset.clearKey) {
      if (!state || !sessionsDialog.open || clearingSessions || deletingTaskIds.size) return;
      const key = clearBtnEl.dataset.clearKey;
      const global = key === 'all_dispatches';
      if (key === 'exec' && clearBtnEl.dataset.clearExec !== activeExecutor()) {
        disarmSessionActions();
        renderSessionsModal();
        return;
      }
      if (!global && state.conversationId === '_global') return;
      if (global !== showAllConversations || !dispatchPreview) return;
      const scopeKey = clearScopeKey(key);
      if (armedClearKey !== key || armedClearScope !== scopeKey) {
        disarmSessionActions();
        armedClearKey = key;
        armedClearScope = scopeKey;
        armedClearTimer = window.setTimeout(() => {
          armedClearKey = armedClearScope = '';
          armedClearTimer = null;
          if (sessionsDialog.open) renderSessionsModal();
        }, 5000);
        renderSessionsModal();
        return;
      }
      disarmSessionActions();
      const epoch = sessionViewEpoch;
      const args = {
        scope: global ? 'all_dispatches' : key === 'exec' ? 'executor' : 'current_chat',
        executor: key === 'exec' ? activeExecutor() : 'all',
        delete_native: global ? globalDeleteNative : sessionDeleteNative,
        cleanup_worktrees: false,
        conversation_id: state.conversationId,
        cwd: state.activeCwd,
        preview_fingerprint: dispatchPreview.fingerprint,
      };
      const deleting = new Set(dispatchPreview.conversations
        .filter(c => c.conversationId === state?.conversationId)
        .flatMap(c => c.sessions.filter(t => !t.busy && t.status !== 'running' &&
          (key !== 'exec' || t.executor === args.executor)).map(t => t.dispatchId)));
      const deletingSessions = new Set(state.tasks.filter(t => deleting.has(t.dispatchId) && t.nativeSessionId)
        .map(t => JSON.stringify([t.executor, t.nativeSessionId])));
      const releaseDrafts = draftAttachmentRelease(state.tasks.filter(t => deleting.has(t.dispatchId) ||
        deletingSessions.has(JSON.stringify([t.executor, t.nativeSessionId]))));
      clearingSessions = true;
      sessionFeedback = { text: '正在清理派单记录…', tone: 'info' };
      renderSessionsModal();
      try {
        const res = await callTool<{ message?: string; failed?: string[]; deletedInstanceIds?: string[] }>('clear_sessions', args);
        if (res.ok) releaseDrafts(res.data?.deletedInstanceIds, !!res.data?.failed?.length);
        if (state) state.fingerprint = '';
        void pollNow(false);
        if (epoch !== sessionViewEpoch || !sessionsDialog.open) return;
        sessionFeedback = res.ok
          ? { text: res.data?.message || '清理完成', tone: res.data?.failed?.length ? 'err' : 'ok' }
          : { text: res.error || '清理失败，请刷新后重试。', tone: 'err' };
        dispatchPreview = null;
        if (res.ok) await loadDispatchPreview();
      } finally {
        clearingSessions = false;
        if (sessionsDialog.open) renderSessionsModal();
      }
      return;
    }

    const cmpBtn = target.closest<HTMLButtonElement>('[data-compact]');
    if (cmpBtn?.dataset.compact) {
      const epoch = scopeEpoch;
      const compactDid = cmpBtn.dataset.compact;
      const compactAction = cmpBtn.dataset.caction || 'start';
      const compactTask = state?.tasks.find((t) => t.dispatchId === compactDid);
      if (!compactTask) return;
      const key = compactionKey(compactTask);
      if (pendingCompactions.has(key)) return;
      pendingCompactions.add(key);
      paintCompactingUi(compactTask);
      try {
        const res = await callTool('compact_context', {
          dispatch_id: compactDid,
          action: compactAction,
          conversation_id: pinnedConversationId || state?.conversationId || '',
          cwd: pinnedCwd || state?.activeCwd || '',
        });
        if (epoch !== scopeEpoch) return;
        if (res.ok) clearActionError();
        else if (res.error?.includes('MCP 请求') && res.error.includes('超时')) {
          showActionError('暂未收到压缩确认，正在核对会话状态，请勿重复提交。', 3000);
        } else showActionError(`压缩上下文失败：${res.error || '未知错误'}`);
        if (state) state.fingerprint = '';
        await pollNow(false);
      } finally {
        pendingCompactions.delete(key);
        const current = getSelectedTask();
        if (current && compactionKey(current) === key) paintCompactingUi(current);
      }
      return;
    }
    const forkBtn = target.closest<HTMLButtonElement>('[data-fork]');
    if (forkBtn?.dataset.fork) {
      const original=getSelectedTask();
      if(!original || original.reviewTarget || original.memberQueued || staleCheckout(original) || original.dispatchId!==forkBtn.dataset.fork)return;
      const epoch = scopeEpoch;
      const exec = activeExecutor();
      forkBtn.disabled = true;
      try {
        const res = await callTool<{ newDispatchId?: string }>('fork_session', {
          dispatch_id: forkBtn.dataset.fork,
          conversation_id: pinnedConversationId || state?.conversationId || '',
          cwd: pinnedCwd || state?.activeCwd || '',
        });
        if (epoch !== scopeEpoch) return;
        if (res.ok) {
          clearActionError();
          if (res.data?.newDispatchId) setSelectedId(res.data.newDispatchId, exec);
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
    const qControl = target.closest<HTMLFieldSetElement>('[data-answer-fields]');
    if (qControl) {
      const q = state?.pendingQuestions.find(q => q.questionId === qControl.dataset.answerFields && q.status === 'open');
      if (!q || qControl.disabled) return;
      const option = target.closest<HTMLButtonElement>('[data-qf-pick]');
      if (option) {
        const host = option.closest<HTMLElement>('[data-qf-id]');
        const field = q.fields?.find(f => f.id === host?.dataset.qfId);
        if (!host || !field) return;
        const pressed = option.getAttribute('aria-pressed') === 'true';
        if (!isMultipleField(field)) {
          for (const btn of host.querySelectorAll('[data-qf-pick]')) btn.setAttribute('aria-pressed', 'false');
          const input = host.querySelector<HTMLInputElement>('[data-qf-input]');
          if (input) input.value = '';
        }
        option.setAttribute('aria-pressed', String(!pressed));
      } else if (target.closest('[data-qf-submit]')) {
        await answerQuestion(q, qControl);
      } else if (target.closest('[data-q-submit]')) {
        await answerQuestion(q, qControl, qControl.querySelector<HTMLInputElement>('[data-q-input]')?.value.trim() || '');
      } else {
        const quick = target.closest<HTMLButtonElement>('[data-q-reply]');
        if (quick) await answerQuestion(q, qControl, quick.dataset.qVal || '');
      }
      return;
    }



    const wtBtn = target.closest<HTMLButtonElement>('[data-wt-act]');
    if (wtBtn?.dataset.wtAct && wtBtn.dataset.wtId) {
      const task = getSelectedTask();
      if (!state || task?.workspaceKind !== 'worktree' || task.reviewTarget || task.memberQueued || wtBtn.dataset.wtId !== task.dispatchId) return;
      const epoch = scopeEpoch;
      const binding = { dispatch_id: task.dispatchId, conversation_id: state.conversationId, cwd: state.activeCwd };
      await reviewWorktree(wtBtn.dataset.wtAct === 'preview_discard', task.workdir,
        (action, fingerprint) => callTool('apply_worktree', {
          ...binding, action, preview_fingerprint: fingerprint,
        }),
        () => epoch === scopeEpoch && getSelectedTask()?.dispatchId === task.dispatchId,
        () => {
          if (epoch !== scopeEpoch || !state) return;
          workspaceDiff = null;
          diffRequestVersion++;
          state.fingerprint = '';
          void pollNow(false);
        });
      return;
    }

    const sourceButton=target.closest<HTMLButtonElement>('[data-review-source]');
    if(sourceButton) {
      const task=getSelectedTask();
      const source=task && sourceOfReview(task);
      if (source?.instanceId && source.instanceId===sourceButton.dataset.reviewSource) void enterMember(source,'diff');
      else showActionError('审查对象已变化，请返回协作重新核对。');
      return;
    }

    if (target.closest('[data-jump-diff]')) {
      diffRequestVersion++;
      workspaceDiff = null;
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
    const copyCodeBtn = target.closest<HTMLButtonElement>('[data-copy-code]');
    if (copyCodeBtn) {
      const codeEl = copyCodeBtn.closest('.md-code-block')?.querySelector('pre code');
      const codeText = codeEl?.textContent || '';
      if (codeText) {
        const ok = await copyText(codeText);
        if (ok) {
          const btnWithTimer = copyCodeBtn as HTMLButtonElement & { _copyTimer?: number };
          if (btnWithTimer._copyTimer) window.clearTimeout(btnWithTimer._copyTimer);
          copyCodeBtn.textContent = '已复制';
          btnWithTimer._copyTimer = window.setTimeout(() => {
            btnWithTimer._copyTimer = undefined;
            copyCodeBtn.textContent = '复制';
          }, 1200);
        } else {
          showActionError('复制代码失败，请手动选中复制');
        }
      }
      return;
    }
    const copyPatchBtn = target.closest<HTMLButtonElement>('[data-copy-patch]');
    if (copyPatchBtn?.dataset.copyPatch !== undefined) {
      ev.preventDefault();
      ev.stopPropagation();
      const t = getSelectedTask();
      const sourceDiffs = currentWorkspaceDiff(t)?.files ?? t?.diffs ?? [];
      const filtered = visibleDiffs(sourceDiffs);
      const item = filtered[Number(copyPatchBtn.dataset.copyPatch)];
      if (item && !patchCopyWarning(item)) {
        const epoch = scopeEpoch;
        const ok = await copyText(item.patch);
        if (!ok && scopeEpoch === epoch) showActionError(`复制 ${item.path} 的 Diff 失败`);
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
    if (target.id === 'btn-diff-refresh' || target.id === 'btn-diff-scope') {
      const task = getSelectedTask();
      const workspace = Boolean(currentWorkspaceDiff(task));
      if (target.id === 'btn-diff-scope' && workspace) {
        diffRequestVersion++;
        workspaceDiff = null;
        renderAll(false);
      } else {
        await loadDiff(task, !task || workspace || target.id === 'btn-diff-scope');
      }
      return;
    }
    if (target.id === 'btn-diff-toggle') {
      diffExpandAll = target.dataset.expand === 'true';
      userClosedDiffKeys.clear();
      for (const k of Array.from(userOpenKeys)) {
        if (k.startsWith('diff:')) userOpenKeys.delete(k);
      }
      renderDiffTab($('#pane-inner'));
      return;
    }
    const ocActBtn = target.closest<HTMLButtonElement>('[data-oc-act]');
    if (ocActBtn?.dataset.ocAct) {
      const t = getSelectedTask();
      if (!state || !t || t.executor !== 'opencode' || !t.nativeSessionId || !t.nativeTurnId ||
          t.mode === 'read-only' || t.workspaceKind === 'discarded' || isOcSessionBusy(t,true)) return;
      const epoch = scopeEpoch;
      const act = ocActBtn.dataset.ocAct;
      const preview = stagedReverts.get(t.dispatchId);
      const modifying = act !== 'revert_preview';
      if (modifying) {
        if (!preview?.previewFingerprint || preview.instanceId !== t.instanceId || preview.messageId !== t.nativeTurnId ||
            preview.staged !== Boolean(t.revertPending) || preview.staged !== (act !== 'revert_stage')) return;
        const key = JSON.stringify([t.dispatchId,act,preview.previewFingerprint]);
        if (ocActBtn.dataset.ocKey !== key) return;
        if (armedRevertKey !== key) {
          armedRevertKey = key;
          if (armedRevertTimer) clearTimeout(armedRevertTimer);
          armedRevertTimer = window.setTimeout(() => {
            armedRevertKey = '';
            if (activeTab === 'diff' && epoch === scopeEpoch) renderDiffTab($('#pane-inner'));
          }, 5000);
          renderDiffTab($('#pane-inner'));
          return;
        }
      }
      armedRevertKey = '';
      if (armedRevertTimer) clearTimeout(armedRevertTimer);
      pendingOcActions.add(t.nativeSessionId);
      renderDiffTab($('#pane-inner'));
      try {
        const res = await callTool<RevertReview>('run_opencode_action', {
          dispatch_id: t.dispatchId, expected_instance_id:t.instanceId, action:act,
          expected_message_id: modifying ? preview!.messageId : undefined,
          preview_fingerprint: modifying ? preview!.previewFingerprint : undefined,
          conversation_id: state.conversationId, cwd: state.activeCwd,
        });
        if (epoch !== scopeEpoch) return;
        stagedReverts.delete(t.dispatchId);
        const selected = getSelectedTask();
        const same = selected?.dispatchId === t.dispatchId && selected.instanceId === t.instanceId;
        const data = res.data;
        if (!res.ok || !data || data.messageId !== t.nativeTurnId || !Array.isArray(data.files) ||
            typeof data.staged !== 'boolean' || ((data.staged || data.files.length) && !data.previewFingerprint)) {
          if (same) showActionError('OpenCode 操作未完成：' + (res.error || '请重新核对暂存状态。'),0);
        } else {
          if (same) clearActionError();
          stagedReverts.set(t.dispatchId, {...data,instanceId:t.instanceId});
        }
        if (res.ok && modifying && same && activeTab === 'diff') await loadDiff(t,true);
        if (epoch !== scopeEpoch) return;
        state.fingerprint = '';
        await pollNow(false);
      } finally {
        pendingOcActions.delete(t.nativeSessionId);
        if (epoch === scopeEpoch) renderAll(false);
      }
      return;
    }
    if (target.closest('[data-use-command-target]')) {
      const task = getSelectedTask();
      if (state && task?.executor === 'opencode') {
        selectTask(task.dispatchId);
        renderAll(false);
      }
      return;
    }
    const ocCmdBtn = target.closest<HTMLButtonElement>('[data-run-oc-cmd]');
    if (ocCmdBtn?.dataset.runOcCmd) {
      const t = getSelectedTask();
      if (!state || !t || t.executor !== 'opencode' || !t.nativeSessionId || t.workspaceKind === 'discarded' ||
          isOcSessionBusy(t) || commandTargetChanged(t)) return;
      const epoch = scopeEpoch;
      const cmdName = ocCmdBtn.dataset.runOcCmd;
      const binding = commandKey(t);
      const args = ocCommandDrafts.get(binding);
      const onTarget = () => epoch === scopeEpoch && activeTab === 'native' &&
        commandKey(getSelectedTask()) === binding && !commandTargetChanged(getSelectedTask());
      pendingOcActions.add(t.nativeSessionId);
      renderNativeTab($('#pane-inner'));
      try {
        const settings = await confirmedDispatchSettings(epoch);
        if (!settings || !onTarget()) return;
        const res = await callTool<{ childDispatchId?: string }>('run_opencode_action', {
          dispatch_id: t.dispatchId,
          expected_instance_id: t.instanceId,
          action: 'command',
          command_name: cmdName,
          command_args: args?.trim() || '',
          conversation_id: state.conversationId,
          cwd: state.activeCwd,
          settings_revision: settings.updatedMs,
        }, () => {
          if (!onTarget() || ocCommandDrafts.get(binding) !== args || state?.settings.updatedMs !== settings.updatedMs) {
            throw new Error('命令目标或设置已变化，请核对后重试。');
          }
        });
        if (!res.ok || !res.data?.childDispatchId) {
          if (onTarget()) showActionError(`执行 /${cmdName} 失败：${res.error || '没有收到派单回执'}`);
          return;
        }
        if (ocCommandDrafts.get(binding) === args) ocCommandDrafts.delete(binding);
        if (ocCommandTarget === binding) ocCommandTarget = '';
        if (!onTarget()) return;
        clearActionError();
        focusedExecutor = 'opencode';
        setSelectedId(res.data.childDispatchId, 'opencode');
        $('#tab-tasks').click();
        state.fingerprint = '';
        await pollNow(false);
      } finally {
        pendingOcActions.delete(t.nativeSessionId);
        if (epoch === scopeEpoch && activeTab === 'native') renderAll(false);
      }
      return;
    }

  });

  document.addEventListener('change', (ev) => {
    const t = ev.target as HTMLElement;
    if (t.dataset.rememberDirectory) {
      const id = t.dataset.rememberDirectory;
      const task = state?.tasks.find(x => x.dispatchId === id && x.needsWorkspaceConfirmation && x.status === 'pending');
      if (task && (t as HTMLInputElement).checked) pendingRememberedDirs.set(id, task.sourceCwd || task.workdir);
      else pendingRememberedDirs.delete(id);
      return;
    }
    if (!sessionsDialog.open || clearingSessions || deletingTaskIds.size) return;
    if (t.id === 'chk-all-conversations') {
      resetSessionView();
      showAllConversations = (t as HTMLInputElement).checked;
      void loadDispatchPreview();
    } else if (t.id === 'chk-delete-native') {
      disarmSessionActions();
      if (showAllConversations) globalDeleteNative = (t as HTMLInputElement).checked;
      else sessionDeleteNative = (t as HTMLInputElement).checked;
      renderSessionsModal();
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
      const key = commandKey(getSelectedTask());
      if (!key || (t as HTMLInputElement).disabled || commandTargetChanged(getSelectedTask())) return;
      const args = (t as HTMLInputElement).value;
      if (args) ocCommandDrafts.set(key, args);
      else ocCommandDrafts.delete(key);
      ocCommandTarget = args ? key : '';
    } else if (t.dataset.qfInput) {
      const host = t.closest<HTMLElement>('[data-qf-id]');
      const q = state?.pendingQuestions.find(item => item.questionId === t.dataset.qfInput);
      const field = q?.fields?.find(f => f.id === host?.dataset.qfId);
      if (host && field && !isMultipleField(field)) {
        for (const btn of host.querySelectorAll('[data-qf-pick]')) btn.setAttribute('aria-pressed', 'false');
      }
    }
  });

  // Auto-grow composer textarea smoothly & toggle Stop/Send ChatGPT-style in real time
  const compInput = $<HTMLTextAreaElement>('#composer-input');
  $('#composer-drafts').addEventListener('toggle', renderParkedDrafts);
  $('#composer-review').addEventListener('click', () => {
    if (!state || !currentDraft || currentDraft.job) return;
    if (draftTargetMatches(currentDraft, getSelectedTask())) {
      currentDraft.target.policy = draftPolicy();
      if(currentDraft.target.exec === 'opencode')currentDraft.target.openCodeModel = currentModelId('opencode');
    } else {
      if (drafts.has(draftKey(activeExecutor(), getSelectedTask()))) {
        showComposerError('当前任务已有另一份草稿，请先处理该草稿。');
        return;
      }
      // Only explicit opt-in can retarget an orphaned draft, and then only as read-only.
      currentDraft = null;
      composerMode = 'new-readonly';
      recordDraft();
    }
    renderComposerControls();
  });
  compInput.addEventListener('input', () => {
    pendingMember=undefined;
    recordDraft();
    compInput.style.height = '34px';
    compInput.style.height = `${Math.min(112, Math.max(34, compInput.scrollHeight))}px`;
    syncComposerActionButtons();
  });

  const composerCard = $('#composer-card');
  const fileInput = $<HTMLInputElement>('#composer-file');
  const attachButton = $<HTMLButtonElement>('#composer-attach');
  // A system file chooser may outlive the panel's current conversation.
  // Drop a late selection without exposing even its filenames in the new view.
  let pickerTarget: string | undefined;
  const pickerBinding = () => {
    const task = getSelectedTask();
    return state && !inOverview() && !panelClosed ? JSON.stringify([scopeEpoch, draftKey(activeExecutor(), task),
      task?.nativeSessionId, task?.workdir, task?.mode, composerMode, draftPolicy()]) : '';
  };
  attachButton.addEventListener('click', () => {
    if (!state || state.conversationId === '_global' || currentDraft?.job || pickerTarget) return;
    pickerTarget = pickerBinding();
    fileInput.click();
  });
  fileInput.addEventListener('cancel', () => { pickerTarget = undefined; });
  fileInput.addEventListener('change', () => {
    const target = pickerTarget;
    pickerTarget = undefined;
    const files = Array.from(fileInput.files || []);
    fileInput.value = '';
    if (target !== undefined && target !== pickerBinding()) {
      if (state && state.conversationId !== '_global' && !currentDraft?.job) showComposerError('选择文件期间目标已变化，未添加附件。请在目标任务中重新选择。');
      return;
    }
    addComposerAttachments(files);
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
    const overComposer = !attachButton.disabled && event.target instanceof Node && composerCard.contains(event.target);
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

  async function stopTask(stopId: string): Promise<void> {
    if (!state || !stopId) return;
    const task = state.tasks.find(t => t.dispatchId === stopId);
    if (!task || taskStopping(task) || !['pending', 'running'].includes(task.status)) return;
    const scope = draftScope();
    // The terminal snapshot may already have cleared the stop marker when a slow
    // upload completes. Invalidate the pending submission itself as well.
    for (const draft of [currentDraft, ...drafts.values()]) {
      if (draft?.job && draft.target.key === draftKey(draft.target.exec, task) && draft.mode === 'auto') {
        draft.job.reason = '已请求停止，未发送的草稿已保留。';
      }
    }
    stoppingTasks.set(stopId, stopIdentity(task));
    renderAll(false);
    const res = await callTool<{ status?: DispatchRecord['status']; stopping?: boolean }>('cancel_task', {
      dispatch_id: stopId, conversation_id: state.conversationId, cwd: state.activeCwd,
      ...(task.memberQueued ? { only_if_member_queued: true, expected_instance_id: task.instanceId } : {}),
    });
    const status = res.data?.status;
    if ((!res.ok || status !== 'running') && taskStopping(task)) stoppingTasks.delete(stopId);
    if (panelClosed || scope !== draftScope()) return;
    const hit = state.tasks.find(t => sameTaskInstance(t, task));
    if (!hit) return;
    if (!res.ok || !status) {
      showActionError('停止任务失败：' + (res.error || '未收到停止确认，请重试。'));
      renderAll(false);
      return;
    }
    clearActionError();
    if (status !== 'running') {
      hit.status = status;
      if(status!=='pending')delete hit.memberQueued;
    }
    renderAll(false);
    state.fingerprint = '';
    await pollNow(false);
  }

  $('#composer-stop').addEventListener('click', () => {
    void stopTask($('#composer-stop').dataset.stopId || '');
  });

  const submitComposer = async () => {
    if (currentDraft?.job || panelClosed || inOverview() || !state?.activeCwd) return;
    const text = compInput.value.trim();
    if (!text && !composerAttachments.length) return;
    if (awaitingExplicitBinding || state.conversationId === '_global' ||
        (pinnedConversationId && state.conversationId !== pinnedConversationId)) {
      showComposerError('正在绑定对话，请等会话列表刷新后再发送。');
      return;
    }
    if (!currentDraft || currentDraft.text !== compInput.value) recordDraft();
    const draft = currentDraft;
    if (!draft) return;
    const epoch = scopeEpoch;
    const exec = activeExecutor();
    const task = getSelectedTask(exec);
    const status = task?.status;
    const mode = composerMode;
    const block = composerBlock(task);
    if (block) { showComposerError(block); return; }
    const scope = { conversation_id: state.conversationId, cwd: state.activeCwd };
    const staged = new Set<string>();
    const job: NonNullable<ComposerDraft['job']> = draft.job = {};
    draft.error = '';
    showComposerError();
    renderComposerAttachments();
    closePopover();
    try {
      const st = await confirmedDispatchSettings(epoch);
      if (!st) throw new Error('未发送。请检查设置后重试，草稿已保留。');
      const settingsVersion = settingsEditVersion;
      const guard = () => {
        const selected = getSelectedTask();
        if (job.reason) throw new Error(job.reason);
        if (epoch !== scopeEpoch || panelClosed || !state || currentDraft !== draft ||
            mode !== composerMode || status !== selected?.status || !draftTargetMatches(draft, selected) ||
            composerBlock(selected) || settingsVersion !== settingsEditVersion || effortSaveTimer !== null ||
            st.updatedMs !== state.settings.updatedMs || exec !== activeExecutor()) {
          throw new Error('提交期间任务或设置发生变化，已暂停发送并保留草稿。');
        }
      };
      guard();
      const model = exec === 'codex'
        ? st.codexPolicy === 'custom' ? st.codexModel || '' : ''
        : st.opencodePolicy === 'custom' ? st.opencodeModel || '' : '';
      const effort = exec === 'codex' ? st.codexEffort : st.opencodeVariant;
      const attachments = draft.attachments.length
        ? await prepareAttachments(draft.attachments, scope, guard, staged)
        : undefined;
      guard();
      const common = { ...scope, settings_revision: st.updatedMs, attachments, notify_parent: false };
      let res;
      if (mode === 'auto' && task && status === 'running') {
        if (exec === 'codex' && task.mode !== 'read-only' && st.codexSandbox === 'read-only') {
          throw new Error('当前轮次仍有写权限。请等待结束后再续聊，或切换到新建只读审查。');
        }
        res = await callTool<{ childDispatchId?: string }>('steer_task', {
          ...common, dispatch_id: task.dispatchId, message: text,
          expected_instance_id: task.instanceId,
          delivery_mode: exec === 'opencode' ? draft.delivery : 'steer',
          // A late steer must not turn into a new request on another provider.
          fallback: exec === 'opencode' && (!task.model || task.model !== draft.target.openCodeModel ||
            task.model !== currentModelId(exec)) ? 'fail' : 'continue',
        }, guard);
      } else {
        // Retry an unacknowledged request using the exact same dispatch ID.
        draft.requestId ??= 'ui-' + Array.from(crypto.getRandomValues(new Uint8Array(16)),
          byte => byte.toString(16).padStart(2, '0')).join('');
        const request = {
          ...common, dispatch_id: draft.requestId,
          ...(!automaticTurn(task) ? {model, effort, codex_speed: exec === 'codex' ? st.codexSpeed : undefined} : {}),
        };
        type Result = { receipt?: { dispatchId?: string } };
        draft.receipt = {
          continuation: mode === 'auto' && isResumableTask(task),
          readOnly: mode === 'new-readonly' || (mode === 'auto' && task?.mode === 'read-only') ||
            (exec === 'codex' && st.codexSandbox === 'read-only'),
        };
        res = draft.receipt.continuation && task
          ? await callTool<Result>('continue_task', {
              ...request, parent_dispatch_id: task.dispatchId, expected_instance_id: task.instanceId, reply: text,
            }, guard)
          : await callTool<Result>('open_supervisor', {
              ...request, prompt: text, executor: exec, mode: mode === 'new-readonly' ? 'read-only' : 'write',
            }, guard);
      }
      if (!res.ok) throw new Error(res.error || '发送失败');
      forgetParkedDraft(draft);
      if (currentDraft !== draft) return;
      const sameTarget = draftTargetMatches(draft, getSelectedTask());
      resetEditor();
      if (sameTarget && epoch === scopeEpoch) {
        const data = res.data as { childDispatchId?: string; receipt?: { dispatchId?: string } } | undefined;
        const next = data?.childDispatchId || data?.receipt?.dispatchId;
        if (next) setSelectedId(next, exec);
        setActiveTab('tasks');
        clearActionError();
      }
      renderAll(false);
      state.fingerprint = '';
      await pollNow(false);
    } catch (error) {
      draft.error = error instanceof Error ? error.message : '发送失败';
      if (currentDraft === draft) showComposerError(draft.error);
      if (epoch === scopeEpoch && draft.requestId && draft.receipt && currentDraft === draft && state) {
        state.fingerprint = '';
        void pollNow(false);
      }
    } finally {
      for (const upload_id of staged) {
        void callTool('stage_attachment', { ...scope, action: 'discard', upload_id });
      }
      draft.job = undefined;
      if (currentDraft === draft) {
        $('#composer-upload').textContent = '';
        renderComposerAttachments();
      } else if (draft.target.scope === draftScope()) renderParkedDrafts();
    }
  };

  $('#composer-send').addEventListener('click', () => void submitComposer());
  compInput.addEventListener('keydown', (ev) => {
    if (ev.isComposing || ev.keyCode === 229 || currentDraft?.job) return;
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
  const ticker = window.setInterval(() => {
    if (document.hidden) return;
    document.querySelectorAll<HTMLElement>('[data-live-timer]').forEach((el) => {
      const startMs = Number(el.dataset.liveTimer || 0);
      if (startMs > 0) el.textContent = (el.classList.contains('batch-duration')?'':'耗时 ') + fmtDuration(Date.now() - startMs);
    });
    if (activeTab === 'tasks' && state) {
      const curTask = getSelectedTask();
      if (curTask && curTask.status === 'running' && curTask.dispatchId === renderedTaskId) {
        patchLiveProgressDom(curTask);
      }
    }
  }, 1000);

  app.onteardown = () => {
    closePopover();
    pendingMember=undefined;
    memberScroll.clear();
    closeMemberMenu();
    automationPanel.reset();
    updates.dispose();
    closeWorktreeDialog();
    panelClosed = true;
    scopeEpoch++;
    stopStreamLoop();
    if (pollTimer) clearTimeout(pollTimer);
    clearInterval(ticker);
    $<HTMLDialogElement>('#modal-resources').close();
    clearComposerAttachments();
    currentDraft = null;
    drafts.clear();
    renderParkedDrafts();
    ocCommandDrafts.clear();
    lastDraft.clear();
  };
  return updates;
}

// ── Boot MCP App ─────────────────────────────────────────────────────────────
async function boot(): Promise<void> {
  applyTheme('dark');
  const updates = wireEvents();
  $('#pane-inner').innerHTML = `<div class="empty-state" style="padding:36px 16px"><p>正在加载会话与模型配置…</p></div>`;

  let sawToolInput = false;
  let initialPollTimer: number | null = null;
  const scheduleInitialFallbackPoll = (delayMs: number) => {
    if (initialPollTimer !== null) clearTimeout(initialPollTimer);
    initialPollTimer = window.setTimeout(() => {
      initialPollTimer = null;
      if (!state) void pollNow(false);
    }, delayMs);
  };
  function bindHost(cid: string, cwd?: string): void {
    awaitingExplicitBinding = false;
    switchPanelScope(cid, cwd ?? (cid === pinnedConversationId ? pinnedCwd : ''));
    if (!state) scheduleInitialFallbackPoll(300);
  }
  app.ontoolinput = (ev) => {
    sawToolInput = true;
    const args = ev.arguments as { conversation_id?: string; cwd?: string } | undefined;
    const cid = typeof args?.conversation_id === 'string' ? args.conversation_id.trim() : '';
    const cwd = typeof args?.cwd === 'string' ? args.cwd.trim() : '';
    if (cid) {
      if (hostContextId === '_global') hostContextId = '';
      if (hostContextId && cid !== hostContextId) return;
      bindHost(cid, cwd || undefined);
    } else if (awaitingExplicitBinding || (!hostContextId && pinnedConversationId && pinnedConversationId !== '_global')) {
      // A reused iframe cannot distinguish the new post-Hook result from a late
      // result for its old chat. Do not poll the previous ID while unbound.
      awaitingExplicitBinding = true;
      switchPanelScope('', cwd, true);
      $('#conv-bind-label').textContent = '等待绑定对话';
      $('#pane-inner').innerHTML = `<div class="empty-state">${HOME_LOGO}尚未确认当前反重力对话，已暂停发送。请在目标对话中重新打开监管器。</div>`;
    } else {
      // The first post-Hook result can initialize a fresh panel. If the host
      // supplied its own chat ID, only that chat's results are accepted.
      switchPanelScope(pinnedConversationId, pinnedCwd || cwd, true);
      scheduleInitialFallbackPoll(300);
    }
  };
  app.ontoolresult = (result) => {
    if (awaitingExplicitBinding) return;
    const r = result as unknown as {
      isError?: boolean;
      structuredContent?: SupervisorSnapshot;
      content?: Array<{ text?: string }>;
    };
    const sc = r?.structuredContent;
    if (r?.isError) {
      if (sc?.conversationId && sc.conversationId !== pinnedConversationId) return;
      if (sc?.activeCwd && pinnedCwd && sc.activeCwd !== pinnedCwd) return;
      const scoped = sc?.conversationId && sc.conversationId === pinnedConversationId && sc.activeCwd === pinnedCwd;
      const msg = scoped && r.content?.find(c => c.text?.trim())?.text?.trim();
      showActionError(msg || '打开监管器失败，请在目标对话中重试。');
      return;
    }
    if (sc && 'executors' in sc) applySnapshot(sc, true);
    else void pollNow(false);
  };
  function syncHostContext(context: Record<string, unknown>): void {
    applyTheme('dark');
    const cid = context.conversationId ?? context.conversation_id;
    const cwd = typeof context.cwd === 'string' ? context.cwd.trim() : '';
    // Context notifications are partial. An explicitly cleared ID means
    // unbound. Clearing cwd parks the old project draft. Omitted fields stay bound.
    if ('conversationId' in context || 'conversation_id' in context) {
      hostContextId = typeof cid === 'string' && cid.trim() ? cid.trim() : '_global';
      bindHost(hostContextId, 'cwd' in context ? cwd : undefined);
    } else if ('cwd' in context && cwd !== pinnedCwd && !awaitingExplicitBinding && (hostContextId || pinnedConversationId)) {
      bindHost(hostContextId || pinnedConversationId, cwd);
    }
  }
  app.onhostcontextchanged = syncHostContext;

  try {
    await app.connect();
    syncHostContext(app.getHostContext());
    void ensureUiToken().then(token => { if (token) void updates.start(); });
    if (!state) {
      scheduleInitialFallbackPoll(sawToolInput ? 300 : 25);
    }
  } catch (err) {
    if (window.parent !== window) {
      const msg = err instanceof Error ? err.message : String(err || 'MCP App 初始化连接失败');
      showActionError(`连接宿主失败：${msg}`);
      if (!state) {
        $('#pane-inner').innerHTML = `<div class="empty-state" style="padding:36px 16px"><p>连接失败：${esc(msg)}</p></div>`;
      }
    }
  }
}

void boot();
