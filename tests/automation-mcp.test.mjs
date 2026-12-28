import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

async function fixture(t) {
  const data = fs.mkdtempSync(path.join(tmpdir(),'ags-batch-mcp-'));
  const cwd = path.join(data,'unbound-project');
  fs.mkdirSync(cwd);
  const env = {HOME:data,USERPROFILE:data,XDG_CONFIG_HOME:data,XDG_DATA_HOME:data,PATH:data,
    AGENT_SUPERVISOR_DATA_DIR:data,AGENT_SUPERVISOR_CONVERSATION_DB:path.join(data,'missing'),
    AGENT_SUPERVISOR_DISABLE_AUTO_CHECK:'1',CODEX_HOME:data};
  const client = new Client({name:'group-check',version:'1'});
  t.after(async()=>{await client.close();fs.rmSync(data,{recursive:true,force:true});});
  const scope = {conversation_id:'test',cwd};
  for(const executor of ['codex','opencode']) {
    const id=executor==='codex'?'cx':'lab/oc';
    fs.writeFileSync(path.join(data,executor+'-inspect-cache.json'),JSON.stringify({
      directory:cwd,fetchedAtMs:Date.now(),quota:{updatedMs:Date.now()},
      status:{available:true,codexConfigVerified:true,defaultModel:id,defaultSandbox:'workspace-write',defaultApproval:'on-request'},
      models:[{id,displayName:id,efforts:['low','high',executor==='codex'?'xhigh':'max']}],
      capabilities:{agents:[{id:'build',mode:'primary'},{id:'plan',mode:'primary'},{id:'explore',mode:'subagent'}]},
    }));
  }
  await client.connect(new StdioClientTransport({command:process.execPath,
    args:[fileURLToPath(new URL('../dist/server.mjs',import.meta.url))],env,cwd}));
  const call=async(name,args={})=>{
    const result=await client.callTool({name,arguments:{...scope,...args}});
    if(result.isError)throw Error(result.content[0].text);
    return result.structuredContent;
  };
  const ui={_ui_token:(await call('ui_handshake')).uiToken};
  const {policy:initial}=await call('automation_settings',ui);
  const policy={...initial,maxConcurrent:1,minFreeMiB:0};
  const job={batch_id:'review',title:'Review',
    tasks:[{id:'cx',executor:'codex',model:'cx',effort:'max',role:'review',prompt:'Task A'},
      {id:'oc',executor:'opencode',agent:'plan',effort:'max',model:'lab/oc',depends_on:['cx'],prompt:'Task B'}]};
  const hook=(name,args)=>JSON.parse(execFileSync(process.execPath,[
    fileURLToPath(new URL('../scripts/hook.mjs',import.meta.url)), 'pre-tool'],{
    input:JSON.stringify({conversationId:'test',workspacePaths:[],toolCall:{name,args}}),env,cwd,encoding:'utf8'}));
  return {client,scope,ui,call,policy,job,hook};
}

test('only open_supervisor appears in both Antigravity menus and supports empty input',async t=>{
  const {client}=await fixture(t);
  const {tools}=await client.listTools();
  const entries=tool=>tool._meta?.['com.google.antigravity/ui']?.entrypoints ?? [];
  const shortcuts=tools.flatMap(tool=>entries(tool).map(e=>[tool.name,e]));
  assert.deepEqual(shortcuts,[
    ['open_supervisor',{type:'aux_pane',title:'Agent监管器',hideFloatingComposer:true}],
    ['open_supervisor',{type:'global',title:'Agent监管器'}],
  ]);
  assert.deepEqual(tools.filter(t=>t._meta?.ui?.resourceUri || t._meta?.['ui/resourceUri']).map(t=>t.name),['open_supervisor']);
  assert.equal(tools.find(t=>t.name==='open_supervisor')._meta.ui.resourceUri,'ui://agent-supervisor/app.html');
  const opened=await client.callTool({name:'open_supervisor',arguments:{}});
  assert.ok(!opened.isError);
  assert.deepEqual(opened.structuredContent.batches,[]);
  assert.deepEqual(opened.structuredContent.tasks,[]);
});

