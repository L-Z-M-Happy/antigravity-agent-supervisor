import { panelTest } from './panel-harness.mjs';

panelTest('simplified settings offer concurrency and shortcuts, reserve memory belongs to the resource panel', async ({
  $, check, click, state, show, flush, send, intercept, get, wait, input,
}) => {
  const iframe=document.querySelector('iframe');
  iframe.width=320;
  iframe.height=490;
  state.automationPolicy={maxConcurrent:0,minFreeMiB:512,revision:26};
  state.conversationId=state.settings.conversationId='_global';
  send({method:'ui/notifications/host-context-changed',params:{conversationId:null,cwd:state.activeCwd}});
  show();await flush();
  intercept((name,args,ok)=>{
    if (name!=='automation_settings')return false;
    state.automationPolicy={...args.policy,revision:state.automationPolicy.revision+1};
    ok({policy:state.automationPolicy});return true;
  });
  click('#btn-settings');
  const modal=$('#modal-settings');
  check(modal.open && modal.querySelectorAll('input').length===1 && !$('#automation-enabled') &&
    !$('#automation-confirmEach') && !$('#catalog-codex') && !$('#automation-allowModel') &&
    !modal.innerText.includes('权限上限'),'obsolete grants exposed');
  const limit=$('#automation-maxConcurrent');
  check(limit.value==='0' && limit.classList.contains('auto') && $('#concurrency-minus').disabled &&
    $('#settings-save').disabled && !get('list_models').length,'default or catalog side effects');
  for(const sel of ['#btn-resources','#btn-updates']){
    check($(sel).closest('#modal-settings') && $(sel).getBoundingClientRect().width > 0,'shortcut not in settings');
  }
  click('#btn-resources');
  check($('#modal-resources').open && $('#automation-minFreeMiB').closest('#modal-resources') &&
    $('#automation-minFreeMiB').value==='512' && $('#reserve-save').disabled,'resource monitor reserve missing');
  click('#resource-close');
  click('#btn-updates');
  check($('#modal-updates').open,'updates not reachable');
  click('#updates-close');
  click('#concurrency-plus');click('#concurrency-plus');
  check(limit.value==='2' && !$('#settings-save').disabled,'count stepper');
  click('#settings-cancel');
  check(!get('automation_settings').length,'cancel saved');
  click('#btn-settings');check(limit.value==='0','cancelled change survived');
  for (const bad of ['9','-1','1.5','']) {
    input('#automation-maxConcurrent',bad);click('#settings-save');
    check(!get('automation_settings').length && modal.open && $('#settings-feedback').innerText,'invalid limit sent');
  }
  input('#automation-maxConcurrent','8');
  check($('#concurrency-plus').disabled,'upper bound');
  click('#concurrency-minus');
  check(modal.getBoundingClientRect().height<490 && modal.scrollWidth<=modal.clientWidth+1 &&
    $('#settings-save').getBoundingClientRect().right<=320,'settings clipped');
  click('#settings-save');
  await wait(()=>!modal.open,'save');
  const [saved]=get('automation_settings');
  const p=saved.policy;
  check(saved._ui_token==='test-token' && p.revision===26 && p.maxConcurrent===7 && p.minFreeMiB===512 &&
    Object.keys(p).length===3 && !get('save_settings').length && !get('dispatch_batch').length &&
    !get('list_models').length,'wrong save');
});

panelTest('stale concurrency edits never overwrite changes or survive a chat switch',async ({
  $,click,input,check,state,send,show,flush,get,wait,
})=>{
  state.automationPolicy={maxConcurrent:0,minFreeMiB:512,revision:4};
  show();await flush();
  click('#btn-settings');input('#automation-maxConcurrent','3');
  state.automationPolicy={maxConcurrent:1,minFreeMiB:512,revision:5};
  show();await flush();
  check($('#settings-save').disabled && !$('#settings-reset').hidden && $('#settings-feedback').innerText.includes('其他窗口'),
    'stale save enabled');
  click('#settings-reset');
  await wait(()=>$('#automation-maxConcurrent').value==='1','latest values');
  input('#automation-maxConcurrent','8');
  state.conversationId=state.settings.conversationId='B';
  send({method:'ui/notifications/host-context-changed',params:{conversationId:'B',cwd:state.activeCwd}});
  show();await flush();
  check(!$('#modal-settings').open && !get('automation_settings').length,'save crossed chats');
  click('#btn-settings');
  check($('#automation-maxConcurrent').value==='1' && $('#settings-save').disabled,'old editor returned');
});

