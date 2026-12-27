import { panelTest } from './panel-harness.mjs';

panelTest('a search cannot move slash parameters or run a command on a different target', async ({
  $, check, click, input, state, task, wait, flush, get, show,
}) => {
  state.settings.executor = task.executor = 'opencode';
  task.instanceId = 'audit';
  task.mode = 'read-only';
  task.title = 'Audit thread';
  const writer = {...task, dispatchId:'writer', instanceId:'edit', title:'Edit thread', mode:'write', nativeSessionId:'edit-session'};
  state.tasks = [task,writer];
  show();
  await flush();
  click('#tab-native');
  input('#oc-cmd-args','review test.txt only');
  state.tasks = [writer];
  state.focusDispatchId = 'writer';
  state.query = 'Edit';
  input('#side-search','Edit');
  await wait(()=>get('poll_state').at(-1)?.query === 'Edit','search');
  await flush();
  check(!$('#oc-cmd-args').value && $('[data-run-oc-cmd]').disabled,'old command moved');
  $('[data-run-oc-cmd]').click();
  await flush();
  check(!get('run_opencode_action').length,'unintended command');
  click('[data-use-command-target]');
  check(!$('#oc-cmd-args').value && !$('[data-run-oc-cmd]').disabled,'new target not usable');
  state.tasks = [task,writer];
  state.query = '';
  input('#side-search','');
  await wait(()=>$('[data-select-task="ID"]'),'search cleared');
  click('[data-select-task="ID"]');
  click('#tab-native');
  check($('#oc-cmd-args').value === 'review test.txt only','original parameters lost');
  click('[data-run-oc-cmd]');
  await wait(()=>get('run_opencode_action').length,'sent command');
  const sent = get('run_opencode_action')[0];
  check(sent.dispatch_id === 'ID' && sent.expected_instance_id === 'audit' && sent.command_args === 'review test.txt only',
    'command not bound to original task');
});

panelTest('a command receipt cannot move the active task or erase another command draft', async ({
  $, check, click, input, state, task, wait, flush, show, intercept,
}) => {
  state.settings.executor = task.executor = 'opencode';
  const second = {...task, dispatchId:'second', nativeSessionId:'second-session', title:'Second'};
  state.tasks = [task,second];
  show();
  await flush();
  let finish;
  intercept((name,args,ok)=>{
    if (name !== 'run_opencode_action') return false;
    finish = () => {
      state.tasks.unshift({...task,dispatchId:'child',createdMs:300,title:'Command result'});
      ok({childDispatchId:'child'});
    };
    return true;
  });
  click('#tab-native');
  input('#oc-cmd-args','one');
  click('[data-run-oc-cmd]');
  await wait(()=>finish,'pending command');
  click('[data-select-task="second"]');
  click('#tab-native');
  input('#oc-cmd-args','two');
  finish();
  await flush();
  check($('#oc-cmd-args')?.value === 'two', 'response changed tab or cleared other parameters');
  click('#tab-tasks');
  check($('.hero-title').textContent === 'Second', 'hijacked selection');
});

panelTest('a file picker response cannot cross host focus, conversation or permission changes', async ({
  $, check, click, state, task, show, flush, get, send,
}) => {
  task.mode = 'read-only';
  const other = {...task,dispatchId:'second',nativeSessionId:'second',mode:'write'};
  state.tasks = [task,other];
  show();
  await flush();
  const chooser = $('#composer-file');
  chooser.addEventListener('click',e=>e.preventDefault());
  const select = () => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(['x'],'audit-only.txt'));
    chooser.files = transfer.files;
    chooser.dispatchEvent(new Event('change'));
  };
  click('#composer-attach');
  state.focusDispatchId = 'second';
  show();
  await flush();
  select();
  check($('#composer-attachments').hidden && !$('#composer-error').hidden,'attachment moved to writer');
  click('#composer-attach');
  state.settings.codexSandbox = 'read-only';
  state.settings.updatedMs++;
  show();
  await flush();
  select();
  check($('#composer-attachments').hidden,'changed policy accepted');
  click('#composer-attach');
  state.conversationId = state.settings.conversationId = 'B';
  state.tasks = [{...other,conversationId:'B'}];
  send({method:'ui/notifications/tool-input', params:{arguments:{conversation_id:'B',cwd:state.activeCwd}}});
  show();
  await flush();
  select();
  click('#composer-send');
  await flush();
  check(!get('continue_task').length && !get('open_supervisor').length,'file sent to another chat');
  check(!$('.app-shell').innerText.includes('audit-only.txt'),'filename disclosed');
  click('#composer-attach');
  select();
  check($('#composer-attachments').textContent.includes('audit-only.txt'),'fresh selection failed');
});