test('opening a batch in the single pane uses the same scope, rules and reservation as dispatch_batch',async t=>{
  const {client,ui,call,policy,job}=await fixture(t);
  const launch={batch:job};
  assert.deepEqual(Object.keys(policy).sort(),['maxConcurrent','minFreeMiB','revision']);
  const missing=await client.callTool({name:'open_supervisor',arguments:launch});
  assert.ok(missing.isError);
  for (const invalid of [{...launch,prompt:'other'},{...launch,executor:'opencode'},{...launch,attachments:[]},
      {batch:{...job,tasks:[]}},{batch:{...job,conversation_id:'other'}},{batch:{...job,tasks:[{...job.tasks[0],model:'unapproved'}]}}]) {
    await assert.rejects(call('open_supervisor',invalid));
  }
  assert.deepEqual((await call('poll_state',ui)).batches,[]);
  const opened=await call('open_supervisor',launch);
  assert.equal(opened.batch.status,'awaiting');
  assert.equal(opened.batches[0].batchId,job.batch_id);
  assert.equal(opened.batch.tasks.length,2);
  assert.equal((await call('dispatch_batch',job)).batch.revision,opened.batch.revision);
  const view=await call('open_supervisor');
  assert.equal(view.batches.length,1);
  assert.equal(view.batches[0].revision,opened.batch.revision);
  assert.deepEqual(view.tasks,[]);
});

test('automation requires explicit panel consent, checks the full batch and never broadens legacy tool access',async t=>{
  const {client,ui,call,policy,job,hook}=await fixture(t);
  const {tools}=await client.listTools();
  for(const name of ['batch_control','automation_settings']) {
    assert.deepEqual(tools.find(x=>x.name===name)._meta.ui.visibility,['app']);
    assert.equal(hook('mcp_agent-supervisor_hub_'+name,{}).decision,'deny');
    assert.equal(hook('call_mcp_tool',{ServerName:'agent-supervisor_hub',ToolName:name,Arguments:{}}).decision,'deny');
  }
  for(const name of ['dispatch_batch','get_batch_status']) {
    const direct=hook('mcp_agent-supervisor_hub_'+name,{conversation_id:'wrong',_ui_token:'test'});
    assert.equal(direct.overwrite.conversation_id,'test');
    assert.equal(direct.overwrite._ui_token,'');
  }
  await assert.rejects(call('automation_settings',{policy}),/面板/);
  assert.ok(!tools.some(t=>t.name==='set_executor'));
  await assert.rejects(call('automation_settings',{...ui,policy:{...policy,enabled:true}}));
  await assert.rejects(call('automation_settings',{...ui,policy:{...policy,confirmEach:false}}));
  await assert.rejects(call('automation_settings',{...ui,policy:{...policy,maxConcurrent:99}}));
  const {policy:saved}=await call('automation_settings',{...ui,policy});
  await assert.rejects(call('automation_settings',{...ui,policy}),/另一窗口/);
  assert.equal((await call('list_models',{executor:'codex'})).automationPolicy.revision,saved.revision);
  const base=(await call('poll_state',ui)).settings;
  for(const patch of [{model:'missing-provider-prefix'},{effort:'mystery'},{agent:'explore'},
    {permission_profile:'workspace-safe'},{mode:'write'},{depends_on:['oc']},{codex_sandbox:'danger-full-access'}]){
    await assert.rejects(call('dispatch_batch',{...job,tasks:[job.tasks[0],{...job.tasks[1],...patch}]}));
  }
  assert.deepEqual((await call('poll_state',ui)).batches,[]);
  const {batch}=await call('dispatch_batch',job);
  assert.equal(batch.status,'awaiting');
  assert.equal(batch.tasks[0].config.effort,'xhigh');
  assert.equal(batch.tasks[1].config.effort,'max');
  assert.equal(batch.tasks[1].config.mode,'read-only');
  assert.equal((await call('dispatch_batch',job)).batch.revision,batch.revision);
  await assert.rejects(call('dispatch_batch',{...job,title:'different'}),/占用/);
  await assert.rejects(call('get_batch_status',{batch_id:job.batch_id,conversation_id:'wrong'}));
  assert.deepEqual((await call('poll_state',{...ui,conversation_id:'wrong'})).batches,[]);
  const confirm={action:'approve',revision:batch.revision,batch_id:job.batch_id};
  await assert.rejects(call('batch_control',confirm),/面板/);
  await assert.rejects(call('batch_control',{...ui,...confirm,revision:0}));
  assert.equal(batch.needsDirectoryGrant,true);
  await assert.rejects(call('batch_control',{...ui,...confirm}),/目录/);
  await assert.rejects(call('batch_control',{...ui,...confirm,authorize_directory:true,max_concurrent:2}),/并发/);
  const change={...ui,batch_id:batch.batchId,action:'edit',revision:batch.revision};
  await assert.rejects(call('batch_control',{...change,task:{...job.tasks[0],depends_on:['oc']}}),/循环/);
  const {batch:edited}=await call('batch_control',{...change,task:{...job.tasks[0],prompt:'Revised',title:'New title'}});
  assert.equal(edited.status,'awaiting');
  assert.equal(edited.tasks[0].title,'New title');
  assert.equal(edited.tasks[0].prompt,'Revised');
  await assert.rejects(call('batch_control',{...ui,...confirm,authorize_directory:true}),/变化/);
  assert.deepEqual((await call('poll_state',ui)).tasks,[]);
  const {batch:approved}=await call('batch_control',{...ui,...confirm,revision:edited.revision,authorize_directory:true});
  assert.equal(approved.status,'queued');
  await assert.rejects(call('batch_control',{...ui,...confirm,revision:edited.revision,authorize_directory:true}),/变化/);
  assert.deepEqual((await call('poll_state',ui)).settings,base);
});

