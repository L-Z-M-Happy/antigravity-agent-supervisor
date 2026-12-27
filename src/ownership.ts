import fs from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';

// A PID alone must never authorize a signal after a restart. /proc start times
// are relative to boot, so include the boot identity as well.
const boot = (() => {
  try { return fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(); }
  catch { return ''; }
})();

function identity(pid: number) {
  if (!boot) return;
  try {
    const stat = fs.readFileSync('/proc/' + pid + '/stat', 'utf8');
    const fields = stat.slice(stat.lastIndexOf(') ') + 2).split(' ');
    if (!/^\d+$/.test(fields[19])) return;
    return { birth: boot + '/' + fields[19], group: Number(fields[2]), session: Number(fields[3]),
      live: fields[0] !== 'Z' && fields[0] !== 'X' };
  } catch { return; }
}

export const birth = identity(process.pid)?.birth || '';

export function alive(pid: number, expected = ''): boolean {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  const current = identity(pid);
  if (current) return current.live && (!expected || current.birth === expected);
  try { process.kill(pid, 0); return true; }
  catch (err) { return (err as NodeJS.ErrnoException).code !== 'ESRCH'; }
}

export function liveGroup(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  if (process.platform === 'win32') return false;
  try { process.kill(-pid, 0); }
  catch (err) { return (err as NodeJS.ErrnoException).code !== 'ESRCH'; }
  if (!boot) return true;
  try {
    return fs.readdirSync('/proc').some(name => {
      if (!/^\d+$/.test(name)) return false;
      const member = identity(Number(name));
      return member?.live && member.group === pid && member.session === pid;
    });
  } catch { return true; }
}

export type Worker = { pid: number; role: 'codex' | 'opencode'; kind: string };
export type Recovery = { held: Worker[]; recovered: string[] };

export class RuntimeOwnership {
  constructor(private readonly db: DatabaseSync) {}

  // Called synchronously after spawn and before a task can be sent to the child.
  register(role: string, pid: number, kind: string): () => void {
    const stamp = identity(pid)?.birth || '';
    this.db.prepare(`INSERT OR REPLACE INTO managed_workers
      (owner_pid, owner_birth, pid, birth, role, kind, stopping_ms) VALUES (?,?,?,?,?,?,0)`)
      .run(process.pid, birth, pid, stamp, role, kind);
    return () => {
      if (this.db.isOpen === false) return;
      this.db.prepare('DELETE FROM managed_workers WHERE owner_pid=? AND owner_birth=? AND pid=? AND birth=?')
        .run(process.pid, birth, pid, stamp);
    };
  }

  reconcile(): Recovery {
    const held: Worker[] = [];
    const owners = new Set<string>();
    const recovered: string[] = [];
    const now = Date.now();
    const workers = this.db.prepare('SELECT * FROM managed_workers WHERE owner_pid != ? OR owner_birth != ?')
      .all(process.pid, birth) as Array<Worker & {owner_pid:number; owner_birth:string; birth:string; stopping_ms:number}>;
    for (const w of workers) {
      if (w.pid <= 1 || alive(w.owner_pid, w.owner_birth)) continue;
      const current = identity(w.pid);
      const reused = current && w.birth && current.birth !== w.birth;
      if (reused || (!alive(w.pid, w.birth) && !liveGroup(w.pid))) {
        this.db.prepare('DELETE FROM managed_workers WHERE pid=? AND birth=? AND owner_pid=?').run(w.pid,w.birth,w.owner_pid);
        continue;
      }
      // A live, separately launched session leader with the original birth
      // identity is the only process group we can safely reclaim automatically.
      if (current?.live && w.birth && current.birth === w.birth &&
          current.group === w.pid && current.session === w.pid && process.platform === 'linux') {
        if (!w.stopping_ms) this.db.prepare('UPDATE managed_workers SET stopping_ms=? WHERE pid=? AND birth=?')
          .run(now, w.pid, w.birth);
        try { process.kill(-w.pid, w.stopping_ms && now - w.stopping_ms >= 2000 ? 'SIGKILL' : 'SIGTERM'); }
        catch { /* Keep the lock until absence is independently observed. */ }
      }
      owners.add(w.owner_pid + ':' + w.owner_birth);
      held.push({pid:w.pid, role:w.role, kind:w.kind});
    }
    const gone = (pid: number, stamp: string) =>
      pid > 0 && !owners.has(pid + ':' + stamp) && !alive(pid, stamp);
    const operations = this.db.prepare('SELECT * FROM session_operations WHERE owner_pid>0').all() as Array<{
      token:string; owner_pid:number; owner_birth:string; dispatch_id:string; operation:string;
    }>;
    for (const op of operations) {
      if (!gone(op.owner_pid, op.owner_birth)) continue;
      if (op.operation === 'delete') {
        // The remote deletion may have committed before the owner died. Only
        // another explicit cleanup can reclaim an indeterminate deletion.
        this.db.prepare("UPDATE session_operations SET owner_pid=0 WHERE token=?").run(op.token);
        this.db.prepare(`UPDATE dispatches SET error='上次原生清理中断，请核对后重新清理。',revision=revision+1,
          updated_ms=? WHERE dispatch_id=?`).run(now, op.dispatch_id);
      } else {
        this.db.prepare('DELETE FROM session_operations WHERE token=?').run(op.token);
        if (op.operation === 'compact') this.failCompaction(op.dispatch_id, now);
      }
    }
    const orphans = this.db.prepare(`SELECT dispatch_id, owner_pid, owner_birth, status FROM dispatches
      WHERE status='running' OR (compacting_state IN ('running','queued') AND NOT EXISTS
        (SELECT 1 FROM session_operations s WHERE s.dispatch_id=dispatches.dispatch_id))`).all() as Array<{
      dispatch_id:string; owner_pid:number; owner_birth:string; status:string;
    }>;
    for (const {dispatch_id:id,owner_pid:pid,owner_birth:stamp,status} of orphans) {
      if (status !== 'running') {
        // v1.1.0 did not record an independent manual compaction owner.
        if (!pid || gone(pid, stamp)) this.failCompaction(id, now);
        continue;
      }
      if (!gone(pid,stamp)) continue;
      const result = this.db.prepare(`UPDATE dispatches SET status='aborted', ended_ms=?, updated_ms=?, revision=revision+1,
        compacting_state='idle', error='派单所属 MCP 进程已退出。', diff_warning='任务异常中断，请核对工作目录。'
        WHERE dispatch_id=? AND status='running' AND owner_pid=? AND owner_birth=?`).run(now,now,id,pid,stamp);
      if (result.changes) recovered.push(id);
    }
    return {held,recovered};
  }

  private failCompaction(id: string, now: number): void {
    this.db.prepare(`UPDATE dispatches SET compacting_state='failed', compacting_error='压缩进程已退出，可重新压缩。',
      revision=revision+1, updated_ms=? WHERE dispatch_id=? AND compacting_state IN ('running','queued')`).run(now,id);
  }
}
