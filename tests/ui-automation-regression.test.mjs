import { panelTest } from './panel-harness.mjs';

panelTest('disabling automation retains tightened grants through re-enabling and isolates invalid limits', async ({
  $,click,check,get,state,show,wait,flush,intercept,input,
})=>{
  state.automationPolicy={enabled:true,confirmEach:false,allowModel:true,allowEffort:true,allowAgent:true,
    allowWorkspace:true,allowPermission:true,models:{codex:['cx','cx2'],opencode:[]},agents:['plan','build'],
    maxPermission:'workspace-auto',maxConcurrent:3,minFreeMiB:512,revision:2};
  state.codexModels=['cx','cx2'].map(id=>({id,displayName:id,efforts:['high']}));
  show();await flush();
  intercept((name,args,ok)=>{
    if(name!=='automation_settings')return false;
    state.automationPolicy={...args.policy,revision:args.policy.revision+1};
    ok({policy:state.automationPolicy});return true;
  });
  click('#btn-settings');
  click('#catalog-codex summary');click('#catalog-agents summary');
  await wait(()=>$('#catalog-codex [value="cx2"]') && $('#catalog-agents [value="build"]'),'grant lists');
  click('#catalog-codex [value="cx2"]');click('#catalog-agents [value="build"]');
  click('[name="automation-permission"][value="read-only"]');click('#automation-confirmEach');
  click('#automation-allowWorkspace');input('#automation-maxConcurrent','2');
  click('#automation-enabled');click('#settings-save');
  await wait(()=>!$('#modal-settings').open,'disable');await flush();
  const tightened=p=>p.models.codex.join()==='cx' && p.agents.join()==='plan' && p.confirmEach &&
    !p.allowWorkspace && p.maxPermission==='read-only' && p.maxConcurrent===2;
  const first=get('automation_settings')[0].policy;
  check(!first.enabled && tightened(first),'disable discarded grant changes');
  click('#btn-settings');click('#automation-enabled');
  check($('#automation-confirmEach').checked && $('[name="automation-permission"][value="read-only"]').checked,
    're-enabled with old permissions');
  click('#settings-save');
  await wait(()=>!$('#modal-settings').open,'enable');await flush();
  const second=get('automation_settings')[1].policy;
  check(second.enabled && tightened(second),'re-enable restored broader grants');

  click('#btn-settings');click('#automation-allowAgent');
  input('#automation-maxConcurrent','9');input('#automation-minFreeMiB','768');
  click('#automation-enabled');
  check($('#settings-feedback').innerText.includes('并发数无效') && !$('#settings-save').disabled,
    'hidden invalid input blocks disabling or disappears silently');
  click('#settings-save');
  await wait(()=>!$('#modal-settings').open,'safe disable');
  const third=get('automation_settings')[2].policy;
  check(!third.enabled && !third.allowAgent && third.minFreeMiB===768 && tightened(third),
    'invalid concurrent limit changed other settings');
});

panelTest('switching to an empty executor survives refresh after disabling automation with history', async ({
  $,click,check,get,state,task,show,wait,flush,intercept,
})=>{
  const config={executor:'codex',model:'cx',role:'review',permission:'read-only',agent:'',effort:'high',
    mode:'read-only',workspace:'auto',codexSandbox:'read-only',codexApproval:'never',policyRevision:2,settingsRevision:1};
  state.automationPolicy={enabled:false,revision:3};
  state.tasks=[{...task,mode:'read-only',automation:config,instanceId:'old-id'}];
  state.batches=[{batchId:'old',title:'Done',status:'completed',createdMs:1,totalTokens:0,revision:1,tasks:[]}];
  show();await flush();
  intercept((name,args,ok)=>{
    if(name!=='save_settings')return false;
    state.settings={...state.settings,executor:args.executor,updatedMs:2};
    ok({settings:state.settings});return true;
  });
  click('#btn-exec-opencode');
  check($('#exec-switch').dataset.active==='opencode','did not activate immediately');
  await wait(()=>get('poll_state').some(r=>r.inspect_executor==='opencode'),'OpenCode catalog');await flush();
  const saves=get('save_settings');
  check($('#exec-switch').dataset.active==='opencode' && saves.length===1 && saves[0].scope==='chat' &&
    saves[0].executor==='opencode' && saves[0].settings_revision===1,'switched back or changed defaults');
});

panelTest('empty executor previews never modify settings used by active groups or enabled automation', async ({
  $,click,check,get,state,show,wait,flush,
})=>{
  state.automationPolicy={enabled:false,revision:2};
  state.batches=[{batchId:'live',title:'Live',status:'queued',createdMs:1,totalTokens:0,revision:2,tasks:[]}];
  for (const enabled of [false,true]) {
    state.automationPolicy.enabled=enabled;
    if(enabled)state.batches=[];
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

panelTest('missing workspace allows scoped stop and dismiss, even after a stale confirmation',async({
  $,click,check,get,state,show,wait,flush,intercept,
})=>{
  const batch={batchId:'live',title:'Live',status:'awaiting',createdMs:1,totalTokens:0,revision:3,tasks:[]};
  state.batches=[batch];show();await flush();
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
  state.batches=[original];show();await flush();
  let respond;
  intercept((name,args,ok)=>{
    if(name!=='batch_control' || args.action!=='status')return false;
    respond=()=>ok({batch:{...original,status:'aborted',revision:5}});return true;
  });
  click('[data-batch-action=status]');await wait(()=>respond,'pending status request');
  check($('[data-batch-action=status]').disabled,'concurrent status request enabled');
  state.conversationId=state.settings.conversationId='B';
  state.batches=[{...original,title:'Replacement B'}];
  send({method:'ui/notifications/host-context-changed',params:{conversationId:'B',cwd:state.activeCwd}});
  show();await flush();respond();await flush();
  check($('.batch-card').innerText.includes('Replacement B') && $('.batch-card .badge').innerText==='停止中' &&
    !$('.batch-card').innerText.includes('Original A'),'stale receipt crossed scope');
});
