import { version as PLUGIN_VERSION } from '../package.json';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { ProcessManager } from './process-manager.js';
import { InspectionCache, type InspectionOptions } from './inspection-cache.js';
import { DatabaseSync } from 'node:sqlite';
import { countPatchStats, resolveExecutable, resolveExecutableAsync } from './workspace.js';
import { appendFileReferences, type StoredAttachment } from './attachments.js';
import {
  createPlanTracker,
  normalizePlanSteps,
} from './plan-utils.js';
import { isValidCodexThreadId } from './validation.js';
import type { PermissionProfile } from './automation-types.js';
import { assertCodexWriteDefaults, specialCodexMode } from './automation.js';
import type {
  ChatSettings,
  CodexApproval,
  CodexQuota,
  CodexSandbox,
  CodexSpeed,
  ContextUsage,
  DiffFile,
  ExecutorStatus,
  ModelDescriptor,
  PendingQuestion,
  PlanStep,
  QuestionField,
  QuotaWindow,
  ResourceMode,
  TaskMode,
  TimelineEvent,
  TokenUsage,
} from './types.js';

const CATALOG_VERSION = 2;

export interface CodexInspectResult {
  status: ExecutorStatus;
  models: ModelDescriptor[];
  quota: CodexQuota | null;
  fetchedAtMs: number;
}

export interface ActiveCodexTurn {
  dispatchId: string;
  steer: (message: string, attachments?: StoredAttachment[]) => Promise<{ ok: boolean; error?: string }>;
  interrupt: () => Promise<void>;
  answerQuestion: (questionId: string, answers: Record<string, string[]> | string) => Promise<boolean>;
}

export interface CodexTurnCallbacks {
  onSessionReady: (threadId: string, turnId: string) => void;
  onPermissions?: (sandbox?:CodexSandbox,approval?:CodexApproval) => void;
  onModel?: (model: string, effort?: string) => void;
  onEvent: (event: TimelineEvent) => void;
  onPlanUpdate?: (steps: PlanStep[], explanation?: string) => void;
  onDiffs: (diffs: DiffFile[]) => void;
  onTextDelta: (finalText: string) => void;
  onUsage: (context: ContextUsage, tokens: TokenUsage) => void;
  onCompaction: (state: 'started' | 'completed') => void;
  onQuestion: (q: Omit<PendingQuestion, 'dispatchId' | 'conversationId' | 'executor' | 'status' | 'createdMs'>) => void;
  onQuestionResolved: (questionId: string) => void;
  onDone: (status: 'completed' | 'aborted' | 'failed', finalMessage: string, error?: string) => void;
}

