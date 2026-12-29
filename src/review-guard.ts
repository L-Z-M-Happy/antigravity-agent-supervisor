import type { CodeSource, DispatchRecord, ReviewTarget } from './types.js';
import type { BatchScope, BatchTaskView, BatchView } from './automation-types.js';
import type { SupervisorStore } from './store.js';
import { assertProjectIdentity, assertWorktreeIdentity } from './project-identity.js';
import { reviewFingerprint, reviewManifest } from './review-evidence.js';
import { ReviewChanged, DependencyChanged } from './batches.js';

export interface ReviewInput {
  target:ReviewTarget;
  codeSource?:CodeSource;
  workdir:string;
  workspaceKind:DispatchRecord['workspaceKind'];
  worktreeIdentity?:string;
  baseCommit:string;
  manifest:string;
}

type Invalidate = (group:string,id:string,instance:string)=>void;
// A queued turn has reserved the member slot but has not superseded its
// previous output. Block new consumers until it starts or is withdrawn.
export class SourcePending extends DependencyChanged {}
class SourceMerged extends DependencyChanged {}
interface ReviewVerification {
  status:'matched'|'stale'|'unverified';
  checkedAtMs?:number;
  reason?:string;
}

/** Bounded asynchronous checks. Never hash inside the SQLite writer lock. */
export class ReviewGuard {
  private readonly shutdown = new AbortController();
  private readonly waiting:(()=>void)[]=[];
  private active=0;
  private checking=false;
  private verifying=false;
  private lastCheck=new Map<string,number>();
  constructor(private readonly store:SupervisorStore) {}

  close() {
    this.shutdown.abort();
    this.lastCheck.clear();
    for (const wake of this.waiting.splice(0)) wake();
  }

  async fingerprint(dir:string,budget?:AbortSignal):Promise<string> {
    const signal=budget ? AbortSignal.any([this.shutdown.signal,budget]) : this.shutdown.signal;
    signal.throwIfAborted();
    if(this.active>=2) {
      if(this.waiting.length>=32)throw new Error('等待核验的目录较多，请稍后重试。');
      await new Promise<void>((resolve,reject)=>{
        const wake=()=>{signal.removeEventListener('abort',cancel);resolve();};
        const cancel=()=>{
          const index=this.waiting.indexOf(wake);
          if(index>=0)this.waiting.splice(index,1);
          reject(signal.reason);
        };
        this.waiting.push(wake);
        if(budget)signal.addEventListener('abort',cancel,{once:true});
      });
    } else this.active++;
    try {
      signal.throwIfAborted();
      return await reviewFingerprint(dir,signal);
    } finally {
      const next=this.waiting.shift();
      if(next)next(); else this.active--;
    }
  }

  // Follow immutable creator references, including through failed retries and
  // forks. Only accept records from the original scope and incarnation.
  sources(scope:BatchScope, source?:CodeSource, finishing=false) {
    const chain: Array<{dir:string; base:string; ref:CodeSource}>=[];
    const group=source && this.store.batchRows.get(source.batchId);
    const changed=()=>new DependencyChanged('前置代码已变化，原工作树未同步。请保留改动并重新派单。');
    while (source) {
      if(chain.length>=16 || !source.tree || !source.version)throw changed();
      const ref=source;
      if(ref.inPlace && !ref.rawVerified)throw new DependencyChanged('旧版原地交接缺少逐字节核验记录，请保留工作树并重新派单。');
      const row=this.store.batchRows.state(ref.dispatchId);
      if(!row || row.instanceId!==ref.instanceId || row.batchId!==ref.batchId || row.meta.batchMemberId!==ref.memberId ||
          row.conversationId!==scope.conversationId || row.sourceCwd!==scope.cwd ||
          (ref.inPlace ? row.workspaceKind!=='in-place' || row.workdir!==scope.cwd : row.workspaceKind!=='worktree') ||
          row.mode!=='write' || row.status!=='completed' || row.meta.resultStale || row.meta.reviewStale)throw changed();
      if(group){
        let item=group.tasks.find(t=>t.id===ref.memberId);
        if(item?.deferred && item.status==='pending' &&
            item.prior?.instanceId===ref.instanceId && item.prior.dispatchId===ref.dispatchId) {
          if(!finishing)throw new SourcePending('上游追问仍在排队，请等待启动或撤销后再核对。');
          // A running consumer finishes against the generation it actually
          // read. Activation removes prior and invalidates all dependents.
          if(item.turnCount!==ref.turn+1 || item.workdir!==row.workdir)throw changed();
          item={...item,...item.prior,status:row.status,turnCount:ref.turn};
        }
        if(group.batchId!==ref.batchId || group.conversationId!==scope.conversationId || group.cwd!==scope.cwd ||
           !item || item.dispatchId!==ref.dispatchId || item.instanceId!==ref.instanceId || (item.turnCount||1)!==ref.turn ||
           item.status!=='completed' || item.resultStale || item.reviewStale || (item.codeFrom && !row.meta.codeSource))throw changed();
      } else if(!this.store.batchRows.archivedWriter(ref.dispatchId,ref.instanceId,ref.turn) ||
          this.store.findLatestInLineage(ref.dispatchId)?.instanceId!==ref.instanceId)throw changed();
      assertWorktreeIdentity(row);
      chain.push({dir:row.workdir,base:row.baseCommit,ref});
      source=row.meta.codeSource;
    }
    return chain;
  }