test('single requests work without opt-in, use ordinary directory approval and never create a task group',async t=>{
  const {ui,call,job}=await fixture(t);
  const req={executor:'codex',model:'cx',effort:'max',role:'review',prompt:'Review',dispatch_id:'one'};
  const result=await call('open_supervisor',req);
  assert.equal(result.receipt.status,'pending');
  assert.equal(result.tasks[0].requestedExecutor,'codex');
  assert.equal(result.tasks[0].mode,'read-only');
  assert.equal(result.tasks[0].effort,'xhigh');
  assert.equal(result.tasks[0].model,'cx');
  assert.equal(result.tasks[0].needsWorkspaceConfirmation,true);
  assert.equal(result.batch,undefined);
  await assert.rejects(call('open_supervisor',{...req,dispatch_id:'two',mode:'write'}),/只读/);
  const single=await call('dispatch_batch',{...job,tasks:[job.tasks[1]].map(({depends_on,...t})=>t)});
  assert.equal(single.receipt.dispatchId,job.batch_id);
  assert.equal(single.receipt.requestedExecutor,'opencode');
  assert.deepEqual((await call('poll_state',ui)).batches,[]);
  assert.equal((await call('poll_state',ui)).settings.executor,'ask');
});

test('panel can revoke a missing directory group only under its exact recorded scope',async t=>{
  const {ui,scope,call,policy,job}=await fixture(t);
  await call('automation_settings',{...ui,policy});
  const {batch}=await call('dispatch_batch',job);
  fs.renameSync(scope.cwd,scope.cwd+'-moved');
  const req={...ui,action:'stop',batch_id:batch.batchId,revision:batch.revision};
  await assert.rejects(call('batch_control',{...req,conversation_id:'other'}));
  await assert.rejects(call('batch_control',{...req,cwd:scope.cwd+'-moved'}));
  await assert.rejects(call('batch_control',{...req,_ui_token:''}));
  await assert.rejects(call('batch_control',{...req,action:'approve'}));
  // The scheduler can observe the missing directory and revoke the pending
  // group before the panel's stop arrives. Never replay a stale version.
  const stopped=await call('batch_control',req).catch(error=>{
    assert.match(error.message,/状态已变化/);
    return null;
  });
  const read=await call('batch_control',{...req,action:'status'});
  assert.equal(read.batch.status,'aborted');
  assert.ok(read.batch.tasks.every(t=>t.status==='aborted' && !t.instanceId));
  assert.ok(read.batch.revision>batch.revision);
  if (stopped) assert.equal(read.batch.revision,stopped.batch.revision);
  else assert.match(read.batch.message,/项目目录/);
  assert.equal((await call('batch_control',{...req,action:'dismiss',revision:read.batch.revision})).batch.tasks.length,0);
});

