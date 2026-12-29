import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { ProcessManager } from './process-manager.js';
import type { RevertFile, RevertState } from './opencode-revert.js';
import { modelConfigStamp } from './model-config.js';
import { InspectionCache, type InspectionOptions } from './inspection-cache.js';
import { RESOURCE_MODES, type ResourceMode } from './types.js';
import { countPatchStats, resolveExecutableAsync } from './workspace.js';
import { appendFileReferences, type StoredAttachment } from './attachments.js';
import type { PermissionProfile } from './automation-types.js';
import {
  extractPlanFromToolInput,
  createPlanTracker,
} from './plan-utils.js';
import type {
  ContextUsage,
  DiffFile,
  ExecutorStatus,
  ModelDescriptor,
  OpenCodeCapabilities,
  OpenCodeQuota,
  OpenCodeUsageStats,
  PendingQuestion,
  PlanStep,
  QuestionField,
  QuotaWindow,
  TaskMode,
  TimelineEvent,
  TokenUsage,
} from './types.js';

export interface OpenCodeInspectResult {
  status: ExecutorStatus;
  models: ModelDescriptor[];
  capabilities: OpenCodeCapabilities;
  quota: OpenCodeQuota | null;
  stats7d: OpenCodeUsageStats | null;
  statsToday: OpenCodeUsageStats | null;
  fetchedAtMs: number;
}

export interface ActiveOpenCodeTurn {
  dispatchId: string;
  sessionId: string;
  steer: (message: string, delivery?: 'steer' | 'queue', attachments?: StoredAttachment[]) => Promise<{ ok: boolean; error?: string }>;
  interrupt: () => Promise<void>;
  answerQuestion: (questionId: string, answers: Record<string, string[]> | string) => Promise<boolean>;
}

export interface OpenCodeTurnCallbacks {
  onSessionReady: (sessionId: string, userMessageId?: string) => void;
  onModel?: (model: string, effort?: string, agent?: string) => void;
  onEvent: (event: TimelineEvent) => void;
  onPlanUpdate?: (steps: PlanStep[], explanation?: string) => void;
  onDiffs: (diffs: DiffFile[]) => void;
  onDiffWarning?: (warning: string) => void;
  onTextDelta: (finalText: string) => void;
  onUsage: (context: ContextUsage | null, tokens: TokenUsage) => void;
  onCompaction: (state: 'started' | 'completed' | 'failed', error?: string) => void;
  onContextUsage?: (contextUsage: ContextUsage) => void;
  onQuestion: (q: Omit<PendingQuestion, 'dispatchId' | 'conversationId' | 'executor' | 'status' | 'createdMs'>) => void;
  onQuestionResolved: (questionId: string) => void;
  onDone: (status: 'completed' | 'aborted' | 'failed', finalMessage: string, error?: string) => void;
}

export interface OpenCodeTurnOptions {
  dispatchId: string;
  prompt: string;
  attachments?: StoredAttachment[];
  title: string;
  workdir: string;
  mode?: TaskMode;
  gitReview?: boolean;
  model?: string; // format: providerID/modelID
  variant?: string;
  agent?: string;
  permissionProfile?: PermissionProfile;
  assertBeforePrompt?: () => void | false | Promise<void | false>;
  assertBeforeSubmit?: () => void | false;
  resumeSessionId?: string;
  slashCommand?: { name: string; text: string };
}

type NativeMessage = {
  model?: NativeSession['model'];
  agent?: string;
  id?: string;
  sessionID?: string;
  type?: string;
  time?: { created?: number };
  timeCreated?: number;
  time_created?: number;
  content?: unknown;
  outcome?: string;
};

type NativeRule = { action: string; resource: string; effect: 'allow' | 'deny' | 'ask' };
type NativeRevert = { messageID: string; snapshot?: string; files?: RevertFile[] };
function sessionCounters(value: Record<string, unknown>): TokenUsage | undefined {
  if (!value.tokens || typeof value.tokens !== 'object') return;
  const t = value.tokens as Record<string,unknown>;
  const cache = t.cache as {read?:number;write?:number} | undefined;
  const input = Number(t.input || 0), output = Number(t.output || 0), reasoning = Number(t.reasoning || 0);
  const cacheRead = Number(cache?.read || 0), cacheWrite = Number(cache?.write || 0);
  return {input,output,reasoning,cacheRead,cacheWrite,total:input+output+reasoning+cacheRead+cacheWrite,
    costUsd:typeof value.cost==='number' ? value.cost : undefined};
}

function usageSince(now: TokenUsage, base?: TokenUsage): TokenUsage {
  if (!base || now.total < base.total) return now;
  const result = {...now};
  for (const key of ['input','output','reasoning','cacheRead','cacheWrite','total','costUsd'] as const) {
    if (now[key] !== undefined) result[key] = Math.max(0,now[key]! - (base[key] || 0));
  }
  return result;
}

type NativeSession = {
  tokens?: unknown;
  cost?: number;
  id?: string;
  agent?: string;
  time?: { idle?: number; busy?: number };
  timeIdle?: number;
  timeBusy?: number;
  idleOutcome?: string;
  idle_outcome?: string;
  outcome?: string;
  location?: { directory?: string };
  permissions?: NativeRule[];
  model?: { providerID: string; id: string; variant?: string };
  revert?: NativeRevert;
};

function idleTime(session: NativeSession): number {
  return Number(session.time?.idle ?? session.timeIdle ?? 0);
}

function busyTime(session: NativeSession): number {
  return Number(session.time?.busy ?? session.timeBusy ?? 0);
}

function messageTime(message: NativeMessage): number {
  return Number(message.time?.created ?? message.timeCreated ?? message.time_created ?? 0);
}

function contentText(content: unknown): string {
  if (!Array.isArray(content)) return '';
  return content.filter((part) => part?.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text).join('\n');
}

function verifyLocation(session: NativeSession, workdir: string): void {
  const nativeDir = session.location?.directory;
  if (!nativeDir || !fs.existsSync(nativeDir) || !fs.existsSync(workdir) ||
      fs.realpathSync(nativeDir) !== fs.realpathSync(workdir)) {
    throw new Error('OpenCode 原生会话目录与派单目录不一致或已不存在。请在目标目录新建会话。');
  }
}

// Session rules override agent rules. Restrict the agent's existing rules to a
// small set of read-only actions, preserving narrower denials and approval prompts.
const READ_ONLY_ACTIONS = ['read', 'glob', 'grep', 'list', 'question', 'todowrite'];
function readOnlyPermissions(agentRules: NativeRule[]): NativeRule[] {
  if (!agentRules.length || agentRules.some(r => !r || typeof r.action !== 'string' ||
      !r.action || (r.action !== '*' && /[?*]/.test(r.action)) || typeof r.resource !== 'string' ||
      !['allow', 'ask', 'deny'].includes(r.effect))) {
    throw new Error('无法核实 OpenCode Agent 权限规则，已阻止只读任务。');
  }
  const rules: NativeRule[] = [{ action: '*', resource: '*', effect: 'deny' }];
  for (const action of READ_ONLY_ACTIONS) {
    for (const rule of agentRules) {
      if (rule.action === action || rule.action === '*') {
        rules.push({ action, resource: rule.resource, effect: rule.effect });
      }
    }
  }
  return rules;
}

function verifyPermissions(session: NativeSession, rules?: NativeRule[]): void {
  const actual = session.permissions;
  if (!rules) {
    // A session override can supersede the agent, including its denials.
    // Do not silently reuse a legacy session with grants or narrower restrictions.
    if (actual != null && (!Array.isArray(actual) || actual.length)) {
      throw new Error('OpenCode 会话存在独立的权限设置，请新建会话以使用原生 Agent 权限。');
    }
    return;
  }
  if (!Array.isArray(actual) || actual.length !== rules.length || rules.some((rule, i) =>
    actual[i]?.action !== rule.action || actual[i]?.resource !== rule.resource || actual[i]?.effect !== rule.effect)) {
    throw new Error('OpenCode 未确认完整的只读规则，已阻止发送。请更新 OpenCode 并新建只读会话。');
  }
}

// OpenCode 2 orders the active project's default agent first. Only expose
// the model identifier and variant from its model reference, never settings.
function defaultPrimaryAgent(agents: OpenCodeCapabilities['agents']): string {
  return agents.find(a=>a.mode === 'primary' || a.mode === 'all')?.id || 'build';
}

function verifyAutomatedSession(session: NativeSession, opts: OpenCodeTurnOptions): void {
  verifyLocation(session, opts.workdir);
  const model = session.model;
  if (!opts.model || !model || opts.model !== model.providerID + '/' + model.id ||
      (model.variant || 'default') !== (opts.variant || 'default') || !opts.agent || session.agent !== opts.agent) {
    throw new Error('OpenCode 未确认自动任务的模型、思考档位或 Agent，已阻止发送。');
  }
}

function formAnswer(fields: QuestionField[], answers: Record<string, string[]> | string): Record<string, unknown> {
  const values = typeof answers === 'string' ? { [fields[0].id]: [answers] } : answers;
  const result: Record<string, unknown> = Object.create(null);
  for (const field of fields) {
    const items = Object.hasOwn(values, field.id) ? values[field.id] :
      fields.length === 1 && Object.hasOwn(values, 'answer') ? values.answer : undefined;
    const empty = !items?.length || items.every((item) => item === '');
    if (empty && field.required) throw new Error(`请填写「${field.label}」。`);
    if (field.type === 'multiselect') {
      result[field.id] = empty ? [] : items;
      continue;
    }
    if (empty || !items) continue;
    if (items.length !== 1) throw new Error(`「${field.label}」只接受一个值。`);
    const value = items[0];
    if (field.type === 'external') {
      if (value !== 'true') throw new Error(`请先完成「${field.label}」并确认。`);
      result[field.id] = true;
    } else if (field.type === 'boolean') {
      if (!['true', 'false'].includes(value)) throw new Error(`「${field.label}」需要布尔值。`);
      result[field.id] = value === 'true';
    } else if (field.type === 'number' || field.type === 'integer') {
      const n = Number(value);
      if (!value.trim() || !Number.isFinite(n) || (field.type === 'integer' && !Number.isSafeInteger(n))) {
        throw new Error(`「${field.label}」需要有效数字。`);
      }
      result[field.id] = n;
    } else {
      result[field.id] = value;
    }
  }
  return result;
}

interface ActiveSessionListener {
  dispatchId: string;
  sessionId: string;
  onEvent: (evt: Record<string, unknown>) => void;
}

function parseModelString(raw: string): { providerID: string; id: string } | null {
  const s = raw.trim();
  if (!s) return null;
  const idx = s.indexOf('/');
  if (idx <= 0) return null;
  const providerID = s.slice(0, idx);
  const id = s.slice(idx + 1);
  return providerID && id ? { providerID, id } : null;
}

export interface OpenCodeCompactionHandle {
  done: Promise<ContextUsage | null>;
  cancel: () => Promise<void> | void;
}

function extractOpenCodeError(raw: unknown, fallback: string): string {
  if (typeof raw === 'string' && raw.trim()) return raw.trim();
  if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    if (typeof obj.message === 'string' && obj.message.trim()) return obj.message.trim();
    const code = obj.type ?? obj.code ?? obj.name;
    if (typeof code === 'string' && code.trim()) return code.trim();
  }
  return fallback;
}

function extractSingleDecision(answers: Record<string, string[]> | string): string {
  if (typeof answers === 'string') {
    const token = answers.trim();
    if (!token) throw new Error('审批选项不能为空。');
    return token;
  }
  const values = Object.values(answers)
    .flat()
    .map((v) => String(v).trim())
    .filter(Boolean);
  const unique = Array.from(new Set(values));
  if (unique.length !== 1) throw new Error('权限审批必须且只能选择一项明确的操作。');
  return unique[0];
}

function normalizePermissionDecision(raw: string): 'once' | 'always' | 'reject' {
  const key = raw.trim().toLowerCase();
  if (key === 'once') return 'once';
  if (key === 'always') return 'always';
  if (key === 'reject' || key === 'decline') return 'reject';
  throw new Error('无效的权限选项：仅支持 once / always / reject。');
}

// Older caches may contain the pre-activation inventory or config-only IDs.
const CATALOG_VERSION = 2;

function enabledModel(row:Record<string,unknown>):boolean {
  return row.enabled!==false && row.disabled!==true && typeof row.providerID==='string' &&
    !!row.providerID && typeof (row.id || row.modelID)==='string' && !!(row.id || row.modelID);
}

function variants(row:Record<string,unknown>):string[]{
  return Array.isArray(row.variants) ? row.variants.map(v=>String(v?.id || '')).filter(Boolean) : [];
}

function readCachedOpenCodeQuota(): OpenCodeQuota | null {
  const cfgHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  const candidates = [
    path.join(cfgHome, 'opencode', 'usage-stat', 'opencode-go.json'),
    path.join(cfgHome, 'openchamber', 'quota', 'opencode-go.json'),
  ];
  for (const file of candidates) {
    try {
      if (!fs.existsSync(file)) continue;
      const st = fs.statSync(file);
      const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
      const usage = (raw.usage && typeof raw.usage === 'object' ? raw.usage : raw) as Record<string, unknown>;
      const specs = [
        { key: 'rolling', label: '5h', mins: 300 },
        { key: 'weekly', label: '7d', mins: 10080 },
        { key: 'monthly', label: '30d', mins: 43200 },
      ];
      const windows: QuotaWindow[] = [];
      for (const s of specs) {
        const entry = usage[s.key] as Record<string, unknown> | undefined;
        if (!entry || typeof entry !== 'object') continue;
        const pct = typeof entry.percent === 'number' ? entry.percent : entry.percentUsed;
        if (typeof pct !== 'number' || !Number.isFinite(pct)) continue;
        const exhausted = entry.status === 'rate-limited';
        const usedPercent = exhausted ? 100 : Math.max(0, Math.min(100, pct));
        const resetMs =
          typeof entry.resetsAt === 'string'
            ? Date.parse(entry.resetsAt)
            : typeof entry.resetsAt === 'number'
              ? entry.resetsAt
              : null;
        windows.push({
          key: s.key,
          label: s.label,
          windowMinutes: s.mins,
          usedPercent,
          remainingPercent: Math.max(0, Math.min(100, 100 - usedPercent)),
          resetsAtMs: resetMs && Number.isFinite(resetMs) ? resetMs : null,
          status: exhausted ? 'rate-limited' : String(entry.status || 'ok'),
        });
      }
      if (windows.length > 0) {
        return {
          plan: 'OpenCode Go',
          windows,
          updatedMs: typeof raw.fetchedAt === 'number' ? raw.fetchedAt : Math.round(st.mtimeMs),
          source: 'cache',
        };
      }
    } catch {
      // ignore
    }
  }
  return null;
}

function parseStatsPayload(raw: Record<string, unknown>): OpenCodeUsageStats {
  const tokensObj = (raw.tokens && typeof raw.tokens === 'object' ? raw.tokens : {}) as Record<string, unknown>;
  const cacheObj = (tokensObj.cache && typeof tokensObj.cache === 'object' ? tokensObj.cache : {}) as Record<
    string,
    unknown
  >;
  const modelsRaw = Array.isArray(raw.models) ? raw.models : [];
  const models = modelsRaw.slice(0, 12).map((m) => {
    const obj = (m && typeof m === 'object' ? m : {}) as Record<string, unknown>;
    const ref = (obj.model && typeof obj.model === 'object' ? obj.model : {}) as Record<string, unknown>;
    const tok = (obj.tokens && typeof obj.tokens === 'object' ? obj.tokens : {}) as Record<string, unknown>;
    const label =
      typeof obj.model === 'string'
        ? obj.model
        : ref.providerID && ref.id
          ? `${ref.providerID}/${ref.id}`
          : String(ref.id || obj.name || 'unknown');
    const totalTok =
      Number(tok.input || 0) +
      Number(tok.output || 0) +
      Number(tok.reasoning || 0) +
      Number((tok.cache as Record<string, unknown>)?.read || 0);
    return {
      model: label,
      steps: Number(obj.steps || obj.calls || 0),
      cost: Number(obj.cost || 0),
      tokens: totalTok,
    };
  });

  const toolsObj = (raw.tools && typeof raw.tools === 'object' ? raw.tools : {}) as Record<string, unknown>;
  const usageArr = Array.isArray(toolsObj.usage) ? toolsObj.usage : [];
  const tools = usageArr.slice(0, 12).map((t) => {
    const obj = (t && typeof t === 'object' ? t : {}) as Record<string, unknown>;
    return {
      name: String(obj.name || ''),
      calls: Number(obj.calls || 0),
      succeeded: Number(obj.succeeded || 0),
      failed: Number(obj.failed || 0),
      durationP50: typeof obj.durationP50 === 'number' ? obj.durationP50 : undefined,
    };
  });

  return {
    sessions: Number(raw.sessions || 0),
    prompts: Number(raw.prompts || 0),
    steps: Number(raw.steps || 0),
    cost: Number(raw.cost || 0),
    tokens: {
      input: Number(tokensObj.input || 0),
      output: Number(tokensObj.output || 0),
      reasoning: Number(tokensObj.reasoning || 0),
      cacheRead: Number(cacheObj.read || 0),
      cacheWrite: Number(cacheObj.write || 0),
    },
    models,
    tools,
    updatedMs: Date.now(),
  };
}

