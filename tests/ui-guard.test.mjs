import { panelTest, version } from './panel-harness.mjs';

panelTest('a draft, its attachment and its read-only target stay together across tasks and chats', async ({
  $, check, click, input, state, task, send, show, flush, wait, get,
}) => {
  const old = { ...task, title:'Read only', dispatchId:'OLD', nativeSessionId:'old', mode:'read-only' };
  const move = async id => {
    state.conversationId = state.settings.conversationId = id;
    state.tasks = id === 'A' ? [task, old] : [];
    send({ method:'ui/notifications/tool-input', params:{ arguments:{ conversation_id:id, cwd:state.activeCwd } } });
    show();
    await flush();
  };
  await move('A');
  click('[data-select-task="OLD"]');
  input('#composer-input', 'For OLD only');
  const transfer = new DataTransfer();
  transfer.items.add(new File(['fixture'], 'readonly.txt'));
  const file = $('#composer-file');
  file.files = transfer.files;
  file.dispatchEvent(new Event('change'));
  click('[data-select-task="ID"]');
  check(!$('#composer-input').value && $('#composer-attachments').hidden, 'draft crossed session');
  input('#composer-input', 'second draft');
  click('[data-select-task="OLD"]');
  await move('B');
  check(!$('#composer-input').value && $('#composer-attachments').hidden, 'draft crossed chat');
  await move('A');
  check($('.hero-title').textContent==='Read only' && $('#composer-input').value==='For OLD only', 'wrong restored target');
  click('#composer-send');
  await wait(()=>get('continue_task').length && !$('#composer-input').value,'acknowledged');
  const delivered = get('continue_task')[0];
  check(delivered.parent_dispatch_id==='OLD' && delivered.attachments?.[0].name==='readonly.txt', 'attachment was redirected');
  click('[data-select-task="ID"]');
  check($('#composer-input').value==='second draft', 'another draft was overwritten');
}, version, '--virtual-time-budget=30000');

panelTest('a search never turns a read-only followup into a new write request', async ({
  $,check,click,input,state,task,show,flush,wait,get,
}) => {
  task.mode='read-only';
  state.tasks=[task];
  show();
  await flush();
  input('#composer-input','Read only draft');
  state.tasks=[];
  state.focusDispatchId='';
  state.query='no match';
  input('#side-search',state.query);
  await wait(()=>get('poll_state').at(-1)?.query===state.query,'search');
  await flush();
  check($('#composer-send').disabled && $('#composer-guard').textContent.includes(task.title), 'missing original target');
  $('#composer-input').dispatchEvent(new KeyboardEvent('keydown',{ctrlKey:true,key:'Enter'}));
  await flush();
  check(!get('open_supervisor').length && !get('continue_task').length, 'sent to wrong target');
  state.tasks=[task];state.focusDispatchId='ID';state.query='';
  input('#side-search','');
  await wait(()=>!$('#composer-send').disabled,'restore');
  click('#composer-send');await flush();
  check(get('continue_task')[0]?.parent_dispatch_id==='ID', 'clear search did not restore target');
});

panelTest('a discarded worktree requires an explicit new task and never receives a followup', async ({
  $,check,click,input,state,task,show,flush,get,
}) => {
  task.workspaceKind='discarded';state.tasks=[task];show();await flush();
  check(!$('#live-ctx-host [data-fork]') && !$('#live-ctx-host [data-compact]'), 'discarded session actions');
  input('#composer-input','New work');
  check($('#composer-send').disabled && $('#composer-guard').textContent.includes('已清理'), 'silent fallback');
  click('#btn-composer-mode');click('#composer-send');await flush();
  check(get('open_supervisor').length===1 && !get('continue_task').length,'incorrect followup');
});

