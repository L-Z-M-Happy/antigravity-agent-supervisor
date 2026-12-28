import { panelTest } from './panel-harness.mjs';

panelTest('a pending stop does not lock a recycled dispatch ID or unlock a newer stop on late failure', async ({
  $, check, click, input, send, show, flush, wait, state, task, intercept, get,
}) => {
  const move = async (id, tasks) => {
    state.settings.conversationId = state.conversationId = id;
    state.tasks = tasks;
    send({method:'ui/notifications/tool-input', params:{arguments:{conversation_id:id, cwd:state.activeCwd}}});
    show(); await flush();
  };
  const running = {...task, instanceId:'old', status:'running', endedMs:null};
  await move('A', [running]);
  let failFirst;
  intercept((name, args, ok, fail) => {
    if (name !== 'cancel_task') return false;
    if (!failFirst) failFirst = () => fail('old stop failed');
    else ok({status:'running', stopping:true});
    return true;
  });
  click('#composer-stop');
  await wait(() => failFirst, 'old stop');
  await move('B', []);
  state.tasks = [{...running, instanceId:'new', createdMs:505, conversationId:'B', title:'B task'}];
  show(); await flush();
  check($('.hero-title').textContent === 'B task' && !$('#composer-stop').disabled, 'old stop blocked this task');
  input('#composer-input', 'steer B');
  check(!$('#composer-send').disabled, 'steering blocked on new instance');
  click('#composer-stop');
  await wait(() => get('cancel_task').length === 2, 'stop B');
  failFirst(); await flush();
  check(get('cancel_task')[1].expected_instance_id === 'new' && $('#composer-stop').disabled &&
    $('#composer-send').disabled, 'stale response unlocked new stop');
});

panelTest('global cleanup frees attachments across chats, keeps text and respects partial failures', async ({
  $, check, click, input, send, show, flush, wait, state, task, intercept,
}) => {
  const move = async (id, tasks) => {
    state.settings.conversationId = state.conversationId = id;
    state.tasks = tasks;
    send({method:'ui/notifications/tool-input', params:{arguments:{conversation_id:id,cwd:state.activeCwd}}});
    show(); await flush();
  };
  const add = (name, size) => {
    const file = new File([new Uint8Array(size)], name);
    Object.defineProperty($('#composer-file'),'files',{value:[file],configurable:true});
    $('#composer-file').dispatchEvent(new Event('change'));
  };
  const turns = [{...task,instanceId:'first'}, {...task,dispatchId:'two',instanceId:'second',nativeSessionId:'two'}];
  const limit = 20 * 1024 * 1024;
  await move('A', turns);
  input('#composer-input', 'failed draft'); add('one', limit); add('two', limit);
  click('[data-select-task="two"]');
  input('#composer-input', 'deleted draft'); add('three', limit); add('four', limit);
  const chats = [{conversationId:'A',title:'A',sessions:turns.map(t=>({
    dispatchId:t.dispatchId, executor:t.executor, title:t.title, cwd:t.workdir, status:t.status, turnCount:1,
  }))}];
  await move('B', []);
  add('before', 1);
  check($('#composer-error').textContent.includes('80 MiB'), 'quota not exercised');
  let cleared = false;
  intercept((name, args, ok) => {
    if (name === 'list_dispatch_conversations') {
      ok({conversations:args.scope==='all_dispatches' && !cleared ? chats : [],fingerprint:'fp'});
      return true;
    }
    if (name === 'clear_sessions') {
      cleared = true;
      ok({deletedDispatches:1,deletedInstanceIds:['second'],failed:['first']});
      return true;
    }
    return false;
  });
  click('#btn-sessions'); await wait(() => $('#chk-all-conversations'), 'checkbox');
  click('#chk-all-conversations');
  const all='[data-clear-key="all_dispatches"]';
  await wait(() => $(all) && !$(all).disabled, 'global preview');
  click(all); click(all);
  await wait(() => cleared && $(all)?.disabled && !$('#modal-sessions-refresh').disabled,'clear result');
  click('#modal-sessions-close');
  add('fresh', 1);
  check(!$('#composer-attachments').hidden, 'deleted attachments still consume quota');
  await move('A', [turns[0]]);
  check($('#composer-input').value==='deleted draft' && $('#composer-attachments').hidden,
    'deleted draft lost text or kept files');
  click('#composer-drafts summary');
  await wait(() => $('#composer-drafts .sess-row'), 'failed draft available');
  check($('#composer-drafts').textContent.includes('failed draft') && $('#composer-drafts').textContent.includes('one'),
    'files for failed deletion were released');
});