test('a one-member retry cannot duplicate an awaiting group or occupy its ID in reverse order',async t=>{
  const {call,job}=await fixture(t);
  const single={...job,tasks:[job.tasks[0]]};
  const a=await call('dispatch_batch',job);
  assert.equal(a.batch.status,'awaiting');
  await assert.rejects(call('dispatch_batch',single),/占用/);
  assert.equal((await call('dispatch_batch',{...single,batch_id:'solo'})).receipt.status,'pending');
  await assert.rejects(call('dispatch_batch',{...job,batch_id:'solo'}),/占用/);
});

test('a missing model is corrected on its own pending card and cannot start an incomplete group',async t=>{
  const {call,ui,job}=await fixture(t);
  const {batch}=await call('dispatch_batch',{...job,tasks:[job.tasks[0],{...job.tasks[1],model:'lab/retired'}]});
  assert.equal(batch.status,'awaiting');
  assert.match(batch.tasks[1].config.selectionIssue,/模型/);
  const req={...ui,batch_id:batch.batchId,revision:batch.revision};
  await assert.rejects(call('batch_control',{...req,action:'approve',authorize_directory:true}),/模型/);
  const {batch:fixed}=await call('batch_control',{...req,action:'edit',task:job.tasks[1]});
  assert.equal(fixed.tasks[1].config.selectionIssue,undefined);
  assert.deepEqual(batch.tasks[0],fixed.tasks[0]);
  assert.deepEqual((await call('poll_state',ui)).tasks,[]);
});

test('review_of accepts only direct writing predecessors in a group and never a raw checkout path',async t=>{
  const {ui,call,job}=await fixture(t);
  const writer={...job.tasks[1],id:'write',depends_on:[],mode:'write',agent:'build'};
  const review={...job.tasks[0],id:'read',depends_on:['write'],review_of:'write'};
  for (const patch of [{review_of:'/tmp/path'},{review_of:'other'},{depends_on:[]},
      {mode:'write',role:'develop'},{workdir:'/tmp/path'}]) {
    await assert.rejects(call('open_supervisor',{batch:{...job,tasks:[writer,{...review,...patch}]}}));
  }
  await assert.rejects(call('open_supervisor',{batch:{...job,tasks:[{...writer,review_of:'other'}]}}));
  const group=(await call('open_supervisor',{batch:{...job,tasks:[writer,review]}})).batch;
  assert.equal(group.tasks[1].reviewOf,'write');
  assert.equal(group.status,'awaiting');
  const args={action:'rereview',batch_id:group.batchId,revision:group.revision,task_id:'read'};
  await assert.rejects(call('batch_control',args),/面板/);
  await assert.rejects(call('batch_control',{...args,...ui}));
  assert.deepEqual((await call('poll_state',ui)).tasks,[]);
});
