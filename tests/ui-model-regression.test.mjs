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
    check($('#pick-model-label').textContent === name && $('#btn-pick-model').title.includes(id), 'ambiguous ID');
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