panelTest('a committed new dispatch consumes an unacknowledged draft only when the request and contents match', async ({
  $, check, click, input, state, task, wait, show, get, intercept, flush,
}) => {
  let sent;
  intercept((name,args,ok,fail)=>{
    if (name!=='open_supervisor') return false;
    sent = {...task, dispatchId:args.dispatch_id, prompt:args.prompt, title:'Delivered'};
    fail('missing acknowledgement');
    return true;
  });
  input('#composer-input','original');
  click('#composer-send');
  await wait(()=>sent && !$('#composer-input').readOnly,'timeout');
  state.tasks = [{...sent,prompt:'other content'}];
  state.focusDispatchId = sent.dispatchId;
  show();
  await flush();
  check($('#composer-input').value === 'original','unrelated draft consumed');
  state.tasks = [{...sent,revision:2}];
  click('#btn-refresh');
  await wait(()=>!$('#composer-input').value,'poll reconciles request');
  check($('#composer-guard').hidden && $('#composer-error').hidden,'stale warning');
  click('#composer-send');
  await flush();
  check(get('open_supervisor').length===1 && !get('continue_task').length,'sent a second request');
});

panelTest('a late successful poll does not consume text edited after an uncertain submission',async ({
  $, check, click, input, state, task, wait, show, intercept, flush,
})=>{
  let sent;
  intercept((name,args,ok,fail)=>{
    if(name!=='open_supervisor')return false;
    sent = {...task,dispatchId:args.dispatch_id,prompt:args.prompt};
    fail('missing acknowledgement');
    return true;
  });
  input('#composer-input','original');
  click('#composer-send');
  await wait(()=>sent && !$('#composer-input').readOnly,'timeout');
  input('#composer-input','updated text');
  state.tasks = [sent];
  show();
  await flush();
  check($('#composer-input').value==='updated text' && $('#composer-send').disabled,'edited draft lost or redirected');
});

panelTest('a replaced dispatch cannot take over a draft or receive a stale stream response',async ({
  $, check, click, input, state, task, wait, show, get, intercept, flush,
})=>{
  let finish;
  task.status='running';
  task.instanceId='old';
  task.mode='read-only';
  state.tasks=[task];
  intercept((name,args,ok)=>{
    if (name !== 'stream_task')return false;
    finish=()=>ok({changed:true,status:'completed',revision:10,finalMessage:'old reply'});
    return true;
  });
  show();
  await flush();
  input('#composer-input','for the original');
  await wait(()=>finish,'streaming');
  check(get('stream_task')[0].expected_instance_id==='old','unscoped stream');
  state.tasks=[{...task,instanceId:'new',nativeSessionId:'different',mode:'write',title:'Replacement',status:'completed',finalMessage:'new reply'}];
  show();
  await flush();
  finish();
  await flush();
  check($('.hero-title').textContent==='Replacement' && !$('#pane-inner').textContent.includes('old reply'),'old stream replay');
  check($('#composer-send').disabled && $('#composer-input').value==='for the original','redirected draft');
});

