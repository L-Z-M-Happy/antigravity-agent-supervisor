import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import type { DatabaseSync } from 'node:sqlite';
import type { AutomationPolicy, BatchAction, BatchScope, BatchTask, BatchTaskView, BatchView } from './automation-types.js';
import type { SupervisorStore } from './store.js';
import type { ResourceMode, TaskStatus } from './types.js';
import { alive, birth } from './ownership.js';
import { assertValidConversationId, assertValidDispatchId } from './validation.js';
import { assertProjectIdentity, projectIdentity } from './project-identity.js';

const MAX_GROUPS = 8;
const MAX_TASKS = 16;
const MAX_PROMPT_BYTES = 128 * 1024;
const APPROVAL_TTL = 30 * 60_000;
const HISTORY_TTL = 7 * 24 * 60 * 60_000;
const LIMIT = { eco: 2, balanced: 3, performance: 6 };
const terminal = (s: string) => s === 'completed' || s === 'failed' || s === 'aborted';
type Task = BatchTaskView & {notifyParent: boolean; runner?: string};
interface Group extends BatchScope, Omit<BatchView, 'tasks'> {
  tasks: Task[];
  requestFingerprint: string;
  owner: string;
  pid: number;
  birth: string;
  previousTokens: number;
  removed?: boolean;
  withdrawn?: boolean;
  silentStop?: boolean;
}
interface Submission {
  batchId: string;
  title: string;
  tasks: BatchTask[];
  requireConfirmation: boolean;
  requestFingerprint: string;
}
type Dependency = {dispatchId: string; instanceId: string; id: string};
interface Hooks {
  launch(batchId: string, task: BatchTask, scope: BatchScope, dependencies: Dependency[]): Promise<{status:string; executor:string}>;
  stop(dispatchId: string, scope: BatchScope, instanceId: string, batchId: string): Promise<unknown>;
  policy(scope: BatchScope): AutomationPolicy;
  mode(): ResourceMode;
  /** Persist to the outbox inside the terminal transaction. Never perform I/O here. */
  enqueueCompletion?(scope: BatchScope, group: BatchView): void;
  /** Post-commit signal only. The notifier can recover without this wake-up. */
  finished?(scope: BatchScope, group: BatchView): void;
}
const scopeOf = (g: BatchScope): BatchScope => ({conversationId:g.conversationId, cwd:g.cwd});
const scopeMatches = (g: BatchScope, scope: BatchScope) =>
  g.conversationId === scope.conversationId && g.cwd === scope.cwd;

function view(g: Group): BatchView {
  return {
    batchId:g.batchId, title:g.title, status:g.status, revision:g.revision, message:g.message,
    createdMs:g.createdMs, totalTokens:g.totalTokens,
    tasks: g.tasks.map(({notifyParent,runner,...task}) => task),
  };
}

