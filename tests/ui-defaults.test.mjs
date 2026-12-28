import { panelTest } from './panel-harness.mjs';

panelTest('a bound model picker saves only its own model, policy and reasoning level', async ({
  $, click, state, show, flush, wait, check, get, intercept,
}) => {
  state.inheritsGlobalDefaults = false;
  state.globalDefaults = {...state.settings, executor:'ask', workspaceMode:'worktree', codexSandbox:'read-only', updatedMs:30};
  Object.assign(state.settings, {
    workspaceMode:'in-place', codexSandbox:'danger-full-access', codexApproval:'never', codexSpeed:'fast',
    codexPolicy:'custom', codexModel:'demo-cx', codexEffort:'high',
    opencodePolicy:'custom', opencodeModel:'demo/oc', opencodeVariant:'max', opencodeAgent:'plan',
  });
  intercept((name, args, ok) => {
    if (name !== 'save_settings') return false;
    state.globalDefaults.updatedMs++;
    ok({settings:state.settings, globalDefaults:state.globalDefaults, inheritsGlobalDefaults:false});
    return true;
  });
  for (const [executor, fields] of [
    ['opencode', {opencode_policy:'custom', opencode_model:'demo/oc', opencode_variant:'max'}],
    ['codex', {codex_policy:'custom', codex_model:'demo-cx', codex_effort:'high'}],
  ]) {
    show(); await flush();
    click('#btn-exec-'+executor);
    await flush();
    click('#btn-pick-model');
    check($('[data-save-as-global]').textContent.includes('默认模型'), 'scope unclear');
    const index = get('save_settings').length;
    const revision = state.globalDefaults.updatedMs;
    click('[data-save-as-global]');
    await wait(() => get('save_settings').length > index, 'model defaults saved');
    await flush();
    const {name, _ui_token, scope, conversation_id, settings_revision, base_values, ...changes} = get('save_settings')[index];
    check(conversation_id === 'A' && scope === 'global' && settings_revision === revision, 'wrong scope');
    check(Object.keys(changes).length === 3 && Object.entries(fields).every(([k,v]) => changes[k] === v),
      'unrelated fields changed ' + JSON.stringify(changes));
    check(Object.keys(base_values).length === 3 && Object.keys(base_values).every(k => k.startsWith(executor)),
      'unrelated settings can cause conflicts');
  }
});

panelTest('the full-access preset is not selected when approval still follows the CLI', async ({
  $, click, check, get, wait, state, send, show, flush,
}) => {
  state.conversationId = state.settings.conversationId = '_global';
  state.executors.codex.defaultApproval = 'on-request';
  send({method:'ui/notifications/host-context-changed', params:{conversationId:null,cwd:state.activeCwd}});
  show(); await flush();
  click('#btn-codex-perm');
  click('[data-pick-perm-preset="full-access"]');
  check($('[data-set-approval="never"]').classList.contains('active'), 'explicit preset lost');
  click('[data-set-approval="inherit"]');
  check($('[data-set-approval="inherit"]').classList.contains('active') &&
    !$('#native-permissions .perm-preset.active'), 'inherit shown as never');
  click('[data-save-perm-global]');
  await wait(() => get('save_settings').length, 'global save');
  const [save] = get('save_settings');
  check(save.codex_sandbox === 'danger-full-access' && save.codex_approval === 'inherit', 'CLI approval overridden');
});

panelTest('a permission dialog merges an unrelated Agent edit but stops a competing permission edit', async ({
  $, click, check, get, wait, state, send, show, flush, intercept,
}) => {
  state.conversationId = state.settings.conversationId = '_global';
  send({method:'ui/notifications/host-context-changed', params:{conversationId:null,cwd:state.activeCwd}});
  show(); await flush();
  intercept((name, args, ok) => {
    if (name !== 'save_settings') return false;
    Object.assign(state.settings, {codexSandbox:args.codex_sandbox, codexApproval:args.codex_approval, updatedMs:3});
    ok({settings:state.settings, globalDefaults:state.globalDefaults, inheritsGlobalDefaults:true});
    return true;
  });
  click('#btn-codex-perm'); click('[data-pick-perm-preset="read-only"]');
  Object.assign(state.settings, {opencodeAgent:'plan', updatedMs:2});
  show(); await flush();
  click('[data-save-perm-global]');
  await wait(() => get('save_settings').length, 'nonconflicting change');
  await flush();
  const [a] = get('save_settings');
  check(a.settings_revision === 2 && a.codex_sandbox === 'read-only' && a.codex_approval === 'never' &&
    !('opencode_agent' in a) && state.settings.opencodeAgent === 'plan', 'wrong permission merge');
  for (const conflict of [{codexSandbox:'workspace-write'}, {codexApproval:'on-request'}]) {
    click('#btn-codex-perm'); click('[data-pick-perm-preset="full-access"]');
    Object.assign(state.settings, conflict, {updatedMs:state.settings.updatedMs+1});
    show(); await flush();
    click('[data-save-perm-global]');
    check(!$('#native-permissions').open && $('#panel-error-text').textContent.includes('核对权限'), 'conflict hidden');
  }
  await new Promise(r=>setTimeout(r,100));
  check(get('save_settings').length === 1, 'stale permission change replayed');
});