panelTest('confirmed deletion releases parked attachments and preserves unsent text',async ({
  $, check, click, input, state, task, wait, show, intercept, flush,
})=>{
  const two={...task,dispatchId:'two',nativeSessionId:'two'};
  const three={...task,dispatchId:'three',nativeSessionId:'three'};
  state.tasks=[task,two,three];
  show();
  await flush();
  const add=(name,size)=>{
    const f=new File(['x'],name);
    Object.defineProperty(f,'size',{value:size});
    const file=$('#composer-file');
    Object.defineProperty(file,'files',{value:[f],configurable:true});
    file.dispatchEvent(new Event('change'));
  };
  input('#composer-input','keep unsent message');
  add('one',20*1024*1024);add('two',20*1024*1024);
  click('[data-select-task="two"]');
  add('three',20*1024*1024);add('four',20*1024*1024);
  click('[data-select-task="three"]');
  add('blocked',1);
  check($('#composer-error').textContent.includes('80 MiB'),'quota not exercised');
  intercept((name,args,ok)=>{
    if(name==='list_dispatch_conversations'){
      ok({conversations:[{conversationId:'A',title:'title',sessions:state.tasks.map(t=>({
        dispatchId:t.dispatchId,executor:t.executor,title:t.title,cwd:t.workdir,status:t.status,
        turnCount:1,busy:false,nativeDeletable:true,
      }))}],fingerprint:'fp'});
      return true;
    }
    if(name==='delete_task'){
      state.tasks=state.tasks.filter(t=>t.dispatchId!==args.dispatch_id);
      state.focusDispatchId='three';
      ok({ok:true});
      return true;
    }
    return false;
  });
  click('#btn-sessions');
  for(const id of ['ID','two']){
    const selector='#modal-sessions [data-delete-task="'+id+'"]';
    await wait(()=>$(selector)&&!$(selector).disabled,'delete available');
    click(selector);
    check($(selector).textContent.includes('草稿附件'),'missing deletion notice');
    click(selector);
    await wait(()=>!$(selector),'deleted');
    await flush();
  }
  click('#modal-sessions-close');
  click('#composer-drafts summary');
  await wait(()=>$('#composer-drafts .sess-row'),'preserved draft');
  check($('#composer-drafts').textContent.includes('keep unsent message'),'text lost');
  check(!$('#composer-drafts').textContent.includes(' MB'),'files not released');
  add('small.txt',1);
  check($('#composer-attachments').textContent.includes('small.txt'),'new attachment still blocked');
});

panelTest('a draft left after deletion in another window can be explicitly discarded only in its original scope',async ({
  $,check,click,input,state,task,send,show,flush,wait,
})=>{
  const live={...task,dispatchId:'live',nativeSessionId:'live'};
  state.tasks=[task,live];
  show();
  await flush();
  input('#composer-input','private unsent message');
  const transfer=new DataTransfer();
  transfer.items.add(new File(['x'],'private-file.txt'));
  const file=$('#composer-file');
  file.files=transfer.files;
  file.dispatchEvent(new Event('change'));
  click('[data-select-task="live"]');
  state.tasks=[live];state.focusDispatchId='live';
  show();
  await flush();
  const open=async()=>{
    click('#composer-drafts summary');
    await wait(()=>$('#composer-drafts .sess-row'),'draft available');
    check($('#composer-drafts').textContent.includes('private-file.txt'),'deleted task silently evicted');
  };
  const move=async id=>{
    state.conversationId=state.settings.conversationId=id;
    state.tasks=id==='A'?[live]:[];
    send({method:'ui/notifications/tool-input',params:{arguments:{conversation_id:id,cwd:state.activeCwd}}});
    show();
    await flush();
  };
  await open();
  await move('B');
  check($('#composer-drafts').hidden && !$('#composer-drafts').textContent.includes('private'),'draft leaked');
  await move('A');
  await open();
  click('#composer-drafts button.danger');
  check(!$('#composer-drafts').hidden,'missing confirmation');
  click('#composer-drafts button.danger');
  check($('#composer-drafts').hidden,'draft still present');
});
