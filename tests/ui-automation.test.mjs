import { panelTest } from './panel-harness.mjs';

panelTest('settings provides global opt-in, exact model and primary Agent lists, limits and tool shortcuts', async ({
  $, check, click, state, show, flush, send, intercept, get, wait, input,
}) => {
  const iframe=document.querySelector('iframe');
  iframe.width=320;
  iframe.height=490;
  state.automationPolicy={enabled:false,confirmEach:true,allowModel:false,allowEffort:false,
    allowAgent:false,allowWorkspace:false,allowPermission:false,models:{codex:[],opencode:[]},agents:[],
    maxPermission:'read-only',maxConcurrent:0,minFreeMiB:512,revision:26};
  state.codexModels=[{id:'demo-cx',displayName:'Demo Codex',efforts:['high']}];
  state.opencodeModels=[];
  state.conversationId=state.settings.conversationId='_global';
  send({method:'ui/notifications/host-context-changed',params:{conversationId:null,cwd:state.activeCwd}});
  show();await flush();
  intercept((name,args,ok)=>{
    if (name==='list_models') {
      const agents=[{id:'plan',mode:'primary',name:'Plan'},{id:'build',mode:'all',name:'Build'},{id:'explore',mode:'subagent',name:'Explore'}];
      ok({opencode:{models:[{id:'provider/team/model-1',displayName:'<img src=x>',efforts:['high']}],capabilities:{agents}}});
      return true;
    }
    if (name!=='automation_settings')return false;
    state.automationPolicy={...args.policy,revision:27};
    ok({policy:state.automationPolicy});return true;
  });
  click('#btn-settings');
  check($('#modal-settings').open && !$('#automation-enabled').checked && $('#automation-confirmEach').checked,'unsafe defaults');
  check($('#settings-save').disabled && !get('list_models').length,'opened with settings or network side effects');
  for(const sel of ['#btn-resources','#btn-updates']){
    check($(sel).closest('#modal-settings') && $(sel).getBoundingClientRect().width > 0,'shortcut not in settings');
  }
  click('#btn-resources');
  check($('#modal-resources').open,'resource monitor not reachable');
  click('#resource-close');
  click('#btn-updates');
  check($('#modal-updates').open,'updates not reachable');
  click('#updates-close');
  click('#automation-enabled');click('#automation-allowModel');click('#settings-cancel');
  check(!get('automation_settings').length,'cancel saved');
  click('#btn-settings');check(!$('#automation-enabled').checked,'cancelled change survived');
  for(const option of ['enabled','allowModel','allowAgent','allowEffort','allowPermission','allowWorkspace'])click('#automation-'+option);
  click('#catalog-codex summary');
  await wait(()=>$('#catalog-codex input[value="demo-cx"]'),'Codex catalog');
  click('#catalog-codex input[value="demo-cx"]');
  click('#catalog-opencode summary');
  click('[data-catalog-refresh="opencode"]');
  await wait(()=>$('#catalog-opencode input[value="provider/team/model-1"]'),'OpenCode catalog');
  check(!$('#catalog-opencode img'),'model name parsed as markup');
  click('#catalog-opencode input[value="provider/team/model-1"]');
  click('#catalog-agents summary');await wait(()=>$('#catalog-agents input[value="plan"]'),'agents');
  check(!$('#catalog-agents input[value="explore"]'),'subagent admitted as primary');
  click('#catalog-agents input[value="plan"]');click('#catalog-agents input[value="build"]');
  input('#automation-maxConcurrent','9');click('#settings-save');
  check(!get('automation_settings').length && $('#modal-settings').open,'invalid limit sent');
  input('#automation-maxConcurrent','3');input('#automation-minFreeMiB','768');
  click('[name="automation-permission"][value="workspace-safe"]');
  const modal=$('#modal-settings');
  check(modal.getBoundingClientRect().height<490 && modal.scrollWidth<=modal.clientWidth+1 &&
    $('#settings-save').getBoundingClientRect().right<=320,'settings clipped');
  click('#settings-save');
  await wait(()=>!modal.open,'save');
  const [saved]=get('automation_settings');
  const p=saved.policy;
  check(saved._ui_token==='test-token' && p.enabled && p.confirmEach && p.revision===26 &&
    p.models.codex.join()==='demo-cx' && p.models.opencode.join()==='provider/team/model-1' &&
    p.agents.join()==='plan,build' && p.maxConcurrent===3 && p.minFreeMiB===768 &&
    p.maxPermission==='workspace-safe' && !get('save_settings').length && !get('dispatch_batch').length,'wrong save');
  check(get('list_models').length===1 && get('list_models')[0].executor==='opencode','wrong inventory');
});

panelTest('stale automation grants never overwrite changes or survive a chat switch', async ({
  $,click,check,state,send,show,flush,get,wait,
})=>{
  state.automationPolicy={enabled:false,confirmEach:true,allowModel:false,allowEffort:false,
    allowAgent:false,allowWorkspace:false,allowPermission:false,models:{codex:[],opencode:[]},agents:[],
    maxPermission:'read-only',maxConcurrent:0,minFreeMiB:512,revision:4};
  show();await flush();
  click('#btn-settings');click('#automation-enabled');
  state.automationPolicy.revision++;
  show();await flush();
  check($('#settings-save').disabled && !$('#settings-reset').hidden && $('#settings-feedback').innerText.includes('其他窗口'),
    'stale save enabled');
  click('#settings-reset');
  await wait(()=>!$('#automation-enabled').checked,'latest values');
  click('#automation-enabled');
  state.conversationId=state.settings.conversationId='B';
  send({method:'ui/notifications/host-context-changed',params:{conversationId:'B',cwd:state.activeCwd}});
  show();await flush();
  check(!$('#modal-settings').open && !$('#automation-enabled') && !get('automation_settings').length,'save crossed chats');
});