panelTest('batch confirmation shows exact instructions, dependencies and access, and waits for the user',async({
  $,check,click,state,show,flush,get,wait,intercept,
})=>{
  const config={executor:'codex',model:'demo-cx',effort:'xhigh',agent:'',role:'review',permission:'read-only',
    mode:'read-only',workspace:'auto',codexSandbox:'read-only',codexApproval:'never',policyRevision:1,settingsRevision:1};
  const batch={batchId:'grp',title:'Review <img src=x>',status:'awaiting',revision:9,createdMs:1,totalTokens:0,tasks:[
    {id:'audit',prompt:'Look at files only',config,dispatchId:'one',dependsOn:[],status:'awaiting'},
    {id:'fix',prompt:'Follow <b>audit</b>',dispatchId:'two',config:{...config,executor:'opencode',agent:'build',
      model:'team/prod/model-x',role:'develop',mode:'write',permission:'native',workspace:'worktree'},dependsOn:['audit'],status:'awaiting'},
  ]};
  state.batches=[batch];state.batch=batch;
  show();await flush();delete state.batch;
  check(!$('#batch-groups').hidden && !$('#batch-groups img') && !get('batch_control').length,'bad batch view');
  const old=$('[data-batch-action=approve]');
  const dialog=$('#batch-review');
  click('.batch-text[data-id="fix"] summary');
  check(!dialog.open && !$('#batch-groups b') && ['xhigh','team/prod/model-x','audit','只读','原生权限','独立 Worktree',
    '前置任务','计费',state.activeCwd,'Follow <b>audit</b>'].every(x=>$('#batch-groups').innerText.includes(x)),'incomplete review');
  batch.revision++;batch.needsDirectoryGrant=true;show();await flush();
  old.click();check(!get('batch_control').length,'stale approval');
  check($('[data-batch-action=approve]').innerText.includes('授权此目录') &&
    $('#batch-groups').innerText.includes('仅授权本组'),'no directory grant warning');
  let ack;
  intercept((name,args,ok)=>{
    if(name!=='batch_control')return false;
    ack=()=>{batch.status='queued';batch.revision++;ok({batch});};
    return true;
  });
  click('[data-batch-action=less]');
  click('[data-batch-action=approve]');
  await wait(()=>ack,'submit');
  $('[data-batch-action=approve]').click();
  await flush();
  const [a]=get('batch_control');
  check(!dialog.open && a.batch_id==='grp' && a.revision===10 && a.cwd===state.activeCwd && a.conversation_id==='A' &&
    a.action==='approve' && a.authorize_directory===true && a.max_concurrent===1 &&
    a._ui_token==='test-token' && get('batch_control').length===1,'wrong approval payload');
  ack();await wait(()=>!dialog.open&&!$('[data-batch-action=approve]'),'approval ack');
});

panelTest('a task group preserves pinned settings and manual drafts while navigating members',async({
  $,check,click,input,state,task,show,flush,get,wait,
})=>{
  const config={executor:'opencode',model:'demo/model-group',effort:'max',agent:'plan',role:'review',permission:'read-only',
    mode:'read-only',workspace:'auto',codexSandbox:'read-only',codexApproval:'never',schemaVersion:2,settingsRevision:1};
  const member={...task,executor:'opencode',mode:'read-only',model:config.model,effort:'max',automation:config,
    batchId:'a',dispatchId:'member',instanceId:'alive',title:'Group member',nativeSessionId:'session-two'};
  state.automationPolicy={revision:5,minFreeMiB:512,maxConcurrent:0};
  state.tasks=[task,member];
  show();await flush();
  input('#composer-input','kept draft');
  state.batches=[{batchId:'a',title:'Group',status:'running',revision:1,totalTokens:7018,createdMs:3,
    tasks:[{id:'first',config,dispatchId:'member',instanceId:'alive',status:'completed',tokens:7018,
      result:'Review summary',prompt:'Review only',dependsOn:[]}]}];
  state.batch=state.batches[0];show();await flush();delete state.batch;
  check($('#composer-dock').hidden && !$('#batch-groups').hidden,'composer visible during overview');
  click('.batch-text summary');
  check($('.batch-text').innerText.includes('Review summary'),'missing result');
  click('.batch-task button');
  check($('.hero-title').innerText==='Group member' && !$('#composer-input').value,'draft or task changed');
  check($('#pick-model-label').innerText==='model-group' && $('#btn-pick-model').title.includes('demo/model-group') && $('#effort-readout').innerText==='max' &&
    $('#exec-extra-label').innerText==='plan' && $('#composer-policy').innerText.includes('只读'),'wrong config');
  for(const control of ['btn-pick-model','btn-workspace','btn-exec-extra'])check($('#'+control).disabled,control);
  $('#effort-track').dispatchEvent(new KeyboardEvent('keydown',{key:'Home',bubbles:true}));
  click('#btn-exec-codex');await flush();
  check($('#composer-input').value==='kept draft' && !get('save_settings').length,'saved settings while browsing members');
  click('#btn-exec-collab');click('[data-batch-action=view]');click('#btn-composer-mode');
  check(!$('#btn-pick-model').disabled && !$('#btn-workspace').disabled && $('#composer-policy').hidden,'manual mode locked');
  click('#btn-composer-mode');click('#btn-composer-mode');
  input('#composer-input','continue');
  click('#composer-send');
  await wait(()=>get('continue_task').length,'continue');
  const [a]=get('continue_task');
  check(a.expected_instance_id==='alive' && a.parent_dispatch_id==='member' &&
    !('model' in a) && !('effort' in a) && !get('save_settings').length,'continuation overrides automation');
});