export interface CodexTurnOptions {
  dispatchId: string;
  prompt: string;
  attachments?: StoredAttachment[];
  workdir: string;
  mode: TaskMode;
  model?: string;
  effort?: string;
  speed?: CodexSpeed;
  sandbox?: CodexSandbox;
  approval?: CodexApproval;
  permissionProfile?: PermissionProfile;
  assertBeforePrompt?: () => void | false | Promise<void | false>;
  inheritedPermissions?: Pick<ChatSettings, 'codexSandbox' | 'codexApproval'>;
  permissionCwd?: string;
  resumeSessionId?: string;
  gitReview?: boolean;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

function codexInput(message: string, attachments: StoredAttachment[] = []) {
  const text = appendFileReferences(message, attachments.filter(({ kind }) => kind !== 'image'));
  return [
    ...(text ? [{ type: 'text', text, text_elements: [] }] : []),
    ...attachments.filter(({ kind }) => kind === 'image').map(({ path }) => ({ type: 'localImage', path })),
  ];
}

function codexHomeDir(): string {
  return process.env.CODEX_HOME?.trim() || path.join(os.homedir(), '.codex');
}

// V8 slices may keep the entire JSON-RPC frame reachable. Copy only clipped
// strings, using UTF-16 so a clipped surrogate pair is preserved across deltas.
function clipText(text: string, limit: number, tail = false): string {
  if (text.length <= limit) return text;
  const part = tail ? text.slice(-limit) : text.slice(0, limit);
  return Buffer.from(part, 'utf16le').toString('utf16le');
}

let modelsCacheCtx: { path: string; mtimeMs: number; size: number; map: Map<string, number> } | null = null;

function readModelsCacheContextWindows(): Map<string, number> {
  const cachePath = path.join(codexHomeDir(), 'models_cache.json');
  try {
    const st = fs.statSync(cachePath);
    if (modelsCacheCtx && modelsCacheCtx.path === cachePath && modelsCacheCtx.mtimeMs === st.mtimeMs && modelsCacheCtx.size === st.size) {
      return modelsCacheCtx.map;
    }
  } catch {
    return new Map();
  }
  const map = new Map<string, number>();
  try {
    const raw = JSON.parse(fs.readFileSync(cachePath, 'utf8')) as {
      models?: Array<{ slug?: string; model?: string; context_window?: number }>;
    };
    for (const m of raw.models || []) {
      const slug = m.slug || m.model;
      if (slug && typeof m.context_window === 'number' && m.context_window > 0) {
        map.set(slug, m.context_window);
      }
    }
    const st = fs.statSync(cachePath);
    modelsCacheCtx = { path: cachePath, mtimeMs: st.mtimeMs, size: st.size, map };
  } catch {
    // ignore
  }
  return map;
}

function formatWindowLabel(minutes: number | null, fallback: string): string {
  if (!minutes || minutes <= 0) return fallback;
  if (minutes === 10080) return '7d';
  if (minutes % 1440 === 0) return `${minutes / 1440}d`;
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  return `${minutes}m`;
}

function parseRpcWindow(win: Record<string, unknown> | null | undefined, key: string, fallback: string): QuotaWindow | null {
  if (!win || typeof win !== 'object') return null;
  const usedRaw = win.usedPercent ?? win.used_percent;
  if (typeof usedRaw !== 'number' || !Number.isFinite(usedRaw)) return null;
  const usedPercent = Math.max(0, Math.min(100, usedRaw));
  const minsRaw = win.windowDurationMins ?? win.window_minutes;
  const windowMinutes = typeof minsRaw === 'number' && minsRaw > 0 ? minsRaw : null;
  const resetsRaw = win.resetsAt ?? win.resets_at;
  let resetsAtMs: number | null = null;
  if (typeof resetsRaw === 'number' && Number.isFinite(resetsRaw)) {
    resetsAtMs = resetsRaw > 1e12 ? Math.round(resetsRaw) : Math.round(resetsRaw * 1000);
  }
  return {
    key,
    label: formatWindowLabel(windowMinutes, fallback),
    windowMinutes,
    usedPercent,
    remainingPercent: Math.max(0, Math.min(100, 100 - usedPercent)),
    resetsAtMs,
  };
}

function effectiveConfigSetting(config: Record<string, unknown>, key: string): string | null {
  const profileName = typeof config.profile === 'string' ? config.profile : '';
  const profiles = (config.profiles && typeof config.profiles === 'object' ? config.profiles : {}) as Record<
    string,
    Record<string, unknown>
  >;
  const profile = profileName ? profiles[profileName] : undefined;
  const val = profile?.[key] ?? config[key];
  return typeof val === 'string' && val.trim() ? val.trim() : null;
}

type RpcCall = (method: string, params?: Record<string, unknown>, timeoutMs?: number) => Promise<unknown>;

async function readConfig(call: RpcCall, cwd: string): Promise<Record<string, unknown> | undefined> {
  const raw = await call('config/read', { cwd, includeLayers: false }, 12_000) as { config?: Record<string, unknown> };
  const config = raw?.config;
  return config && typeof config === 'object' && !Array.isArray(config) ? config : undefined;
}

function permissionDefaults(config?: Record<string, unknown>) {
  return {
    codexConfigVerified: !!config,
    defaultSandbox: config ? effectiveConfigSetting(config, 'sandbox_mode') : null,
    defaultApproval: config ? effectiveConfigSetting(config, 'approval_policy') : null,
  };
}

function resolveSandboxPolicy(opts: CodexTurnOptions) {
  // Read-only is an upper bound, including when resuming a writable thread.
  if (opts.mode === 'read-only' || opts.sandbox === 'read-only') {
    return { sandbox: 'read-only', approvalPolicy: 'never' };
  }
  const sandbox = opts.sandbox === 'inherit' ? undefined : opts.sandbox;
  // Sandbox and approval are independent. Omit inherited policies so Codex resolves them.
  const approvalPolicy = opts.approval === 'inherit' ? undefined : opts.approval;
  return { sandbox, approvalPolicy };
}

// Apply per-thread restrictions only; never edit the user's CLI configuration.
// In particular, the CLI can otherwise inherit automatic approval review and
// writable roots outside of the supervised checkout, including temporary dirs.
const automatedThreadConfig = {
  'features.multi_agent': false,
  'features.apps': false,
  'features.plugins': false,
  'sandbox_workspace_write.exclude_tmpdir_env_var': true,
  'sandbox_workspace_write.exclude_slash_tmp': true,
  'sandbox_workspace_write.network_access': false,
  'sandbox_workspace_write.writable_roots': [],
};

interface ThreadAck {
  thread: { id: string };
  cwd?: string;
  model?: string;
  reasoningEffort?: string | null;
  approvalPolicy?: unknown;
  approvalsReviewer?: string;
  sandbox?: {
    type: string;
    networkAccess?: boolean;
    writableRoots?: string[];
    excludeTmpdirEnvVar?: boolean;
    excludeSlashTmp?: boolean;
  };
}

function verifyAutomatedThread(
  opts: CodexTurnOptions,
  response: ThreadAck,
  defaults?: ReturnType<typeof permissionDefaults>,
): void {
  if (specialCodexMode(opts.effort || response.reasoningEffort || '')) {
    throw new Error('Codex 自动调度不能启用 ultra 或 persistent，请改用普通推理档。');
  }
  if (opts.effort && response.reasoningEffort !== opts.effort) {
    throw new Error('Codex 未确认自动任务的思考强度，已阻止发送。');
  }
  const sandbox = response.sandbox;
  const readOnly = opts.permissionProfile === 'read-only';
  const expectedSandbox = opts.sandbox === 'inherit' ? defaults?.defaultSandbox : opts.sandbox;
  const expectedApproval = opts.approval === 'inherit' ? defaults?.defaultApproval : opts.approval;
  // A missing CLI value is resolved at thread creation. Do not treat an
  // unrequested full-access or no-approval acknowledgement as a safe default.
  const validApproval = expectedApproval ? response.approvalPolicy === expectedApproval
    : response.approvalPolicy === 'on-request' || response.approvalPolicy === 'untrusted';
  const validSandbox = readOnly
    ? sandbox?.type === 'readOnly' && sandbox.networkAccess === false
    : expectedSandbox === 'danger-full-access'
      ? sandbox?.type === 'dangerFullAccess'
      : (!expectedSandbox || expectedSandbox === 'workspace-write') && sandbox?.type === 'workspaceWrite' &&
        sandbox.networkAccess === false && Array.isArray(sandbox.writableRoots) && sandbox.writableRoots.length === 0 &&
        sandbox.excludeSlashTmp === true && sandbox.excludeTmpdirEnvVar === true;
  if (!validApproval || !validSandbox || response.approvalsReviewer !== 'user') {
    throw new Error('Codex 未确认自动任务的沙盒或审批策略，已阻止发送。');
  }
  if (!opts.model || response.model !== opts.model || !response.cwd ||
      fs.realpathSync(response.cwd) !== fs.realpathSync(opts.workdir)) {
    throw new Error('Codex 未确认指定模型或工作目录，已阻止发送。');
  }
}

type CodexPendingQuestion =
  | { rpcId: number | string; kind: 'approval'; fieldIds: string[]; approvalFormat: 'v2' | 'legacy'; fileItemId?: string }
  | {
      rpcId: number | string;
      kind: 'permission';
      fieldIds: string[];
      requestedPermissions: { network?: unknown; fileSystem?: unknown };
    }
  | {
      rpcId: number | string;
      kind: 'elicitation';
      fieldIds: string[];
      elicitation: { mode: string; fieldTypes: Record<string, string>; requiredFieldIds: string[] };
    }
  | { rpcId: number | string; kind: 'user_input'; fieldIds: string[] };

function extractSingleAnswerToken(answers: Record<string, string[]> | string): string {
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
  if (unique.length !== 1) throw new Error('审批必须且只能选择一项明确的操作。');
  return unique[0];
}

function normalizeCodexApprovalDecision(raw: string): 'accept' | 'acceptForSession' | 'decline' {
  const key = raw.trim().toLowerCase();
  if (key === 'accept') return 'accept';
  if (key === 'acceptforsession') return 'acceptForSession';
  if (key === 'decline' || key === 'reject') return 'decline';
  throw new Error('无效的审批选项：仅支持 accept / acceptForSession / decline。');
}

function normalizeCodexPermissionDecision(raw: string): 'turn' | 'session' | 'decline' {
  const key = raw.trim().toLowerCase();
  if (key === 'turn' || key === 'once' || key === 'accept') return 'turn';
  if (key === 'session' || key === 'always' || key === 'acceptforsession') return 'session';
  if (key === 'decline' || key === 'reject') return 'decline';
  throw new Error('无效的权限选项：仅支持 turn / session / decline。');
}

function normalizeElicitationAction(raw: string): 'accept' | 'decline' | 'cancel' {
  const key = raw.trim().toLowerCase();
  if (key === 'accept' || key === 'decline' || key === 'cancel') return key;
  throw new Error('无效的 MCP 交互选项：仅支持 accept / decline / cancel。');
}

function describePermissionRequest(permissions: Record<string, unknown>): string {
  const lines: string[] = [];
  const network = permissions.network as Record<string, unknown> | null | undefined;
  if (network && typeof network === 'object') {
    lines.push(`- 网络访问：${network.enabled === true ? '允许' : network.enabled === false ? '禁止' : '请求调整'}`);
  }
  const fs = permissions.fileSystem as Record<string, unknown> | null | undefined;
  if (fs && typeof fs === 'object') {
    const read = Array.isArray(fs.read) ? fs.read.map(String) : [];
    const write = Array.isArray(fs.write) ? fs.write.map(String) : [];
    if (read.length) lines.push(`- 读取路径：${read.join(', ')}`);
    if (write.length) lines.push(`- 写入路径：${write.join(', ')}`);
    const entries = Array.isArray(fs.entries) ? (fs.entries as Array<Record<string, unknown>>) : [];
    if (fs.globScanMaxDepth != null) lines.push(`- 通配符扫描深度：${String(fs.globScanMaxDepth)}`);
    for (const entry of entries) {
      const pathObj = (entry.path && typeof entry.path === 'object' ? entry.path : {}) as Record<string, unknown>;
      const pathDesc =
        pathObj.type === 'path'
          ? String(pathObj.path || '')
          : pathObj.type === 'glob_pattern'
            ? String(pathObj.pattern || '')
            : JSON.stringify(pathObj);
      lines.push(`- ${String(entry.access || 'access')}：${pathDesc}`);
    }
  }
  return lines.join('\n') || JSON.stringify(permissions);
}

function describeFileApproval(changes: unknown[], grantRoot: unknown): string[] {
  const lines: string[] = [];
  for (const change of changes) {
    if (!change || typeof change !== 'object') continue;
    const { path, kind } = change as { path?: string; kind?: { type?: string; move_path?: string } };
    if (!path) continue;
    const action = kind?.move_path ? '移动' : kind?.type === 'add' ? '新增' : kind?.type === 'delete' ? '删除' : '修改';
    lines.push(`- ${action} ${path}${kind?.move_path ? ' → ' + kind.move_path : ''}`);
  }
  if (!lines.length) lines.push('Codex 未提供具体文件列表，请核对授权范围。');
  if (grantRoot) lines.push(`授权目录（本会话剩余时间内可写）：${String(grantRoot)}`);
  return lines;
}

function parseElicitationSchema(rawSchema: unknown): {
  fields: QuestionField[];
  fieldTypes: Record<string, string>;
  requiredFieldIds: string[];
} {
  const fields: QuestionField[] = [];
  const fieldTypes: Record<string, string> = {};
  const schema = (rawSchema && typeof rawSchema === 'object' ? rawSchema : {}) as Record<string, unknown>;
  const props = (schema.properties && typeof schema.properties === 'object' ? schema.properties : {}) as Record<
    string,
    unknown
  >;
  const required = Array.isArray(schema.required) ? schema.required.map(String) : [];

  const extractOptions = (s: Record<string, unknown>) => {
    const opts: Array<{ label: string; value: string; description?: string }> = [];
    if (Array.isArray(s.enum)) {
      const names = Array.isArray(s.enumNames) ? s.enumNames : [];
      s.enum.forEach((v, idx) => {
        const val = String(v);
        opts.push({ label: String(names[idx] ?? val), value: val });
      });
    }
    for (const key of ['oneOf', 'anyOf'] as const) {
      if (!Array.isArray(s[key])) continue;
      for (const item of s[key] as unknown[]) {
        if (!item || typeof item !== 'object') continue;
        const io = item as Record<string, unknown>;
        const val = io.const ?? (Array.isArray(io.enum) ? io.enum[0] : undefined);
        if (val === undefined) continue;
        opts.push({
          label: String(io.title ?? val),
          value: String(val),
          description: typeof io.description === 'string' ? io.description : undefined,
        });
      }
    }
    return opts;
  };

  for (const [key, raw] of Object.entries(props)) {
    const s = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    let opts = extractOptions(s);
    if (!Array.isArray(s.items) && s.items && typeof s.items === 'object') {
      opts = opts.concat(extractOptions(s.items as Record<string, unknown>));
    }
    const type = String(s.type || 'string');
    fieldTypes[key] = type;
    fields.push({
      id: key,
      label: String(s.title || key),
      prompt: typeof s.description === 'string' ? s.description : '',
      options: opts,
      allowFreeText: true,
      type,
      required: required.includes(key),
      isSecret: s.isSecret === true || s.writeOnly === true || s.format === 'password' || type === 'password',
    });
  }
  if (fields.length === 0) {
    fields.push({ id: 'response', label: '回复', prompt: '请输入回复内容', allowFreeText: true });
    fieldTypes.response = 'string';
  }
  return {
    fields,
    fieldTypes,
    requiredFieldIds: required.filter((id) => id in fieldTypes && fields.some((f) => f.id === id)),
  };
}

function coerceElicitationValue(fieldType: string | undefined, raw: unknown): unknown {
  if (raw === undefined) return undefined;
  if (fieldType === 'boolean') {
    if (typeof raw === 'boolean') return raw;
    const s = String(raw).trim().toLowerCase();
    return s === 'true' || s === 'yes' || s === '1' || s === 'on' || s === '是';
  }
  if (fieldType === 'number' || fieldType === 'integer') {
    const n = Number(raw);
    return Number.isFinite(n) ? (fieldType === 'integer' ? Math.trunc(n) : n) : String(raw);
  }
  if (fieldType === 'array') {
    if (Array.isArray(raw)) return raw.map(String);
    return String(raw)
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return typeof raw === 'string' ? raw : String(raw);
}

type CliInfo = { path: string | null; version: string | null };

export class CodexBridge {
  readonly processes = new ProcessManager('codex');
  private resourceMode: ResourceMode = 'balanced';
  private cliProbe: Promise<CliInfo> | null = null;
  private inspectDirectory = '';
  private readonly inspections = new InspectionCache<CodexInspectResult>('codex');
  private get inspectInFlight(): boolean { return this.inspections.busy; }
  private get cachedInspect() { return this.inspections.get(this.inspectDirectory); }
  private set cachedInspect(value: CodexInspectResult | undefined) { this.inspections.set(this.inspectDirectory, value); }
  private cachedQuota: CodexQuota | null = null;
  private quotaInFlight: Promise<void> | null = null;
  private quotaLastAttemptMs = 0;
  private quotaRefreshRequested = false;
  private quotaCwd = '';
  private lastAccountInfo: { planType?: string | null; accountType?: string | null; email?: string | null } = {};
  private cacheDir = '';
  private cliPathCache: { path: string | null; version: string | null; checkedMs: number } | null = null;
  private onCacheUpdated: (() => void) | null = null;
  private deferredBgTimer: NodeJS.Timeout | null = null;

  constructor(cacheDir = '') {
    this.cacheDir = cacheDir;
  }

  setResourceMode(mode: ResourceMode): void {
    if (this.resourceMode === mode) return;
    this.resourceMode = mode;
    if (mode === 'eco') this.quotaRefreshRequested = false;
    this.clearDeferredBg();
  }

  setOnCacheUpdated(fn: (() => void) | null): void {
    this.onCacheUpdated = fn;
  }

  async shutdownAndWait(timeoutMs = 1000): Promise<void> {
    this.clearDeferredBg();
    this.onCacheUpdated = null;
    this.inspections.clear();
    await this.processes.shutdownAndWait(timeoutMs);
  }

  invalidateAfterUpdate(): void {
    this.clearDeferredBg();
    this.inspections.clear();
    this.cliPathCache = null;
    this.cachedQuota = null;
    this.quotaLastAttemptMs = 0;
    this.quotaRefreshRequested = false;
    this.onCacheUpdated?.();
  }

  knownCliVersion(file: string): string | null {
    if (this.cliPathCache?.path === file && this.cliPathCache.version) return this.cliPathCache.version;
    const status = this.cachedInspect?.status;
    return status?.path === file ? status.version : null;
  }

  async verifyUpdate(cliPath: string, version: string): Promise<void> {
    this.cliPathCache = {path:cliPath, version, checkedMs:Date.now()};
    await this.withRpcSession(this.processes.isolatedChild?.cwd || os.homedir(), async call => {
      const result = await call('model/list', {limit:1, includeHidden:false}) as {data?:unknown[]};
      if (!Array.isArray(result?.data)) throw new Error('Codex 模型接口不兼容。');
    });
  }

  private cacheFile(): string {
    return this.cacheDir ? path.join(this.cacheDir, 'codex-inspect-cache.json') : '';
  }

  private hydrateCache(): void {
    const file = this.cacheFile();
    if (!file) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as CodexInspectResult;
      if (!parsed || typeof parsed !== 'object' || !parsed.status || !Array.isArray(parsed.models)) return;
      if (!('directory' in parsed) || parsed.directory !== this.inspectDirectory) return;
      if (!('catalogVersion' in parsed) || parsed.catalogVersion !== CATALOG_VERSION) {
        // Older caches could infer a default from list order, even with verified permissions.
        parsed.status.defaultModel = null;
        for (const model of parsed.models) model.isDefault = false;
        parsed.fetchedAtMs = 0;
      }
      if (parsed.status.codexConfigVerified !== true) {
        // Refresh legacy catalogs promptly, while retaining their model list
        // for the first paint and preventing fallback values from authorizing writes.
        if (parsed.status.codexConfigVerified === undefined) parsed.fetchedAtMs = 0;
        Object.assign(parsed.status, permissionDefaults());
      }
      if (typeof parsed.fetchedAtMs !== 'number') parsed.fetchedAtMs = 0;
      this.cachedInspect = parsed;
      if (parsed.quota && (!this.cachedQuota || parsed.quota.updatedMs > this.cachedQuota.updatedMs)) this.cachedQuota = parsed.quota;
    } catch {
      // no usable cache yet
    }
  }

  private persistCache(directory = this.inspectDirectory): void {
    const file = this.cacheFile();
    const value = this.inspections.get(directory);
    if (!file || !value || !value.fetchedAtMs || value.status.error) return;
    try {
      fs.mkdirSync(this.cacheDir, { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ ...value, directory, catalogVersion: CATALOG_VERSION }), { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch {
      // cache is best-effort only
    }
  }

  // Synchronous turn startup only needs the path. All probes run asynchronously
  // through the same manager so closing the MCP also closes a pending --version.
  detectCli(force = false): CliInfo {
    if (this.processes.closing) return { path: null, version: null };
    if (!force && this.cliPathCache && Date.now() - this.cliPathCache.checkedMs < 30_000) {
      return { path: this.cliPathCache.path, version: this.cliPathCache.version };
    }
    const path = resolveExecutable('codex', process.env.AGENT_SUPERVISOR_CODEX_PATH);
    return { path, version: null };
  }

  async detectCliAsync(force = false): Promise<CliInfo> {
    if (this.processes.closing) return { path: null, version: null };
    if (this.cliProbe) return this.cliProbe;
    const cached = this.cliPathCache;
    if (!force && cached && Date.now() - cached.checkedMs < 30_000) {
      return { path: cached.path, version: cached.version };
    }
    const job = (async () => {
      const cliPath = await resolveExecutableAsync('codex', process.env.AGENT_SUPERVISOR_CODEX_PATH);
      if (this.processes.closing) return { path: null, version: null };
      let version = cached && cached.path === cliPath && !force ? cached.version : null;
      if (cliPath && !version) {
        try {
          const { stdout } = await this.processes.execFile(
            cliPath, ['--version'], { timeout: 4000, maxBuffer: 16 * 1024 }, 'version',
          );
          version = stdout.trim().split(/\r?\n/)[0] || null;
        } catch {
          // A missing version does not prevent a turn using a valid CLI path.
        }
      }
      if (this.processes.closing) return { path: null, version: null };
      this.cliPathCache = { path: cliPath, version, checkedMs: Date.now() };
      return { path: cliPath, version };
    })();
    this.cliProbe = job;
    try {
      return await job;
    } finally {
      if (this.cliProbe === job) this.cliProbe = null;
    }
  }

  private spawnAppServer(
    cliPath: string, cwd: string, kind: 'turn' | 'inspect' | 'quota' | 'compact',
  ): ChildProcessWithoutNullStreams {
    const safeCwd = cwd && fs.existsSync(cwd) ? cwd : os.homedir();
    return this.processes.spawn(cliPath, ['app-server', '--listen', 'stdio://'], {
      cwd: safeCwd, windowsHide: true,
    }, kind);
  }

  private async withRpcSession<T>(
    cwd: string,
    fn: (call: (method: string, params?: Record<string, unknown>, timeoutMs?: number) => Promise<unknown>) => Promise<T>,
    experimentalApi = false,
    kind: 'inspect' | 'quota' | 'turn' = 'inspect',
  ): Promise<T> {
    const { path: cliPath } = await this.detectCliAsync();
    if (!cliPath) throw new Error('未检测到本机 Codex CLI，请先安装并登录 Codex。');

    const child = this.spawnAppServer(cliPath, cwd, kind);
    const pending = new Map<number, PendingRpc>();
    let seq = 0;
    let closed = false;

    // Drain stderr; ProcessManager owns the stdin EPIPE guard.
    child.stderr.on('error', () => {});
    child.stderr.resume();
    const rejectAllPending = (msg: string) => {
      closed = true;
      for (const [, p] of pending) {
        clearTimeout(p.timer);
        p.reject(new Error(msg));
      }
      pending.clear();
    };
    child.on('error', (err) => rejectAllPending(`Codex app-server 启动失败: ${err.message}`));

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on('error', err => rejectAllPending(err.message));
    rl.on('line', (line) => {
      if (!line.trim()) return;
      try {
        const msg = JSON.parse(line) as Record<string, unknown>;
        if (typeof msg.id === 'number' && !('method' in msg)) {
          const entry = pending.get(msg.id);
          if (entry) {
            clearTimeout(entry.timer);
            pending.delete(msg.id);
            if ('error' in msg && msg.error) {
              const errObj = msg.error as { message?: string; code?: number };
              entry.reject(new Error(errObj.message || `Codex RPC error (${errObj.code ?? 'unknown'})`));
            } else {
              entry.resolve(msg.result);
            }
          }
        }
      } catch {
        // ignore non-json lines
      }
    });

    child.on('close', () => {
      rejectAllPending('Codex app-server 连接已关闭');
    });

    const send = (obj: Record<string, unknown>): boolean => {
      if (!closed && child.stdin.writable) {
        try {
          child.stdin.write(JSON.stringify(obj) + '\n');
          return true;
        } catch {
          return false;
        }
      }
      return false;
    };

    const call = (method: string, params: Record<string, unknown> = {}, timeoutMs = 12_000): Promise<unknown> =>
      new Promise((resolve, reject) => {
        if (closed || this.processes.closing || !child.stdin.writable) return reject(new Error('Codex app-server 已退出'));
        const id = ++seq;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`Codex RPC ${method} 超时`));
        }, timeoutMs);
        pending.set(id, { resolve, reject, timer });
        if (!send({ id, method, params })) {
          clearTimeout(timer);
          pending.delete(id);
          reject(new Error('Codex app-server stdin 不可写'));
        }
      });