panelTest('single cleanup frees an unlisted draft by instance, preserving a new turn with the same ID', async ({
  $, check, click, input, state, task, show, flush, intercept, wait, get,
}) => {
  const other = {...task, dispatchId:'other', nativeSessionId:'two', instanceId:'second'};
  state.tasks = [{...task, instanceId:'first'},other];
  show(); await flush();
  input('#composer-input','keep unsent notes');
  const tr = new DataTransfer();
  tr.items.add(new File(['demo'],'old-file.txt'));
  $('#composer-file').files=tr.files;
  $('#composer-file').dispatchEvent(new Event('change'));
  click('[data-select-task="other"]');
  state.tasks=[other]; state.focusDispatchId='other';
  show(); await flush();
  let ack;
  intercept((name, args, ok) => {
    if (name === 'list_dispatch_conversations') {
      ok({conversations:[{conversationId:'A',title:'A',sessions:ack?[]:[{
        dispatchId:task.dispatchId,title:task.title,executor:'codex',cwd:task.workdir,status:'completed',turnCount:1,
      }]}],fingerprint:'fp'});
      return true;
    }
    if (name === 'delete_task') {
      ack = () => ok({ok:true,deletedInstanceIds:['first']});
      return true;
    }
    return false;
  });
  click('#btn-sessions');
  const sel='#modal-sessions [data-delete-task="ID"]';
  await wait(()=>$(sel),'unlisted item');
  click(sel); click(sel); await wait(()=>ack,'request');
  state.tasks.push({...task, title:'New ID', instanceId:'new'});
  show(); await flush();
  ack(); await wait(()=>get('list_dispatch_conversations').length===2,'fresh preview');
  click('#modal-sessions-close');
  click('#composer-drafts summary');
  await wait(()=>$('#composer-drafts .sess-row'),'preserved unsent notes');
  check($('#composer-drafts').textContent.includes('keep unsent notes') &&
    !$('#composer-drafts').textContent.includes('old-file.txt'),'unlisted turn cleanup failed');
  check($('#side-list').textContent.includes('New ID'), 'replacement removed');
});

panelTest('session management shows a named pending CLI awaiting directory access in local and global views', async ({
  $, check, click, intercept, state, task, show, flush, wait,
}) => {
  const pending = {...task,status:'pending',executor:'',nativeSessionId:'',requestedExecutor:'opencode',
    needsWorkspaceConfirmation:true,startedMs:null};
  state.tasks=[pending];
  show(); await flush();
  check($('.alert-card').innerText.includes('OpenCode'),'missing grant');
  intercept((name,args,ok)=>{
    if (name !== 'list_dispatch_conversations') return false;
    ok({conversations:[{conversationId:'A',title:'A',sessions:[{...pending,cwd:task.workdir,turnCount:1}]}],fingerprint:'fp'});
    return true;
  });
  click('#btn-sessions'); await wait(()=>$('.sess-row-meta'),'local row');
  const verify = () => check($('.sess-row-meta').innerText.includes('OpenCode') &&
    $('.sess-row-meta').innerText.includes('待目录授权') && !$('.sess-row-meta').innerText.includes('待选'), 'misleading status');
  verify();
  click('#chk-all-conversations'); await wait(()=>$('.sess-conversation'),'group');
  click('.sess-conversation summary'); await wait(()=>$('.sess-row-meta'),'global row');
  verify();
});

panelTest('large conversation previews materialize only expanded rows and reuse them during confirmation', async ({
  $,check,click,wait,task,intercept,get,
}) => {
  const chats = Array.from({length:100},(_,i)=>({conversationId:'chat-'+i,title:'Chat '+i,
    sessions:Array.from({length:30},(_,j)=>({dispatchId:i+'-'+j,executor:'codex',title:'Task '+i+' #'+j,
      cwd:task.workdir,status:'completed',turnCount:1,nativeDeletable:true}))}));
  intercept((name,args,ok)=>{
    if (name !== 'list_dispatch_conversations') return false;
    ok({conversations:args.scope==='all_dispatches'?chats:[],fingerprint:'fp'});
    return true;
  });
  click('#btn-sessions'); await wait(()=>$('#chk-all-conversations'),'checkbox');
  click('#chk-all-conversations');
  const all='[data-clear-key="all_dispatches"]';
  await wait(()=>$(all) && !$(all).disabled, 'global preview');
  const count=()=>$('#modal-sessions').querySelectorAll('.sess-row').length;
  const group=$('.sess-conversation');
  check(group && count()===0 && $('#modal-sessions').querySelectorAll('*').length<600,
    'collapsed rows eagerly rendered');
  click('.sess-conversation summary'); await wait(()=>count()===30,'first group');
  const row=$('.sess-conversation .sess-row');
  click(all);
  check(group.isConnected && row.isConnected && count()===30 && !get('clear_sessions').length &&
    $(all).textContent.includes('3000'), 're-rendered expanded group or lost totals');
  click('#chk-delete-native');
  check(group.open && count()===30 && group.innerText.includes('同步删除原生'), 'native state not reflected');
  click('.sess-conversation summary'); await wait(()=>count()===0,'collapsed group released');
});

panelTest('large diffs start with headers only and release highlighted lines on collapse', async ({
  $,check,click,input,show,flush,wait,state,task,
}) => {
  const patch='@@ -0,0 +1,500 @@\n'+'+word\n'.repeat(500);
  task.diffs=Array.from({length:40},(_,i)=>({kind:'added',path:'example-'+i+'.txt',patch,additions:500,deletions:0}));
  state.tasks=[task]; show(); await flush(); click('#tab-diff');
  const host=$('#diff-cards-host');
  const count=()=>host.querySelectorAll('.diff-line').length;
  check(host.querySelectorAll('details').length===40 && !count() && host.querySelectorAll('*').length<600,
    'collapsed file still contains line nodes');
  click('.diff-file-head'); await wait(()=>count()===501,'one file');
  const first=host.querySelector('.diff-line');
  input('#diff-filter-input','example'); await flush();
  check(first.isConnected && count()===501,'same filter rebuilt patch');
  click('.diff-file-head'); await wait(()=>!count(),'collapsed file released');
  input('#diff-filter-input','example-39'); await flush();
  check(host.querySelectorAll('details').length===1 && $('[data-copy-patch]').dataset.copyPatch==='0','filter index changed');
  click('.diff-file-head'); await wait(()=>count()===501,'filtered file content');
});