panelTest('stop and retry use the latest group revision, and old reviews disappear on rebinding',async({
  $,check,click,state,show,send,get,flush,wait,intercept,
})=>{
  const config={executor:'codex',model:'demo',effort:'high',role:'plan',mode:'read-only',workspace:'auto',permission:'read-only'};
  const task={id:'member',config,dispatchId:'demo',dependsOn:[],status:'running',prompt:'inspect'};
  const batch={batchId:'group',revision:1,status:'running',title:'private-A',createdMs:1,totalTokens:0,tasks:[task]};
  state.batches=[batch];state.batch=batch;show();await flush();delete state.batch;
  intercept((name,args,ok)=>{
    if(name!=='batch_control')return false;
    batch.status='aborted';batch.revision++;ok({batch});return true;
  });
  click('[data-batch-action=stop]');click('#batch-review-confirm');
  await wait(()=>!$('#batch-review').open && !$('.batch-card [data-batch-action=stop]'),'stop group');
  check(get('batch_control')[0].action==='stop','stop sent wrong action');
  batch.status='failed';batch.revision++;task.status='failed';task.error='failed';
  show();await flush();
  click('[data-batch-action=retry]');click('#batch-review-confirm');
  await wait(()=>!$('#batch-review').open && get('batch_control').length===2,'retry group');
  check(get('batch_control')[1].action==='retry' && get('batch_control')[1].revision===3,'retry sent wrong request');
  await flush();
  batch.status='running';batch.revision++;
  show();await flush();
  click('[data-batch-action=stop]');
  state.conversationId=state.settings.conversationId='B';state.batches=[];
  send({method:'ui/notifications/host-context-changed',params:{conversationId:'B',cwd:state.activeCwd}});
  show();await flush();
  check(!$('#batch-review').open && $('#batch-groups').hidden && !$('.app-shell').innerText.includes('private-A') &&
    !$('#batch-review-body').innerText && get('batch_control').length===2,'leaked group across chats');
});

panelTest('dismiss removes only a finished group after an explicit scoped confirmation',async({
  $,check,click,state,show,flush,get,wait,intercept,
})=>{
  const config={executor:'codex',model:'demo',effort:'high',role:'plan',mode:'read-only',workspace:'auto',permission:'read-only'};
  const task={id:'member',config,dispatchId:'demo',dependsOn:[],status:'completed',prompt:'inspect',result:'ready'};
  const batch={batchId:'completed',revision:4,status:'completed',title:'complete',createdMs:4,totalTokens:22,tasks:[task]};
  state.batches=[batch];state.batch=batch;show();await flush();delete state.batch;
  intercept((name,args,ok)=>{
    if(name!=='batch_control')return false;
    state.batches=[];ok({batch:{...batch,tasks:[]}});return true;
  });
  if(!$('.batch-card').open)click('.batch-card summary');
  await wait(()=>$('[data-batch-action=dismiss]'),'show completed controls');
  click('[data-batch-action=dismiss]');
  check($('#batch-review').innerText.includes('工作文件会保留') && !get('batch_control').length,'missing scope');
  click('#batch-review-confirm');
  await wait(()=>$('#batch-groups').hidden,'dismiss ack');
  const [request]=get('batch_control');
  check(request.batch_id==='completed' && request.action==='dismiss' && !get('clear_sessions').length &&
    !get('delete_task').length,'wrong removal operation');
});
