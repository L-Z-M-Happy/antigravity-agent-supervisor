import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildSync } from 'esbuild';

const temp=mkdtempSync(join(tmpdir(),'supervisor-batches-'));
after(()=>rmSync(temp,{recursive:true,force:true}));
const module=join(temp,'batches.mjs');
buildSync({
  stdin:{resolveDir:fileURLToPath(new URL('../src/',import.meta.url)),
    contents:"export {BatchManager} from './batches.ts';export {SupervisorStore} from './store.ts';"},
  bundle:true,platform:'node',format:'esm',target:'node22',outfile:module,
});
const {BatchManager,SupervisorStore}=await import(pathToFileURL(module));
async function wait(predicate,label) {
  for(let i=0;i<300;i++){
    if(predicate()) return;
    await delay(10);
  }
  assert.fail('Timed out: '+label);
}

function fixture(t) {
  const data=mkdtempSync(join(temp,'case-'));
  const scope={conversationId:'A',cwd:data};
  const policy={confirmEach:false,maxConcurrent:2,minFreeMiB:0,revision:11};
  const launched=[],stopped=[],finished=[],connections=[];
  const connect=(overrides={})=>{
    const store=new SupervisorStore(data);
    const row=(id,status='running')=>({
      dispatchId:id,conversationId:scope.conversationId,parentDispatchId:'',executor:status==='pending'?'':'codex',
      status,mode:'read-only',prompt:'task',title:id,sourceCwd:data,workdir:data,workspaceKind:'in-place',
      workspaceModeRequested:'',baseCommit:'',model:'demo',effort:'high',codexSpeed:'inherit',
      codexSandbox:'read-only',codexApproval:'never',opencodeAgent:'',nativeSessionId:'',nativeTurnId:'',
      events:[],diffs:[],contextUsage:null,tokens:null,finalMessage:'',error:'',compactingState:'idle',
      compactingError:'',createdMs:Date.now(),updatedMs:Date.now(),startedMs:null,endedMs:null,revision:1,
    });
    const launch=async (batchId,task,bound,deps,status='running')=>{
      const instance=randomUUID();
      store.withWriteLock(()=>{
        manager.assertCanLaunch(task.dispatchId,batchId,instance);
        store.createDispatch({...row(task.dispatchId,status),batchId},instance);
      });
      launched.push({batchId,id:task.id,did:task.dispatchId,bound,deps});
      return {status,executor:'codex'};
    };
    const manager=new BatchManager(store,{
      launch,
      stop:async(id,bound,instance)=>{
        assert.equal(bound.conversationId,scope.conversationId);
        assert.equal(instance,store.dispatchVersion(id).instanceId);
        stopped.push(id);
        store.updateDispatch(id,d=>{d.status='aborted';});
      },
      mode:()=> 'balanced',
      policy:()=>policy,
      finished:(s,g)=>finished.push(g),
      ...overrides,
    });
    // These scheduling tests approve via the same transition as the panel.
    const submit=manager.submit.bind(manager);
    manager.submit=(bound,request)=>{
      const b=submit(bound,request);
      return b.status==='awaiting' && !policy.confirmEach
        ? manager.control(bound,b.batchId,'approve',b.revision) : b;
    };
    const input=(batchId,n=2)=>{
      const config={executor:'codex',model:'demo',effort:'high',permission:'read-only',workspace:'auto',
        agent:'',role:'review',mode:'read-only',codexSandbox:'read-only',codexApproval:'never',
        schemaVersion:2,settingsRevision:store.getChatSettings(scope.conversationId).updatedMs};
      return {batchId,title:'Review',requestFingerprint:'fingerprint-'+batchId,
        tasks:Array.from({length:n},(_,i)=>({id:''+i,dispatchId:batchId+'-'+i,prompt:'secret prompt '+i,config,dependsOn:[],notifyParent:true}))};
    };
    const finish=(did,status='completed',tokens=10)=>{
      store.updateDispatch(did,d=>{
        d.status=status;d.tokens={total:tokens};d.finalMessage='large answer';
      });
      manager.wake();
    };
    const group=id=>manager.get(scope,id);
    const action=(id,op)=>manager.control(scope,id,op,group(id).revision);
    connections.push({manager,store});
    return {manager,store,group,input,finish,action,launch,row};
  };
  t.after(()=>{
    for(const {manager,store} of connections) manager.shutdown();
    for(const {store} of connections) store.close();
  });
  return {policy,scope,connect,launched,stopped,finished};
}