const nativeBusy = `coalesce(time_busy,0) > coalesce(time_idle,0)
  OR (revert IS NOT NULL AND revert <> 'null')
  OR EXISTS (SELECT 1 FROM session_inbox WHERE session_id=session_v2.id)`;

function opencodeDbPath(): string {
  const xdgData = process.env.XDG_DATA_HOME?.trim() || path.join(os.homedir(), '.local', 'share');
  return path.join(xdgData, 'opencode', 'opencode.db');
}

const MAX_API_BYTES = 8 * 1024 * 1024;
const MAX_PATCH_CHARS = 28_000;
const MAX_DIFF_CHARS = 220_000;

// A transport failure (including a 5xx from a command handler) can arrive
// after OpenCode has accepted a write. Only a definite refusal is terminal.
class OpenCodeRefusal extends Error {}

// Copy the short result instead of holding on to a large response through a V8 slice.
function excerpt(text: string, limit: number, tail = false): string {
  if (text.length <= limit) return text;
  const selected = tail ? text.slice(-limit) : text.slice(0, limit);
  return Buffer.from(selected, 'utf8').toString('utf8');
}

function parsePositiveIntEnv(name: string, fallback: number, minVal = 50): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < minVal || n > 2_147_483_647) return fallback;
  return Math.floor(n);
}

export class OpenCodeBridge {
  readonly processes = new ProcessManager('opencode');
  private cliProbe: Promise<{ path: string | null; version: string | null }> | null = null;
  private readonly requests = new Set<http.ClientRequest>();
  private readonly turns = new Set<ActiveOpenCodeTurn>();
  private readonly compactions = new Set<string>();
  private readonly unresolvedStops = new Set<string>();
  private shutdownJob?: Promise<void>;
  private resourceMode: ResourceMode = 'balanced';
  private idleSince?: { wall: number; monotonic: number };
  private idleDeadlineMs?: number;
  private idleDeadlineMonotonic?: number;
  private stopping: Promise<void> | null = null;
  private cliPathCache: { path: string | null; version: string | null; checkedMs: number } | null = null;
  private serverProc: ChildProcessWithoutNullStreams | null = null;
  private serverPort = 0;
  private serverAuth = '';
  private serverReadyPromise: Promise<void> | null = null;
  private sseReq: http.ClientRequest | null = null;
  private sseReconnectTimer: NodeJS.Timeout | null = null;
  private sessionListeners = new Map<string, Set<ActiveSessionListener>>();
  private inspectDirectory = '';
  private readonly inspections = new InspectionCache<OpenCodeInspectResult>('opencode');
  private get inspectInFlight(): boolean { return this.inspections.busy; }
  private get cachedInspect() { return this.inspections.get(this.inspectDirectory); }
  private set cachedInspect(value: OpenCodeInspectResult | undefined) { this.inspections.set(this.inspectDirectory, value); }
  private statsCache: { stats7d: OpenCodeUsageStats | null; statsToday: OpenCodeUsageStats | null; fetchedAtMs: number } | null =
    null;
  private serverConfigStamp?: string;
  private warmedDirs = new Map<string, { stamp:string; revision:number; timer?:NodeJS.Timeout }>();
  private modelContextMap = new Map<string, number>();
  private cacheDir = '';
  private onCacheUpdated: (() => void) | null = null;
  private deferredBgTimer: NodeJS.Timeout | null = null;
  private idleShutdownTimer: NodeJS.Timeout | null = null;
  private activeDaemonOps = 0;
  private daemonUsedForWork = false;

  constructor(cacheDir = '') {
    this.cacheDir = cacheDir;
  }

  setResourceMode(mode: ResourceMode): void {
    if (mode === this.resourceMode) return;
    this.resourceMode = mode;
    this.scheduleIdleShutdownIfIdle();
  }

  private idlePolicy(): { inspectIdleMs: number; workIdleMs: number } {
    const mode = RESOURCE_MODES[this.resourceMode];
    return {
      inspectIdleMs: parsePositiveIntEnv('AGENT_SUPERVISOR_OPENCODE_INSPECT_IDLE_MS', mode.inspectIdleMs),
      workIdleMs: parsePositiveIntEnv('AGENT_SUPERVISOR_OPENCODE_IDLE_MS', mode.workIdleMs),
    };
  }

  getResourceState() {
    // Timers use monotonic time. Reproject the displayed deadline after a
    // clock adjustment or a VM resume without resetting the idle period.
    if (this.idleDeadlineMonotonic !== undefined && this.idleDeadlineMs !== undefined) {
      const projected = Date.now() + Math.round(this.idleDeadlineMonotonic - performance.now());
      if (Math.abs(projected - this.idleDeadlineMs) > 250) this.idleDeadlineMs = projected;
    }
    return {
      ...this.idlePolicy(),
      pid: this.serverProc?.pid,
      idleDeadlineMs: this.idleDeadlineMs,
      busy: this.activeDaemonOps > 0 || this.sessionListeners.size > 0 || !!this.inspectInFlight,
      starting: !!this.serverReadyPromise,
    };
  }

  setOnCacheUpdated(fn: (() => void) | null): void {
    this.onCacheUpdated = fn;
  }

  private clearLocations():void {
    for(const entry of this.warmedDirs.values())clearTimeout(entry.timer);
    this.warmedDirs.clear();
  }

  invalidateAfterUpdate(): void {
    this.clearDeferredBg();
    this.inspections.clear();
    this.cliPathCache = null;
    this.statsCache = null;
    this.modelContextMap.clear();
    this.clearLocations();
    this.onCacheUpdated?.();
  }

  knownCliVersion(file: string): string | null {
    if (this.cliPathCache?.path === file && this.cliPathCache.version) return this.cliPathCache.version;
    const status = this.cachedInspect?.status;
    return status?.path === file ? status.version : null;
  }

  async verifyUpdate(cliPath: string, version: string): Promise<void> {
    this.cliPathCache = {path:cliPath, version, checkedMs: Date.now()};
    const release = this.beginDaemonOp(false);
    try {
      await this.ensureServer();
      const dir = new URLSearchParams({'location[directory]':this.processes.isolatedChild?.cwd || os.homedir()});
      const result = await this.apiRequest<{data?:unknown[]}>('GET', '/api/model?' + dir);
      if (!Array.isArray(result?.data)) throw new Error('OpenCode 模型接口不兼容。');
    } finally { release(); }
  }

  private cacheFile(): string {
    return this.cacheDir ? path.join(this.cacheDir, 'opencode-inspect-cache.json') : '';
  }

