import { panelTest } from './panel-harness.mjs';

panelTest('cold or partial catalogs preserve the saved Codex effort in the slider and first dispatch', async ({
  $, state, show, flush, check, get, wait, input, click,
}) => {
  Object.assign(state.settings, { codexPolicy: 'custom', codexModel: 'my-model', codexEffort: 'persistent' });
  const selected = { id: 'my-model', displayName: 'My model', efforts: ['low', 'high', 'persistent'] };
  const unrelated = { id: 'other', displayName: 'Other', efforts: ['low'], isDefault: true };
  for (const models of [[selected], [], [unrelated], [{ ...selected, efforts: [] }]]) {
    state.codexModels = models;
    show(); await flush();
    check($('#effort-readout').textContent === 'persistent', 'lost saved level');
    check($('#effort-track').getAttribute('aria-valuetext') === 'persistent', 'inconsistent slider');
    check(!$('#composer-send').disabled, 'a different or missing catalog blocked the draft');
  }
  input('#composer-input', 'test');
  click('#composer-send');
  await wait(() => get('open_supervisor').length, 'first dispatch');
  const [sent] = get('open_supervisor');
  check(sent.model === 'my-model' && sent.effort === 'persistent', 'dispatched fallback instead of saved level');
  check(!get('save_settings').length, 'catalog updates wrote settings');
});

panelTest('OpenCode shows distinct nested model names and retains full IDs and variants on continuation', async ({
  $, state, task, show, flush, check, get, wait, input, click,
}) => {
  state.tasks = [{ ...task, executor: 'opencode' }];
  Object.assign(state.settings, { executor: 'opencode', opencodePolicy: 'custom', opencodeVariant: 'custom-variant' });
  for (const name of ['model-a', 'model-b']) {
    const id = 'openrouter/deepseek/' + name;
    state.settings.opencodeModel = id;
    show(); await flush();
    check($('#pick-model-label').textContent === 'deepseek/' + name && $('#btn-pick-model').title.includes(id), 'ambiguous ID');
    check($('#effort-readout').textContent === 'custom-variant', 'lost variant');
  }
  input('#composer-input', 'continue');
  click('#composer-send');
  await wait(() => get('continue_task').length, 'continuation');
  const [sent] = get('continue_task');
  check(sent.model === state.settings.opencodeModel && sent.effort === 'custom-variant', 'lost full ID or variant');
});

panelTest('an unavailable saved effort can be reset without losing the draft or silently changing settings', async ({
  $, state, show, flush, check, get, wait, input, click, intercept,
}) => {
  Object.assign(state.settings, { codexPolicy: 'custom', codexModel: 'test', codexEffort: 'persistent' });
  input('#composer-input', 'keep me');
  state.codexModels = [{ id: 'test', displayName: 'Test', efforts: ['low', 'high'] }];
  show(); await flush();
  check($('#composer-send').disabled && !$('#composer-guard').hidden &&
    $('#composer-guard-text').textContent.includes('persistent'), 'missing effort warning');
  check(!get('save_settings').length, 'silently overwrote the draft settings');
  intercept((name, args, ok) => {
    if (name !== 'save_settings') return false;
    Object.assign(state.settings, { codexEffort: args.codex_effort, updatedMs: 2 });
    ok({ settings: state.settings, globalDefaults: state.globalDefaults });
    return true;
  });
  $('#effort-track').dispatchEvent(new KeyboardEvent('keydown', { key: 'Home' }));
  click('#composer-send');
  await wait(() => get('open_supervisor').length, 'send after resetting level');
  const [sent] = get('open_supervisor');
  check(sent.prompt === 'keep me' && sent.effort === '' && get('save_settings')[0].codex_effort === '',
    'reset lost the draft or failed to clear the level');
});

panelTest('stale model capabilities do not block steering an already running task', async ({
  $, state, task, show, flush, check, get, wait, input, click,
}) => {
  state.tasks = [{ ...task, status: 'running', endedMs: null }];
  Object.assign(state.settings, { codexPolicy: 'custom', codexModel: 'test', codexEffort: 'persistent' });
  state.codexModels = [{ id: 'test', displayName: 'Test', efforts: ['low'] }];
  show(); await flush();
  input('#composer-input', 'one more thing');
  check(!$('#composer-send').disabled, 'cannot steer');
  click('#composer-send');
  await wait(() => get('steer_task').length, 'steer');
  check(!('effort' in get('steer_task')[0]), 'unexpected override');
});