test('batch approvals bind the original revision and directory and do not leak prompts',async t=>{
  const {scope,connect,policy,launched,finished}=fixture(t);
  const {manager,store,input,group,action,finish,row}=connect();
  policy.confirmEach=true;
  const request=input('batch');
  const awaiting=manager.submit(scope,request);
  assert.equal(awaiting.status,'awaiting');
  assert.equal(awaiting.tasks[0].prompt,'secret prompt 0');
  assert.equal(manager.replay(scope,'batch',request.requestFingerprint).revision,awaiting.revision);
  assert.throws(()=>manager.replay(scope,'batch','different'),/占用/);
  const otherScope={...scope,cwd:mkdtempSync(join(scope.cwd,'child-'))};
  assert.throws(()=>manager.submit(otherScope,request),/占用/);
  assert.deepEqual(manager.list({...scope,conversationId:'B'}),[]);
  assert.throws(()=>manager.get({...scope,conversationId:'B'},'batch'),/找不到/);
  assert.throws(()=>manager.control(otherScope,'batch','approve',awaiting.revision),/找不到/);
  assert.throws(()=>store.createDispatch(row('batch-0')),/保留/);
  await delay(15);
  assert.equal(launched.length,0);
  action('batch','approve');
  assert.throws(()=>manager.control(scope,'batch','approve',awaiting.revision),/状态已变化/);
  await wait(()=>launched.length===2,'two launches');
  finish('batch-0'); finish('batch-1');
  await wait(()=>group('batch').status==='completed','finish');
  assert.equal(group('batch').totalTokens,20);
  assert.equal(finished.length,1);
  assert.equal(JSON.stringify(group('batch')).includes('secret prompt'),false);
  assert.equal(manager.submit(scope,request).status,'completed');
  assert.equal(launched.length,2);
  assert.equal(store.batchRows.isBusy(),false);
});

test('failed members and blocked dependents retry in order without rerunning successful peers',async t=>{
  const {scope,connect,launched,finished}=fixture(t);
  const {manager,input,group,action,finish,store}=connect();
  const spec=input('review',4);
  spec.tasks[0].dependsOn=['1'];
  spec.tasks[1].dependsOn=['2'];
  manager.submit(scope,spec);
  await wait(()=>launched.length===2,'two independent workers');
  assert.deepEqual(launched.map(t=>t.id),['2','3']);
  finish('review-2','failed',7);finish('review-3');
  await wait(()=>group('review').status==='failed','failed stage');
  assert.deepEqual(group('review').tasks.map(t=>t.status),['blocked','blocked','failed','completed']);
  action('review','retry');
  await wait(()=>launched.length===3,'retry');
  assert.equal(launched.at(-1).id,'2');
  assert.notEqual(launched.at(-1).did,'review-2');
  const next=launched.at(-1).did;
  finish(next);
  await wait(()=>launched.length===4,'first dependent');
  assert.deepEqual(launched.at(-1).deps,[{id:'2',dispatchId:next,instanceId:store.dispatchVersion(next).instanceId}]);
  finish(launched.at(-1).did);
  await wait(()=>launched.length===5,'last dependent');
  assert.equal(launched.at(-1).id,'0');
  assert.deepEqual(launched.at(-1).deps.map(d=>d.id),['1']);
  finish(launched.at(-1).did);
  await wait(()=>group('review').status==='completed','retried group complete');
  assert.equal(group('review').totalTokens,47);
  assert.equal(finished.length,2);
  assert.deepEqual(launched.map(t=>t.id),['2','3','2','1','0']);
});

test('cycles, missing references, overlarge requests and stale settings are rejected before any launches',async t=>{
  const {scope,connect,policy,launched}=fixture(t);
  const {manager,input,action,store}=connect();
  const a=input('bad');
  a.tasks[0].dependsOn=['1'];a.tasks[1].dependsOn=['0'];
  assert.throws(()=>manager.submit(scope,a),/循环/);
  a.tasks[1].dependsOn=['missing'];
  assert.throws(()=>manager.submit(scope,a),/不存在/);
  a.tasks[1].dependsOn=[];a.tasks[0].prompt='x'.repeat(128*1024);
  assert.throws(()=>manager.submit(scope,a),/128/);
  assert.throws(()=>manager.submit(scope,input('too-many',17)),/16/);
  assert.deepEqual(manager.list(scope),[]);
  policy.confirmEach=true;
  manager.submit(scope,input('stale'));
  store.saveChatSettings('A',{codexSandbox:'read-only'});
  assert.throws(()=>action('stale','approve'),/授权/);
  manager.submit(scope,input('changed'));
  store.saveChatSettings('A',{workspaceMode:'worktree'});
  assert.throws(()=>action('changed','approve'),/授权/);
  action('stale','stop'); action('changed','stop');
  await delay(15);
  assert.equal(launched.length,0);
});

