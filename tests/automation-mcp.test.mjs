import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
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
      status:{available:true,defaultModel:id,defaultSandbox:'workspace-write',defaultApproval:'on-request'},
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
  const policy={...initial,enabled:true,allowModel:true,allowAgent:true,allowEffort:true,
    allowPermission:true,allowWorkspace:true,maxConcurrent:1,minFreeMiB:0,
    models:{codex:['cx'],opencode:['lab/oc']},agents:['build','plan']};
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
  await assert.rejects(call('open_supervisor',launch),/未启用/);
  await call('automation_settings',{...ui,policy});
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
  await assert.rejects(call('dispatch_batch',job),/未启用/);
  await assert.rejects(call('open_supervisor',{executor:'codex',model:'cx',prompt:'no'}),/未开启/);
  await assert.rejects(call('automation_settings',{...ui,policy:{...policy,maxConcurrent:99}}));
  const {policy:saved}=await call('automation_settings',{...ui,policy});
  await assert.rejects(call('automation_settings',{...ui,policy}),/另一窗口/);
  assert.equal((await call('list_models',{executor:'codex'})).automationPolicy.revision,saved.revision);
  const base=(await call('poll_state',ui)).settings;
  for(const patch of [{model:'unapproved/private'},{effort:'mystery'},{agent:'explore'},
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
  await call('batch_control',{...ui,...confirm});
  let pending;
  for(let i=0;i<100;i++){
    const snap=await call('poll_state',ui);
    if(snap.tasks.length){pending=snap;break;}
    await delay(20);
  }
  assert.equal(pending.tasks.length,1);
  const [record]=pending.tasks;
  assert.equal(record.batchId,job.batch_id);
  assert.equal(record.status,'pending');
  assert.equal(record.requestedExecutor,'codex');
  assert.ok(record.needsWorkspaceConfirmation);
  assert.equal(record.automation.effort,'xhigh');
  assert.deepEqual(pending.settings,base);
  await call('automation_settings',{...ui,policy:{...saved,enabled:false}});
  const auth={...ui,dispatch_id:record.dispatchId,executor:'codex',expected_instance_id:record.instanceId,settings_revision:base.updatedMs};
  const late=await call('confirm_pending',auth).catch(()=>null);
  assert.ok(!late || late.receipt.status==='aborted');
  const final=await call('poll_state',ui);
  assert.ok(final.tasks.every(t=>!t.startedMs));
  assert.deepEqual(final.settings,base);
});

test('enabled single model dispatch cannot bypass confirmation or workspace and role restrictions',async t=>{
  const {ui,call,policy,scope}=await fixture(t);
  const saved=(await call('automation_settings',{...ui,policy})).policy;
  const req={executor:'codex',model:'cx',effort:'max',role:'review',prompt:'Review',dispatch_id:'one'};
  const result=await call('open_supervisor',req);
  assert.equal(result.batch.status,'awaiting');
  assert.equal(result.batch.tasks.length,1);
  assert.equal(result.batch.tasks[0].dispatchId,'one');
  assert.equal(result.batch.tasks[0].config.permission,'read-only');
  await assert.rejects(call('open_supervisor',{...req,dispatch_id:'two',mode:'write'}));
  const original=await call('get_batch_status',{batch_id:'one'});
  const other=path.join(scope.cwd,'nested');fs.mkdirSync(other);
  await assert.rejects(call('get_batch_status',{batch_id:'one',cwd:other}));
  await call('batch_control',{...ui,batch_id:'one',action:'stop',revision:original.batch.revision});
  const {batch}=await call('get_batch_status',{batch_id:'one'});
  assert.equal(batch.status,'aborted');
  await call('batch_control',{...ui,batch_id:'one',revision:batch.revision,action:'dismiss'});
  assert.deepEqual((await call('poll_state',ui)).batches,[]);
  assert.equal((await call('automation_settings',ui)).policy.revision,saved.revision);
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
