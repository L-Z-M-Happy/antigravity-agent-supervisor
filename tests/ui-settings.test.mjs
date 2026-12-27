import { panelTest } from './panel-harness.mjs';

panelTest('edits made during a save retain their own revision and do not replay another window’s permissions', async ({
  $,click,wait,check,state,get,intercept,flush,
})=>{
  let ack;
  intercept((name,args,ok)=>{
    if(name!=='save_settings')return false;
    if(!ack)ack=()=>{
      Object.assign(state.settings,{workspaceMode:'worktree',codexSandbox:'read-only',codexApproval:'never',updatedMs:3});
      ok({settings:state.settings});
    };
    else ok({settings:{...state.settings,codexSpeed:'fast',updatedMs:4}});
    return true;
  });
  click('#btn-workspace');
  await wait(()=>ack,'first save');
  click('#btn-exec-extra');
  ack();
  await wait(()=>get('save_settings').length===2,'second save');
  await flush();
  const [first,second]=get('save_settings');
  check(first.settings_revision===1 && first.workspace_mode==='worktree','wrong base');
  check(first.base_values.workspaceMode==='auto' && !('codex_sandbox' in first),'replayed original sandbox');
  check(second.settings_revision===3 && second.codex_speed==='fast','lost pending change');
  check(!('codex_sandbox' in second) && !('workspace_mode' in second),'replayed old patch');
  check($('#codex-perm-label').textContent==='只读保护','merged read-only state not displayed');
});

panelTest('a stale permission conflict does not retry and keeps the draft unsent',async ({
  $,click,check,get,input,wait,state,intercept,
})=>{
  intercept((name,args,ok,fail)=>{
    if(name!=='save_settings')return false;
    Object.assign(state.settings,{codexSandbox:'read-only',codexApproval:'never',updatedMs:2});
    fail('配置冲突：其他窗口已修改相同设置，请刷新并重新确认。');
    return true;
  });
  click('#btn-codex-perm');
  click('[data-pick-perm-preset="full-access"]');
  input('#composer-input','retain after conflict');
  click('#composer-send');
  await wait(()=>get('save_settings').length && !$('#composer-input').readOnly,'rejected save');
  await new Promise(resolve=>setTimeout(resolve,1000));
  const saves=get('save_settings');
  check(saves.length===1 && saves[0].base_values.codexSandbox==='workspace-write','conflict was retried');
  check(!get('open_supervisor').length && !get('continue_task').length,'sent despite conflict');
  check($('#composer-input').value==='retain after conflict','draft lost');
});

panelTest('global default permission writes use their independent base revision',async ({
  click,wait,state,get,intercept,check,show,flush,
})=>{
  state.globalDefaults={...state.settings,updatedMs:86,codexSandbox:'read-only'};
  show();
  await flush();
  intercept((name,args,ok)=>{
    if(name!=='save_settings')return false;
    ok({settings:state.settings,globalDefaults:{...state.globalDefaults,updatedMs:87}});
    return true;
  });
  click('#btn-codex-perm');
  click('[data-save-perm-global]');
  await wait(()=>get('save_settings').length,'global settings save');
  const a=get('save_settings')[0];
  check(a.scope==='global' && a.settings_revision===86,'wrong revision');
  check(a.base_values.codexSandbox==='read-only' && a.codex_sandbox==='workspace-write','wrong permission patch');
  check(!('workspace_mode' in a) && !('executor' in a),'saving permission replaced all defaults');
});

panelTest('a concurrent workspace change cannot silently alter a pending confirmation',async ({
  $,click,check,get,wait,state,task,intercept,show,flush,
})=>{
  state.tasks=[{...task,status:'pending',executor:'',nativeSessionId:'',dispatchId:'pending'}];
  show();
  await flush();
  intercept((name,args,ok)=>{
    if(name!=='save_settings')return false;
    Object.assign(state.settings,{workspaceMode:'in-place',codexSpeed:args.codex_speed,updatedMs:4});
    ok({settings:state.settings});
    return true;
  });
  click('#btn-exec-extra');
  click('[data-confirm-exec="codex"]');
  await wait(()=>get('save_settings').length && !$('#panel-error-text').hidden &&
    $('#panel-error-text').textContent.includes('设置发生变化'),'visible review message');
  check(!get('confirm_pending').length,'confirmation silently accepted new workspace');
});