test('two connections share running and starting capacity and a cross-window stop fences a delayed start',async t=>{
  const {scope,connect,policy,launched,stopped}=fixture(t);
  policy.maxConcurrent=1;
  let release;
  const hold=new Promise(resolve=>{release=resolve;});
  const a=connect({launch:async(...args)=>{await hold;return a.launch(...args);}});
  const b=connect();
  a.manager.submit(scope,a.input('slow'));
  await wait(()=>a.group('slow').tasks[0].status==='starting','reservation');
  b.manager.submit(scope,b.input('other'));
  await wait(()=>b.group('other').message?.includes('并发'),'other blocked');
  assert.equal(launched.length,0);
  b.action('slow','stop');
  release(); b.manager.wake();
  await wait(()=>launched.length===1,'slot freed');
  assert.equal(a.group('slow').status,'aborted');
  assert.equal(launched[0].batchId,'other');
  assert.equal(b.store.dispatchVersion('slow-0'),null);
  a.action('other','stop');
  b.manager.wake();
  await wait(()=>stopped.length===1,'active interrupted');
  b.manager.wake();
  await wait(()=>b.group('other').status==='aborted','cancelled group');
  assert.equal(launched.length,1);
  assert.equal(stopped.length,1);
  assert.equal(b.store.batchRows.isBusy(),false);
});

test('memory guard, confirmation-time capacity, and revocation are rechecked inside the dispatch transaction',async t=>{
  const {scope,connect,policy,launched}=fixture(t);
  policy.minFreeMiB=Number.MAX_SAFE_INTEGER;
  const a=connect({launch:(...args)=>a.launch(...args,'pending')});
  a.manager.submit(scope,a.input('held',1));
  await wait(()=>a.group('held').message?.includes('内存'),'memory pressure');
  assert.equal(launched.length,0);
  policy.minFreeMiB=0;a.manager.wake();
  await wait(()=>a.group('held').tasks[0].status==='pending','directory grant');
  const instance=a.store.dispatchVersion('held-0').instanceId;
  const confirm=()=>a.store.withWriteLock(()=>a.manager.assertCanLaunch('held-0','held',instance));
  policy.maxConcurrent=1;
  a.store.createDispatch(a.row('manual'));
  assert.throws(confirm,/并发/);
  a.finish('manual');
  a.store.saveChatSettings('A',{codexSandbox:'read-only'});
  assert.throws(confirm,/授权/);
  await wait(()=>a.group('held').status==='stopping','revocation');
  a.manager.wake();
  await wait(()=>a.store.dispatchVersion('held-0').status==='aborted','pending withdrawn');
});

test('cleanup cannot resurrect prior instances and shutdown never automatically replays the queue',async t=>{
  const {scope,connect,policy,launched}=fixture(t);
  policy.maxConcurrent=1;
  const a=connect();
  a.manager.submit(scope,a.input('clean',1));
  await wait(()=>launched.length===1,'first');
  a.finish(launched[0].did);
  await wait(()=>a.group('clean').status==='completed','completed');
  const instance=a.group('clean').tasks[0].instanceId;
  a.store.deleteDispatch(launched[0].did);
  a.manager.prune([instance]);
  assert.deepEqual(a.manager.list(scope),[]);
  policy.minFreeMiB=Number.MAX_SAFE_INTEGER;
  a.manager.submit(scope,a.input('reboot'));
  a.manager.shutdown();
  const b=connect();
  policy.minFreeMiB=0;b.manager.wake();
  await delay(20);
  assert.equal(b.group('reboot').status,'aborted');
  assert.equal(launched.length,1);
});

test('revoked waiting plans expire, release update blocks, and dismiss drops history without touching tasks',async t=>{
  const {scope,connect,policy,launched}=fixture(t);
  policy.confirmEach=true;
  const {manager,store,input,group,action}=connect();
  manager.submit(scope,input('awaiting'));
  assert.ok(store.batchRows.isBusy());
  assert.throws(()=>action('awaiting','dismiss'),/停止/);
  store.saveChatSettings('A',{codexSandbox:'read-only'});
  manager.wake();
  await wait(()=>group('awaiting').status==='aborted','invalidated');
  assert.ok(group('awaiting').tasks.every(t=>!t.prompt));
  assert.equal(store.batchRows.isBusy(),false);
  action('awaiting','dismiss');
  assert.equal(manager.list(scope).length,0);
  assert.equal(launched.length,0);
  manager.submit(scope,input('expired'));
  const g=store.batchRows.get('expired');
  g.createdMs-=3600000;store.batchRows.save(g);
  manager.wake();
  await wait(()=>group('expired').status==='aborted','expired');
  assert.equal(store.batchRows.isBusy(),false);
});