panelTest('live model catalog changes preserve search, update controls and dismiss on executor change', async ({
  $, state, show, flush, check, get, input, click, send,
}) => {
  state.conversationId = state.settings.conversationId = '_global';
  send({ method: 'ui/notifications/host-context-changed', params: { conversationId: null, cwd: state.activeCwd } });
  show(); await flush();
  click('#btn-pick-model');
  const search = $('#pop-model-search');
  search.focus();
  input('#pop-model-search', '测试');
  search.setSelectionRange(1, 1);
  state.codexModels = [
    { id: 'match', displayName: '测试模型', efforts: ['low'] },
    { id: 'other', displayName: 'Other', efforts: [] },
  ];
  Object.assign(state.settings, { codexSandbox: 'read-only', codexPolicy: 'custom', codexModel: 'match', updatedMs: 2 });
  show(); await flush();
  check($('#pop-model-search') === search && search.ownerDocument.activeElement === search &&
    search.selectionStart === 1 && search.value === '测试', 'input focus, cursor or query reset');
  check($('#composer-popover .pop-head strong').textContent.includes('Codex 模型选择 (2)'), 'stale model count');
  check($('[data-pick-model="match"]').classList.contains('active') && !$('[data-pick-model="other"]'),
    'search or selection stale');
  check($('[data-pick-inherit]').classList.contains('subtle') &&
    $('#composer-popover [data-open-perm-pop]').textContent.includes('只读保护'), 'stale policy or permissions');
  Object.assign(state.settings, { executor: 'opencode', updatedMs: 3 });
  state.opencodeModels = [{ id: 'test/model-o', displayName: 'Test OC', efforts: [] }];
  show(); await flush();
  check(!$('#composer-popover').hidden && $('#pop-model-search') === search,'legacy preference hijacked visible executor');
  click('#btn-exec-opencode'); await flush();
  check($('#composer-popover').hidden && $('#btn-pick-model').getAttribute('aria-expanded') === 'false',
    'picker still open on a different executor');
  click('#btn-pick-model');
  check($('#composer-popover .pop-head strong').textContent.includes('OpenCode 模型选择 (1)') &&
    !$('[data-open-perm-pop]') && $('[data-pick-model="test/model-o"]') && !get('save_settings').length,
    'mixed executor controls');
});

panelTest('restoring a multiline draft through the unbound panel measures the visible input', async ({
  $, state, show, flush, check, send, input,
}) => {
  const text = 'one\ntwo\nthree\nfour\nfive\nsix\nseven';
  input('#composer-input', text);
  const height = $('#composer-input').getBoundingClientRect().height;
  for (const id of ['_global', 'A']) {
    state.conversationId = state.settings.conversationId = id;
    send({ method: 'ui/notifications/host-context-changed',
      params: { conversationId: id === 'A' ? id : null, cwd: state.activeCwd } });
    show(); await flush();
    check($('.composer-input-row').hidden === (id === '_global'), 'wrong input visibility');
  }
  check(height > 34 && $('#composer-input').getBoundingClientRect().height === height &&
    $('#composer-input').value === text, 'restored draft collapsed or lost text');
});

