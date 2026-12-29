import { execFileSync, spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import type { ResourceProcess } from './types.js';

type Owner = Exclude<ResourceProcess['role'], 'server'>;
type Options = { cwd?: string; env?: NodeJS.ProcessEnv; windowsHide?: boolean; stdio?: ['pipe','pipe','pipe'] };
interface OwnedProcess {
  child: ChildProcessWithoutNullStreams;
  kind: string;
  closed: Promise<void>;
  resolve: () => void;
  stoppingAt?: number;
  termAt?: number;
  killAt?: number;
  timer?: NodeJS.Timeout;
  pipeClosed: boolean;
  unregister?: () => void;
}

const managers = new Set<ProcessManager>();
const groups = process.platform !== 'win32';
process.once('exit', () => {
  for (const manager of managers) manager.killChildrenSync();
});

// A detached POSIX child starts its own session and process group. Never target
// a host group, a PID supplied by a tool, or a pre-existing CLI on this machine.
function signal(entry: OwnedProcess, sig: NodeJS.Signals): void {
  const child = entry.child;
  if (!child.pid || child.pid <= 1) return;
  if (groups) {
    try {
      process.kill(-child.pid, sig);
      return;
    } catch { /* The group can disappear between exit and close. */ }
  }
  if (child.exitCode !== null || child.signalCode !== null || entry.pipeClosed) return;
  if (!groups) {
    try {
      execFileSync('taskkill.exe', ['/PID', String(child.pid), '/T', ...(sig === 'SIGKILL' ? ['/F'] : [])],
        { windowsHide: true, timeout: 1000, stdio: 'ignore' });
      return;
    } catch { /* Already exited, or no taskkill available. */ }
  }
  try { child.kill(sig); } catch { /* close remains authoritative */ }
}

function groupAlive(child: ChildProcess): boolean {
  if (!groups || !child.pid || child.pid <= 1) return false;
  try { process.kill(-child.pid, 0); } catch { return false; }
  if (process.platform !== 'linux') return true;
  // A container's PID 1 may leave zombies visible indefinitely. Zombies hold
  // no live worker or file handles and cannot respond to further signals.
  try {
    for (const id of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(id)) continue;
      try {
        const stat = fs.readFileSync('/proc/' + id + '/stat', 'utf8');
        const [state, , group, session] = stat.slice(stat.lastIndexOf(') ') + 2).split(' ');
        if (Number(group) === child.pid && Number(session) === child.pid && state !== 'Z' && state !== 'X') return true;
      } catch { /* A process exited during the scan. */ }
    }
    return false;
  } catch {
    return true;
  }
}

/** One registry per bridge. Records survive a SIGTERM, including idle shutdown,
 * until the actual child closes and no living worker remains in its group. */
export class ProcessManager {
  private readonly owned = new Map<ChildProcess, OwnedProcess>();
  private disposed = false;

  constructor(readonly role: Owner) {}

  // A fresh verification bridge can run without access to the caller's
  // credentials, startup scripts, local project or CLI profile.
  isolatedChild?: { cwd: string; env: NodeJS.ProcessEnv };
  probeCwd?: () => string;
  beforeSpawn?: () => void;
  onSpawn?: (pid: number, kind: string) => () => void;

  get closing(): boolean { return this.disposed; }

  list(): Array<{pid: number; kind: string; status: ResourceProcess['status']}> {
    const now = performance.now();
    return [...this.owned.values()].flatMap(e => e.child.pid ? [{
      pid: e.child.pid,
      kind: e.kind,
      status: e.killAt !== undefined && now > e.killAt + 1000 ? 'stuck' :
        e.stoppingAt !== undefined ? 'stopping' : 'busy',
    }] : []);
  }