test('pruning an active group leaves its running siblings alone but stops its queue from continuing',async t=>{
  const {scope,connect,launched,stopped}=fixture(t);
  const {manager,store,input,group,finish}=connect();
  manager.submit(scope,input('prune',3));
  await wait(()=>launched.length===2 && group('prune').tasks[0].status==='running','capacity filled');
  const instance=store.dispatchVersion('prune-0').instanceId;
  finish('prune-0');
  store.deleteDispatch('prune-0');
  manager.prune([instance]);
  await delay(20);
  assert.equal(launched.length,2);
  assert.equal(stopped.length,0);
  assert.equal(store.getDispatchStatus('prune-1'),'running');
  finish('prune-1');
  await wait(()=>!manager.list(scope).length,'group cleaned');
  assert.equal(store.batchRows.isBusy(),false);
  assert.equal(launched.length,2);
});

test('preflight failure keeps retry instructions until a user dismisses and clears its reservation',async t=>{
  const {scope,connect,launched,finished}=fixture(t);
  const {manager,store,input,group,action}=connect({launch:async ()=>{throw Error('catalog changed');}});
  manager.submit(scope,input('fail',1));
  await wait(()=>group('fail').status==='failed','failure');
  assert.equal(group('fail').tasks[0].error,'catalog changed');
  assert.ok(group('fail').tasks[0].prompt);
  assert.equal(finished.length,1);
  assert.equal(launched.length,0);
  assert.equal(store.batchRows.isBusy(),false);
  action('fail','dismiss');
  assert.equal(store.batchRows.get('fail'),undefined);
});

test('a stale approval or stop cannot target a replacement batch with the same name',async t=>{
  const {scope,connect,policy,launched}=fixture(t);
  const {manager,input,action,group}=connect();
  policy.confirmEach=true;
  const first=manager.submit(scope,input('same'));
  action('same','stop');
  action('same','dismiss');
  const replacement=manager.submit(scope,input('same'));
  assert.notEqual(replacement.revision,first.revision);
  for (const op of ['approve','stop']) {
    assert.throws(()=>manager.control(scope,'same',op,first.revision),/已变化/);
  }
  await delay(20);
  assert.equal(group('same').status,'awaiting');
  assert.equal(launched.length,0);
});

test('revocation withdraws queued work and preserves independently running tasks and their locks',async t=>{
  const {scope,connect,policy,launched,stopped}=fixture(t);
  const a=connect();
  policy.maxConcurrent=1;
  a.manager.submit(scope,a.input('revoked'));
  await wait(()=>a.group('revoked').tasks[0].status==='running','first running');
  a.store.saveChatSettings('A',{codexSandbox:'read-only'});
  a.manager.wake();
  await wait(()=>a.group('revoked').tasks[1].status==='aborted','queue withdrawn');
  assert.equal(a.store.batchRows.booked(),1);
  assert.equal(stopped.length,0);
  a.finish('revoked-0');
  await wait(()=>a.group('revoked').status==='aborted','running sibling finished');
  assert.equal(a.store.batchRows.isBusy(),false);
  assert.throws(()=>a.action('revoked','retry'),/授权/);
  assert.equal(launched.length,1);
});

test('the window that confirmed a directory receives stop intents issued by the original owner',async t=>{
  const {scope,connect,stopped}=fixture(t);
  const owner=connect({launch:(...args)=>owner.launch(...args,'pending')});
  const runner=connect();
  owner.manager.submit(scope,owner.input('handover',1));
  await wait(()=>owner.group('handover').tasks[0].status==='pending','waiting for grant');
  const id='handover-0';
  runner.store.withWriteLock(()=>{
    runner.manager.assertCanLaunch(id,'handover',runner.store.dispatchVersion(id).instanceId);
    runner.store.updateDispatch(id,d=>{d.status='running';d.executor='codex';});
  });
  owner.manager.wake();
  await wait(()=>owner.group('handover').tasks[0].status==='running','other window executing');
  owner.action('handover','stop');
  await wait(()=>stopped.length===1,'stop in execution window');
  owner.manager.wake();
  await wait(()=>!owner.store.batchRows.isBusy(),'group released');
  assert.equal(stopped[0],id);
});

test('a tighter resource limit during a slow start requeues the reservation without losing the task',async t=>{
  const {scope,policy,connect,launched}=fixture(t);
  let first=true;
  const a=connect({launch:async(...args)=>{
    if(first){first=false;policy.minFreeMiB=Number.MAX_SAFE_INTEGER;}
    return a.launch(...args);
  }});
  a.manager.submit(scope,a.input('delayed',1));
  await wait(()=>a.group('delayed').message?.includes('内存'),'requeued');
  assert.equal(a.group('delayed').tasks[0].status,'queued');
  assert.equal(a.store.batchRows.booked(),0);
  policy.minFreeMiB=0;a.manager.wake();
  await wait(()=>launched.length===1,'one launch after recovery');
  a.finish('delayed-0');
  await wait(()=>a.group('delayed').status==='completed','complete');
});
