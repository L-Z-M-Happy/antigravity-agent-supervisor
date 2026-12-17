import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { execFile, execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { countPatchStats, resolveExecutable } from './workspace.js';
import { appendFileReferences, type StoredAttachment } from './attachments.js';
import {
  extractPlanUpdateFromText,
  normalizePlanSteps,
} from './plan-utils.js';
import { isValidCodexThreadId } from './validation.js';
import type {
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
  TaskMode,
  TimelineEvent,
  TokenUsage,
} from './types.js';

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
  resumeSessionId?: string;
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

function terminateChildProcess(child: ChildProcessWithoutNullStreams, graceMs = 300, termMs = 1500): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  let settled = false;
  let termTimer: NodeJS.Timeout | null = null;
  let killTimer: NodeJS.Timeout | null = null;
  const cleanup = () => {
    settled = true;
    if (termTimer) clearTimeout(termTimer);
    if (killTimer) clearTimeout(killTimer);
    termTimer = null;
    killTimer = null;
  };
  child.once('exit', cleanup);
  termTimer = setTimeout(() => {
    termTimer = null;
    if (settled || child.exitCode !== null || child.signalCode !== null) return;
    try {
      child.kill('SIGTERM');
    } catch {
      // ignore
    }
    killTimer = setTimeout(() => {
      killTimer = null;
      if (settled || child.exitCode !== null || child.signalCode !== null) return;
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }, termMs);
    killTimer.unref?.();
  }, graceMs);
  termTimer.unref?.();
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

function resolveSandboxPolicy(mode: TaskMode, requested: CodexSandbox): { sandbox?: string; approvalPolicy?: string } {
  if (mode === 'read-only') {
    return { sandbox: 'read-only' };
  }
  if (requested === 'read-only') return { sandbox: 'read-only' };
  if (requested === 'workspace-write') return { sandbox: 'workspace-write' };
  if (requested === 'danger-full-access') return { sandbox: 'danger-full-access', approvalPolicy: 'never' };
  // inherit: omit sandbox so Codex respects the user's native ~/.codex/config.toml
  return {};
}

type CodexPendingQuestion =
  | { rpcId: number | string; kind: 'approval'; fieldIds: string[]; approvalFormat: 'v2' | 'legacy' }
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
    for (const entry of entries.slice(0, 12)) {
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
  return lines.join('\n') || '- 请求额外沙盒权限';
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

const codexBridgeInstances = new Set<CodexBridge>();
let codexExitHookInstalled = false;

export class CodexBridge {
  private cachedInspect: CodexInspectResult | null = null;
  private inspectInFlight: Promise<CodexInspectResult> | null = null;
  private cachedQuota: CodexQuota | null = null;
  private quotaInFlight: Promise<void> | null = null;
  private quotaLastAttemptMs = 0;
  private quotaCwd = '';
  private lastAccountInfo: { planType?: string | null; accountType?: string | null; email?: string | null } = {};
  private cacheDir = '';
  private appServerChildren = new Set<ChildProcessWithoutNullStreams>();
  private cliPathCache: { path: string | null; version: string | null; checkedMs: number } | null = null;

  constructor(cacheDir = '') {
    this.cacheDir = cacheDir;
    this.hydrateCache();
    codexBridgeInstances.add(this);
    if (!codexExitHookInstalled) {
      codexExitHookInstalled = true;
      process.once('exit', () => {
        for (const bridge of codexBridgeInstances) bridge.killChildrenSync();
      });
    }
  }

  shutdown(): void {
    for (const child of [...this.appServerChildren]) {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
      }
    }
  }

  killChildrenSync(): void {
    for (const child of [...this.appServerChildren]) {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
    }
    this.appServerChildren.clear();
  }

  async shutdownAndWait(timeoutMs = 1000): Promise<void> {
    const live = [...this.appServerChildren].filter((c) => c.exitCode === null && c.signalCode === null);
    this.shutdown();
    if (live.length === 0) return;
    await new Promise<void>((resolve) => {
      let remaining = live.length;
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        this.killChildrenSync();
        finish();
      }, timeoutMs);
      timer.unref?.();
      for (const child of live) {
        child.once('exit', () => {
          remaining -= 1;
          if (remaining <= 0) finish();
        });
      }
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
      if (typeof parsed.fetchedAtMs !== 'number') parsed.fetchedAtMs = 0;
      this.cachedInspect = parsed;
      this.cachedQuota = parsed.quota || null;
    } catch {
      // no usable cache yet
    }
  }

  private persistCache(): void {
    const file = this.cacheFile();
    if (!file || !this.cachedInspect) return;
    try {
      fs.mkdirSync(this.cacheDir, { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.cachedInspect), 'utf8');
      fs.renameSync(tmp, file);
    } catch {
      // cache is best-effort only
    }
  }

  detectCli(force = false): { path: string | null; version: string | null } {
    if (!force && this.cliPathCache && Date.now() - this.cliPathCache.checkedMs < 30_000) {
      return { path: this.cliPathCache.path, version: this.cliPathCache.version };
    }
    const cliPath = resolveExecutable('codex', process.env.AGENT_SUPERVISOR_CODEX_PATH);
    let version: string | null = null;
    if (cliPath) {
      try {
        version = execFileSync(cliPath, ['--version'], {
          encoding: 'utf8',
          timeout: 4000,
          stdio: ['ignore', 'pipe', 'ignore'],
          windowsHide: true,
        })
          .trim()
          .split(/\r?\n/)[0];
      } catch {
        version = null;
      }
    }
    this.cliPathCache = { path: cliPath, version, checkedMs: Date.now() };
    return { path: cliPath, version };
  }

  /** Non-blocking CLI version probe for startup/snapshot hot paths. */
  async detectCliAsync(force = false): Promise<{ path: string | null; version: string | null }> {
    const now = Date.now();
    const cached = this.cliPathCache;
    if (!force && cached && now - cached.checkedMs < 30_000 && (cached.version || !cached.path)) {
      return { path: cached.path, version: cached.version };
    }
    const cliPath = resolveExecutable('codex', process.env.AGENT_SUPERVISOR_CODEX_PATH);
    if (!cliPath) {
      this.cliPathCache = { path: null, version: null, checkedMs: now };
      return { path: null, version: null };
    }
    let version = cached && cached.path === cliPath && !force ? cached.version : null;
    if (!version) {
      version = await new Promise<string | null>((resolve) => {
        execFile(
          cliPath,
          ['--version'],
          { encoding: 'utf8', timeout: 4000, windowsHide: true },
          (err, stdout) => {
            if (err || !stdout) return resolve(null);
            resolve(stdout.trim().split(/\r?\n/)[0] || null);
          },
        );
      });
    }
    this.cliPathCache = { path: cliPath, version, checkedMs: Date.now() };
    return { path: cliPath, version };
  }

  private spawnAppServer(cliPath: string, cwd: string): ChildProcessWithoutNullStreams {
    const safeCwd = cwd && fs.existsSync(cwd) ? cwd : os.homedir();
    const child = spawn(cliPath, ['app-server', '--listen', 'stdio://'], {
      cwd: safeCwd,
      env: { ...process.env },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.appServerChildren.add(child);
    child.once('exit', () => this.appServerChildren.delete(child));
    return child;
  }

  private async withRpcSession<T>(
    cwd: string,
    fn: (call: (method: string, params?: Record<string, unknown>, timeoutMs?: number) => Promise<unknown>) => Promise<T>,
    experimentalApi = false,
  ): Promise<T> {
    const { path: cliPath } = this.detectCli();
    if (!cliPath) throw new Error('未检测到本机 Codex CLI，请先安装并登录 Codex。');

    const child = this.spawnAppServer(cliPath, cwd);
    const pending = new Map<number, PendingRpc>();
    let seq = 0;
    let closed = false;

    // Drain stderr & guard against spawn/EPIPE uncaught errors
    child.stderr.resume();
    child.stdin.on('error', () => {});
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

    child.on('exit', () => {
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
        if (closed || !child.stdin.writable) return reject(new Error('Codex app-server 已退出'));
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
        clientInfo: { name: 'agent-supervisor', title: 'Agent监管器', version: '1.0.0' },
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
      terminateChildProcess(child, 300, 1500);
    }
  }

  async inspect(cwd = '', force = false): Promise<CodexInspectResult> {
    const age = this.cachedInspect ? Date.now() - this.cachedInspect.fetchedAtMs : Infinity;
    if (!force && this.cachedInspect) {
      // Stale-while-revalidate: return memory/disk cache immediately, refresh in the background only when stale.
      if (age >= 120_000 && !this.inspectInFlight) {
        const bg = this.runInspect(cwd, false).then((res) => {
          this.cachedInspect = res;
          this.persistCache();
          return res;
        }).finally(() => {
          if (this.inspectInFlight === bg) this.inspectInFlight = null;
        });
        this.inspectInFlight = bg;
      } else if (!this.cachedQuota || Date.now() - this.cachedQuota.updatedMs >= 120_000) {
        // Retry failed/expired quota refresh in the background (throttled internally).
        this.scheduleQuotaRefresh(false, cwd);
      }
      return this.cachedInspect;
    }
    if (!force && this.inspectInFlight) return this.inspectInFlight;

    const job = this.runInspect(cwd, force);
    this.inspectInFlight = job;
    try {
      const res = await job;
      this.cachedInspect = res;
      this.persistCache();
      return res;
    } finally {
      if (this.inspectInFlight === job) this.inspectInFlight = null;
    }
  }

  private applyQuota(quota: CodexQuota): void {
    this.cachedQuota = quota;
    if (this.cachedInspect) {
      this.cachedInspect = { ...this.cachedInspect, quota };
      this.persistCache();
    }
  }

  /**
   * Quota/account RPCs can take 10-20s on slow networks. Keep them completely off the
   * inspect/snapshot startup path and refresh them in a throttled background session.
   */
  private scheduleQuotaRefresh(force: boolean, cwd: string): void {
    if (cwd) this.quotaCwd = cwd;
    if (this.quotaInFlight) return;
    const now = Date.now();
    if (!force) {
      if (this.cachedQuota && now - this.cachedQuota.updatedMs < 120_000) return;
      if (now - this.quotaLastAttemptMs < 60_000) return;
    }
    this.quotaLastAttemptMs = now;
    const job = this.fetchQuota(this.quotaCwd)
      .catch(() => {})
      .finally(() => {
        if (this.quotaInFlight === job) this.quotaInFlight = null;
      });
    this.quotaInFlight = job;
  }

  private async fetchQuota(cwd: string): Promise<void> {
    const cli = await this.detectCliAsync(false);
    if (!cli.path) return;
    const safeCwd = cwd && fs.existsSync(cwd) ? cwd : os.homedir();
    try {
      const quota = await this.withRpcSession(safeCwd, async (call) => {
        // Never wait on slow account/read: rateLimits is what drives the quota UI.
        let accountRes: { account?: { type?: string; email?: string; planType?: string } } | null = null;
        let accountSettled = false;
        void (call('account/read', {}) as Promise<{ account?: { type?: string; email?: string; planType?: string } }>)
          .then((acc) => {
            accountRes = acc;
            accountSettled = true;
          })
          .catch(() => {
            accountSettled = true;
          });
        let rl: { ordinaryUsageAllowed?: boolean; rateLimits?: Record<string, unknown> } | null = null;
        try {
          rl = (await call('account/rateLimits/read', {})) as {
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
      });
      if (quota) this.applyQuota(quota);
    } catch {
      // keep last known quota; next inspect/refresh retries in background
    }
  }

  private async runInspect(cwd: string, force: boolean): Promise<CodexInspectResult> {
    const cli = await this.detectCliAsync(force);
    if (!cli.path) {
      return {
        status: { available: false, path: null, version: null, error: '未在 PATH 中找到 codex CLI' },
        models: [],
        quota: null,
        fetchedAtMs: Date.now(),
      };
    }
    // Start quota refresh immediately in parallel with model/config introspection.
    this.scheduleQuotaRefresh(force, cwd);

    const ctxWindows = readModelsCacheContextWindows();
    try {
      const result = await this.withRpcSession(cwd || os.homedir(), async (call) => {
        const modelListPromise = (async () => {
          const models: ModelDescriptor[] = [];
          let cursor: string | null = null;
          for (let pageIdx = 0; pageIdx < 16; pageIdx++) {
            const page = (await call('model/list', {
              cursor,
              limit: 100,
              includeHidden: false,
            })) as { data?: Array<Record<string, unknown>>; nextCursor?: string | null };
            for (const item of page?.data || []) {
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
                efforts: efforts.length ? efforts : ['low', 'medium', 'high'],
                defaultEffort: typeof item.defaultReasoningEffort === 'string' ? item.defaultReasoningEffort : undefined,
                contextWindow: ctxWindows.get(modelId) || (typeof item.contextWindow === 'number' ? item.contextWindow : undefined),
                isDefault: Boolean(item.isDefault),
              });
            }
            cursor = page?.nextCursor || null;
            if (!cursor) break;
          }
          return models;
        })();
        const configPromise = (
          call('config/read', {
            cwd: cwd && fs.existsSync(cwd) ? cwd : os.homedir(),
            includeLayers: false,
          }) as Promise<{ config?: Record<string, unknown> }>
        ).catch(() => ({ config: {} as Record<string, unknown> }));

        const [models, cfgRes] = await Promise.all([modelListPromise, configPromise]);
        const config: Record<string, unknown> = cfgRes?.config || {};

        const defaultModel =
          effectiveConfigSetting(config, 'model') || models.find((m) => m.isDefault)?.id || models[0]?.id || null;
        const defaultEffort = effectiveConfigSetting(config, 'model_reasoning_effort') || 'medium';
        const rawTier = effectiveConfigSetting(config, 'service_tier');
        const defaultSpeed = rawTier === 'fast' || rawTier === 'priority' ? 'fast' : 'standard';
        const defaultSandbox = effectiveConfigSetting(config, 'sandbox_mode') || 'workspace-write';
        const defaultApproval = effectiveConfigSetting(config, 'approval_policy') || 'on-request';

        return {
          status: {
            available: true,
            path: cli.path,
            version: cli.version,
            defaultModel,
            defaultEffort,
            defaultSpeed,
            defaultSandbox,
            defaultApproval,
          } satisfies ExecutorStatus,
          models,
          // Show last known quota immediately; background refresh updates it when ready.
          quota: this.cachedQuota,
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
    const { path: cliPath } = this.detectCli();
    if (!cliPath) {
      setImmediate(() => callbacks.onDone('failed', '', '未检测到本机 Codex CLI'));
      return {
        dispatchId: opts.dispatchId,
        steer: async () => ({ ok: false, error: 'Codex 不可用' }),
        interrupt: async () => {},
        answerQuestion: async () => false,
      };
    }

    const child = this.spawnAppServer(cliPath, opts.workdir);
    const pendingRpc = new Map<number, PendingRpc>();
    const pendingQuestions = new Map<string, CodexPendingQuestion>();
    const items = new Map<string, Record<string, unknown>>();
    const itemStartMs = new Map<string, number>();
    const ctxWindows = readModelsCacheContextWindows();

    let seq = 0;
    let threadId = opts.resumeSessionId || '';
    let turnId = '';
    let finalMessage = '';
    let finished = false;
    let interrupted = false;
    let compactions = 0;
    let stderrBuf = '';
    let interruptTimer: NodeJS.Timeout | null = null;
    let hasNativePlan = false;
    let lastPlanSig = '';
    let currentPlanSteps: PlanStep[] = [];

    const emitPlan = (steps: PlanStep[], isNative: boolean, explanation?: string) => {
      if (!steps.length) return;
      if (!isNative && hasNativePlan) return;
      if (isNative) hasNativePlan = true;
      const sig = JSON.stringify({ steps, explanation: explanation || '' });
      if (sig === lastPlanSig) return;
      lastPlanSig = sig;
      currentPlanSteps = steps;
      callbacks.onPlanUpdate?.(steps, explanation);
    };

    child.stdin.on('error', () => {});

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
        if (finished || !child.stdin.writable) return reject(new Error('Codex 会话已关闭'));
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
      itemStartMs.clear();
      try {
        child.stdin.end();
      } catch {
        // ignore
      }
      terminateChildProcess(child, 600, 1500);
    };

    const finish = (status: 'completed' | 'aborted' | 'failed', errMsg = '') => {
      if (finished) return;
      finished = true;
      cleanup();
      callbacks.onDone(status, finalMessage, errMsg);
    };

    child.on('error', (err) => {
      if (!finished) finish('failed', `启动 Codex 进程失败: ${err.message}`);
    });

    child.stderr.on('data', (chunk: Buffer) => {
      stderrBuf = (stderrBuf + chunk.toString('utf8')).slice(-2000);
    });

    const handleItem = (method: string, rawItem: Record<string, unknown>) => {
      const kind = String(rawItem.type || '');
      const key = String(rawItem.id || `item-${Date.now()}`);
      const merged = { ...(items.get(key) || {}), ...rawItem };
      items.set(key, merged);
      const done = method === 'item/completed';
      const ts = Date.now();
      if (!itemStartMs.has(key)) itemStartMs.set(key, ts);
      const durationMs = done ? Math.max(1, ts - (itemStartMs.get(key) || ts)) : undefined;

      if (kind === 'contextCompaction') {
        if (method === 'item/started') callbacks.onCompaction('started');
        else if (method === 'item/completed') {
          compactions += 1;
          callbacks.onCompaction('completed');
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
        const ok = done ? exitCode === 0 || exitCode === null : undefined;
        callbacks.onEvent({
          id: key,
          ts,
          kind: 'command',
          title: cmd.slice(0, 120) || '执行命令',
          command: cmd,
          output: output.slice(-8000),
          exitCode,
          status: done ? (ok ? 'ok' : 'error') : 'running',
          durationMs,
        });
        return;
      }

      if (kind === 'fileChange') {
        const changesRaw = Array.isArray(merged.changes) ? merged.changes : [];
        const diffs: DiffFile[] = [];
        for (const c of changesRaw as Array<Record<string, unknown>>) {
          const ck = (c.kind && typeof c.kind === 'object' ? c.kind : {}) as Record<string, unknown>;
          const typeStr = String(ck.type || 'update');
          let diffKind: DiffFile['kind'] = 'modified';
          if (typeStr === 'add' || typeStr === 'create') diffKind = 'added';
          else if (typeStr === 'delete' || typeStr === 'remove') diffKind = 'deleted';
          else if (typeStr === 'update' && ck.move_path) diffKind = 'renamed';
          const patch = String(c.diff || '');
          const stats = countPatchStats(patch);
          diffs.push({
            path: String(ck.move_path || c.path || ''),
            oldPath: diffKind === 'renamed' ? String(c.path || '') : undefined,
            kind: diffKind,
            additions: stats.additions,
            deletions: stats.deletions,
            patch,
            source: 'native',
          });
        }
        if (diffs.length > 0) callbacks.onDiffs(diffs);
        const committed = done && merged.status === 'completed';
        callbacks.onEvent({
          id: key,
          ts,
          kind: 'file_change',
          title: diffs.map((d) => d.path).join(', ') || '文件变更',
          changes: diffs,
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
            text: text.slice(-6000),
            status: done ? 'ok' : 'running',
            durationMs,
          });
        }
        return;
      }

      if (kind === 'plan') {
        const text = String(merged.text || '');
        if (!hasNativePlan && text) {
          const steps = extractPlanUpdateFromText(text, currentPlanSteps);
          if (steps && steps.length >= 2) emitPlan(steps, false);
        }
        return;
      }

      if (kind === 'agentMessage') {
        const text = String(merged.text || '');
        if (!hasNativePlan && text) {
          const steps = extractPlanUpdateFromText(text, currentPlanSteps);
          if (steps && steps.length >= 2) emitPlan(steps, false);
        }
        if (merged.phase === 'commentary') {
          callbacks.onEvent({
            id: key,
            ts,
            kind: 'commentary',
            title: '过程说明',
            text,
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
      { label: '本会话始终允许', value: 'acceptForSession', description: '本会话内同类操作自动放行' },
      { label: '拒绝 (Decline)', value: 'decline', description: '拒绝该操作' },
    ];

    const declineIncomingRequest = (method: string, rpcId: number | string) => {
      if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') {
        send({ id: rpcId, result: { decision: 'decline' } });
      } else if (method === 'item/permissions/requestApproval') {
        send({ id: rpcId, result: { permissions: {}, scope: 'turn' } });
      } else if (method === 'mcpServer/elicitation/request') {
        send({ id: rpcId, result: { action: 'decline', content: null, _meta: null } });
      } else if (method === 'applyPatchApproval' || method === 'execCommandApproval') {
        send({ id: rpcId, result: { decision: { denied: { rejection: 'Turn interrupted' } } } });
      } else {
        send({ id: rpcId, error: { code: -32800, message: 'Turn interrupted' } });
      }
    };

    const handleServerRequest = (method: string, params: Record<string, unknown>, rpcId: number | string) => {
      if (interrupted || finished) {
        declineIncomingRequest(method, rpcId);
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
        if (cmdText) promptLines.push(`命令：${cmdText}`);
        if (params.cwd) promptLines.push(`目录：${String(params.cwd)}`);
        if (reason) promptLines.push(`原因：${reason}`);
        pendingQuestions.set(qid, { rpcId, kind: 'approval', fieldIds: [], approvalFormat: 'v2' });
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
          const paths = Object.keys(fileChanges).slice(0, 12);
          if (paths.length) promptLines.push(`文件：${paths.join(', ')}`);
          if (params.grantRoot) promptLines.push(`授权目录：${String(params.grantRoot)}`);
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
            { label: '本会话始终允许 (session)', value: 'session', description: '本会话内允许所请求的额外权限' },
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
            allowFreeText: q.isOther !== false,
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

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    rlRef = rl;
    rl.on('line', (line) => {
      if (!line.trim()) return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return;
      }

      // Response to our outbound RPC call
      if (!('method' in msg) && typeof msg.id === 'number') {
        const entry = pendingRpc.get(msg.id);
        if (entry) {
          clearTimeout(entry.timer);
          pendingRpc.delete(msg.id);
          if ('error' in msg && msg.error) {
            const errObj = msg.error as { message?: string };
            entry.reject(new Error(errObj.message || JSON.stringify(msg.error)));
          } else {
            entry.resolve(msg.result);
          }
        }
        return;
      }

      const method = String(msg.method || '');
      const params = (msg.params && typeof msg.params === 'object' ? msg.params : {}) as Record<string, unknown>;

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
      if ('id' in msg && (typeof msg.id === 'number' || typeof msg.id === 'string')) {
        handleServerRequest(method, params, msg.id);
        return;
      }

      if (method === 'item/started' || method === 'item/updated' || method === 'item/completed') {
        if (params.item && typeof params.item === 'object') {
          handleItem(method, params.item as Record<string, unknown>);
        }
      } else if (method === 'item/commandExecution/outputDelta') {
        const itemId = String(params.itemId || '');
        const existing = items.get(itemId);
        if (existing) {
          const nextOut = (String(existing.aggregatedOutput || '') + String(params.delta || '')).slice(-8000);
          handleItem('item/updated', { ...existing, aggregatedOutput: nextOut });
        }
      } else if (method === 'item/agentMessage/delta') {
        const itemId = String(params.itemId || '');
        const existing = items.get(itemId);
        if (existing) {
          handleItem('item/updated', { ...existing, text: String(existing.text || '') + String(params.delta || '') });
        }
      } else if (method === 'item/reasoning/summaryTextDelta') {
        const itemId = String(params.itemId || `reasoning-${Date.now()}`);
        const existing = items.get(itemId) || { id: itemId, type: 'reasoning', text: '' };
        handleItem('item/updated', { ...existing, type: 'reasoning', text: String(existing.text || '') + String(params.delta || '') });
      } else if (method === 'turn/plan/updated') {
        const steps = normalizePlanSteps(params.plan);
        const explanation = typeof params.explanation === 'string' ? params.explanation : undefined;
        if (steps.length > 0) emitPlan(steps, true, explanation);
      } else if (method === 'item/plan/delta') {
        const itemId = String(params.itemId || `plan-${Date.now()}`);
        const existing = items.get(itemId) || { id: itemId, type: 'plan', text: '' };
        handleItem('item/updated', { ...existing, type: 'plan', text: String(existing.text || '') + String(params.delta || '') });
      } else if (method === 'thread/compacted') {
        compactions += 1;
        callbacks.onCompaction('completed');
      } else if (method === 'thread/tokenUsage/updated') {
        const snap = (params.tokenUsage || {}) as Record<string, unknown>;
        const last = (snap.last || {}) as Record<string, unknown>;
        const total = Number(last.totalTokens || 0);
        const effectiveModel = opts.model || this.cachedInspect?.status.defaultModel || '';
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
        const tokens: TokenUsage = {
          input: Number(last.inputTokens || 0),
          output: Number(last.outputTokens || 0),
          reasoning: Number(last.reasoningOutputTokens || 0),
          cacheRead: Number(last.cachedInputTokens || 0),
          cacheWrite: 0,
          total,
        };
        callbacks.onUsage(contextUsage, tokens);
      } else if (method === 'turn/completed') {
        const turn = (params.turn || {}) as Record<string, unknown>;
        const st = String(turn.status || 'failed');
        if (st === 'completed') {
          const turnItems = Array.isArray(turn.items) ? (turn.items as Array<Record<string, unknown>>) : [];
          for (let i = turnItems.length - 1; i >= 0; i--) {
            const it = turnItems[i];
            if (it.type === 'agentMessage' && it.phase !== 'commentary' && typeof it.text === 'string') {
              finalMessage = it.text;
              break;
            }
          }
          finish('completed');
        } else if (st === 'interrupted' || interrupted) {
          finish('aborted');
        } else {
          const errObj = turn.error as { message?: string } | undefined;
          finish('failed', errObj?.message || 'Codex 轮次执行失败');
        }
      }
    });

    child.on('exit', (code) => {
      rl.close();
      if (!finished) {
        if (interrupted) finish('aborted');
        else finish('failed', stderrBuf.trim() || `Codex 进程异常退出 (exit ${code ?? 'unknown'})`);
      }
    });

    // Boot sequence
    (async () => {
      try {
        await call('initialize', {
          clientInfo: { name: 'agent-supervisor', title: 'Agent监管器', version: '1.0.0' },
          capabilities: { experimentalApi: false },
        });
        if (interrupted || finished) {
          finish('aborted');
          return;
        }
        send({ method: 'initialized' });

        const sb = resolveSandboxPolicy(opts.mode, opts.sandbox || 'inherit');
        const threadParams: Record<string, unknown> = {
          cwd: opts.workdir,
          ephemeral: false,
        };
        if (sb.sandbox) threadParams.sandbox = sb.sandbox;
        let effectiveApproval: string | undefined;
        if (opts.approval && opts.approval !== 'inherit') {
          effectiveApproval = opts.approval;
        } else if (sb.approvalPolicy) {
          effectiveApproval = sb.approvalPolicy;
        }
        if (effectiveApproval) {
          threadParams.approvalPolicy = effectiveApproval;
        }
        if (opts.model) threadParams.model = opts.model;
        if (opts.speed === 'fast') threadParams.serviceTier = 'fast';
        else if (opts.speed === 'standard') threadParams.serviceTier = 'default';

        let threadRes: { thread: { id: string } };
        if (opts.resumeSessionId) {
          threadParams.threadId = opts.resumeSessionId;
          threadRes = (await call('thread/resume', threadParams)) as { thread: { id: string } };
        } else {
          threadRes = (await call('thread/start', threadParams)) as { thread: { id: string } };
        }
        if (interrupted || finished) {
          finish('aborted');
          return;
        }
        threadId = threadRes.thread.id;

        const turnParams: Record<string, unknown> = {
          threadId,
          input: codexInput(opts.prompt, opts.attachments),
        };
        if (opts.effort) turnParams.effort = opts.effort;
        if (effectiveApproval) turnParams.approvalPolicy = effectiveApproval;
        const turnRes = (await call('turn/start', turnParams)) as { turn: { id: string } };
        if (interrupted || finished) {
          finish('aborted');
          return;
        }
        turnId = turnRes.turn.id;
        callbacks.onSessionReady(threadId, turnId);
      } catch (err) {
        if (interrupted) finish('aborted');
        else finish('failed', err instanceof Error ? err.message : String(err));
      }
    })();

    return {
      dispatchId: opts.dispatchId,
      steer: async (message: string, attachments?: StoredAttachment[]) => {
        if (finished || !threadId || !turnId) {
          return { ok: false, error: '当前轮次尚未就绪或已结束' };
        }
        try {
          await call('turn/steer', {
            threadId,
            expectedTurnId: turnId,
            input: codexInput(message, attachments),
          });
          callbacks.onEvent({
            id: `steer-${Date.now()}`,
            ts: Date.now(),
            kind: 'steer',
            title: '插队指令已送达',
            text: message,
            status: 'ok',
          });
          return { ok: true };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      },
      interrupt: async () => {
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
            // fallback to kill
          }
        }
        if (!finished && !interruptTimer) {
          interruptTimer = setTimeout(() => {
            interruptTimer = null;
            if (!finished) finish('aborted');
          }, 1800);
        }
      },
      answerQuestion: async (questionId: string, answers: Record<string, string[]> | string) => {
        if (finished || !child.stdin.writable) return false;
        const entry = pendingQuestions.get(questionId);
        if (!entry) return false;
        let result: Record<string, unknown>;
        if (entry.kind === 'approval') {
          const token = extractSingleAnswerToken(answers);
          const decision = normalizeCodexApprovalDecision(token);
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
              for (const fid of entry.fieldIds) {
                if (!(fid in content)) {
                  const firstVal = Object.values(answers).flat();
                  if (firstVal.length) assignField(fid, firstVal[0]);
                }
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
            for (const fid of knownIds) {
              if (!payload[fid]) {
                const firstVal = Object.values(answers).flat();
                if (firstVal.length > 0) payload[fid] = { answers: firstVal.map(String) };
              }
            }
          }
          result = { answers: payload };
        }
        const delivered = send({ id: entry.rpcId, result });
        if (!delivered) return false;
        pendingQuestions.delete(questionId);
        callbacks.onQuestionResolved(questionId);
        return true;
      },
    };
  }

  async compactThread(threadId: string, workdir: string): Promise<ContextUsage> {
    const { path: cliPath } = this.detectCli();
    if (!cliPath) throw new Error('未检测到本机 Codex CLI');
    const child = this.spawnAppServer(cliPath, workdir || os.homedir());
    const pending = new Map<number, PendingRpc>();
    let seq = 0;
    let closed = false;
    let doneSettled = false;

    child.stderr.resume();
    child.stdin.on('error', () => {});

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
        if (closed || !child.stdin.writable) return reject(new Error('Codex 进程已关闭'));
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
    let resolveDone!: () => void;
    let rejectDone!: (e: Error) => void;
    const donePromise = new Promise<void>((res, rej) => {
      resolveDone = () => {
        if (doneSettled) return;
        doneSettled = true;
        res();
      };
      rejectDone = (e: Error) => {
        if (doneSettled) return;
        doneSettled = true;
        rej(e);
      };
    });
    // Prevent unhandledRejection if turn/completed fails before Promise.race is reached
    donePromise.catch(() => {});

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
    child.on('exit', (code) => abortAll(`Codex 压缩进程提前退出 (exit ${code ?? 'unknown'})`));

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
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
        if (method === 'thread/tokenUsage/updated') {
          const snap = (params.tokenUsage || {}) as Record<string, unknown>;
          const last = (snap.last || {}) as Record<string, unknown>;
          const used = Number(last.totalTokens || 0);
          const limit = Number(snap.modelContextWindow || 0);
          latestUsage = {
            usedTokens: used,
            limitTokens: limit,
            percent: limit > 0 ? Math.min(100, Math.round((used / limit) * 1000) / 10) : null,
            compactions: 1,
            updatedMs: Date.now(),
          };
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
      await call('initialize', { clientInfo: { name: 'agent-supervisor', version: '1.0.0' }, capabilities: {} });
      send({ method: 'initialized' });
      await call('thread/resume', { threadId, excludeTurns: true });
      await call('thread/compact/start', { threadId });
      await Promise.race([
        donePromise,
        new Promise<never>((_, rej) => {
          compactTimeout = setTimeout(() => rej(new Error('Codex 上下文压缩超时')), 120_000);
        }),
      ]);
      return latestUsage;
    } finally {
      if (compactTimeout) clearTimeout(compactTimeout);
      for (const [, p] of pending) clearTimeout(p.timer);
      pending.clear();
      rl.close();
      try {
        child.stdin.end();
      } catch {
        // ignore
      }
      terminateChildProcess(child, 300, 1500);
    }
  }

  async forkThread(threadId: string, workdir: string): Promise<string> {
    return this.withRpcSession(workdir || os.homedir(), async (call) => {
      const res = (await call('thread/fork', { threadId })) as { thread?: { id?: string } };
      const id = res?.thread?.id;
      if (!id) throw new Error('Codex 未返回分叉后的会话 ID');
      return id;
    });
  }

  deleteNativeSession(threadId: string): { ok: boolean; deletedFiles: number } {
    const sid = (threadId || '').trim();
    // Codex thread IDs are UUIDs. Reject non-UUID inputs so they can never be used for
    // substring path matching or accidental native session removal.
    if (!isValidCodexThreadId(sid)) return { ok: false, deletedFiles: 0 };
    const home = codexHomeDir();
    const resolvedHome = path.resolve(home);
    let deletedRow = false;
    let deletedFiles = 0;
    const rolloutPaths = new Set<string>();

    let files: string[] = [];
    try {
      files = fs
        .readdirSync(home)
        .filter((f) => /^state_\d+\.sqlite$/.test(f))
        .map((f) => path.join(home, f))
        .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
    } catch {
      files = [];
    }

    let dbHadError = false;
    for (const dbFile of files) {
      let db: DatabaseSync | null = null;
      try {
        db = new DatabaseSync(dbFile, { open: true, readOnly: false });
        db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
        db.exec('BEGIN IMMEDIATE');
        try {
          const row = db.prepare('SELECT rollout_path FROM threads WHERE id = ?').get(sid) as
            | { rollout_path?: string }
            | undefined;
          if (row?.rollout_path) rolloutPaths.add(String(row.rollout_path));
          try {
            db.prepare('DELETE FROM thread_spawn_edges WHERE parent_thread_id = ? OR child_thread_id = ?').run(sid, sid);
          } catch {
            // table may not exist on older codex builds
          }
          try {
            db.prepare('DELETE FROM thread_read_receipts WHERE thread_id = ?').run(sid);
          } catch {
            // ignore
          }
          try {
            db.prepare('DELETE FROM session_model_ids WHERE session_id = ?').run(sid);
          } catch {
            // ignore
          }
          const res = db.prepare('DELETE FROM threads WHERE id = ?').run(sid);
          db.exec('COMMIT');
          if (Number(res.changes) > 0) deletedRow = true;
        } catch (innerErr) {
          try {
            db.exec('ROLLBACK');
          } catch {
            // ignore
          }
          throw innerErr;
        }
      } catch {
        dbHadError = true;
      } finally {
        try {
          db?.close();
        } catch {
          // ignore
        }
      }
    }

    // Do NOT delete rollout .jsonl files if a state DB failed to delete the thread row (avoids dangling references)
    if (dbHadError && !deletedRow) {
      return { ok: false, deletedFiles: 0 };
    }

    // Only delete the exact rollout path recorded for this thread row in Codex's own database.
    // Never sweep directories by substring: without an exact DB row match nothing is deleted.
    const removeIfInsideCodex = (targetPath: string) => {
      if (!targetPath) return;
      const abs = path.resolve(targetPath);
      if (!abs.startsWith(resolvedHome + path.sep)) return;
      try {
        if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
          fs.rmSync(abs, { force: true });
          deletedFiles += 1;
        }
      } catch {
        // ignore
      }
    };
    if (deletedRow) {
      for (const rp of rolloutPaths) removeIfInsideCodex(rp);
    }

    return { ok: deletedRow || deletedFiles > 0, deletedFiles };
  }
}