  spawn(command: string, args: string[], opts: Options, kind: string): ChildProcessWithoutNullStreams {
    if (this.closing) throw new Error('进程管理器已关闭，无法启动新任务。');
    this.beforeSpawn?.();
    const cwd = this.isolatedChild?.cwd ?? opts.cwd ?? this.probeCwd?.();
    const env = this.isolatedChild?.env ?? opts.env ?? process.env;
    const child = spawn(command, args, {
      ...opts, cwd, env: cwd ? { ...env, PWD: cwd } : env, stdio: ['pipe', 'pipe', 'pipe'], detached: groups, windowsHide: true,
    });
    let resolve!: () => void;
    const closed = new Promise<void>(done => { resolve = done; });
    const entry: OwnedProcess = { child, kind, closed, resolve, pipeClosed: false };
    this.owned.set(child, entry);
    managers.add(this);
    child.stdin.on('error', () => {}); // a peer closing stdin can race a final write
    child.once('exit', () => {
      // Descendants may keep stdout or stderr open after a wrapper exits.
      if (groupAlive(child)) void this.stop(child, 0, 500);
    });
    child.once('close', () => {
      entry.pipeClosed = true;
      if (groupAlive(child)) void this.stop(child, 0, 500);
      else this.complete(entry);
    });
    if (child.pid && this.onSpawn) {
      try { entry.unregister = this.onSpawn(child.pid, kind); }
      catch (err) {
        child.on('error', () => {});
        void this.stop(child, 0, 200);
        throw err;
      }
    }
    return child;
  }

  private complete(entry: OwnedProcess): void {
    if (!this.owned.delete(entry.child)) return;
    clearTimeout(entry.timer);
    if (!this.owned.size) managers.delete(this);
    try { entry.unregister?.(); } catch { /* Dead registrations are reconciled on startup. */ }
    entry.resolve();
  }

  private advance(entry: OwnedProcess): void {
    clearTimeout(entry.timer);
    if (!this.owned.has(entry.child)) return;
    if (entry.pipeClosed && !groupAlive(entry.child)) return this.complete(entry);
    const now = performance.now();
    let delay: number;
    if (now < entry.termAt!) {
      delay = entry.termAt! - now;
    } else if (now < entry.killAt!) {
      signal(entry, 'SIGTERM');
      delay = entry.killAt! - now;
    } else {
      signal(entry, 'SIGKILL');
      delay = now - entry.killAt! < 500 ? 35 : 500;
    }
    entry.timer = setTimeout(() => this.advance(entry), delay);
  }

  stop(child: ChildProcess, graceMs = 0, termMs = 1000): Promise<void> {
    const entry = this.owned.get(child);
    if (!entry) return Promise.resolve();
    const now = performance.now();
    const termAt = now + Math.max(0, graceMs);
    const killAt = termAt + Math.max(0, termMs);
    // Repeated requests may shorten a deadline, never postpone it.
    if (entry.termAt === undefined || termAt < entry.termAt || killAt < entry.killAt!) {
      entry.stoppingAt ??= now;
      entry.termAt = Math.min(entry.termAt ?? Infinity, termAt);
      entry.killAt = Math.min(entry.killAt ?? Infinity, killAt);
      this.advance(entry);
    }
    return entry.closed;
  }

  async shutdownAndWait(termMs = 1000): Promise<void> {
    this.disposed = true;
    await Promise.all([...this.owned.keys()].map(child => this.stop(child, 0, termMs)));
  }

  killChildrenSync(): void {
    for (const entry of this.owned.values()) signal(entry, 'SIGKILL');
  }

  async execFile(
    command: string, args: string[],
    opts: Options & { timeout: number; maxBuffer?: number }, kind: string,
  ): Promise<{ stdout: string; stderr: string }> {
    // Do not forward timeout to spawn: the registry owns the escalation timer.
    const child = this.spawn(command, args, { cwd: opts.cwd, env: opts.env }, kind);
    const entry = this.owned.get(child)!;
    const limit = opts.maxBuffer ?? 1024 * 1024;
    let error = '';
    const output = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
    const fail = (reason: string) => {
      error ||= reason;
      void this.stop(child, 0, 400);
    };
    const timer = setTimeout(() => fail('超时'), opts.timeout);
    child.once('error', err => fail((err as NodeJS.ErrnoException).code || '启动失败'));
    for (const stream of ['stdout', 'stderr'] as const) {
      let size = 0;
      child[stream].on('data', (data: Buffer) => {
        if (error) return;
        size += data.length;
        if (size > limit) fail('输出超出限制');
        else output[stream].push(data);
      });
    }
    child.stdin.end();
    await entry.closed;
    clearTimeout(timer);
    if (error || child.exitCode !== 0) {
      // Never log command arguments: a notification's body may be among them.
      throw new Error(this.role + ' ' + kind + ' ' + (error || '退出码 ' + (child.exitCode ?? child.signalCode)));
    }
    return { stdout: Buffer.concat(output.stdout).toString(), stderr: Buffer.concat(output.stderr).toString() };
  }
}