panelTest('a first send waiting on a failed inherited permission save retains the draft and never dispatches', async ({
  $, click, check, get, wait, state, send, show, flush, input, intercept,
}) => {
  state.conversationId = state.settings.conversationId = '_global';
  state.settings.codexSandbox = 'danger-full-access';
  state.inheritsGlobalDefaults = true;
  send({method:'ui/notifications/host-context-changed', params:{conversationId:null,cwd:state.activeCwd}});
  show(); await flush();
  let reject;
  intercept((name, args, ok, fail) => {
    if (name !== 'save_settings') return false;
    if (!reject) reject = () => fail('busy');
    else fail('busy');
    return true;
  });
  click('#btn-codex-perm'); click('[data-pick-perm-preset="read-only"]'); click('[data-save-perm-global]');
  await wait(() => reject, 'pending global save');
  state.conversationId = 'B';
  state.settings = {...state.globalDefaults, conversationId:'B'};
  send({method:'ui/notifications/host-context-changed', params:{conversationId:'B',cwd:state.activeCwd}});
  show(); await flush();
  input('#composer-input','hold this request'); click('#composer-send'); reject();
  await wait(() => get('save_settings').length===3 && !$('#composer-input').readOnly, 'failed retries');
  check(!get('open_supervisor').length && !get('continue_task').length && !get('stage_attachment').length,
    'write sent after failed defaults save');
  check($('#composer-input').value==='hold this request' && $('#panel-error-text').textContent.includes('全局默认'),
    'missing draft or reason');
});

panelTest('a failed global save does not lock out a chat with its own settings, even at the same revision', async ({
  click, check, get, wait, state, send, show, flush, input, intercept,
}) => {
  state.conversationId = state.settings.conversationId = '_global';
  state.inheritsGlobalDefaults = true;
  send({method:'ui/notifications/host-context-changed', params:{conversationId:null,cwd:state.activeCwd}});
  show(); await flush();
  let reject;
  intercept((name, args, ok, fail) => {
    if (name !== 'save_settings') return false;
    reject = () => fail('配置冲突'); return true;
  });
  click('#btn-codex-perm'); click('[data-pick-perm-preset="read-only"]'); click('[data-save-perm-global]');
  await wait(() => reject, 'pending global save');
  state.conversationId = 'B';
  state.settings = {...state.globalDefaults, conversationId:'B'};
  state.inheritsGlobalDefaults = false;
  send({method:'ui/notifications/host-context-changed', params:{conversationId:'B',cwd:state.activeCwd}});
  show(); await flush();
  input('#composer-input','use my own settings'); click('#composer-send'); reject();
  await wait(() => get('open_supervisor').length, 'unrelated chat remains usable');
  const [request] = get('open_supervisor');
  check(request.conversation_id==='B' && request.settings_revision===state.settings.updatedMs, 'wrong dispatch target');
});

panelTest('a successful permission save during binding requires review instead of silently switching the draft', async ({
  $, click, check, get, wait, state, send, show, flush, input, intercept,
}) => {
  state.conversationId = state.settings.conversationId = '_global';
  state.inheritsGlobalDefaults = true;
  send({method:'ui/notifications/host-context-changed', params:{conversationId:null,cwd:state.activeCwd}});
  show(); await flush();
  let confirm;
  intercept((name, args, ok) => {
    if (name !== 'save_settings') return false;
    confirm = () => {
      Object.assign(state.globalDefaults, {codexSandbox:'read-only', updatedMs:2});
      ok({settings:state.globalDefaults,globalDefaults:state.globalDefaults,inheritsGlobalDefaults:true});
    };
    return true;
  });
  click('#btn-codex-perm'); click('[data-pick-perm-preset="read-only"]'); click('[data-save-perm-global]');
  await wait(() => confirm, 'pending global save');
  state.conversationId = 'B';
  state.settings = {...state.globalDefaults, conversationId:'B'};
  send({method:'ui/notifications/host-context-changed', params:{conversationId:'B',cwd:state.activeCwd}});
  show(); await flush();
  input('#composer-input','hold this request'); click('#composer-send'); confirm();
  await wait(() => !$('#composer-input').readOnly, 'save completed');
  check(!get('open_supervisor').length && $('#codex-perm-label').textContent==='只读保护' &&
    $('#composer-input').value==='hold this request', 'old permissions used or draft lost');
});

panelTest('refresh targets a focused task even if it differs from the default executor', async ({
  $, click, state, task, show, flush, wait, check, get,
}) => {
  state.tasks = [{...task,executor:'opencode'}];
  show(); await flush();
  check($('#exec-switch').dataset.active==='opencode' && state.settings.executor==='codex', 'focus missing');
  click('#btn-refresh');
  await wait(() => get('poll_state').some(a => a.refresh_capabilities), 'refresh');
  const refresh = get('poll_state').find(a => a.refresh_capabilities);
  check(refresh.inspect_executor==='opencode' && refresh.focus_dispatch_id===task.dispatchId &&
    !get('save_settings').length, 'refresh used the default or saved settings');
});
