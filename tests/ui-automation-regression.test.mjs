import { panelTest } from './panel-harness.mjs';

panelTest('memory and concurrency save independently with a shared revision and no duplicate sends', async ({
  $,click,check,get,state,show,wait,flush,intercept,input,
})=>{
  state.automationPolicy={maxConcurrent:2,minFreeMiB:512,revision:12};
  show();await flush();
  let finish;
  intercept((name,args,ok)=>{
    if(name!=='automation_settings')return false;
    finish=()=>{
      state.automationPolicy={...args.policy,revision:args.policy.revision+1};
      ok({policy:state.automationPolicy});finish=null;
    };
    return true;
  });
  click('#btn-settings');input('#automation-maxConcurrent','5');
  click('#btn-resources');
  input('#automation-minFreeMiB','65537');click('#reserve-save');
  check(!get('automation_settings').length && $('#reserve-feedback').innerText,'invalid memory accepted');
  input('#automation-minFreeMiB','0');click('#reserve-save');
  await wait(()=>finish,'memory save');
  $('#reserve-save').click();
  check(get('automation_settings').length===1,'memory saved twice');
  const first=get('automation_settings')[0].policy;
  check(first.maxConcurrent===2 && first.minFreeMiB===0 && first.revision===12,'memory applied unsaved concurrency');
  finish();
  await wait(()=>$('#reserve-feedback').innerText.includes('已应用'),'memory receipt');
  input('#automation-minFreeMiB','32');click('#resource-close');
  click('#btn-resources');
  check($('#automation-minFreeMiB').value==='0','unapplied memory edit leaked');
  click('#resource-close');
  check(!$('#settings-save').disabled && $('#automation-maxConcurrent').value==='5','concurrency draft lost');
  click('#settings-save');
  await wait(()=>finish,'concurrency save');
  const second=get('automation_settings')[1].policy;
  check(second.minFreeMiB===0 && second.maxConcurrent===5 && second.revision===13,'concurrency overwrote memory');
  finish();
  await wait(()=>!$('#modal-settings').open,'save receipt');
});

panelTest('switching to an empty executor survives refresh with completed group history', async ({
  $,click,check,get,state,task,show,wait,flush,
})=>{
  const config={executor:'codex',model:'cx',role:'review',permission:'read-only',agent:'',effort:'high',
    mode:'read-only',workspace:'auto',codexSandbox:'read-only',codexApproval:'never',schemaVersion:2,settingsRevision:1};
  state.automationPolicy={maxConcurrent:3,minFreeMiB:512,revision:3};
  state.tasks=[{...task,mode:'read-only',automation:config,instanceId:'old-id'}];
  state.batches=[{batchId:'old',title:'Done',status:'completed',createdMs:1,totalTokens:0,revision:1,tasks:[]}];
  show();await flush();
  click('#btn-exec-opencode');
  check($('#exec-switch').dataset.active==='opencode','did not activate immediately');
  await wait(()=>get('poll_state').some(r=>r.inspect_executor==='opencode'),'OpenCode catalog');await flush();
  check($('#exec-switch').dataset.active==='opencode' && !get('save_settings').length,'switched back or changed defaults');
});

panelTest('empty executor previews never modify settings with or without active groups', async ({
  $,click,check,get,state,show,wait,flush,
})=>{
  state.automationPolicy={maxConcurrent:0,minFreeMiB:512,revision:2};
  state.batches=[{batchId:'live',title:'Live',status:'queued',createdMs:1,totalTokens:0,revision:2,tasks:[]}];
  for (const ongoing of [true,false]) {
    if(!ongoing)state.batches=[];
    show();await flush();
    for(const cli of ['opencode','codex']){
      const before=get('poll_state').length;
      click('#btn-exec-'+cli);
      await wait(()=>get('poll_state').slice(before).some(r=>r.inspect_executor===cli),'preview '+cli);
      await flush();
      check($('#exec-switch').dataset.active===cli && !get('save_settings').length,'preview saved or jumped back');
    }
  }
});

