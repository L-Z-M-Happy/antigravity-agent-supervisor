import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

async function fixture(t, {gitProject=false}={}) {
  const data = fs.mkdtempSync(path.join(tmpdir(),'ags-batch-mcp-'));
  const cwd = path.join(data,'unbound-project');
  fs.mkdirSync(cwd);
  const env = {HOME:data,USERPROFILE:data,XDG_CONFIG_HOME:data,XDG_DATA_HOME:data,PATH:data,
    AGENT_SUPERVISOR_DATA_DIR:data,AGENT_SUPERVISOR_CONVERSATION_DB:path.join(data,'missing'),
    AGENT_SUPERVISOR_DISABLE_AUTO_CHECK:'1',CODEX_HOME:data};
  const client = new Client({name:'group-check',version:'1'});
  t.after(async()=>{await client.close();fs.rmSync(data,{recursive:true,force:true});});
  if(gitProject){
    // Only expose Git to the test server. Never discover a developer's CLIs.
    const git=process.env.PATH.split(path.delimiter).map(dir=>path.join(dir,'git')).find(p=>fs.existsSync(p));
    assert.ok(git);
    fs.symlinkSync(path.resolve(git),path.join(data,'git'));
    const run=(...args)=>execFileSync(git,args,{env:{...env,GIT_CONFIG_NOSYSTEM:'1'},cwd});
    run('init','-q');
    run('-c','user.name=Test','-c','user.email=test@example.test','commit','--allow-empty','-qm','fixture');
  }
  const scope = {conversation_id:'test',cwd};
  for(const executor of ['codex','opencode']) {
    const id=executor==='codex'?'cx':'lab/oc';
    fs.writeFileSync(path.join(data,executor+'-inspect-cache.json'),JSON.stringify({
      catalogVersion:2,directory:cwd,configStamp:'none',fetchedAtMs:Date.now(),quota:{updatedMs:Date.now()},
      status:{available:true,codexConfigVerified:true,defaultModel:id,defaultSandbox:'workspace-write',defaultApproval:'on-request'},
      models:[{id,displayName:id,efforts:['low','high',executor==='codex'?'xhigh':'max']}],
      capabilities:{agents:[{id:'build',mode:'primary'},{id:'plan',mode:'primary'},{id:'explore',mode:'subagent'}]},
    }));
  }
  // A cache miss now asks the native catalog once before rejecting a model.
  // Both executables expose only deterministic inspection responses.
  fs.writeFileSync(path.join(data,'codex'),'#!'+process.execPath+'\n'+String.raw`
    if (process.argv[2] === '--version') { console.log('mock'); process.exit(); }
    require('node:readline').createInterface({input:process.stdin}).on('line', line => {
      const {method,id}=JSON.parse(line);
      if (id == null) return;
      const result = method==='model/list' ? {data:[{id:'cx',supportedReasoningEfforts:
        ['low','high','xhigh'].map(reasoningEffort=>({reasoningEffort}))}]} : {};
      console.log(JSON.stringify({id,result}));
    });
  `,{mode:0o700});
  fs.writeFileSync(path.join(data,'opencode'),'#!'+process.execPath+'\n'+String.raw`
    if (process.argv[2] === '--version') { console.log('mock'); process.exit(); }
    if (process.argv[2] !== 'serve') process.exit(1);
    const server=require('node:http').createServer((req,res)=>{
      const data=req.url.startsWith('/api/plugin?') ? [{id:'builtin'}] : req.url.startsWith('/api/model?') ? [{providerID:'lab',id:'oc',variants:[{id:'max'}]}]
        : req.url.startsWith('/api/agent?') ? [{id:'build',mode:'primary'},{id:'plan',mode:'primary'}] : [];
      res.end(JSON.stringify({data}));
    });
    server.listen(0,'127.0.0.1',()=>console.log('listening on http://127.0.0.1:'+server.address().port+'\npassword fixture'));
  `,{mode:0o700});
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

const readProject = name => fs.readFileSync(new URL('../'+name,import.meta.url),'utf8');
const skill = readProject('skills/agent-supervisor/SKILL.md');

test('runtime documentation: the skill, guide and hook agree with the server on model and panel tools',async t=>{
  const {client,hook}=await fixture(t);
  const {tools}=await client.listTools();
  const visible=tools.filter(t=>!t._meta?.ui?.visibility || t._meta.ui.visibility.includes('model')).map(t=>t.name).sort();
  const panel=tools.filter(t=>!visible.includes(t.name)).map(t=>t.name).sort();
  const guide=readProject('docs/guide.md').split('## MCP 工具\n')[1].split('## 本地开发')[0];
  const rules=readProject('rules/AGENTS.md');
  assert.match(skill,/^---\nname: agent-supervisor\ndescription: .+\n---/);
  assert.match(rules,/`agent-supervisor`/);
  const inventory=skill.split('## 1.')[0].split('模型可调用的工具有 ')[1];
  assert.deepEqual([...inventory.matchAll(/`([a-z_]+)`/g)].map(m=>m[1]).sort(),visible);
  assert.deepEqual([...guide.matchAll(/^\| `([a-z_]+)` \|/gm)].map(m=>m[1]).sort(),visible);
  assert.deepEqual([...guide.matchAll(/<code>([a-z_]+)<\/code>/g)].map(m=>m[1]).sort(),panel);
  for(const name of [...visible,...panel]){
    const verdict=hook('mcp_agent-supervisor_hub_'+name,{}).decision;
    assert.equal(verdict,visible.includes(name)?'allow':'deny',name);
  }
  for(const doc of [rules,skill,guide,client.getInstructions()]){
    assert.doesNotMatch(doc,/set_executor|自动调度默认关闭|workspace-safe|workspace-auto/);
  }
  for(const name of ['pendingReason','needsReview','needsUpdate','review_of','get_batch_status']){
    assert.ok(client.getInstructions().includes(name) && skill.includes(name),name);
  }
  const schema=name=>tools.find(t=>t.name===name).inputSchema.properties;
  for(const [tool,fields] of Object.entries({
    continue_task:['mode','workspace_mode'],steer_task:['mode','workspace_mode'],
    get_batch_status:['verify_reviews'],cancel_task:['only_if_member_queued','expected_instance_id']
  }))for(const field of fields){
    assert.ok(schema(tool)[field],tool+' '+field);
    assert.ok(skill.includes(field) && guide.includes(field),field);
  }
  assert.equal(schema('poll_state').inspect_on_demand.type,'boolean');
  assert.equal(schema('list_models').refresh.type,'boolean');
  for (const doc of [rules,skill,guide,client.getInstructions()]) {
    assert.match(doc,/status\.error/);
    assert.match(doc,/监管器安装目录/);
    assert.match(doc,/codeFrom/);
    assert.match(doc,/循环等待/);
    assert.match(doc,/分叉继承原成员的合回限制/);
    assert.ok(doc.includes('opencode-go/'));
    assert.match(doc,/并行合回须逐项重新预览/);
  }
  for (const doc of [skill,guide]) assert.match(doc,/refresh=true/);
  for (const fields of [schema('open_supervisor').batch.properties,schema('dispatch_batch')]) {
    assert.equal(fields.tasks.items.properties.allow_after_completion.type,'boolean');
  }
  for(const doc of [guide,skill]){
    for(const field of ['allow_after_completion','reviewVerification','reviewsVerified'])assert.ok(doc.includes(field),field);
  }
  assert.match(JSON.parse(readProject('plugin.json')).suggestedPrompts[1],/独立工作树/);
  assert.match(rules,/workspace_mode="worktree"/);
});

test('runtime documentation: all four skill examples are accepted as written after scope and catalog substitution',async t=>{
  const {call,scope}=await fixture(t,{gitProject:true});
  const models=await call('list_models');
  const examples=Array.from(skill.matchAll(/```json\n([\s\S]*?)\n```/g),m=>JSON.parse(m[1],(_,v)=>
    v==='/project'?scope.cwd:v==='<codex-model>'?models.codex.models[0].id:v==='<provider/model>'?models.opencode.models[0].id:v));
  assert.equal(examples.length,4);
  const [single,pair,parallel,independent]=examples;
  const {receipt}=await call('open_supervisor',single);
  assert.equal(receipt.pendingReason,'directory');assert.equal(receipt.requestedExecutor,'codex');
  assert.equal(receipt.status,'pending');assert.ok(receipt.instanceId);
  const lookup={dispatch_id:receipt.dispatchId,expected_instance_id:receipt.instanceId};
  const status=await call('get_task_status',lookup);
  assert.equal(status.instance_id,receipt.instanceId);
  assert.equal(status.pending_reason,receipt.pendingReason);
  assert.equal(status.notify_parent,receipt.notifyParent);
  assert.equal((await call('cancel_task',lookup)).status,'aborted');
  const {batch}=await call('open_supervisor',pair);
  assert.equal(batch.status,'awaiting');
  assert.equal(batch.tasks[0].config.workspace,'worktree');
  assert.equal(batch.tasks[1].reviewOf,batch.tasks[0].id);
  assert.equal(batch.tasks[1].config.mode,'read-only');
  const check=group=>call('get_batch_status',{batch_id:group.batchId,verify_reviews:true}).then(x=>x.batch);
  const proposed=await check(batch);
  assert.equal(proposed.reviewsVerified,false);
  assert.equal(proposed.tasks[1].reviewVerification.status,'unverified');
  const {batch:writes}=await call('open_supervisor',parallel);
  assert.ok(writes.tasks.every(t=>t.config.workspace==='worktree' && t.config.mode==='write'));
  const {batch:reviews}=await call('open_supervisor',independent);
  assert.ok(reviews.tasks.every(t=>t.dependsOn.length===0 && !t.reviewOf && t.config.mode==='read-only'));
  assert.deepEqual(reviews.tasks.map(t=>t.config.effort),['xhigh','max']);
  assert.deepEqual(reviews.tasks.map(t=>t.config.model),['cx','lab/oc']);
  assert.equal((await check(reviews)).reviewsVerified,undefined);
  for(const group of [batch,writes,reviews]){
    const {batch:current}=await call('get_batch_status',{batch_id:group.batchId});
    assert.equal(current.status,'awaiting');assert.equal(current.notifyParent,true);
    assert.equal(current.needsReview,false);assert.equal(current.needsUpdate,false);
    assert.equal(current.reviewsVerified,undefined);
    assert.ok(current.tasks.every(t=>!t.reviewVerification));
    assert.ok(current.tasks.every(t=>!t.instanceId));
  }
});

test('model submissions default to read-only, reject ambiguous writes and leave panel defaults untouched',async t=>{
  const {call,ui,scope}=await fixture(t);
  const saved=(await call('poll_state',ui)).settings;
  const one={executor:'codex',prompt:'帮我看看怎么改',dispatch_id:'diagnose'};
  const ordinary=await call('open_supervisor',one);
  assert.equal(ordinary.receipt.mode,'read-only');
  assert.equal(ordinary.receipt.sourceCwd,scope.cwd);
  const lookup={dispatch_id:one.dispatch_id};
  const rec=await call('get_task_status',lookup);
  assert.equal(rec.source_cwd,scope.cwd);
  assert.equal(rec.mode,'read-only');
  await assert.rejects(call('cancel_task',{...lookup,only_if_member_queued:true}),/expected_instance_id/);
  await assert.rejects(call('cancel_task',{...lookup,only_if_member_queued:true,expected_instance_id:rec.instance_id}),/未撤销或中断/);
  assert.equal((await call('get_task_status',lookup)).status,'pending');
  await assert.rejects(call('open_supervisor',{...one,dispatch_id:'invalid',role:'develop'}),/mode=write/);
  await assert.rejects(call('open_supervisor',{...one,dispatch_id:'wrong-tree',workspace_mode:'worktree'}),/review_of/);
  const build={id:'oc',executor:'opencode',agent:'build',prompt:'只读核对'};
  const configured=await call('open_supervisor',{executor:build.executor,agent:build.agent,prompt:build.prompt,dispatch_id:'override'});
  assert.equal(configured.receipt.mode,'read-only');
  const single=await call('dispatch_batch',{batch_id:'compat',title:'one',tasks:[build]});
  assert.equal(single.receipt.mode,'read-only');
  const pair=await call('dispatch_batch',{batch_id:'pair',title:'pair',tasks:[build,{id:'test',executor:'codex',role:'test',prompt:'验证'}]});
  assert.ok(pair.batch.tasks.every(t=>t.config.mode==='read-only'));
  await assert.rejects(call('dispatch_batch',{batch_id:'wrong-tree',title:'bad',tasks:[
    {...build,mode:'read-only',workspace_mode:'worktree'}
  ]}),/review_of/);
  const panel=await call('open_supervisor',{...ui,...one,dispatch_id:'panel',mode:'write'});
  assert.equal(panel.receipt.mode,'write');
  assert.deepEqual((await call('poll_state',ui)).settings,saved);
});

test('dependent writes require completion-only authorization on both model entry points before creating a draft',async t=>{
  const {call,ui,job}=await fixture(t);
  const writer={id:'write',executor:'opencode',agent:'build',mode:'write',prompt:'实施',depends_on:['cx']};
  const request=extra=>({...job,tasks:[job.tasks[0],{...writer,...extra}]});
  await assert.rejects(call('open_supervisor',{batch:request({})}),/allow_after_completion/);
  await assert.rejects(call('dispatch_batch',request({allow_after_completion:false})),/allow_after_completion/);
  assert.deepEqual((await call('poll_state',ui)).batches,[]);
  const allowed=request({allow_after_completion:true});
  const {batch}=await call('open_supervisor',{batch:allowed});
  assert.equal(batch.status,'awaiting');assert.equal(batch.tasks[1].config.mode,'write');
  assert.equal((await call('dispatch_batch',allowed)).batch.revision,batch.revision);
  assert.deepEqual((await call('poll_state',ui)).tasks,[]);
});

test('an explicit isolated author and reviewer fail together when no Git checkout exists',async t=>{
  const {call,ui}=await fixture(t);
  const tasks=[
    {id:'fix',executor:'opencode',mode:'write',workspace_mode:'worktree',prompt:'fix'},
    {id:'review',executor:'codex',mode:'read-only',depends_on:['fix'],review_of:'fix',prompt:'review'}
  ];
  await assert.rejects(call('open_supervisor',{batch:{batch_id:'isolated',title:'isolated',tasks}}),/工作树/);
  const view=await call('poll_state',ui);
  assert.deepEqual(view.batches,[]);assert.deepEqual(view.tasks,[]);
});

test('runtime documentation: group confirmation, notification opt-out and single pending states stay distinct',async t=>{
  const {client,call,scope,job}=await fixture(t);
  const args={...scope,batch:{...job,notify_parent:false}};
  const proposal=await client.callTool({name:'open_supervisor',arguments:args});
  assert.equal(proposal.structuredContent.batch.notifyParent,false);
  assert.match(proposal.content[0].text,/未请求完成通知/);
  assert.ok(!proposal.structuredContent.receipt);
  for(const id of [job.batch_id,proposal.structuredContent.batch.tasks[0].dispatchId]){
    await assert.rejects(call('cancel_task',{dispatch_id:id}),/找不到派单/);
  }
  await assert.rejects(call('batch_control',{action:'stop',revision:proposal.structuredContent.batch.revision,batch_id:job.batch_id}),/面板/);
  assert.equal((await call('get_batch_status',{batch_id:job.batch_id})).batch.status,'awaiting');
  const solo={...job,batch_id:'solo-receipt',notify_parent:false,tasks:[job.tasks[0]]};
  const first=await call('open_supervisor',{batch:solo});
  assert.equal(first.batch,undefined);assert.equal(first.receipt.dispatchId,'solo-receipt');
  assert.equal(first.receipt.pendingReason,'directory');assert.equal(first.receipt.notifyParent,false);
  const retry=await call('open_supervisor',{batch:solo});
  assert.equal(retry.receipt.instanceId,first.receipt.instanceId);
  assert.equal(retry.receipt.replayed,true);assert.equal(retry.receipt.pendingReason,'directory');
  await assert.rejects(call('open_supervisor',{prompt:'review',role:'review'}),/执行器/);
});

test('v143 list_models preserves a stale selection and reports the provider issue',async t=>{
  const {ui,call}=await fixture(t);
  const {settings}=await call('poll_state',ui);
  const bad='opencode/retired';
  await call('save_settings',{...ui,settings_revision:settings.updatedMs,opencode_policy:'custom',opencode_model:bad});
  const result=await call('list_models',{executor:'opencode'});
  assert.equal(result.selection.opencodeModel,bad);
  assert.ok(result.opencode.selectionIssue.includes(bad));
  assert.equal(result.opencode.models[0].id,'lab/oc');
  assert.ok(!result.opencode.status.error);
});