panelTest('a changed workspace policy requires an explicit review of the restored draft', async ({
  $,check,click,input,state,task,show,flush,get,
}) => {
  state.settings.codexSandbox='read-only';
  state.tasks=[task];show();await flush();
  input('#composer-input','review this');
  state.settings.codexSandbox='workspace-write';
  state.settings.updatedMs++;
  show();await flush();
  check($('#composer-send').disabled && !$('#composer-review').hidden, 'accepted changed sandbox');
  click('#composer-review');
  click('#composer-send');await flush();
  check(get('continue_task')[0]?.settings_revision===2,'new settings not confirmed');
});

panelTest('a delayed receipt consumes its own restored draft once, leaving other chats editable', async ({
  $,check,click,input,state,task,show,flush,send,wait,get,intercept,
}) => {
  let release;
  intercept((name,args,ok)=>{
    if (name!=='continue_task') return false;
    release=()=>ok({receipt:{dispatchId:args.dispatch_id}});
    return true;
  });
  const move=async id=>{
    state.conversationId=state.settings.conversationId=id;
    state.tasks=id==='A'?[task]:[];
    send({method:'ui/notifications/tool-input',params:{arguments:{conversation_id:id,cwd:state.activeCwd}}});
    show();await flush();
  };
  await move('A');
  input('#composer-input','first');
  click('#composer-send');
  await wait(()=>release,'send');
  await move('B');
  check(!$('#composer-input').value && !$('#composer-input').readOnly,'wrong editor locked');
  input('#composer-input','other chat');
  await move('A');
  check($('#composer-input').readOnly && $('#composer-send').disabled,'duplicate allowed');
  release();
  await wait(()=>!$('#composer-input').readOnly,'receipt');
  check(!$('#composer-input').value && get('continue_task').length===1,'sent draft survived');
  await move('B');
  check($('#composer-input').value==='other chat','receipt cleared another draft');
});

panelTest('retries keep a unique dispatch ID until an edit is made', async ({
  $,check,click,input,state,task,show,flush,wait,get,intercept,
}) => {
  intercept((name,args,ok,fail)=>{
    if(!['open_supervisor','continue_task'].includes(name)) return false;
    fail('no acknowledgement');
    return true;
  });
  const send = async () => {
    click('#composer-send');
    await wait(()=>!$('#composer-input').readOnly,'unlock');
  };
  input('#composer-input','one');
  await send();await send();
  const [first, retry] = get('open_supervisor');
  check(first.dispatch_id && first.dispatch_id===retry.dispatch_id,'new request ID on retry');
  input('#composer-input','two');await send();
  check(get('open_supervisor').at(-1).dispatch_id!==first.dispatch_id,'edited draft reused ID');
  input('#composer-input','');
  state.tasks=[task];show();await flush();
  input('#composer-input','follow');
  await send();await send();
  const [a,b] = get('continue_task');
  check(a.dispatch_id && a.dispatch_id===b.dispatch_id,'followup retry missing ID');
});

panelTest('a task switch while settings save cancels the pending submission, preserving its draft', async ({
  $,check,click,input,intercept,wait,state,task,show,flush,get,
}) => {
  state.tasks=[task,{...task,dispatchId:'OTHER',nativeSessionId:'other',title:'Other'}];show();await flush();
  let release;
  intercept((name,args,ok)=>{
    if (name!=='save_settings') return false;
    release=()=>{
      Object.assign(state.settings,{workspaceMode:args.workspace_mode,updatedMs:2});
      ok({settings:state.settings,globalDefaults:state.globalDefaults});
    };
    return true;
  });
  click('#btn-workspace');input('#composer-input','for ID');click('#composer-send');
  await wait(()=>release,'save');
  click('[data-select-task="OTHER"]');
  release();await flush();
  check(!get('continue_task').length && !$('#composer-input').value,'late send');
  click('[data-select-task="ID"]');
  check($('#composer-input').value==='for ID' && !$('#composer-error').hidden,'lost draft or failure reason');
});