  async checkSources(rec:DispatchRecord, finishing=false):Promise<void> {
    await this.checkChain({conversationId:rec.conversationId,cwd:rec.sourceCwd},rec.codeSource,undefined,finishing);
  }

  async checkChain(scope:BatchScope,source?:CodeSource,checked=new Map<string,string>(),finishing=false):Promise<void> {
    if(!source)return;
    for(const {dir,ref} of this.sources(scope,source,finishing)){
      const version=checked.get(dir) ?? await this.fingerprint(dir);
      checked.set(dir,version);
      if(ref.inPlace && this.merged(ref,version))throw new SourceMerged('原地上游已合回分支，请重新核对组合结果。');
      if(version!==ref.version)
        throw new DependencyChanged('上游工作树已变更，请保留改动并重新派单。');
    }
    this.sources(scope,source,finishing);
  }

  async prepare(scope:BatchScope,batchId:string,writer:{dispatchId:string;instanceId:string;id:string},
    turn:number, recheck:boolean, reviewedVersion?:string):Promise<ReviewInput> {
    const rec=this.store.getDispatch(writer.dispatchId);
    if(!rec || rec.batchId!==batchId || rec.instanceId!==writer.instanceId || rec.batchMemberId!==writer.id ||
       rec.sourceCwd!==scope.cwd || rec.conversationId!==scope.conversationId || rec.status!=='completed' ||
       rec.mode!=='write' || rec.workspaceKind==='discarded' ||
       (rec.workdir!==scope.cwd && rec.workspaceKind!=='worktree')) {
      throw new Error('原写入任务或工作树已移除、未完成或不属于本组，无法交接代码。');
    }
    assertProjectIdentity(rec.sourceCwd,rec.sourceIdentity);
    assertWorktreeIdentity(rec);
    if(rec.resultStale || rec.reviewStale)throw new DependencyChanged('上游结果已过期。');
    if(!rec.codeSource && this.store.batchRows.get(batchId)?.tasks.find(t=>t.id===writer.id)?.codeFrom)
      throw new Error('旧工作树缺少上游版本记录，无法确认代码来源，请核对后重新派单。');
    if(rec.codeSource)await this.checkSources(rec);
    const version=await this.fingerprint(rec.workdir);
    if(!recheck && version!==(reviewedVersion || rec.outputVersion)) {
      throw new ReviewChanged('写入结束后代码发生变化或缺少版本，请核对后重新审查。');
    }
    return {
      codeSource:rec.codeSource,
      target:{memberId:writer.id,dispatchId:rec.dispatchId,instanceId:writer.instanceId,turn,version},
      workdir:rec.workdir,workspaceKind:rec.workspaceKind,worktreeIdentity:rec.worktreeIdentity,baseCommit:rec.baseCommit,
      manifest:'本轮为只读审查，当前工作目录就是上游第 '+turn+' 轮的实际工作目录。请直接读取实际文件并结合以下变更清单核对。'+
        (recheck?'这是重新审查，代码可能已变化，清单仅代表上游当时的改动。':'')+'\n'+reviewManifest(rec),
    };
  }

