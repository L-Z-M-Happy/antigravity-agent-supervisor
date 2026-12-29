import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import type { DatabaseSync } from 'node:sqlite';
import type { AutomationPolicy, BatchAction, BatchScope, BatchTask, BatchTaskView, BatchView } from './automation-types.js';
import type { SupervisorStore } from './store.js';
import type { DispatchRecord, ResourceMode, ReviewTarget, TaskStatus, TurnMetadata, WorkspaceKind } from './types.js';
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
type Task = BatchTaskView & {
  notifyParent:boolean; runner?:string; previousTokens?:number; continuation?:boolean;
  queueOrder?:number;
  directGrant?:boolean;
  prior?:{dispatchId:string;instanceId:string;continuation?:boolean;directGrant?:boolean};
  blockedByReview?:boolean; deferred?:boolean; reviewPrompt?:string; recheck?:boolean;
};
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
  manualOnly?: boolean;
  directoryGrant?: boolean;
}
interface Submission {
  batchId: string;
  title: string;
  tasks: BatchTask[];
  serializeWrites?: boolean;
  requestFingerprint: string;
}
type Dependency = {dispatchId: string; instanceId: string; id: string};
interface Hooks {
  launch(batchId: string, task: BatchTask & {recheck?:boolean}, scope: BatchScope, dependencies: Dependency[]): Promise<{status:string; executor:string}>;
  canResume?(dir:string):boolean;
  resume?(dispatchId:string,instanceId:string):Promise<void>;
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
    notifyParent:!g.manualOnly && g.tasks.some(t=>t.notifyParent),
    stopped:!!(g.silentStop || g.withdrawn || g.removed), batchId:g.batchId, title:g.title, status:g.status, revision:g.revision, message:g.message,
    createdMs:g.createdMs, startedMs:g.startedMs, endedMs:g.endedMs, totalTokens:g.totalTokens, maxConcurrent:g.maxConcurrent, serializeWrites:g.serializeWrites,
    tasks: g.tasks.map(({notifyParent,runner,previousTokens,continuation,deferred,reviewPrompt,recheck,prior,queueOrder,directGrant,...task}) => ({
      ...task, turnCount:task.turnCount||1,tokens:(task.tokens||0)+(previousTokens||0),
      status:deferred && task.status==='pending' ? 'queued' : task.status,
    })),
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
      CREATE TABLE IF NOT EXISTS sibling_merges (
        dispatch_id TEXT PRIMARY KEY REFERENCES dispatches(dispatch_id) ON DELETE CASCADE,
        instance_id TEXT NOT NULL, source_version TEXT NOT NULL, current_version TEXT NOT NULL,
        paths_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS archived_batch_writers (
        dispatch_id TEXT PRIMARY KEY REFERENCES dispatches(dispatch_id) ON DELETE CASCADE,
        instance_id TEXT NOT NULL, turn INTEGER NOT NULL
      );
    `);
    this.clearOldHistory();
  }

  get(id: string): Group | undefined {
    const row = this.db.prepare('SELECT snapshot FROM task_batches WHERE batch_id=?').get(id);
    return row ? this.decode(row.snapshot) : undefined;
  }

  list(scope?: BatchScope): Group[] {
    const rows = scope
      ? this.db.prepare(`SELECT snapshot FROM task_batches WHERE conversation_id=? AND cwd=?
          ORDER BY active DESC,updated_ms DESC,rowid DESC LIMIT 16`).all(scope.conversationId,scope.cwd)
      : this.db.prepare('SELECT snapshot FROM task_batches WHERE active=1 ORDER BY updated_ms,rowid').all();
    return rows.map(row=>this.decode(row.snapshot));
  }

  isBusy(): boolean {
    return !!this.db.prepare('SELECT 1 FROM task_batches WHERE active=1 LIMIT 1').get();
  }

  private decode(snapshot:unknown):Group {
    const g=JSON.parse(String(snapshot)) as Group;
    // v1.3.9 sometimes marked an unstarted writer as a stale reviewer.
    for(const t of g.tasks)if(t.reviewStale && !t.reviewOf && t.config.mode==='write' && !t.instanceId) {
      delete t.reviewStale;
      if(g.status==='failed')g.message='代码交接中断，请核对上游版本后重试。';
    }
    // Older mixed checkouts copied the main directory without a source
    // record. Recognize that dependency but never infer its old version.
    for(const task of g.tasks) {
      if(task.config.mode!=='write' || task.workspaceKind!=='worktree' || task.codeFrom)continue;
      const seen=new Set<string>();
      const todo=[...task.dependsOn];
      while(todo.length){
        const id=todo.pop()!;
        if(seen.has(id))continue;
        seen.add(id);
        const dep=g.tasks.find(t=>t.id===id);
        if(dep?.config.mode==='write'){task.codeFrom=dep.id;break;}
        if(dep)todo.push(...dep.dependsOn);
      }
    }
    return g;
  }

  private clearOldHistory() {
    const expired=this.db.prepare(`SELECT batch_id FROM task_batches WHERE active=0 AND (updated_ms < ? OR batch_id IN
      (SELECT batch_id FROM task_batches WHERE active=0 ORDER BY updated_ms DESC,rowid DESC LIMIT -1 OFFSET 64))`)
      .all(Date.now()-HISTORY_TTL);
    for(const row of expired)this.remove(String(row.batch_id));
  }

  siblingMerge(id:string,instance:string,version:string){
    const row=this.db.prepare(`SELECT current_version,paths_json FROM sibling_merges
      WHERE dispatch_id=? AND instance_id=? AND source_version=?`).get(id,instance,version);
    return row && {current:String(row.current_version),paths:JSON.parse(String(row.paths_json)) as string[]};
  }

  recordSiblingMerge(id:string,instance:string,version:string,current:string,paths:string[]){
    this.db.prepare('INSERT OR REPLACE INTO sibling_merges VALUES (?,?,?,?,?)')
      .run(id,instance,version,current,JSON.stringify(paths));
  }

  archivedWriter(id:string,instance:string,turn?:number):boolean {
    const row=this.db.prepare('SELECT turn FROM archived_batch_writers WHERE dispatch_id=? AND instance_id=?').get(id,instance);
    return !!row && (turn===undefined || row.turn===turn);
  }

  // Retain only the last eligible incarnation, never the prompts or results.
  // Removal and expiry run in the same transaction as this positive record.
  remove(id:string):void {
    const group=this.get(id);
    if(group && terminal(group.status) && !group.removed){
      for(const task of group.tasks){
        if(task.config.mode!=='write' || !task.instanceId || task.status!=='completed' ||
           task.resultStale || task.reviewStale || task.deferred)continue;
        const row=this.state(task.dispatchId);
        if(!row || row.instanceId!==task.instanceId || row.status!=='completed' ||
           row.batchId!==id || row.meta.batchMemberId!==task.id || row.mode!=='write' ||
           row.sourceCwd!==group.cwd || row.conversationId!==group.conversationId ||
           row.meta.resultStale || row.meta.reviewStale || row.workspaceKind==='discarded' ||
           (task.codeFrom && row.meta.codeSource?.memberId!==task.codeFrom))continue;
        this.db.prepare('INSERT OR REPLACE INTO archived_batch_writers VALUES (?,?,?)')
          .run(task.dispatchId,task.instanceId,task.turnCount||1);
      }
    }
    this.db.prepare('DELETE FROM task_batches WHERE batch_id=?').run(id);
  }

  expire(id:string,instance:string) {
    this.db.prepare(`UPDATE dispatches SET turn_meta=json_set(turn_meta,'$.reviewStale',json('true')),
      revision=revision+1,updated_ms=MAX(updated_ms+1,?) WHERE dispatch_id=? AND instance_id=?`).run(Date.now(),id,instance);
  }

  expireResult(id:string,instance:string) {
    this.db.prepare(`UPDATE dispatches SET turn_meta=json_set(turn_meta,'$.resultStale',json('true')),
      revision=revision+1,updated_ms=MAX(updated_ms+1,?) WHERE dispatch_id=? AND instance_id=?
      AND NOT coalesce(json_extract(turn_meta,'$.resultStale'),0)`).run(Date.now(),id,instance);
  }

  state(id:string) {
    const row = this.db.prepare(`SELECT conversation_id,source_cwd,instance_id,parent_dispatch_id,ended_ms,status,
      substr(error,1,360) error,tokens_json,turn_meta,workspace_kind,workdir,batch_id,mode,base_commit,worktree_identity FROM dispatches WHERE dispatch_id=?`).get(id);
    if (!row) return;
    const meta:TurnMetadata=JSON.parse(String(row.turn_meta || '{}'));
    let tokens = 0;
    try { tokens = Number(JSON.parse(String(row.tokens_json))?.total) || 0; } catch { /* pre-upgrade data */ }
    return {
      conversationId:String(row.conversation_id), sourceCwd:String(row.source_cwd),
      instanceId:String(row.instance_id), parentDispatchId:String(row.parent_dispatch_id||''), endedMs:Number(row.ended_ms||0), status:row.status as TaskStatus, tokens,
      batchId:String(row.batch_id),mode:String(row.mode),baseCommit:String(row.base_commit),
      worktreeIdentity:String(row.worktree_identity),error:String(row.error || ''),meta,workdir:String(row.workdir),workspaceKind:row.workspace_kind as WorkspaceKind,
    };
  }

  checkReservation(id: string, instanceId?: string): void {
    if (this.db.prepare('SELECT 1 FROM task_batches WHERE batch_id=?').get(id)) {
      throw new Error('该编号已由任务组占用，请核对原请求。');
    }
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
    item.serialAfter?.forEach(visit);
    path.delete(id);
    visited.add(id);
  }
  tasks.forEach(task=>visit(task.id));
}

export class CapacityChanged extends Error {}
export class ReviewChanged extends Error {}
export class DependencyChanged extends Error {}
export class MemberCancelled extends Error {}

type Launch = {group:Group; task:Task; deps:Dependency[]; resume?:boolean};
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
  private lastLaunch?: {dispatchId:string; error:string; deferred:boolean; stale:boolean; blocked:boolean};

  constructor(private readonly store:SupervisorStore, private readonly hooks:Hooks) {
    this.rows=store.batchRows;
    if (this.rows.isBusy()) this.wake();
  }

  private checkPolicy(g:Group) {
    assertProjectIdentity(g.cwd, g.tasks[0]?.config.projectIdentity);
    const policy=this.hooks.policy(scopeOf(g));
    const version=this.store.getChatSettings(g.conversationId).updatedMs;
    if (g.tasks.some(t=>t.config.schemaVersion!==2 || t.config.single ||
        t.config.settingsRevision!==version)) {
      throw new Error('任务组授权或对话配置已改变，请核对后重新派单。');
    }
    return policy;
  }

  limit(policy:AutomationPolicy): number {
    return policy.maxConcurrent || LIMIT[this.hooks.mode()];
  }

  private capacity(policy:AutomationPolicy, except='', group?:Group) {
    const limit=this.limit(policy);
    if (group?.maxConcurrent && group.tasks.filter(t=>t.dispatchId!==except &&
        (t.status==='starting' || t.status==='running')).length>=group.maxConcurrent) {
      return '已达到本组并发上限（'+group.maxConcurrent+'），等待空位。';
    }
    if (this.rows.booked(except)>=limit) return '已达到并发上限（'+limit+'），等待其他任务结束。';
    if (policy.minFreeMiB>0 && availableMiB()<policy.minFreeMiB) {
      return '可用内存低于 '+policy.minFreeMiB+' MiB，暂停启动新任务。';
    }
    return '';
  }

  assertCapacity(policy:AutomationPolicy): void {
    const reason=this.capacity(policy);
    if (reason) throw new Error(reason+' 本次单派未启动，请稍后重试。');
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
      if (this.store.dispatchVersion(input.batchId)) throw new Error('该编号已由普通派单占用，请核对原请求。');
      this.rows.checkReservation(input.batchId);
      this.store.assertUpdateIdle('supervisor');
      if (this.rows.list().length>=MAX_GROUPS) throw new Error('等待或运行中的任务组已达 8 组，请稍后重试。');
      const status='awaiting';
      const group: Group = {
        ...scopeOf(scope), batchId:input.batchId,title:input.title,requestFingerprint:input.requestFingerprint,
        // Approval and stop receipts for removed groups must not target a
        // replacement with a reused human-provided batch ID.
        createdMs:Date.now(),revision:randomBytes(6).readUIntBE(0,6),
        owner:this.owner,pid:process.pid,birth,previousTokens:0,totalTokens:0,status,serializeWrites:input.serializeWrites,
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

  // A one-group grant is never copied to the conversation or reused by a follow-up.
  hasDirectoryGrant(scope:BatchScope,id:string,dispatchId:string): boolean {
    const group=this.read(scope,id);
    return group.directoryGrant === true && group.owner===this.owner &&
      group.tasks.some(t=>t.dispatchId===dispatchId && t.status==='starting' && !t.stopping);
  }

  control(scope:BatchScope,batchId:string,action:BatchAction,revision:number,options:{
    taskId?:string; maxConcurrent?:number; directoryGrant?:boolean;
    replacement?:BatchTask[]; serializeWrites?:boolean;
  }={}):BatchView {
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
      if (action==='edit') {
        this.checkPolicy(g);
        const items=options.replacement;
        if (g.status!=='awaiting' || !items || items.length!==g.tasks.length ||
            items.some((t,i)=>t.id!==g.tasks[i].id || t.dispatchId!==g.tasks[i].dispatchId)) {
          throw new Error('仅允许修改当前待确认组的成员。');
        }
        validate(scope,{...g,tasks:items});
        g.tasks=items.map((t,i)=>({...t,status:'awaiting',notifyParent:g.tasks[i].notifyParent}));
        g.serializeWrites=options.serializeWrites;
        this.checkPolicy(g);
        this.rows.save(g);
        return view(g);
      }
      if (action==='stop_member') {
        const t=g.tasks.find(task=>task.id===options.taskId);
        if (!t || !['running','queued'].includes(g.status) ||
            !['running','pending','starting','queued'].includes(t.status)) throw new Error('此成员当前不能停止。');
        if (t.instanceId) t.stopping=true;
        else { t.status='aborted'; t.prompt=''; t.error='已取消此项。'; }
      } else if (action==='stop') {
        if (terminal(g.status)) return view(g);
        this.halt(g,'已请求停止任务组。');
      } else {
        this.checkPolicy(g);
        if (g.tasks.some(t=>t.config.selectionIssue)) throw new Error('请先调整不可用的模型。');
        if (action==='approve' && g.status==='awaiting') {
          if (Date.now()-g.createdMs>=APPROVAL_TTL) throw new Error('任务组确认已过期，请重新派单。');
          const max=options.maxConcurrent ?? 0;
          if (!Number.isInteger(max) || max<0 || max>this.limit(this.hooks.policy(scope))) {
            throw new Error('本组并发数不能超过当前全局上限，请刷新后重试。');
          }
          g.maxConcurrent=max;
          g.directoryGrant=options.directoryGrant===true;
          for (const t of g.tasks) {
            t.status='queued';
            if (t.reviewOf)t.reviewPrompt=t.prompt;
          }
        } else if (action==='rereview' && terminal(g.status)) {
          const t=g.tasks.find(t=>t.id===options.taskId);
          if (!t?.reviewStale || !t.reviewOf || !t.reviewPrompt || !['completed','failed'].includes(t.status) ||
              !g.tasks.some(w=>w.id===t.reviewOf && w.status==='completed') || g.removed || g.silentStop || g.withdrawn) {
            throw new Error('审查对象未就绪或任务已撤销。');
          }
          if (this.rows.list().length>=MAX_GROUPS) throw new Error('活动任务组已达上限。');
          this.store.withdrawBatchNotification(g.batchId,g.revision);
          g.directoryGrant=options.directoryGrant===true;
          g.previousTokens+=t.tokens||0;
          t.previousTokens=(t.previousTokens||0)+(t.tokens||0); t.tokens=0;
          t.turnCount=(t.turnCount||1)+1;
          t.prompt=t.reviewPrompt;
          t.status='queued';t.dispatchId='review-'+randomUUID();t.recheck=true;
          // Only release never-started descendants that were waiting on this
          // verdict. Other failed members and completed work stay untouched.
          const released=new Set([t.id]);
          for(let n=0;n<g.tasks.length;n++){
            const before=released.size;
            for(const downstream of g.tasks){
              if(!downstream.blockedByReview || downstream.status!=='blocked' || downstream.instanceId ||
                  !downstream.dependsOn.some(id=>released.has(id)))continue;
              downstream.status='queued';
              downstream.dispatchId='after-review-'+randomUUID();
              delete downstream.blockedByReview;delete downstream.error;
              released.add(downstream.id);
            }
            if(released.size===before)break;
          }
          delete t.instanceId;delete t.error;delete t.reviewTurn;delete t.reviewStale;delete t.resultStale;delete t.workdir;delete t.workspaceKind;
          delete t.effectiveSandbox;delete t.effectiveApproval;delete t.continuation;

        } else if (action==='retry' && g.status==='failed') {
          if(g.tasks.some(t=>t.status==='failed' && t.continuation)) {
            throw new Error('请进入失败成员的原会话重新发送，避免在其他工作目录重放追问。');
          }
          if (this.rows.list().length>=MAX_GROUPS) throw new Error('活动任务组已达上限。');
          g.directoryGrant=options.directoryGrant===true;
          this.store.withdrawBatchNotification(g.batchId,g.revision);
          for (const t of g.tasks) {
            if (t.status!=='failed' && t.status!=='blocked') continue;
            if (!t.prompt) throw new Error('原始指令已清理，请重新派单。');
            g.previousTokens+=t.tokens || 0;
            t.previousTokens=(t.previousTokens||0)+(t.tokens||0); t.turnCount=(t.turnCount||1)+1;
            delete t.reviewStale;delete t.resultStale;delete t.reviewTurn;delete t.workdir;delete t.workspaceKind;
            delete t.effectiveApproval;delete t.effectiveSandbox;delete t.continuation;
            t.dispatchId='retry-'+randomUUID();
            t.status='queued';
            delete t.error; delete t.instanceId; delete t.tokens; delete t.runner;
          }
        } else throw new Error('当前任务组不支持该操作。');
        this.store.assertUpdateIdle('supervisor');
        g.startedMs ??= Date.now();
        delete g.endedMs;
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

  /** Replace just the current pointer. Earlier rounds remain in dispatches,
   * never in the resident group snapshot. Called inside the child insert. */
  follow(parent:DispatchRecord,child:DispatchRecord,instanceId:string,blockedByReview:boolean,directGrant=false):void {
    if(!parent.batchId || !parent.instanceId)return;
    const g=this.rows.get(parent.batchId);
    if(!g || !scopeMatches(g,{conversationId:parent.conversationId,cwd:parent.sourceCwd})) {
      if(parent.reviewTarget) throw new Error('审查所属任务组已移除，请新建审查。');
      if(parent.workspaceKind==='worktree' && parent.mode==='write'){
        if(!this.rows.archivedWriter(parent.dispatchId,parent.instanceId))
          throw new Error('原任务组已移除，无法核实前置来源，请保留改动并重新派单。');
        child.checkoutOwner={dispatchId:parent.dispatchId,instanceId:parent.instanceId};
      }
      return; // An archived group must never be revived by a normal conversation.
    }
    const t=g.tasks.find(t=>t.dispatchId===parent.dispatchId && t.instanceId===parent.instanceId);
    if(!t || t.stopping || g.removed || g.withdrawn || g.silentStop ||
       g.status==='stopping' || g.status==='awaiting') {
      throw new Error('该组已停止或成员已更换，请查看最新轮次或新建会话。');
    }
    if(t.reviewStale || parent.reviewStale)throw new Error('审查已过期，请在协作总览重新审查。');
    const waiting = this.waitingOnInput(g,t);
    if (!waiting) this.dependencies(g,t);
    if (t.codeFrom && (!parent.codeSource || t.resultStale || parent.resultStale)) {
      throw new Error('前置代码已更新，原工作树未同步，请核对改动后重新派单。');
    }
    const actual=this.rows.state(parent.dispatchId);
    if(!actual || actual.instanceId!==t.instanceId || !terminal(actual.status))throw new Error('成员仍在运行或已更换。');
    const policy=this.checkPolicy(g);
    if(terminal(g.status)){
      if(this.rows.list().length>=MAX_GROUPS) throw new Error('活动任务组已达上限，稍后再试。');
      this.store.withdrawBatchNotification(g.batchId,g.revision);
      g.owner=this.owner;g.pid=process.pid;g.birth=birth;
      g.manualOnly=child.notifyParent===false;
      delete g.endedMs;
    }else if(!alive(g.pid,g.birth)){
      throw new Error('任务组正在恢复，请稍后重试。');
    }
    if(child.notifyParent!==false)g.manualOnly=false;
    if (g.tasks.some(other=>other.status==='starting' && !other.instanceId && other.dependsOn.includes(t.id))) {
      throw new Error('正在交接本轮结果，请在前置交接完成后重试。');
    }
    if (parent.reviewTarget && g.tasks.some(w=>w.id===t.reviewOf && w.deferred)) {
      throw new Error('开发成员已有写入追问排队，请更新代码后复审。');
    }
    if(child.mode==='write' && g.tasks.some(r=>r.reviewOf===t.id && r.deferred))blockedByReview=true;
    child.batchId=g.batchId;
    child.batchMemberId=t.id;
    const reason=waiting ? '等待前置任务结束' : blockedByReview ? '等待只读审查结束' : this.capacity(policy,t.dispatchId,g);
    if(reason){
      t.prior={dispatchId:t.dispatchId,instanceId:parent.instanceId,continuation:t.continuation,directGrant:t.directGrant};
      t.queueOrder=g.revision+1;
    }
    t.directGrant=directGrant;
    g.previousTokens+=actual.tokens;
    t.turnCount=(t.turnCount||1)+1;
    t.previousTokens=(t.previousTokens||0)+actual.tokens;
    t.tokens=0;
    t.instanceId=instanceId;
    t.dispatchId=child.dispatchId;
    // Never copy an unbounded message (or re-run an interrupted follow-up as
    // a fresh task in a different checkout). The dispatch holds the full text.
    t.prompt=child.prompt.slice(0,32768);
    t.runner=this.owner;
    t.continuation=true;
    t.status='running';
    delete t.error;
    delete t.currentStep;
    delete t.effectiveSandbox;
    delete t.effectiveApproval;
    if(reason){
      child.status='pending';
      child.startedMs=null;
      child.memberQueued=true;
      t.status='pending';
      t.currentStep=reason;
      t.deferred=true;
      this.assertNoWaitCycle(g);
    }else this.replaceOutput(g,t);
    g.status='running';
    delete g.message;
    this.rows.save(g);
    this.wake();
  }

  // Results already produced from an older version remain readable in
  // history. They cannot be presented as fresh or consumed by a new job.
  private expireDependentResults(g:Group,source:Task) {
    const affected=new Set([source.id]);
    for(let i=0;i<g.tasks.length;i++){
      const size=affected.size;
      for(const t of g.tasks){
        if(affected.has(t.id) || !t.dependsOn.some(id=>affected.has(id)))continue;
        affected.add(t.id);
        if(!t.instanceId || t.reviewStale || t.status==='aborted')continue;
        // Pending follow-ups have not consumed anything yet. Invalidate
        // the previous result so activation refreshes its dependency context.
        if(t.deferred && t.prior) {
          this.rows.expireResult(t.prior.dispatchId,t.prior.instanceId);
          continue;
        }
        t.resultStale=true;
        if(terminal(t.status))this.rows.expireResult(t.dispatchId,t.instanceId);
      }
      if(size===affected.size)break;
    }
  }

  private replaceOutput(g:Group,t:Task) {
    delete t.resultStale;
    if(t.config.mode==='write')this.invalidateReviews(g,t);
    this.expireDependentResults(g,t);
  }

  private invalidateReviews(g:Group,writer:Task) {
    for(const t of g.tasks) {
      if(t.reviewOf!==writer.id || !t.instanceId)continue;
      // The reviewer may already have committed while the owner still shows it
      // as running. The database row is authoritative inside this transaction.
      const actual=this.rows.state(t.dispatchId);
      if(actual?.instanceId!==t.instanceId || !terminal(actual.status))continue;
      if(!t.reviewStale)this.rows.expire(t.dispatchId,t.instanceId);
      t.reviewStale=true;
    }
  }

  /** Recheck the writer captured before CLI discovery under BEGIN IMMEDIATE. */
  private verifyReview(g:Group,t:Task,target?:ReviewTarget):void {
    if(!target && !t.reviewOf)return;
    const writer=g.tasks.find(dep=>dep.id===t.reviewOf);
    // Pending messages have not changed any files. Readers ahead of a queued
    // write still own the last completed version of the author's work.
    const w=writer?.deferred && writer.prior
      ? {...writer,...writer.prior,status:this.rows.state(writer.prior.dispatchId)?.status} : writer;
    const source=w && this.rows.state(w.dispatchId);
    if(!target || !w || w.id!==target.memberId || w.dispatchId!==target.dispatchId ||
       w.instanceId!==target.instanceId || w.config.mode!=='write' ||
       w.status!=='completed' || source?.status!=='completed' || source.instanceId!==target.instanceId ||
       source.workspaceKind==='discarded' || source.conversationId!==g.conversationId || source.sourceCwd!==g.cwd) {
      throw new Error('审查目标轮次已变化，请重新核对。');
    }
  }

  activateFollowUp(rec:DispatchRecord,authorized:boolean):void {
    const g=this.read({conversationId:rec.conversationId,cwd:rec.sourceCwd},rec.batchId!);
    const t=g.tasks.find(item=>item.dispatchId===rec.dispatchId && item.instanceId===rec.instanceId);
    if(!t?.deferred || t.stopping || g.status==='stopping' || g.removed || g.withdrawn ||
       g.owner!==this.owner || t.status!=='pending')throw new MemberCancelled('排队的追问已取消。');
    if(!authorized && !t.directGrant)throw new Error('工作区授权已失效，追问未发送。请核对目录后手动重发。');
    const blocked=this.capacity(this.checkPolicy(g),rec.dispatchId,g);
    if(blocked)throw new CapacityChanged(blocked);
    if(this.waitingOnInput(g,t))throw new CapacityChanged('等待前置任务结束');
    this.dependencies(g,t);
    if(t.codeFrom && t.prior && this.rows.state(t.prior.dispatchId)?.meta.resultStale)
      throw new DependencyChanged('前置代码已更新，请核对原工作树后重新派单。');
    this.verifyReview(g,t,rec.reviewTarget);
    this.replaceOutput(g,t);
    t.status='running';
    t.runner=this.owner;
    delete t.deferred;
    delete t.prior;
    delete t.queueOrder;
    delete t.currentStep;
    this.rows.save(g);
  }

  markReviewStale(scope:BatchScope,groupId:string,id:string,instance:string) {
    if (this.closed || this.store.isClosed)return false;
    return this.store.tryWrite(()=>{
      const g=this.rows.get(groupId);
      const t=g?.tasks.find(t=>t.dispatchId===id && t.instanceId===instance);
      if(!g || !scopeMatches(g,scope) || !t?.reviewOf || t.reviewStale || !terminal(t.status))return;
      this.store.withdrawBatchNotification(g.batchId,g.revision);
      this.rows.expire(id,instance);
      t.reviewStale=true;
      this.expireDependentResults(g,t);
      if(g.status==='completed')g.message='代码已变化，请重新审查。';
      this.rows.save(g);
    });
  }

  // A second panel can cancel while the native process is still starting.
  // Return the scope-limited directory grant only for the exact live instance.
  checkRunningMember(scope:BatchScope,batchId:string,dispatchId:string,instanceId:string):boolean {
    const g=this.read(scope,batchId);
    const t=g.tasks.find(t=>t.dispatchId===dispatchId);
    if (this.closed || !t || !instanceId || t.instanceId!==instanceId || t.runner!==this.owner ||
        t.stopping || g.status==='stopping' || g.removed || terminal(g.status) ||
        !['starting','running'].includes(t.status)) throw new MemberCancelled('任务组或成员已停止，未发送指令。');
    return t.continuation ? t.directGrant===true : g.directoryGrant===true;
  }

  // Invoked by the coordinator in the dispatch insertion / pending approval
  // transaction, after slow CLI lookups and before spawning any writer.
  assertCanLaunch(dispatchId:string,batchId:string,instanceId:string,target?:ReviewTarget,seed?:ReviewTarget):void {
    const g=this.rows.get(batchId);
    const t=g?.tasks.find(t=>t.dispatchId===dispatchId);
    if (this.closed || !g || !t || t.stopping || !instanceId || g.removed || g.withdrawn || g.status==='stopping' || !alive(g.pid,g.birth) ||
        !((t.status==='starting' && g.owner===this.owner && !t.instanceId) ||
          ((t.status==='pending' || t.status==='starting') && t.instanceId===instanceId))) {
      throw new Error('任务组已停止或排队状态已改变，未启动任务。');
    }
    if (g.tasks.some(member=>member.instanceId && this.store.dispatchVersion(member.dispatchId)?.instanceId!==member.instanceId)) {
      throw new Error('关联任务已删除或替换，未启动新的任务。');
    }
    const policy=this.checkPolicy(g);
    const blocked=this.capacity(policy,dispatchId,g);
    if (blocked) throw new CapacityChanged(blocked);
    this.dependencies(g,t);
    this.verifyReview(g,t,target);
    if(target)t.reviewTurn=target.turn;
    if(seed) {
      const writer=g.tasks.find(w=>w.id===seed.memberId);
      if(t.config.mode!=='write' || t.config.workspace==='in-place' || writer?.instanceId!==seed.instanceId ||
          writer.dispatchId!==seed.dispatchId || writer.status!=='completed' || writer.resultStale)
        throw new DependencyChanged('工作树交接期间前置版本已变化。');
      t.codeFrom=seed.memberId;
    }
    t.instanceId=instanceId;
    t.runner=this.owner;
    this.rows.save(g);
    this.wake();
  }

  // A write waits for previously queued readers. Include those reverse
  // edges when admitting a follow-up, inside the child insert transaction.
  private assertNoWaitCycle(g:Group):void {
    const queued=g.tasks.filter(t=>t.deferred && !t.stopping);
    const visiting=new Set<string>(), seen=new Set<string>();
    const visit=(t:Task)=>{
      if(seen.has(t.id))return;
      if(visiting.has(t.id))throw new Error('这条追问会导致循环等待，未加入队列。请等现有追问结束再发送。');
      visiting.add(t.id);
      for(const dep of queued) {
        if(this.waitsFor(t,dep) || (t.config.mode==='write' && dep.reviewOf===t.id))visit(dep);
      }
      visiting.delete(t.id);
      seen.add(t.id);
    };
    queued.forEach(visit);
  }

  private waitsFor(t:Task,dep:Task):boolean {
    return t.dependsOn.includes(dep.id) &&
      !(dep.deferred && t.reviewOf===dep.id && t.instanceId) &&
      ['pending','queued','starting','running'].includes(dep.status);
  }

  private waitingOnInput(g:Group,t:Task):boolean {
    return g.tasks.some(dep=>this.waitsFor(t,dep));
  }

  private dependencies(g:Group,t:Task): Dependency[] {
    return t.dependsOn.map(id=>{
      const current=g.tasks.find(task=>task.id===id);
      // A review already queued before a later write keeps its original target.
      const dep=current?.deferred && current.prior && t.instanceId && t.reviewOf===id
        ? {...current,...current.prior} : current;
      const state=dep?.instanceId && this.rows.state(dep.dispatchId);
      if (!dep || dep.reviewStale || dep.resultStale || !state || state.meta.reviewStale || state.meta.resultStale || state.instanceId!==dep.instanceId || state.conversationId!==g.conversationId ||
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
      g.endedMs ??= Date.now();
      g.status=g.tasks.every(t=>t.status==='completed') ? 'completed'
        : g.status!=='stopping' && !g.withdrawn && g.tasks.some(t=>t.status==='failed'||t.blockedByReview) ? 'failed' : 'aborted';
      if (g.status==='completed') {
        if(g.tasks.some(t=>t.codeFrom && t.resultStale))g.message='前置代码已更新，请保留工作树并重新派单。';
        else if(g.tasks.some(t=>t.reviewStale))g.message='代码已变化，请重新审查。';
        else if(g.tasks.some(t=>t.resultStale))g.message='前置结果已更新，请进入标记的成员对话重新核对。';
        else delete g.message;
      }
      if (g.status==='failed') g.message=g.tasks.some(t=>t.codeFrom && t.resultStale)
        ? '前置代码已更新，请保留已有改动，核对来源后重新派单。' : g.tasks.some(t=>t.reviewStale)
        ? '代码已变化，复审前暂停后续任务。' : g.tasks.some(t=>t.status==='failed' && t.continuation)
          ? '追问失败，请进入原成员会话核对后重新发送。' : '部分任务失败。仅重试失败的成员及其受阻的下游任务。';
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
    if (!wasDone && terminal(g.status) && !g.removed && !g.silentStop && !g.manualOnly &&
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
          if (this.lastLaunch?.dispatchId===t.dispatchId && this.lastLaunch.deferred) {
            t.status='queued';
            g.message=this.lastLaunch.error;
            changed=true;
            continue;
          }
          if(this.lastLaunch?.dispatchId===t.dispatchId && this.lastLaunch.blocked){
            t.status='blocked';t.blockedByReview=true;t.error=this.lastLaunch.error;
            changed=true;continue;
          }
          if(this.lastLaunch?.dispatchId===t.dispatchId && this.lastLaunch.stale)t.reviewStale=true;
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
      if(t.deferred && t.prior && actual.status==='aborted' && !g.silentStop && !g.withdrawn && !g.removed && g.status!=='stopping'){
        const prev=this.rows.state(t.prior.dispatchId);
        if(prev && prev.instanceId===t.prior.instanceId && terminal(prev.status) &&
           prev.sourceCwd===g.cwd && prev.conversationId===g.conversationId) {
          this.stopping.delete(t.instanceId);
          Object.assign(t,t.prior);
          t.status=prev.status;t.tokens=prev.tokens;t.turnCount=Math.max(1,(t.turnCount||2)-1);
          t.previousTokens=Math.max(0,(t.previousTokens||0)-prev.tokens);
          g.previousTokens=Math.max(0,g.previousTokens-prev.tokens);
          t.effectiveSandbox=prev.meta.effectiveSandbox;t.effectiveApproval=prev.meta.effectiveApproval;
          t.reviewStale=prev.meta.reviewStale;t.resultStale=prev.meta.resultStale;
          t.error=prev.error||undefined;t.prompt='';
          delete t.deferred;delete t.queueOrder;delete t.prior;delete t.currentStep;delete t.runner;delete t.stopping;
          changed=true;
          continue;
        }
      }
      if(actual.status==='running' || terminal(actual.status)) {
        for(const field of ['workdir','workspaceKind','effectiveSandbox','effectiveApproval','reviewStale'] as const) {
          const value=field==='workdir'?actual.workdir:field==='workspaceKind'?actual.workspaceKind:actual.meta[field];
          if(value!==undefined && t[field]!==value){ Object.assign(t,{[field]:value});changed=true; }
        }
      }
      if (actual.status!==t.status) {
        changed=true;
        t.status=actual.status;
        t.tokens=actual.tokens;
        if (actual.error) t.error=actual.error;
      }
      if (terminal(t.status)) {
        if(t.resultStale && !actual.meta.resultStale)this.rows.expireResult(t.dispatchId,t.instanceId);
        if(actual.meta.resultStale && !t.resultStale){t.resultStale=true;changed=true;}
        this.stopping.delete(t.instanceId);
        delete t.runner;
        delete t.deferred;delete t.prior;delete t.queueOrder;
        delete t.currentStep;
        delete t.stopping;
        if (t.status!=='failed') t.prompt='';
      }
      const withdraw = t.status==='pending' && g.owner===this.owner && (g.status==='stopping' || t.stopping || g.removed || g.withdrawn);
      const interrupt = t.status==='running' && t.runner===this.owner && (g.status==='stopping' || t.stopping);
      if ((withdraw || interrupt) && !this.stopping.has(t.instanceId)) {
        stops.push({scope:scopeOf(g), id:t.dispatchId, instanceId:t.instanceId, batchId:g.batchId});
      }
    }
    if (g.owner!==this.owner || g.status==='stopping') return changed;
    if(changed)for(const t of g.tasks)if(t.reviewStale || t.resultStale)this.expireDependentResults(g,t);
    // Propagate failures transitively, even for reverse-ordered DAGs.
    let blocked=false;
    do {
      blocked=false;
      for (const task of g.tasks) {
        if (task.status!=='queued') continue;
        const failed=g.tasks.find(t=>task.dependsOn.includes(t.id) && (['failed','blocked','aborted'].includes(t.status) || t.reviewStale || t.resultStale));
        if (failed) {
          task.status='blocked';
          task.blockedByReview=!!(failed.reviewStale || failed.resultStale || failed.blockedByReview);
          task.error=task.blockedByReview ? '等待前置审查更新。' : '前置任务「'+failed.id+'」未成功。';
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
        const pending=g.tasks.filter(t=>t.status==='pending' && t.deferred && !t.stopping && !this.waitingOnInput(g,t))
          .sort((a,b)=>(a.queueOrder||0)-(b.queueOrder||0))
          .find(t=>t.config.mode!=='write' || (!g.tasks.some(r=>r.reviewOf===t.id && r.deferred) &&
            (!t.workdir || this.hooks.canResume?.(t.workdir)!==false)));
        if(pending && !this.capacity(policy,pending.dispatchId,g)) {
          launch={group:g,task:pending,deps:[],resume:true};
          continue;
        }
        const writing=g.serializeWrites && g.tasks.some(t=>t.config.mode==='write' &&
          ['starting','pending','running'].includes(t.status));
        const task=queued.find(t=>(!writing || t.config.mode!=='write') &&
          (!t.serialAfter || t.serialAfter.every(id=>g.tasks.some(p=>p.id===id && (terminal(p.status)||p.status==='blocked')))) &&
          t.dependsOn.every(id=>g.tasks.some(d=>d.id===id && d.status==='completed' &&
            (!d.reviewOf || !g.tasks.some(w=>w.id===d.reviewOf && w.deferred)))));
        if (!task) continue;
        const msg=this.capacity(policy,'',g);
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

  private async launch({group,task,deps,resume}: Launch) {
    if(resume && task.instanceId && this.hooks.resume) {
      await this.hooks.resume(task.dispatchId,task.instanceId);
      return;
    }
    let failure='', deferred=false, stale=false, blocked=false;
    try {
      await this.hooks.launch(group.batchId,{
        id:task.id,title:task.title,recheck:task.recheck,reviewOf:task.reviewOf,codeFrom:task.codeFrom,dispatchId:task.dispatchId,prompt:task.prompt,dependsOn:task.dependsOn,
        config:task.config,notifyParent:task.notifyParent,
      },scopeOf(group),deps);
    } catch(err) {
      deferred=err instanceof CapacityChanged;
      stale=!!task.reviewOf && err instanceof ReviewChanged;
      blocked=err instanceof DependencyChanged;
      failure=String(err instanceof Error ? err.message : err).slice(0,360);
    }
    this.lastLaunch={dispatchId:task.dispatchId,error:failure,deferred,stale,blocked};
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
        if(!work.launch.resume)this.rerun=true;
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
