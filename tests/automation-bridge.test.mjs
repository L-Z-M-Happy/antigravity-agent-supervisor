import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {setImmediate as tick} from 'node:timers/promises';
import {buildSync} from 'esbuild';

const dir = fs.mkdtempSync(path.join(os.tmpdir(),'supervisor-automation-'));
const oldHome = process.env.CODEX_HOME;
process.env.CODEX_HOME = dir;
after(() => {
  if(oldHome===undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME=oldHome;
  fs.rmSync(dir,{recursive:true,force:true});
});
const out=path.join(dir,'bridge.mjs');
buildSync({stdin:{resolveDir:fileURLToPath(new URL('../src/',import.meta.url)),
  contents:"export * from './codex-bridge.ts';export * from './opencode-bridge.ts';"},
  bundle:true,platform:'node',format:'esm',target:'node22',outfile:out});
const {CodexBridge,OpenCodeBridge}=await import(pathToFileURL(out));

function listener() {
  const done=[], questions=[];
  return {done,questions,callbacks:{
    onEvent(){},onDiffs(){},onSessionReady(){},onTextDelta(){},onUsage(){},onCompaction(){},
    onQuestion(q){questions.push(q);},onQuestionResolved(){},
    onDone(status,_,error){done.push({status,error});},
  }};
}

async function codex(t, change={}, opts={}, configRead) {
  const bridge=new CodexBridge();
  const client=Object.assign(new EventEmitter(),{
    stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough(),exitCode:null,signalCode:null,
  });
  const close=()=>{
    if(client.exitCode!==null) return;
    client.exitCode=0;
    client.stdout.end();
    client.emit('exit',0);
    client.emit('close',0);
  };
  t.after(close);
  client.stdin.once('end',close);
  bridge.detectCli=bridge.detectCliAsync=()=>({path:'mock-only'});
  bridge.spawnAppServer=()=>client;
  const messages=[], threadId='10000000-1000-4000-8000-100000000001', turnId='turn1';
  const emit=msg=>client.stdout.write(JSON.stringify(msg)+'\n');
  const sandbox={type:'workspaceWrite',writableRoots:[],networkAccess:false,excludeTmpdirEnvVar:true,excludeSlashTmp:true};
  client.stdin.on('data',data=>{
    const msg=JSON.parse(data);
    messages.push(msg);
    if(!msg.method||msg.id==null)return;
    if(msg.method==='config/read'){
      const result=configRead?.(msg.params.cwd);
      return queueMicrotask(()=>emit(result instanceof Error
        ? {id:msg.id,error:{message:result.message}} : {id:msg.id,result}));
    }
    const result=msg.method==='thread/start'||msg.method==='thread/resume'
      ? {thread:{id:threadId},model:'cx',cwd:dir,approvalPolicy:'on-request',approvalsReviewer:'user',reasoningEffort:'high',sandbox,...change}
      : msg.method==='turn/start'?{turn:{id:turnId,status:'inProgress'}}:{};
    queueMicrotask(()=>emit({id:msg.id,result}));
  });
  const {callbacks,done,questions}=listener();
  const handle=bridge.startTurn({dispatchId:'test',workdir:dir,mode:'write',prompt:'test',model:'cx',
    permissionProfile:'workspace-safe',sandbox:'workspace-write',approval:'on-request',effort:'high',...opts},callbacks);
  await tick();
  return {done,questions,emit,handle,messages,sandbox,threadId,turnId};
}

test('automatic Codex writes check uncached CLI defaults before thread creation and resume', async t=>{
  const inheritedPermissions={codexSandbox:'inherit',codexApproval:'inherit'};
  const valid={config:{sandbox_mode:'workspace-write',approval_policy:'on-request'}};
  for (const resumeSessionId of [undefined,'10000000-1000-4000-8000-100000000001']) {
    const opts={resumeSessionId,inheritedPermissions};
    for(const response of [new Error('busy'),{}, {config:{}},
      {config:{...valid.config,sandbox_mode:'read-only'}},
      {config:{...valid.config,approval_policy:'untrusted'}}]){
      const f=await codex(t,{},opts,()=>response);
      assert.deepEqual(f.messages.map(m=>m.method),['initialize','initialized','config/read']);
      assert.equal(f.done[0]?.status,'failed');
      assert.match(f.done[0].error,/权限/);
    }
    const ok=await codex(t,{},opts,()=>valid);
    assert.deepEqual(ok.messages.map(m=>m.method),['initialize','initialized','config/read',
      resumeSessionId?'thread/resume':'thread/start','turn/start']);
    assert.deepEqual(ok.messages[2].params,{cwd:dir,includeLayers:false});
  }
  const source=path.dirname(dir);
  const checkout=await codex(t,{}, {inheritedPermissions,permissionCwd:source},cwd=>cwd===source
    ? valid : {config:{...valid.config,sandbox_mode:'read-only'}});
  assert.deepEqual(checkout.messages.filter(m=>m.method==='config/read').map(m=>m.params.cwd),[source,dir]);
  assert.equal(checkout.done[0]?.status,'failed');
  assert.ok(!checkout.messages.some(m=>m.method==='thread/start'));
  const readOnly=await codex(t,{sandbox:{type:'readOnly',networkAccess:false},approvalPolicy:'never'},
    {inheritedPermissions,permissionProfile:'read-only',mode:'read-only',sandbox:'read-only',approval:'never'});
  assert.ok(!readOnly.messages.some(m=>m.method==='config/read'));
  assert.ok(readOnly.messages.some(m=>m.method==='turn/start'));
});

test('Codex drops unverified permissions from a legacy disk cache and marks it stale', async t=>{
  const cacheDir=fs.mkdtempSync(path.join(dir,'legacy-'));
  const bridge=new CodexBridge(cacheDir);
  t.after(()=>bridge.shutdownAndWait());
  fs.writeFileSync(path.join(cacheDir,'codex-inspect-cache.json'),JSON.stringify({
    status:{available:true,defaultSandbox:'workspace-write',defaultApproval:'on-request'},
    directory:dir,models:[{id:'demo'}],fetchedAtMs:Date.now(),
  }));
  const cached=await bridge.inspect(dir,false,{skipRefresh:true});
  assert.equal(cached.models[0].id,'demo');
  assert.equal(cached.status.codexConfigVerified,false);
  assert.equal(cached.status.defaultSandbox,null);
  assert.equal(cached.status.defaultApproval,null);
  assert.equal(cached.fetchedAtMs,0);
});

test('Codex catalog preserves unknown permissions; fresh checks read only the target config', async t=>{
  const bridge=new CodexBridge();
  t.after(()=>bridge.shutdownAndWait());
  bridge.detectCliAsync=async()=>({path:'mock-only'});
  const methods=[];
  let reply;
  bridge.withRpcSession=async (cwd,run)=>run(async (method,params)=>{
    methods.push(method);
    if (method==='config/read') {
      assert.equal(params.cwd,cwd);
      if(reply instanceof Error) throw reply;
      return reply;
    }
    return method==='model/list'?{data:[{id:'demo'}]}:{};
  });
  reply=new Error('busy');
  const result=await bridge.runInspect(dir,false,()=>{});
  assert.equal(result.models[0].id,'demo');
  assert.equal(result.status.codexConfigVerified,false);
  assert.equal(result.status.defaultSandbox,null);
  assert.equal(result.status.defaultApproval,null);
  methods.length=0;
  await assert.rejects(bridge.readPermissionDefaults(dir),/默认权限/);
  reply={config:{sandbox_mode:'workspace-write'}};
  assert.deepEqual(await bridge.readPermissionDefaults(dir),
    {codexConfigVerified:true,defaultSandbox:'workspace-write',defaultApproval:null});
  reply={config:{sandbox_mode:'read-only',approval_policy:'never'}};
  assert.equal((await bridge.readPermissionDefaults(dir)).defaultSandbox,'read-only');
  assert.deepEqual(methods,['config/read','config/read','config/read']);
});

test('automatic Codex tasks pin approval reviewer, restrict temporary roots and only allow single approvals',async t=>{
  const {messages,emit,questions,handle,sandbox,threadId,turnId}=await codex(t);
  const start=messages.find(m=>m.method==='thread/start').params;
  assert.equal(start.approvalsReviewer,'user');
  assert.equal(start.config['features.multi_agent'],false);
  assert.equal(start.config.model_reasoning_effort,'high');
  const turn=messages.find(m=>m.method==='turn/start').params;
  assert.deepEqual(turn.sandboxPolicy,sandbox);
  assert.equal(turn.model,'cx');
  assert.equal(turn.effort,'high');
  emit({id:45,method:'item/commandExecution/requestApproval',params:{threadId,turnId,command:'test'}});
  emit({id:46,method:'item/permissions/requestApproval',params:{threadId,turnId,permissions:{network:true}}});
  await tick();
  assert.equal(questions.length,2);
  for(const [i,choice] of ['acceptForSession','session'].entries()){
    assert.ok(!questions[i].options.some(o=>o.value===choice));
    await assert.rejects(handle.answerQuestion(questions[i].questionId,choice),/自动任务/);
    assert.equal(await handle.answerQuestion(questions[i].questionId,'decline'),true);
  }
});

test('Codex refuses to send an automatic prompt if the native sandbox, approval, directory or model changed',async t=>{
  for(const response of [{approvalPolicy:'never'},{approvalsReviewer:'auto_review'},{model:'other'},
      {cwd:path.dirname(dir)},{reasoningEffort:'low'},{sandbox:undefined},{sandbox:{type:'dangerFullAccess'}},
      {sandbox:{type:'workspaceWrite',networkAccess:false,excludeSlashTmp:true,excludeTmpdirEnvVar:true,writableRoots:['/other']}}]){
    const f=await codex(t,response);
    assert.ok(!f.messages.some(m=>m.method==='turn/start'));
    assert.equal(f.done[0]?.status,'failed');
    assert.match(f.done[0].error,/未确认/);
  }
});

async function opencode(t, options={}, changeSession=()=>{}, agentMode='primary'){
  const bridge=new OpenCodeBridge();
  const sessionId='session1';
  const rules=[{action:'*',resource:'*',effect:'allow'},{action:'read',resource:'*.env',effect:'ask'},
    {action:'edit',resource:'**/protected',effect:'deny'},{action:'bash',resource:'restricted',effect:'deny'}];
  const requests=[];
  const {callbacks,done,questions}=listener();
  const session={id:sessionId,time:{},location:{directory:dir}};
  bridge.ensureServer=async()=>{};
  bridge.warmLocation=async()=>{};
  bridge.isServerAlive=()=>true;
  bridge.getSessionContextUsage=async()=>null;
  bridge.getSessionDiff=async()=>[];
  bridge.apiRequest=async(method,url,body)=>{
    requests.push({method,url,body});
    if(url.startsWith('/api/agent?')) return {data:[{id:'demo',mode:agentMode,permissions:rules}]};
    if(url==='/api/session'){
      Object.assign(session,structuredClone(body));
      changeSession(session);
      return {data:session};
    }
    if(url.endsWith('/prompt'))return {data:{id:'message',sessionID:sessionId}};
    if(url.endsWith('/reply'))return {};
    if(url.endsWith('/inbox')||url.includes('/message?'))return {data:[]};
    if(url.endsWith('/'+sessionId))return {data:session};
    throw Error('unexpected path '+url);
  };
  t.after(()=>bridge.shutdown());
  const handle=bridge.startTurn({dispatchId:'batch',workdir:dir,title:'demo',prompt:'test',model:'provider/demo',
    variant:'max',agent:'demo',mode:'write',permissionProfile:'workspace-safe',...options},callbacks);
  await tick();
  const emit=(type,data={})=>bridge.handleSseBlock('data: '+JSON.stringify({type,data:{...data,sessionID:sessionId}}));
  return {done,questions,requests,session,emit,handle};
}

test('a changed project during the native session handshake prevents both prompts',async t=>{
  const opts={assertBeforePrompt(){throw Error('项目目录已变化');}};
  const cx=await codex(t,{},opts);
  assert.ok(cx.messages.some(m=>m.method==='thread/start'));
  assert.ok(!cx.messages.some(m=>m.method==='turn/start'));
  assert.match(cx.done[0]?.error,/项目目录已变化/);
  const oc=await opencode(t,opts);
  assert.ok(oc.requests.some(r=>r.url==='/api/session'));
  assert.ok(!oc.requests.some(r=>r.url.endsWith('/prompt')));
  assert.match(oc.done[0]?.error,/项目目录已变化/);
});

test('automatic OpenCode grants enforce original denials, require one-time edit and command review, and deny other tools',async t=>{
  const f=await opencode(t);
  const p=f.session.permissions;
  assert.deepEqual(p[0],{action:'*',resource:'*',effect:'deny'});
  for(const action of ['edit','bash']){
    assert.ok(p.some(r=>r.action===action&&r.effect==='ask'));
    assert.ok(p.some(r=>r.action===action&&r.effect==='deny'));
    assert.ok(!p.some(r=>r.action===action&&r.effect==='allow'));
  }
  assert.ok(p.some(r=>r.action==='shell'&&r.effect==='ask'));
  assert.ok(!p.some(r=>['subagent','external_directory','webfetch'].includes(r.action)));
  assert.ok(p.some(r=>r.action==='read'&&r.resource==='*.env'&&r.effect==='ask'));
  assert.ok(f.requests.some(r=>r.url.endsWith('/prompt')));
  f.emit('permission.asked',{id:'approval1',action:'edit',resources:['demo']});
  await tick();
  const [q]=f.questions;
  assert.deepEqual(q.options.map(o=>o.value),['once','reject']);
  await assert.rejects(f.handle.answerQuestion(q.questionId,'always'),/自动任务/);
  assert.ok(!f.requests.some(r=>r.url.endsWith('/reply')));
  assert.equal(await f.handle.answerQuestion(q.questionId,'once'),true);
  f.emit('session.execution.succeeded');await tick();
});

test('automatic OpenCode read-only tasks can use an approved primary role but no writable tools',async t=>{
  const f=await opencode(t,{mode:'read-only',permissionProfile:'read-only'});
  assert.ok(f.requests.some(r=>r.url.endsWith('/prompt')));
  assert.ok(!f.session.permissions.some(r=>['edit','write','bash','subagent'].includes(r.action)));
  f.emit('session.execution.succeeded');await tick();
});

test('OpenCode blocks an altered native acknowledgement, missing role, incompatible resume or elevated profile',async t=>{
  for(const args of [
    [{},s=>{s.permissions=[];}], [{},s=>{s.agent='other';}], [{},s=>{s.model.id='other';}],
    [{},s=>{s.model.variant='low';}], [{},s=>{delete s.location;}], [{},()=>{},'subagent'],
    [{resumeSessionId:'session1'}], [{permissionProfile:'workspace-auto'}],
    [{permissionProfile:'read-only',mode:'write'}],
  ]){
    const f=await opencode(t,...args);
    assert.ok(!f.requests.some(r=>r.url.endsWith('/prompt')));
    assert.equal(f.done[0]?.status,'failed');
  }
});
