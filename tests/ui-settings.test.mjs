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

panelTest('native Codex permissions work while unbound and save defaults only with explicit confirmation',async ({
  $,click,check,get,wait,state,intercept,send,show,flush,
})=>{
  const frame=document.querySelector('iframe');
  frame.width=320;
  frame.height=480;
  Object.assign(state.settings,{conversationId:'_global',codexSandbox:'danger-full-access',codexApproval:'never'});
  state.conversationId='_global';
  state.globalDefaults={...state.settings,updatedMs:36};
  send({method:'ui/notifications/host-context-changed',params:{conversationId:null,cwd:state.activeCwd}});
  show(); await flush();
  click('#tab-native');
  const open='#pane-inner [data-open-perm-pop]';
  const dialog='#native-permissions';
  check($('#composer-dock').hidden,'unbound composer was exposed');
  click(open);
  const box=$(dialog).getBoundingClientRect();
  check($(dialog).open && box.height>0 && box.top>=0 && box.bottom<=480,'permission dialog is not visible');
  check($(dialog).innerText.includes('全局默认权限'),'missing explicit global scope');
  click('[data-pick-perm-preset="read-only"]');
  check($(dialog+' .perm-preset.active').dataset.pickPermPreset==='read-only','draft selection not shown');
  click('[data-close-pop]');
  check(!$(dialog).open && !get('save_settings').length,'closing saved defaults');
  click(open);
  check($(dialog+' .perm-preset.active').dataset.pickPermPreset==='full-access','cancelled change persisted');
  intercept((name,args,ok)=>{
    if(name!=='save_settings')return false;
    const patch={codexSandbox:args.codex_sandbox,codexApproval:args.codex_approval,updatedMs:37};
    Object.assign(state.settings,patch);
    Object.assign(state.globalDefaults,patch);
    ok({settings:state.settings,globalDefaults:state.globalDefaults});
    return true;
  });
  click('[data-pick-perm-preset="read-only"]');
  click('[data-set-sandbox="workspace-write"]');
  click('[data-set-approval="on-request"]');
  await new Promise(resolve=>setTimeout(resolve,80));
  check(!get('save_settings').length,'saved without confirmation');
  click('[data-save-perm-global]');
  await wait(()=>get('save_settings').length,'save global');
  await flush();
  const save=get('save_settings')[0];
  check(save.scope==='global' && save.conversation_id==='_global' && save.settings_revision===36 &&
    save.codex_sandbox==='workspace-write' && save.codex_approval==='on-request','wrong global change');
  check(!$(dialog).open && $('#composer-dock').hidden && $('#pane-inner').innerText.includes('敏感操作弹窗确认'),'global save not reflected');
  click(open);
  click('[data-pick-perm-preset="full-access"]');
  state.conversationId=state.settings.conversationId='B';
  send({method:'ui/notifications/host-context-changed',params:{conversationId:'B',cwd:state.activeCwd}});
  show();await flush();
  check(!$(dialog).open && get('save_settings').length===1,'old dialog survived the conversation change');
});

panelTest('native permission edits preserve OpenCode focus and drafts, with or without a short viewport',async ({
  $,click,check,get,wait,input,state,show,flush,intercept,
})=>{
  const frame=document.querySelector('iframe');
  frame.width=360;
  frame.height=520;
  state.settings.executor='opencode';
  show(); await flush();
  const text='One\nTwo\nThree\nFour\nFive\nSix';
  input('#composer-input',text);
  click('#tab-native');
  intercept((name,args,ok)=>{
    if(name!=='save_settings')return false;
    Object.assign(state.settings,{codexSandbox:args.codex_sandbox,codexApproval:args.codex_approval,updatedMs:2});
    ok({settings:state.settings});
    return true;
  });
  click('#pane-inner [data-open-perm-pop]');
  const modal=$('#native-permissions');
  const box=modal.getBoundingClientRect();
  check(modal.open && box.height>0 && box.top>=0 && box.bottom<=520,'dialog clipped');
  click('[data-pick-perm-preset="read-only"]');
  await wait(()=>get('save_settings').length,'chat permission request');
  await flush();
  const save=get('save_settings')[0];
  check(save.scope==='chat' && save.conversation_id==='A' && save.codex_sandbox==='read-only' &&
    save.codex_approval==='never' && !('executor' in save),'wrong chat setting');
  check(modal.open && $('#exec-switch').dataset.active==='opencode','executor changed');
  click('[data-close-pop]');
  check($('#composer-input').value===text && $('#composer-guard').hidden,'OpenCode draft changed');
  check($('#pane-inner').innerText.includes('只读沙盒'),'native tab still shows old permission');
});

panelTest('a conflicting native permission save reveals the error above the original chat',async ({
  $,check,click,get,state,wait,intercept,
})=>{
  intercept((name,args,ok,fail)=>{
    if(name!=='save_settings')return false;
    fail('配置冲突：其他窗口已修改权限');
    return true;
  });
  click('#tab-native');
  click('[data-open-perm-pop]');
  click('[data-pick-perm-preset="read-only"]');
  await wait(()=>$('#panel-error-text').textContent.includes('配置冲突'),'conflict');
  check(!$('#native-permissions').open && !$('#panel-error-bar').hidden,'error hidden behind modal');
  check(get('save_settings').length===1 && state.settings.codexSandbox==='workspace-write','conflict replayed');
});