panelTest('batch confirmation shows exact instructions, dependencies and access, and waits for the user',async({
  $,check,click,state,show,flush,get,wait,intercept,
})=>{
  const config={executor:'codex',model:'demo-cx',effort:'xhigh',agent:'',role:'review',permission:'read-only',
    mode:'read-only',workspace:'auto',codexSandbox:'read-only',codexApproval:'never',policyRevision:1,settingsRevision:1};
  const batch={batchId:'grp',title:'Review <img src=x>',status:'awaiting',revision:9,createdMs:1,totalTokens:0,tasks:[
    {id:'audit',prompt:'Look at files only',config,dispatchId:'one',dependsOn:[],status:'awaiting'},
    {id:'fix',prompt:'Follow <b>audit</b>',dispatchId:'two',config:{...config,executor:'opencode',agent:'build',
      model:'team/prod/model-x',role:'develop',mode:'write',permission:'workspace-safe',workspace:'worktree'},dependsOn:['audit'],status:'awaiting'},
  ]};
  state.batches=[batch];
  show();await flush();
  check(!$('#batch-groups').hidden && !$('#batch-groups img') && !get('batch_control').length,'bad batch view');
  click('[data-batch-action=approve]');
  const dialog=$('#batch-review');
  check(dialog.open && !$('#batch-review b') && ['xhigh','team/prod/model-x','audit','只读','工作区按需审批','独立 Worktree',
    '前置任务','费用',state.activeCwd,'Follow <b>audit</b>'].every(x=>dialog.innerText.includes(x)),'incomplete review');
  click('#batch-review-cancel');
  check(!get('batch_control').length,'review cancelled but submitted');
  click('[data-batch-action=approve]');
  batch.revision++;show();await flush();
  check($('#batch-review-confirm').disabled && $('#batch-review-feedback').innerText.includes('变化'),'stale approval');
  click('#batch-review-cancel');
  let ack;
  intercept((name,args,ok)=>{
    if(name!=='batch_control')return false;
    ack=()=>{batch.status='queued';batch.revision++;ok({batch});};
    return true;
  });
  click('[data-batch-action=approve]');click('#batch-review-confirm');
  await wait(()=>ack,'submit');
  $('#batch-review-confirm').click();
  const [a]=get('batch_control');
  check(a.batch_id==='grp' && a.revision===10 && a.cwd===state.activeCwd && a.conversation_id==='A' &&
    a.action==='approve' && a._ui_token==='test-token' && get('batch_control').length===1,'wrong approval payload');
  ack();await wait(()=>!dialog.open&&!$('[data-batch-action=approve]'),'approval ack');
});

panelTest('a task group preserves pinned settings and manual drafts while navigating members',async({
  $,check,click,input,state,task,show,flush,get,wait,
})=>{
  const config={executor:'opencode',model:'demo/model-group',effort:'max',agent:'plan',role:'review',permission:'read-only',
    mode:'read-only',workspace:'auto',codexSandbox:'read-only',codexApproval:'never',policyRevision:5,settingsRevision:1};
  const member={...task,executor:'opencode',mode:'read-only',model:config.model,effort:'max',automation:config,
    batchId:'a',dispatchId:'member',instanceId:'alive',title:'Group member',nativeSessionId:'session-two'};
  state.automationPolicy={enabled:true,revision:5};
  state.tasks=[task,member];
  state.batches=[{batchId:'a',title:'Group',status:'running',revision:1,totalTokens:7018,createdMs:3,
    tasks:[{id:'first',config,dispatchId:'member',instanceId:'alive',status:'completed',tokens:7018,
      result:'Review summary',prompt:'Review only',dependsOn:[]}]}];
  show();await flush();
  input('#composer-input','kept draft');
  click('.batch-text summary');
  check($('.batch-text').innerText.includes('Review summary'),'missing result');
  click('.batch-task button');
  check($('.hero-title').innerText==='Group member' && !$('#composer-input').value,'draft or task changed');
  check($('#pick-model-label').innerText==='model-group' && $('#effort-readout').innerText==='max' &&
    $('#exec-extra-label').innerText==='plan' && $('#composer-policy').innerText.includes('只读'),'wrong config');
  for(const control of ['btn-pick-model','btn-workspace','btn-exec-extra'])check($('#'+control).disabled,control);
  $('#effort-track').dispatchEvent(new KeyboardEvent('keydown',{key:'Home',bubbles:true}));
  click('#btn-exec-codex');await flush();
  check($('#composer-input').value==='kept draft' && !get('save_settings').length,'saved settings while browsing members');
  click('.batch-task button');click('#btn-composer-mode');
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
  state.batches=[batch];show();await flush();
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
  state.batches=[batch];show();await flush();
  intercept((name,args,ok)=>{
    if(name!=='batch_control')return false;
    state.batches=[];ok({batch:{...batch,tasks:[]}});return true;
  });
  click('.batch-card summary');
  await wait(()=>$('[data-batch-action=dismiss]'),'show completed controls');
  click('[data-batch-action=dismiss]');
  check($('#batch-review').innerText.includes('工作文件会保留') && !get('batch_control').length,'missing scope');
  click('#batch-review-confirm');
  await wait(()=>$('#batch-groups').hidden,'dismiss ack');
  const [request]=get('batch_control');
  check(request.batch_id==='completed' && request.action==='dismiss' && !get('clear_sessions').length &&
    !get('delete_task').length,'wrong removal operation');
});