panelTest('stop during attachment staging invalidates the whole send and releases the staged file', async ({
  $,check,click,wait,state,task,intercept,show,flush,get,
}) => {
  task.status='running';state.tasks=[task];show();await flush();
  const transfer = new DataTransfer();
  transfer.items.add(new File([new Uint8Array(800000)], 'upload.bin'));
  const el = $('#composer-file');
  el.files=transfer.files;el.dispatchEvent(new Event('change'));
  let resume;
  intercept((name,args,ok)=>{
    if(name==='cancel_task'){
      task.status='aborted';task.revision++;
      ok({status:'aborted'});return true;
    }
    if(name!=='stage_attachment')return false;
    if(args.action==='append'){
      const answer=()=>ok({uploadId:'temp',offset:args.offset+atob(args.data).length,complete:args.final});
      if(!args.offset && !resume) resume=answer; else answer();
    } else ok({});
    return true;
  });
  click('#composer-send');
  await wait(()=>resume,'upload',2500);
  click('#composer-stop');
  await wait(()=>$('#composer-stop').hidden,'confirmed stop');
  resume();
  await wait(()=>get('stage_attachment').some(a=>a.action==='discard'),'released',2500);
  check(get('stage_attachment').length===2,'upload continued');
  check(!get('open_supervisor').length && !get('continue_task').length && !get('steer_task').length, 'delivered after stop');
  check($('#composer-attachments').innerText.includes('upload.bin') && !$('#composer-error').hidden,'lost stopped draft');
  click('#composer-send');
  await wait(()=>get('continue_task').length===1,'manual retry',2500);
},version,'--virtual-time-budget=30000');

panelTest('stopping suspends approvals and failed stops unlock both controls across rapid host switches', async ({
  $,check,click,wait,state,task,intercept,question,send,show,flush,get,
}) => {
  task.status='running';task.executor=state.settings.executor='opencode';
  state.tasks=[task];
  state.pendingQuestions=[question('permission',{kind:'permission',options:[{value:'once',label:'Allow'}]})];
  show();await flush();
  let failStop;
  intercept((name,args,ok,fail)=>{
    if(name!=='cancel_task') return false;
    failStop=()=>fail('stop failed');
    return true;
  });
  click('[data-cancel-task]');
  await wait(()=>failStop,'pending');
  const suspend = id=>send({method:'ui/notifications/tool-input',params:{arguments:{conversation_id:id,cwd:state.activeCwd}}});
  suspend('B');suspend('A');show();await flush();
  check($('#composer-stop').disabled && $('[data-cancel-task]').disabled,'stop not in progress');
  check($('[data-q-reply]').matches(':disabled'),'approval still available');
  $('[data-q-reply]').click();await flush();
  check(!get('reply_question').length,'submitted approval');
  failStop();await flush();
  click('#btn-refresh');await flush();
  check(!$('#composer-stop').disabled && !$('[data-cancel-task]').disabled,'failed stop locked');
  check($('#panel-error-text').innerText.includes('stop failed') && !$('[data-q-reply]').matches(':disabled'),'missing stop failure');
});

panelTest('approval cards identify their own task and unlock on a late failure in the original chat', async ({
  $,check,click,wait,state,task,intercept,question,send,show,flush,get,
}) => {
  task.status='running';
  const other={...task,dispatchId:'OTHER',title:'Another task',nativeSessionId:'other',workdir:'/repo/pkg/other'};
  const q={kind:'approval',prompt:'Proceed?',options:[{label:'OK',value:'accept'}]};
  const move=async id=>{
    state.settings.conversationId=state.conversationId=id;
    state.tasks=id==='A'?[task,other]:[];
    state.pendingQuestions=id==='A'?[question('one',q),question('two',{...q,dispatchId:'OTHER',otherWindow:true})]:[];
    send({method:'ui/notifications/tool-input',params:{arguments:{conversation_id:id,cwd:state.activeCwd}}});
    show();await flush();
  };
  let release;
  intercept((name,args,ok,fail)=>{
    if(name!=='reply_question')return false;
    release=()=>fail('temporary error');
    return true;
  });
  await move('A');
  const one=()=> $('[data-q-reply="one"]');
  const card=$('[data-question-id="two"]').innerText;
  check(card.includes(other.title) && card.includes(other.workdir) && card.includes('发起任务的窗口'), 'wrong owner');
  check($('[data-q-reply="two"]').matches(':disabled'), 'wrong window can approve');
  one().click();await wait(()=>release,'pending approval');
  await move('B');await move('A');
  check(one().matches(':disabled'),'pending approval unlocked too soon');
  release();await wait(()=>!one().matches(':disabled'),'retry enabled');
  check($('.q-inline-error').innerText.includes('temporary error'), 'no late failure');
  one().click();await flush();check(get('reply_question').length===2,'retry missing');
});