// These tables share the dispatch connection. A slot and an instance can
// therefore be bound under the exact same BEGIN IMMEDIATE as the task row.
export class BatchStore {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS task_batches (
        batch_id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, cwd TEXT NOT NULL,
        active INTEGER NOT NULL, updated_ms INTEGER NOT NULL, snapshot TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_batches_active ON task_batches(active, updated_ms);
      CREATE INDEX IF NOT EXISTS idx_batches_scope ON task_batches(conversation_id, cwd, updated_ms);
      CREATE TABLE IF NOT EXISTS batch_members (
        dispatch_id TEXT PRIMARY KEY, batch_id TEXT NOT NULL REFERENCES task_batches(batch_id) ON DELETE CASCADE,
        instance_id TEXT, reserved INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_members_batch ON batch_members(batch_id);
      CREATE INDEX IF NOT EXISTS idx_members_instance ON batch_members(instance_id);
    `);
    this.clearOldHistory();
  }

  get(id: string): Group | undefined {
    const row = this.db.prepare('SELECT snapshot FROM task_batches WHERE batch_id=?').get(id);
    return row ? JSON.parse(String(row.snapshot)) : undefined;
  }

  list(scope?: BatchScope): Group[] {
    const rows = scope
      ? this.db.prepare(`SELECT snapshot FROM task_batches WHERE conversation_id=? AND cwd=?
          ORDER BY active DESC,updated_ms DESC,rowid DESC LIMIT 16`).all(scope.conversationId,scope.cwd)
      : this.db.prepare('SELECT snapshot FROM task_batches WHERE active=1 ORDER BY updated_ms,rowid').all();
    return rows.map(row=>JSON.parse(String(row.snapshot)));
  }

  isBusy(): boolean {
    return !!this.db.prepare('SELECT 1 FROM task_batches WHERE active=1 LIMIT 1').get();
  }

  private clearOldHistory() {
    this.db.prepare(`DELETE FROM task_batches WHERE active=0 AND (updated_ms < ? OR batch_id IN
      (SELECT batch_id FROM task_batches WHERE active=0 ORDER BY updated_ms DESC,rowid DESC LIMIT -1 OFFSET 64))`)
      .run(Date.now()-HISTORY_TTL);
  }

  remove(id:string):void {
    this.db.prepare('DELETE FROM task_batches WHERE batch_id=?').run(id);
  }

  state(id:string) {
    const row = this.db.prepare(`SELECT conversation_id,source_cwd,instance_id,status,
      substr(error,1,360) error,tokens_json FROM dispatches WHERE dispatch_id=?`).get(id);
    if (!row) return;
    let tokens = 0;
    try { tokens = Number(JSON.parse(String(row.tokens_json))?.total) || 0; } catch { /* pre-upgrade data */ }
    return {
      conversationId:String(row.conversation_id), sourceCwd:String(row.source_cwd),
      instanceId:String(row.instance_id), status:row.status as TaskStatus, tokens,
      error:String(row.error || ''),
    };
  }

  checkReservation(id: string, instanceId?: string): void {
    const row=this.db.prepare('SELECT instance_id FROM batch_members WHERE dispatch_id=?').get(id);
    if (row && (!instanceId || row.instance_id !== instanceId)) throw new Error('派单编号已由任务组保留，请更换编号。');
  }

  booked(except=''): number {
    const row = this.db.prepare(`SELECT (SELECT count(*) FROM dispatches WHERE status='running') +
      (SELECT count(*) FROM batch_members WHERE reserved=1 AND dispatch_id<>?) AS used`).get(except);
    return Number(row!.used);
  }

  save(group: Group): void {
    const active = !terminal(group.status);
    const id=group.batchId;
    this.db.prepare('DELETE FROM batch_members WHERE batch_id=?').run(id);
    if (!active && group.removed) {
      this.remove(id);
      return;
    }
    group.revision++;
    this.db.prepare(`INSERT INTO task_batches(batch_id,conversation_id,cwd,active,updated_ms,snapshot)
      VALUES(?,?,?,?,?,?) ON CONFLICT(batch_id) DO UPDATE SET active=excluded.active,
      updated_ms=excluded.updated_ms,snapshot=excluded.snapshot`)
      .run(id,group.conversationId,group.cwd,active ? 1 : 0,Date.now(),JSON.stringify(group));
    const reserve=this.db.prepare('INSERT INTO batch_members(dispatch_id,batch_id,instance_id,reserved) VALUES(?,?,?,?)');
    for (const task of group.tasks) {
      if ((active && !group.removed) || task.instanceId) {
        reserve.run(task.dispatchId,id,task.instanceId || null,task.status==='starting' && !task.instanceId ? 1 : 0);
      }
    }
    if (!active) this.clearOldHistory();
  }

  affected(instances:string[]): string[] {
    const ids = new Set<string>();
    for (let i=0;i<instances.length;i+=400) {
      const slice = instances.slice(i,i+400);
      for (const row of this.db.prepare(`SELECT DISTINCT batch_id FROM batch_members WHERE instance_id IN
        (${slice.map(()=>'?').join(',')})`).all(...slice)) ids.add(String(row.batch_id));
    }
    return [...ids];
  }
}

// MemAvailable includes reclaimable cache. Also respect a smaller Linux
// container limit and the memory estimate supplied by libuv when available.
function availableMiB(): number {
  let bytes = os.freemem();
  if (process.platform === 'linux') {
    try {
      const kb = Number(/^MemAvailable:\s+(\d+)/m.exec(fs.readFileSync('/proc/meminfo','utf8'))?.[1]);
      if (kb > 0) bytes = kb * 1024;
    } catch { /* freemem fallback */ }
    for (const [max,current] of [
      ['/sys/fs/cgroup/memory.max','/sys/fs/cgroup/memory.current'],
      ['/sys/fs/cgroup/memory/memory.limit_in_bytes','/sys/fs/cgroup/memory/memory.usage_in_bytes'],
    ]) {
      try {
        const limit=Number(fs.readFileSync(max,'utf8'));
        if (limit > 0) bytes=Math.min(bytes,Math.max(0,limit-Number(fs.readFileSync(current,'utf8'))));
      } catch { /* not running under this cgroup controller */ }
    }
  }
  const supplied = process.availableMemory?.();
  if (supplied > 0) bytes=Math.min(bytes,supplied);
  return Math.floor(bytes / (1024*1024));
}

function validate(scope:BatchScope, input:Submission) {
  if (assertValidConversationId(scope.conversationId)==='_global' || !scope.cwd) throw new Error('请绑定对话和目录再提交任务组。');
  assertValidDispatchId(input.batchId);
  if (!input.requestFingerprint || !input.title.trim() || input.title.length>256) throw new Error('任务组标题或请求标识无效。');
  if (!input.tasks.length || input.tasks.length>MAX_TASKS) throw new Error('每组需要 1 至 16 个任务。');
  const tasks=new Map<string,BatchTask>();
  const dispatchIds=new Set<string>();
  let bytes=0;
  for (const task of input.tasks) {
    assertValidDispatchId(task.dispatchId);
    if (!task.id.trim() || task.id.length>128 || tasks.has(task.id) || dispatchIds.has(task.dispatchId)) {
      throw new Error('任务组中的任务名和派单编号必须非空且唯一。');
    }
    if (!task.prompt.trim() || (bytes+=Buffer.byteLength(task.prompt))>MAX_PROMPT_BYTES) {
      throw new Error('每条指令需非空，整组指令合计不得超过 128 KiB。');
    }
    if (new Set(task.dependsOn).size!==task.dependsOn.length) throw new Error('同一任务中不能重复指定前置任务。');
    tasks.set(task.id,task);
    dispatchIds.add(task.dispatchId);
  }
  const visited=new Set<string>(), path=new Set<string>();
  function visit(id:string):void {
    if (visited.has(id)) return;
    const item=tasks.get(id);
    if (!item) throw new Error('前置任务不存在。');
    if (path.has(id)) throw new Error('任务依赖存在循环。');
    path.add(id);
    item.dependsOn.forEach(visit);
    path.delete(id);
    visited.add(id);
  }
  tasks.forEach(task=>visit(task.id));
}

type Launch = {group:Group; task:Task; deps:Dependency[]};
type Stop = {scope:BatchScope; id:string; instanceId:string; batchId:string};

export class BatchManager {
  private readonly owner=randomUUID();
  private readonly rows: BatchStore;
  private timer?: NodeJS.Timeout;
  private driving=false;
  private rerun=false;
  private closed=false;
  private stopping=new Set<string>();
  private readonly notices:Group[]=[];
  private lastLaunch?: {dispatchId:string; error:string};

  constructor(private readonly store:SupervisorStore, private readonly hooks:Hooks) {
    this.rows=store.batchRows;
    if (this.rows.isBusy()) this.wake();
  }

  private checkPolicy(g:Group) {
    assertProjectIdentity(g.cwd, g.tasks[0]?.config.projectIdentity);
    const policy=this.hooks.policy(scopeOf(g));
    const version=this.store.getChatSettings(g.conversationId).updatedMs;
    if (!policy.enabled || g.tasks.some(t=>t.config.policyRevision!==policy.revision ||
        t.config.settingsRevision!==version)) {
      throw new Error('自动调度授权或对话配置已改变，请核对后重新派单。');
    }
    return policy;
  }

  private capacity(policy:AutomationPolicy, except='') {
    const limit=policy.maxConcurrent || LIMIT[this.hooks.mode()];
    if (this.rows.booked(except)>=limit) return '已达到并发上限（'+limit+'），等待其他任务结束。';
    if (policy.minFreeMiB>0 && availableMiB()<policy.minFreeMiB) {
      return '可用内存低于 '+policy.minFreeMiB+' MiB，暂停启动新任务。';
    }
    return '';
  }

  assertCapacity(policy:AutomationPolicy): void {
    const reason=this.capacity(policy);
    if (reason) throw new Error(reason);
  }

  private read(scope:BatchScope,id:string) {
    const g=this.rows.get(id);
    if (!g || !scopeMatches(g,scope)) throw new Error('在当前对话和目录中找不到该任务组。');
    return g;
  }

  replay(scope:BatchScope,id:string,fingerprint:string):BatchView | undefined {
    const g=this.rows.get(id);
    if (!g) return;
    if (!scopeMatches(g,scope) || g.requestFingerprint!==fingerprint) {
      throw new Error('任务组编号已被占用，请使用新的编号。');
    }
    return view(g);
  }

  submit(scope:BatchScope, input:Submission): BatchView {
    if (this.closed) throw new Error('监管器正在退出。');
    validate(scope,input);
    const identity = projectIdentity(scope.cwd);
    if (input.tasks.some(t=>t.config.projectIdentity && t.config.projectIdentity!==identity)) {
      throw new Error('项目目录已变化，请核对后重新派单。');
    }
    const result=this.store.withWriteLock(()=>{
      const existing=this.replay(scope,input.batchId,input.requestFingerprint);
      if (existing) return existing;
      this.store.assertUpdateIdle('supervisor');
      if (this.rows.list().length>=MAX_GROUPS) throw new Error('等待或运行中的任务组已达 8 组，请稍后重试。');
      const policy=this.hooks.policy(scope);
      const status=input.requireConfirmation || policy.confirmEach ? 'awaiting' : 'queued';
      const group: Group = {
        ...scopeOf(scope), batchId:input.batchId,title:input.title,requestFingerprint:input.requestFingerprint,
        // Approval and stop receipts for removed groups must not target a
        // replacement with a reused human-provided batch ID.
        createdMs:Date.now(),revision:randomBytes(6).readUIntBE(0,6),
        owner:this.owner,pid:process.pid,birth,previousTokens:0,totalTokens:0,status,
        tasks:input.tasks.map(task=>({...task,config:{...task.config, projectIdentity:identity},status})),
      };
      this.checkPolicy(group);
      for (const task of group.tasks) {
        this.rows.checkReservation(task.dispatchId);
        if (this.store.dispatchVersion(task.dispatchId)) throw new Error('任务编号已存在，未提交任务组。');
      }
      this.rows.save(group);
      return view(group);
    });
    this.wake();
    return result;
  }

  get(scope:BatchScope,batchId:string):BatchView {
    return this.current(this.read(scope,batchId));
  }

  list(scope:BatchScope):BatchView[] {
    if (scope.conversationId==='_global' || !scope.cwd) return [];
    return this.rows.list(scope).map(g=>this.current(g));
  }

  private current(g:Group): BatchView {
    if (!terminal(g.status)) {
      if (g.owner!==this.owner && !alive(g.pid,g.birth)) this.wake();
      if (g.status==='awaiting') {
        try { this.checkPolicy(g); } catch { this.wake(); }
      }
      // Live counters must not invalidate a confirmation dialog or produce
      // one SQLite write for every token update.
      for (const t of g.tasks) if (t.status==='running' && t.instanceId) {
        const state=this.rows.state(t.dispatchId);
        if (state?.instanceId===t.instanceId && state.conversationId===g.conversationId &&
            state.sourceCwd===g.cwd) t.tokens=state.tokens;
      }
      g.totalTokens=g.previousTokens+g.tasks.reduce((n,t)=>n+(t.tokens || 0),0);
    }
    return view(g);
  }

  control(scope:BatchScope,batchId:string,action:BatchAction,revision:number):BatchView {
    if (this.closed) throw new Error('监管器正在退出。');
    const result=this.store.withWriteLock(()=>{
      const g=this.read(scope,batchId);
      if (g.revision!==revision) throw new Error('任务组状态已变化，请刷新后再操作。');
      if (action==='dismiss') {
        if (!terminal(g.status)) throw new Error('请先完成或停止该任务组。');
        this.store.withdrawBatchNotification(g.batchId,g.revision);
        this.rows.remove(g.batchId);
        g.tasks=[];
        g.message='已移除任务组历史，派单记录和工作文件已保留。';
        return view(g);
      }
      if (action==='stop') {
        if (terminal(g.status)) return view(g);
        this.halt(g,'已请求停止任务组。');
      } else {
        this.checkPolicy(g);
        if (action==='approve' && g.status==='awaiting') {
          if (Date.now()-g.createdMs>=APPROVAL_TTL) throw new Error('任务组确认已过期，请重新派单。');
          for (const t of g.tasks) t.status='queued';
        } else if (action==='retry' && g.status==='failed') {
          if (this.rows.list().length>=MAX_GROUPS) throw new Error('活动任务组已达上限。');
          this.store.withdrawBatchNotification(g.batchId,g.revision);
          for (const t of g.tasks) {
            if (t.status!=='failed' && t.status!=='blocked') continue;
            if (!t.prompt) throw new Error('原始指令已清理，请重新派单。');
            g.previousTokens+=t.tokens || 0;
            t.dispatchId='retry-'+randomUUID();
            t.status='queued';
            delete t.error; delete t.instanceId; delete t.tokens; delete t.runner;
          }
        } else throw new Error('当前任务组不支持该操作。');
        this.store.assertUpdateIdle('supervisor');
        g.status='queued';
        g.owner=this.owner; g.pid=process.pid; g.birth=birth;
        delete g.message;
      }
      this.update(g);
      return view(g);
    });
    this.deliver();
    this.wake();
    return result;
  }

  // Invoked by the coordinator in the dispatch insertion / pending approval
  // transaction, after slow CLI lookups and before spawning any writer.
  assertCanLaunch(dispatchId:string,batchId:string,instanceId:string):void {
    const g=this.rows.get(batchId);
    const t=g?.tasks.find(t=>t.dispatchId===dispatchId);
    if (this.closed || !g || !t || !instanceId || g.removed || g.withdrawn || g.status==='stopping' || !alive(g.pid,g.birth) ||
        !((t.status==='starting' && g.owner===this.owner && !t.instanceId) ||
          ((t.status==='pending' || t.status==='starting') && t.instanceId===instanceId))) {
      throw new Error('任务组已停止或排队状态已改变，未启动任务。');
    }
    if (g.tasks.some(member=>member.instanceId && this.store.dispatchVersion(member.dispatchId)?.instanceId!==member.instanceId)) {
      throw new Error('关联任务已删除或替换，未启动新的任务。');
    }
    const policy=this.checkPolicy(g);
    const blocked=this.capacity(policy,dispatchId);
    if (blocked) throw new Error(blocked);
    this.dependencies(g,t);
    t.instanceId=instanceId;
    t.runner=this.owner;
    this.rows.save(g);
    this.wake();
  }

  private dependencies(g:Group,t:Task): Dependency[] {
    return t.dependsOn.map(id=>{
      const dep=g.tasks.find(task=>task.id===id);
      const state=dep?.instanceId && this.rows.state(dep.dispatchId);
      if (!dep || !state || state.instanceId!==dep.instanceId || state.conversationId!==g.conversationId ||
          state.sourceCwd!==g.cwd || state.status!=='completed') {
        throw new Error('前置任务已删除或未成功完成，无法继续。');
      }
      return {id,dispatchId:dep.dispatchId,instanceId:state.instanceId};
    });
  }

  private halt(g:Group,message:string,silent=true) {
    if (silent) g.silentStop=true;
    g.withdrawn=false;
    g.status='stopping';
    g.message=message;
    for (const task of g.tasks) {
      if (!task.instanceId && !terminal(task.status)) task.status='aborted';
    }
  }

  private withdraw(g:Group,message:string) {
    // Revoke unstarted work. Keep running members supervised and report
    // their outcomes even if the last result arrived during this pass.
    this.halt(g,message,false);
    g.withdrawn=true;
    if (g.tasks.some(t=>t.status==='running')) g.status='running';
  }

  private update(g:Group) {
    const wasDone=terminal(g.status);
    g.totalTokens=g.previousTokens+g.tasks.reduce((n,t)=>n+(t.tokens || 0),0);
    if (g.tasks.every(t=>terminal(t.status) || t.status==='blocked')) {
      g.status=g.tasks.every(t=>t.status==='completed') ? 'completed'
        : g.status!=='stopping' && !g.withdrawn && g.tasks.some(t=>t.status==='failed') ? 'failed' : 'aborted';
      if (g.status==='completed') delete g.message;
      if (g.status==='failed') g.message='部分任务失败。仅重试失败的成员及其受阻的下游任务。';
      if (g.status==='aborted' && !g.silentStop && !g.withdrawn && !g.removed && g.tasks.some(t=>t.status==='completed')) {
        g.message='部分任务已中止，其他成员的结果已保留。';
      }
      for (const t of g.tasks) {
        // Retain retry inputs only for failed members and their dependents.
        if (g.status!=='failed' || (t.status!=='failed' && t.status!=='blocked')) t.prompt='';
      }
    } else if (g.status!=='stopping' && g.status!=='awaiting') {
      g.status=g.tasks.some(t=>['pending','starting','running'].includes(t.status)) ? 'running' : 'queued';
    }
    this.rows.save(g);
    // A failed outbox write rolls back the group transition, not the CLI
    // results. The next drive reads those same completed instances again.
    if (!wasDone && terminal(g.status) && !g.removed && !g.silentStop &&
        g.tasks.some(t=>t.notifyParent) &&
        g.tasks.some(t=>t.status==='completed' || t.status==='failed')) {
      this.hooks.enqueueCompletion?.(scopeOf(g),view(g));
      this.notices.push(g);
    }
  }

  private deliver():void {
    for (const g of this.notices.splice(0)) {
      try { this.hooks.finished?.(scopeOf(g),view(g)); }
      catch (err) { console.error('[agent-supervisor] 任务组通知失败',String(err).slice(0,200)); }
    }
  }

  private forget(g:Group,t:Task):void {
    g.removed=true;
    t.status='aborted';
    t.prompt='';
    delete t.instanceId;
    delete t.error;
    delete t.runner;
    // Keep running siblings supervised, but never launch or retry a stale plan.
    for (const peer of g.tasks) {
      if (!peer.instanceId && !terminal(peer.status)) peer.status='aborted';
    }
    g.message='已清理关联记录，未启动的成员已取消。';
  }

  prune(deletedInstanceIds:string[]):void {
    if (!deletedInstanceIds.length || this.closed) return;
    const ids=new Set(deletedInstanceIds);
    this.store.withWriteLock(()=>{
      for (const id of this.rows.affected(deletedInstanceIds)) {
        const g=this.rows.get(id);
        if (!g) continue;
        for (const task of g.tasks) {
          if (task.instanceId && ids.has(task.instanceId)) this.forget(g,task);
        }
        this.update(g);
      }
    });
    this.wake();
  }

  private sync(g:Group,stops:Stop[]): boolean {
    let changed=false;
    const mine = g.owner===this.owner;
    if (!mine && !alive(g.pid,g.birth)) {
      // After an abnormal exit, reconcile already submitted tasks only.
      // Never turn abandoned queued instructions into a fresh write.
      this.halt(g,'调度服务已退出，未启动的任务已取消。',false);
      g.owner=this.owner; g.pid=process.pid; g.birth=birth;
      changed=true;
    }
    for (const t of g.tasks) {
      if (!t.instanceId) {
        // A previous start returned without committing a row. Retrying only
        // the status update after SQLITE_BUSY cannot resubmit any prompt.
        if (g.owner===this.owner && t.status==='starting') {
          t.status='failed';
          t.error=(this.lastLaunch?.dispatchId===t.dispatchId && this.lastLaunch.error) || '未收到持久化的任务回执。';
          changed=true;
        }
        continue;
      }
      const actual=this.rows.state(t.dispatchId);
      if (!actual || actual.instanceId!==t.instanceId || actual.conversationId!==g.conversationId ||
          actual.sourceCwd!==g.cwd) {
        this.forget(g,t);
        changed=true;
        continue;
      }
      if (actual.status!==t.status) {
        changed=true;
        t.status=actual.status;
        t.tokens=actual.tokens;
        if (actual.error) t.error=actual.error;
      }
      if (terminal(t.status)) {
        this.stopping.delete(t.instanceId);
        delete t.runner;
        if (t.status!=='failed') t.prompt='';
      }
      const withdraw = t.status==='pending' && g.owner===this.owner && (g.status==='stopping' || g.removed || g.withdrawn);
      const interrupt = t.status==='running' && t.runner===this.owner && g.status==='stopping';
      if ((withdraw || interrupt) && !this.stopping.has(t.instanceId)) {
        stops.push({scope:scopeOf(g), id:t.dispatchId, instanceId:t.instanceId, batchId:g.batchId});
      }
    }
    if (g.owner!==this.owner || g.status==='stopping') return changed;
    // Propagate failures transitively, even for reverse-ordered DAGs.
    let blocked=false;
    do {
      blocked=false;
      for (const task of g.tasks) {
        if (task.status!=='queued') continue;
        const failed=g.tasks.find(t=>task.dependsOn.includes(t.id) && ['failed','blocked','aborted'].includes(t.status));
        if (failed) {
          task.status='blocked';
          task.error='前置任务「'+failed.id+'」未成功。';
          changed=blocked=true;
        }
      }
    } while (blocked);
    return changed;
  }

  private take():{launch?:Launch;stops:Stop[];next:number} {
    let launch:Launch | undefined;
    let again=false;
    let expiry=Infinity;
    const stops:Stop[]=[];
    const groups=this.rows.list();
    for (const instance of this.stopping) {
      if (!groups.some(g=>g.tasks.some(t=>t.instanceId===instance && !terminal(t.status)))) this.stopping.delete(instance);
    }
    for (const g of groups) {
      if (g.status==='awaiting') {
        const remaining=g.createdMs+APPROVAL_TTL-Date.now();
        try {
          this.checkPolicy(g);
          if (remaining<=0) throw new Error('任务组确认已过期，请重新派单。');
          expiry=Math.min(expiry,remaining);
        } catch (err) {
          this.halt(g,(err as Error).message);
          this.update(g);
        }
        continue;
      }
      const changed=this.sync(g,stops);
      if (g.owner===this.owner) {
        if (changed) this.update(g);
        if (terminal(g.status)) continue;
        again=true;
        if (g.status==='stopping' || launch || g.removed || g.withdrawn) continue;
        const queued=g.tasks.filter(t=>t.status==='queued');
        if (!queued.length && !g.tasks.some(t=>t.status==='pending')) continue;
        let policy;
        try { policy=this.checkPolicy(g); }
        catch (err) {
          this.withdraw(g,(err as Error).message);
          this.update(g);
          continue;
        }
        const task=queued.find(t=>t.dependsOn.every(id=>g.tasks.some(d=>d.id===id && d.status==='completed')));
        if (!task) continue;
        const msg=this.capacity(policy);
        if (msg) {
          if (g.message!==msg) { g.message=msg; this.update(g); }
          continue;
        }
        try {
          const deps=this.dependencies(g,task);
          task.status='starting';
          delete g.message;
          this.update(g);
          launch={group:g,task,deps};
        } catch {
          this.halt(g,'依赖的结果已变化，请重新核对并派单。');
          this.update(g);
        }
      } else if (g.tasks.some(t=>!terminal(t.status) && t.runner===this.owner)) {
        again=true;
      }
    }
    return {launch,stops,next:again ? 1200 : expiry};
  }

  private async interrupt(stop:Stop):Promise<void> {
    this.stopping.add(stop.instanceId);
    try {
      await this.hooks.stop(stop.id,stop.scope,stop.instanceId,stop.batchId);
    } catch {
      // Never release a reservation just because an interrupt failed.
      this.stopping.delete(stop.instanceId);
    }
  }

  private async launch({group,task,deps}: Launch) {
    let failure='';
    try {
      await this.hooks.launch(group.batchId,{
        id:task.id,dispatchId:task.dispatchId,prompt:task.prompt,dependsOn:task.dependsOn,
        config:task.config,notifyParent:task.notifyParent,
      },scopeOf(group),deps);
    } catch(err) {
      failure=String(err instanceof Error ? err.message : err).slice(0,360);
    }
    this.lastLaunch={dispatchId:task.dispatchId,error:failure};
  }

  wake():void {
    if (this.closed || this.store.isClosed) return;
    if (this.driving) { this.rerun=true; return; }
    clearTimeout(this.timer);
    this.timer=setTimeout(()=>void this.drive(),0).unref();
  }

  private async drive() {
    if (this.driving || this.closed || this.store.isClosed) return;
    this.driving=true;
    this.rerun=false;
    let next=1200;
    try {
      let work:ReturnType<BatchManager['take']> | undefined;
      const done=this.store.tryWrite(()=>{work=this.take();});
      if (!done || !work) { this.notices.length=0; return; }
      this.lastLaunch=undefined;
      this.deliver();
      next=work.next;
      for (const s of work.stops) void this.interrupt(s);
      if (work.launch) {
        await this.launch(work.launch);
        this.rerun=true;
      }
    } catch (err) {
      this.notices.length=0;
      console.error('[agent-supervisor] 任务组状态同步失败',String(err).slice(0,240));
    } finally {
      this.driving=false;
      if (!this.closed && !this.store.isClosed && (this.rerun || Number.isFinite(next))) {
        this.timer=setTimeout(()=>void this.drive(),this.rerun ? 0 : next).unref();
      }
    }
  }

  shutdown():void {
    this.closed=true;
    clearTimeout(this.timer);
    this.stopping.clear();
    // No queue is ever resumed implicitly. A crashed owner is handled by sync.
    try {
      this.store.withWriteLock(()=>{
        for (const g of this.rows.list()) {
          if (g.owner!==this.owner || g.status==='awaiting') continue;
          this.halt(g,'调度服务已退出，未启动的任务已取消。',false);
          g.pid=0;
          this.update(g);
        }
      });
      this.deliver();
    } catch { this.notices.length=0; }
  }
}