panelTest('resource edits permit continuing a collaboration task while single overrides keep composer controls',async({
  $,click,check,input,state,task,show,flush,get,wait,
})=>{
  const config={executor:'codex',model:'cx',role:'review',permission:'read-only',agent:'',effort:'high',
    mode:'read-only',workspace:'auto',codexSandbox:'read-only',codexApproval:'never',schemaVersion:2,settingsRevision:1};
  state.automationPolicy={maxConcurrent:1,minFreeMiB:512,revision:1};
  state.tasks=[{...task,mode:'read-only',automation:config,instanceId:'group'}];
  show();await flush();
  check($('#btn-pick-model').disabled,'group config not pinned');
  input('#composer-input','continue');
  state.automationPolicy={maxConcurrent:5,minFreeMiB:0,revision:22};
  show();await flush();
  click('#composer-send');await wait(()=>get('continue_task').length,'continue after changing resources');
  const sent=get('continue_task')[0];
  check(sent.expected_instance_id==='group' && !('model' in sent),'changed task target');
  state.tasks=[{...task,dispatchId:'single',instanceId:'single-id',nativeSessionId:'single-session',
    automation:{...config,single:true}}];
  state.focusDispatchId='single';
  show();await flush();
  check(!$('#btn-pick-model').disabled && $('#composer-policy').hidden &&
    !$('.hero-meta-line').innerText.includes('协作任务'),'single dispatch received group restrictions');
});

panelTest('missing workspace allows scoped stop and dismiss, even after a stale confirmation',async({
  $,click,check,get,state,show,wait,flush,intercept,
})=>{
  const batch={batchId:'live',title:'Live',status:'queued',createdMs:1,totalTokens:0,revision:3,tasks:[]};
  state.batches=[batch];state.batch=batch;show();await flush();delete state.batch;
  let latest={...batch,status:'running',revision:4};
  intercept((name,args,ok,fail)=>{
    if(name==='poll_state'){fail('工作目录不存在');return true;}
    if(name!=='batch_control')return false;
    if(args.action==='stop' && args.revision!==latest.revision)fail('版本过期，请刷新。');
    else {
      if(args.action==='stop')latest={...batch,status:'stopping',revision:5};
      ok({batch:latest});
    }
    return true;
  });
  click('#btn-refresh');
  await wait(()=>$('#panel-error-text').innerText.includes('工作目录不存在'),'missing workspace');
  click('[data-batch-action=stop]');click('#batch-review-confirm');
  await wait(()=>$('.batch-card .badge').textContent==='运行中','latest group version');
  check($('#batch-review-confirm').disabled && get('batch_control').length===2,'stale operation replayed');
  click('#batch-review-cancel');
  click('[data-batch-action=stop]');click('#batch-review-confirm');
  await wait(()=>get('batch_control').length===4 && $('[data-batch-action=status]'),'stopping receipt');
  await flush();
  check($('.batch-card .badge').textContent==='停止中' && get('batch_control').length===4,'poll loop or false stop');
  latest={...batch,status:'aborted',revision:6};
  click('[data-batch-action=status]');
  await wait(()=>$('[data-batch-action=dismiss]'),'stop receipt');
  check($('.batch-card .badge').textContent==='已停止' && $('#badge-tasks').textContent==='0','stale stop card');
  click('[data-batch-action=dismiss]');click('#batch-review-confirm');
  await wait(()=>$('#batch-groups').hidden,'remove receipt');
  const calls=get('batch_control');
  check(calls.map(c=>c.action+c.revision).join()==='stop3,status3,stop4,status5,status5,dismiss6' &&
    calls.every(c=>c.cwd===state.activeCwd && c.conversation_id==='A' && c.batch_id==='live'),
    'changed target after refresh failed');
});

panelTest('Codex inherited permissions display only CLI values that were actually reported',async({
  $,click,check,state,show,flush,
})=>{
  Object.assign(state.settings,{codexSandbox:'inherit',codexApproval:'inherit'});
  Object.assign(state.executors.codex,{defaultSandbox:null,defaultApproval:null});
  show();await flush();
  click('#btn-codex-perm');
  check($('#btn-codex-perm').title.includes('CLI 未确认') &&
    $('#composer-popover .perm-cli-note code').innerText==='CLI 未确认','invented default permissions');
  click('#btn-codex-perm');
  state.executors.codex.defaultSandbox='read-only';
  show();await flush();click('#btn-codex-perm');
  check($('#composer-popover .perm-cli-note code').innerText==='read-only · 审批未确认',
    'inferred approval from an incomplete response');
});