panelTest('opening a model or Agent menu checks only the visible CLI and coalesces in-flight reads',async({
  $,state,show,flush,check,get,input,click,wait,intercept,
})=>{
  const model=id=>({id,displayName:id,efforts:['low']});
  state.codexModels=[model('old')];
  state.opencodeModels=[model('team/current')];
  show();await flush();
  let finish;
  const reads=()=>get('poll_state').filter(a=>a.inspect_on_demand);
  intercept((name,args,ok)=>{
    if(name!=='poll_state'||!args.inspect_on_demand)return false;
    finish=()=>{finish=undefined;ok(state);};
    return true;
  });
  input('#composer-input','draft');
  click('#btn-pick-model');
  check($('[data-pick-model="old"]'),'did not show cached data first');
  await wait(()=>finish,'catalog check');
  click('#btn-pick-model');click('#btn-pick-model');
  input('#pop-model-search','new');
  const search=$('#pop-model-search');
  state.codexModels=[model('new')];finish();
  await wait(()=>$('[data-pick-model="new"]'),'live catalog');
  await flush();
  check(reads().length===1 && !reads()[0].refresh_capabilities && reads()[0].inspect_executor==='codex' &&
    reads()[0].conversation_id==='A' && reads()[0].cwd===state.activeCwd,'unscoped or excessive inspection');
  check($('#pop-model-search')===search&&search.value==='new'&&$('#composer-input').value==='draft','menu or draft lost');
  click('#btn-exec-opencode');await flush();
  click('#btn-pick-model');await wait(()=>finish,'OpenCode catalog');
  check(reads()[1].inspect_executor==='opencode','wrong executor');
  state.executors.opencode.error='offline <em>error</em>';
  finish();await flush();
  check($('#pop-model-list .policy-warning').innerText.includes('过期') &&
    $('[data-pick-model="team/current"]')&&!$('#pop-model-list em'),'cached model shown as verified');
  click('#btn-exec-extra');await wait(()=>finish,'OpenCode agents');
  check($('#composer-popover .policy-warning'),'agent warning missing');
  delete state.executors.opencode.error;
  state.opencodeCapabilities.agents=[{id:'agent-a',mode:'primary'}];
  finish();await wait(()=>$('[data-pick-agent="agent-a"]'),'new agent');
  check(!$('#composer-popover .policy-warning'),'stale warning not cleared');
  click('#btn-refresh');
  await wait(()=>get('poll_state').some(a=>a.refresh_capabilities && !a.inspect_on_demand &&
    a.inspect_executor==='opencode'),'manual force refresh');
  check(!get('save_settings').length,'menu inspection wrote settings');
});

panelTest('batch editor rechecks warm model lists, retains draft and flags removed levels without saving',async({
  $,state,show,flush,check,get,input,click,wait,intercept,
})=>{
  const config={executor:'codex',model:'cx',effort:'high',role:'review',mode:'read-only',permission:'read-only',workspace:'auto'};
  const batch={batchId:'b',title:'Plan',revision:1,status:'awaiting',totalTokens:0,createdMs:6,tasks:[
    {id:'a',title:'Inspect',dispatchId:'first',status:'awaiting',prompt:'Check',dependsOn:[],config},
  ]};
  state.codexModels=[{id:'cx',efforts:['high']}];state.batches=[batch];state.batch=batch;
  show();await flush();delete state.batch;
  click('.batch-text summary');click('[data-batch-action=edit]');await flush();
  input('.batch-editor textarea','preserve me');
  const model=$('.batch-editor [name=model]'),effort=$('.batch-editor [name=effort]');
  let finish;
  intercept((name,args,ok)=>{
    if(name!=='list_models')return false;
    finish=(models,error)=>{finish=undefined;ok({codex:{models,status:{error}}});};
    return true;
  });
  model.dispatchEvent(new PointerEvent('pointerdown'));model.click();
  await wait(()=>finish,'on demand read');
  const calls=get('list_models');
  check(calls.length===1 && !calls[0].refresh && calls[0].executor==='codex' &&
    calls[0].conversation_id==='A' && calls[0].cwd===state.activeCwd,'wrong lookup');
  finish([...state.codexModels,{id:'new',efforts:['low']}]);
  await wait(()=>model.options.length===2,'new model');
  check(model.value==='cx'&&effort.value==='high' && $('.batch-editor textarea').value==='preserve me','draft reset');
  model.click();await wait(()=>finish,'retry cached read');
  finish(state.codexModels,'offline');await flush();
  check(!$('.batch-editor .policy-warning').hidden && model.value==='cx' && effort.value==='high','cached result not marked');
  click('[data-batch-action=refresh]');await wait(()=>finish,'manual refresh');
  check(get('list_models')[2].refresh,'manual refresh used cache');
  finish([{id:'cx',efforts:['low']}]);await flush();
  check(!effort.validity.valid && $('.batch-editor .policy-warning').hidden,'removed level silently replaced');
  click('[data-batch-action=save]');await flush();
  check(!get('batch_control').length,'invalid edit saved');
  effort.value='low';effort.dispatchEvent(new Event('change'));
  check(effort.validity.valid,'replacement level rejected');
  model.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown'}));
  await wait(()=>finish,'keyboard lookup');
  click('[data-batch-action=discard]');finish([]);await flush();
  check(!$('.batch-editor')&&!get('save_settings').length,'closed editor modified');
});

