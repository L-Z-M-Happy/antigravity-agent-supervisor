import type { DispatchRecord, ReviewTarget } from './types.js';
import type { BatchScope, BatchView } from './automation-types.js';
import type { SupervisorStore } from './store.js';
import { assertProjectIdentity, assertWorktreeIdentity } from './project-identity.js';
import { reviewFingerprint, reviewManifest } from './review-evidence.js';
import { ReviewChanged } from './batches.js';

export interface ReviewInput {
  target:ReviewTarget;
  workdir:string;
  workspaceKind:DispatchRecord['workspaceKind'];
  worktreeIdentity?:string;
  baseCommit:string;
  manifest:string;
}

/** Bounded asynchronous checks. Never hash inside the SQLite writer lock. */
export class ReviewGuard {
  private readonly shutdown = new AbortController();
  private readonly waiting:(()=>void)[]=[];
  private active=0;
  private checking=false;
  private lastCheck=new Map<string,number>();
  constructor(private readonly store:SupervisorStore) {}

  close() {
    this.shutdown.abort();
    this.lastCheck.clear();
    for (const wake of this.waiting.splice(0)) wake();
  }

  async fingerprint(dir:string):Promise<string> {
    const signal=this.shutdown.signal;
    signal.throwIfAborted();
    if(this.active>=2) {
      if(this.waiting.length>=32)throw new Error('等待核验的目录较多，请稍后重试。');
      await new Promise<void>(resolve=>this.waiting.push(resolve));
    } else this.active++;
    try {
      signal.throwIfAborted();
      return await reviewFingerprint(dir,signal);
    } finally {
      const next=this.waiting.shift();
      if(next)next(); else this.active--;
    }
  }

  async prepare(scope:BatchScope,batchId:string,writer:{dispatchId:string;instanceId:string;id:string},
    turn:number, recheck:boolean):Promise<ReviewInput> {
    const rec=this.store.getDispatch(writer.dispatchId);
    if(!rec || rec.batchId!==batchId || rec.instanceId!==writer.instanceId || rec.batchMemberId!==writer.id ||
       rec.sourceCwd!==scope.cwd || rec.conversationId!==scope.conversationId || rec.status!=='completed' ||
       rec.mode!=='write' || rec.workspaceKind==='discarded' ||
       (rec.workdir!==scope.cwd && rec.workspaceKind!=='worktree')) {
      throw new Error('原写入任务或工作树已移除、未完成或不属于本组，无法交接代码。');
    }
    assertProjectIdentity(rec.sourceCwd,rec.sourceIdentity);
    assertWorktreeIdentity(rec);
    const version=await this.fingerprint(rec.workdir);
    if(!recheck && (!rec.outputVersion || version!==rec.outputVersion)) {
      throw new ReviewChanged('写入结束后代码发生变化或缺少版本，请核对后重新审查。');
    }
    return {
      target:{memberId:writer.id,dispatchId:rec.dispatchId,instanceId:writer.instanceId,turn,version},
      workdir:rec.workdir,workspaceKind:rec.workspaceKind,worktreeIdentity:rec.worktreeIdentity,baseCommit:rec.baseCommit,
      manifest:'本轮为只读审查，当前工作目录就是上游第 '+turn+' 轮的实际工作目录。请直接读取实际文件并结合以下变更清单核对。'+
        (recheck?'这是重新审查，代码可能已变化，清单仅代表上游当时的改动。':'')+'\n'+reviewManifest(rec),
    };
  }

  // Coalesce by directory; no periodic timer, no read of full prompts or patches.
  async audit(scope:BatchScope,groups:BatchView[],invalidate:(group:string,id:string,instance:string)=>void,force=false) {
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
      const entries=targets.get(current.workdir)||[];
      entries.push({id:t.dispatchId,instance:t.instanceId,version,group:group.batchId});
      targets.set(current.workdir,entries);
    }
    if(!targets.size)return;
    this.checking=true;
    try{
      for(const [dir,entries] of [...targets].slice(0,force?2:1)){
        if(this.shutdown.signal.aborted)return;
        this.lastCheck.set(dir,Date.now());
        if(this.lastCheck.size>256)this.lastCheck.delete(this.lastCheck.keys().next().value!);
        const version=await this.fingerprint(dir).catch(()=>'');
        if(this.shutdown.signal.aborted || this.store.isClosed)return;
        for(const t of entries)if(t.version!==version)invalidate(t.group,t.id,t.instance);
      }
    }finally{this.checking=false;}
  }
}
