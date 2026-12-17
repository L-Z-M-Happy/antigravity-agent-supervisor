import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { countPatchStats, resolveExecutable } from './workspace.js';
import {
  extractPlanUpdateFromText,
  normalizePlanSteps,
  stripSupervisorPromptPrefix,
} from './plan-utils.js';
import type {
  CodexApproval,
  CodexQuota,
  CodexSandbox,
  CodexSpeed,
  ContextUsage,
  DiffFile,
  DispatchRecord,
  ExecutorStatus,
  ModelDescriptor,
  PendingQuestion,
  PlanStep,
  QuestionField,
  QuotaWindow,
  SessionTurnMessage,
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
  steer: (message: string) => Promise<{ ok: boolean; error?: string }>;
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

function codexHomeDir(): string {
  return process.env.CODEX_HOME?.trim() || path.join(os.homedir(), '.codex');
}

function readModelsCacheContextWindows(): Map<string, number> {
  const map = new Map<string, number>();
  try {
    const cachePath = path.join(codexHomeDir(), 'models_cache.json');
    if (!fs.existsSync(cachePath)) return map;
    const raw = JSON.parse(fs.readFileSync(cachePath, 'utf8')) as {
      models?: Array<{ slug?: string; model?: string; context_window?: number }>;
    };
    for (const m of raw.models || []) {
      const slug = m.slug || m.model;
      if (slug && typeof m.context_window === 'number' && m.context_window > 0) {
        map.set(slug, m.context_window);
      }
    }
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

export class CodexBridge {
  private cachedInspect: CodexInspectResult | null = null;
  private inspectInFlight: Promise<CodexInspectResult> | null = null;
  private cliPathCache: { path: string | null; version: string | null; checkedMs: number } | null = null;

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

  private spawnAppServer(cliPath: string, cwd: string): ChildProcessWithoutNullStreams {
    const safeCwd = cwd && fs.existsSync(cwd) ? cwd : os.homedir();
    return spawn(cliPath, ['app-server', '--listen', 'stdio://'], {
      cwd: safeCwd,
      env: { ...process.env },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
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
      setTimeout(() => {
        try {
          if (child.exitCode === null) child.kill('SIGTERM');
        } catch {
          // ignore
        }
      }, 300);
    }
  }

  async inspect(cwd = '', force = false): Promise<CodexInspectResult> {
    const age = this.cachedInspect ? Date.now() - this.cachedInspect.fetchedAtMs : Infinity;
    if (!force && this.cachedInspect) {
      // Stale-while-revalidate: never block UI polls once warm
      if (age >= 120_000 && !this.inspectInFlight) {
        const bg = this.runInspect(cwd, false).then((res) => {
          this.cachedInspect = res;
          return res;
        }).finally(() => {
          if (this.inspectInFlight === bg) this.inspectInFlight = null;
        });
        this.inspectInFlight = bg;
      }
      return this.cachedInspect;
    }
    if (!force && this.inspectInFlight) return this.inspectInFlight;

    const job = this.runInspect(cwd, force);
    this.inspectInFlight = job;
    try {
      const res = await job;
      this.cachedInspect = res;
      return res;
    } finally {
      if (this.inspectInFlight === job) this.inspectInFlight = null;
    }
  }

  private async runInspect(cwd: string, force: boolean): Promise<CodexInspectResult> {
    const cli = this.detectCli(force);
    if (!cli.path) {
      return {
        status: { available: false, path: null, version: null, error: '未在 PATH 中找到 codex CLI' },
        models: [],
        quota: null,
        fetchedAtMs: Date.now(),
      };
    }

    const ctxWindows = readModelsCacheContextWindows();
    try {
      const result = await this.withRpcSession(cwd || os.homedir(), async (call) => {
        let config: Record<string, unknown> = {};
        try {
          const cfgRes = (await call('config/read', {
            cwd: cwd && fs.existsSync(cwd) ? cwd : os.homedir(),
            includeLayers: false,
          })) as { config?: Record<string, unknown> };
          config = cfgRes?.config || {};
        } catch {
          // older CLI fallback
        }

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

        let accountInfo: { planType?: string | null; accountType?: string | null; email?: string | null } = {};
        try {
          const acc = (await call('account/read', {})) as {
            account?: { type?: string; email?: string; planType?: string };
          };
          if (acc?.account) {
            accountInfo = {
              planType: acc.account.planType || null,
              accountType: acc.account.type || null,
              email: acc.account.email || null,
            };
          }
        } catch {
          // ignore
        }

        let quota: CodexQuota | null = null;
        try {
          const rl = (await call('account/rateLimits/read', {})) as {
            ordinaryUsageAllowed?: boolean;
            rateLimits?: Record<string, unknown>;
          };
          const limits = rl?.rateLimits;
          if (limits && typeof limits === 'object') {
            const primary = parseRpcWindow(limits.primary as Record<string, unknown>, 'primary', '5h');
            const secondary = parseRpcWindow(limits.secondary as Record<string, unknown>, 'secondary', '7d');
            if (primary || secondary) {
              quota = {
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
                source: 'rpc',
              };
            }
          }
        } catch {
          // fallback below
        }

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
          quota,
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
        quota: null,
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
    const pendingQuestions = new Map<
      string,
      { rpcId: number | string; kind: 'approval' | 'user_input'; fieldIds: string[] }
    >();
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
      try {
        child.stdin.end();
      } catch {
        // ignore
      }
      setTimeout(() => {
        try {
          if (child.exitCode === null) child.kill('SIGTERM');
        } catch {
          // ignore
        }
      }, 600);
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

    const handleServerRequest = (method: string, params: Record<string, unknown>, rpcId: number | string) => {
      if (interrupted || finished) {
        if (method.includes('Approval')) {
          send({ id: rpcId, result: { decision: 'decline' } });
        } else {
          send({ id: rpcId, error: { code: -32800, message: 'Turn interrupted' } });
        }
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
        pendingQuestions.set(qid, { rpcId, kind: 'approval', fieldIds: [] });
        callbacks.onQuestion({
          questionId: qid,
          kind: 'approval',
          title: isCmd ? 'Codex 命令审批' : 'Codex 文件修改审批',
          prompt: promptLines.join('\n'),
          details: { ...itemDetails, ...params },
          options: [
            { label: '允许本次 (Accept)', value: 'accept', description: '仅允许当前操作' },
            { label: '本会话始终允许', value: 'acceptForSession', description: '本会话内同类操作自动放行' },
            { label: '拒绝 (Decline)', value: 'decline', description: '拒绝该操作' },
          ],
          allowFreeText: false,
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

      send({ id: rpcId, error: { code: -32601, message: `Unsupported server request: ${method}` } });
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
        if (opts.approval && opts.approval !== 'inherit') {
          threadParams.approvalPolicy = opts.approval;
        } else if (sb.approvalPolicy) {
          threadParams.approvalPolicy = sb.approvalPolicy;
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
          input: [{ type: 'text', text: opts.prompt, text_elements: [] }],
        };
        if (opts.effort) turnParams.effort = opts.effort;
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
      steer: async (message: string) => {
        if (finished || !threadId || !turnId) {
          return { ok: false, error: '当前轮次尚未就绪或已结束' };
        }
        try {
          await call('turn/steer', {
            threadId,
            expectedTurnId: turnId,
            input: [{ type: 'text', text: message, text_elements: [] }],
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
          if (info.kind === 'approval') send({ id: info.rpcId, result: { decision: 'decline' } });
          else send({ id: info.rpcId, error: { code: -32800, message: 'Turn interrupted' } });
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
        pendingQuestions.delete(questionId);
        let delivered = false;
        if (entry.kind === 'approval') {
          let decision = 'accept';
          const raw = typeof answers === 'string' ? answers : Object.values(answers).flat()[0] || '';
          const low = raw.toLowerCase();
          if (low.includes('decline') || low.includes('reject') || raw.includes('拒绝')) decision = 'decline';
          else if (low.includes('session') || raw.includes('始终')) decision = 'acceptForSession';
          delivered = send({ id: entry.rpcId, result: { decision } });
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
          delivered = send({ id: entry.rpcId, result: { answers: payload } });
        }
        if (!delivered) return false;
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
      setTimeout(() => {
        try {
          if (child.exitCode === null) child.kill('SIGTERM');
        } catch {
          // ignore
        }
      }, 300);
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
    if (!sid) return { ok: false, deletedFiles: 0 };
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

    // Safely remove rollout .jsonl files strictly inside ~/.codex/
    const removeIfInsideCodex = (targetPath: string) => {
      if (!targetPath) return;
      const abs = path.resolve(targetPath);
      if (!abs.startsWith(resolvedHome + path.sep)) return;
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
        try {
          fs.rmSync(abs, { force: true });
          deletedFiles += 1;
        } catch {
          // ignore
        }
      }
    };
    for (const rp of rolloutPaths) removeIfInsideCodex(rp);

    // Also sweep sessions/ and archived_sessions/ for any rollout file containing threadId
    const walkAndSweep = (dir: string, depth = 0) => {
      if (depth > 5 || !fs.existsSync(dir)) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walkAndSweep(full, depth + 1);
        else if (e.isFile() && e.name.endsWith('.jsonl') && e.name.includes(sid)) {
          removeIfInsideCodex(full);
        }
      }
    };
    walkAndSweep(path.join(home, 'sessions'));
    walkAndSweep(path.join(home, 'archived_sessions'));

    return { ok: deletedRow || deletedFiles > 0, deletedFiles };
  }

  clearAllNativeSessions(excludeIds: Set<string> = new Set()): { deletedThreads: number; deletedFiles: number } {
    const home = codexHomeDir();
    const resolvedHome = path.resolve(home);
    let deletedThreads = 0;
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

    for (const dbFile of files) {
      let db: DatabaseSync | null = null;
      try {
        db = new DatabaseSync(dbFile, { open: true, readOnly: false });
        db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
        const rows = db.prepare('SELECT id, rollout_path FROM threads').all() as Array<{
          id?: string;
          rollout_path?: string;
        }>;
        for (const r of rows) {
          const id = String(r.id || '');
          if (!id || excludeIds.has(id)) continue;
          if (r.rollout_path) rolloutPaths.add(String(r.rollout_path));
          try {
            db.prepare('DELETE FROM thread_spawn_edges WHERE parent_thread_id = ? OR child_thread_id = ?').run(id, id);
          } catch {
            // ignore
          }
          try {
            db.prepare('DELETE FROM thread_read_receipts WHERE thread_id = ?').run(id);
          } catch {
            // ignore
          }
          try {
            db.prepare('DELETE FROM session_model_ids WHERE session_id = ?').run(id);
          } catch {
            // ignore
          }
          const res = db.prepare('DELETE FROM threads WHERE id = ?').run(id);
          deletedThreads += Number(res.changes || 0);
        }
      } catch {
        // ignore
      } finally {
        try {
          db?.close();
        } catch {
          // ignore
        }
      }
    }

    const removeIfInside = (targetPath: string) => {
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
    for (const rp of rolloutPaths) removeIfInside(rp);

    const sweepDir = (dir: string, depth = 0) => {
      if (depth > 5 || !fs.existsSync(dir)) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) sweepDir(full, depth + 1);
        else if (e.isFile() && e.name.endsWith('.jsonl')) {
          const skip = [...excludeIds].some((id) => id && e.name.includes(id));
          if (!skip) removeIfInside(full);
        }
      }
    };
    sweepDir(path.join(home, 'sessions'));
    sweepDir(path.join(home, 'archived_sessions'));

    if (excludeIds.size === 0) {
      const historyFile = path.join(home, 'history.jsonl');
      if (fs.existsSync(historyFile)) {
        try {
          fs.writeFileSync(historyFile, '', 'utf8');
        } catch {
          // ignore
        }
      }
    }

    return { deletedThreads, deletedFiles };
  }

  readExternalSessionHistory(threadId: string, limit = 40): SessionTurnMessage[] {
    const sid = (threadId || '').trim();
    if (!sid) return [];
    const home = codexHomeDir();
    let rolloutPath = '';
    try {
      const files = fs
        .readdirSync(home)
        .filter((f) => /^state_\d+\.sqlite$/.test(f))
        .map((f) => path.join(home, f))
        .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
      for (const dbFile of files) {
        let db: DatabaseSync | null = null;
        try {
          db = new DatabaseSync(dbFile, { open: true, readOnly: true });
          db.exec('PRAGMA busy_timeout = 5000;');
          const row = db.prepare('SELECT rollout_path FROM threads WHERE id = ?').get(sid) as
            | { rollout_path?: string }
            | undefined;
          if (row?.rollout_path && fs.existsSync(row.rollout_path)) {
            rolloutPath = String(row.rollout_path);
            break;
          }
        } catch {
          // try next sqlite
        } finally {
          try {
            db?.close();
          } catch {
            // ignore
          }
        }
      }
    } catch {
      return [];
    }
    if (!rolloutPath || !fs.existsSync(rolloutPath)) return [];

    const messages: SessionTurnMessage[] = [];
    try {
      const raw = fs.readFileSync(rolloutPath, 'utf8');
      for (const line of raw.split('\n')) {
        if (!line.trim()) continue;
        let obj: Record<string, unknown>;
        try {
          obj = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }
        const payload = (obj.payload && typeof obj.payload === 'object' ? obj.payload : obj) as Record<string, unknown>;
        const tsVal = typeof obj.timestamp === 'string' ? Date.parse(obj.timestamp) : undefined;
        // Codex rollout format: event_msg (user_message / agent_message) or response_item (message)
        if (obj.type === 'event_msg') {
          if (payload.type === 'user_message' && typeof payload.message === 'string' && payload.message.trim()) {
            const cleanUser = stripSupervisorPromptPrefix(payload.message.trim());
            if (cleanUser) messages.push({ role: 'user', text: cleanUser, ts: Number.isFinite(tsVal) ? tsVal : undefined });
          } else if (payload.type === 'agent_message' && typeof payload.message === 'string' && payload.message.trim()) {
            messages.push({ role: 'assistant', text: payload.message.trim(), ts: Number.isFinite(tsVal) ? tsVal : undefined });
          }
        } else if (obj.type === 'response_item' && payload.type === 'message') {
          const role = payload.role === 'user' ? 'user' : payload.role === 'assistant' ? 'assistant' : null;
          if (!role) continue;
          const content = Array.isArray(payload.content) ? (payload.content as Array<Record<string, unknown>>) : [];
          let text = content
            .filter((c) => typeof c.text === 'string' && (c.type === 'input_text' || c.type === 'output_text' || c.type === 'text'))
            .map((c) => String(c.text))
            .join('\n')
            .trim();
          if (role === 'user') text = stripSupervisorPromptPrefix(text);
          // Skip system/environment boilerplate blocks injected as user_instructions
          if (!text || text.startsWith('<environment_context>') || text.startsWith('# AGENTS.md')) continue;
          // Avoid duplicate when both event_msg and response_item exist
          const prev = messages[messages.length - 1];
          if (prev && prev.role === role && prev.text === text) continue;
          messages.push({ role, text, ts: Number.isFinite(tsVal) ? tsVal : undefined });
        }
      }
    } catch {
      return [];
    }
    return messages.slice(-limit);
  }

  listExternalSessions(limit = 20, excludeNativeIds: Set<string> = new Set()): DispatchRecord[] {
    const home = codexHomeDir();
    let files: string[] = [];
    try {
      files = fs
        .readdirSync(home)
        .filter((f) => /^state_\d+\.sqlite$/.test(f))
        .map((f) => path.join(home, f))
        .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
    } catch {
      return [];
    }
    for (const dbFile of files) {
      let db: DatabaseSync | null = null;
      try {
        db = new DatabaseSync(dbFile, { open: true, readOnly: true });
        db.exec('PRAGMA busy_timeout = 5000;');
        let rows: Array<Record<string, unknown>> = [];
        try {
          rows = db
            .prepare(
              `SELECT id, title, cwd, model, updated_at, created_at FROM threads
               WHERE id IS NOT NULL AND (archived IS NULL OR archived = 0)
               ORDER BY updated_at DESC LIMIT ?`,
            )
            .all(limit + excludeNativeIds.size) as Array<Record<string, unknown>>;
        } catch {
          rows = db
            .prepare(
              `SELECT id, title, cwd, model, updated_at, created_at FROM threads
               WHERE id IS NOT NULL ORDER BY updated_at DESC LIMIT ?`,
            )
            .all(limit + excludeNativeIds.size) as Array<Record<string, unknown>>;
        }
        const out: DispatchRecord[] = [];
        for (const r of rows) {
          const sid = String(r.id || '');
          if (!sid || excludeNativeIds.has(sid)) continue;
          const updatedMs = Number(r.updated_at || 0);
          const createdMs = Number(r.created_at || updatedMs);
          out.push({
            dispatchId: `ext-cx-${sid}`,
            conversationId: '',
            parentDispatchId: '',
            executor: 'codex',
            status: 'completed',
            mode: 'write',
            prompt: String(r.title || '外部 Codex 会话'),
            title: String(r.title || sid.slice(0, 12)),
            sourceCwd: String(r.cwd || ''),
            workdir: String(r.cwd || ''),
            workspaceKind: 'in-place',
            workspaceModeRequested: '',
            baseCommit: '',
            model: String(r.model || ''),
            effort: '',
            codexSpeed: 'inherit',
            codexSandbox: 'inherit',
            codexApproval: 'inherit',
            opencodeAgent: '',
            nativeSessionId: sid,
            nativeTurnId: '',
            events: [],
            diffs: [],
            contextUsage: null,
            tokens: null,
            finalMessage: '（本机 Codex 外部会话 — 可直接选中后在底部输入框续跑或查看工作区 Diff）',
            error: '',
            compactingState: 'idle',
            compactingError: '',
            createdMs: createdMs > 1e12 ? createdMs : createdMs * 1000,
            startedMs: createdMs > 1e12 ? createdMs : createdMs * 1000,
            endedMs: updatedMs > 1e12 ? updatedMs : updatedMs * 1000,
            updatedMs: updatedMs > 1e12 ? updatedMs : updatedMs * 1000,
            revision: 1,
            external: true,
          });
          if (out.length >= limit) break;
        }
        return out;
      } catch {
        continue;
      } finally {
        try {
          db?.close();
        } catch {
          // ignore
        }
      }
    }
    return [];
  }
}