  // Bind both ends of a handoff. Never scan a path provided by the caller or
  // apply a check from an earlier turn to the replacement that now owns its ID.
  private binding(scope:BatchScope,group:BatchView,review:BatchTaskView) {
    const current=(item:BatchTaskView)=>{
      if(!item.instanceId || item.status!=='completed' || item.reviewStale || item.resultStale)return;
      const row=this.store.batchRows.state(item.dispatchId);
      if(row && row.instanceId===item.instanceId && row.meta.batchMemberId===item.id &&
          row.sourceCwd===scope.cwd && row.conversationId===scope.conversationId &&
          row.status==='completed' && !row.meta.reviewStale && !row.meta.resultStale &&
          row.workspaceKind!=='discarded' && row.workdir===item.workdir)return row;
    };
    const row=current(review);
    const target=row?.meta.reviewTarget;
    const writer=group.tasks.find(t=>t.id===review.reviewOf);
    if(!row || !target?.version || !writer || target.memberId!==writer.id ||
        target.dispatchId!==writer.dispatchId || target.instanceId!==writer.instanceId ||
        target.turn!==writer.turnCount || target.turn!==review.reviewTurn ||
        writer.config.mode!=='write' || review.config.mode!=='read-only')return;
    const source=current(writer);
    if(!source || source.workdir!==row.workdir || source.workspaceKind!==row.workspaceKind ||
        (row.workdir!==scope.cwd && row.workspaceKind!=='worktree'))return;
    if(writer.codeFrom && !source.meta.codeSource)return;
    let chain;
    try { chain=this.sources(scope,source.meta.codeSource); }
    catch { return; }
    const key=JSON.stringify([review.dispatchId,review.instanceId,writer.dispatchId,writer.instanceId,
      target.turn,target.version,row.workdir,chain]);
    return {key,dir:row.workdir,version:target.version,chain,target};
  }

  // A verified sibling patch changes main without changing the snapshots
  // already copied to other branches. Never certify the combined output on
  // the strength of the old review, or invalidate a separate merge by polling.
  private merged(target:ReviewTarget,version?:string){
    return !!version && this.store.batchRows.siblingMerge(target.dispatchId,target.instanceId,target.version)?.current===version;
  }

  // Explicit acceptance checks bypass the panel's sampling/cooldown. All
  // directories share a deadline and the same two slots as normal handoffs.
  async verify(scope:BatchScope,read:()=>BatchView,invalidate:Invalidate) {
    const initial=read();
    const bindings=new Set<string>();
    const scans=new Map<string,{version:string;checkedAtMs:number}>();
    const dirs=new Set<string>();
    for(const task of initial.tasks)if(task.reviewOf){
      const target=this.binding(scope,initial,task);
      if(target){
        bindings.add(target.key);dirs.add(target.dir);
        for(const parent of target.chain)dirs.add(parent.dir);
      }
    }
    const busy=this.verifying;
    const budget=AbortSignal.timeout(10_000);
    if(!busy && dirs.size){
      this.verifying=true;
      const pending=dirs.values();
      const worker=async()=>{
        for(const dir of pending){
          if(budget.aborted || this.shutdown.signal.aborted)return;
          const version=await this.fingerprint(dir,budget).catch(()=>'');
          if(version && !budget.aborted)scans.set(dir,{version,checkedAtMs:Date.now()});
        }
      };
      try{await Promise.all([worker(),worker()]);}finally{this.verifying=false;}
    }
    this.shutdown.signal.throwIfAborted();
    let batch=read();
    const report=(task:BatchTaskView):ReviewVerification=>{
      if(task.reviewStale || task.resultStale)return {status:'stale',reason:'审查或前置结果已过期。'};
      const target=this.binding(scope,batch,task);
      if(!target || !bindings.has(target.key))return {status:'unverified',reason:'审查尚未完成或关联的轮次、实例或目录已变化。'};
      for(const parent of target.chain){
        const checked=scans.get(parent.dir);
        if(!checked)return {status:'unverified',reason:'无法核实上游代码版本。'};
        if(parent.ref.inPlace && this.merged(parent.ref,checked.version))
          return {status:'unverified',reason:'主目录已合回分支，请核对组合结果并重新测试。'};
        if(checked.version!==parent.ref.version)return {status:'stale',reason:'继承的上游代码已变化。'};
      }
      const scan=scans.get(target.dir);
      if(!scan)return {status:'unverified',reason:busy?'已有核验正在进行。':
        budget.aborted?'本次核验超时。':'无法完整核验审查目录。'};
      if(target.dir===scope.cwd && this.merged(target.target,scan.version))
        return {status:'unverified',reason:'主目录已合回分支，请核对组合结果并重新测试。'};
      return {status:scan.version===target.version?'matched':'stale',checkedAtMs:scan.checkedAtMs};
    };
    // Persist confirmed changes, then re-read: invalidation can also expire
    // other reviews transitively. A busy database must never imply a match.
    let changed=false;
    for(const t of batch.tasks)if(t.reviewOf && t.instanceId && !t.reviewStale && !t.resultStale &&
        report(t).status==='stale'){
      invalidate(batch.batchId,t.dispatchId,t.instanceId);
      changed=true;
    }
    if(changed)batch=read();
    const tasks=batch.tasks.map(t=>{
      if(!t.reviewOf)return t;
      const reviewVerification=report(t);
      if(reviewVerification.status==='stale' && !t.reviewStale && !t.resultStale){
        // Suppress the old result in summarize() even if persistence is busy.
        reviewVerification.reason='目录版本已变化，过期标记尚未保存。';
        return {...t,reviewStale:true,reviewVerification};
      }
      return {...t,reviewVerification};
    });
    const reviews=tasks.filter(t=>'reviewVerification' in t);
    return {...batch,tasks,reviewsVerified:reviews.length ?
      reviews.every(t=>t.reviewVerification.status==='matched') : undefined};
  }