  private hydrateCache(): void {
    const file = this.cacheFile();
    if (!file) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as OpenCodeInspectResult;
      if (!parsed || typeof parsed !== 'object' || !parsed.status || !Array.isArray(parsed.models)) return;
      if (!('directory' in parsed) || parsed.directory !== this.inspectDirectory ||
          !('catalogVersion' in parsed) || parsed.catalogVersion!==CATALOG_VERSION ||
          parsed.status.error || !parsed.status.available || !parsed.models.length) return;
      const caps = (parsed.capabilities || {}) as Partial<OpenCodeCapabilities>;
      parsed.capabilities = {
        agents: Array.isArray(caps.agents) ? caps.agents : [],
        commands: Array.isArray(caps.commands) ? caps.commands : [],
        skills: Array.isArray(caps.skills) ? caps.skills : [],
        mcps: Array.isArray(caps.mcps) ? caps.mcps : [],
        plugins: Array.isArray(caps.plugins) ? caps.plugins : [],
      };
      parsed.status.defaultAgent = defaultPrimaryAgent(parsed.capabilities.agents);
      if (typeof parsed.fetchedAtMs !== 'number') parsed.fetchedAtMs = 0;
      this.cachedInspect = parsed;
      if (parsed.stats7d && parsed.statsToday) {
        const fetchedAtMs = Math.min(parsed.stats7d.updatedMs, parsed.statsToday.updatedMs);
        if (!this.statsCache || this.statsCache.fetchedAtMs < fetchedAtMs) {
          this.statsCache = { stats7d: parsed.stats7d, statsToday: parsed.statsToday, fetchedAtMs };
        }
      }
      for (const model of parsed.models) {
        if (model.contextWindow) this.modelContextMap.set(model.id, model.contextWindow);
      }
    } catch {
      // no usable cache yet
    }
  }

  private persistCache(directory = this.inspectDirectory): void {
    const file = this.cacheFile();
    const value = this.inspections.get(directory);
    if (!file || !value || value.status.error || !value.status.available || !value.models.length) return;
    try {
      fs.mkdirSync(this.cacheDir, { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ ...value, directory, catalogVersion: CATALOG_VERSION }), { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch {
      // cache is best-effort only
    }
  }

  async detectCliAsync(force = false): Promise<{ path: string | null; version: string | null }> {
    if (this.shutdownJob || this.processes.closing) throw new Error('OpenCode 桥接服务正在关闭。');
    if (this.cliProbe) return this.cliProbe;
    const cached = this.cliPathCache;
    if (!force && cached && Date.now() - cached.checkedMs < 30_000) {
      return { path: cached.path, version: cached.version };
    }
    const probe = this.probeCli(force ? null : cached);
    this.cliProbe = probe;
    try {
      return await probe;
    } finally {
      if (this.cliProbe === probe) this.cliProbe = null;
    }
  }

  private async probeCli(cached: OpenCodeBridge['cliPathCache']): Promise<{ path: string | null; version: string | null }> {
    const cliPath = await resolveExecutableAsync('opencode', process.env.AGENT_SUPERVISOR_OPENCODE_PATH, [
      path.join(os.homedir(), '.opencode', 'bin', 'opencode'),
    ]);
    if (this.shutdownJob || this.processes.closing) throw new Error('OpenCode 桥接服务正在关闭。');
    let version = cached && cached.path === cliPath ? cached.version : null;
    if (cliPath && !version) {
      const res = await this.processes.execFile(
        cliPath, ['--version'], { timeout: 4000, maxBuffer: 64 * 1024 }, 'version',
      ).catch(() => null);
      version = res?.stdout.trim().split(/\r?\n/)[0] || null;
    }
    this.cliPathCache = { path: cliPath, version, checkedMs: Date.now() };
    return { path: cliPath, version };
  }

  isServerAlive(): boolean {
    return Boolean(!this.processes.closing && this.serverProc && this.serverProc.exitCode === null &&
      this.serverProc.signalCode === null && this.serverPort > 0);
  }

  private clearIdleShutdownTimer(): void {
    if (this.idleShutdownTimer) clearTimeout(this.idleShutdownTimer);
    this.idleShutdownTimer = null;
    this.idleDeadlineMs = undefined;
    this.idleDeadlineMonotonic = undefined;
  }

  private beginDaemonOp(isWork = true, passive = false): () => void {
    if (this.shutdownJob || this.processes.closing) throw new Error('OpenCode 桥接服务正在关闭。');
    this.activeDaemonOps++;
    if (isWork) this.daemonUsedForWork = true;
    if (!passive) this.idleSince = undefined;
    this.clearIdleShutdownTimer();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.activeDaemonOps--;
      this.scheduleIdleShutdownIfIdle();
    };
  }

  private isIdle(inspecting?: string): boolean {
    const inspectingOther = inspecting ? this.inspections.busyExcept(inspecting) : this.inspectInFlight;
    return !this.activeDaemonOps && !this.sessionListeners.size && !inspectingOther &&
      !this.serverReadyPromise && this.isServerAlive();
  }

  private scheduleIdleShutdownIfIdle(): void {
    if (!this.serverProc && !this.serverReadyPromise && !this.activeDaemonOps) this.daemonUsedForWork = false;
    if (!this.isIdle()) return;
    this.clearIdleShutdownTimer();
    const { inspectIdleMs, workIdleMs } = this.idlePolicy();
    const delay = this.daemonUsedForWork ? workIdleMs : inspectIdleMs;
    // A policy change adjusts the deadline from the start of the current idle
    // period, not from the time the user picked another setting.
    this.idleSince ??= { wall: Date.now(), monotonic: performance.now() };
    this.idleDeadlineMs = this.idleSince.wall + delay;
    this.idleDeadlineMonotonic = this.idleSince.monotonic + delay;
    this.idleShutdownTimer = setTimeout(() => {
      void this.releaseIdle().catch(() => {});
    }, Math.max(0, Math.ceil(this.idleDeadlineMonotonic - performance.now())));
    this.idleShutdownTimer.unref?.();
  }

  private disconnect(): void {
    this.clearIdleShutdownTimer();
    this.clearDeferredBg();
    if (this.sseReconnectTimer) clearTimeout(this.sseReconnectTimer);
    this.sseReconnectTimer = null;
    const req = this.sseReq;
    this.sseReq = null;
    req?.destroy();
    for (const pending of this.requests) pending.destroy(new Error('OpenCode 服务已关闭。'));
    this.requests.clear();
    this.clearLocations();
    this.idleSince = undefined;
    this.daemonUsedForWork = false;
    this.serverConfigStamp = undefined;
    this.serverProc = null;
    this.serverPort = 0;
    this.serverAuth = '';
  }

  // Release only this bridge's idle service. The process manager retains ownership
  // until close, including if an MCP shutdown races a TERM-resistant daemon.
  releaseIdle(): Promise<boolean> {
    return this.stopIdleServer();
  }

  private async stopIdleServer(inspecting?: string): Promise<boolean> {
    const proc = this.serverProc;
    if (!proc || !this.isIdle(inspecting)) return false;
    this.disconnect();
    const stopping = this.processes.stop(proc);
    this.stopping = stopping;
    try {
      await stopping;
      return true;
    } finally {
      if (this.stopping === stopping) this.stopping = null;
    }
  }

  shutdown(): void {
    void this.shutdownAndWait().catch(() => {});
  }

  shutdownAndWait(timeoutMs = 1500): Promise<void> {
    return this.shutdownJob ??= this.drain(timeoutMs);
  }

  stopUnconfirmed(dispatchId: string): boolean {
    return this.unresolvedStops.has(dispatchId);
  }

  private async drain(timeoutMs: number): Promise<void> {
    // Killing serve first can leave a busy native session indefinitely.
    // Use only the handles started by this instance. Keep the daemon alive
    // for interrupt + inbox reconciliation, with one shared deadline.
    this.clearDeferredBg();
    if (this.turns.size || this.compactions.size) {
      const active = [...this.turns];
      const stops: Promise<unknown>[] = active.map(turn => turn.interrupt());
      for (const id of this.compactions) {
        if (!active.some(turn => turn.sessionId === id)) {
          stops.push(this.apiRequest('POST', `/api/session/${encodeURIComponent(id)}/interrupt`, {}, 1000));
        }
      }
      const stopping = Promise.allSettled(stops);
      // A prompt POST can be accepted while its connection stalls. Give
      // the receipt a short grace period, then stop waiting for that POST
      // so the native interrupt and inbox cancellation can still run.
      const abortPosts = setTimeout(() => {
        for (const request of this.requests) {
          if (request.method === 'POST' && /\/(prompt|command)$/.test(request.path)) {
            request.destroy(new Error('监管器正在关闭，提交结果待核实。'));
          }
        }
      }, Math.min(200, Math.floor(timeoutMs / 4)));
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([stopping, new Promise<void>(resolve => {
          timer = setTimeout(resolve, Math.min(timeoutMs, 1500));
        })]);
      } finally {
        clearTimeout(timer);
        clearTimeout(abortPosts);
      }
      for (const turn of this.turns) this.unresolvedStops.add(turn.dispatchId);
    }
    const closed = this.processes.shutdownAndWait(timeoutMs);
    this.inspections.clear();
    this.disconnect();
    await closed;
    this.endSessions('session.execution.interrupted', '监管器正在关闭。');
  }

  private scheduleSseReconnect(delayMs: number): void {
    if (this.sseReconnectTimer) return;
    if (!this.isServerAlive()) return;
    this.sseReconnectTimer = setTimeout(() => {
      this.sseReconnectTimer = null;
      this.startSseLoop();
    }, delayMs);
    this.sseReconnectTimer.unref?.();
  }

  private ensureServer(): Promise<void> {
    if (this.shutdownJob || this.processes.closing) return Promise.reject(new Error('OpenCode 桥接服务正在关闭。'));
    if (this.isServerAlive()) return Promise.resolve();
    if (this.serverReadyPromise) return this.serverReadyPromise;

    const ready = this.startServer().finally(() => {
      if (this.serverReadyPromise !== ready) return;
      this.serverReadyPromise = null;
      // A cancel while waiting for --version or the startup banner may have
      // released the last operation before the idle timer could be armed.
      this.scheduleIdleShutdownIfIdle();
    });
    this.serverReadyPromise = ready;
    return ready;
  }

  private async startServer(): Promise<void> {
    if (this.stopping) await this.stopping;
    if (this.shutdownJob || this.processes.closing) throw new Error('OpenCode 桥接服务正在关闭。');
    const cli = await this.detectCliAsync();
    if (this.shutdownJob || this.processes.closing) throw new Error('OpenCode 桥接服务正在关闭。');
    if (!cli.path) throw new Error('未检测到本机 OpenCode CLI，请先安装 opencode。');

    await new Promise<void>((resolve, reject) => {
      this.serverConfigStamp = modelConfigStamp('opencode');
      const proc = this.processes.spawn(cli.path!, ['serve', '--hostname', '127.0.0.1', '--port', '0'], {
        cwd: this.processes.probeCwd?.() ?? os.homedir(), windowsHide: true,
      }, 'serve');
      this.serverProc = proc;
      proc.stderr.resume();
      proc.stdin.on('error', () => {});

      let buf = '';
      let settled = false;
      const fail = (message: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error(message));
      };
      const retire = (error: string) => {
        fail(error);
        if (this.serverProc !== proc) return;
        // exit makes isServerAlive() false before inherited pipes close. Fence
        // restarts immediately, but keep writers until the entire group exits.
        this.disconnect();
        const stopping = this.processes.stop(proc, 0, 500).then(() => {
          if (this.stopping === stopping) this.stopping = null;
          if (!this.processes.closing) this.endSessions('session.execution.failed', error);
        });
        this.stopping = stopping;
      };
      const timer = setTimeout(() => {
        if (!settled) retire('启动本机 OpenCode v2 服务超时');
      }, 15_000);
      proc.once('error', err => {
        if (!settled) retire('启动 OpenCode 服务失败：' + err.message);
      });
      const onExit = (code: number | null) => retire('OpenCode 后台服务退出 (exit ' + (code ?? 'unknown') + ')');
      proc.once('exit', onExit);
      proc.once('close', onExit); // Startup failures can close without exit.
      const onStdout = (chunk: Buffer) => {
        if (settled || this.serverProc !== proc || this.processes.closing) return;
        buf = (buf + chunk.toString('utf8')).slice(-16_384);
        // Require a trailing newline so split chunks never truncate a credential.
        const port = Number(buf.match(/listening on http:\/\/127\.0\.0\.1:(\d+)[^\r\n]*\r?\n/)?.[1]);
        const pw = buf.match(/password\s+(\S+)[^\r\n]*\r?\n/)?.[1];
        if (!port || !pw) return;
        settled = true;
        clearTimeout(timer);
        buf = '';
        proc.stdout.off('data', onStdout);
        proc.stdout.resume();
        this.serverPort = port;
        this.serverAuth = 'Basic ' + Buffer.from('opencode:' + pw).toString('base64');
        this.startSseLoop();
        resolve();
      };
      proc.stdout.on('data', onStdout);
    });
  }

  private endSessions(type: string, error: string): void {
    for (const listeners of this.sessionListeners.values()) {
      for (const listener of listeners) {
        try {
          listener.onEvent({ type, data: { error } });
        } catch {
          // Do not let one consumer prevent another listener from unwinding.
        }
      }
    }
  }

  private startSseLoop(): void {
    if (!this.isServerAlive() || !this.serverAuth) return;
    if (this.sseReconnectTimer) {
      clearTimeout(this.sseReconnectTimer);
      this.sseReconnectTimer = null;
    }
    const prevReq = this.sseReq;
    this.sseReq = null;
    try {
      prevReq?.destroy();
    } catch {
      // ignore
    }

    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: this.serverPort,
        path: '/api/event',
        method: 'GET',
        headers: {
          Authorization: this.serverAuth,
          Accept: 'text/event-stream',
        },
      },
      (res) => {
        if (this.sseReq !== req) {
          res.resume();
          return;
        }
        if ((res.statusCode ?? 0) !== 200) {
          res.resume();
          this.scheduleSseReconnect(1500);
          return;
        }
        let buffer = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          if (this.sseReq !== req) return;
          buffer += chunk;
          const sepRe = /\r?\n\r?\n/;
          let m: RegExpExecArray | null;
          while ((m = sepRe.exec(buffer)) !== null) {
            const rawBlock = buffer.slice(0, m.index);
            buffer = buffer.slice(m.index + m[0].length);
            this.handleSseBlock(rawBlock);
          }
          // Guard against unbounded growth from a malformed/dropped SSE stream.
          if (buffer.length > 1_500_000) buffer = '';
        });
        const onClosed = () => {
          if (this.sseReq !== req) return;
          this.scheduleSseReconnect(1000);
        };
        res.on('end', onClosed);
        res.on('close', onClosed);
        res.on('error', onClosed);
      },
    );
    req.on('error', () => {
      if (this.sseReq !== req) return;
      this.scheduleSseReconnect(1500);
    });
    this.sseReq = req;
    req.end();
  }

  private handleSseBlock(block: string): void {
    const dataLines: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) return;
    const raw = dataLines.join('\n');
    let evt: Record<string, unknown>;
    try {
      evt = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }
    // Catalog notifications are scoped to a Location, not a session.
    if (['config.updated','integration.updated','provider.updated','model.updated','agent.updated','plugin.updated'].includes(String(evt.type))) {
      const dir=(evt.location as {directory?:unknown}|undefined)?.directory;
      if(typeof dir==='string' && path.isAbsolute(dir))this.catalogChanged(path.resolve(dir));
      return;
    }
    const data = (evt.data && typeof evt.data === 'object' ? evt.data : {}) as Record<string, unknown>;
    const durable = (evt.durable && typeof evt.durable === 'object' ? evt.durable : {}) as Record<string, unknown>;
    const form = (data.form && typeof data.form === 'object' ? data.form : {}) as Record<string, unknown>;
    const sid = String(
      data.sessionID ||
        durable.aggregateID ||
        form.sessionID ||
        (data.session && typeof data.session === 'object' ? (data.session as Record<string, unknown>).id : '') ||
        '',
    );
    if (!sid) return;
    const listeners = this.sessionListeners.get(sid);
    if (!listeners) return;
    for (const listener of listeners) {
      try {
        listener.onEvent(evt);
      } catch {
        // isolate listener errors
      }
    }
  }

  private sendPrompt(
    sessionId: string,
    id: string,
    message: string,
    delivery: 'steer' | 'queue',
    attachments: StoredAttachment[] = [],
  ): Promise<{ data?: { id?: string; sessionID?: string } }> {
    const text = appendFileReferences(message, attachments.filter(({ kind }) => kind === 'file'));
    const files = attachments
      .filter(({ kind }) => kind !== 'file')
      .map(({ name, path }) => ({ name, uri: pathToFileURL(path).href }));
    return this.apiRequest('POST', `/api/session/${encodeURIComponent(sessionId)}/prompt`, {
      id,
      text,
      delivery,
      ...(files.length ? { files } : {}),
    });
  }

  private apiRequest<T = unknown>(
    method: string,
    apiPath: string,
    body?: unknown,
    timeoutMs = 15_000,
  ): Promise<T> {
    return new Promise((resolve, reject) => {
      if (!this.serverPort || this.processes.closing) return reject(new Error('OpenCode 服务未就绪'));
      const payload = body !== undefined ? JSON.stringify(body) : undefined;
      const headers: Record<string, string | number> = {
        Authorization: this.serverAuth,
        Accept: 'application/json',
      };
      if (payload !== undefined) {
        headers['Content-Type'] = 'application/json';
        headers['Content-Length'] = Buffer.byteLength(payload);
      }
      let done = false;
      const settleResolve = (val: T) => {
        if (done) return;
        done = true;
        resolve(val);
      };
      const settleReject = (err: Error) => {
        if (done) return;
        done = true;
        reject(err);
      };
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port: this.serverPort,
          path: apiPath,
          method,
          headers,
        },
        (res) => {
          // Enforce both Content-Length and the streamed count. Never parse a
          // truncated response as a successful empty result.
          let size = 0;
          let text = '';
          const decoder = new TextDecoder();
          const rejectOversized = () => {
            text = '';
            settleReject(new Error('OpenCode HTTP 响应超过 8 MiB 限制。'));
            res.destroy();
          };
          if (Number(res.headers['content-length']) > MAX_API_BYTES) return rejectOversized();
          res.on('data', (chunk: Buffer) => {
            if (done) return;
            size += chunk.length;
            if (size > MAX_API_BYTES) return rejectOversized();
            text += decoder.decode(chunk, { stream: true });
          });
          res.on('end', () => {
            if (done) return;
            text += decoder.decode();
            const code = res.statusCode ?? 0;
            if (code < 200 || code >= 300) {
              const Failure = code >= 400 && code < 500 && code !== 408 ? OpenCodeRefusal : Error;
              return settleReject(new Failure(`OpenCode API ${method} ${apiPath} HTTP ${code}: ${excerpt(text, 300)}`));
            }
            if (!text.trim() || code === 204) return settleResolve(undefined as T);
            try {
              settleResolve(JSON.parse(text) as T);
            } catch {
              settleResolve(text as T);
            }
          });
          res.on('error', (err) => settleReject(err));
          res.on('close', () => {
            if (!res.complete) {
              settleReject(new Error(`OpenCode API ${method} ${apiPath} 连接意外中断`));
            }
          });
        },
      );
      this.requests.add(req);
      const timer = setTimeout(() => {
        req.destroy(new Error(`OpenCode API ${method} ${apiPath} 超时`));
      }, timeoutMs);
      timer.unref?.();
      req.once('close', () => {
        clearTimeout(timer);
        this.requests.delete(req);
        if (!done) settleReject(new Error('OpenCode 请求已关闭。'));
      });
      req.on('error', (err) => settleReject(err));
      if (payload !== undefined) req.write(payload);
      req.end();
    });
  }

  private catalogChanged(dir:string):void {
    const entry=this.warmedDirs.get(dir);
    if(!entry || this.shutdownJob)return;
    entry.revision++;
    const old=this.inspections.get(dir);
    if(!old)return; // No consumer yet, or the first read is still warming.
    // Do not resurrect an invalidated snapshot if the process exits before
    // the coalesced refresh. A newer write by a different window is unrelated.
    const file=this.cacheFile();
    if(file && old.fetchedAtMs){
      try {
        const saved=JSON.parse(fs.readFileSync(file,'utf8'));
        if(saved.directory===dir && saved.fetchedAtMs===old.fetchedAtMs)fs.unlinkSync(file);
      } catch { /* The on-disk cache is optional. */ }
    }
    this.inspections.set(dir,{...old,fetchedAtMs:0,status:{...old.status,error:'OpenCode 模型目录更新中，请稍候。'}},Date.now());
    clearTimeout(entry.timer);
    entry.timer=setTimeout(()=>{
      if(!this.isServerAlive() || this.warmedDirs.get(dir)!==entry || !this.inspections.get(dir)?.status.error)return;
      // A native update supersedes a failed lookup's backoff. Use the
      // foreground scheduler to join an active job or wait for a free slot.
      void this.inspectDirectoryNow(dir,false).catch(()=>{});
    },150);
    entry.timer.unref();
  }

  // Like the native "opencode models" command, wait for the first plugin
  // activation. /api/model can already list enabled but unusable providers.
  // Check even a known directory: the daemon may have evicted its Location.
  private async warmLocation(dir:string):Promise<Record<string,unknown>[]> {
    const directory=path.resolve(dir);
    if(!this.warmedDirs.has(directory)){
      if(this.warmedDirs.size>=120){
        const first=this.warmedDirs.keys().next().value!;
        clearTimeout(this.warmedDirs.get(first)?.timer);
        this.warmedDirs.delete(first);
      }
      this.warmedDirs.set(directory,{stamp:modelConfigStamp('opencode',directory),revision:0});
    }
    const q=new URLSearchParams({'location[directory]':directory});
    const deadline=performance.now()+12000;
    while(performance.now()<deadline && !this.shutdownJob && this.isServerAlive()){
      const plugins=await this.apiRequest<{data?:Record<string,unknown>[]}>(
        'GET','/api/plugin?'+q,undefined,Math.max(1,Math.ceil(deadline-performance.now())),
      ).catch(()=>null);
      if(!Array.isArray(plugins?.data))break;
      if(plugins.data.length)return plugins.data;
      await new Promise(resolve=>setTimeout(resolve,100));
    }
    throw new Error('无法核实 OpenCode 插件是否加载完成，请稍后刷新模型。');
  }

  private async checkModel(query:string, model:NonNullable<NativeSession['model']>):Promise<void>{
    const response=await this.apiRequest<{data?:Record<string,unknown>[]}>('GET','/api/model?'+query);
    if(!Array.isArray(response?.data))throw new Error('无法核实 OpenCode 模型，请刷新后再派单。');
    const matches=response.data.filter(m=>enabledModel(m) && (m.id || m.modelID)===model.id);
    const selected=matches.find(m=>m.providerID===model.providerID);
    const name=model.providerID+'/'+model.id;
    if(!selected){
      const alternatives=matches.slice(0,3).map(m=>m.providerID+'/'+model.id);
      throw new Error('OpenCode 模型 '+name+' 当前不可用，请刷新并重新选择。'+
        (alternatives.length?'其他供应商有同名模型：'+alternatives.join('、')+'。未自动切换。':''));
    }
    if(model.variant && model.variant!=='default' && !variants(selected).includes(model.variant))
      throw new Error('OpenCode 模型 '+name+' 的思考档位 '+model.variant+' 不可用，请重新选择。');
  }

  private statsInFlight: Promise<void> | null = null;
  private statsAttemptMs = 0;

  private async fetchStats(
    proc: ChildProcessWithoutNullStreams, days: 7 | 0, now: Date,
  ): Promise<OpenCodeUsageStats | null> {
    // OpenCode's --days 7 includes today. Calendar subtraction also handles
    // daylight saving transitions where a day is not exactly 24 hours.
    const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (days ? days - 1 : 0));
    const query = new URLSearchParams({
      from: String(start.getTime()),
      to: String(now.getTime()),
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
      tools: days ? 'detail' : 'summary',
    });
    try {
      const { data } = await this.apiRequest<{ data?: Record<string, unknown> }>(
        'GET', '/api/experimental/session/stats?' + query, undefined, 5000,
      );
      if (data && typeof data.sessions === 'number' && data.tokens) return parseStatsPayload(data);
    } catch (error) {
      if (!/HTTP (404|405|501)\b/.test(String(error))) return null;
    }
    // Compatibility fallback for older API implementations. Never run a bare
    // "opencode stats", which can start a separate daemon for each invocation.
    const cli = this.cliPathCache?.path;
    if (!cli || proc !== this.serverProc || !this.isServerAlive()) return null;
    const credentials = Buffer.from(this.serverAuth.slice(6), 'base64').toString('utf8');
    const args = ['stats', '--days', String(days), '--cost', '--json', '--server', 'http://127.0.0.1:' + this.serverPort];
    if (days) args.push('--models', '--tools');
    try {
      const { stdout } = await this.processes.execFile(cli, args, {
        timeout: 5000,
        env: { ...process.env, OPENCODE_SERVER_USERNAME: 'opencode', OPENCODE_SERVER_PASSWORD: credentials.slice('opencode:'.length) },
      }, 'stats');
      return parseStatsPayload(JSON.parse(stdout));
    } catch {
      return null;
    }
  }

  private refreshStatsBackground(force = false): void {
    const proc = this.serverProc;
    if (!proc || !this.isServerAlive() || this.statsInFlight) return;
    const now = new Date();
    const ttlMs = this.resourceMode === 'performance' ? 60_000 : 180_000;
    if (!force && (this.resourceMode === 'eco' ||
        now.getTime() - this.statsAttemptMs < 30_000 ||
        (this.statsCache && now.getTime() - this.statsCache.fetchedAtMs < ttlMs))) return;
    this.statsAttemptMs = now.getTime();
    // Passive refreshes may delay teardown until their response arrives, but
    // must not continually push the idle deadline forward.
    const release = this.beginDaemonOp(false, true);
    this.statsInFlight = (async () => {
      const week = await this.fetchStats(proc, 7, now);
      if (proc !== this.serverProc || !this.isServerAlive()) return;
      const today = await this.fetchStats(proc, 0, now);
      if (proc !== this.serverProc || !this.isServerAlive() || (!week && !today)) return;
      const stats7d = week ?? this.statsCache?.stats7d ?? null;
      const statsToday = today ?? this.statsCache?.statsToday ?? null;
      this.statsCache = { stats7d, statsToday, fetchedAtMs: now.getTime() };
      if (this.cachedInspect) {
        this.cachedInspect = { ...this.cachedInspect, stats7d, statsToday };
        this.persistCache();
      }
      this.onCacheUpdated?.();
    })().catch(() => {
      // Keep the last successful sample when the optional stats API is unavailable.
    }).finally(() => {
      this.statsInFlight = null;
      release();
    });
  }


  private inspectDirectoryNow(directory: string, force: boolean): Promise<OpenCodeInspectResult> {
    return this.inspections.refresh(directory, async stamp => {
      const loaded = this.warmedDirs.get(directory)?.stamp;
      const changed = (loaded !== undefined && loaded !== stamp) ||
        (this.serverConfigStamp !== undefined && this.serverConfigStamp !== modelConfigStamp('opencode'));
      if (changed && this.isServerAlive()) {
        // The preceding lookup can still be collecting optional usage
        // statistics. Give it a moment, then recheck all other activity.
        if (this.statsInFlight && this.activeDaemonOps === 1 && !this.sessionListeners.size) {
          let timer: NodeJS.Timeout | undefined;
          try {
            await Promise.race([this.statsInFlight, new Promise<void>(resolve => {
              timer = setTimeout(resolve, 1000);
              timer.unref();
            })]);
          } finally { clearTimeout(timer); }
        }
        const released = await this.stopIdleServer(directory);
        if (!released && this.isServerAlive()) {
          return this.inspectionFailure(this.cliPathCache, 'OpenCode 配置已变化，服务正在使用中。请稍后刷新模型。');
        }
      }
      return this.runInspect(directory, force);
    }, result => {
      if (this.statsCache) {
        result = { ...result, stats7d: this.statsCache.stats7d, statsToday: this.statsCache.statsToday };
      }
      this.inspections.set(directory, result);
      this.persistCache(directory);
      this.onCacheUpdated?.();
      return result;
    }).finally(() => this.scheduleIdleShutdownIfIdle());
  }

  private startBackgroundInspect(directory: string): void {
    if (this.processes.closing || !this.inspections.canRefresh(directory)) return;
    void this.inspectDirectoryNow(directory, false).catch(() => {});
  }

  private clearDeferredBg(): void {
    if (this.deferredBgTimer) {
      clearTimeout(this.deferredBgTimer);
      this.deferredBgTimer = null;
    }
  }

  private scheduleDeferredBg(delayMs: number, fn: () => void): void {
    if (this.processes.closing) return;
    if (this.deferredBgTimer) return;
    this.deferredBgTimer = setTimeout(() => {
      this.deferredBgTimer = null;
      fn();
    }, delayMs);
    this.deferredBgTimer.unref?.();
  }

  async inspect(
    cwd = '',
    force = false,
    opts: InspectionOptions = {},
  ): Promise<OpenCodeInspectResult> {
    if (this.shutdownJob || this.processes.closing) throw new Error('OpenCode 桥接服务正在关闭。');
    const directory = path.resolve(cwd || os.homedir());
    if (directory !== this.inspectDirectory) {
      this.inspectDirectory = directory;
      if (!this.cachedInspect) this.hydrateCache();
    }
    const staleTtlMs = 1_800_000; // 30 min for static model/agent/command catalog
    const now = Date.now();
    const cached = this.cachedInspect;
    const age = cached ? now - cached.fetchedAtMs : Infinity;
    if (force || (cached && this.inspections.needsLookup(directory, cached, opts))) {
      this.clearDeferredBg();
      return this.inspectDirectoryNow(directory, force);
    }
    if (cached) {
      const hasCachedCatalog =
        cached.models.length > 0 || cached.capabilities.agents.length > 0;
      if (!opts.skipRefresh) {
        if (this.resourceMode === 'performance') this.refreshStatsBackground(false);
        // Never wake a cold OpenCode daemon solely from opening/polling the side pane when a valid
        // disk catalog cache already exists; only background-refresh when the daemon is already alive
        // or the cache has no models/agents yet. Explicit Refresh (force=true) or real tasks wake on demand.
        if (opts.backgroundOnly && this.isIdle() && this.inspections.canRefresh(directory) &&
            this.inspections.configChanged(directory)) {
          this.startBackgroundInspect(directory);
        } else if (
          (!hasCachedCatalog || this.isServerAlive()) &&
          age >= staleTtlMs &&
          this.inspections.canRefresh(directory)
        ) {
          this.scheduleDeferredBg(1500, () => {
            const current = this.inspections.get(directory);
            const curAge = current ? Date.now() - current.fetchedAtMs : Infinity;
            const curHasCatalog = Boolean(
              current && (current.models.length > 0 || current.capabilities.agents.length > 0),
            );
            if (
              (!curHasCatalog || this.isServerAlive()) &&
              curAge >= staleTtlMs
            ) {
              this.startBackgroundInspect(directory);
            }
          });
        }
      }
      return this.statsCache ?
        { ...cached, stats7d: this.statsCache.stats7d, statsToday: this.statsCache.statsToday } : cached;
    }

    if (opts.skipRefresh || opts.backgroundOnly) {
      const cli = await this.detectCliAsync(false);
      const emptyCaps: OpenCodeCapabilities = {
        agents: [],
        commands: [],
        skills: [],
        mcps: [],
        plugins: [],
      };
      const loaded = this.inspections.get(directory);
      if (loaded) return loaded;
      if (cli.path && !opts.skipRefresh) this.startBackgroundInspect(directory);
      return {
        status: {
          available: Boolean(cli.path),
          path: cli.path,
          version: cli.version,
          error: cli.path ? null : '未在 PATH 中找到 opencode CLI',
        },
        models: [],
        capabilities: emptyCaps,
        quota: readCachedOpenCodeQuota(),
        stats7d: this.statsCache?.stats7d || null,
        statsToday: this.statsCache?.statsToday || null,
        fetchedAtMs: 0,
      };
    }

    return this.inspectDirectoryNow(directory, force);
  }

  /** Refresh usage stats after a completed OpenCode turn without spawning an idle daemon or re-fetching all 8 endpoints. */
  refreshUsageAfterTurn(cwd = ''): void {
    if (!this.isServerAlive() || this.resourceMode === 'eco') return;
    this.refreshStatsBackground(true);
    const safeDir = cwd && fs.existsSync(cwd) ? cwd : os.homedir();
    const q = new URLSearchParams({ 'location[directory]': safeDir }).toString();
    const releaseOp = this.beginDaemonOp(true);
    void this.apiRequest<{ data?: Record<string, unknown> | null }>('GET', `/api/experimental/usage/limits?${q}`)
      .then((res) => {
        const ul = res?.data;
        if (!ul || typeof ul !== 'object') return;
        const windows: QuotaWindow[] = [];
        for (const [k, v] of Object.entries(ul)) {
          if (v && typeof v === 'object') {
            const obj = v as Record<string, unknown>;
            const pct = typeof obj.percent === 'number' ? obj.percent : obj.usedPercent;
            if (typeof pct === 'number') {
              windows.push({
                key: k,
                label: k,
                windowMinutes: null,
                usedPercent: Math.max(0, Math.min(100, pct)),
                remainingPercent: Math.max(0, Math.min(100, 100 - pct)),
                resetsAtMs: typeof obj.resetsAt === 'number' ? obj.resetsAt : null,
              });
            }
          }
        }
        const cached = this.inspections.get(safeDir);
        if (windows.length > 0 && cached) {
          this.inspections.set(safeDir, {
            ...cached,
            quota: { plan: 'OpenCode', windows, updatedMs: Date.now(), source: 'api' },
          });
          this.persistCache(safeDir);
          this.onCacheUpdated?.();
        }
      })
      .catch(() => {})
      .finally(releaseOp);
  }

  private inspectionFailure(cli: null | { path: string | null; version: string | null },
    error: string): OpenCodeInspectResult {
    return {
      status: { available: true, path: cli?.path ?? null, version: cli?.version ?? null, error },
      models: [],
      capabilities: { agents: [], commands: [], skills: [], mcps: [], plugins: [] },
      quota: readCachedOpenCodeQuota(), stats7d: this.statsCache?.stats7d || null,
      statsToday: this.statsCache?.statsToday || null, fetchedAtMs: 0,
    };
  }

  private async runInspect(cwd: string, force: boolean, retry = true): Promise<OpenCodeInspectResult> {
    const cli = await this.detectCliAsync(force);
    const emptyCaps: OpenCodeCapabilities = { agents: [], commands: [], skills: [], mcps: [], plugins: [] };
    if (!cli.path) {
      return {
        status: { available: false, path: null, version: null, error: '未在 PATH 中找到 opencode CLI' },
        models: [],
        capabilities: emptyCaps,
        quota: null,
        stats7d: null,
        statsToday: null,
        fetchedAtMs: Date.now(),
      };
    }

    const safeDir = cwd && fs.existsSync(cwd) ? cwd : os.homedir();
    const q = new URLSearchParams({ 'location[directory]': safeDir }).toString();
    const releaseOp = this.beginDaemonOp(false);

    try {
      await this.ensureServer();
      const pluginRows=await this.warmLocation(safeDir);
      const revision=this.warmedDirs.get(safeDir)?.revision;

      const [modelsRes, defaultModelRes, agentsRes, commandsRes, skillsRes, mcpRes, usageLimitsRes] =
        await Promise.all([
          this.apiRequest<{ data?: Array<Record<string, unknown>> }>('GET', `/api/model?${q}`).catch(() => null),
          this.apiRequest<{ data?: Record<string, unknown> | null }>('GET', `/api/model/default?${q}`).catch(() => ({
            data: null,
          })),
          this.apiRequest<{ data?: Array<Record<string, unknown>> }>('GET', `/api/agent?${q}`).catch(() => null),
          this.apiRequest<{ data?: Array<Record<string, unknown>> }>('GET', `/api/command?${q}`).catch(() => ({
            data: [],
          })),
          this.apiRequest<{ data?: Array<Record<string, unknown>> }>('GET', `/api/skill?${q}`).catch(() => ({ data: [] })),
          this.apiRequest<{ data?: Array<Record<string, unknown>> }>('GET', `/api/mcp?${q}`).catch(() => ({ data: [] })),
          this.apiRequest<{ data?: Record<string, unknown> | null }>('GET', `/api/experimental/usage/limits?${q}`).catch(
            () => ({ data: null }),
          ),
        ]);

      if(revision!==this.warmedDirs.get(safeDir)?.revision){
        if(retry)return this.runInspect(safeDir,false,false);
        throw new Error('OpenCode 模型目录正在变化，请稍后刷新。');
      }
      if (!Array.isArray(modelsRes?.data) || !Array.isArray(agentsRes?.data)) {
        throw new Error('无法核实 OpenCode 模型或 Agent 列表，请重新刷新。');
      }
      const defaultModelObj = defaultModelRes?.data;
      const defaultFullId =
        defaultModelObj && defaultModelObj.providerID && defaultModelObj.id
          ? `${defaultModelObj.providerID}/${defaultModelObj.id}`
          : null;

      const byId = new Map<string, ModelDescriptor>();
      for (const m of modelsRes?.data || []) {
        if(!enabledModel(m))continue;
        const providerId = String(m.providerID || '');
        const modelId = String(m.id || m.modelID || '');
        if (!providerId || !modelId) continue;
        const fullId = `${providerId}/${modelId}`;
        const efforts = variants(m);
        const limit = (m.limit && typeof m.limit === 'object' ? m.limit : {}) as Record<string, unknown>;
        const costArr = Array.isArray(m.cost) ? m.cost : m.cost ? [m.cost] : [];
        const cost0 = (costArr[0] && typeof costArr[0] === 'object' ? costArr[0] : {}) as Record<string, unknown>;
        const cacheCost = (cost0.cache && typeof cost0.cache === 'object' ? cost0.cache : {}) as Record<string, unknown>;
        const ctxLimit = typeof limit.context === 'number' ? limit.context : undefined;
        if (ctxLimit) {
          if (this.modelContextMap.size >= 2000) {
            const oldest = this.modelContextMap.keys().next().value as string | undefined;
            if (oldest) this.modelContextMap.delete(oldest);
          }
          this.modelContextMap.set(fullId, ctxLimit);
        }
        byId.set(fullId, {
          id: fullId,
          modelId,
          providerId,
          displayName: String(m.name || modelId),
          efforts,
          contextWindow: ctxLimit,
          outputLimit: typeof limit.output === 'number' ? limit.output : undefined,
          isDefault: fullId === defaultFullId,
          cost:
            typeof cost0.input === 'number' || typeof cost0.output === 'number'
              ? {
                  input: typeof cost0.input === 'number' ? cost0.input : undefined,
                  output: typeof cost0.output === 'number' ? cost0.output : undefined,
                  cacheRead: typeof cacheCost.read === 'number' ? cacheCost.read : undefined,
                }
              : undefined,
        });
      }

      // The live directory is authoritative, including project-local and
      // custom providers. Never resurrect disabled entries from a JSON file.
      if(!byId.size)throw new Error('OpenCode 暂无可核实的模型，请检查供应商配置后刷新。');

      const agents = (agentsRes?.data || [])
        .filter((a) => !a.hidden && a.id !== 'compaction' && a.id !== 'title' && a.id !== 'summary')
        .map((a) => {
          const ref = a.model as NativeSession['model'];
          const model = typeof ref?.providerID === 'string' && typeof ref.id === 'string'
            ? ref.providerID + '/' + ref.id : undefined;
          return {
            id: String(a.id || a.name || ''),
            name: String(a.name || a.id || ''),
            mode: typeof a.mode === 'string' ? a.mode : undefined,
            description: typeof a.description === 'string' ? a.description : undefined,
            model, variant: model && typeof ref?.variant === 'string' && ref.variant !== 'default' ? ref.variant : undefined,
          };
        })
        .filter((a) => a.id);

      const commands = (commandsRes?.data || [])
        .map((c) => ({
          name: String(c.name || ''),
          description: typeof c.description === 'string' ? c.description : undefined,
        }))
        .filter((c) => c.name);

      const skills = (skillsRes?.data || [])
        .map((s) => ({
          id: String(s.id || s.name || ''),
          name: String(s.name || s.id || ''),
          description: typeof s.description === 'string' ? s.description : undefined,
        }))
        .filter((s) => s.id);

      const mcps = (mcpRes?.data || [])
        .map((m) => ({
          name: String(m.name || m.id || ''),
          status: typeof m.status === 'string' ? m.status : undefined,
        }))
        .filter((m) => m.name);

      const plugins = (pluginRows || [])
        .map((p) => ({
          id: String(p.id || p.name || ''),
          name: typeof p.name === 'string' ? p.name : undefined,
        }))
        .filter((p) => p.id);

      // Refresh usage stats in background so inspect/force-refresh stays fast (<100ms)
      this.refreshStatsBackground(force);

      // Quota: check native /api/experimental/usage/limits first, then local usage-stat cache
      let quota: OpenCodeQuota | null = null;
      const ul = usageLimitsRes?.data;
      if (ul && typeof ul === 'object') {
        const windows: QuotaWindow[] = [];
        for (const [k, v] of Object.entries(ul)) {
          if (v && typeof v === 'object') {
            const obj = v as Record<string, unknown>;
            const pct = typeof obj.percent === 'number' ? obj.percent : obj.usedPercent;
            if (typeof pct === 'number') {
              windows.push({
                key: k,
                label: k,
                windowMinutes: null,
                usedPercent: Math.max(0, Math.min(100, pct)),
                remainingPercent: Math.max(0, Math.min(100, 100 - pct)),
                resetsAtMs: typeof obj.resetsAt === 'number' ? obj.resetsAt : null,
              });
            }
          }
        }
        if (windows.length > 0) {
          quota = { plan: 'OpenCode', windows, updatedMs: Date.now(), source: 'api' };
        }
      }
      if (!quota) quota = readCachedOpenCodeQuota();

      return {
        status: {
          available: true,
          path: cli.path,
          version: cli.version,
          defaultModel: defaultFullId && byId.has(defaultFullId) ? defaultFullId : null,
          defaultAgent: defaultPrimaryAgent(agents),
        },
        models: Array.from(byId.values()),
        capabilities: { agents, commands, skills, mcps, plugins },
        quota,
        stats7d: this.statsCache?.stats7d || null,
        statsToday: this.statsCache?.statsToday || null,
        fetchedAtMs: Date.now(),
      };
    } catch (err) {
      return this.inspectionFailure(cli, err instanceof Error ? err.message : String(err));
    } finally {
      releaseOp();
    }
  }

  async getSessionDiff(sessionId: string, opts: { allowSpawn?: boolean } = {}): Promise<DiffFile[] | null> {
    if (!sessionId) return null;
    if (opts.allowSpawn === false && !this.isServerAlive()) return null;
    const releaseOp = this.beginDaemonOp(true);
    try {
      await this.ensureServer();
      const res = await this.apiRequest<{ data?: Array<Record<string, unknown>> }>(
        'GET',
        `/api/session/${encodeURIComponent(sessionId)}/diff?context=3`,
      );
      if (!Array.isArray(res?.data)) return null;
      let remaining = MAX_DIFF_CHARS;
      return res.data.map((d) => {
        const st = String(d.status || 'modified');
        const kind: DiffFile['kind'] = st === 'added' ? 'added' : st === 'deleted' ? 'deleted' : 'modified';
        const raw = String(d.patch || '');
        const patch = excerpt(raw, Math.min(MAX_PATCH_CHARS, remaining));
        remaining -= patch.length;
        const fallbackCounts = countPatchStats(patch);
        return {
          path: String(d.file || ''),
          kind,
          additions: typeof d.additions === 'number' ? d.additions : fallbackCounts.additions,
          deletions: typeof d.deletions === 'number' ? d.deletions : fallbackCounts.deletions,
          patch,
          truncated: Boolean(d.more) || raw.length > patch.length,
          source: 'native' as const,
        };
      });
    } catch {
      return null;
    } finally {
      releaseOp();
    }
  }

  async getSessionContextUsage(sessionId: string, opts: { allowSpawn?: boolean } = {}): Promise<ContextUsage | null> {
    if (!sessionId) return null;
    if (opts.allowSpawn === false && !this.isServerAlive()) return null;
    const releaseOp = this.beginDaemonOp(true);
    try {
      await this.ensureServer();
      const res = await this.apiRequest<{ data?: Record<string, unknown> }>(
        'GET',
        `/api/experimental/session/${encodeURIComponent(sessionId)}/context/usage`,
      );
      const data = res?.data;
      if (!data) return null;
      const win = (data.window && typeof data.window === 'object' ? data.window : {}) as Record<string, unknown>;
      const cache = (data.cache && typeof data.cache === 'object' ? data.cache : {}) as Record<string, unknown>;
      const cacheLast = (cache.last && typeof cache.last === 'object' ? cache.last : {}) as Record<string, unknown>;
      const modelRef = (win.model && typeof win.model === 'object' ? win.model : {}) as Record<string, unknown>;
      const fullModelId = modelRef.providerID && modelRef.id ? `${modelRef.providerID}/${modelRef.id}` : '';

      const used = Number(win.measured || data.estimatedTotal || 0);
      const limit = Number(win.limit || (fullModelId ? this.modelContextMap.get(fullModelId) : 0) || 0);
      const promptInfo = (data.prompt && typeof data.prompt === 'object' ? data.prompt : {}) as Record<string, unknown>;
      const sumTokens = (arr: unknown) =>
        Array.isArray(arr)
          ? arr.reduce((acc, item) => acc + Number((item as Record<string, unknown>)?.tokens || 0), 0)
          : undefined;

      return {
        usedTokens: used,
        limitTokens: limit,
        percent: limit > 0 ? Math.min(100, Math.round((used / limit) * 1000) / 10) : null,
        lastOutput: Number(win.lastOutput || 0),
        lastReasoning: Number(win.lastReasoning || 0),
        cacheRead: Number(cacheLast.cacheRead || 0),
        cacheWrite: Number(cacheLast.cacheWrite || 0),
        compactions: Number(data.compactionCount || 0),
        updatedMs: Date.now(),
        breakdown: {
          system: sumTokens(promptInfo.system),
          tools: sumTokens(promptInfo.tools),
          messages: sumTokens(promptInfo.messages),
        },
      };
    } catch {
      return null;
    } finally {
      releaseOp();
    }
  }

  private async readInbox(sessionId: string): Promise<NativeMessage[]> {
    const inbox = await this.apiRequest<{ data?: NativeMessage[] }>('GET',
      `/api/session/${encodeURIComponent(sessionId)}/inbox`, undefined, 4000);
    if (!Array.isArray(inbox?.data)) throw new Error('无法核实 OpenCode 收件箱。');
    return inbox.data;
  }

  // Resuming a session or compacting it can wake old native inbox entries.
  // A previous process may also have died with an unapplied revert or a stale
  // busy timestamp. Never force-clear these states or interrupt another owner.
  private async verifyContinuation(sessionId: string, workdir?: string, allowActive = false): Promise<NativeSession> {
    const session = await this.readSession(sessionId);
    if (workdir) verifyLocation(session, workdir);
    if (session.revert) throw new Error('OpenCode 原生会话仍有暂存回滚，请在原任务的 Diff 页核对回滚状态。');
    if (busyTime(session) > idleTime(session) &&
        !(allowActive && [...this.turns].some(turn => turn.sessionId === sessionId))) {
      throw new Error('OpenCode 原生会话仍在运行或上次停止未获确认。请核对原生状态，或在新会话中继续。');
    }
    if ((await this.readInbox(sessionId)).length) {
      throw new Error('OpenCode 原生会话仍有未送达的消息，已暂停操作。请核对原生收件箱，或新建会话。');
    }
    if (this.shutdownJob || this.processes.closing) throw new Error('OpenCode 桥接服务正在关闭。');
    return session;
  }

  async compactSession(sessionId: string): Promise<void> {
    const releaseOp = this.beginDaemonOp(true);
    try {
      await this.ensureServer();
      await this.verifyContinuation(sessionId, undefined, true);
      await this.apiRequest('POST', `/api/session/${encodeURIComponent(sessionId)}/compact`, { delivery: 'steer' });
    } finally {
      releaseOp();
    }
  }

  /**
   * Start a manual compaction and track its real lifecycle from OpenCode:
   * - subscribes to SSE events BEFORE posting so early started/failed events are never missed;
   * - falls back to polling context usage + the latest compaction message so missed SSE still settles;
   * - resolves once OpenCode reports ended, rejects with the real error on failed/timeout.
   */
  async startCompaction(
    sessionId: string,
    opts: { onStarted?: () => void; timeoutMs?: number; allowInterruptOnCancel?: boolean } = {},
  ): Promise<OpenCodeCompactionHandle> {
    const releaseOp = this.beginDaemonOp(true);
    let baselineUsage: ContextUsage | null = null;
    let baselineMessageId = '';
    let haveBaselineMessage = false;
    try {
      await this.ensureServer();
      await this.verifyContinuation(sessionId, undefined, true);
      baselineUsage = await this.getSessionContextUsage(sessionId, { allowSpawn: false }).catch(() => null);
      try {
        const res = await this.apiRequest<{ data?: Array<Record<string, unknown>> }>(
          'GET',
          `/api/session/${encodeURIComponent(sessionId)}/message?type=compaction&limit=1&order=desc`,
          undefined,
          4000,
        );
        const first = Array.isArray(res?.data) ? res.data[0] : null;
        haveBaselineMessage = Array.isArray(res?.data);
        if (first && String(first.type || '') === 'compaction') baselineMessageId = String(first.id || '');
      } catch {
        // Baseline lookup is only a fallback optimization.
      }
    } catch (err) {
      releaseOp();
      throw err;
    }
    if (this.shutdownJob || this.processes.closing) {
      releaseOp();
      throw new Error('OpenCode 桥接服务正在关闭。');
    }
    const baselineCompactions = baselineUsage?.compactions;
    const requestStartedAt = Date.now();

    let settled = false;
    let resolveDone!: (usage: ContextUsage | null) => void;
    let rejectDone!: (err: Error) => void;
    const done = new Promise<ContextUsage | null>((res, rej) => {
      resolveDone = res;
      rejectDone = rej;
    });
    // A failure event can precede the HTTP reply and thus the caller's
    // subscription. Keep the rejection on the original promise for the caller.
    void done.catch(() => {});

    let timeoutTimer: NodeJS.Timeout | null = null;
    let pollTimer: NodeJS.Timeout | null = null;
    let pollInFlight = false;
    let sawStarted = false;
    let listener: ActiveSessionListener | null = null;

    const cleanup = () => {
      this.compactions.delete(sessionId);
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      if (listener) {
        const set = this.sessionListeners.get(sessionId);
        set?.delete(listener);
        if (set && set.size === 0) this.sessionListeners.delete(sessionId);
        listener = null;
      }
      releaseOp();
    };
    const notifyStarted = () => {
      if (sawStarted) return;
      sawStarted = true;
      try {
        opts.onStarted?.();
      } catch {
        // ignore callback errors
      }
    };
    const settleOk = (usage: ContextUsage | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolveDone(usage);
    };
    const settleErr = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectDone(err);
    };
    const refreshAndSettle = () => {
      void this.getSessionContextUsage(sessionId, { allowSpawn: false })
        .catch(() => null)
        .then((usage) => settleOk(usage));
    };

    listener = {
      dispatchId: `compact-${Date.now().toString(36)}`,
      sessionId,
      onEvent: (evt) => {
        if (evt.created && Number(evt.created) < requestStartedAt) return;
        const type = String(evt.type || '');
        const data = (evt.data && typeof evt.data === 'object' ? evt.data : {}) as Record<string, unknown>;
        if (data.sessionID && String(data.sessionID) !== sessionId) return;
        if (type === 'session.compaction.started') {
          notifyStarted();
        } else if (type === 'session.compaction.ended') {
          refreshAndSettle();
        } else if (type === 'session.compaction.failed') {
          settleErr(new Error(extractOpenCodeError(data.error, 'OpenCode 上下文压缩失败')));
        } else if (type === 'session.execution.failed' || type === 'session.execution.interrupted') {
          settleErr(new Error(extractOpenCodeError(data.error, 'OpenCode 上下文压缩中断')));
        }
      },
    };
    let set = this.sessionListeners.get(sessionId);
    if (!set) {
      set = new Set();
      this.sessionListeners.set(sessionId, set);
    }
    set.add(listener);

    timeoutTimer = setTimeout(() => {
      settleErr(new Error('OpenCode 上下文压缩超时'));
    }, opts.timeoutMs ?? 180_000);

    pollTimer = setInterval(() => {
      if (settled || pollInFlight) return;
      pollInFlight = true;
      void (async () => {
        try {
          const usage = await this.getSessionContextUsage(sessionId, { allowSpawn: false }).catch(() => null);
          if (usage && baselineCompactions !== undefined && usage.compactions > baselineCompactions) {
            settleOk(usage);
            return;
          }
          const res = await this.apiRequest<{ data?: Array<Record<string, unknown>> }>(
            'GET',
            `/api/session/${encodeURIComponent(sessionId)}/message?type=compaction&limit=1&order=desc`,
            undefined,
            4000,
          ).catch(() => null);
          const first = Array.isArray(res?.data) ? res!.data![0] : null;
          if (!first || String(first.type || '') !== 'compaction') return;
          const msgId = String(first.id || '');
          if (!msgId || msgId === baselineMessageId) return;
          if (!haveBaselineMessage && !(messageTime(first) >= requestStartedAt)) return;
          const status = String(first.status || '');
          if (status === 'running') {
            notifyStarted();
          } else if (status === 'completed') {
            settleOk(usage);
          } else if (status === 'failed') {
            settleErr(new Error(extractOpenCodeError(first.error, 'OpenCode 上下文压缩失败')));
          }
        } finally {
          pollInFlight = false;
        }
      })();
    }, 2500);

    this.compactions.add(sessionId);
    try {
      await this.apiRequest('POST', `/api/session/${encodeURIComponent(sessionId)}/compact`, { delivery: 'steer' });
    } catch (err) {
      // A lost acknowledgement can accompany a live native compaction.
      // Keep the listener and poller until the operation settles or times out.
      if (!settled && (err instanceof OpenCodeRefusal || !this.isServerAlive())) {
        const error = err instanceof Error ? err : new Error(String(err));
        settleErr(error);
        throw error;
      }
    }

    return {
      done,
      cancel: async () => {
        if (settled) return;
        settled = true;
        if (opts.allowInterruptOnCancel) {
          try {
            await this.apiRequest('POST', `/api/session/${encodeURIComponent(sessionId)}/interrupt`, {}, 4000);
          } catch {
            // ignore interrupt error if session already settled or daemon offline
          }
        }
        cleanup();
        resolveDone(null);
      },
    };
  }

  async forkSession(sessionId: string): Promise<string> {
    const releaseOp = this.beginDaemonOp(true);
    try {
      await this.ensureServer();
      await this.verifyContinuation(sessionId);
      const res = await this.apiRequest<{ data?: { id?: string } }>(
        'POST',
        `/api/session/${encodeURIComponent(sessionId)}/fork`,
        {},
      );
      const id = res?.data?.id;
      if (!id) throw new Error('OpenCode 未返回分叉后的会话 ID');
      return id;
    } finally {
      releaseOp();
    }
  }

  private async latestMessage(sessionId: string, type: 'assistant' | 'user' | 'idle'): Promise<NativeMessage | undefined> {
    // /message defaults to a descending page of 50. Filter on the server BEFORE limiting.
    const res = await this.apiRequest<{ data?: NativeMessage[] }>(
      'GET', `/api/session/${encodeURIComponent(sessionId)}/message?type=${type}&order=desc&limit=1`,
    );
    if (!Array.isArray(res?.data) || res.data.length > 1) throw new Error('OpenCode 未返回唯一的最新消息。');
    const msg = res?.data?.[0];
    if (msg && (msg.type !== type || !msg.id)) throw new Error(`OpenCode 返回了无效的 ${type} 消息。`);
    return msg;
  }

  private async readSession(sessionId: string): Promise<NativeSession> {
    const res = await this.apiRequest<{ data?: NativeSession }>('GET', `/api/session/${encodeURIComponent(sessionId)}`);
    if (!res?.data || (res.data.id && res.data.id !== sessionId)) throw new Error('无法确认 OpenCode 会话身份。');
    return res.data;
  }

  async revertSession(
    sessionId: string,
    action: 'preview' | 'stage' | 'commit' | 'clear',
    messageId: string,
    workdir: string,
    authorize?: (state: RevertState) => void,
  ): Promise<RevertState> {
    const releaseOp = this.beginDaemonOp(true);
    try {
      await this.ensureServer();
      const root = '/api/session/' + encodeURIComponent(sessionId);
      const check = async () => {
        const session = await this.readSession(sessionId);
        verifyLocation(session, workdir);
        if (busyTime(session) > idleTime(session)) throw new Error('原生会话仍在运行，无法回滚。');
        return session;
      };
      const state = (revert: NativeRevert): RevertState => {
        if (revert.messageID !== messageId) throw new Error('OpenCode 暂存目标已变化，请核对原生会话。');
        if (!Array.isArray(revert.files)) throw new Error('无法确认 OpenCode 暂存的文件范围，请先核对原生会话。');
        return {staged:true, messageId, snapshot:revert.snapshot, changes:revert.files};
      };
      const initial = await check();
      if (this.shutdownJob || this.processes.closing) throw new Error('OpenCode 桥接服务正在关闭。');
      if ((await this.readInbox(sessionId)).length) throw new Error('原生会话仍有排队消息，已暂停回滚。');
      if (!messageId) throw new Error('缺少本轮用户消息，无法核对暂存回滚范围。');
      const latest = await this.latestMessage(sessionId,'user');
      if (latest?.id !== messageId) {
        // A commit whose response was lost may already have removed that message.
        if (action === 'preview' && !initial.revert) return {messageId:'',staged:false,changes:[]};
        throw new Error('所选轮次已不是 OpenCode 最新一轮，请先核对最新消息。');
      }
      let changes: RevertFile[] = [];
      if (!initial.revert && (action === 'preview' || action === 'stage')) {
        const diff = await this.apiRequest<{data?:RevertFile[]}>('GET',root+'/diff?from='+encodeURIComponent(messageId));
        if (!Array.isArray(diff?.data)) throw new Error('无法核对 OpenCode 本轮文件清单。');
        changes = diff.data;
      }
      // Read native stage identity again after the history/diff round trips.
      const current = await check();
      if (Boolean(current.revert) !== Boolean(initial.revert)) throw new Error('回滚状态已变化，请重新核对。');
      const view = current.revert ? state(current.revert) : {messageId,staged:false,changes};
      if (action === 'preview') return view;
      if (!authorize || view.staged !== (action !== 'stage')) throw new Error('暂存状态已变化，请先重新预览并确认。');
      if (this.shutdownJob || this.processes.closing) throw new Error('OpenCode 桥接服务正在关闭。');
      authorize(view);
      if (action === 'stage') {
        await this.apiRequest('POST',root+'/revert/stage',{messageID:messageId,files:true});
      } else if (action === 'clear') {
        await this.apiRequest('DELETE',root+'/revert');
      } else {
        await this.apiRequest('POST',root+'/revert/commit',{});
      }
      const after = await check();
      if (Boolean(after.revert) !== (action === 'stage')) throw new Error('原生回滚状态未确认，请重新核对。');
      return after.revert ? state(after.revert) : {messageId,staged:false,changes:[]};
    } finally {
      releaseOp();
    }
  }

  startTurn(opts: OpenCodeTurnOptions, callbacks: OpenCodeTurnCallbacks): ActiveOpenCodeTurn {
    const releaseTurnOp = this.beginDaemonOp(true);
    // A CLI default is only a preference. A primary agent can resolve a
    // different provider/model at execution time, without setting session.model.
    const reportModel = (raw: unknown, agent: unknown) => {
      const ref = raw as NativeSession['model'];
      if (!ref || typeof ref.providerID !== 'string' || !ref.providerID ||
          typeof ref.id !== 'string' || !ref.id) return;
      callbacks.onModel?.(ref.providerID + '/' + ref.id,
        typeof ref.variant === 'string' ? ref.variant : undefined,
        typeof agent === 'string' ? agent : undefined);
    };
    let sessionId = opts.resumeSessionId || '';
    let finished = false;
    let submitting: Promise<void> | undefined;
    let stopPending = false;
    let textBuf = '';
    // Each text segment belongs to an assistant message + ordinal. The ended
    // event replaces its deltas, including when the SSE connection dropped.
    type TextPart = { text: string; complete: boolean; start?:number; end?:number };
    // Completed segments point into the assembled buffer. Keep only mutable
    // deltas separately, including when an older ordinal is corrected later.
    const segment=(part:TextPart)=>part.start===undefined?part.text:textBuf.slice(part.start,part.end);
    const textMessages = new Map<string, Map<number, TextPart>>();
    let lastTextPart: TextPart | undefined;
    let legacyOrdinal = 0;
    let reasoningBuf = '';
    let reasoningId = `oc-r-${Date.now()}`;
    let reasoningStartMs = 0;
    const toolMap = new Map<string, TimelineEvent>();
    const toolNames = new Map<string, string>();
    const toolStartMs = new Map<string, number>();
    const openPermissions = new Map<string, string>(); // questionId -> permissionID
    const openForms = new Map<string, { formId: string; fields: QuestionField[] }>();
    let listener: ActiveSessionListener | null = null;
    let pollTimer: NodeJS.Timeout | null = null;
    let pollInFlight = false;
    let consecutiveReconcileErrors = 0;
    let promptSentMs = 0;
    let unconfirmedSince = 0;
    // A session can emit one terminal event for each delivery. Keep the
    // workspace until the newest input is visible in history and drains.
    // OpenCode delivers steers before queued inputs, regardless of POST order.
    // Keep only receipt IDs, never prompt/attachment payloads, for cancellation.
    const accepted = new Set<string>();
    const queuedIds = new Set<string>();
    // Preallocate a native message ID before POST. OpenCode persists this
    // client ID even when the response is lost. Text and timestamps alone
    // are never proof of ownership for cancelling an inbox entry.
    let pendingPromptId = '';
    const submitPrompt = async (message: string, delivery: 'steer' | 'queue', files?: StoredAttachment[]) => {
      pendingPromptId = 'msg_' + randomUUID().replaceAll('-', '');
      const receipt = await this.sendPrompt(sessionId, pendingPromptId, message, delivery, files);
      const id = recordPromptReceipt(receipt);
      if (delivery === 'queue') queuedIds.add(id);
      pendingPromptId = '';
      return id;
    };
    let followUp: { sent: number; id: string; queue: boolean; started: boolean } | undefined;
    let activity = 0;
    const stale = (revision: number) => finished || !!submitting || revision !== activity;
    const responding = new Set<string>();
    let questionRevision = 0;
    let prevTimeIdle = 0;
    let priorLastAssistantId = '';
    let sawBusySincePrompt = false;
    let unknownIdleCount = 0;
    let usageInFlight = false;
    // OpenCode reports cumulative session counters. Context occupancy is
    // independent of consumption and must never replace the final usage.
    let usageBase: TokenUsage | undefined;
    let latestTokens: TokenUsage | undefined;
    let commandQuietPolls = 0;
    const plans = createPlanTracker(callbacks.onPlanUpdate);

    const reportUnconfirmed = (since: number) => {
      if (finished || this.processes.closing) return;
      unconfirmedSince = since;
      callbacks.onEvent({
        id: 'oc-delivery-' + since, ts: since, kind: 'info', status: 'running',
        title: 'OpenCode 提交结果待核实',
        text: '未收到有效的提交确认，已保留目录占用，正在核对原生会话。请勿重复发送。',
      });
    };

    const refreshText = (append?: string) => {
      // Reassemble on a new segment, out-of-order edit or authoritative
      // replacement. Most deltas only extend the nonempty final segment.
      let next=textBuf;
      if(append!==undefined)next+=append;
      else {
        const chunks:string[]=[];
        let length=0;
        for(const parts of textMessages.values()){
          const ordered=[...parts.entries()].sort(([a],[b])=>a-b);
          lastTextPart=ordered.at(-1)?.[1];
          if(!ordered.length || (ordered.length===1 && !segment(ordered[0][1])))continue;
          if(length){chunks.push('\n\n');length+=2;}
          for(const [i,[,part]] of ordered.entries()){
            if(i){chunks.push('\n');length++;}
            const value=segment(part);
            if(part.complete){
              part.start=length;part.end=length+value.length;part.text='';
            }
            chunks.push(value);length+=value.length;
          }
        }
        next=chunks.join('');
      }
      if (next === textBuf) return;
      textBuf = next;
      callbacks.onTextDelta(textBuf);
      plans.text(textBuf);
    };

    const detach = () => {
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      if (listener && sessionId) {
        const set = this.sessionListeners.get(sessionId);
        set?.delete(listener);
        if (set && set.size === 0) this.sessionListeners.delete(sessionId);
      }
      listener = null;
    };

    const emitPermissionQuestion = (data: Record<string, unknown>) => {
      const reqId = String(data.id || '');
      if (!reqId) return;
      const qid = `oc-perm-${reqId}`;
      if (openPermissions.has(qid)) {
        openPermissions.set(qid, reqId);
        return;
      }
      openPermissions.set(qid, reqId);
      const action = String(data.action || '操作');
      const resources = Array.isArray(data.resources)
        ? data.resources.map(String)
        : typeof data.resource === 'string'
          ? [data.resource]
          : typeof data.pattern === 'string'
            ? [data.pattern]
            : [];
      const resource = resources.filter(Boolean).join(', ');
      const message = typeof data.message === 'string' && data.message.trim() ? data.message.trim() : '';
      callbacks.onQuestion({
        questionId: qid,
        kind: 'permission',
        title: `OpenCode 权限请求：${action}`,
        prompt: `OpenCode 请求执行权限：${action}${resource ? `\n目标：${resource}` : ''}${message ? `\n说明：${message}` : ''}`,
        details: data,
        options: [
          { label: '允许本次 (once)', value: 'once', description: '仅批准本次操作' },
          ...(opts.permissionProfile ? [] : [{ label: '始终允许 (always)', value: 'always', description: '后续同类操作自动批准' }]),
          { label: '拒绝 (reject)', value: 'reject', description: '拒绝该权限请求' },
        ],
        allowFreeText: false,
        nativeRequestId: reqId,
      });
    };

    const emitFormQuestion = (form: Record<string, unknown>) => {
      const formId = String(form.id || '');
      if (!formId) return;
      const qid = `oc-form-${formId}`;
      if (openForms.has(qid)) return;
      const rawFields = Array.isArray(form.fields) ? (form.fields as Array<Record<string, unknown>>) : [];
      const fields: QuestionField[] = rawFields.map((f, idx) => {
        const fid = String(f.key || f.id || f.name || `field_${idx + 1}`);
        const type = String(f.type || 'string');
        const optsRaw = Array.isArray(f.options) ? (f.options as Array<Record<string, unknown>>) : [];
        const options = optsRaw.map((o) => ({
          label: String(o.label ?? o.value ?? o),
          value: String(o.value ?? o.label ?? o),
          description: typeof o.description === 'string' ? o.description : undefined,
        }));
        return {
          id: fid,
          type,
          required: type === 'external' || f.required === true,
          isSecret: f.isSecret === true || type === 'password',
          label: String(f.label || f.title || fid),
          prompt: [f.description || f.prompt || f.label, type === 'external' && f.url].filter(Boolean).join('\n'),
          options: type === 'external' ? [{ label: '已完成外部操作', value: 'true' }]
            : type === 'boolean' ? [{ label: '是', value: 'true' }, { label: '否', value: 'false' }] : options,
          allowFreeText: type !== 'external' && type !== 'boolean' && (!optsRaw.length || f.custom === true),
        };
      });
      if (fields.length === 0) {
        fields.push({
          id: 'value',
          label: String(form.title || '回复'),
          prompt: String(form.description || ''),
          allowFreeText: true,
        });
      }
      const firstField = fields[0];
      openForms.set(qid, { formId, fields });
      callbacks.onQuestion({
        questionId: qid,
        kind: 'form',
        title: String(form.title || firstField?.label || 'OpenCode 提问'),
        prompt:
          String(form.description || '') ||
          fields
            .map((f) => (fields.length > 1 ? `[${f.label}] ${f.prompt || ''}` : f.prompt || f.label))
            .filter(Boolean)
            .join('\n\n') ||
          '请回答 OpenCode 的提问',
        details: form,
        options: firstField?.options || [],
        fields,
        allowFreeText: firstField.allowFreeText,
        nativeRequestId: formId,
      });
    };

    const reconcilePendingQuestions = async (targetSessionId: string): Promise<boolean> => {
      const observed = questionRevision;
      try {
        const [permRes, formRes] = await Promise.all([
          this.apiRequest<{ data?: Array<Record<string, unknown>> }>(
            'GET',
            `/api/session/${encodeURIComponent(targetSessionId)}/permission`,
            undefined,
            4000,
          ),
          this.apiRequest<{ data?: Array<Record<string, unknown>> }>(
            'GET',
            `/api/session/${encodeURIComponent(targetSessionId)}/form`,
            undefined,
            4000,
          ),
        ]);
        if (finished) return true;
        if (questionRevision !== observed || !Array.isArray(permRes?.data) || !Array.isArray(formRes?.data)) return false;
        const perms = permRes!.data;
        const permIds = new Set<string>();
        for (const item of perms) {
          const id = String(item?.id || '');
          if (!id) continue;
          permIds.add(id);
          emitPermissionQuestion(item);
        }
        for (const [qid, permId] of Array.from(openPermissions.entries())) {
          if (!permIds.has(permId)) {
            openPermissions.delete(qid);
            callbacks.onQuestionResolved(qid);
          }
        }
        const forms = formRes!.data;
        const formIds = new Set<string>();
        for (const item of forms) {
          const id = String(item?.id || '');
          if (!id) continue;
          formIds.add(id);
          emitFormQuestion(item);
        }
        for (const [qid, info] of Array.from(openForms.entries())) {
          if (!formIds.has(info.formId)) {
            openForms.delete(qid);
            callbacks.onQuestionResolved(qid);
          }
        }
        return true;
      } catch {
        return false;
      }
    };

    const cleanupPendingOnDaemon = async (reason: string, timeoutMs = 3000): Promise<void> => {
      if (!sessionId) {
        openPermissions.clear();
        openForms.clear();
        return;
      }
      const perms = [...openPermissions].filter(([id]) => !responding.has(id)).map(([,id]) => id);
      const forms = [...openForms].filter(([id]) => !responding.has(id)).map(([,info]) => info);
      openPermissions.clear();
      openForms.clear();
      await Promise.allSettled([
        ...perms.map((permId) =>
          this.apiRequest(
            'POST',
            `/api/session/${encodeURIComponent(sessionId)}/permission/${encodeURIComponent(permId)}/reply`,
            { decision: 'reject', message: reason },
            timeoutMs,
          ),
        ),
        ...forms.map((info) =>
          this.apiRequest(
            'DELETE',
            `/api/session/${encodeURIComponent(sessionId)}/form/${encodeURIComponent(info.formId)}?message=${encodeURIComponent(reason)}`,
            undefined,
            timeoutMs,
          ),
        ),
      ]);
    };

    // A single native request runs per turn, with one dirty bit for edits that
    // arrive while it is in flight. A Git turn never needs this endpoint:
    // the coordinator debounces file-change signals against its own baseline.
    let diffInFlight: Promise<void> | undefined;
    let diffDirty = false;
    const publishDiff = (files: DiffFile[] | null) => {
      if (!files) {
        callbacks.onDiffWarning?.('无法取得完整的 OpenCode 差异，可能超过响应限制。请检查工作目录。');
        return;
      }
      callbacks.onDiffs?.(files);
      callbacks.onDiffWarning?.(files.some(file => file.truncated) ? 'OpenCode 补丁预览不完整，请检查实际文件。' : '');
    };
    const refreshDiff = () => {
      if (opts.gitReview) {
        callbacks.onDiffs?.([]);
        return;
      }
      if (diffInFlight) {
        diffDirty = true;
        return;
      }
      diffInFlight = this.getSessionDiff(sessionId, { allowSpawn: false })
        .then(files => { if (!finished) publishDiff(files); })
        .catch(() => {})
        .finally(() => {
          diffInFlight = undefined;
          if (!finished && diffDirty) {
            diffDirty = false;
            refreshDiff();
          }
        });
    };
    const finalDiff = async () => {
      if (opts.gitReview) return null;
      if (diffInFlight) await diffInFlight;
      return this.getSessionDiff(sessionId, { allowSpawn: false }).catch(() => null);
    };

    const finish = async (status: 'completed' | 'aborted' | 'failed', errMsg = '', fromEvent = false) => {
      if (submitting && !this.processes.closing) await submitting.catch(() => {});
      if (finished) return;
      // Disconnect can reject a POST while a terminal event is waiting for its
      // receipt. The retiring daemon's endSessions owns completion in that gap.
      if (listener && this.stopping) return;
      if (fromEvent && !this.processes.closing && (followUp || unconfirmedSince) && this.isServerAlive()) {
        // SSE can replay a prior completion even after another prompt was
        // accepted. An actual daemon exit still unwinds through endSessions.
        await checkDelivery(activity, status).catch(() => {});
        return;
      }
      finished = true;
      this.turns.delete(turn);
      detach();
      try {
        if (unconfirmedSince) callbacks.onEvent({
          id: 'oc-delivery-' + unconfirmedSince, ts: unconfirmedSince, kind: 'info',
          status: status === 'completed' ? 'ok' : 'error',
          title: 'OpenCode 提交确认曾中断，本轮已结束',
          text: '监管器没有自动重发请求。请核对本轮回复和文件变更。',
        });
        if (!this.processes.closing && (openPermissions.size > 0 || openForms.size > 0)) {
          await cleanupPendingOnDaemon(status === 'aborted' ? 'Interrupted by user' : 'Task finished', 1500);
        }
        const serverAlive = !this.processes.closing && this.isServerAlive();
        if (sessionId && serverAlive && promptSentMs) {
          // A dropped tail can leave a non-empty but partial buffer. Reconcile
          // against a fresh assistant message even when some deltas arrived.
          const [diffs, ctx, last] = await Promise.all([
            finalDiff(),
            this.getSessionContextUsage(sessionId, { allowSpawn: false }).catch(() => null),
            status === 'completed' ? this.latestMessage(sessionId, 'assistant').catch(() => null) : null,
          ]);
          if (!opts.gitReview) publishDiff(diffs);
          const finalUsage = await this.readSession(sessionId).then(sessionCounters).catch(() => undefined);
          if (finalUsage) {
            const delta = usageSince(finalUsage,usageBase);
            if (!latestTokens || delta.total >= latestTokens.total) latestTokens = delta;
          }
          if (latestTokens) callbacks.onUsage(ctx, latestTokens);
          else if (ctx) callbacks.onContextUsage?.(ctx);
          if (last?.id && last.id !== priorLastAssistantId &&
              (messageTime(last) >= promptSentMs || textMessages.has(last.id))) {
            reportModel(last.model,last.agent);
            const full = contentText(last.content);
            const parts = [...(textMessages.get(last.id)?.values() ?? [])];
            const confirmed = parts.every(part => part.complete) ? parts.map(segment).join('\n') : '';
            if (full && full.length >= confirmed.length) {
              // The final native message describes one assistant step, not all
              // steps in this turn. Preserve earlier commentary from other steps.
              if (!textMessages.has(last.id)) textMessages.delete('');
              textMessages.set(last.id, new Map([[0, { text: full, complete: true }]]));
              refreshText();
            }
          }
        }
      } catch {
        // The native turn is already terminal. A supplemental query or a
        // consumer throwing must not strand the daemon's work reservation.
        errMsg ||= 'OpenCode 轮次已结束，未能完成结果补充。';
      }
      plans.flush();
      lastTextPart = undefined;
      textMessages.clear();
      toolNames.clear();
      toolMap.clear();
      toolStartMs.clear();
      openPermissions.clear();
      openForms.clear();
      try {
        callbacks.onDone(status, textBuf, errMsg);
      } finally {
        textBuf='';
        releaseTurnOp();
      }
    };

    const handleEvent = (evt: Record<string, unknown>) => {
      if (finished) return;
      const type = String(evt.type || '');
      const data = (evt.data && typeof evt.data === 'object' ? evt.data : {}) as Record<string, unknown>;
      const ts = Date.now();

      // Ignore late frames from a prior prompt (including after SSE reconnect).
      const assistantId = String(data.assistantMessageID || '');
      if ((assistantId && assistantId === priorLastAssistantId) || (evt.created && Number(evt.created) < promptSentMs)) return;
      if (type.startsWith('permission.') || type.startsWith('form.')) questionRevision++;
      if (type === 'session.step.started') {
        reportModel(data.model,data.agent);
      } else if (type === 'session.text.delta' || type === 'session.text.ended') {
        const ordinal = typeof data.ordinal === 'number' ? data.ordinal : legacyOrdinal;
        const parts = textMessages.get(assistantId) || new Map<number, TextPart>();
        const prev = parts.get(ordinal);
        const completed = type === 'session.text.ended';
        if (!completed && prev?.complete) return;
        if (!completed && prev?.text && prev === lastTextPart) {
          const delta = String(data.delta ?? data.text ?? '');
          prev.text += delta;
          refreshText(delta);
        } else {
          const text = completed ? String(data.text ?? (prev ? segment(prev) : '')) : (prev?.text || '') + String(data.delta ?? data.text ?? '');
          parts.set(ordinal, { text, complete: completed });
          textMessages.set(assistantId, parts);
          refreshText();
          if (completed) plans.flush();
        }
      } else if (type === 'session.reasoning.started') {
        reasoningId = `oc-r-${Date.now().toString(36)}`;
        reasoningBuf = '';
        reasoningStartMs = ts;
      } else if (type === 'session.reasoning.delta') {
        const delta = String(data.delta || data.text || '');
        if (delta) {
          if (!reasoningStartMs) reasoningStartMs = ts;
          reasoningBuf += delta;
          if (reasoningBuf.length > 8000) reasoningBuf = excerpt(reasoningBuf, 8000, true);
          callbacks.onEvent({
            id: reasoningId,
            ts,
            kind: 'reasoning',
            title: '思考过程',
            text: excerpt(reasoningBuf, 6000, true),
            status: 'running',
          });
        }
      } else if (type === 'session.reasoning.ended') {
        if (typeof data.text === 'string') reasoningBuf = excerpt(data.text, 8000, true);
        if (reasoningBuf) {
          callbacks.onEvent({
            id: reasoningId,
            ts,
            kind: 'reasoning',
            title: '思考过程',
            text: excerpt(reasoningBuf, 6000, true),
            status: 'ok',
            durationMs: reasoningStartMs ? Math.max(1, ts - reasoningStartMs) : undefined,
          });
        }
        reasoningStartMs = 0;
      } else if (type === 'session.tool.input.started') {
        const callId = String(data.callID || data.callId || data.id || '');
        if (callId && data.name) {
          if (toolNames.size >= 256) {
            const oldest = toolNames.keys().next().value;
            if (oldest) {
              toolNames.delete(oldest);
              toolStartMs.delete(oldest);
            }
          }
          toolNames.set(callId, excerpt(String(data.name), 256));
          toolStartMs.set(callId, ts);
        }
      } else if (type === 'session.tool.called' || type === 'session.tool.input.ended') {
        if (textBuf) legacyOrdinal++;
        const callId = String(data.callID || data.callId || data.id || `tool-${ts}`);
        const rawName = String(data.tool || data.toolName || data.name || toolNames.get(callId) || '').trim();
        if (rawName) toolNames.set(callId, rawName);
        const input = data.input ?? data.text;
        const inputObj = input && typeof input === 'object' ? (input as Record<string, unknown>) : null;
        const inputStr = input ? (typeof input === 'string' ? input : JSON.stringify(input)) : '';
        const extractedCmd =
          typeof inputObj?.command === 'string'
            ? inputObj.command.trim()
            : typeof inputObj?.cmd === 'string'
              ? inputObj.cmd.trim()
              : '';
        const name = rawName || (extractedCmd ? 'shell' : 'tool');
        const isShell =
          Boolean(extractedCmd) || name === 'shell' || name === 'bash' || name === 'execute' || name === 'run_command';
        const displayCmd = extractedCmd || inputStr;
        if (!toolStartMs.has(callId)) toolStartMs.set(callId, ts);
        const ev: TimelineEvent = {
          id: callId,
          ts,
          kind: isShell ? 'command' : 'tool',
          title: isShell ? excerpt(displayCmd, 140) || name : `${name}${inputStr ? `: ${excerpt(inputStr, 110)}` : ''}`,
          command: isShell ? excerpt(displayCmd, 8000) : `${name}(${excerpt(inputStr, 240)})`,
          status: 'running',
        };
        toolMap.set(callId, ev);
        if (toolMap.size > 180) {
          for (const oldKey of Array.from(toolMap.keys()).slice(0, toolMap.size - 120)) {
            toolMap.delete(oldKey);
            toolNames.delete(oldKey);
            toolStartMs.delete(oldKey);
          }
        }
        callbacks.onEvent(ev);
        const extractedPlan = extractPlanFromToolInput(rawName || name, input);
        if (extractedPlan) plans.plan(extractedPlan.steps, extractedPlan.isNative);
      } else if (type === 'session.tool.progress') {
        const callId = String(data.callID || data.callId || data.id || '');
        const existing = toolMap.get(callId);
        if (existing) {
          const metadata = data.metadata as Record<string, unknown> | undefined;
          const out = String(data.output || data.message || metadata?.output || metadata?.message || '');
          existing.output = excerpt(out || (existing.output || '') + String(data.delta || ''), 8000, true);
          callbacks.onEvent({ ...existing, ts });
        }
      } else if (type === 'session.tool.success' || type === 'session.tool.failed') {
        if (textBuf) legacyOrdinal++;
        const callId = String(data.callID || data.callId || data.id || `tool-${ts}`);
        const rawToolName = String(data.tool || data.toolName || data.name || toolNames.get(callId) || '');
        const startedAt = toolStartMs.get(callId) || ts;
        const durationMs = Math.max(1, ts - startedAt);
        const existing = toolMap.get(callId) || {
          id: callId,
          ts,
          kind: 'tool' as const,
          title: rawToolName || 'tool',
        };
        const output =
          typeof data.output === 'string'
            ? data.output
            : data.error
              ? String(typeof data.error === 'string' ? data.error : JSON.stringify(data.error))
              : contentText(data.content);
        existing.status = type === 'session.tool.success' ? 'ok' : 'error';
        existing.durationMs = durationMs;
        if (output) existing.output = excerpt(output, 8000, true);
        callbacks.onEvent({ ...existing, ts });
        toolNames.delete(callId);
        toolStartMs.delete(callId);
        toolMap.delete(callId);
        if (data.input !== undefined) {
          const extractedPlan = extractPlanFromToolInput(rawToolName, data.input);
          if (extractedPlan) plans.plan(extractedPlan.steps, extractedPlan.isNative);
        }
        // Refresh native diffs right after a file-editing tool succeeds
        const toolName = String(rawToolName || existing.title || '').toLowerCase();
        if (
          type === 'session.tool.success' &&
          (toolName.includes('edit') || toolName.includes('write') || toolName.includes('patch') || toolName.includes('shell') || toolName === 'bash' || toolName === 'run_command')
        ) {
          refreshDiff();
        }
      } else if (type === 'session.usage.updated') {
        const current = sessionCounters(data);
        if (!current) return;
        latestTokens = usageSince(current, usageBase);
        if (usageInFlight) return;
        usageInFlight = true;
        void this.getSessionContextUsage(sessionId, { allowSpawn: false })
          .then((ctx) => {
            if (!finished && latestTokens) callbacks.onUsage(ctx, latestTokens);
          })
          .catch(() => {})
          .finally(() => { usageInFlight = false; });
      } else if (type === 'session.compaction.started') {
        callbacks.onCompaction('started');
        callbacks.onEvent({ id: `oc-cmp-${ts}`, ts, kind: 'compaction', title: 'OpenCode 正在压缩上下文...', status: 'running' });
      } else if (type === 'session.compaction.ended') {
        callbacks.onCompaction('completed');
        callbacks.onEvent({ id: `oc-cmp-${ts}`, ts, kind: 'compaction', title: 'OpenCode 上下文压缩完成', status: 'ok' });
        void this.getSessionContextUsage(sessionId, { allowSpawn: false })
          .then((ctx) => {
            if (ctx && !finished) callbacks.onContextUsage?.(ctx);
          })
          .catch(() => {});
      } else if (type === 'session.compaction.failed') {
        const errMsg = extractOpenCodeError(data.error, 'OpenCode 上下文压缩失败');
        callbacks.onCompaction('failed', errMsg);
        callbacks.onEvent({
          id: `oc-cmp-${ts}`,
          ts,
          kind: 'compaction',
          title: `OpenCode 上下文压缩失败：${errMsg}`,
          status: 'error',
        });
      } else if (type === 'permission.asked') {
        emitPermissionQuestion(data);
      } else if (type === 'permission.replied') {
        const reqId = String(data.requestID || data.id || '');
        const qid = `oc-perm-${reqId}`;
        if (openPermissions.delete(qid)) callbacks.onQuestionResolved(qid);
      } else if (type === 'form.created') {
        const form = (data.form && typeof data.form === 'object' ? data.form : data) as Record<string, unknown>;
        emitFormQuestion(form);
      } else if (type === 'form.replied' || type === 'form.cancelled') {
        const formId = String(data.formID || data.id || '');
        const qid = `oc-form-${formId}`;
        if (openForms.delete(qid)) callbacks.onQuestionResolved(qid);
      } else if (type === 'session.inbox.enqueued') {
        const item = data.item as { type?: string; id?: string } | undefined;
        // A delayed inbox frame must not replace the latest HTTP receipt.
        const id = item?.id || String(data.inboxID || '');
        if (item?.type === 'user' && !followUp && !lastQueuedId && (!pendingPromptId || id === pendingPromptId)) {
          recordQueuedMessage({ id });
        }
      } else if (type === 'session.execution.started' || type === 'session.busy') {
        activity++;
        if (followUp) followUp.started = true;
        sawBusySincePrompt = true;
      } else if (type === 'session.execution.succeeded') {
        void finish('completed', '', true);
      } else if (type === 'session.execution.interrupted') {
        void finish('aborted', '', true);
      } else if (type === 'session.execution.failed') {
        const errText =
          typeof data.error === 'string'
            ? data.error
            : data.error && typeof data.error === 'object'
              ? String((data.error as Record<string, unknown>).message || JSON.stringify(data.error))
              : 'OpenCode 执行失败';
        void finish('failed', errText, true);
      }
    };

    const evaluateIdle = async (session: NativeSession, revision: number, event?: 'completed' | 'aborted' | 'failed'): Promise<boolean> => {
      if (stale(revision)) return false;
      const idle = idleTime(session);
      const busy = busyTime(session);
      if (busy >= promptSentMs && busy > prevTimeIdle) sawBusySincePrompt = true;
      const since = Math.max(promptSentMs, unconfirmedSince, followUp?.sent || 0);
      if (!Number.isFinite(idle) || !Number.isFinite(busy) || idle < busy || idle <= prevTimeIdle || idle < since) return false;
      let outcome = session.outcome || session.idleOutcome || session.idle_outcome;
      if (!outcome) {
        const marker = await this.latestMessage(sessionId, 'idle').catch(() => undefined);
        if (marker && messageTime(marker) >= since) outcome = marker.outcome;
      }
      if (stale(revision)) return false;
      if (!outcome && event) outcome = event === 'aborted' ? 'interrupted' : event;
      if (outcome === 'interrupted') void finish('aborted');
      else if (outcome === 'failed') void finish('failed', 'OpenCode 执行未成功');
      else if (outcome === 'succeeded' || outcome === 'completed') void finish('completed');
      else if (++unknownIdleCount >= 3) void finish('failed', 'OpenCode 已空闲，但无法核实本轮执行结果。');
      return true;
    };

    // Query only the original session, never replay a POST to find out whether
    // it was accepted. An older idle timestamp cannot acknowledge this turn.
    const checkDelivery = async (revision: number, event?: 'completed' | 'aborted' | 'failed') => {
      const target = followUp;
      const inbox = await this.readInbox(sessionId);
      if (stale(revision)) return;
      if (inbox.length) {
        if (unconfirmedSince) {
          const user = inbox.find(m => m.type === 'user' && (pendingPromptId
            ? m.id === pendingPromptId : messageTime(m) >= unconfirmedSince));
          if (user) recordQueuedMessage(user);
        }
        return;
      }
      const user = await this.latestMessage(sessionId, 'user');
      if (stale(revision)) return;
      // Read idle *after* the queue and history, never reuse a snapshot
      // fetched before a pending prompt may have started writing.
      const session = await this.readSession(sessionId);
      if (stale(revision) || busyTime(session) > idleTime(session)) return;
      const outcome = session.outcome || session.idleOutcome || session.idle_outcome;
      const interrupted = outcome === 'interrupted' || (!outcome && event === 'aborted');
      if (!interrupted && (openPermissions.size || openForms.size)) return;
      // A steer with a lost POST receipt can precede a previously queued
      // input. Prove delivery by its client-generated ID, not by position.
      if (!interrupted && pendingPromptId) {
        if (!user?.id || !target) {
          if (user?.id !== pendingPromptId) return;
        } else {
          if (user.id !== pendingPromptId && !accepted.has(user.id)) return;
          target.id = pendingPromptId;
        }
      }
      if (target && !interrupted) {
        if (!user?.id || messageTime(user) > idleTime(session)) return;
        if (!target.id) {
          if (messageTime(user) < target.sent || accepted.has(user.id)) return;
        } else if (user.id !== target.id) {
          // A later steer may already be in history with the earlier queued
          // input delivered last. Prove *both* belong to this dispatch.
          if (!accepted.has(user.id) || (!queuedIds.has(user.id) && messageTime(user) < target.sent)) return;
          const prior = await this.apiRequest<{data?: NativeMessage}>('GET',
            `/api/session/${encodeURIComponent(sessionId)}/message/${encodeURIComponent(target.id)}`);
          if (stale(revision) || prior?.data?.type !== 'user' || prior.data.id !== target.id ||
              (prior.data.sessionID && prior.data.sessionID !== sessionId) ||
              messageTime(prior.data) > idleTime(session)) return;
        }
        // An empty inbox by itself can be the hand-off between executions.
        // A steer may be consumed in the current execution, but a queued
        // delivery needs evidence of the next execution or its response.
        if (target.queue && !target.started && busyTime(session) < target.sent && outcome !== 'failed') {
          const answer = await this.latestMessage(sessionId, 'assistant');
          if (stale(revision) || !answer || messageTime(answer) < Math.max(messageTime(user), target.sent)) return;
        }
      }
      if (user?.id && (accepted.has(user.id) || user.id === pendingPromptId ||
          (unconfirmedSince && !pendingPromptId && messageTime(user) >= unconfirmedSince))) {
        recordQueuedMessage(user);
      }
      await evaluateIdle(session, revision, event);
    };

    const poll = async () => {
      if (finished || !sessionId || pollInFlight || submitting || this.processes.closing) return;
      const revision = activity;
      pollInFlight = true;
      try {
        const session = await this.readSession(sessionId);
        const reconciled = await reconcilePendingQuestions(sessionId);
        if (stale(revision)) return;
        consecutiveReconcileErrors = reconciled ? 0 : consecutiveReconcileErrors + 1;
        if ((openPermissions.size || openForms.size) && consecutiveReconcileErrors < 3) return;
        if (unconfirmedSince || followUp) {
          if (reconciled && busyTime(session) <= idleTime(session)) await checkDelivery(revision);
          return;
        }
        if (await evaluateIdle(session, revision) || stale(revision)) return;
        // /command returns 204 for both synchronous commands and queued prompts.
        // An empty inbox and two quiet polls distinguish immediate commands
        // from model work. Never treat a busy session or unknown inbox as done.
        if (opts.slashCommand && !sawBusySincePrompt && reconciled && busyTime(session) <= idleTime(session)) {
          const inbox = await this.readInbox(sessionId);
          if (stale(revision) || sawBusySincePrompt) return;
          if (inbox.length === 0) {
            if (++commandQuietPolls >= 2) {
              textBuf ||= 'OpenCode 已接受该命令，未产生新的模型轮次。';
              void finish('completed');
            }
          } else commandQuietPolls = 0;
        }
      } catch {
        // A failed GET is not a terminal event. The managed daemon's close
        // handler ends sessions after its process tree exits.
      } finally {
        pollInFlight = false;
      }
    };

    let lastQueuedId = '';
    const recordQueuedMessage = (queued?: { id?: string; sessionID?: string }) => {
      if (!finished && queued?.id && queued.id !== lastQueuedId && (!queued.sessionID || queued.sessionID === sessionId)) {
        lastQueuedId = queued.id;
        callbacks.onSessionReady(sessionId, queued.id);
      }
    };
    const recordPromptReceipt = (res: { data?: { id?: string; sessionID?: string } }) => {
      if (!res?.data?.id || (res.data.sessionID && res.data.sessionID !== sessionId)) {
        throw new Error('未收到有效的 OpenCode 提交确认。');
      }
      accepted.add(res.data.id);
      recordQueuedMessage(res.data);
      return res.data.id;
    };

    void (async () => {
      try {
        // Let the coordinator register the handle before any validation failure
        // can synchronously call onDone and remove it again.
        await Promise.resolve();
        if (finished) return;
        const readOnly = opts.mode === 'read-only' || opts.agent?.trim() === 'plan';
        const agent = opts.agent?.trim() || (readOnly ? 'plan' : '');
        if (opts.permissionProfile && (opts.permissionProfile !== (readOnly ? 'read-only' : 'native') ||
            !opts.agent || !opts.model || opts.model.includes('#') || opts.slashCommand)) {
          throw new Error('OpenCode 自动调度需要明确模型、Agent 及受支持的权限，不支持执行斜杠命令。');
        }
        if (readOnly && !opts.permissionProfile && !['plan', 'explore'].includes(agent)) {
          throw new Error('OpenCode 只读任务仅允许 plan 或 explore。');
        }
        if (!fs.existsSync(opts.workdir)) throw new Error('OpenCode 派单目录不存在，请检查原工作区。');
        await this.ensureServer();
        if (finished) return;
        await this.warmLocation(opts.workdir);
        if (finished) return;
        const q = new URLSearchParams({ 'location[directory]': opts.workdir }).toString();
        const root = `/api/session/${encodeURIComponent(sessionId)}`;
        const previous = sessionId ? await this.verifyContinuation(sessionId, opts.workdir) : undefined;
        if (finished) return;
        if (previous) {
          usageBase = sessionCounters(previous);
          prevTimeIdle = idleTime(previous);
          priorLastAssistantId = (await this.latestMessage(sessionId, 'assistant'))?.id || '';
        }

        let permissions: NativeRule[] | undefined;
        let agentModel: NativeSession['model'];
        if (readOnly || opts.permissionProfile || !opts.model) {
          const agents = await this.apiRequest<{ data?: Array<{ id: string; mode?: string; hidden?: boolean; permissions?: NativeRule[]; model?: NativeSession['model'] }> }>(
            'GET', `/api/agent?${q}`,
          );
          const active = agents?.data?.find((a) => agent ? a.id===agent : !a.hidden && (a.mode==='primary'||a.mode==='all'));
          if(!opts.model && active?.model?.providerID && active.model.id)agentModel=active.model;
          if (opts.permissionProfile && (active?.hidden || !['primary','all'].includes(active?.mode || '') ||
              (!readOnly && agent === 'plan'))) {
            throw new Error('当前 OpenCode 目录不支持该主 Agent 或权限组合，已阻止发送。');
          }
          if (readOnly) {
            if (!active?.permissions?.length) throw new Error('无法确认 OpenCode Agent 的权限，已取消派单。');
            permissions = readOnlyPermissions(active.permissions);
          }
        }
        if (previous) verifyPermissions(previous, permissions);

        // Resolve from the actual destination, never another project's cached model.
        // The native API requires a concrete model to replace a previous selection.
        let model = opts.model ? parseModelString(opts.model) : null;
        if (opts.model && !model) throw new Error('无效的 OpenCode 模型，应为 provider/model。');
        // Keep native inheritance unpinned. For an explicit reset, resolve
        // the active Agent's local default before the project default.
        if(agentModel)
          model={providerID:agentModel.providerID,id:agentModel.id};
        if (!model) {
          const res = await this.apiRequest<{ data?: NativeSession['model'] }>('GET', `/api/model/default?${q}`);
          if (!res?.data?.id || !res.data.providerID) throw new Error('无法获取当前工作区的默认模型，请明确选择模型。');
          model = { id: res.data.id, providerID: res.data.providerID };
        }
        const variant=opts.variant || (agentModel?.variant!=='default' ? agentModel?.variant : undefined);
        const selected = { ...model, ...(variant ? {variant} : {}) };
        const modelRef = opts.model || opts.variant || previous?.model ? selected : undefined;
        const location=this.warmedDirs.get(path.resolve(opts.workdir));
        const revision=location?.revision;
        await this.checkModel(q,selected);
        if (finished || this.processes.closing) return;
        const verifySelection=(session:NativeSession)=>{
          verifyPermissions(session, permissions);
          if (opts.permissionProfile) return verifyAutomatedSession(session,opts);
          if (agent && session.agent!==agent)
            throw new Error('OpenCode 会话的 Agent 与派单不一致，已停止发送。');
          const actual=session.model;
          if(!actual && !modelRef)return; // Native inheritance need not pin a session model.
          if(!actual || actual.providerID!==selected.providerID || actual.id!==selected.id ||
             (variant && actual.variant!==variant))
            throw new Error('OpenCode 会话未确认已选供应商、模型或思考档位，已停止发送。');
        };
        let confirmSession=!!previous;
        if (!previous) {
          const created = await this.apiRequest<{ data: NativeSession }>('POST', '/api/session', {
            title: opts.title.slice(0, 120),
            location: { directory: opts.workdir },
            ...(agent ? { agent } : {}),
            ...(modelRef ? { model: modelRef } : {}),
            ...(permissions ? { permissions } : {}),
          });
          sessionId = String(created?.data?.id || '');
          if (!sessionId) throw new Error('OpenCode 未返回会话 ID');
          if (finished) return;
          if (created.data.location) verifyLocation(created.data, opts.workdir);
          // A brief creation receipt can omit the native Agent or model.
          // Require their confirmation on the full session in that case.
          confirmSession=!!((agent && !created.data.agent) || (modelRef && !created.data.model) ||
            (permissions && !created.data.permissions) || (opts.permissionProfile && !created.data.location));
          if (!confirmSession) verifySelection(created.data);
        } else {
          if (modelRef && (previous.model?.providerID !== modelRef.providerID ||
              previous.model.id !== modelRef.id || (previous.model.variant || 'default') !== (modelRef.variant || 'default'))) {
            await this.apiRequest('POST', `${root}/model`, { model: modelRef });
          }
          if (finished) return;
          if (agent) await this.apiRequest('POST', `${root}/agent`, { agent });
        }

        if (finished) return;
        await this.checkModel(q,selected);
        if (finished || this.processes.closing) return;
        const permit=opts.assertBeforePrompt?.();
        if ((permit instanceof Promise ? await permit : permit) === false ||
            finished || this.processes.closing) {
          await finish('aborted');
          return;
        }
        // A native session may change while a batch awaits its input scans.
        // Check the final session once, then synchronously fence local state.
        if (confirmSession || permit instanceof Promise) {
          verifySelection(await this.verifyContinuation(sessionId,opts.workdir));
          if (finished || this.processes.closing || opts.assertBeforeSubmit?.()===false) {
            await finish('aborted');
            return;
          }
        }
        if(location?.revision!==revision)
          throw new Error('OpenCode 目录在派单期间已变化，请刷新模型并核对后重试。');
        // Register before submission: fast commands may emit events before HTTP returns.
        listener = { dispatchId: opts.dispatchId, sessionId, onEvent: handleEvent };
        let set = this.sessionListeners.get(sessionId);
        if (!set) {
          set = new Set();
          this.sessionListeners.set(sessionId, set);
        }
        set.add(listener);
        callbacks.onSessionReady(sessionId);
        promptSentMs = Date.now();
        const command = opts.slashCommand;
        const prompt = readOnly ? `[只读审查模式：严禁修改、新建或删除任何文件，仅允许只读分析与检查]\n\n${opts.prompt}` : opts.prompt;
        submitting = command
          ? this.apiRequest<void>('POST', `/api/session/${encodeURIComponent(sessionId)}/command`, {
              name: command.name.replace(/^\//, ''), text: command.text, delivery: 'steer',
            })
          : submitPrompt(prompt, 'steer', opts.attachments).then(() => {});
        try {
          await submitting;
        } catch (err) {
          if (err instanceof OpenCodeRefusal && !sawBusySincePrompt && !lastQueuedId) throw err;
          reportUnconfirmed(promptSentMs);
        }
        submitting = undefined;
        if (!finished && !this.processes.closing) {
          pollTimer = setInterval(() => void poll(), 3000);
          if (unconfirmedSince) void poll();
        }
      } catch (err) {
        submitting = undefined;
        if (!finished) void finish('failed', err instanceof Error ? err.message : String(err));
      }
    })();

    const interrupt = async () => {
      if (finished) return;
      if (!promptSentMs) {
        // The startup path checks finished before dispatch. Do not interrupt
        // an unrelated execution on a resumed session while still booting.
        await finish('aborted');
        return;
      }
      stopPending = true;
      try {
        if (submitting) await submitting.catch(() => {});
        if (finished) return;
        const res = await this.apiRequest<{ interrupted?: boolean }>(
          'POST', `/api/session/${encodeURIComponent(sessionId)}/interrupt`, {}, 5000,
        );
        if (finished) return;
        // OpenCode /interrupt leaves undelivered queue items in its inbox.
        // Cancel only receipts from this turn or our exact client ID when
        // the HTTP acknowledgement never reached us.
        let cancelled = false;
        if (followUp || pendingPromptId || (!sawBusySincePrompt && accepted.size && res?.interrupted === false)) {
          for (const item of await this.readInbox(sessionId)) {
            if (finished) return;
            if (item.type !== 'user' || !item.id || (item.sessionID && item.sessionID !== sessionId) ||
                (!accepted.has(item.id) && item.id !== pendingPromptId)) continue;
            await this.apiRequest('DELETE',
              `/api/session/${encodeURIComponent(sessionId)}/inbox/${encodeURIComponent(item.id)}`, undefined, 4000);
            cancelled = true;
          }
        }
        // Even an accepted request must not release the write lock before
        // the terminal SSE event or a fresh idle snapshot confirms shutdown.
        if (res?.interrupted === true && !cancelled) {
          for (let i = 0; i < 10 && !finished; i++) await new Promise((r) => setTimeout(r, 100));
        }
        if (!finished && (followUp || cancelled)) {
          await checkDelivery(activity);
          if (!finished && (cancelled || unconfirmedSince) && res?.interrupted === false &&
              !openPermissions.size && !openForms.size && !(await this.readInbox(sessionId)).length) {
            const session = await this.readSession(sessionId);
            if (busyTime(session) <= idleTime(session)) await finish('aborted');
          }
        } else if (!finished && unconfirmedSince) {
          // A request may have failed before reaching the daemon. Only an
          // explicit stop, an empty inbox and an idle session may release it
          // without a fresh execution marker in this case.
          const inbox = await this.readInbox(sessionId);
          const session = await this.readSession(sessionId);
          if (!inbox.length && busyTime(session) <= idleTime(session)) {
            if (res?.interrupted === false && !sawBusySincePrompt &&
                !openPermissions.size && !openForms.size && idleTime(session) < unconfirmedSince) {
              await finish('aborted');
            } else await evaluateIdle(session, activity);
          }
        } else if (!finished) await evaluateIdle(await this.readSession(sessionId), activity);
        if (!finished) throw new Error('尚未收到当前轮次的停止确认');
      } catch (err) {
        if (!finished) {
          const reason = err instanceof Error ? err.message : String(err);
          throw new Error(`OpenCode 停止未确认，任务仍在监管中，请稍后重试。${reason}`);
        }
      } finally {
        stopPending = false;
      }
    };

    let stopJob: Promise<void> | undefined;
    const turn: ActiveOpenCodeTurn = {
      dispatchId: opts.dispatchId,
      get sessionId() {
        return sessionId;
      },
      steer: async (message: string, delivery: 'steer' | 'queue' = 'steer', attachments?: StoredAttachment[]) => {
        if (unconfirmedSince) return { ok: false, error: 'OpenCode 正在核对上次提交，请暂勿重复发送。' };
        if (finished || !sessionId || !promptSentMs || submitting || stopPending) {
          return { ok: false, error: '当前 OpenCode 会话未就绪、正在停止或已结束' };
        }
        const sent = Date.now();
        const previous = followUp;
        const target = { sent, id: '', queue: delivery === 'queue', started: false };
        followUp = target;
        activity++;
        unknownIdleCount = 0;
        try {
          submitting = submitPrompt(message, delivery, attachments).then(id => { target.id = id; });
          await submitting;
        } catch (err) {
          if (err instanceof OpenCodeRefusal) {
            pendingPromptId = '';
            followUp = previous;
            return { ok: false, error: err.message };
          }
          reportUnconfirmed(sent);
          // Do not allow the coordinator to fall back to a new dispatch or
          // remove attachment copies that this session may already be reading.
          throw new Error('OpenCode 插队提交结果待核实，已保留附件，请勿重复发送。');
        } finally {
          submitting = undefined;
        }
        if (!finished) callbacks.onEvent({
          id: `oc-steer-${sent}`, ts: sent, kind: 'steer',
          title: delivery === 'queue' ? '已加入排队指令' : '插队指令已送达',
          text: message, status: 'ok',
        });
        return { ok: true };
      },
      interrupt: () => stopJob ??= interrupt().finally(() => { stopJob = undefined; }),
      answerQuestion: async (questionId: string, answers: Record<string, string[]> | string) => {
        if (!sessionId || stopPending || finished || this.processes.closing || responding.has(questionId)) return false;
        const permId = openPermissions.get(questionId);
        const form = openForms.get(questionId);
        if (!permId && !form) return false;
        responding.add(questionId);
        try {
          const base = `/api/session/${encodeURIComponent(sessionId)}`;
          if (permId) {
            const decision = normalizePermissionDecision(extractSingleDecision(answers));
            if (decision === 'always' && opts.permissionProfile) throw new Error('自动任务仅支持批准本次操作。');
            await this.apiRequest('POST', `${base}/permission/${encodeURIComponent(permId)}/reply`, { decision });
          } else if (form) {
            await this.apiRequest('POST', `${base}/form/${encodeURIComponent(form.formId)}/reply`,
              { answer: formAnswer(form.fields, answers) });
          }
          questionRevision++;
          if (openPermissions.delete(questionId) || openForms.delete(questionId)) callbacks.onQuestionResolved(questionId);
          return true;
        } finally {
          responding.delete(questionId);
        }
      },
    };
    this.turns.add(turn);
    return turn;
  }

  // An idle timestamp does not guarantee that an external client has
  // finished a revert or that a queued message has been delivered.
  pendingNativeSessions(): Set<string> {
    const file = opencodeDbPath();
    let db: DatabaseSync | undefined;
    try {
      if (!fs.lstatSync(file,{throwIfNoEntry:false})?.isFile()) return new Set();
      db = new DatabaseSync(file,{readOnly:true});
      const rows = db.prepare(`WITH RECURSIVE held(id) AS (
        SELECT id FROM session_v2 WHERE ${nativeBusy}
        UNION SELECT s.parent_id FROM session_v2 s JOIN held ON s.id=held.id WHERE s.parent_id IS NOT NULL
      ) SELECT id FROM held`).all();
      return new Set(rows.map(row=>String(row.id)));
    } catch {
      // No writable fallback. Deletion independently verifies the schema.
      return new Set();
    } finally { db?.close(); }
  }

  async deleteNativeSession(
    sessionId: string,
    canDeleteSessionId?: (id: string) => boolean,
  ): Promise<{ ok: boolean; error?: string }> {
    const sid = (sessionId || '').trim();
    if (!sid || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/.test(sid)) return { ok: false };
    const dbPath = opencodeDbPath();
    const unavailable = { ok: false, error: '无法确认 OpenCode 数据库，已保留监管器记录。' };
    const reserved = { ok: false, error: 'OpenCode 会话仍在使用、有关联派单、未决回滚或待发消息，已保留记录。' };
    if (!fs.existsSync(dbPath) || !fs.lstatSync(dbPath).isFile()) return unavailable;
    const protectedSession = (id: string) => this.sessionListeners.has(id) || canDeleteSessionId?.(id) === false;
    if (protectedSession(sid)) return reserved;
    const subtree = (db: DatabaseSync) => {
      return db.prepare(`
        WITH RECURSIVE sub(id) AS (
          SELECT id FROM session_v2 WHERE id = ?
          UNION
          SELECT s.id FROM session_v2 s JOIN sub ON s.parent_id = sub.id
        )
        SELECT id, parent_id, (${nativeBusy}) AS busy FROM session_v2 WHERE id IN sub`
      ).all(sid) as Array<{ id: string; parent_id: string | null; busy: number }>;
    };

    // Do not send a recursive DELETE when the exact subtree cannot be verified.
    // A rejected or unacknowledged HTTP deletion must never be followed by a
    // blind second mutation against the underlying native database.
    if (this.isServerAlive()) {
      let roDb: DatabaseSync | undefined;
      let canUseApi = false;
      try {
        roDb = new DatabaseSync(dbPath, { readOnly: true });
        roDb.exec('PRAGMA busy_timeout = 2000;');
        const rows = subtree(roDb);
        if (!rows.length) return { ok: false };
        if (rows.some(r => r.busy)) return reserved;
        canUseApi = rows.every(r => !protectedSession(r.id));
      } catch {
        return unavailable;
      } finally {
        roDb?.close();
      }
      if (canUseApi) {
        const releaseOp = this.beginDaemonOp(true);
        try {
          await this.apiRequest('DELETE', `/api/session/${encodeURIComponent(sid)}`);
          return { ok: true };
        } catch {
          return { ok: false, error: 'OpenCode 未确认删除成功，请核对原生会话后重试。' };
        } finally {
          releaseOp();
        }
      }
    }

    // No resident service or a protected subtree. Re-read under a write
    // transaction so a newly referenced descendant cannot be swept up.
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(dbPath);
      db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; BEGIN IMMEDIATE');
      const treeRows = subtree(db);
      if (protectedSession(sid) || treeRows.some(r => r.busy)) return reserved;
      const childrenByParent = new Map<string, string[]>();
      const knownIds = new Set<string>();
      for (const row of treeRows) {
        const id = String(row.id || '');
        const parentId = row.parent_id == null ? '' : String(row.parent_id);
        if (!id) continue;
        knownIds.add(id);
        if (parentId) {
          const list = childrenByParent.get(parentId) || [];
          list.push(id);
          childrenByParent.set(parentId, list);
        }
      }

      // Top-down DFS from sid: stopping at any protected node preserves BOTH the protected node
      // AND its entire descendant subtree (e.g. P -> A(protected) -> B keeps both A and B intact!).
      const deletableOrder: string[] = [];
      const protectedRoots = new Set<string>();
      const visited = new Set<string>();
      const walk = (id: string) => {
        if (!knownIds.has(id) || visited.has(id)) return;
        visited.add(id);
        if (id !== sid && protectedSession(id)) {
          protectedRoots.add(id);
          return;
        }
        deletableOrder.push(id);
        for (const childId of childrenByParent.get(id) || []) {
          walk(childId);
        }
      };
      walk(sid);

      // Detach protected roots from their deleted parent BEFORE deleting parent rows.
      for (const pid of protectedRoots) {
        db.prepare('UPDATE session_v2 SET parent_id = NULL WHERE id = ?').run(pid);
      }

      for (const id of deletableOrder.reverse()) {
        const auxDeletes = [
          ['DELETE FROM event_sequence WHERE aggregate_id = ?', [id]],
          ['DELETE FROM job WHERE session_id = ? OR child_session_id = ?', [id, id]],
          ['DELETE FROM blob_v2 WHERE session_id = ?', [id]],
          ['DELETE FROM artifact WHERE session_id = ?', [id]],
          ['DELETE FROM automation WHERE session_id = ?', [id]],
        ] as const;
        for (const [sql, params] of auxDeletes) {
          try {
            db.prepare(sql).run(...params);
          } catch (error) {
            if (!(error instanceof Error) || !/no such (table|column)/i.test(error.message)) throw error;
          }
        }
        db.prepare('DELETE FROM session_v2 WHERE id = ?').run(id);
      }
      db.exec('COMMIT');
      return { ok: knownIds.has(sid) };
    } catch (err) {
      return { ok: false, error: `OpenCode 数据库写入失败：${err instanceof Error ? err.message : String(err)}` };
    } finally {
      // SQLite rolls back any open transaction, including early exits above.
      db?.close();
    }
  }
}
