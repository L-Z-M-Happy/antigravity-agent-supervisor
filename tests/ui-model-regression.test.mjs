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