panelTest('a delayed stopping-group status cannot overwrite another conversation using the same ID',async({
  $,click,check,state,show,send,wait,flush,intercept,
})=>{
  const original={batchId:'job',title:'Original A',status:'stopping',createdMs:1,totalTokens:0,revision:4,tasks:[]};
  state.batches=[original];state.batch=original;show();await flush();delete state.batch;
  let respond;
  intercept((name,args,ok)=>{
    if(name!=='batch_control' || args.action!=='status')return false;
    respond=()=>ok({batch:{...original,status:'aborted',revision:5}});return true;
  });
  click('[data-batch-action=status]');await wait(()=>respond,'pending status request');
  check($('[data-batch-action=status]').disabled,'concurrent status request enabled');
  state.conversationId=state.settings.conversationId='B';
  state.batches=[{...original,title:'Replacement B'}];state.batch=state.batches[0];
  send({method:'ui/notifications/host-context-changed',params:{conversationId:'B',cwd:state.activeCwd}});
  show();await flush();respond();await flush();
  check($('.batch-card').innerText.includes('Replacement B') && $('.batch-card .badge').innerText==='停止中' &&
    !$('.batch-card').innerText.includes('Original A'),'stale receipt crossed scope');
});

panelTest('host group opens in the overview, rejects older polls and returns from the member to its own group',async({
  $,click,check,state,task,show,flush,wait,intercept,send,
})=>{
  const member={...task,batchId:'old',instanceId:'m1',dispatchId:'member',executor:'opencode',nativeSessionId:'old-session'};
  const config={executor:'opencode',model:'demo/oc',effort:'high',role:'plan',permission:'read-only',mode:'read-only',
    agent:'plan',workspace:'auto',schemaVersion:2,settingsRevision:1};
  const old={batchId:'old',status:'completed',revision:3,title:'old plan',createdMs:1,totalTokens:0,
    tasks:[{id:'first',config,dispatchId:'member',instanceId:'m1',status:'completed',dependsOn:[],prompt:'',result:'done'}]};
  const recent={batchId:'new',status:'awaiting',revision:8,title:'new plan',createdMs:5,totalTokens:0,
    tasks:[{id:'second',config,dispatchId:'other',status:'awaiting',dependsOn:[],prompt:'inspect'}]};
  state.tasks=[task,member];
  state.batches=[old];
  show();await flush();
  check($('#tab-tasks-label').innerText==='进度','history permanently occupied progress');
  click('#tab-native');
  let release;
  intercept((name,args,ok)=>{
    if(name!=='poll_state' || release)return false;
    release=()=>ok({...state,batches:[old],batch:undefined});
    return true;
  });
  click('#btn-refresh');
  await wait(()=>release,'prior poll');
  state.batches=[recent,old];state.batch=recent;
  show();await flush();
  check($('#exec-switch').dataset.active==='collab' && $('#tab-groups').classList.contains('active') &&
    $('.batch-card[data-batch-id="new"]')?.open,'missing host launch');
  delete state.batch;
  release();await flush();
  check($('.batch-card[data-batch-id="new"]')?.open,'stale response hid the confirmation');
  click('.batch-history summary');
  await wait(()=>$('.batch-card[data-batch-id="old"]'),'old group');
  click('.batch-card[data-batch-id="old"] summary');
  await wait(()=>$('.batch-card[data-batch-id="old"] [data-batch-action="view"]'),'member');
  click('.batch-card[data-batch-id="old"] [data-batch-action="view"]');
  await flush();
  check($('#exec-switch').dataset.active==='opencode' && !$('#member-bar').hidden &&
    $('#batch-groups').hidden && $('#btn-member-back').offsetWidth,'did not activate selected member');
  click('#btn-member-back');
  await wait(()=>!$('#batch-groups').hidden && $('.batch-card[data-batch-id="old"]')?.open,'member group not restored');
  send({method:'ui/notifications/host-context-changed',params:{conversationId:'B',cwd:state.activeCwd}});
  await flush();
  check($('#batch-groups').hidden && !$('#batch-groups').textContent.includes('old plan'),'group leaked while switching chats');
});