  // Coalesce by directory; no periodic timer, no read of full prompts or patches.
  async audit(scope:BatchScope,groups:BatchView[],invalidate:Invalidate,force=false) {
    if(this.checking || this.shutdown.signal.aborted)return;
    const targets=new Map<string,Array<{id:string;instance:string;version:string;group:string}>>();
    for(const group of groups)for(const t of group.tasks){
      if(!t.reviewOf || !t.instanceId || t.reviewStale || t.status!=='completed')continue;
      if(t.workdir && Date.now()-(this.lastCheck.get(t.workdir)||0)<(force?1500:20000))continue;
      if(targets.size>=(force?2:1) && t.workdir && !targets.has(t.workdir))continue;
      const current=this.store.batchRows.state(t.dispatchId);
      const version=current?.meta.reviewTarget?.version;
      if(!current || current.instanceId!==t.instanceId || current.workspaceKind==='discarded' || !version ||
        current.conversationId!==scope.conversationId || current.sourceCwd!==scope.cwd)continue;
      if(Date.now()-(this.lastCheck.get(current.workdir)||0)<(force?1500:20000))continue;
      if(!current.meta.codeSource && group.tasks.some(w=>w.id===t.reviewOf && w.codeFrom)){
        invalidate(group.batchId,t.dispatchId,t.instanceId);
        continue;
      }
      const entries=targets.get(current.workdir)||[];
      entries.push({id:t.dispatchId,instance:t.instanceId,version,group:group.batchId});
      targets.set(current.workdir,entries);
    }
    if(!targets.size)return;
    this.checking=true;
    try{
      const checked=new Map<string,string>();
      for(const [dir,entries] of [...targets].slice(0,force?2:1)){
        if(this.shutdown.signal.aborted)return;
        this.lastCheck.set(dir,Date.now());
        if(this.lastCheck.size>256)this.lastCheck.delete(this.lastCheck.keys().next().value!);
        const version=await this.fingerprint(dir).catch(()=>'');
        if(this.shutdown.signal.aborted || this.store.isClosed)return;
        if(!version)continue;
        checked.set(dir,version);
        for(const t of entries){
          const row=this.store.batchRows.state(t.id);
          if(row?.instanceId!==t.instance)continue;
          if(dir===scope.cwd && row.meta.reviewTarget && this.merged(row.meta.reviewTarget,version))continue;
          let matches=t.version===version;
          if(matches && row.meta.codeSource){
            try { await this.checkChain(scope,row.meta.codeSource,checked); }
            catch (error) {
              // A cancelled reservation restores the same member and files.
              // A transient scan failure is also not evidence of a new version.
              if(error instanceof SourcePending || !(error instanceof DependencyChanged))continue;
              if(error instanceof SourceMerged)continue;
              matches=false;
            }
          }
          if(this.shutdown.signal.aborted || this.store.isClosed)return;
          if(!matches)invalidate(t.group,t.id,t.instance);
        }
      }
    }finally{this.checking=false;}
  }
}
