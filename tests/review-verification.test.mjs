import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildSync } from 'esbuild';

const temp=fs.mkdtempSync(path.join(os.tmpdir(),'supervisor-verification-'));
after(()=>fs.rmSync(temp,{recursive:true,force:true}));
const bundle=path.join(temp,'guard.mjs');
buildSync({entryPoints:[fileURLToPath(new URL('../src/review-guard.ts',import.meta.url))],
  platform:'node',format:'esm',target:'node22',bundle:true,outfile:bundle});
const {ReviewGuard}=await import(pathToFileURL(bundle));

// Use actual directory fingerprints but control the lightweight batch rows so
// that replacement, cancellation and expiry can be injected during the scan.
async function fixture(t,paths=['a']){
  const scope={conversationId:'chat',cwd:fs.mkdtempSync(path.join(temp,'project-'))};
  const group={batchId:'group',status:'completed',tasks:[]};
  const rows=new Map();
  const guard=new ReviewGuard({batchRows:{state:id=>rows.get(id)}});
  t.after(()=>guard.close());
  const add=(id,workdir,mode,extra={})=>{
    const task={id,dispatchId:'dispatch-'+id,instanceId:'instance-'+id,turnCount:1,config:{mode},
      status:'completed',workdir,workspaceKind:'worktree',...extra};
    group.tasks.push(task);
    rows.set(task.dispatchId,{conversationId:scope.conversationId,sourceCwd:scope.cwd,workdir,
      status:task.status,instanceId:task.instanceId,workspaceKind:task.workspaceKind,meta:{batchMemberId:id}});
    return task;
  };
  for(const [i,name] of paths.entries()){
    const workdir=path.join(scope.cwd,name);
    fs.mkdirSync(workdir,{recursive:true});
    const writer=add('w'+i,workdir,'write');
    const review=add('r'+i,workdir,'read-only',{reviewOf:writer.id,reviewTurn:1});
    rows.get(review.dispatchId).meta.reviewTarget={memberId:writer.id,dispatchId:writer.dispatchId,
      instanceId:writer.instanceId,turn:1,version:await guard.fingerprint(workdir)};
  }
  const read=()=>structuredClone(group);
  const invalidate=(batch,id,instance)=>{
    assert.equal(batch,group.batchId);
    const task=group.tasks.find(t=>t.dispatchId===id);
    assert.equal(task.instanceId,instance);
    task.reviewStale=true;
    return true;
  };
  const verify=()=>guard.verify(scope,read,invalidate);
  return {scope,guard,group,rows,read,verify,invalidate};
}
const statuses=batch=>batch.tasks.filter(t=>t.reviewOf).map(t=>t.reviewVerification.status);

test('explicit checks cover all directories, deduplicate paths and bypass the ordinary sample cooldown',async t=>{
  const {scope,guard,group,verify,invalidate}=await fixture(t,['a','b','c','a']);
  const scan=guard.fingerprint.bind(guard);
  const calls=[];
  let active=0,peak=0;
  guard.fingerprint=async(...args)=>{
    calls.push(args[0]);peak=Math.max(peak,++active);
    try{return await scan(...args);}finally{active--;}
  };
  await guard.audit(scope,[group],invalidate,true);
  assert.equal(calls.length,2);
  calls.length=0;
  const batch=await verify();
  assert.equal(batch.reviewsVerified,true);
  assert.deepEqual(statuses(batch),Array(4).fill('matched'));
  assert.ok(batch.tasks.filter(t=>t.reviewOf).every(t=>t.reviewVerification.checkedAtMs>0));
  assert.ok(batch.tasks.filter(t=>!t.reviewOf).every(t=>!('reviewVerification' in t)));
  assert.equal(calls.length,3);
  assert.equal(new Set(calls).size,3);
  assert.equal(peak,2);
  fs.writeFileSync(path.join(group.tasks[4].workdir,'after.txt'),'edited');
  const changed=await verify();
  assert.deepEqual(statuses(changed),['matched','matched','stale','matched']);
  assert.equal(changed.tasks[5].reviewStale,true);
  assert.equal(changed.reviewsVerified,false);
});

