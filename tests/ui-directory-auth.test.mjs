import { panelTest } from './panel-harness.mjs';

panelTest('explicit external dispatches only ask for directory authorization and preserve the requested CLI', async ({
  $, check, click, state, task, show, flush, get, wait, intercept,
}) => {
  const cwd = '/outside/project';
  const defaults = state.settings.executor;
  let finish;
  intercept((name, args, ok) => {
    if (name !== 'confirm_pending') return false;
    finish = () => {
      state.tasks = [];
      ok({receipt:{dispatchId:args.dispatch_id}});
    };
    return true;
  });
  for (const [i, executor] of ['opencode', 'codex'].entries()) {
    const id = 'outside-' + i;
    const label = i ? 'Codex' : 'OpenCode';
    state.tasks = [{...task, status:'pending', executor:'', requestedExecutor:executor, nativeSessionId:'',
      needsWorkspaceConfirmation:true, sourceCwd:cwd, dispatchId:id, instanceId:id+'-instance',
      mode:i ? 'read-only' : 'write', attachmentNames:['context.md']}];
    state.focusDispatchId = id;
    show(); await flush();
    const card = $('.alert-card');
    const actions = card.querySelectorAll('[data-confirm-exec]');
    check(actions.length === 1 && actions[0].dataset.confirmExec === executor &&
      actions[0].textContent === '授权目录并启动', 'should show only a directory grant');
    check([label, cwd, i ? '只读审查' : '写入任务', task.prompt, 'context.md'].every(s => card.innerText.includes(s)),
      'directory grant lost task details');
    check($('#exec-switch').dataset.active === executor && !$('.hero-title') &&
      $('#badge-tasks').textContent.includes('待确认'), 'pending task preview treated as running');
    check(!get('save_settings').length && !get('open_supervisor').length && get('confirm_pending').length === i,
      'preview changed defaults or started a task');
    check(!$('[data-remember-directory]').checked, 'remembering requires opt in');
    if (i) click('[data-remember-directory]');
    click('[data-confirm-exec]');
    await wait(() => get('confirm_pending').length > i, 'confirmation');
    check($('[data-confirm-exec]').disabled && $('[data-remember-directory]').disabled &&
      $('[data-cancel-task]').disabled, 'double action possible while confirming');
    const req = get('confirm_pending')[i];
    check(req.executor === executor && req.dispatch_id === id && req.expected_instance_id === id+'-instance' &&
      req.remember_directory === Boolean(i) && req.settings_revision === state.settings.updatedMs &&
      req.conversation_id === state.conversationId, 'wrong confirmation request');
    finish();
    await wait(() => !$('.alert-card'), 'confirmed card removed');
    check(state.settings.executor === defaults && !get('save_settings').length, 'default overwritten');
  }
});

panelTest('unavailable requested CLI never falls back and a directory grant can be cancelled', async ({
  $, check, click, state, task, show, flush, get, wait, intercept,
}) => {
  state.executors.opencode.available = false;
  state.tasks = [{...task, status:'pending', executor:'', requestedExecutor:'opencode',
    nativeSessionId:'', needsWorkspaceConfirmation:true, instanceId:'fixed'}];
  show(); await flush();
  check($('.alert-card').innerText.includes('OpenCode 暂不可用') && $('[data-confirm-exec]').disabled &&
    !$('[data-confirm-exec="codex"]'), 'unavailable CLI can be switched');
  state.executors.opencode.available = true;
  show(); await flush();
  check(!$('[data-confirm-exec="opencode"]').disabled, 'refresh did not restore the grant button');
  intercept((name, args, ok) => {
    if (name !== 'cancel_task') return false;
    state.tasks = [];
    ok({status:'aborted'});
    return true;
  });
  click('[data-cancel-task]');
  await wait(() => !$('.alert-card'), 'cancel');
  check(get('cancel_task')[0].expected_instance_id === 'fixed' && !get('confirm_pending').length, 'cancel authorized a task');
});

panelTest('a named grant cannot move an existing draft or authorize a changed target during a settings save', async ({
  $, input, click, state, task, check, show, flush, intercept, wait, get,
}) => {
  state.tasks = [task];
  show(); await flush();
  input('#composer-input', 'original draft');
  const pending = {...task, dispatchId:'waiting', status:'pending', executor:'', nativeSessionId:'',
    requestedExecutor:'opencode', sourceCwd:'/outside', needsWorkspaceConfirmation:true};
  state.tasks.push(pending);
  state.focusDispatchId = pending.dispatchId;
  show(); await flush();
  check($('#exec-switch').dataset.active === 'codex' && $('#composer-input').value === 'original draft',
    'incoming directory grant moved a draft');
  let finish;
  intercept((name, args, ok) => {
    if (name !== 'save_settings') return false;
    finish = () => {
      Object.assign(state.settings, {codexSpeed:args.codex_speed, updatedMs:2});
      ok({settings:state.settings});
    };
    return true;
  });
  click('#btn-exec-extra');
  click('[data-confirm-exec="opencode"]');
  await wait(() => finish, 'save pending');
  pending.requestedExecutor = 'codex';
  show(); await flush(); finish();
  await wait(() => $('#panel-error-text').textContent.includes('待确认任务已变更'), 'changed target blocked');
  check(!get('confirm_pending').length && $('#composer-input').value === 'original draft', 'sent a stale grant');
});

panelTest('legacy and unspecified pending tasks still offer both installed executors', async ({
  $, check, state, task, show, flush,
}) => {
  for (const outside of [false,true]) {
    state.tasks = [{...task, status:'pending', executor:'', nativeSessionId:'', needsWorkspaceConfirmation:outside}];
    show(); await flush();
    check($('.alert-card').querySelectorAll('[data-confirm-exec]').length === 2, 'lost executor choices');
    check(Boolean($('[data-remember-directory]')) === outside, 'wrong authorization scope');
  }
});