    try {
      await call('initialize', {
        clientInfo: { name: 'agent-supervisor', title: 'Agent监管器', version: PLUGIN_VERSION },
        capabilities: { experimentalApi },
      });
      send({ method: 'initialized' });
      return await fn(call);
    } finally {
      rl.close();
      try {
        child.stdin.end();
      } catch {
        // ignore
      }
      void this.processes.stop(child, 0, 1000);
    }
  }

  private inspectDirectoryNow(directory: string, force: boolean): Promise<CodexInspectResult> {
    let needsQuota = false;
    return this.inspections.refresh(directory,
      () => this.runInspect(directory, force, () => { needsQuota = true; }), result => {
        this.inspections.set(directory, result);
        this.persistCache(directory);
        this.onCacheUpdated?.();
        if (needsQuota) this.scheduleQuotaRefresh(force, directory);
        return result;
      });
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
    if (this.processes.closing || this.deferredBgTimer) return;
    this.deferredBgTimer = setTimeout(() => {
      this.deferredBgTimer = null;
      fn();
    }, delayMs);
    this.deferredBgTimer.unref?.();
  }

  /** Fresh, scoped check for inherited automation permissions. No quota or model list. */
  async readPermissionDefaults(cwd: string): Promise<Pick<ExecutorStatus, 'defaultSandbox' | 'defaultApproval' | 'codexConfigVerified'>> {
    if (!cwd || !fs.existsSync(cwd)) throw new Error('Codex 工作目录不可用，无法核实默认权限。');
    try {
      return await this.withRpcSession(cwd, async call => permissionDefaults(await readConfig(call, cwd)));
    } catch {
      throw new Error('无法读取 Codex 默认权限，已阻止自动写入。请检查本机 CLI 配置。');
    }
  }

  async inspect(
    cwd = '',
    force = false,
    opts: InspectionOptions = {},
  ): Promise<CodexInspectResult> {
    if (this.processes.closing) throw new Error('Codex 监管服务正在关闭。');
    const directory = path.resolve(cwd || os.homedir());
    if (directory !== this.inspectDirectory) {
      this.inspectDirectory = directory;
      if (!this.cachedInspect) this.hydrateCache();
    }
    const modelStaleTtlMs = 3_600_000; // 60 min for static model/config catalog
    // Performance refreshes periodically while visible. Balanced waits for
    // the next real panel read after work. Eco requires an explicit refresh.
    const quotaStaleTtlMs = 900_000;
    const now = Date.now();
    const cached = this.cachedInspect;
    const age = cached ? now - cached.fetchedAtMs : Infinity;
    if (force || (cached && this.inspections.needsLookup(directory, cached, opts))) {
      this.clearDeferredBg();
      return this.inspectDirectoryNow(directory, force);
    }
    if (cached) {
      if (!opts.skipRefresh) {
        if (opts.backgroundOnly && this.inspections.canRefresh(directory) && this.inspections.configChanged(directory)) {
          this.startBackgroundInspect(directory);
        } else if (age >= modelStaleTtlMs && this.inspections.canRefresh(directory)) {
          // Defer background CLI spawn by 1.5s so panel first paint gets 100% of CPU & I/O!
          this.scheduleDeferredBg(1500, () => {
            const current = this.inspections.get(directory);
            const curAge = current ? Date.now() - current.fetchedAtMs : Infinity;
            if (curAge >= modelStaleTtlMs) {
              this.startBackgroundInspect(directory);
            }
          });
        } else if (this.quotaRefreshRequested && !this.inspectInFlight) {
          this.scheduleQuotaRefresh(true, cwd);
        } else if (this.resourceMode === 'performance' && (!this.cachedQuota || now - this.cachedQuota.updatedMs >= quotaStaleTtlMs)) {
          this.scheduleDeferredBg(1500, () => {
            if (!this.cachedQuota || Date.now() - this.cachedQuota.updatedMs >= quotaStaleTtlMs) {
              this.scheduleQuotaRefresh(false, cwd);
            }
          });
        }
      }
      return this.cachedQuota && this.cachedQuota !== cached.quota ? { ...cached, quota: this.cachedQuota } : cached;
    }

    if (opts.skipRefresh || opts.backgroundOnly) {
      const cli = await this.detectCliAsync(false);
      const loaded = this.inspections.get(directory);
      if (loaded) return loaded;
      if (cli.path && !opts.skipRefresh) this.startBackgroundInspect(directory);
      return {
        status: {
          available: Boolean(cli.path),
          path: cli.path,
          version: cli.version,
          error: cli.path ? null : '未在 PATH 中找到 codex CLI',
        },
        models: [],
        quota: this.cachedQuota,
        fetchedAtMs: 0,
      };
    }

    return this.inspectDirectoryNow(directory, force);
  }

  /** Lightweight post-turn rate-limit refresh without re-running model/list & config/read. */
  refreshQuotaOnly(cwd = ''): void {
    if (this.processes.closing || this.resourceMode === 'eco') return;
    this.quotaRefreshRequested = true;
    if (this.resourceMode === 'performance') this.scheduleQuotaRefresh(true, cwd);
  }

  private applyQuota(quota: CodexQuota): void {
    this.cachedQuota = quota;
    if (this.cachedInspect) {
      this.cachedInspect = { ...this.cachedInspect, quota };
      this.persistCache();
    }
    this.onCacheUpdated?.();
  }

  /**
   * Quota/account RPCs can take 10-20s on slow networks. Keep them completely off the
   * inspect/snapshot startup path and refresh them in a throttled background session.
   */
  private scheduleQuotaRefresh(force: boolean, cwd: string): void {
    if (this.processes.closing || this.resourceMode === 'eco') return;
    if (cwd) this.quotaCwd = cwd;
    if (this.quotaInFlight) return;
    const now = Date.now();
    if (force && now - this.quotaLastAttemptMs < 3000) return;
    if (!force) {
      if (this.cachedQuota && now - this.cachedQuota.updatedMs < 900_000) return;
      if (now - this.quotaLastAttemptMs < 60_000) return;
    }
    this.quotaLastAttemptMs = now;
    this.quotaRefreshRequested = false;
    const job = this.fetchQuota(this.quotaCwd)
      .catch(() => {})
      .finally(() => {
        if (this.quotaInFlight === job) this.quotaInFlight = null;
      });
    this.quotaInFlight = job;
  }

  private async fetchQuotaWithCall(
    call: (method: string, params?: Record<string, unknown>, timeoutMs?: number) => Promise<unknown>,
    timeoutMs = 12_000,
  ): Promise<CodexQuota | null> {
    // Never wait on slow account/read: rateLimits is what drives the quota UI.
    let accountRes: { account?: { type?: string; email?: string; planType?: string } } | null = null;
    let accountSettled = false;
    void (call('account/read', {}, timeoutMs) as Promise<{ account?: { type?: string; email?: string; planType?: string } }>)
      .then((acc) => {
        accountRes = acc;
        accountSettled = true;
      })
      .catch(() => {
        accountSettled = true;
      });
    let rl: { ordinaryUsageAllowed?: boolean; rateLimits?: Record<string, unknown> } | null = null;
    try {
      rl = (await call('account/rateLimits/read', {}, timeoutMs)) as {
        ordinaryUsageAllowed?: boolean;
        rateLimits?: Record<string, unknown>;
      };
    } catch {
      rl = null;
    }
    if (!rl) return null;
    if (!accountSettled) await new Promise((resolve) => setTimeout(resolve, 120));
    const acc = accountRes as { account?: { type?: string; email?: string; planType?: string } } | null;
    if (acc?.account) {
      this.lastAccountInfo = {
        planType: acc.account.planType || null,
        accountType: acc.account.type || null,
        email: acc.account.email || null,
      };
    }
    const accountInfo = this.lastAccountInfo;
    const limits = rl.rateLimits;
    if (!limits || typeof limits !== 'object') return null;
    const primary = parseRpcWindow(limits.primary as Record<string, unknown>, 'primary', '5h');
    const secondary = parseRpcWindow(limits.secondary as Record<string, unknown>, 'secondary', '7d');
    if (!primary && !secondary) return null;
    return {
      planType: (typeof limits.planType === 'string' ? limits.planType : accountInfo.planType) || null,
      accountType: accountInfo.accountType || null,
      email: accountInfo.email || null,
      ordinaryUsageAllowed: typeof rl.ordinaryUsageAllowed === 'boolean' ? rl.ordinaryUsageAllowed : true,
      credits:
        limits.credits && typeof limits.credits === 'object'
          ? (limits.credits as CodexQuota['credits'])
          : null,
      primary,
      secondary,
      updatedMs: Date.now(),
      source: 'rpc' as const,
    } satisfies CodexQuota;
  }

  private async fetchQuota(cwd: string): Promise<void> {
    const cli = await this.detectCliAsync(false);
    if (!cli.path) return;
    const safeCwd = cwd && fs.existsSync(cwd) ? cwd : os.homedir();
    try {
      const quota = await this.withRpcSession(safeCwd, (call) => this.fetchQuotaWithCall(call, 12_000), false, 'quota');
      if (quota) this.applyQuota(quota);
    } catch {
      // keep last known quota; next inspect/refresh retries in background
    }
  }

  private async runInspect(cwd: string, force: boolean, onMissingQuota: () => void): Promise<CodexInspectResult> {
    const cli = await this.detectCliAsync(force);
    if (!cli.path) {
      return {
        status: { available: false, path: null, version: null, error: '未在 PATH 中找到 codex CLI' },
        models: [],
        quota: null,
        fetchedAtMs: Date.now(),
      };
    }
    const ctxWindows = readModelsCacheContextWindows();
    const shouldFetchQuota =
      force || (this.resourceMode !== 'eco' &&
        (this.quotaRefreshRequested || !this.cachedQuota || Date.now() - this.cachedQuota.updatedMs >= 900_000));
    if (shouldFetchQuota) this.quotaRefreshRequested = false;
    try {
      const result = await this.withRpcSession(cwd || os.homedir(), async (call) => {
        const modelListPromise = (async () => {
          const models: ModelDescriptor[] = [];
          const cursors = new Set<string>();
          let cursor: string | null = null;
          for (let pageNumber = 1; ; pageNumber++) {
            const page = (await call('model/list', {
              cursor,
              limit: 100,
              includeHidden: false,
            })) as { data?: Array<Record<string, unknown>>; nextCursor?: string | null };
            if (!Array.isArray(page?.data)) throw new Error('Codex 模型列表响应无效，请重试。');
            for (const item of page.data) {
              if (item.hidden) continue;
              const modelId = String(item.model || item.id || '').trim();
              if (!modelId) continue;
              const effortsRaw = Array.isArray(item.supportedReasoningEfforts) ? item.supportedReasoningEfforts : [];
              const efforts = effortsRaw
                .map((e) => (e && typeof e === 'object' ? String((e as Record<string, unknown>).reasoningEffort || '') : ''))
                .filter(Boolean);
              models.push({
                id: modelId,
                modelId,
                displayName: String(item.displayName || modelId),
                description: typeof item.description === 'string' ? item.description : undefined,
                // The panel can offer fallback stops, but only a real catalog
                // can say that the user's saved reasoning level is unsupported.
                efforts,
                defaultEffort: typeof item.defaultReasoningEffort === 'string' ? item.defaultReasoningEffort : undefined,
                contextWindow: ctxWindows.get(modelId) || (typeof item.contextWindow === 'number' ? item.contextWindow : undefined),
                isDefault: item.isDefault === true,
              });
            }
            cursor = page.nextCursor ?? null;
            if (cursor === null || cursor === '') break;
            if (typeof cursor !== 'string' || cursors.has(cursor) || pageNumber >= 16) {
              throw new Error('Codex 模型列表分页未完成，请刷新重试。');
            }
            cursors.add(cursor);
          }
          return models;
        })();
        const configPromise = readConfig(call, cwd || os.homedir()).catch(() => undefined);

        // Reuse the SAME codex app-server session to fetch quota in parallel (avoiding a 2nd child spawn!),
        // bounded by a short grace wait after models/config finish so slow networks never stall inspect().
        const quotaPromise: Promise<CodexQuota | null> | null = shouldFetchQuota
          ? this.fetchQuotaWithCall(call, 4500).catch(() => null)
          : null;

        const [models, cfgRes] = await Promise.all([modelListPromise, configPromise]);
        let freshQuota: CodexQuota | null = null;
        if (quotaPromise) {
          let waitTimer: NodeJS.Timeout | null = null;
          freshQuota = await Promise.race([
            quotaPromise,
            new Promise<null>((resolve) => {
              waitTimer = setTimeout(() => resolve(null), 2500);
              waitTimer.unref?.();
            }),
          ]);
          if (waitTimer) clearTimeout(waitTimer);
        }
        if (freshQuota) {
          this.cachedQuota = freshQuota;
          this.quotaLastAttemptMs = Date.now();
        }
        if (shouldFetchQuota && !freshQuota) onMissingQuota();
        const config = cfgRes ?? {};

        const defaultModel =
          effectiveConfigSetting(config, 'model') || models.find((m) => m.isDefault)?.id || null;
        const defaultEffort = effectiveConfigSetting(config, 'model_reasoning_effort') || 'medium';
        const rawTier = effectiveConfigSetting(config, 'service_tier');
        const defaultSpeed = rawTier === 'fast' || rawTier === 'priority' ? 'fast' : 'standard';

        return {
          status: {
            available: true,
            path: cli.path,
            version: cli.version,
            defaultModel,
            defaultEffort,
            defaultSpeed,
            ...permissionDefaults(cfgRes),
          } satisfies ExecutorStatus,
          models,
          quota: freshQuota || this.cachedQuota,
          fetchedAtMs: Date.now(),
        };
      });
      return result;
    } catch (err) {
      return {
        status: {
          available: true,
          path: cli.path,
          version: cli.version,
          error: err instanceof Error ? err.message : String(err),
        },
        models: [],
        quota: this.cachedQuota,
        fetchedAtMs: Date.now(),
      };
    }
  }

  startTurn(opts: CodexTurnOptions, callbacks: CodexTurnCallbacks): ActiveCodexTurn {
    if (this.processes.closing) throw new Error('Codex 监管服务正在关闭。');
    const cachedCliPath = this.cliPathCache?.path && fs.existsSync(this.cliPathCache.path) ? this.cliPathCache.path : null;
    const cliPath = cachedCliPath || this.detectCli().path;
    if (!cliPath) {
      setImmediate(() => callbacks.onDone('failed', '', '未检测到本机 Codex CLI'));
      return {
        dispatchId: opts.dispatchId,
        steer: async () => ({ ok: false, error: 'Codex 不可用' }),
        interrupt: async () => {},
        answerQuestion: async () => false,
      };
    }

    const child = this.spawnAppServer(cliPath, opts.workdir, 'turn');
    const pendingRpc = new Map<number, PendingRpc>();
    const pendingQuestions = new Map<string, CodexPendingQuestion>();
    // Keep payloads only for active items (approval details, partial deltas).
    // Completed IDs alone are needed for duplicate notifications/terminal replay.
    const items = new Map<string, Record<string, unknown>>();
    const completedItems = new Set<string>();
    const itemStartMs = new Map<string, number>();
    const ctxWindows = readModelsCacheContextWindows();
    const { sandbox, approvalPolicy } = resolveSandboxPolicy(opts);
    const readOnly = sandbox === 'read-only';

    let seq = 0;
    let usageBaseline: Record<string,number> | undefined;
    let lastUsage: Record<string,number> | undefined;
    let threadId = opts.resumeSessionId || '';
    let turnId = '';
    let finalMessage = '';
    let finished = false;
    let interrupted = false;
    let compactions = 0;
    let lastCompactionCountedMs = 0;
    const recordCompactionCompleted = () => {
      const now = Date.now();
      // Codex emits BOTH item/completed(contextCompaction) and deprecated thread/compacted for a single compaction.
      if (now - lastCompactionCountedMs <= 3000) return;
      lastCompactionCountedMs = now;
      compactions += 1;
      callbacks.onCompaction('completed');
    };
    let stderrBuf = '';
    let interruptTimer: NodeJS.Timeout | null = null;
    const plans = createPlanTracker(callbacks.onPlanUpdate);

    const send = (msg: Record<string, unknown>): boolean => {
      if (!finished && child.stdin.writable) {
        try {
          child.stdin.write(JSON.stringify(msg) + '\n');
          return true;
        } catch {
          return false;
        }
      }
      return false;
    };

    const call = (method: string, params: Record<string, unknown> = {}, timeoutMs = 45_000): Promise<unknown> =>
      new Promise((resolve, reject) => {
        if (finished || this.processes.closing || !child.stdin.writable) return reject(new Error('Codex 会话已关闭'));
        const id = ++seq;
        const timer = setTimeout(() => {
          pendingRpc.delete(id);
          reject(new Error(`Codex ${method} 超时`));
        }, timeoutMs);
        pendingRpc.set(id, { resolve, reject, timer });
        if (!send({ id, method, params })) {
          clearTimeout(timer);
          pendingRpc.delete(id);
          reject(new Error('Codex stdin 不可写'));
        }
      });

    let rlRef: readline.Interface | null = null;
    const cleanup = () => {
      if (interruptTimer) {
        clearTimeout(interruptTimer);
        interruptTimer = null;
      }
      try {
        rlRef?.close();
      } catch {
        // ignore
      }
      for (const [, p] of pendingRpc) {
        clearTimeout(p.timer);
        p.reject(new Error('Turn ended'));
      }
      pendingRpc.clear();
      pendingQuestions.clear();
      items.clear();
      completedItems.clear();
      itemStartMs.clear();
      try {
        child.stdin.end();
      } catch {
        // ignore
      }
      return this.processes.stop(child, 0, 800);
    };

    const finish = (status: 'completed' | 'aborted' | 'failed', errMsg = '') => {
      if (finished) return;
      finished = true;
      plans.flush();
      // A rejected request or interrupted process may end without item/completed.
      // Never keep a running action or infer a successful write from item/started.
      for (const key of itemStartMs.keys()) {
        const item = items.get(key);
        if (item?.type === 'fileChange' || item?.type === 'commandExecution') {
          handleItem('item/completed', { ...item, id: key, status: item.status === 'declined' ? 'declined' : 'unconfirmed' });
        }
      }
      // A terminal RPC can precede the last file write by an app-server helper.
      // Keep the coordinator's write reservation and final Git scan behind close.
      void cleanup().then(() => callbacks.onDone(status, finalMessage, errMsg));
    };

    child.on('error', (err) => {
      if (!finished) finish('failed', `启动 Codex 进程失败: ${err.message}`);
    });

    child.stderr.on('error', () => {});
    child.stderr.on('data', (chunk: Buffer) => {
      stderrBuf = clipText(stderrBuf + chunk.toString('utf8'), 2000, true);
    });

    const handleItem = (method: string, rawItem: Record<string, unknown>) => {
      const kind = String(rawItem.type || '');
      const key = String(rawItem.id || `item-${Date.now()}`);
      if (completedItems.has(key)) return;
      const merged = { ...(items.get(key) || {}), ...rawItem };
      const done = method === 'item/completed';
      if (done) {
        completedItems.add(key);
        items.delete(key);
      } else {
        if (kind === 'commandExecution' && typeof merged.aggregatedOutput === 'string') {
          merged.aggregatedOutput = clipText(merged.aggregatedOutput, 8000, true);
        } else if (kind === 'reasoning') {
          if (typeof merged.text === 'string') merged.text = clipText(merged.text, 6000, true);
          if (Array.isArray(merged.summary)) {
            if (!merged.text) {
              const summary = merged.summary.map(s => typeof s === 'string' ? s : String(s?.text || '')).join('\n');
              merged.text = clipText(summary, 6000, true);
            }
            delete merged.summary;
          }
        } else if (kind === 'agentMessage' && merged.phase === 'commentary' && typeof merged.text === 'string') {
          merged.text = clipText(merged.text, 12_000, true);
        }
        items.set(key, merged);
      }
      const ts = Date.now();
      if (!itemStartMs.has(key)) itemStartMs.set(key, ts);
      const durationMs = done ? Math.max(1, ts - (itemStartMs.get(key) || ts)) : undefined;
      if (done) itemStartMs.delete(key);
      const outcomePrefix = merged.status === 'declined' ? '已拒绝 · ' :
        merged.status === 'unconfirmed' ? '结果未确认 · ' : '';

      if (kind === 'contextCompaction') {
        if (method === 'item/started') callbacks.onCompaction('started');
        else if (method === 'item/completed') {
          recordCompactionCompleted();
        }
        callbacks.onEvent({
          id: key,
          ts,
          kind: 'compaction',
          title: method === 'item/completed' ? '上下文已完成压缩' : '正在压缩上下文...',
          status: method === 'item/completed' ? 'ok' : 'running',
          durationMs,
        });
        return;
      }

      if (kind === 'commandExecution') {
        const cmd = Array.isArray(merged.command)
          ? merged.command.join(' ')
          : String(merged.command || merged.parsedCmd || '');
        const output = String(merged.aggregatedOutput || '');
        const exitCode = typeof merged.exitCode === 'number' ? merged.exitCode : null;
        const ok = merged.status === 'completed' ? exitCode === null || exitCode === 0
          : !merged.status && exitCode === 0;
        const declined = merged.status === 'declined';
        callbacks.onEvent({
          id: key,
          ts,
          kind: 'command',
          title: outcomePrefix + (clipText(cmd, 120) || '执行命令'),
          command: cmd.length > 8000 ? clipText(cmd, 8000) + '… [已截断]' : cmd,
          output: clipText(output, 8000, true) || (declined ? '命令已拒绝，未执行。' : ''),
          exitCode,
          status: done ? (ok ? 'ok' : 'error') : 'running',
          durationMs,
        });
        return;
      }

      if (kind === 'fileChange') {
        const changesRaw = Array.isArray(merged.changes) ? merged.changes : [];
        const diffs: DiffFile[] = [];
        const committed = done && merged.status === 'completed';
        const paths: string[] = [];
        for (const c of changesRaw as Array<Record<string, unknown>>) {
          const ck = (c.kind && typeof c.kind === 'object' ? c.kind : {}) as Record<string, unknown>;
          const typeStr = String(ck.type || 'update');
          let diffKind: DiffFile['kind'] = 'modified';
          if (typeStr === 'add' || typeStr === 'create') diffKind = 'added';
          else if (typeStr === 'delete' || typeStr === 'remove') diffKind = 'deleted';
          else if (typeStr === 'update' && ck.move_path) diffKind = 'renamed';
          if (paths.length < 12) paths.push(String(ck.move_path || c.path || ''));
          if (!committed) continue;
          const patch = String(c.diff || '');
          const stats = countPatchStats(patch);
          diffs.push({
            path: String(ck.move_path || c.path || ''),
            oldPath: diffKind === 'renamed' ? String(c.path || '') : undefined,
            kind: diffKind,
            additions: stats.additions,
            deletions: stats.deletions,
            patch: opts.gitReview ? '' : clipText(patch, 28_000),
            truncated: !opts.gitReview && patch.length > 28_000,
            source: 'native',
          });
        }
        if (committed && diffs.length > 0) callbacks.onDiffs(opts.gitReview ? [] : diffs);
        const prefix = !done ? '拟变更 · ' : outcomePrefix;
        callbacks.onEvent({
          id: key,
          ts,
          kind: 'file_change',
          title: prefix + (paths.join(', ') || '文件变更') + (changesRaw.length > paths.length ? '…' : ''),
          // The timeline renders names and counts. Patches belong to the
          // separate Diff payload; pending approvals still carry full details.
          changes: diffs.map(d => ({ ...d, patch: '' })),
          status: done ? (committed ? 'ok' : 'error') : 'running',
          durationMs,
        });
        return;
      }

      if (kind === 'reasoning') {
        const summaryArr = Array.isArray(merged.summary) ? merged.summary : [];
        const text =
          typeof merged.text === 'string' && merged.text
            ? merged.text
            : summaryArr
                .map((s) => (typeof s === 'string' ? s : String((s as Record<string, unknown>)?.text || '')))
                .filter(Boolean)
                .join('\n');
        if (text) {
          callbacks.onEvent({
            id: key,
            ts,
            kind: 'reasoning',
            title: '思考过程',
            text: clipText(text, 6000, true),
            status: done ? 'ok' : 'running',
            durationMs,
          });
        }
        return;
      }

      if (kind === 'plan' || kind === 'agentMessage') {
        const text = String(merged.text || '');
        plans.text(text, key, done);
        if (kind === 'plan') return;
        if (merged.phase === 'commentary') {
          callbacks.onEvent({
            id: key,
            ts,
            kind: 'commentary',
            title: '过程说明',
            text: clipText(text, 12_000, true),
            status: done ? 'ok' : 'running',
          });
        } else {
          finalMessage = text;
          callbacks.onTextDelta(text);
        }
      }
    };

    const warnedUnsupported = new Set<string>();
    const approvalOptions = [
      { label: '允许本次 (Accept)', value: 'accept', description: '仅允许当前操作' },
      ...(opts.permissionProfile ? [] : [{ label: '本会话始终允许', value: 'acceptForSession', description: '本会话内同类操作自动放行' }]),
      { label: '拒绝 (Decline)', value: 'decline', description: '拒绝该操作' },
    ];

    const declineIncomingRequest = (method: string, rpcId: number | string, reason = 'Turn interrupted') => {
      if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') {
        send({ id: rpcId, result: { decision: 'decline' } });
      } else if (method === 'item/permissions/requestApproval') {
        send({ id: rpcId, result: { permissions: {}, scope: 'turn' } });
      } else if (method === 'mcpServer/elicitation/request') {
        send({ id: rpcId, result: { action: 'decline', content: null, _meta: null } });
      } else if (method === 'applyPatchApproval' || method === 'execCommandApproval') {
        send({ id: rpcId, result: { decision: { denied: { rejection: reason } } } });
      } else {
        send({ id: rpcId, error: { code: -32800, message: reason } });
      }
    };

    const handleServerRequest = (method: string, params: Record<string, unknown>, rpcId: number | string) => {
      const escalation = method === 'item/commandExecution/requestApproval' ||
        method === 'item/fileChange/requestApproval' || method === 'item/permissions/requestApproval' ||
        method === 'applyPatchApproval' || method === 'execCommandApproval';
      if (interrupted || finished || (readOnly && escalation)) {
        declineIncomingRequest(method, rpcId, readOnly && escalation ? 'Read-only task' : 'Turn interrupted');
        return;
      }

      const qid = `cx-q-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
      if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') {
        const itemId = String(params.itemId || '');
        const itemDetails = items.get(itemId) || {};
        const isCmd = method.includes('commandExecution');
        const cmdText = String(params.command || itemDetails.command || '');
        const reason = String(params.reason || '');
        const promptLines = [isCmd ? 'Codex 请求执行命令：' : 'Codex 请求修改文件：'];
        if (isCmd) {
          if (params.kind === 'writeStdin') promptLines.push('本次操作将向已有终端写入输入。');
          if (cmdText) promptLines.push(`命令：${cmdText}`);
          if (params.networkApprovalContext) promptLines.push(`网络目标：${JSON.stringify(params.networkApprovalContext)}`);
          if (params.additionalPermissions && typeof params.additionalPermissions === 'object') {
            promptLines.push(describePermissionRequest(params.additionalPermissions as Record<string, unknown>));
          }
        } else {
          const changes = params.changes ?? itemDetails.changes;
          promptLines.push(...describeFileApproval(Array.isArray(changes) ? changes : [], params.grantRoot));
        }
        promptLines.push(`目录：${String(params.cwd || itemDetails.cwd || opts.workdir)}`);
        if (reason) promptLines.push(`原因：${reason}`);
        pendingQuestions.set(qid, {
          rpcId, kind: 'approval', fieldIds: [], approvalFormat: 'v2', fileItemId: isCmd ? undefined : itemId,
        });
        callbacks.onQuestion({
          questionId: qid,
          kind: 'approval',
          title: isCmd ? 'Codex 命令审批' : 'Codex 文件修改审批',
          prompt: promptLines.join('\n'),
          details: { ...itemDetails, ...params },
          options: approvalOptions,
          allowFreeText: false,
          nativeRequestId: String(rpcId),
        });
        return;
      }

      if (method === 'applyPatchApproval' || method === 'execCommandApproval') {
        const isPatch = method === 'applyPatchApproval';
        const promptLines = [isPatch ? 'Codex 请求修改文件（旧协议审批）：' : 'Codex 请求执行命令（旧协议审批）：'];
        if (isPatch) {
          const fileChanges = (params.fileChanges && typeof params.fileChanges === 'object'
            ? params.fileChanges
            : {}) as Record<string, unknown>;
          const changes = Object.entries(fileChanges).map(([path, kind]) => ({ path, kind }));
          promptLines.push(...describeFileApproval(changes, params.grantRoot));
        } else {
          const cmd = Array.isArray(params.command) ? params.command.join(' ') : String(params.command || '');
          if (cmd) promptLines.push(`命令：${cmd}`);
          if (params.cwd) promptLines.push(`目录：${String(params.cwd)}`);
        }
        if (params.reason) promptLines.push(`原因：${String(params.reason)}`);
        pendingQuestions.set(qid, { rpcId, kind: 'approval', fieldIds: [], approvalFormat: 'legacy' });
        callbacks.onQuestion({
          questionId: qid,
          kind: 'approval',
          title: isPatch ? 'Codex 文件修改审批' : 'Codex 命令审批',
          prompt: promptLines.join('\n'),
          details: params,
          options: approvalOptions,
          allowFreeText: false,
          nativeRequestId: String(rpcId),
        });
        return;
      }

      if (method === 'item/permissions/requestApproval') {
        const permissionsRaw =
          params.permissions && typeof params.permissions === 'object'
            ? (params.permissions as Record<string, unknown>)
            : {};
        const requestedPermissions: { network?: unknown; fileSystem?: unknown } = {};
        if (permissionsRaw.network != null) requestedPermissions.network = permissionsRaw.network;
        if (permissionsRaw.fileSystem != null) requestedPermissions.fileSystem = permissionsRaw.fileSystem;
        const promptLines = ['Codex 请求提升当前会话的沙盒权限：', describePermissionRequest(permissionsRaw)];
        if (params.cwd) promptLines.push(`目录：${String(params.cwd)}`);
        if (params.reason) promptLines.push(`原因：${String(params.reason)}`);
        pendingQuestions.set(qid, { rpcId, kind: 'permission', fieldIds: [], requestedPermissions });
        callbacks.onQuestion({
          questionId: qid,
          kind: 'permission',
          title: 'Codex 权限提升审批',
          prompt: promptLines.join('\n'),
          details: params,
          options: [
            { label: '允许本次 (turn)', value: 'turn', description: '仅本轮允许所请求的额外权限' },
            ...(opts.permissionProfile ? [] : [{ label: '本会话始终允许 (session)', value: 'session', description: '本会话内允许所请求的额外权限' }]),
            { label: '拒绝 (decline)', value: 'decline', description: '不授予任何额外权限' },
          ],
          allowFreeText: false,
          nativeRequestId: String(rpcId),
        });
        return;
      }

      if (method === 'mcpServer/elicitation/request') {
        const serverName = String(params.serverName || 'MCP');
        const message = String(params.message || '');
        const mode = String(params.mode || 'form');
        if (mode === 'url') {
          const url = String(params.url || '');
          pendingQuestions.set(qid, {
            rpcId,
            kind: 'elicitation',
            fieldIds: [],
            elicitation: { mode: 'url', fieldTypes: {}, requiredFieldIds: [] },
          });
          callbacks.onQuestion({
            questionId: qid,
            kind: 'elicitation',
            title: `${serverName} 请求打开外部授权页面`,
            prompt: [message, url ? `链接：${url}` : '', '请确认是否允许该 MCP 服务继续。'].filter(Boolean).join('\n'),
            details: params,
            options: [
              { label: '允许 (accept)', value: 'accept', description: '允许该 MCP 交互继续' },
              { label: '拒绝 (decline)', value: 'decline', description: '拒绝该请求' },
              { label: '取消 (cancel)', value: 'cancel', description: '取消本次交互' },
            ],
            allowFreeText: false,
            nativeRequestId: String(rpcId),
          });
          return;
        }
        const parsed = parseElicitationSchema(params.requestedSchema);
        const first = parsed.fields[0];
        const titleLine = message.split(/\r?\n/).map((l) => l.trim()).find(Boolean) || first?.label || '需要你的输入';
        pendingQuestions.set(qid, {
          rpcId,
          kind: 'elicitation',
          fieldIds: parsed.fields.map((f) => f.id),
          elicitation: {
            mode,
            fieldTypes: parsed.fieldTypes,
            requiredFieldIds: parsed.requiredFieldIds,
          },
        });
        callbacks.onQuestion({
          questionId: qid,
          kind: 'form',
          title: `${serverName}：${titleLine.slice(0, 72)}`,
          prompt: message || first?.prompt || '请填写以下内容',
          details: params,
          options: first?.options || [],
          fields: parsed.fields,
          allowFreeText: true,
          nativeRequestId: String(rpcId),
        });
        return;
      }

      if (method === 'item/tool/requestUserInput') {
        const rawQuestions = Array.isArray(params.questions) ? (params.questions as Array<Record<string, unknown>>) : [];
        const fields: QuestionField[] = rawQuestions.map((q, idx) => {
          const fid = String(q.id || `q${idx + 1}`);
          const opts = Array.isArray(q.options)
            ? (q.options as Array<Record<string, unknown>>).map((o) => ({
                label: String(o.label || o.value || ''),
                value: String(o.label || o.value || ''),
                description: typeof o.description === 'string' ? o.description : undefined,
              }))
            : [];
          return {
            id: fid,
            label: String(q.header || q.title || `问题 ${idx + 1}`),
            prompt: String(q.question || q.title || ''),
            options: opts,
            allowFreeText: opts.length === 0 || q.isOther !== false,
            isSecret: q.isSecret === true,
            type: q.isSecret === true ? 'password' : 'string',
            required: true,
          };
        });
        const first = fields[0];
        const fieldIds = fields.map((f) => f.id);
        pendingQuestions.set(qid, { rpcId, kind: 'user_input', fieldIds });
        callbacks.onQuestion({
          questionId: qid,
          kind: 'user_input',
          title: first?.label || 'Codex 需要你的决策',
          prompt:
            fields
              .map((f) => (fields.length > 1 ? `[${f.label}] ${f.prompt || ''}` : f.prompt || ''))
              .filter(Boolean)
              .join('\n\n') || '请回复 Codex 的问题',
          details: params,
          options: first?.options || [],
          fields,
          allowFreeText: true,
          nativeRequestId: String(rpcId),
        });
        return;
      }

      // Explicit degradation for server requests this bridge does not implement (dynamic tools, auth token
      // refresh, attestation, future experimental methods). Log once per method per turn so failures are diagnosable.
      if (!warnedUnsupported.has(method)) {
        warnedUnsupported.add(method);
        console.error(`[agent-supervisor] Codex server request unsupported and degraded: ${method}`);
      }
      send({
        id: rpcId,
        error: { code: -32601, message: `Agent监管器暂不支持处理该 Codex 请求：${method}` },
      });
    };

    const handleTurnMessage = (msg: Record<string, unknown>) => {
      if (finished) return;
      const method = String(msg.method || '');
      const params = (msg.params && typeof msg.params === 'object' ? msg.params : {}) as Record<string, unknown>;
      const requestId = typeof msg.id === 'number' || typeof msg.id === 'string' ? msg.id : undefined;
      // Server requests and notifications can also belong to a subagent or a
      // previously resumed turn. Legacy approvals only carry conversationId.
      const sourceThread = params.threadId ?? params.conversationId;
      const sourceTurn = method === 'turn/completed' ? (params.turn as { id?: string })?.id : params.turnId;
      const threadScoped = method === 'serverRequest/resolved' || method === 'mcpServer/elicitation/request' ||
        method === 'execCommandApproval' || method === 'applyPatchApproval';
      if (!threadId || !turnId || sourceThread !== threadId ||
          (sourceTurn == null ? !threadScoped : sourceTurn !== turnId)) {
        if (requestId !== undefined) declineIncomingRequest(method, requestId, 'Request outside active Codex turn');
        return;
      }

      if (method === 'serverRequest/resolved') {
        const reqId = String(params.requestId ?? '');
        for (const [qid, info] of pendingQuestions.entries()) {
          if (String(info.rpcId) === reqId) {
            pendingQuestions.delete(qid);
            callbacks.onQuestionResolved(qid);
          }
        }
        return;
      }

      // Server-initiated RPC request (has both method and id)
      if (requestId !== undefined) {
        handleServerRequest(method, params, requestId);
        return;
      }

      if (method === 'item/started' || method === 'item/updated' || method === 'item/completed') {
        if (params.item && typeof params.item === 'object') {
          handleItem(method, params.item as Record<string, unknown>);
        }
      } else if (method === 'item/fileChange/patchUpdated') {
        if (params.itemId && Array.isArray(params.changes)) {
          handleItem('item/updated', { id: params.itemId, type: 'fileChange', changes: params.changes });
        }
      } else if (method === 'item/commandExecution/outputDelta') {
        const itemId = String(params.itemId || '');
        if (itemId) {
          const existing = items.get(itemId) || { id: itemId, type: 'commandExecution', command: '', aggregatedOutput: '' };
          const nextOut = clipText(String(existing.aggregatedOutput || '') + String(params.delta || ''), 8000, true);
          handleItem('item/updated', { ...existing, type: 'commandExecution', aggregatedOutput: nextOut });
        }
      } else if (method === 'item/agentMessage/delta') {
        const itemId = String(params.itemId || '');
        if (itemId) {
          const existing = items.get(itemId) || { id: itemId, type: 'agentMessage', text: '' };
          handleItem('item/updated', {
            ...existing,
            type: 'agentMessage',
            text: String(existing.text || '') + String(params.delta || ''),
          });
        }
      } else if (method === 'item/reasoning/summaryTextDelta') {
        const itemId = String(params.itemId || `reasoning-${Date.now()}`);
        const existing = items.get(itemId) || { id: itemId, type: 'reasoning', text: '' };
        const nextSummary = clipText(String(existing._summaryText ?? existing.text ?? '') + String(params.delta || ''), 6000, true);
        handleItem('item/updated', { ...existing, type: 'reasoning', _summaryText: nextSummary, text: nextSummary });
      } else if (method === 'item/reasoning/textDelta') {
        const itemId = String(params.itemId || `reasoning-${Date.now()}`);
        const existing = items.get(itemId) || { id: itemId, type: 'reasoning', text: '' };
        const nextRaw = clipText(String(existing._rawText || '') + String(params.delta || ''), 6000, true);
        const hasSummary = typeof existing._summaryText === 'string' && existing._summaryText.length > 0;
        handleItem('item/updated', {
          ...existing,
          type: 'reasoning',
          _rawText: nextRaw,
          ...(hasSummary ? {} : { text: nextRaw }),
        });
      } else if (method === 'turn/plan/updated') {
        const steps = normalizePlanSteps(params.plan);
        const explanation = typeof params.explanation === 'string' ? params.explanation : undefined;
        plans.plan(steps, true, explanation);
      } else if (method === 'item/plan/delta') {
        const itemId = String(params.itemId || `plan-${Date.now()}`);
        const existing = items.get(itemId) || { id: itemId, type: 'plan', text: '' };
        handleItem('item/updated', { ...existing, type: 'plan', text: String(existing.text || '') + String(params.delta || '') });
      } else if (method === 'thread/compacted') {
        recordCompactionCompleted();
      } else if (method === 'thread/tokenUsage/updated') {
        const snap = (params.tokenUsage || {}) as Record<string, unknown>;
        const last = (snap.last || {}) as Record<string, unknown>;
        const total = Number(last.totalTokens || 0);
        const effectiveModel = opts.model || this.inspections.get(opts.workdir)?.status.defaultModel || '';
        const limit = Number(snap.modelContextWindow || (effectiveModel ? ctxWindows.get(effectiveModel) : 0) || 0);
        const contextUsage: ContextUsage = {
          usedTokens: total,
          limitTokens: limit,
          percent: limit > 0 ? Math.min(100, Math.round((total / limit) * 1000) / 10) : null,
          lastOutput: Number(last.outputTokens || 0),
          lastReasoning: Number(last.reasoningOutputTokens || 0),
          cacheRead: Number(last.cachedInputTokens || 0),
          compactions,
          updatedMs: Date.now(),
        };
        // On resume, infer the pre-turn baseline from the first new call.
        // Later events carry thread totals, so duplicate events do not add cost.
        const sum = snap.total as Record<string,number> | undefined;
        const keys=['inputTokens','outputTokens','reasoningOutputTokens','cachedInputTokens','totalTokens'];
        if (sum && typeof sum.totalTokens === 'number') {
          if (!usageBaseline || (lastUsage && sum.totalTokens < lastUsage.totalTokens)) {
            usageBaseline = Object.fromEntries(keys.map(key=>[key, opts.resumeSessionId
              ? Math.max(0, (sum[key] || 0) - Number(last[key] || 0)) : 0]));
          }
          lastUsage = sum;
        }
        const count = (key:string) => typeof sum?.[key] === 'number'
          ? Math.max(0,sum[key] - (usageBaseline?.[key] || 0)) : Number(last[key] || 0);
        const tokens: TokenUsage = {
          input: count('inputTokens'), output: count('outputTokens'),
          reasoning: count('reasoningOutputTokens'), cacheRead: count('cachedInputTokens'),
          cacheWrite: 0, total: count('totalTokens'),
        };
        callbacks.onUsage(contextUsage, tokens);
      } else if (method === 'turn/completed') {
        const turn = (params.turn || {}) as Record<string, unknown>;
        const st = String(turn.status || 'failed');
        const turnItems = Array.isArray(turn.items) ? (turn.items as Array<Record<string, unknown>>) : [];
        // Recover missed item completions from the authoritative terminal snapshot.
        for (const it of turnItems) {
          if (it?.id && (it.type === 'commandExecution' || it.type === 'fileChange')) {
            handleItem('item/completed', it);
          }
        }
        if (st === 'completed') {
          for (let i = turnItems.length - 1; i >= 0; i--) {
            const it = turnItems[i];
            if (it.type === 'agentMessage' && it.phase !== 'commentary' && typeof it.text === 'string' && it.text.length > 0) {
              if (it.text !== finalMessage) plans.text(it.text, String(it.id || ''), true);
              finalMessage = it.text;
              break;
            }
          }
          finish('completed');
        } else if (st === 'interrupted') {
          finish('aborted');
        } else {
          const errObj = turn.error as { message?: string } | undefined;
          finish('failed', errObj?.message || 'Codex 轮次执行失败');
        }
      }
    };

    // A single stdout chunk can contain the turn/start reply AND the entire
    // turn. Promise continuations run only after readline emits all its lines.
    let earlyMessages: Record<string, unknown>[] | null = null;
    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    rlRef = rl;
    rl.on('error', err => finish(interrupted || this.processes.closing ? 'aborted' : 'failed', err.message));
    rl.on('line', (line) => {
      if (finished || !line.trim()) return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;
      if (!('method' in msg) && typeof msg.id === 'number') {
        const entry = pendingRpc.get(msg.id);
        if (entry) {
          clearTimeout(entry.timer);
          pendingRpc.delete(msg.id);
          if (msg.error) {
            const errObj = msg.error as { message?: string };
            entry.reject(new Error(errObj.message || JSON.stringify(msg.error)));
          } else {
            entry.resolve(msg.result);
          }
        }
        return;
      }
      if (earlyMessages) earlyMessages.push(msg);
      else handleTurnMessage(msg);
    });

    // Wait until stdout has drained before deciding a final frame was lost.
    child.on('close', (code) => {
      rl.close();
      if (!finished) {
        if (interrupted || this.processes.closing) finish('aborted');
        else finish('failed', stderrBuf.trim() || `Codex 进程异常退出 (exit ${code ?? 'unknown'})`);
      }
    });

    // Boot sequence
    (async () => {
      try {
        await call('initialize', {
          clientInfo: { name: 'agent-supervisor', title: 'Agent监管器', version: PLUGIN_VERSION },
          capabilities: { experimentalApi: false },
        });
        if (interrupted || finished || this.processes.closing) {
          finish('aborted');
          return;
        }
        send({ method: 'initialized' });

        // An old automation profile must never silently inherit broader access.
        const source = opts.inheritedPermissions;
        if (opts.permissionProfile && (opts.permissionProfile !== (readOnly ? 'read-only' : 'native') ||
            (readOnly ? opts.mode !== 'read-only' || opts.sandbox !== 'read-only' || opts.approval !== 'never'
              : !source || source.codexSandbox !== opts.sandbox || source.codexApproval !== opts.approval))) {
          throw new Error('Codex 权限与侧栏设置不符，请核对后重新派单。');
        }
        let defaults: ReturnType<typeof permissionDefaults> | undefined;
        if (opts.permissionProfile === 'native' && source &&
            (source.codexSandbox === 'inherit' || source.codexApproval === 'inherit')) {
          // The original project and its isolated worktree can load different policies.
          for (const cwd of new Set([opts.permissionCwd || opts.workdir, opts.workdir])) {
            const config = await readConfig(call, cwd).catch(() => undefined);
            if (interrupted || finished || this.processes.closing) {
              finish('aborted');
              return;
            }
            const current = permissionDefaults(config);
            assertCodexWriteDefaults(source, current, {
              mode: opts.mode, codexSandbox: opts.sandbox ?? 'inherit', codexApproval: opts.approval ?? 'inherit',
            });
            if (defaults && ((source.codexSandbox === 'inherit' && defaults.defaultSandbox !== current.defaultSandbox) ||
                (source.codexApproval === 'inherit' && defaults.defaultApproval !== current.defaultApproval))) {
              throw new Error('Codex 工作树和原项目的默认权限不一致，请在侧栏明确选择沙盒与审批策略。');
            }
            defaults = current;
          }
        }

        const threadParams: Record<string, unknown> = {
          cwd: opts.workdir,
        };
        if (sandbox) threadParams.sandbox = sandbox;
        if (approvalPolicy) threadParams.approvalPolicy = approvalPolicy;
        if (opts.model) threadParams.model = opts.model;
        if (opts.permissionProfile) {
          threadParams.approvalsReviewer = 'user';
          threadParams.config = opts.effort
            ? {...automatedThreadConfig, model_reasoning_effort:opts.effort}
            : automatedThreadConfig;
        }
        const effectiveServiceTier =
          opts.speed === 'fast' ? 'fast' : opts.speed === 'standard' ? 'default' : undefined;
        if (effectiveServiceTier) threadParams.serviceTier = effectiveServiceTier;

        if (opts.resumeSessionId) threadParams.threadId = opts.resumeSessionId;
        else threadParams.ephemeral = false;
        const threadRes = await call(opts.resumeSessionId ? 'thread/resume' : 'thread/start', threadParams) as ThreadAck;
        if (interrupted || finished || this.processes.closing) {
          finish('aborted');
          return;
        }
        if (!threadRes.thread?.id || (threadId && threadRes.thread.id !== threadId)) {
          throw new Error('Codex 未返回匹配的原生会话 ID。');
        }
        if (opts.permissionProfile) verifyAutomatedThread(opts, threadRes, defaults);
        if (readOnly && ((threadRes.sandbox && threadRes.sandbox.type !== 'readOnly') ||
            (threadRes.approvalPolicy != null && threadRes.approvalPolicy !== 'never'))) {
          throw new Error('Codex 返回的权限与只读保护不符，已阻止启动。');
        }
        const observed = threadRes.sandbox?.type;
        const approval = threadRes.approvalPolicy;
        callbacks.onPermissions?.(observed==='readOnly'?'read-only':observed==='workspaceWrite'?'workspace-write':
          observed==='dangerFullAccess'?'danger-full-access':undefined,
          approval==='never'||approval==='on-request'||approval==='untrusted'?approval:undefined);
        threadId = threadRes.thread.id;

        const turnParams: Record<string, unknown> = {
          threadId,
          input: codexInput(opts.prompt, opts.attachments),
        };
        if (opts.model) turnParams.model = opts.model;
        if (opts.effort) turnParams.effort = opts.effort;
        if (approvalPolicy) turnParams.approvalPolicy = approvalPolicy;
        if (readOnly) turnParams.sandboxPolicy = { type: 'readOnly', networkAccess: false };
        if (effectiveServiceTier) turnParams.serviceTier = effectiveServiceTier;
        const permit=opts.assertBeforePrompt?.();
        if ((permit instanceof Promise ? await permit : permit) === false ||
            interrupted || finished || this.processes.closing) {
          finish('aborted');
          return;
        }
        earlyMessages = [];
        const turnRes = (await call('turn/start', turnParams)) as { turn: { id: string } };
        if (interrupted || finished || this.processes.closing) {
          finish('aborted');
          return;
        }
        if (!turnRes.turn?.id) throw new Error('Codex 未返回轮次 ID。');
        turnId = turnRes.turn.id;
        // Explicit turn overrides take precedence over the resumed thread's defaults.
        const actualModel = opts.model || threadRes.model;
        if (actualModel) callbacks.onModel?.(actualModel, opts.effort || threadRes.reasoningEffort || undefined);
        callbacks.onSessionReady(threadId, turnId);
        const buffered = earlyMessages;
        earlyMessages = null;
        for (const msg of buffered) handleTurnMessage(msg);
      } catch (err) {
        if (interrupted || this.processes.closing) finish('aborted');
        else finish('failed', err instanceof Error ? err.message : String(err));
      }
    })();

    return {
      dispatchId: opts.dispatchId,
      steer: async (message: string, attachments?: StoredAttachment[]) => {
        if (interrupted || finished || this.processes.closing || !threadId || !turnId) {
          return { ok: false, error: '当前轮次尚未就绪或已结束' };
        }
        try {
          await call('turn/steer', {
            threadId,
            expectedTurnId: turnId,
            input: codexInput(message, attachments),
          });
          if (finished) return { ok: true };
          callbacks.onEvent({
            id: `steer-${Date.now()}`,
            ts: Date.now(),
            kind: 'steer',
            title: '插队指令已送达',
            text: clipText(message, 12_000),
            status: 'ok',
          });
          return { ok: true };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      },
      interrupt: async () => {
        if (interrupted || finished) return;
        interrupted = true;
        for (const [qid, info] of pendingQuestions.entries()) {
          if (info.kind === 'approval') {
            if (info.approvalFormat === 'legacy') {
              send({ id: info.rpcId, result: { decision: { denied: { rejection: 'Turn interrupted' } } } });
            } else {
              send({ id: info.rpcId, result: { decision: 'decline' } });
            }
          } else if (info.kind === 'permission') {
            send({ id: info.rpcId, result: { permissions: {}, scope: 'turn' } });
          } else if (info.kind === 'elicitation') {
            send({ id: info.rpcId, result: { action: 'cancel', content: null, _meta: null } });
          } else {
            send({ id: info.rpcId, error: { code: -32800, message: 'Turn interrupted' } });
          }
          callbacks.onQuestionResolved(qid);
        }
        pendingQuestions.clear();
        if (threadId && turnId && !finished) {
          try {
            await call('turn/interrupt', { threadId, turnId }, 4000);
          } catch {
            if (!finished) finish('aborted');
            return;
          }
        } else if (!finished) {
          // Cancel while booting without sending an unrelated turn/interrupt.
          finish('aborted');
          return;
        }
        if (!finished && !interruptTimer) {
          interruptTimer = setTimeout(() => {
            interruptTimer = null;
            if (!finished) finish('aborted');
          }, 1800);
        }
      },
      answerQuestion: async (questionId: string, answers: Record<string, string[]> | string) => {
        if (interrupted || finished || this.processes.closing || !child.stdin.writable) return false;
        const entry = pendingQuestions.get(questionId);
        if (!entry) return false;
        let result: Record<string, unknown>;
        if (entry.kind === 'approval') {
          const token = extractSingleAnswerToken(answers);
          const decision = normalizeCodexApprovalDecision(token);
          if (opts.permissionProfile && decision === 'acceptForSession') throw new Error('自动任务仅支持批准本次操作。');
          if (entry.approvalFormat === 'legacy') {
            result = {
              decision:
                decision === 'accept'
                  ? 'approved'
                  : decision === 'acceptForSession'
                    ? 'approved_for_session'
                    : { denied: { rejection: 'Rejected by user' } },
            };
          } else {
            result = { decision };
          }
        } else if (entry.kind === 'permission') {
          const decision = normalizeCodexPermissionDecision(extractSingleAnswerToken(answers));
          if (opts.permissionProfile && decision === 'session') throw new Error('自动任务仅支持批准本轮权限。');
          if (decision === 'decline') {
            result = { permissions: {}, scope: 'turn' };
          } else {
            const permissions: Record<string, unknown> = {};
            if (entry.requestedPermissions.network != null) {
              permissions.network = entry.requestedPermissions.network;
            }
            if (entry.requestedPermissions.fileSystem != null) {
              permissions.fileSystem = entry.requestedPermissions.fileSystem;
            }
            result = { permissions, scope: decision };
          }
        } else if (entry.kind === 'elicitation') {
          if (entry.elicitation.mode === 'url') {
            const action = normalizeElicitationAction(extractSingleAnswerToken(answers));
            result = { action, content: null, _meta: null };
          } else {
            const content: Record<string, unknown> = {};
            const assignField = (fid: string, raw: unknown) => {
              const val = coerceElicitationValue(entry.elicitation.fieldTypes[fid], raw);
              if (val !== undefined && !(typeof val === 'string' && !val.trim())) content[fid] = val;
            };
            if (typeof answers === 'string') {
              assignField(entry.fieldIds[0] || 'response', answers);
            } else {
              for (const [k, v] of Object.entries(answers)) {
                const fid = k === 'answer' && entry.fieldIds[0] ? entry.fieldIds[0] : k;
                const raw = Array.isArray(v) ? (v.length <= 1 ? v[0] : v) : v;
                assignField(fid, raw);
              }
              if (Object.keys(content).length === 0) {
                const firstVal = Object.values(answers).flat();
                if (firstVal.length && entry.fieldIds[0]) assignField(entry.fieldIds[0], firstVal[0]);
              }
            }
            const missing = entry.elicitation.requiredFieldIds.filter((fid) => !(fid in content));
            if (missing.length > 0) throw new Error(`请填写必填项：${missing.join(', ')}`);
            if (Object.keys(content).length === 0) throw new Error('请输入回复内容。');
            result = { action: 'accept', content, _meta: null };
          }
        } else {
          const payload: Record<string, { answers: string[] }> = {};
          const knownIds = entry.fieldIds.length > 0 ? entry.fieldIds : ['answer'];
          if (typeof answers === 'string') {
            for (const fid of knownIds) {
              payload[fid] = { answers: [answers] };
            }
          } else {
            for (const [k, v] of Object.entries(answers)) {
              const targetKey = k === 'answer' && knownIds[0] ? knownIds[0] : k;
              payload[targetKey] = { answers: Array.isArray(v) ? v : [String(v)] };
            }
            if (Object.keys(payload).length === 0 || knownIds.every((fid) => !payload[fid])) {
              const firstVal = Object.values(answers).flat();
              if (firstVal.length > 0 && knownIds[0]) payload[knownIds[0]] = { answers: firstVal.map(String) };
            }
          }
          result = { answers: payload };
        }
        const delivered = send({ id: entry.rpcId, result });
        if (!delivered) return false;
        if (entry.kind === 'approval' && entry.fileItemId && result.decision === 'decline') {
          const file = items.get(entry.fileItemId);
          if (file) file.status = 'declined';
        }
        pendingQuestions.delete(questionId);
        callbacks.onQuestionResolved(questionId);
        return true;
      },
    };
  }

  async compactThread(threadId: string, workdir: string): Promise<ContextUsage> {
    const { path: cliPath } = await this.detectCliAsync();
    if (!cliPath) throw new Error('未检测到本机 Codex CLI');
    const child = this.spawnAppServer(cliPath, workdir || os.homedir(), 'compact');
    const pending = new Map<number, PendingRpc>();
    let seq = 0;
    let closed = false;
    let doneSettled = false;
    let compactRequested = false;
    let compactTurnId = '';

    child.stderr.on('error', () => {});
    child.stderr.resume();

    const send = (m: Record<string, unknown>): boolean => {
      if (!closed && child.stdin.writable) {
        try {
          child.stdin.write(JSON.stringify(m) + '\n');
          return true;
        } catch {
          return false;
        }
      }
      return false;
    };
    const call = (method: string, params: Record<string, unknown>, timeoutMs = 30_000): Promise<unknown> =>
      new Promise((resolve, reject) => {
        if (closed || this.processes.closing || !child.stdin.writable) return reject(new Error('Codex 进程已关闭'));
        const id = ++seq;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`Codex ${method} 超时`));
        }, timeoutMs);
        pending.set(id, { resolve, reject, timer });
        if (!send({ id, method, params })) {
          clearTimeout(timer);
          pending.delete(id);
          reject(new Error('Codex stdin 不可写'));
        }
      });

    let latestUsage: ContextUsage = { usedTokens: 0, limitTokens: 0, percent: null, compactions: 1, updatedMs: Date.now() };
    let sawCompacted = false;
    let compactGraceTimer: NodeJS.Timeout | null = null;
    const clearCompactGrace = () => {
      if (compactGraceTimer) {
        clearTimeout(compactGraceTimer);
        compactGraceTimer = null;
      }
    };
    let resolveDone!: () => void;
    let rejectDone!: (e: Error) => void;
    const donePromise = new Promise<void>((res, rej) => {
      resolveDone = () => {
        if (doneSettled) return;
        doneSettled = true;
        clearCompactGrace();
        res();
      };
      rejectDone = (e: Error) => {
        if (doneSettled) return;
        doneSettled = true;
        clearCompactGrace();
        rej(e);
      };
    });
    // Prevent unhandledRejection if turn/completed fails before Promise.race is reached
    donePromise.catch(() => {});

    const markCompacted = () => {
      sawCompacted = true;
      if (!compactGraceTimer && !doneSettled) {
        // Brief grace so a trailing thread/tokenUsage/updated is captured before terminating the child.
        compactGraceTimer = setTimeout(() => {
          compactGraceTimer = null;
          resolveDone();
        }, 150);
        compactGraceTimer.unref?.();
      }
    };

    const abortAll = (msg: string) => {
      closed = true;
      for (const [, p] of pending) {
        clearTimeout(p.timer);
        p.reject(new Error(msg));
      }
      pending.clear();
      rejectDone(new Error(msg));
    };
    child.on('error', (err) => abortAll(`Codex 压缩进程启动失败: ${err.message}`));
    child.on('close', (code) => abortAll(`Codex 压缩进程提前退出 (exit ${code ?? 'unknown'})`));

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on('error', err => abortAll(err.message));
    rl.on('line', (line) => {
      if (!line.trim()) return;
      try {
        const msg = JSON.parse(line) as Record<string, unknown>;
        if (!('method' in msg) && typeof msg.id === 'number') {
          const p = pending.get(msg.id);
          if (p) {
            clearTimeout(p.timer);
            pending.delete(msg.id);
            if ('error' in msg && msg.error) {
              p.reject(new Error((msg.error as { message?: string }).message || 'Codex 压缩请求失败'));
            } else {
              p.resolve(msg.result);
            }
          }
          return;
        }
        const method = String(msg.method || '');
        const params = (msg.params || {}) as Record<string, unknown>;
        if (!compactRequested || params.threadId !== threadId) return;
        // thread/compact/start returns {}, so bind to the subsequent turn/started.
        const eventTurnId = String(params.turnId || (params.turn as { id?: string })?.id || '');
        if (compactTurnId && eventTurnId !== compactTurnId) return;
        if (method === 'turn/started') compactTurnId = eventTurnId;
        if (method === 'thread/tokenUsage/updated') {
          const snap = (params.tokenUsage || {}) as Record<string, unknown>;
          const last = (snap.last || {}) as Record<string, unknown>;
          const used = Number(last.totalTokens || 0);
          const limit = Number(snap.modelContextWindow || 0);
          latestUsage = {
            usedTokens: used,
            limitTokens: limit,
            percent: limit > 0 ? Math.min(100, Math.round((used / limit) * 1000) / 10) : null,
            lastOutput: Number(last.outputTokens || 0),
            lastReasoning: Number(last.reasoningOutputTokens || 0),
            cacheRead: Number(last.cachedInputTokens || 0),
            compactions: 1,
            updatedMs: Date.now(),
          };
          if (sawCompacted) resolveDone();
        } else if (method === 'thread/compacted') {
          markCompacted();
        } else if (method === 'item/completed') {
          const item = (params.item && typeof params.item === 'object' ? params.item : null) as Record<string, unknown> | null;
          if (item?.type === 'contextCompaction') markCompacted();
        } else if (method === 'turn/completed') {
          const turn = (params.turn || {}) as Record<string, unknown>;
          if (turn.status === 'completed') resolveDone();
          else rejectDone(new Error(String((turn.error as { message?: string })?.message || '压缩失败')));
        }
      } catch {
        // ignore
      }
    });

    let compactTimeout: NodeJS.Timeout | null = null;
    try {
      await call('initialize', { clientInfo: { name: 'agent-supervisor', version: PLUGIN_VERSION }, capabilities: {} });
      send({ method: 'initialized' });
      await call('thread/resume', { threadId, excludeTurns: true });
      compactRequested = true;
      await call('thread/compact/start', { threadId });
      await Promise.race([
        donePromise,
        new Promise<never>((_, rej) => {
          compactTimeout = setTimeout(() => rej(new Error('Codex 上下文压缩超时')), 120_000);
        }),
      ]);
      return latestUsage;
    } finally {
      clearCompactGrace();
      if (compactTimeout) clearTimeout(compactTimeout);
      for (const [, p] of pending) clearTimeout(p.timer);
      pending.clear();
      rl.close();
      try {
        child.stdin.end();
      } catch {
        // ignore
      }
      await this.processes.stop(child, 0, 1000);
    }
  }

  async forkThread(threadId: string, workdir: string): Promise<string> {
    return this.withRpcSession(workdir || os.homedir(), async (call) => {
      const res = (await call('thread/fork', { threadId })) as { thread?: { id?: string } };
      const id = res?.thread?.id;
      if (!id) throw new Error('Codex 未返回分叉后的会话 ID');
      return id;
    }, false, 'turn');
  }

  deleteNativeSession(threadId: string): { ok: boolean; deletedFiles: number; error?: string } {
    const sid = (threadId || '').trim();
    // Codex thread IDs are UUIDs. Reject non-UUID inputs so they can never be used for
    // substring path matching or accidental native session removal.
    if (!isValidCodexThreadId(sid)) return { ok: false, deletedFiles: 0 };
    const fail = (error: string, deletedFiles = 0) => ({ ok: false, deletedFiles, error });
    let home: string;
    let files: string[];
    try {
      home = fs.realpathSync(codexHomeDir());
      files = fs.readdirSync(home).filter(f => /^state_\d+\.sqlite$/.test(f)).sort()
        .map(f => path.join(home, f));
      if (!files.length || files.some(f => !fs.lstatSync(f).isFile())) {
        return fail('无法确认 Codex 状态库，请检查 CODEX_HOME。');
      }
    } catch {
      return fail('无法读取 Codex 状态目录。');
    }

    // A failed unlink (or a crash after COMMIT) must not lose the only reference
    // to a rollout. Bind a retry to the same home, thread and file identity.
    const journal = this.cacheDir ? path.join(this.cacheDir, 'codex-cleanup-' + sid + '.json') : '';
    const rollouts = new Map<string, string>();
    const identity = (file: string): string | undefined => {
      if (!path.isAbsolute(file) || !file.endsWith('.jsonl')) throw new Error('Invalid rollout path');
      try {
        const stat = fs.lstatSync(file, { bigint: true });
        if (!stat.isFile() || !fs.realpathSync(file).startsWith(home + path.sep)) throw new Error('Unsafe rollout path');
        return [stat.dev, stat.ino, stat.ctimeNs, stat.size].join(':');
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
    };
    try {
      if (journal && fs.existsSync(journal)) {
        const st = fs.lstatSync(journal);
        if (!st.isFile() || st.size > 256 * 1024) throw new Error();
        const pending = JSON.parse(fs.readFileSync(journal, 'utf8'));
        if (pending.home !== home || pending.sid !== sid || !Array.isArray(pending.files)) throw new Error();
        for (const [file, id] of pending.files) {
          const actual = identity(file);
          if (actual === undefined) continue;
          if (actual !== id) throw new Error();
          rollouts.set(file, id);
        }
      }
    } catch {
      return fail('待清理的 Codex 文件或目录已变化，请先核对原生会话。');
    }

    // Use one SQLite transaction across all attached databases. In particular,
    // a deferred constraint in the second DB must fail before the first commits.
    // A WAL crash or I/O failure can still require reconciliation on retry.
    let db: DatabaseSync | undefined;
    let deletedRow = false;
    try {
      db = new DatabaseSync(files[0]);
      db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
      const aliases = ['main'];
      for (let i = 1; i < files.length; i++) {
        const alias = 'state' + i;
        db.prepare('ATTACH DATABASE ? AS ' + alias).run(files[i]);
        aliases.push(alias);
      }
      db.exec('BEGIN IMMEDIATE');
      for (const schema of aliases) {
        const row = db.prepare(`SELECT rollout_path FROM ${schema}.threads WHERE id = ?`).get(sid);
        if (row?.rollout_path) {
          const file = String(row.rollout_path);
          const id = identity(file);
          if (id !== undefined) rollouts.set(file, id);
        }
        const optionalDeletes = [
          ['thread_spawn_edges', 'parent_thread_id = ? OR child_thread_id = ?', sid, sid],
          ['thread_read_receipts', 'thread_id = ?', sid],
          ['session_model_ids', 'session_id = ?', sid],
        ] as const;
        for (const [table, predicate, ...params] of optionalDeletes) {
          if (db.prepare(`SELECT 1 FROM ${schema}.sqlite_master WHERE type = 'table' AND name = ?`).get(table)) {
            db.prepare(`DELETE FROM ${schema}.${table} WHERE ${predicate}`).run(...params);
          }
        }
        const result = db.prepare(`DELETE FROM ${schema}.threads WHERE id = ?`).run(sid);
        if (result.changes) deletedRow = true;
      }
      if (journal && rollouts.size) {
        fs.mkdirSync(this.cacheDir, {recursive: true, mode: 0o700});
        const temp = journal + '.' + process.pid + '.tmp';
        fs.writeFileSync(temp, JSON.stringify({ sid, home, files: [...rollouts] }), { flag:'wx', mode:0o600 });
        fs.renameSync(temp, journal);
      }
      db.exec('COMMIT');
    } catch {
      try { db?.exec('ROLLBACK'); } catch { /* commit may already have ended */ }
      return fail('Codex 状态库或会话文件核对失败，尚未清理 rollout 文件。请核对状态后重试。');
    } finally {
      db?.close();
    }

    let deletedFiles = 0;
    try {
      for (const [file, expected] of rollouts) {
        const actual = identity(file);
        if (actual === undefined) continue;
        if (actual !== expected) throw new Error('Rollout changed');
        fs.unlinkSync(file);
        deletedFiles++;
      }
      if (journal) fs.rmSync(journal, { force: true });
    } catch {
      return fail('Codex 状态库已清理，部分会话文件尚未删除，请核对后重试。', deletedFiles);
    }
    return { ok: deletedRow || deletedFiles > 0, deletedFiles };
  }
}