panelTest('OpenCode distinguishes Go, regular and custom providers without changing the active draft',async({
  $,state,task,show,flush,check,click,input,get,wait,intercept,
})=>{
  const model=provider=>({providerId:provider,id:provider+'/same',displayName:'Same',efforts:['max']});
  state.tasks=[{...task,executor:'opencode',model:'opencode/same'}];
  Object.assign(state.settings,{executor:'opencode',opencodePolicy:'custom',opencodeModel:'opencode/same',opencodeVariant:'max'});
  state.opencodeModels=['opencode','opencode-go','vendor'].map(model);
  show();await flush();
  input('#composer-input','pending text');
  click('#btn-pick-model');
  const option=id=>$('[data-pick-model="'+id+'"]');
  check(option('opencode-go/same').textContent.includes('OpenCode Go') &&
    !option('opencode/same').textContent.includes('OpenCode Go') &&
    option('vendor/same').textContent.includes('vendor/same'),'provider identity missing');
  check($('#pick-model-label').textContent==='same' && $('#btn-pick-model').title.includes('opencode/same') && $('.task-model').innerText==='same' && $('.task-model').title==='opencode/same','provider omitted');
  input('#pop-model-search','OpenCode Go');
  check(option('opencode-go/same')&&!option('opencode/same'),'friendly provider search failed');
  intercept((name,args,ok)=>{
    if(name!=='save_settings')return false;
    Object.assign(state.settings,{opencodeModel:args.opencode_model,updatedMs:2});
    ok({settings:state.settings,globalDefaults:state.globalDefaults});
    return true;
  });
  click('[data-pick-model="opencode-go/same"]');click('#composer-send');
  await wait(()=>get('continue_task').length,'selected model sent');
  const sent=get('continue_task')[0];
  check(sent.model==='opencode-go/same'&&sent.reply==='pending text'&&sent.effort==='max','wrong provider or lost draft');
  check(get('save_settings')[0].scope==='chat' && $('#pick-model-label').textContent==='same' && $('#btn-pick-model').title.includes('opencode-go/same') &&
    $('.task-model').innerText==='same' && $('.task-model').title==='opencode/same','history or defaults overwritten');
});

panelTest('a removed OpenCode provider blocks a new send and default promotion until explicitly reselected',async({
  $,state,show,flush,check,click,input,get,wait,intercept,
})=>{
  const stale='opencode/example',go='opencode-go/example';
  Object.assign(state.settings,{executor:'opencode',opencodePolicy:'custom',opencodeModel:stale});
  state.opencodeModels=[{id:go,displayName:'Example',efforts:[]}];
  show();await flush();click('#btn-exec-opencode');await flush();
  input('#composer-input','keep me');
  check($('#composer-send').disabled && $('#composer-guard-text').textContent.includes(stale) &&
    $('#composer-guard-text').textContent.includes('重新选择'),'invalid saved ID not identified');
  $('#composer-input').dispatchEvent(new KeyboardEvent('keydown',{ctrlKey:true,key:'Enter'}));
  click('#btn-pick-model');await flush();
  check($('#pop-model-list .policy-warning')?.textContent.includes(stale) && $('[data-save-as-global]').disabled,
    'missing picker warning or default protection');
  check(!get('save_settings').length&&!get('open_supervisor').length,'silent switch or dispatch');
  intercept((name,args,ok)=>{
    if(name!=='save_settings')return false;
    Object.assign(state.settings,{opencodeModel:args.opencode_model,updatedMs:2});
    ok({settings:state.settings,globalDefaults:state.globalDefaults});return true;
  });
  click('[data-pick-model="opencode-go/example"]');
  check($('#composer-input').value==='keep me' && $('#composer-guard').hidden,'replacement lost draft or did not clear warning');
  click('#composer-send');await wait(()=>get('open_supervisor').length,'repaired model');
  const sent=get('open_supervisor')[0];
  check(sent.model===go && sent.prompt==='keep me' && get('save_settings').length===1,'incorrect repair');
});