panelTest('context compression from an older turn follows the latest turn and releases stale spinners', async ({
  $,check,click,wait,state,task,intercept,show,flush,get,
})=>{
  const newer={...task,dispatchId:'newer',createdMs:200,summaryOnly:true};
  state.tasks=[newer,task];
  show();await flush();
  let release;
  intercept((name,args,ok,fail)=>{
    if(name!=='compact_context')return false;
    state.tasks=[newer,{...task,summaryOnly:true}];
    if(get(name).length===1) {
      newer.compactingState='running';
      release=()=>ok({state:'running'});
    } else fail('failed to start');
    return true;
  });
  click('[data-compact="ID"]');await wait(()=>release,'old turn request');
  check($('[data-fork]').disabled,'fork available during pending compaction');
  release();await flush();
  check($('.compact-status-btn') && $('[data-fork]').disabled, 'latest turn running');
  newer.compactingState='completed';newer.revision++;
  click('#btn-refresh');await flush();
  check(!$('.compact-status-btn') && !$('[data-fork]').disabled,'old turn stuck on running');
  click('[data-compact="ID"]');await wait(()=>$('#panel-error-text').innerText.includes('failed to start'),'error');
  await flush();
  check(!$('.compact-status-btn') && !$('[data-fork]').disabled, 'failed start left spinner behind');
});

panelTest('host directory changes suspend old sends and a late file error cannot leak its path', async ({
  $,check,click,flush,wait,state,show,send,get,task,intercept,
})=>{
  let finish;
  intercept((name,args,respond)=>{
    if(name!=='openFile')return false;
    finish=()=>respond({isError:true});
    return true;
  });
  task.diffs=[{path:'private-A/file.js',kind:'added',source:'git',additions:1,deletions:0,patch:'+a'}];
  state.tasks=[task];show();await flush();
  click('#tab-diff');click('[data-open-file]');await wait(()=>finish,'open file request');
  state.conversationId=state.settings.conversationId='B';state.conversationTitle='Title-B';state.tasks=[];
  send({method:'ui/notifications/tool-input',params:{arguments:{conversation_id:'B',cwd:task.workdir}}});
  show();await flush();
  finish();await flush();
  check(!$('.app-shell').innerText.includes('private-A'),'old file leaked into B');
  state.activeCwd='/repo/other';
  send({method:'ui/notifications/host-context-changed',params:{cwd:state.activeCwd}});
  await flush();
  check($('.composer-dock').hidden,'old composer still active');
  await wait(()=>get('poll_state').at(-1)?.cwd===state.activeCwd,'new cwd poll');
  check(get('poll_state').at(-1).conversation_id==='B','tool-bound conversation lost');
});

panelTest('pending choice buttons follow refreshed executor availability without switching tabs', async ({
  $,check,state,task,show,flush,
})=>{
  const pending={...task,status:'pending',dispatchId:'waiting',nativeSessionId:'',executor:''};
  state.tasks=[task,pending];
  const button=()=>!!$('[data-confirm-exec="opencode"]');
  state.executors.opencode.available=false;show();await flush();
  check(!button(),'unexpected OpenCode choice');
  state.executors.opencode.available=true;show();await flush();
  check(button(),'OpenCode choice still missing');
  state.executors.opencode.available=false;show();await flush();
  check(!button(),'stale choice offered');
});