test('unreadable, stale, unfinished, unbound and discarded reviews never count as matched',async t=>{
  const {group,rows,verify}=await fixture(t,['a','b','c','d','e','f']);
  fs.rmdirSync(group.tasks[0].workdir);
  group.tasks[3].resultStale=true;
  group.tasks[5].status='running';
  rows.get(group.tasks[7].dispatchId).sourceCwd='/other';
  rows.get(group.tasks[8].dispatchId).workspaceKind='discarded';
  delete rows.get(group.tasks[11].dispatchId).meta.reviewTarget;
  const batch=await verify();
  assert.equal(batch.reviewsVerified,false);
  assert.deepEqual(statuses(batch),['unverified','stale','unverified','unverified','unverified','unverified']);
  assert.equal(batch.tasks[1].reviewStale,undefined);
  assert.ok(batch.tasks[1].reviewVerification.reason);
  group.tasks=group.tasks.filter(t=>!t.reviewOf);
  assert.equal((await verify()).reviewsVerified,undefined);
});

test('a changed reviewer, writer, target version or result cannot inherit in-flight verification',async t=>{
  const {guard,group,rows,verify}=await fixture(t,['a','b','c','d']);
  const scan=guard.fingerprint.bind(guard);
  guard.fingerprint=async(...args)=>{
    const version=await scan(...args);
    for(const item of [group.tasks[1],group.tasks[2]]){
      rows.get(item.dispatchId).instanceId=item.instanceId='replacement-'+item.id;
    }
    rows.get(group.tasks[3].dispatchId).meta.reviewTarget.instanceId=group.tasks[2].instanceId;
    rows.get(group.tasks[5].dispatchId).meta.reviewTarget.version='different';
    group.tasks[7].resultStale=true;
    return version;
  };
  const batch=await verify();
  assert.equal(batch.tasks[1].instanceId,'replacement-r0');
  assert.deepEqual(statuses(batch),['unverified','unverified','unverified','stale']);
  assert.equal(batch.reviewsVerified,false);
  assert.ok(batch.tasks.every(t=>!t.reviewStale));
});

test('overlapping explicit requests cannot duplicate scans or report an unchecked success',async t=>{
  const {guard,verify}=await fixture(t);
  const scan=guard.fingerprint.bind(guard);
  let release;
  const blocked=new Promise(resolve=>{release=resolve;});
  let scans=0;
  guard.fingerprint=async(...args)=>{scans++;await blocked;return scan(...args);};
  const first=verify();
  try{
    const other=await verify();
    assert.equal(other.reviewsVerified,false);
    assert.deepEqual(statuses(other),['unverified']);
    assert.equal(scans,1);
  }finally{release();}
  assert.equal((await first).reviewsVerified,true);
});

test('a busy store cannot hide a measured change or resurrect a dependent review',async t=>{
  const {scope,guard,read,group,invalidate,verify}=await fixture(t,['a','b']);
  fs.writeFileSync(path.join(group.tasks[0].workdir,'changed'),'updated');
  const busy=await guard.verify(scope,read,()=>false);
  assert.equal(group.tasks[1].reviewStale,undefined);
  assert.equal(busy.tasks[1].reviewStale,true);
  assert.match(busy.tasks[1].reviewVerification.reason,/尚未保存/);
  assert.equal(busy.reviewsVerified,false);
  const saved=await guard.verify(scope,read,(...args)=>{
    invalidate(...args);
    group.tasks[3].resultStale=true;
  });
  assert.deepEqual(statuses(saved),['stale','stale']);
  assert.equal((await verify()).reviewsVerified,false);
});

test('a timed-out waiter gives back its queue position without consuming a fingerprint slot',async t=>{
  const {guard,scope}=await fixture(t);
  const controller=new AbortController();
  const scans=[guard.fingerprint(scope.cwd),guard.fingerprint(scope.cwd)];
  const pending=guard.fingerprint(scope.cwd,controller.signal);
  controller.abort();
  await assert.rejects(pending,{name:'AbortError'});
  const [a,b]=await Promise.all(scans);
  assert.equal(a,b);
  assert.equal(await guard.fingerprint(scope.cwd),a);
});