panelTest('running OpenCode input continues to steer while a saved model is missing',async({
  $,state,task,show,flush,check,input,click,wait,get,
})=>{
  state.tasks=[{...task,executor:'opencode',status:'running',model:'opencode-go/current',endedMs:null}];
  Object.assign(state.settings,{executor:'opencode',opencodePolicy:'custom',opencodeModel:'opencode/retired'});
  state.opencodeModels=[{id:'opencode-go/current',displayName:'Current',efforts:[]}];
  show();await flush();input('#composer-input','still steering');
  click('#composer-send');await wait(()=>get('steer_task').length,'steering');
  check(!get('save_settings').length&&!('model' in get('steer_task')[0]),'stale default changed live model');
});

panelTest('OpenCode saved selection is preserved when the unbound catalog loses a provider before save',async({
  $,state,send,show,flush,check,click,get,
})=>{
  state.conversationId=state.settings.conversationId='_global';
  send({method:'ui/notifications/host-context-changed',params:{conversationId:null,cwd:state.activeCwd}});
  state.opencodeModels=['opencode/a','opencode-go/a'].map(id=>({id,displayName:'A',efforts:[]}));
  show();await flush();click('#btn-exec-opencode');await flush();
  click('#btn-pick-model');click('[data-pick-model="opencode/a"]');
  state.opencodeModels.shift();show();await flush();
  check($('#defaults-save').disabled && $('#composer-guard-text').textContent.includes('opencode/a'),'stale global draft is savable');
  check(!get('save_settings').length && $('#pick-model-label').textContent==='a' && $('#btn-pick-model').title.includes('opencode/a'),'silently replaced global model');
  click('#btn-pick-model');click('[data-pick-model="opencode-go/a"]');
  check(!$('#defaults-save').disabled && $('#composer-guard').hidden,'cannot save repaired defaults');
});

panelTest('an outdated global OpenCode default is visible without blocking a valid chat override',async({
  $,state,show,flush,check,click,get,
})=>{
  state.inheritsGlobalDefaults=false;
  state.globalDefaults={...state.settings,opencodePolicy:'custom',opencodeModel:'opencode/old'};
  Object.assign(state.settings,{opencodePolicy:'custom',opencodeModel:'opencode-go/old'});
  state.opencodeModels=[{id:'opencode-go/old',displayName:'Old',efforts:[]}];
  show();await flush();click('#btn-exec-opencode');await flush();click('#btn-pick-model');
  const warning=$('#pop-model-list .policy-warning')?.textContent;
  check(warning?.includes('全局默认')&&warning.includes('opencode/old'),'hidden stale global model');
  check(!$('#composer-send').disabled&&!$('[data-save-as-global]').disabled&&!get('save_settings').length,'chat blocked or silently updated');
});

panelTest('pending executor choices reflect the saved full OpenCode model and isolate Codex',async({
  $,state,task,show,flush,check,get,
})=>{
  state.tasks=[{...task,executor:'',status:'pending',nativeSessionId:'',endedMs:null}];
  Object.assign(state.settings,{opencodePolicy:'custom',opencodeModel:'opencode/missing'});
  state.opencodeModels=[{id:'opencode-go/missing',displayName:'Model',efforts:[]}];
  show();await flush();
  check($('.alert-card').textContent.includes('opencode/missing') && $('[data-confirm-exec=opencode]').disabled &&
    !$('[data-confirm-exec=codex]').disabled,'wrong pending options');
  Object.assign(state.settings,{opencodeModel:'opencode-go/missing',updatedMs:2});
  show();await flush();
  check($('.alert-card').textContent.includes('opencode-go/missing') && !$('[data-confirm-exec=opencode]').disabled &&
    !get('confirm_pending').length,'updated pending model missing or started early');
});

