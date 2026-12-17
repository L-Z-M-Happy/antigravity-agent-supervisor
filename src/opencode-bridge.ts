import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFile, execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { countPatchStats, resolveExecutable } from './workspace.js';
import { appendFileReferences, type StoredAttachment } from './attachments.js';
import {
  extractPlanFromToolInput,
  extractPlanUpdateFromText,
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
  onSessionReady: (sessionId: string) => void;
  onEvent: (event: TimelineEvent) => void;
  onPlanUpdate?: (steps: PlanStep[], explanation?: string) => void;
  onDiffs: (diffs: DiffFile[]) => void;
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
  model?: string; // format: providerID/modelID
  variant?: string;
  agent?: string;
  resumeSessionId?: string;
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
  const hashIdx = s.indexOf('#', idx + 1);
  const providerID = s.slice(0, idx);
  const id = hashIdx > 0 ? s.slice(idx + 1, hashIdx) : s.slice(idx + 1);
  return providerID && id ? { providerID, id } : null;
}

export interface OpenCodeCompactionHandle {
  done: Promise<ContextUsage | null>;
  cancel: () => void;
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
  const sendTerm = () => {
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
  };
  if (graceMs <= 0) sendTerm();
  else termTimer = setTimeout(sendTerm, graceMs);
  termTimer?.unref?.();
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

function readOpenCodeConfigModels(): { models: ModelDescriptor[]; plugins: Array<{ id: string; name?: string }> } {
  const models: ModelDescriptor[] = [];
  const plugins: Array<{ id: string; name?: string }> = [];
  try {
    const cfgHome = process.env.XDG_CONFIG_HOME?.trim() || path.join(os.homedir(), '.config');
    const cfgPath = path.join(cfgHome, 'opencode', 'opencode.json');
    if (!fs.existsSync(cfgPath)) return { models, plugins };
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as Record<string, unknown>;
    const rawPlugins = Array.isArray(cfg.plugins) ? cfg.plugins : [];
    for (const p of rawPlugins) {
      if (typeof p === 'string') plugins.push({ id: p, name: path.basename(p) });
      else if (p && typeof p === 'object') {
        const obj = p as Record<string, unknown>;
        const id = String(obj.id || obj.name || obj.package || '');
        if (id) plugins.push({ id, name: String(obj.name || id) });
      }
    }
    for (const bucketKey of ['providers', 'provider']) {
      const bucket = cfg[bucketKey];
      if (!bucket || typeof bucket !== 'object') continue;
      for (const [providerId, pv] of Object.entries(bucket as Record<string, unknown>)) {
        if (!pv || typeof pv !== 'object') continue;
        const pObj = pv as Record<string, unknown>;
        if (pObj.disabled === true || pObj.enabled === false) continue;
        const ms = pObj.models;
        if (!ms || typeof ms !== 'object') continue;
        for (const [modelId, mv] of Object.entries(ms as Record<string, unknown>)) {
          const mObj = (mv && typeof mv === 'object' ? mv : {}) as Record<string, unknown>;
          const variantsObj = mObj.variants;
          const efforts = Array.isArray(variantsObj)
            ? variantsObj.map((v) => String((v as Record<string, unknown>)?.id || v)).filter(Boolean)
            : variantsObj && typeof variantsObj === 'object'
              ? Object.keys(variantsObj as Record<string, unknown>)
              : [];
          const limit = (mObj.limit && typeof mObj.limit === 'object' ? mObj.limit : {}) as Record<string, unknown>;
          models.push({
            id: `${providerId}/${modelId}`,
            modelId,
            providerId,
            displayName: String(mObj.name || modelId),
            efforts,
            contextWindow: typeof limit.context === 'number' ? limit.context : undefined,
            outputLimit: typeof limit.output === 'number' ? limit.output : undefined,
          });
        }
      }
    }
  } catch {
    // ignore malformed config
  }
  return { models, plugins };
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

function opencodeDbPath(): string {
  const xdgData = process.env.XDG_DATA_HOME?.trim() || path.join(os.homedir(), '.local', 'share');
  return path.join(xdgData, 'opencode', 'opencode.db');
}

const openCodeBridgeInstances = new Set<OpenCodeBridge>();
let openCodeExitHookInstalled = false;

export class OpenCodeBridge {
  private cliPathCache: { path: string | null; version: string | null; checkedMs: number } | null = null;
  private serverProc: ChildProcessWithoutNullStreams | null = null;
  private serverPort = 0;
  private serverAuth = '';
  private serverReadyPromise: Promise<void> | null = null;
  private sseReq: http.ClientRequest | null = null;
  private sseReconnectTimer: NodeJS.Timeout | null = null;
  private sessionListeners = new Map<string, Set<ActiveSessionListener>>();
  private cachedInspect: OpenCodeInspectResult | null = null;
  private inspectInFlight: Promise<OpenCodeInspectResult> | null = null;
  private statsCache: { stats7d: OpenCodeUsageStats | null; statsToday: OpenCodeUsageStats | null; fetchedAtMs: number } | null =
    null;
  private warmedDirs = new Set<string>();
  private modelContextMap = new Map<string, number>();
  private cacheDir = '';

  constructor(cacheDir = '') {
    this.cacheDir = cacheDir;
    this.hydrateCache();
    openCodeBridgeInstances.add(this);
    if (!openCodeExitHookInstalled) {
      openCodeExitHookInstalled = true;
      // Last-resort synchronous cleanup if the process exits without gracefulExit.
      process.once('exit', () => {
        for (const bridge of openCodeBridgeInstances) bridge.killChildSync();
      });
    }
  }

  /** Synchronously SIGKILL the OpenCode server child (process-exit safety net). */
  killChildSync(): void {
    const proc = this.serverProc;
    if (proc && proc.exitCode === null && proc.signalCode === null) {
      try {
        proc.kill('SIGKILL');
      } catch {
        // ignore
      }
    }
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
      const caps = (parsed.capabilities || {}) as Partial<OpenCodeCapabilities>;
      parsed.capabilities = {
        agents: Array.isArray(caps.agents) ? caps.agents : [],
        commands: Array.isArray(caps.commands) ? caps.commands : [],
        skills: Array.isArray(caps.skills) ? caps.skills : [],
        mcps: Array.isArray(caps.mcps) ? caps.mcps : [],
        plugins: Array.isArray(caps.plugins) ? caps.plugins : [],
      };
      if (typeof parsed.fetchedAtMs !== 'number') parsed.fetchedAtMs = 0;
      this.cachedInspect = parsed;
      for (const model of parsed.models) {
        if (model.contextWindow) this.modelContextMap.set(model.id, model.contextWindow);
      }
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
    const cliPath = resolveExecutable('opencode', process.env.AGENT_SUPERVISOR_OPENCODE_PATH, [
      path.join(os.homedir(), '.opencode', 'bin', 'opencode'),
    ]);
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
    const cliPath = resolveExecutable('opencode', process.env.AGENT_SUPERVISOR_OPENCODE_PATH, [
      path.join(os.homedir(), '.opencode', 'bin', 'opencode'),
    ]);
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

  shutdown(): void {
    if (this.sseReconnectTimer) {
      clearTimeout(this.sseReconnectTimer);
      this.sseReconnectTimer = null;
    }
    const oldSse = this.sseReq;
    this.sseReq = null;
    try {
      oldSse?.destroy();
    } catch {
      // ignore
    }
    if (this.serverProc) {
      const oldProc = this.serverProc;
      this.serverProc = null;
      this.serverPort = 0;
      this.serverAuth = '';
      this.serverReadyPromise = null;
      terminateChildProcess(oldProc, 0, 1000);
    }
  }

  /** Wait for the OpenCode server child to exit so MCP shutdown never leaks a heavy orphan process. */
  async shutdownAndWait(timeoutMs = 1500): Promise<void> {
    const proc = this.serverProc;
    this.shutdown();
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        try {
          proc.kill('SIGKILL');
        } catch {
          // ignore
        }
        finish();
      }, timeoutMs);
      timer.unref?.();
      proc.once('exit', finish);
    });
  }

  private scheduleSseReconnect(delayMs: number): void {
    if (this.sseReconnectTimer) return;
    if (!this.serverProc || this.serverProc.exitCode !== null || !this.serverPort) return;
    this.sseReconnectTimer = setTimeout(() => {
      this.sseReconnectTimer = null;
      this.startSseLoop();
    }, delayMs);
  }

  private async ensureServer(): Promise<void> {
    if (this.serverProc && this.serverProc.exitCode === null && this.serverPort > 0) return;
    if (this.serverReadyPromise) return this.serverReadyPromise;

    const cli = this.detectCli();
    if (!cli.path) throw new Error('未检测到本机 OpenCode CLI，请先安装 opencode。');

    this.serverReadyPromise = new Promise<void>((resolve, reject) => {
      const proc = spawn(cli.path!, ['serve', '--hostname', '127.0.0.1', '--port', '0'], {
        cwd: os.homedir(),
        env: { ...process.env },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      this.serverProc = proc;
      let buf = '';
      let port = 0;
      let pw = '';
      let settled = false;

      // Always drain stderr so the long-lived daemon never blocks on a full 64KB pipe
      proc.stderr.resume();
      proc.stdin.on('error', () => {});

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          if (this.serverProc === proc) this.shutdown();
          else {
            try {
              proc.kill('SIGTERM');
            } catch {
              // ignore
            }
          }
          reject(new Error('启动本机 OpenCode v2 服务超时'));
        }
      }, 15_000);

      proc.on('error', (err) => {
        if (this.serverProc === proc) {
          this.serverProc = null;
          this.serverPort = 0;
          this.serverAuth = '';
          this.serverReadyPromise = null;
          this.warmedDirs.clear();
        }
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`启动 OpenCode 服务失败: ${err.message}`));
        }
      });

      const onStdout = (chunk: Buffer) => {
        if (settled) return;
        buf = (buf + chunk.toString('utf8')).slice(-16_384);
        // Require a trailing newline so chunk boundaries never truncate port or password mid-token
        const mUrl = buf.match(/listening on http:\/\/127\.0\.0\.1:(\d+)[^\r\n]*\r?\n/);
        const mPw = buf.match(/password\s+(\S+)[^\r\n]*\r?\n/);
        if (mUrl) port = Number(mUrl[1]);
        if (mPw) pw = mPw[1];
        if (port > 0 && pw && !settled) {
          settled = true;
          clearTimeout(timer);
          buf = '';
          proc.stdout.off('data', onStdout);
          proc.stdout.resume();
          this.serverPort = port;
          this.serverAuth = 'Basic ' + Buffer.from(`opencode:${pw}`).toString('base64');
          this.startSseLoop();
          resolve();
        }
      };
      proc.stdout.on('data', onStdout);

      proc.on('exit', (code) => {
        if (this.serverProc === proc) {
          this.serverProc = null;
          this.serverPort = 0;
          this.serverAuth = '';
          this.serverReadyPromise = null;
          this.warmedDirs.clear();
          // Fail any active turns listening on this crashed daemon instead of hanging forever
          for (const [, set] of this.sessionListeners) {
            for (const l of set) {
              try {
                l.onEvent({
                  type: 'session.execution.failed',
                  data: { error: `OpenCode 后台服务意外退出 (exit ${code ?? 'unknown'})` },
                });
              } catch {
                // ignore
              }
            }
          }
        }
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`OpenCode 服务异常退出 (exit ${code ?? 'unknown'})`));
        }
      });
    });

    try {
      await this.serverReadyPromise;
    } catch (err) {
      this.serverReadyPromise = null;
      throw err;
    }
  }

  private startSseLoop(): void {
    if (!this.serverPort || !this.serverAuth || !this.serverProc || this.serverProc.exitCode !== null) return;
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
    message: string,
    delivery: 'steer' | 'queue',
    attachments: StoredAttachment[] = [],
  ): Promise<unknown> {
    const text = appendFileReferences(message, attachments.filter(({ kind }) => kind === 'file'));
    const files = attachments
      .filter(({ kind }) => kind !== 'file')
      .map(({ name, path }) => ({ name, uri: pathToFileURL(path).href }));
    return this.apiRequest('POST', `/api/session/${encodeURIComponent(sessionId)}/prompt`, {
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
      if (!this.serverPort) return reject(new Error('OpenCode 服务未就绪'));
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
          timeout: timeoutMs,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            const code = res.statusCode ?? 0;
            if (code >= 400) {
              return settleReject(new Error(`OpenCode API ${method} ${apiPath} HTTP ${code}: ${text.slice(0, 300)}`));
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
      req.on('timeout', () => {
        req.destroy(new Error(`OpenCode API ${method} ${apiPath} 超时`));
      });
      req.on('error', (err) => settleReject(err));
      if (payload !== undefined) req.write(payload);
      req.end();
    });
  }

  private markWarmed(dir: string): void {
    if (this.warmedDirs.size >= 120) {
      const oldest = this.warmedDirs.values().next().value as string | undefined;
      if (oldest) this.warmedDirs.delete(oldest);
    }
    this.warmedDirs.add(dir);
  }

  private async warmLocation(dir: string): Promise<void> {
    const safeDir = dir && fs.existsSync(dir) ? dir : os.homedir();
    if (this.warmedDirs.has(safeDir)) return;
    const q = new URLSearchParams({ 'location[directory]': safeDir }).toString();
    try {
      const first = (await this.apiRequest<{ data?: unknown[] }>('GET', `/api/model?${q}`))?.data;
      if (Array.isArray(first) && first.length > 0) {
        // Models are already loaded for this location; mark warm immediately instead of sleeping 1.5s.
        this.markWarmed(safeDir);
        return;
      }
      for (let i = 0; i < 6; i++) {
        await new Promise((r) => setTimeout(r, 300));
        const res = (await this.apiRequest<{ data?: unknown[] }>('GET', `/api/model?${q}`))?.data;
        if (Array.isArray(res) && res.length > 0) {
          this.markWarmed(safeDir);
          return;
        }
      }
    } catch {
      // ignore warmup errors
    }
  }

  private async fetchStatsCli(days: number, full: boolean): Promise<OpenCodeUsageStats | null> {
    const cli = this.detectCli();
    if (!cli.path) return null;
    return new Promise((resolve) => {
      const args = ['stats', '--days', String(days), '--cost', '--json'];
      if (full) args.push('--models', '--tools');
      execFile(cli.path!, args, { encoding: 'utf8', timeout: 10_000, windowsHide: true }, (err, stdout) => {
        if (err || !stdout) return resolve(null);
        try {
          resolve(parseStatsPayload(JSON.parse(stdout) as Record<string, unknown>));
        } catch {
          resolve(null);
        }
      });
    });
  }

  private statsInFlight = false;

  private refreshStatsBackground(force = false): void {
    if (this.statsInFlight) return;
    if (!force && this.statsCache && Date.now() - this.statsCache.fetchedAtMs < 180_000) return;
    this.statsInFlight = true;
    void Promise.all([this.fetchStatsCli(7, true), this.fetchStatsCli(0, false)])
      .then(([stats7d, statsToday]) => {
        this.statsCache = { stats7d, statsToday, fetchedAtMs: Date.now() };
        if (this.cachedInspect) {
          this.cachedInspect = { ...this.cachedInspect, stats7d, statsToday };
          this.persistCache();
        }
      })
      .finally(() => {
        this.statsInFlight = false;
      });
  }

  async inspect(cwd = '', force = false): Promise<OpenCodeInspectResult> {
    const age = this.cachedInspect ? Date.now() - this.cachedInspect.fetchedAtMs : Infinity;
    if (!force && this.cachedInspect) {
      if (age >= 120_000 && !this.inspectInFlight) {
        const bg = this.runInspect(cwd, false).then((res) => {
          this.cachedInspect = res;
          this.persistCache();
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
      this.persistCache();
      return res;
    } finally {
      if (this.inspectInFlight === job) this.inspectInFlight = null;
    }
  }

  private async runInspect(cwd: string, force: boolean): Promise<OpenCodeInspectResult> {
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

    try {
      await this.ensureServer();
      await this.warmLocation(safeDir);

      const [modelsRes, defaultModelRes, agentsRes, commandsRes, skillsRes, mcpRes, pluginsRes, usageLimitsRes] =
        await Promise.all([
          this.apiRequest<{ data?: Array<Record<string, unknown>> }>('GET', `/api/model?${q}`).catch(() => ({ data: [] })),
          this.apiRequest<{ data?: Record<string, unknown> | null }>('GET', `/api/model/default?${q}`).catch(() => ({
            data: null,
          })),
          this.apiRequest<{ data?: Array<Record<string, unknown>> }>('GET', `/api/agent?${q}`).catch(() => ({ data: [] })),
          this.apiRequest<{ data?: Array<Record<string, unknown>> }>('GET', `/api/command?${q}`).catch(() => ({
            data: [],
          })),
          this.apiRequest<{ data?: Array<Record<string, unknown>> }>('GET', `/api/skill?${q}`).catch(() => ({ data: [] })),
          this.apiRequest<{ data?: Array<Record<string, unknown>> }>('GET', `/api/mcp?${q}`).catch(() => ({ data: [] })),
          this.apiRequest<{ data?: Array<Record<string, unknown>> }>('GET', `/api/plugin?${q}`).catch(() => ({ data: [] })),
          this.apiRequest<{ data?: Record<string, unknown> | null }>('GET', `/api/experimental/usage/limits?${q}`).catch(
            () => ({ data: null }),
          ),
        ]);

      const defaultModelObj = defaultModelRes?.data;
      const defaultFullId =
        defaultModelObj && defaultModelObj.providerID && defaultModelObj.id
          ? `${defaultModelObj.providerID}/${defaultModelObj.id}`
          : null;

      const byId = new Map<string, ModelDescriptor>();
      for (const m of modelsRes?.data || []) {
        const providerId = String(m.providerID || '');
        const modelId = String(m.id || m.modelID || '');
        if (!providerId || !modelId) continue;
        const fullId = `${providerId}/${modelId}`;
        const variantsRaw = Array.isArray(m.variants) ? (m.variants as Array<Record<string, unknown>>) : [];
        const efforts = variantsRaw.map((v) => String(v.id || '')).filter(Boolean);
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

      // Merge user custom providers from opencode.json (without secrets) so all configured models show up
      const cfgExtra = readOpenCodeConfigModels();
      for (const m of cfgExtra.models) {
        if (!byId.has(m.id)) {
          if (m.contextWindow) {
            if (this.modelContextMap.size >= 2000) {
              const oldest = this.modelContextMap.keys().next().value as string | undefined;
              if (oldest) this.modelContextMap.delete(oldest);
            }
            this.modelContextMap.set(m.id, m.contextWindow);
          }
          byId.set(m.id, m);
        }
      }

      const agents = (agentsRes?.data || [])
        .filter((a) => !a.hidden && a.id !== 'compaction' && a.id !== 'title' && a.id !== 'summary')
        .map((a) => ({
          id: String(a.id || a.name || ''),
          name: String(a.name || a.id || ''),
          mode: typeof a.mode === 'string' ? a.mode : undefined,
          description: typeof a.description === 'string' ? a.description : undefined,
        }))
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

      const pluginsFromApi = (pluginsRes?.data || [])
        .map((p) => ({
          id: String(p.id || p.name || ''),
          name: typeof p.name === 'string' ? p.name : undefined,
        }))
        .filter((p) => p.id);
      const plugins = pluginsFromApi.length > 0 ? pluginsFromApi : cfgExtra.plugins;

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
          defaultModel: defaultFullId,
          defaultAgent: agents.find((a) => a.id === 'build')?.id || agents[0]?.id || 'build',
        },
        models: Array.from(byId.values()),
        capabilities: { agents, commands, skills, mcps, plugins },
        quota,
        stats7d: this.statsCache?.stats7d || null,
        statsToday: this.statsCache?.statsToday || null,
        fetchedAtMs: Date.now(),
      };
    } catch (err) {
      return {
        status: {
          available: true,
          path: cli.path,
          version: cli.version,
          error: err instanceof Error ? err.message : String(err),
        },
        models: readOpenCodeConfigModels().models,
        capabilities: emptyCaps,
        quota: readCachedOpenCodeQuota(),
        stats7d: this.statsCache?.stats7d || null,
        statsToday: this.statsCache?.statsToday || null,
        fetchedAtMs: Date.now(),
      };
    }
  }

  async getSessionDiff(sessionId: string): Promise<DiffFile[]> {
    if (!sessionId) return [];
    try {
      await this.ensureServer();
      const res = await this.apiRequest<{ data?: Array<Record<string, unknown>> }>(
        'GET',
        `/api/session/${encodeURIComponent(sessionId)}/diff?context=3`,
      );
      return (res?.data || []).map((d) => {
        const st = String(d.status || 'modified');
        const kind: DiffFile['kind'] = st === 'added' ? 'added' : st === 'deleted' ? 'deleted' : 'modified';
        const patch = String(d.patch || '');
        const fallbackCounts = countPatchStats(patch);
        return {
          path: String(d.file || ''),
          kind,
          additions: typeof d.additions === 'number' ? d.additions : fallbackCounts.additions,
          deletions: typeof d.deletions === 'number' ? d.deletions : fallbackCounts.deletions,
          patch,
          truncated: Boolean(d.more),
          source: 'native' as const,
        };
      });
    } catch {
      return [];
    }
  }

  async getSessionContextUsage(sessionId: string): Promise<ContextUsage | null> {
    if (!sessionId) return null;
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
    }
  }

  async compactSession(sessionId: string): Promise<void> {
    await this.ensureServer();
    await this.apiRequest('POST', `/api/session/${encodeURIComponent(sessionId)}/compact`, { delivery: 'steer' });
  }

  /**
   * Start a manual compaction and track its real lifecycle from OpenCode:
   * - subscribes to SSE events BEFORE posting so early started/failed events are never missed;
   * - falls back to polling context usage + the latest compaction message so missed SSE still settles;
   * - resolves once OpenCode reports ended, rejects with the real error on failed/timeout.
   */
  async startCompaction(
    sessionId: string,
    opts: { onStarted?: () => void; timeoutMs?: number } = {},
  ): Promise<OpenCodeCompactionHandle> {
    await this.ensureServer();
    const baselineUsage = await this.getSessionContextUsage(sessionId).catch(() => null);
    const baselineCompactions = baselineUsage?.compactions ?? 0;
    let baselineMessageId = '';
    try {
      const res = await this.apiRequest<{ data?: Array<Record<string, unknown>> }>(
        'GET',
        `/api/session/${encodeURIComponent(sessionId)}/message?type=compaction&limit=1&order=desc`,
        undefined,
        4000,
      );
      const first = Array.isArray(res?.data) ? res.data[0] : null;
      if (first && String(first.type || '') === 'compaction') baselineMessageId = String(first.id || '');
    } catch {
      // Baseline lookup is only a fallback optimization.
    }

    let settled = false;
    let resolveDone!: (usage: ContextUsage | null) => void;
    let rejectDone!: (err: Error) => void;
    const done = new Promise<ContextUsage | null>((res, rej) => {
      resolveDone = res;
      rejectDone = rej;
    });
    void done.catch(() => {});

    let timeoutTimer: NodeJS.Timeout | null = null;
    let pollTimer: NodeJS.Timeout | null = null;
    let pollInFlight = false;
    let sawStarted = false;
    let listener: ActiveSessionListener | null = null;

    const cleanup = () => {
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
      void this.getSessionContextUsage(sessionId)
        .catch(() => null)
        .then((usage) => settleOk(usage));
    };

    listener = {
      dispatchId: `compact-${Date.now().toString(36)}`,
      sessionId,
      onEvent: (evt) => {
        const type = String(evt.type || '');
        const data = (evt.data && typeof evt.data === 'object' ? evt.data : {}) as Record<string, unknown>;
        if (data.sessionID && String(data.sessionID) !== sessionId) return;
        if (type === 'session.compaction.started') {
          notifyStarted();
        } else if (type === 'session.compaction.ended') {
          refreshAndSettle();
        } else if (type === 'session.compaction.failed') {
          settleErr(new Error(extractOpenCodeError(data.error, 'OpenCode 上下文压缩失败')));
        } else if (type === 'session.execution.failed') {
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
          const usage = await this.getSessionContextUsage(sessionId).catch(() => null);
          if (usage && usage.compactions > baselineCompactions) {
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

    try {
      await this.apiRequest('POST', `/api/session/${encodeURIComponent(sessionId)}/compact`, { delivery: 'steer' });
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      settleErr(error);
      throw error;
    }

    return {
      done,
      cancel: () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolveDone(null);
      },
    };
  }

  async forkSession(sessionId: string): Promise<string> {
    await this.ensureServer();
    const res = await this.apiRequest<{ data?: { id?: string } }>(
      'POST',
      `/api/session/${encodeURIComponent(sessionId)}/fork`,
      {},
    );
    const id = res?.data?.id;
    if (!id) throw new Error('OpenCode 未返回分叉后的会话 ID');
    return id;
  }

  async runSlashCommand(sessionId: string, name: string, text = ''): Promise<void> {
    await this.ensureServer();
    await this.apiRequest('POST', `/api/session/${encodeURIComponent(sessionId)}/command`, {
      name: name.replace(/^\//, ''),
      text,
      delivery: 'steer',
    });
  }

  async revertSession(sessionId: string, action: 'stage' | 'commit' | 'clear', messageId?: string): Promise<void> {
    await this.ensureServer();
    const base = `/api/session/${encodeURIComponent(sessionId)}/revert`;
    if (action === 'clear') {
      await this.apiRequest('DELETE', base);
    } else if (action === 'commit') {
      await this.apiRequest('POST', `${base}/commit`, {});
    } else {
      let targetMsg = messageId;
      if (!targetMsg) {
        const msgs = await this.apiRequest<{ data?: Array<Record<string, unknown>> }>(
          'GET',
          `/api/session/${encodeURIComponent(sessionId)}/message`,
        );
        const userMsg = [...(msgs?.data || [])].reverse().find((m) => m.type === 'user');
        targetMsg = userMsg ? String(userMsg.id) : undefined;
      }
      if (!targetMsg) throw new Error('找不到可回滚的 OpenCode 消息节点');
      await this.apiRequest('POST', `${base}/stage`, { messageID: targetMsg, files: true });
    }
  }

  startTurn(opts: OpenCodeTurnOptions, callbacks: OpenCodeTurnCallbacks): ActiveOpenCodeTurn {
    let sessionId = opts.resumeSessionId || '';
    let finished = false;
    let interrupted = false;
    let textBuf = '';
    let needsTextBreak = false;
    let reasoningBuf = '';
    let reasoningId = `oc-r-${Date.now()}`;
    let reasoningStartMs = 0;
    const toolMap = new Map<string, TimelineEvent>();
    const toolStartMs = new Map<string, number>();
    const openPermissions = new Map<string, string>(); // questionId -> permissionID
    const openForms = new Map<string, { formId: string; fieldIds: string[] }>(); // questionId -> form meta
    let listener: ActiveSessionListener | null = null;
    let pollTimer: NodeJS.Timeout | null = null;
    let interruptTimer: NodeJS.Timeout | null = null;
    let pollInFlight = false;
    let consecutivePollErrors = 0;
    let consecutiveReconcileErrors = 0;
    let promptSentMs = 0;
    let prevTimeIdle = 0;
    let priorLastAssistantId = '';
    let sawBusySincePrompt = false;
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

    const detach = () => {
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      if (interruptTimer) {
        clearTimeout(interruptTimer);
        interruptTimer = null;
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
          { label: '始终允许 (always)', value: 'always', description: '后续同类操作自动批准' },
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
        const fid = String(f.id || f.key || f.name || `field_${idx + 1}`);
        const optsRaw = Array.isArray(f.options) ? (f.options as Array<Record<string, unknown>>) : [];
        return {
          id: fid,
          label: String(f.label || f.title || fid),
          prompt: String(f.description || f.prompt || f.label || ''),
          options: optsRaw.map((o) => ({
            label: String(o.label || o.value || o),
            value: String(o.value || o.label || o),
            description: typeof o.description === 'string' ? o.description : undefined,
          })),
          allowFreeText: true,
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
      openForms.set(qid, { formId, fieldIds: fields.map((f) => f.id) });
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
        allowFreeText: true,
        nativeRequestId: formId,
      });
    };

    const reconcilePendingQuestions = async (targetSessionId: string): Promise<boolean> => {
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
        if (!Array.isArray(permRes?.data) || !Array.isArray(formRes?.data)) return false;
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
      const perms = Array.from(openPermissions.values());
      const forms = Array.from(openForms.values());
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

    const finish = async (status: 'completed' | 'aborted' | 'failed', errMsg = '') => {
      if (finished) return;
      finished = true;
      detach();
      if (openPermissions.size > 0 || openForms.size > 0) {
        await cleanupPendingOnDaemon(status === 'aborted' ? 'Interrupted by user' : 'Task finished', 1500);
      }
      if (sessionId) {
        try {
          const [diffs, ctx] = await Promise.all([
            this.getSessionDiff(sessionId),
            this.getSessionContextUsage(sessionId),
          ]);
          if (diffs.length > 0) callbacks.onDiffs(diffs);
          if (ctx) {
            callbacks.onUsage(ctx, {
              input: ctx.usedTokens,
              output: ctx.lastOutput || 0,
              reasoning: ctx.lastReasoning || 0,
              cacheRead: ctx.cacheRead || 0,
              cacheWrite: ctx.cacheWrite || 0,
              total: ctx.usedTokens,
            });
          }
          if (!textBuf && status === 'completed') {
            const msgs = await this.apiRequest<{ data?: Array<Record<string, unknown>> }>(
              'GET',
              `/api/session/${encodeURIComponent(sessionId)}/message`,
            );
            const lastAssistant = [...(msgs?.data || [])].reverse().find((m) => m.type === 'assistant');
            const lastId = lastAssistant ? String(lastAssistant.id || '') : '';
            const lastTs = Number(lastAssistant?.timeCreated || lastAssistant?.time_created || 0);
            const isFreshMsg =
              Boolean(lastAssistant) &&
              (!priorLastAssistantId || lastId !== priorLastAssistantId) &&
              (!lastTs || lastTs >= promptSentMs - 2000);
            if (isFreshMsg && lastAssistant && Array.isArray(lastAssistant.content)) {
              const parts = (lastAssistant.content as Array<Record<string, unknown>>)
                .filter((p) => p.type === 'text' && typeof p.text === 'string')
                .map((p) => String(p.text));
              if (parts.length > 0) {
                textBuf = parts.join('\n');
                if (!hasNativePlan && textBuf) {
                  const steps = extractPlanUpdateFromText(textBuf, currentPlanSteps);
                  if (steps && steps.length >= 2) emitPlan(steps, false);
                }
              }
            }
          }
        } catch {
          // ignore post-finish fetch errors
        }
      }
      toolMap.clear();
      toolStartMs.clear();
      openPermissions.clear();
      openForms.clear();
      callbacks.onDone(status, textBuf, errMsg);
    };

    const handleEvent = (evt: Record<string, unknown>) => {
      if (finished) return;
      const type = String(evt.type || '');
      const data = (evt.data && typeof evt.data === 'object' ? evt.data : {}) as Record<string, unknown>;
      const ts = Date.now();

      if (type === 'session.text.delta') {
        const delta = String(data.delta || data.text || '');
        if (delta) {
          if (needsTextBreak && textBuf && !textBuf.endsWith('\n') && !delta.startsWith('\n')) {
            textBuf += '\n\n';
          }
          needsTextBreak = false;
          textBuf += delta;
          callbacks.onTextDelta(textBuf);
          if (!hasNativePlan && textBuf) {
            const steps = extractPlanUpdateFromText(textBuf, currentPlanSteps);
            if (steps && steps.length >= 2) emitPlan(steps, false);
          }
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
          if (reasoningBuf.length > 8000) reasoningBuf = reasoningBuf.slice(-8000);
          callbacks.onEvent({
            id: reasoningId,
            ts,
            kind: 'reasoning',
            title: '思考过程',
            text: reasoningBuf.slice(-6000),
            status: 'running',
          });
        }
      } else if (type === 'session.reasoning.ended') {
        if (reasoningBuf) {
          callbacks.onEvent({
            id: reasoningId,
            ts,
            kind: 'reasoning',
            title: '思考过程',
            text: reasoningBuf.slice(-6000),
            status: 'ok',
            durationMs: reasoningStartMs ? Math.max(1, ts - reasoningStartMs) : undefined,
          });
        }
        reasoningStartMs = 0;
      } else if (type === 'session.tool.called' || type === 'session.tool.input.ended') {
        if (textBuf) needsTextBreak = true;
        const callId = String(data.callID || data.callId || data.id || `tool-${ts}`);
        const rawName = String(data.tool || data.toolName || data.name || '').trim();
        const inputObj = data.input && typeof data.input === 'object' ? (data.input as Record<string, unknown>) : null;
        const inputStr = data.input ? (typeof data.input === 'string' ? data.input : JSON.stringify(data.input)) : '';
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
          title: isShell ? displayCmd.slice(0, 140) || name : `${name}${inputStr ? `: ${inputStr.slice(0, 110)}` : ''}`,
          command: isShell ? displayCmd : `${name}(${inputStr.slice(0, 240)})`,
          status: 'running',
        };
        toolMap.set(callId, ev);
        if (toolMap.size > 180) {
          for (const oldKey of Array.from(toolMap.keys()).slice(0, toolMap.size - 120)) toolMap.delete(oldKey);
        }
        callbacks.onEvent(ev);
        const extractedPlan = extractPlanFromToolInput(rawName || name, data.input);
        if (extractedPlan) emitPlan(extractedPlan.steps, extractedPlan.isNative);
      } else if (type === 'session.tool.progress') {
        const callId = String(data.callID || data.callId || '');
        const existing = toolMap.get(callId);
        if (existing) {
          const out = String(data.output || data.delta || data.message || '');
          existing.output = ((existing.output || '') + out).slice(-8000);
          callbacks.onEvent({ ...existing, ts });
        }
      } else if (type === 'session.tool.success' || type === 'session.tool.failed') {
        if (textBuf) needsTextBreak = true;
        const callId = String(data.callID || data.callId || data.id || `tool-${ts}`);
        const startedAt = toolStartMs.get(callId) || ts;
        const durationMs = Math.max(1, ts - startedAt);
        const existing = toolMap.get(callId) || {
          id: callId,
          ts,
          kind: 'tool' as const,
          title: String(data.tool || data.name || 'tool'),
        };
        const output =
          typeof data.output === 'string'
            ? data.output
            : data.error
              ? String(typeof data.error === 'string' ? data.error : JSON.stringify(data.error))
              : '';
        existing.status = type === 'session.tool.success' ? 'ok' : 'error';
        existing.durationMs = durationMs;
        if (output) existing.output = output.slice(-8000);
        callbacks.onEvent({ ...existing, ts });
        const rawToolName = String(data.tool || data.toolName || data.name || '');
        if (data.input !== undefined) {
          const extractedPlan = extractPlanFromToolInput(rawToolName, data.input);
          if (extractedPlan) emitPlan(extractedPlan.steps, extractedPlan.isNative);
        }
        // Refresh native diffs right after a file-editing tool succeeds
        const toolName = String(data.tool || existing.title || '').toLowerCase();
        if (
          type === 'session.tool.success' &&
          (toolName.includes('edit') || toolName.includes('write') || toolName.includes('patch') || toolName.includes('shell'))
        ) {
          void this.getSessionDiff(sessionId)
            .then((d) => {
              if (!finished && d.length > 0) callbacks.onDiffs(d);
            })
            .catch(() => {});
        }
      } else if (type === 'session.usage.updated') {
        const tok = (data.tokens && typeof data.tokens === 'object' ? data.tokens : {}) as Record<string, unknown>;
        const cache = (tok.cache && typeof tok.cache === 'object' ? tok.cache : {}) as Record<string, unknown>;
        const tokenUsage: TokenUsage = {
          input: Number(tok.input || 0),
          output: Number(tok.output || 0),
          reasoning: Number(tok.reasoning || 0),
          cacheRead: Number(cache.read || 0),
          cacheWrite: Number(cache.write || 0),
          total: Number(tok.input || 0) + Number(tok.output || 0) + Number(tok.reasoning || 0) + Number(cache.read || 0),
          costUsd: typeof data.cost === 'number' ? data.cost : undefined,
        };
        void this.getSessionContextUsage(sessionId)
          .then((ctx) => {
            if (!finished) callbacks.onUsage(ctx, tokenUsage);
          })
          .catch(() => {});
      } else if (type === 'session.compaction.started') {
        callbacks.onCompaction('started');
        callbacks.onEvent({ id: `oc-cmp-${ts}`, ts, kind: 'compaction', title: 'OpenCode 正在压缩上下文...', status: 'running' });
      } else if (type === 'session.compaction.ended') {
        callbacks.onCompaction('completed');
        callbacks.onEvent({ id: `oc-cmp-${ts}`, ts, kind: 'compaction', title: 'OpenCode 上下文压缩完成', status: 'ok' });
        void this.getSessionContextUsage(sessionId)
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
        const reqId = String(data.id || '');
        const qid = `oc-perm-${reqId}`;
        if (openPermissions.delete(qid)) callbacks.onQuestionResolved(qid);
      } else if (type === 'form.created') {
        const form = (data.form && typeof data.form === 'object' ? data.form : data) as Record<string, unknown>;
        emitFormQuestion(form);
      } else if (type === 'form.replied' || type === 'form.cancelled') {
        const formId = String(data.formID || data.id || '');
        const qid = `oc-form-${formId}`;
        if (openForms.delete(qid)) callbacks.onQuestionResolved(qid);
      } else if (type === 'session.execution.started' || type === 'session.busy') {
        sawBusySincePrompt = true;
      } else if (type === 'session.execution.succeeded') {
        void finish('completed');
      } else if (type === 'session.execution.interrupted') {
        void finish('aborted');
      } else if (type === 'session.execution.failed') {
        const errText =
          typeof data.error === 'string'
            ? data.error
            : data.error && typeof data.error === 'object'
              ? String((data.error as Record<string, unknown>).message || JSON.stringify(data.error))
              : 'OpenCode 执行失败';
        void finish('failed', errText);
      }
    };

    (async () => {
      try {
        await this.ensureServer();
        if (finished || interrupted) {
          void finish('aborted');
          return;
        }
        await this.warmLocation(opts.workdir);
        if (finished || interrupted) {
          void finish('aborted');
          return;
        }

        // Resolve model & variant: even when model follows CLI default, honor user's chosen thinking variant!
        let parsedModel = opts.model ? parseModelString(opts.model) : null;
        if (!parsedModel && opts.variant) {
          let fallbackDefault = this.cachedInspect?.status.defaultModel || '';
          if (!fallbackDefault) {
            try {
              const q = new URLSearchParams({ 'location[directory]': opts.workdir }).toString();
              const defRes = await this.apiRequest<{ data?: { providerID?: string; id?: string } | null }>(
                'GET',
                `/api/model/default?${q}`,
              );
              if (defRes?.data?.providerID && defRes.data.id) {
                fallbackDefault = `${defRes.data.providerID}/${defRes.data.id}`;
              }
            } catch {
              // ignore
            }
          }
          if (fallbackDefault) parsedModel = parseModelString(fallbackDefault);
        }
        if (finished || interrupted) {
          void finish('aborted');
          return;
        }
        const modelRef = parsedModel
          ? {
              providerID: parsedModel.providerID,
              id: parsedModel.id,
              ...(opts.variant ? { variant: opts.variant } : {}),
            }
          : undefined;

        // Enforce read-only agent when mode === 'read-only'
        let effectiveAgent = opts.agent || '';
        let effectivePrompt = opts.prompt;
        if (opts.mode === 'read-only') {
          const availableAgents = this.cachedInspect?.capabilities.agents.map((a) => a.id) || [];
          const readonlyAgents = new Set(['plan', 'explore', 'review', 'ask']);
          if (!readonlyAgents.has(effectiveAgent.toLowerCase())) {
            if (availableAgents.includes('plan')) effectiveAgent = 'plan';
            else if (availableAgents.includes('explore')) effectiveAgent = 'explore';
            else effectiveAgent = 'plan';
          }
          effectivePrompt = `[只读审查模式：严禁修改、新建或删除任何文件，仅允许只读分析与检查]\n\n${opts.prompt}`;
        }

        if (!sessionId) {
          const created = await this.apiRequest<{ data?: { id?: string } }>('POST', '/api/session', {
            title: opts.title.slice(0, 120),
            location: { directory: opts.workdir },
            ...(effectiveAgent ? { agent: effectiveAgent } : {}),
            ...(modelRef ? { model: modelRef } : {}),
          });
          sessionId = String(created?.data?.id || '');
          if (!sessionId) throw new Error('OpenCode 未返回会话 ID');
        } else {
          // Capture previous idle timestamp & last assistant message ID so resumed turns never reuse prior-turn state
          try {
            const [prev, prevMsgs] = await Promise.all([
              this.apiRequest<{ data?: Record<string, unknown> }>('GET', `/api/session/${encodeURIComponent(sessionId)}`),
              this.apiRequest<{ data?: Array<Record<string, unknown>> }>(
                'GET',
                `/api/session/${encodeURIComponent(sessionId)}/message`,
              ).catch(() => ({ data: [] })),
            ]);
            const ps = prev?.data;
            if (ps) {
              prevTimeIdle = Number(ps.timeIdle || (ps.time as Record<string, unknown>)?.idle || 0);
            }
            const lastA = [...(prevMsgs?.data || [])].reverse().find((m) => m.type === 'assistant');
            if (lastA?.id) priorLastAssistantId = String(lastA.id);
          } catch {
            prevTimeIdle = 0;
          }
          if (finished || interrupted) {
            void finish('aborted');
            return;
          }
          if (modelRef) {
            await this.apiRequest('POST', `/api/session/${encodeURIComponent(sessionId)}/model`, { model: modelRef });
          }
          if (effectiveAgent) {
            await this.apiRequest('POST', `/api/session/${encodeURIComponent(sessionId)}/agent`, { agent: effectiveAgent });
          }
        }

        if (finished || interrupted) {
          void finish('aborted');
          return;
        }

        // Attach SSE listener BEFORE posting prompt so no early events are missed
        listener = { dispatchId: opts.dispatchId, sessionId, onEvent: handleEvent };
        let set = this.sessionListeners.get(sessionId);
        if (!set) {
          set = new Set();
          this.sessionListeners.set(sessionId, set);
        }
        set.add(listener);
        callbacks.onSessionReady(sessionId);

        promptSentMs = Date.now();
        await this.sendPrompt(sessionId, effectivePrompt, 'steer', opts.attachments);
        if (finished || interrupted) {
          void finish('aborted');
          return;
        }

        // Safety fallback poll every 3s: reconciles pending permissions/forms against the daemon API
        // (so missed SSE replies never strand a turn in running forever) and finishes on fresh idle.
        pollTimer = setInterval(async () => {
          if (finished || !sessionId || pollInFlight) return;
          pollInFlight = true;
          try {
            const sRes = await this.apiRequest<{ data?: Record<string, unknown> }>(
              'GET',
              `/api/session/${encodeURIComponent(sessionId)}`,
            );
            consecutivePollErrors = 0;
            // Reconcile pending permissions/forms on every poll so missed SSE ask/reply events
            // can never strand a turn (or hide an approval) forever.
            const reconciled = await reconcilePendingQuestions(sessionId);
            if (finished) return;
            if (reconciled) consecutiveReconcileErrors = 0;
            else consecutiveReconcileErrors += 1;
            const s = sRes?.data;
            if (!s) return;
            const timeIdle = Number(s.timeIdle || (s.time as Record<string, unknown>)?.idle || 0);
            const timeBusy = Number(s.timeBusy || (s.time as Record<string, unknown>)?.busy || 0);
            const outcome = String(s.idleOutcome || s.idle_outcome || '');
            if (timeBusy >= promptSentMs - 1000 && timeBusy > prevTimeIdle) {
              sawBusySincePrompt = true;
            }
            const isFreshIdle =
              timeIdle > 0 &&
              timeIdle >= timeBusy &&
              (timeIdle > Math.max(prevTimeIdle, promptSentMs - 500) || (sawBusySincePrompt && timeIdle > prevTimeIdle));
            if (isFreshIdle) {
              const noLocalPending = openPermissions.size === 0 && openForms.size === 0;
              if (noLocalPending || (!reconciled && consecutiveReconcileErrors >= 3)) {
                if (!noLocalPending) {
                  openPermissions.clear();
                  openForms.clear();
                }
                if (interrupted || outcome === 'interrupted') void finish('aborted');
                else if (outcome === 'failed') void finish('failed', 'OpenCode 执行未成功');
                else void finish('completed');
              }
            }
          } catch (err) {
            consecutivePollErrors += 1;
            if (consecutivePollErrors >= 5 && (!this.serverProc || this.serverProc.exitCode !== null)) {
              void finish('failed', err instanceof Error ? err.message : 'OpenCode 服务连接断开');
            }
          } finally {
            pollInFlight = false;
          }
        }, 3000);
      } catch (err) {
        if (interrupted) void finish('aborted');
        else void finish('failed', err instanceof Error ? err.message : String(err));
      }
    })();

    return {
      dispatchId: opts.dispatchId,
      get sessionId() {
        return sessionId;
      },
      steer: async (message: string, delivery: 'steer' | 'queue' = 'steer', attachments?: StoredAttachment[]) => {
        if (finished || !sessionId) return { ok: false, error: '当前 OpenCode 会话未就绪或已结束' };
        try {
          await this.sendPrompt(sessionId, message, delivery, attachments);
          callbacks.onEvent({
            id: `oc-steer-${Date.now()}`,
            ts: Date.now(),
            kind: 'steer',
            title: delivery === 'queue' ? '已加入排队指令' : '插队指令已送达',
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
        if (sessionId && !finished) {
          // Reject pending permissions / cancel pending forms first so the daemon session cannot stay blocked.
          await cleanupPendingOnDaemon('Interrupted by user', 3000);
          try {
            await this.apiRequest('POST', `/api/session/${encodeURIComponent(sessionId)}/interrupt`, {});
          } catch {
            // ignore
          }
        }
        if (!finished && !interruptTimer) {
          interruptTimer = setTimeout(() => {
            interruptTimer = null;
            if (!finished) void finish('aborted');
          }, 1500);
        }
      },
      answerQuestion: async (questionId: string, answers: Record<string, string[]> | string) => {
        if (!sessionId) return false;
        const permId = openPermissions.get(questionId);
        if (permId) {
          const decision = normalizePermissionDecision(extractSingleDecision(answers));
          await this.apiRequest(
            'POST',
            `/api/session/${encodeURIComponent(sessionId)}/permission/${encodeURIComponent(permId)}/reply`,
            { decision },
          );
          openPermissions.delete(questionId);
          callbacks.onQuestionResolved(questionId);
          return true;
        }
        const formEntry = openForms.get(questionId);
        if (formEntry) {
          const answerObj: Record<string, unknown> = {};
          const knownIds = formEntry.fieldIds.length > 0 ? formEntry.fieldIds : ['value'];
          if (typeof answers === 'string') {
            for (const fid of knownIds) answerObj[fid] = answers;
          } else {
            for (const [k, v] of Object.entries(answers)) {
              const targetKey = k === 'answer' && knownIds[0] ? knownIds[0] : k;
              answerObj[targetKey] = Array.isArray(v) ? (v.length === 1 ? v[0] : v) : v;
            }
            for (const fid of knownIds) {
              if (!(fid in answerObj)) {
                const firstVal = Object.values(answers).flat();
                if (firstVal.length > 0) answerObj[fid] = firstVal.length === 1 ? firstVal[0] : firstVal;
              }
            }
          }
          if (Object.keys(answerObj).length === 0 || Object.values(answerObj).every((v) => v === '' || v == null)) {
            throw new Error('请填写回答内容。');
          }
          await this.apiRequest(
            'POST',
            `/api/session/${encodeURIComponent(sessionId)}/form/${encodeURIComponent(formEntry.formId)}/reply`,
            { answer: answerObj },
          );
          openForms.delete(questionId);
          callbacks.onQuestionResolved(questionId);
          return true;
        }
        return false;
      },
    };
  }

  async deleteNativeSession(sessionId: string): Promise<{ ok: boolean }> {
    const sid = (sessionId || '').trim();
    if (!sid || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/.test(sid)) return { ok: false };
    let apiDeleted = false;
    try {
      await this.ensureServer();
      await this.apiRequest('DELETE', `/api/session/${encodeURIComponent(sid)}`);
      apiDeleted = true;
    } catch {
      // Fallback to direct SQLite cleanup below if API is unreachable or returned 404
    }

    // Avoid unnecessary SQLite write contention when the live OpenCode daemon already deleted it
    if (apiDeleted) return { ok: true };

    const dbPath = opencodeDbPath();
    if (fs.existsSync(dbPath)) {
      let db: DatabaseSync | null = null;
      try {
        db = new DatabaseSync(dbPath, { open: true, readOnly: false });
        db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
        db.exec('BEGIN IMMEDIATE');
        try {
          const treeRows = db
            .prepare(
              `WITH RECURSIVE sub(id) AS (
                 SELECT id FROM session_v2 WHERE id = ?
                 UNION ALL
                 SELECT s.id FROM session_v2 s JOIN sub ON s.parent_id = sub.id
               )
               SELECT id FROM sub`,
            )
            .all(sid) as Array<{ id?: string }>;
          const ids = treeRows.map((r) => String(r.id || '')).filter(Boolean);
          for (const id of ids.reverse()) {
            try {
              db.prepare('DELETE FROM event_sequence WHERE aggregate_id = ?').run(id);
            } catch {
              // ignore optional table
            }
            try {
              db.prepare('DELETE FROM job WHERE aggregate_id = ?').run(id);
            } catch {
              // ignore optional table
            }
            const res = db.prepare('DELETE FROM session_v2 WHERE id = ?').run(id);
            if (Number(res.changes) > 0) apiDeleted = true;
          }
          db.exec('COMMIT');
        } catch (err) {
          try {
            db.exec('ROLLBACK');
          } catch {
            // ignore
          }
          throw err;
        }
      } catch {
        // ignore if locked or missing
      } finally {
        try {
          db?.close();
        } catch {
          // ignore
        }
      }
    }

    return { ok: apiDeleted };
  }
}
