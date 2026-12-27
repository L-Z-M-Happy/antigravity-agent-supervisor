import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import type { ResourceMode, ResourceProcess, ResourceSnapshot } from './types.js';
import type { ProcessManager } from './process-manager.js';

interface DaemonState {
  pid?: number;
  starting: boolean;
  busy: boolean;
  idleDeadlineMs?: number;
  inspectIdleMs: number;
  workIdleMs: number;
}
interface Sample {
  parent: number;
  rss: number | null;
  pss: number | null;
  children: number[];
}

function readKiB(text: string, field: string): number | null {
  const value = new RegExp('^' + field + ':\\s+(\\d+)\\s+kB', 'm').exec(text);
  return value ? Number(value[1]) * 1024 : null;
}

// Walk descendants of known, registered roots only. No command line, paths,
// task IDs or conversation titles are sent to the panel.
function linuxSample(pid: number): Sample | null {
  const dir = '/proc/' + pid;
  try {
    const status = fs.readFileSync(dir + '/status', 'utf8');
    if (/^State:\s+[ZX]/m.test(status)) return null;
    const parent = Number(/^PPid:\s+(\d+)/m.exec(status)?.[1] || 0);
    let rss = readKiB(status, 'VmRSS');
    let pss: number | null = null;
    try {
      const rollup = fs.readFileSync(dir + '/smaps_rollup', 'utf8');
      pss = readKiB(rollup, 'Pss');
      rss = readKiB(rollup, 'Rss') ?? rss;
    } catch { /* RSS fallback on kernels without smaps_rollup. */ }
    const children: number[] = [];
    for (const tid of fs.readdirSync(dir + '/task')) {
      try {
        const ids = fs.readFileSync(dir + '/task/' + tid + '/children', 'utf8');
        if (ids.trim()) children.push(...ids.trim().split(/\s+/).map(Number));
      } catch { /* A worker thread exited. */ }
    }
    return { parent, pss, rss, children };
  } catch {
    return null;
  }
}

function fallbackSamples(): Map<number, Sample> {
  const result = new Map<number, Sample>();
  if (process.platform === 'win32') return result;
  try {
    const output = execFileSync('ps', ['-axo', 'pid=,ppid=,rss='], {
      encoding: 'utf8', timeout: 800, maxBuffer: 2 * 1024 * 1024,
    });
    for (const line of output.split('\n')) {
      const [pid, parent, rss] = line.trim().split(/\s+/).map(Number);
      if (pid && Number.isFinite(rss)) result.set(pid, { parent, rss: rss * 1024, pss: null, children: [] });
    }
    for (const [pid, sample] of result) result.get(sample.parent)?.children.push(pid);
  } catch { /* Only the current process can be measured. */ }
  return result;
}

export function sampleResources(
  mode: ResourceMode, managers: ProcessManager[], oc: DaemonState, notifierPid?: number, message?: string,
  recovered: import('./ownership.js').Worker[] = [],
): ResourceSnapshot {
  const now = Date.now();
  const processes: ResourceProcess[] = [];
  const warnings: string[] = [];
  const seen = new Set<number>();
  const fallback = process.platform === 'linux' ? null : fallbackSamples();
  const samples = new Map<number, Sample>();
  let partial = false;
  const visit = (pid: number, role: ResourceProcess['role'], kind: string, status: ResourceProcess['status'],
    parent: number, idleDeadlineMs?: number) => {
    if (pid < 1 || !Number.isSafeInteger(pid) || seen.has(pid)) return;
    if (processes.length >= 256) { partial = true; return; }
    const sample = fallback ? fallback.get(pid) : linuxSample(pid);
    if (sample && parent && sample.parent !== parent) return;
    if (!sample && pid !== process.pid) {
      try { process.kill(pid, 0); } catch { return; }
    }
    seen.add(pid);
    if (sample) samples.set(pid, sample);
    else partial = true;
    const bytes = sample?.rss ?? (pid === process.pid ? process.memoryUsage.rss() : null);
    if (bytes === null) partial = true;
    processes.push({ pid, parentPid: sample?.parent ?? parent, role, kind, status, bytes, idleDeadlineMs });
    if (status === 'stuck') warnings.push('PID ' + pid + ' 超过回收期限，仍在等待退出确认。');
    if (role !== 'server') {
      for (const child of sample?.children || []) {
        visit(child, role, role === 'notifier' ? 'notify' : 'child', role === 'notifier' ? 'busy' : status, pid, idleDeadlineMs);
      }
    }
  };
  visit(process.pid, 'server', 'server', 'resident', 0);
  if (notifierPid) visit(notifierPid, 'notifier', 'notifier', 'resident', 0);
  for (const manager of managers) {
    for (const task of manager.list()) {
      const daemon = task.pid === oc.pid && manager.role === 'opencode' && task.status === 'busy';
      const state = !daemon ? task.status : oc.starting ? 'starting' : oc.busy ? 'busy'
        : !oc.idleDeadlineMs || now > oc.idleDeadlineMs + 3000 ? 'stuck' : 'idle';
      visit(task.pid, manager.role, task.kind, state, process.pid, daemon ? oc.idleDeadlineMs : undefined);
      if (!seen.has(task.pid) && state === 'stuck') {
        warnings.push('PID ' + task.pid + ' 的子进程组或通信管道仍在等待关闭。');
        partial = true;
      }
    }
  }
  for (const worker of recovered) {
    visit(worker.pid, worker.role, worker.kind, 'stopping', 0);
    warnings.push('上次异常退出的 ' + worker.role + ' 进程组 ' + worker.pid + ' 正在核对，相关写目录暂时保留占用。');
    if (!seen.has(worker.pid)) partial = true;
  }
  const metric = processes.every(r => samples.get(r.pid)?.pss != null) ? 'pss' : 'rss';
  if (metric === 'pss') for (const p of processes) p.bytes = samples.get(p.pid)!.pss;
  return {
    mode, inspectIdleMs: oc.inspectIdleMs, workIdleMs: oc.workIdleMs, sampledAtMs: now, metric,
    processes, partial, totalBytes: processes.reduce((total, p) => total + (p.bytes ?? 0), 0), warnings, message,
  };
}