panelTest('group model selection keeps same-name Go and regular IDs distinct',async({
  $,state,show,flush,check,click,
})=>{
  const config={executor:'opencode',model:'opencode-go/same',effort:'max',agent:'build',role:'develop',permission:'native',mode:'write',workspace:'auto'};
  const batch={batchId:'test',title:'Plan',status:'awaiting',revision:1,totalTokens:0,createdMs:1,
    tasks:[{id:'a',config,title:'Work',dispatchId:'a1',status:'awaiting',prompt:'Use Go',dependsOn:[]}]};
  state.opencodeModels=['opencode/same','opencode-go/same'].map(id=>({id,efforts:['max']}));
  state.opencodeCapabilities.agents=[{id:'build',mode:'primary'}];
  state.batches=[batch];state.batch=batch;show();await flush();delete state.batch;
  const group=$('.batch-model').textContent;
  check(group.includes('OpenCode Go')&&group.includes('opencode-go/same'),'ambiguous group model');
  click('.batch-text summary');click('[data-batch-action=edit]');await flush();
  const model=$('.batch-editor [name=model]');
  check(model.value==='opencode-go/same'&&model.selectedOptions[0].textContent.includes('OpenCode Go') &&
    model.options[0].value==='opencode/same','provider silently switched on edit');
});

panelTest('OpenCode inheritance follows the selected Agent for the ID, default marker and available effort levels',async({
  $,state,show,flush,check,click,get,wait,intercept,input,
})=>{
  Object.assign(state.settings,{executor:'opencode',opencodeAgent:'',opencodePolicy:'custom',opencodeModel:'opencode/same',opencodeVariant:'high'});
  Object.assign(state.executors.opencode,{defaultAgent:'build',defaultModel:'opencode/same'});
  state.opencodeCapabilities.agents=[{id:'build',model:'opencode-go/same',variant:'max',mode:'primary'}];
  state.opencodeModels=[
    {id:'opencode/same',displayName:'Regular',efforts:['high'],isDefault:true},
    {id:'opencode-go/same',displayName:'Go',efforts:['low','max']},
  ];
  intercept((name,args,ok)=>{
    if(name!=='save_settings')return false;
    Object.assign(state.settings,{opencodePolicy:args.opencode_policy,opencodeModel:args.opencode_model,
      opencodeVariant:args.opencode_variant,updatedMs:2});
    ok({settings:state.settings,globalDefaults:state.globalDefaults});return true;
  });
  show();await flush();click('#btn-exec-opencode');await flush();
  check($('#pick-model-label').textContent==='same' && $('#btn-pick-model').title.includes('opencode/same'),'agent replaced explicit model');
  click('#btn-pick-model');
  check($('[data-pick-model="opencode/same"]').classList.contains('active') &&
    !$('[data-pick-model="opencode/same"] .badge.blue') &&
    $('[data-pick-model="opencode-go/same"] .badge.blue'),'wrong agent default');
  click('[data-pick-inherit]');await wait(()=>get('save_settings').length,'inherit');
  await flush();
  check($('#pick-model-label').textContent==='same' && $('#btn-pick-model').title.includes('opencode-go/same') &&
    $('#effort-ticks').childElementCount===3 && $('#effort-readout').textContent==='默认 · max','wrong inherited ID or levels');
  const edit=get('save_settings')[0];
  check(edit.opencode_policy==='inherit'&&edit.opencode_model===''&&edit.opencode_variant==='','pinned agent or kept incompatible variant');
  click('#btn-pick-model');check($('[data-pick-model="opencode-go/same"]').classList.contains('active'),'agent not selected');
  click('#btn-pick-model');input('#composer-input','test');click('#composer-send');
  await wait(()=>get('open_supervisor').length,'inherited dispatch');
  const sent=get('open_supervisor')[0];
  check(!sent.model&&!sent.effort,'native inheritance converted to explicit routing');
});

panelTest('OpenCode read-only agent defaults never fall through to a different supplier or override a pinned member',async({
  $,state,task,show,flush,check,click,get,
})=>{
  const roles=['build','plan','explore'];
  state.tasks=[{...task,executor:'opencode',mode:'read-only'}];
  Object.assign(state.settings,{executor:'opencode',opencodeAgent:'build',opencodePolicy:'inherit'});
  state.executors.opencode.defaultModel='opencode/project';
  state.opencodeCapabilities.agents=roles.map(id=>({id,mode:'all',model:'custom/'+id}));
  state.opencodeModels=[...roles.map(id=>'custom/'+id),'opencode/project','opencode-go/pinned']
    .map(id=>({id,displayName:id,efforts:id==='custom/plan'?['low','high']:['max'],isDefault:id==='opencode/project'}));
  show();await flush();
  check($('#pick-model-label').textContent==='plan' && $('#btn-pick-model').title.includes('custom/plan') && $('#effort-ticks').childElementCount===3,'read-only plan ignored');
  state.settings.opencodeAgent='explore';show();await flush();
  check($('#pick-model-label').textContent==='explore' && $('#btn-pick-model').title.includes('custom/explore') && $('#effort-ticks').childElementCount===2,'explore ignored');
  state.opencodeCapabilities.agents.find(a=>a.id==='explore').model='removed/agent';
  show();await flush();
  check($('#pick-model-label').textContent==='agent' && $('#btn-pick-model').title.includes('removed/agent') && $('#composer-send').disabled &&
    $('#composer-guard-text').textContent.includes('removed/agent'),'unavailable agent fell through');
  state.tasks[0].automation={executor:'opencode',model:'opencode-go/pinned',effort:'max',settingsRevision:1,schemaVersion:2,mode:'read-only',permission:'read-only',agent:'plan'};
  show();await flush();
  check($('#btn-pick-model').disabled && $('#pick-model-label').textContent==='pinned' && $('#btn-pick-model').title.includes('opencode-go/pinned') &&
    $('#effort-readout').textContent==='max'&&!$('#composer-send').disabled,'lost pinned member config');
  click('#btn-composer-mode');
  check($('#pick-model-label').textContent==='agent' && $('#btn-pick-model').title.includes('removed/agent')&&!get('save_settings').length,'crossed settings scope');
});

panelTest('switching inherited Agents drops only an incompatible variant and does not invent levels',async({
  $,state,show,flush,check,click,get,wait,intercept,
})=>{
  state.executors.opencode.defaultModel='opencode/project';
  state.opencodeCapabilities.agents=[{id:'build',model:'opencode-go/one',mode:'primary'},{id:'test-agent',model:'vendor/two',mode:'all'}];
  state.opencodeModels=[{id:'opencode-go/one',displayName:'One',efforts:['max']},{id:'vendor/two',displayName:'Two',efforts:[]}];
  Object.assign(state.settings,{opencodePolicy:'inherit',opencodeAgent:'build',opencodeVariant:'max'});
  intercept((name,args,ok)=>{
    if(name!=='save_settings')return false;
    Object.assign(state.settings,{opencodeAgent:args.opencode_agent,opencodeVariant:args.opencode_variant,updatedMs:2});
    ok({settings:state.settings,globalDefaults:state.globalDefaults});return true;
  });
  show();await flush();click('#btn-exec-opencode');await flush();
  click('#btn-exec-extra');check($('[data-pick-agent="test-agent"]').textContent.includes('vendor/two'),'provider hidden');
  click('[data-pick-agent="test-agent"]');await wait(()=>get('save_settings').length,'changed Agent');
  await flush();
  check($('#pick-model-label').textContent==='two' && $('#btn-pick-model').title.includes('vendor/two') && $('#effort-readout').textContent==='默认' &&
    $('#effort-track').getAttribute('aria-disabled')==='true','invented variant or stale model');
  check(get('save_settings')[0].opencode_variant==='' && !('opencode_model' in get('save_settings')[0]),'wrong override');
});

panelTest('a stale OpenCode variant is recoverable even when the provider exposes no alternatives',async({
  $,state,show,flush,check,get,intercept,click,wait,input,
})=>{
  Object.assign(state.settings,{opencodePolicy:'custom',opencodeModel:'lab/current',opencodeVariant:'max'});
  state.opencodeModels=[{id:'lab/current',displayName:'Current',efforts:[]}];
  state.opencodeCapabilities.agents=[{id:'build',mode:'primary',model:'lab/current',variant:'invalid'}];
  intercept((name,args,ok)=>{
    if(name!=='save_settings')return false;
    Object.assign(state.settings,{opencodeVariant:args.opencode_variant,updatedMs:2});
    ok({settings:state.settings,globalDefaults:state.globalDefaults});return true;
  });
  show();await flush();click('#btn-exec-opencode');await flush();input('#composer-input','draft');
  check($('#composer-send').disabled&&$('#composer-guard-text').textContent.includes('max')&&
    $('#effort-track').getAttribute('aria-disabled')==='false'&&!get('save_settings').length,'stale variant was reset or sent');
  $('#effort-track').dispatchEvent(new KeyboardEvent('keydown',{key:'Home'}));
  await wait(()=>get('save_settings').length,'explicit reset');await flush();
  check(!$('#composer-send').disabled && $('#effort-track').getAttribute('aria-disabled')==='true' &&
    $('#effort-ticks').childElementCount===1 && $('#composer-input').value==='draft','reset failed or phantom stops');
  Object.assign(state.settings,{opencodePolicy:'inherit',opencodeModel:'',updatedMs:3});
  show();await flush();
  check($('#composer-send').disabled && $('#composer-guard-text').textContent.includes('invalid'),'invalid inherited level can be sent');
});

panelTest('a draft stays bound to the provider even when another window selects the same short model name',async({
  $,state,task,input,show,flush,click,get,check,wait,intercept,
})=>{
  const original='opencode-go/same', replacement='opencode/same';
  state.tasks=[{...task,executor:'opencode',model:original}];
  state.settings={...state.settings,executor:'opencode',opencodePolicy:'custom',opencodeModel:original};
  state.opencodeModels=[original,replacement].map(id=>({id,providerId:id.split('/')[0],efforts:[],displayName:'Same'}));
  show();await flush();input('#composer-input','draft for Go');
  state.settings={...state.settings,opencodeModel:replacement,updatedMs:2};show();await flush();
  $('#composer-input').dispatchEvent(new KeyboardEvent('keydown',{ctrlKey:true,key:'Enter'}));
  await flush();await flush();
  check(!get('continue_task').length && !get('open_supervisor').length && !get('save_settings').length,
    'another window silently redirected the draft');
  check(!$('#composer-guard').hidden && $('#composer-input').value==='draft for Go','draft lost or no warning');
  intercept((name,args,ok)=>{
    if(name!=='save_settings')return false;
    state.settings={...state.settings,opencodeModel:args.opencode_model,updatedMs:3};
    ok({settings:state.settings,globalDefaults:state.globalDefaults});return true;
  });
  click('#btn-pick-model');click('[data-pick-model="opencode-go/same"]');
  await wait(()=>!$('#composer-send').disabled,'explicitly restored provider');
  click('#composer-send');await wait(()=>get('continue_task').length,'resubmitted draft');
  const sent=get('continue_task')[0];
  check(sent.model===original && sent.reply==='draft for Go' && sent.parent_dispatch_id===task.dispatchId,
    'wrong provider, task or text');
});

panelTest('a live steering draft cannot fall back to a different OpenCode provider',async({
  $,state,task,input,show,flush,click,get,check,wait,
})=>{
  const original='opencode-go/same', replacement='opencode/same';
  state.tasks=[{...task,status:'running',executor:'opencode',instanceId:'run',model:original}];
  state.settings={...state.settings,executor:'opencode',opencodePolicy:'custom',opencodeModel:original};
  state.opencodeModels=[original,replacement].map(id=>({id,providerId:id.split('/')[0],efforts:[],displayName:'Same'}));
  show();await flush();input('#composer-input','draft for this turn');
  state.settings={...state.settings,opencodeModel:replacement,updatedMs:2};show();await flush();
  click('#composer-send');await wait(()=>get('steer_task').length,'steer to original session');
  const sent=get('steer_task')[0];
  check(sent.fallback==='fail' && sent.expected_instance_id==='run' && !('model' in sent),
    'steer fallback may launch a new turn under a different provider');
});
