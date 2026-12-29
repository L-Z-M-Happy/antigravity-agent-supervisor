import { panelTest, version } from './panel-harness.mjs';

panelTest('history grows on demand, keeps waiting approvals visible and resets on search and chat changes', async ({
  $, check, click, wait, get, input, state, task, question, send, show, flush,
}) => {
  const older = { ...task, dispatchId:'older', nativeSessionId:'other-id', title:'Earlier item', createdMs:1 };
  const additional = { ...task, dispatchId:'waiting', nativeSessionId:'waiting', status:'running', createdMs:2, title:'Waiting' };
  state.tasks = [...Array.from({length:200},(_,i)=>({...task,dispatchId:'part-'+i,createdMs:201-i})),additional];
  state.focusDispatchId='part-0';
  state.pendingQuestions=[question('important',{dispatchId:'waiting',title:'Older approval',kind:'approval',
    options:[{value:'decline',label:'Deny'}]})];
  state.hasMore=true;
  show();
  await flush();
  check($('#side-list [data-select-task]').dataset.selectTask==='waiting' &&
    $('[data-answer-fields="important"]') && $('#pane-inner').textContent.includes('Older approval'), 'Hidden approval');
  check($('#side-list [data-load-history]') && $('#task-picker-menu [data-load-history]'),'Missing pagination');
  click('#btn-turn-jump');
  check($('#turn-jump-popover [data-load-history]'), 'Missing turn pagination');
  state.hasMore=false;
  state.tasks.push(older);
  click('#turn-jump-popover [data-load-history]');
  await wait(()=>$('#side-list').textContent.includes('Earlier item'),'next page');
  check(get('poll_state').at(-1).history_limit===400 && !$('[data-load-history]'), 'Incorrect next page');
  input('#side-search','Earlier');
  await wait(()=>get('poll_state').at(-1)?.query==='Earlier','search');
  check(get('poll_state').at(-1).history_limit===200,'Search retained previous page size');
  state.hasMore=true;
  show();
  await flush();
  click('#side-list [data-load-history]');
  await wait(()=>get('poll_state').at(-1)?.history_limit===400,'expanded search');
  state.tasks=[];
  state.pendingQuestions=[];
  state.settings.conversationId=state.conversationId='B';
  send({method:'ui/notifications/tool-input',params:{arguments:{conversation_id:'B',cwd:state.activeCwd}}});
  show();
  await flush();
  click('#btn-refresh');
  await wait(()=>get('poll_state').at(-1)?.conversation_id==='B','new chat poll');
  check(get('poll_state').at(-1).history_limit===200 && get('poll_state').at(-1).query==='','Chat retained search limit');
});

panelTest('manual compaction can acknowledge after 60 seconds while state refresh continues', async ({
  $,check,click,wait,get,state,task,show,flush,intercept,
})=>{
  state.tasks=[task];
  show();
  await flush();
  let ack=false;
  intercept((name,args,ok)=>{
    if(name!=='compact_context') return false;
    task.compactingState='running';
    task.revision++;
    setTimeout(()=>{
      ack=true;
      task.compactingState='completed';
      task.revision++;
      ok({state:'completed'});
    },65000);
    return true;
  });
  click('[data-compact]');
  await wait(()=>get('compact_context').length===1,'manual compaction');
  await new Promise(r=>setTimeout(r,61000));
  check(!ack && $('#panel-error-bar').hidden && $('.compact-status-btn') && $('[data-fork]').disabled,
    'Compaction erroneously failed or allowed a fork');
  await new Promise(r=>setTimeout(r,4500));
  check(ack && $('#panel-error-bar').hidden && $('[data-compact]') && !$('.compact-status-btn') &&
        get('compact_context').length===1,'Late confirmation failed to finish compaction');
},version,'--virtual-time-budget=70000');

panelTest('failed permission save blocks dispatch, retains draft, then uses confirmed revision', async ({
  $,check,click,wait,get,input,state,intercept,
}) => {
  let failing = true;
  intercept((name,args,ok,fail) => {
    if (name !== 'save_settings') return false;
    if (failing) fail('fixture failure');
    else {
      Object.assign(state.settings, {codexSandbox:args.codex_sandbox, codexApproval:args.codex_approval, updatedMs:43});
      ok({settings:state.settings,globalDefaults:state.globalDefaults});
    }
    return true;
  });
  click('#btn-codex-perm');
  click('[data-pick-perm-preset="read-only"]');
  input('#composer-input','Keep my draft');
  click('#composer-send');
  await wait(() => get('save_settings').length === 3 && !$('#composer-input').readOnly, 'three failed saves');
  check(get('open_supervisor').length === 0,'dispatched with stale permissions');
  check($('#composer-input').value === 'Keep my draft' && !$('#composer-error').hidden,'draft or warning lost');
  failing = false;
  click('#btn-codex-perm');
  click('[data-pick-perm-preset="read-only"]');
  click('#composer-send');
  await wait(() => get('open_supervisor').length > 0,'successful dispatch');
  check(get('open_supervisor')[0].settings_revision === 43, 'missing revision');
  check(get('save_settings').at(-1).codex_approval === 'never', 'read-only can escalate');
});

panelTest('external confirmation shows complete scope and awaits saved settings, with explicit remembrance', async ({
  $,check,click,wait,get,state,task,show,flush,intercept,
}) => {
  state.tasks=[{...task,status:'pending',executor:'',nativeSessionId:'',needsWorkspaceConfirmation:true,
    sourceCwd:'/outside/dir',mode:'read-only',prompt:'A'.repeat(280)+'END',attachmentNames:['example.png']}];
  show();
  await flush();
  const card = $('.alert-card').innerText;
  check(['/outside/dir','只读审查','END','example.png'].every(t=>card.includes(t)),'incomplete confirmation');
  check(!$('[data-remember-directory]').checked, 'directory remembered by default');
  let release;
  intercept((name,args,ok) => {
    if(name !== 'save_settings') return false;
    release = () => ok({settings:{...state.settings,workspaceMode:args.workspace_mode,updatedMs:55}});
    return true;
  });
  click('#btn-workspace');
  click('[data-confirm-exec="codex"]');
  await wait(()=>release,'pending save');
  await flush();
  check(!get('confirm_pending').length,'confirmation bypassed save');
  release();
  await wait(()=>get('confirm_pending').length===1,'confirmed');
  const first=get('confirm_pending')[0];
  check(first.remember_directory === false && first.settings_revision === 55,'wrong approval scope');
  await wait(()=>!$('[data-confirm-exec="codex"]').disabled,'confirmation finished');
  click('[data-remember-directory]');
  click('[data-confirm-exec="codex"]');
  await wait(()=>get('confirm_pending').length===2,'second confirmation');
  check(get('confirm_pending')[1].remember_directory,'explicit remember lost');
});

panelTest('secret fields are masked and never interpolated into markup or upstream errors', async ({
  $,check,click,wait,get,input,state,task,question,show,flush,intercept,
}) => {
  state.tasks=[task];
  state.pendingQuestions=[
    question('secret',{fields:[{id:'key',label:'Credential',isSecret:true,required:true}]}),
    question('patch',{kind:'approval',allowFreeText:false,prompt:'Grant /target',details:{
      changes:[{path:'my.ts',diff:'+ <i>proposed</i>'}]},options:[{value:'decline',label:'Deny'}]}),
  ];
  show();
  await flush();
  const secret=' fixture private value ';
  const sel='[data-qf-input="secret"]';
  check($(sel).type==='password','not masked');
  check($('.q-preview').innerText.includes('my.ts') && !$('.q-preview i'),'unsafe patch preview');
  intercept((name,args,ok,fail)=>{
    if(name!=='reply_question') return false;
    fail('server echoed '+secret);
    return true;
  });
  input(sel,secret);
  click('[data-qf-submit="secret"]');
  await wait(()=>$('.q-inline-error'),'failed submission');
  check(get('reply_question')[0].answers.key[0]===secret,'secret whitespace changed');
  check(!$("body").innerHTML.includes(secret) && $(sel).value===secret,'leaked or cleared secret');
});

panelTest('host-selected OpenCode form keeps typed multi-select values without changing default executor', async ({
  $,check,click,wait,get,state,task,question,show,flush,intercept,
}) => {
  task.executor='opencode';
  state.tasks=[task];
  state.pendingQuestions=[question('multi',{fields:[{id:'features',type:'multiselect',label:'Choices',required:true,
    options:['A','B'].map(value=>({value,label:value})),allowFreeText:false}]})];
  show();
  await flush();
  check($('#exec-switch').dataset.active==='opencode'&&!get('save_settings').length,'wrong view or defaults mutated');
  intercept((name,args,ok,fail) => {
    if(name!=='reply_question') return false;
    if (get(name).length===1) fail('try again');
    else { state.pendingQuestions=[]; ok({}); }
    return true;
  });
  click('[data-qf-val="A"]');
  click('[data-qf-submit]');
  await wait(()=>$('.q-inline-error')&&!$('[data-answer-fields]').disabled,'form retry');
  check(JSON.stringify(get('reply_question')[0].answers.features)==='["A"]','single array flattened');
  click('[data-qf-val="B"]');
  click('[data-qf-submit]');
  await wait(()=>get('reply_question').length===2,'multi');
  check(JSON.stringify(get('reply_question')[1].answers.features)==='["A","B"]','multi selection dropped');
});

panelTest('review distinguishes incomplete Git output, task snapshots and workspace diffs', async ({
  $,check,click,wait,get,state,task,show,flush,intercept,
}) => {
  Object.assign(task,{
    planSteps:[{step:'one',status:'completed'},{step:'two',status:'pending'}],
    diffWarning:'Missing Git files',
  });
  state.tasks=[task];
  show();
  await flush();
  check($('#live-progress-metric').textContent.includes('50%')&&!$('#live-progress-stage').textContent.includes('计划已完成'),'invented plan completion');
  click('#tab-diff');
  check($('.diff-warning').textContent.includes('Missing Git files')&&!$('#pane-inner').innerText.includes('暂无代码变更'),'incomplete Git shown as clean');
  intercept((name,args,ok)=>{
    if(name!=='get_task_diff') return false;
    ok({files:[{path:'main.txt',kind:'modified',additions:1,deletions:1,patch:'...',truncated:true,source:'git'}], warning:'Truncated'});
    return true;
  });
  click('#btn-diff-scope');
  await wait(()=>$('[data-open-file]'),'workspace view');
  check(!get('get_task_diff')[0].dispatch_id&&get('get_task_diff')[0].cwd==='/repo/pkg','wrong directory');
  check(!$('[data-copy-patch]') && $('.diff-warning').textContent.includes('Truncated'),'truncated patch not distinguished');
  click('[data-open-file]');
  await wait(()=>get('openFile').length===1, 'open relative path');
  check(get('openFile')[0].uri==='file:///repo/pkg/main.txt', 'wrong relative path');
  click('#btn-diff-scope');
  check(!$('[data-open-file]')&&$('.diff-warning').textContent.includes('Missing Git files'),'mutated snapshot');
});

panelTest('rename searches include both paths and binary or lossy previews offer no patch copy', async ({
  $,check,click,input,state,task,show,flush,
})=>{
  const diff={path:'binary.png',kind:'added',additions:0,deletions:0,source:'git'};
  task.diffs=[
    {...diff,patch:'Binary files /dev/null and b/binary.png differ\n'},
    {...diff,path:'legacy',patch:'+caf\uFFFD\n'},
    {...diff,path:'changed.txt',oldPath:'original.txt',kind:'renamed',patch:'rename from original.txt\nrename to changed.txt\n'},
  ];
  state.tasks=[task];show();await flush();click('#tab-diff');
  check($('#pane-inner').innerText.includes('二进制摘要') && $('#pane-inner').innerText.includes('编码未确认'),'missing warnings');
  check($('[data-copy-patch]')?.dataset.copyPatch==='2','incomplete patch available');
  for (const name of ['Original','CHANGED']) {
    input('#diff-filter-input',name);
    check($('.diff-file-path')?.textContent==='original.txt → changed.txt' &&
      $('[data-copy-patch]')?.dataset.copyPatch==='0','rename filter failed');
  }
});

panelTest('discarded worktrees show history and do not expose native or filesystem actions',async ({
  $,check,click,state,task,show,flush,
})=>{
  Object.assign(task,{executor:'opencode',nativeTurnId:'msg-test',workspaceKind:'discarded',
    diffs:[{path:'keep.txt',kind:'added',patch:'+keep\n',additions:1,deletions:0,source:'git'}]});
  state.tasks=[task];show();await flush();
  check($('#pane-inner').innerText.includes('已清理') && !$('[data-compact], [data-fork], [data-wt-act]'),'native action remained');
  click('#tab-diff');
  check($('.diff-file-path').innerText==='keep.txt' && !$('[data-open-file], [data-oc-act], #btn-diff-scope'),'bad historical diff');
  click('#tab-native');
  check($('[data-run-oc-cmd]').disabled,'command remained active');
});

panelTest('OpenCode requires a staged target and routes slash commands to the monitored child', async ({
  $,check,click,wait,get,state,task,show,flush,intercept,
}) => {
  task.executor='opencode';
  state.tasks=[task];
  show();
  await flush();
  intercept((name,args,ok)=>{
    if (name==='get_task_diff') {ok({files:[]});return true;}
    if (name!=='run_opencode_action') return false;
    if (args.action==='command') {
      state.tasks=[{...task,dispatchId:'child',title:'Command child',createdMs:150,status:'running'},task];
      state.focusDispatchId='child';
      ok({childDispatchId:'child'});
    } else {
      if (args.action==='revert_stage') task.revertPending=true;
      if (args.action==='revert_commit') task.revertPending=false;
      task.revision++;
      const completed=args.action==='revert_commit';
      ok({messageId:'message-105',files:completed?[]:['one.ts','two.ts'],message:'fixture',
        staged:!!task.revertPending,previewFingerprint:completed?undefined:task.revertPending?'confirmed-files':'initial'});
    }
    return true;
  });
  click('#tab-diff');
  const commit='[data-oc-act="revert_commit"]';
  const stage='[data-oc-act="revert_stage"]';
  const preview='[data-oc-act="revert_preview"]';
  check(!$(commit)&&!$(stage),'offered unpreviewed change');
  check($(preview).disabled,'allowed reverting a previous message');
  task.nativeTurnId='message-105';task.revision++;show();await flush();
  click(preview);
  await wait(()=>$(stage)&&!$(stage).disabled,'preview');
  check(['message-105','one.ts','two.ts',task.workdir].every(s=>$('#pane-inner').textContent.includes(s)),'missing scope');
  click(stage);await flush();
  check(get('run_opencode_action').length===1,'single click staged');
  click(stage);
  await wait(()=>$(commit)&&!$(commit).disabled,'stage');
  check(get('run_opencode_action')[1].preview_fingerprint==='initial','missing stage approval');
  click(commit);
  await flush();
  check(get('run_opencode_action').length===2,'single click committed');
  click(commit);
  await wait(()=>get('run_opencode_action').length===3,'commit');
  check(get('run_opencode_action')[2].expected_message_id==='message-105','missing staged ID');
  check(get('run_opencode_action')[2].preview_fingerprint==='confirmed-files','missing file confirmation');
  await wait(()=>!$(preview).disabled,'commit completion');
  click('#tab-native');
  click('[data-run-oc-cmd]');
  await wait(()=>$('.hero-title')?.textContent==='Command child','monitored command');
  check(get('run_opencode_action').at(-1).settings_revision===1,'missing command settings revision');
  show();
  await flush();
  click('#tab-native');
  check($('[data-run-oc-cmd]').disabled,'command allowed during running turn');
});

panelTest('delayed save and host switch never deliver a draft to another conversation', async ({
  $,check,click,wait,get,input,state,send,flush,intercept,
}) => {
  let release;
  intercept((name,args,ok)=>{
    if(name !== 'save_settings') return false;
    const saved={...state.settings,updatedMs:45};
    release=()=>ok({settings:saved});
    return true;
  });
  click('#btn-workspace');
  click('#btn-composer-mode');
  check($('#codex-perm-label').textContent==='只读保护','writable badge shown during read-only review');
  input('#composer-input','Review project A');
  click('#composer-send');
  await wait(()=>release,'pending settings');
  send({method:'ui/notifications/tool-input',params:{arguments:{conversation_id:'B',cwd:'/another'}}});
  await flush();
  release();
  await flush();
  check(!get('open_supervisor').length && !get('continue_task').length && !get('steer_task').length,'cross-chat dispatch');
  check(!$('#composer-input').value,'cross-chat draft');
});

panelTest('a panel connected to an older server warns and refuses to issue a dispatch', async ({
  $, check, click, wait, get, input,
}) => {
  input('#composer-input', 'Must not be sent');
  click('#composer-send');
  await wait(() => !$('#composer-send').disabled && get('ui_handshake').length > 0, 'old handshake');
  check(!get('open_supervisor').length, 'sent to old server');
  check($('#composer-input').value === 'Must not be sent', 'lost draft');
  check($('#composer-error').textContent.includes('重载') || $('#panel-error-text').textContent.includes('重载'), 'missing warning');
}, null);

panelTest('resource mode, idle release and sampling remain scoped to the open dialog', async ({
  $, check, click, wait, get, flush, intercept,
}) => {
  const mib = 1024 * 1024;
  const sample = {
    mode: 'balanced', inspectIdleMs: 15000, workIdleMs: 60000, sampledAtMs: 12000, totalBytes: 250 * mib,
    metric: 'pss', partial: false, warnings: [],
    processes: [
      { role: 'server', kind: 'server', pid: 50, parentPid: 25, bytes: 40 * mib, status: 'resident' },
      { role: 'notifier', kind: 'notifier', pid: 51, parentPid: 25, bytes: 20 * mib, status: 'resident' },
      { role: 'codex', kind: 'turn', pid: 52, parentPid: 50, bytes: 40 * mib, status: 'busy' },
      { role: 'codex', kind: 'child', pid: 53, parentPid: 52, bytes: 25 * mib, status: 'busy' },
      { role: 'opencode', kind: 'serve', pid: 54, parentPid: 50, bytes: 125 * mib, status: 'idle', idleDeadlineMs: 27000 },
    ],
  };
  const calls = () => get('resource_monitor');
  intercept((name, args, ok) => {
    if (name !== 'resource_monitor') return false;
    if (args.action === 'set_mode') {
      sample.mode = args.mode;
      sample.inspectIdleMs = 5000;
      sample.workIdleMs = 15000;
    } else if (args.action === 'release_idle') {
      sample.processes.pop();
      sample.totalBytes = 125 * mib;
      sample.message = 'Released';
    }
    ok(sample);
    return true;
  });
  check(calls().length === 0, 'monitor started before opening');
  click('#btn-resources');
  await wait(() => $('#resource-total').textContent.includes('250.0'), 'total');
  const body = $('#modal-resources');
  check(body.open && body.textContent.includes('PSS') && body.textContent.includes('65.0 MiB') &&
    body.textContent.includes('PID 53') && body.textContent.includes('15 秒后释放'), 'missing memory breakdown');
  check(calls()[0].action === 'status' && calls()[0]._ui_token === 'test-token', 'invalid monitor request');
  check($('[data-resource-mode="balanced"]').getAttribute('aria-pressed') === 'true', 'missing balanced default');
  click('[data-resource-mode="eco"]');
  await wait(() => $('[data-resource-mode="eco"]').getAttribute('aria-pressed') === 'true', 'eco');
  check(calls().at(-1).action === 'set_mode' && calls().at(-1).mode === 'eco' &&
    $('#resource-policy').textContent.includes('探测后 5 秒'), 'policy mismatch');
  click('#resource-release');
  await wait(() => $('#resource-total').textContent.includes('125.0'), 'idle release');
  check(calls().at(-1).action === 'release_idle' && $('#resource-release').disabled &&
    body.textContent.includes('PID 52') && !body.textContent.includes('PID 54'), 'idle release touched active jobs');
  check(!get('cancel_task').length && !get('save_settings').length, 'monitor mutated tasks or chat settings');
  sample.metric = 'rss';
  sample.partial = true;
  sample.warnings = ['Processes <b>slow</b>'];
  await wait(() => $('#resource-metric').textContent.includes('RSS'), 'poll');
  check($('#resource-warnings').innerText.includes('slow') && !$('#resource-warnings b'), 'unsafe warning');
  click('#resource-done');
  await flush();
  const count = calls().length;
  await new Promise(resolve => setTimeout(resolve,1600));
  check(!body.open && calls().length === count, 'monitor kept polling after close');
});

panelTest('staged uploads send bounded chunks then discard temporary handles', async ({
  $, check, click, wait, get, intercept, flush,
}) => {
  const bytes = new Uint8Array(1024 * 1024 + 5);
  bytes[bytes.length-1] = 127;
  const transfer = new DataTransfer();
  transfer.items.add(new File([bytes], 'example.bin'));
  const el = $('#composer-file');
  el.files = transfer.files;
  el.dispatchEvent(new Event('change'));
  let uploaded = 0;
  const issues = [];
  intercept((name, args, ok) => {
    if (name !== 'stage_attachment') return false;
    if (args.action === 'append') {
      const chunk = atob(args.data);
      if (chunk.length > 512 * 1024 || args.offset !== uploaded || (uploaded && args.upload_id !== 'upload')) issues.push('invalid chunk');
      uploaded += chunk.length;
      if (args.final && chunk.charCodeAt(chunk.length - 1) !== 127) issues.push('wrong tail');
      ok({uploadId:'upload', offset:uploaded, complete:uploaded===bytes.length});
    } else ok({});
    return true;
  });
  click('#composer-send');
  // Blob.arrayBuffer() completes on a real I/O thread, independently of the
  // virtual clock. Allow its three slice reads time to settle under parallel CI.
  await wait(() => get('stage_attachment').some(c => c.action === 'discard'), 'discard', 2500);
  await flush();
  const final = get('open_supervisor')[0];
  check(issues.length === 0 && uploaded === bytes.length, 'incorrect slice/offset');
  check(final?.attachments[0].upload_id === 'upload' && !('data' in final.attachments[0]), 'attachment content retained in dispatch');
  check(get('stage_attachment').every(c => c.conversation_id === 'A' && c.cwd === '/repo/pkg'), 'upload scope changed');
},version,'--virtual-time-budget=30000');

panelTest('a failed upload releases its part and leaves draft attachments intact', async ({
  $, check, click, wait, get, intercept,
}) => {
  const transfer = new DataTransfer();
  transfer.items.add(new File([new Uint8Array(800000)], 'keep.bin'));
  const el = $('#composer-file');
  el.files = transfer.files;
  el.dispatchEvent(new Event('change'));
  intercept((name,args,ok,fail) => {
    if (name !== 'stage_attachment') return false;
    if (args.action === 'discard') ok({});
    else if (args.offset) fail('cancelled upload');
    else ok({uploadId:'part', offset:atob(args.data).length, complete:false});
    return true;
  });
  click('#composer-send');
  await wait(() => get('stage_attachment').some(c => c.action === 'discard' && c.upload_id === 'part'), 'discard', 2500);
  check(!get('open_supervisor').length && $('#composer-attachments').innerText.includes('keep.bin'), 'draft lost on upload error');
},version,'--virtual-time-budget=30000');

panelTest('in-flight memory requests cannot repopulate a reopened dialog', async ({
  $, check, click, wait, get, intercept, flush,
}) => {
  let release;
  intercept((name,args,ok) => {
    if (name !== 'resource_monitor') return false;
    const result = {
      mode:'balanced', inspectIdleMs:15000, workIdleMs:60000, sampledAtMs:Date.now(),
      metric:'pss', totalBytes: 1024, partial:false, warnings:[],
      processes:[{ role:'server', kind:'server', pid:55, bytes:1024, parentPid:10, status:'resident' }],
    };
    if (get(name).length === 1) release = () => ok({...result, warnings:['stale data']});
    else ok(result);
    return true;
  });
  click('#btn-resources');
  await wait(()=>release,'initial request');
  click('#resource-close');
  await flush();
  click('#btn-resources');
  await wait(()=>$('#resource-total').textContent === '1 KiB','new response');
  release();
  await flush();
  check($('#resource-warnings').hidden && !$('#modal-resources').textContent.includes('stale data'),'stale sample applied');
});

panelTest('suspended attachment drafts are bounded without evicting earlier selections', async ({
  $, check, state, send, show, flush,
}) => {
  const add = name => {
    // Report a large logical size without allocating the payload.
    const file = new File(['x'],name);
    Object.defineProperty(file,'size',{value:20*1024*1024});
    const el = $('#composer-file');
    Object.defineProperty(el,'files',{value:[file], configurable:true});
    el.dispatchEvent(new Event('change'));
  };
  const change = async id => {
    state.conversationId=id;
    state.settings.conversationId=id;
    send({method:'ui/notifications/tool-input',params:{arguments:{conversation_id:id,cwd:state.activeCwd}}});
    show();
    await flush();
  };
  add('first.bin');
  add('second.bin');
  await change('B');
  add('third.bin');
  add('fourth.bin');
  await change('C');
  add('blocked.bin');
  check($('#composer-error').textContent.includes('80 MiB') && $('#composer-attachments').hidden,'limit not applied');
  await change('A');
  check(['first.bin','second.bin'].every(name => $('#composer-attachments').innerText.includes(name)), 'draft lost');
});

panelTest('incremental events and text preserve order, discard evictions, and resync on invalid deltas', async ({
  $,check,click,wait,flush,state,task,show,intercept,
}) => {
  const pending=[];
  intercept((name,args,ok)=>{
    if (name!=='stream_task') return false;
    pending.push({args,ok});
    return true;
  });
  const next=async()=>{
    await wait(()=>pending.length,'stream request');
    return pending.shift();
  };
  const respond=async(req,revision,body,length)=>{
    req.ok({dispatchId:'ID',changed:true,revision,status:'running',...body,
      versions:{events:revision,text:revision,textLength:length}});
    await flush();
  };
  const text=()=>$('#live-reply-content')?.textContent.trim();
  const ids=()=>[...$('#live-act-list').children].map(e=>e.dataset.evId).join(',');
  const event=(id,title=id,output='')=>({id,title,output,kind:'command',ts:42,status:'ok'});
  const initial='首段🚀';
  state.tasks=[{...task,status:'running',summaryOnly:true,finalMessage:''}];
  show();
  const first=await next();
  check(first.args.last_revision===0,'detail did not request full payload');
  await respond(first,2,{events:[event('old'),event('a'),event('b','previous','stale')],finalMessage:initial},initial.length);
  click('.activity-fold > summary');
  await wait(()=>$('[data-ev-id="old"]'),'activity list');
  const second=await next();
  check(second.args.known_versions?.textLength===initial.length && second.args.last_revision===2,'missing text offset');
  const suffix='x'.repeat(90);
  const current=initial+suffix;
  await respond(second,3,{
    baseRevision:2,
    eventDelta:{ids:['b','a','c'],upserts:[event('b','replacement'),event('c')]},
    textAppend:{offset:initial.length,text:suffix},
  },current.length);
  check(ids()==='b,a,c' && $('[data-ev-id="b"]').textContent.includes('replacement') &&
    !$('#live-act-list').textContent.includes('stale') && text()===current,'delta did not replace/reorder events and append text');
  const malformed=[
    {baseRevision:3,eventDelta:{ids:['missing'],upserts:[]},textAppend:{offset:current.length,text:'bad'}},
    {baseRevision:3,textAppend:{offset:0,text:'bad'}},
    {baseRevision:1,textAppend:{offset:current.length,text:'bad'}},
  ];
  for (const body of malformed) {
    await respond(await next(),4,body,0);
    check(text()===current && ids()==='b,a,c','malformed delta changed the UI');
  }
  const fallback=await next();
  check(!fallback.args.known_versions && fallback.args.last_revision===3,'client retained stale stream versions');
  const replacement='更新🚀'+suffix;
  await respond(fallback,4,{events:[event('final')],finalMessage:replacement},replacement.length);
  check(text()===replacement && ids()==='final','full resync missed same-length text replacement');
  await respond(await next(),5,{events:[],finalMessage:''},0);
  check(!$('#live-act-list') && !$('#live-reply-content'),'empty recovery payload retained old content');
});

panelTest('detail streaming replaces truncated prompts and backs off on silent tasks', async ({
  $, check, wait, get, state, task, show, flush, intercept,
}) => {
  const prompt = 'X'.repeat(700) + ' full prompt';
  state.tasks=[{...task,status:'running',summaryOnly:true,prompt:prompt.slice(0,400)}];
  intercept((name,args,ok)=>{
    if (name !== 'stream_task') return false;
    ok(args.last_revision === 0
      ? {changed:true,dispatchId:task.dispatchId,status:'running',revision:1,prompt,events:[]}
      : {changed:false,revision:1});
    return true;
  });
  show();
  await wait(()=>$('.msg-bubble-body')?.textContent===prompt, 'complete prompt');
  show();
  await flush();
  check($('.msg-bubble-body').textContent===prompt, 'late summary replaced full prompt');
  await new Promise(resolve=>setTimeout(resolve,2100));
  const streams = get('stream_task');
  check(streams.filter(c=>c.last_revision===0).length===1,'repeated full payload');
  check(streams.length>=5 && streams.length<13, 'unexpected poll rate ' + streams.length);
});

panelTest('worktree actions preview cumulative changes, retain on apply, and close on scope change', async ({
  $, check, click, wait, get, state, task, show, flush, intercept, send,
}) => {
  state.tasks=[{...task,workspaceKind:'worktree',workdir:'/tmp/managed-worktree'}];
  show();
  await flush();
  intercept((name,args,ok)=>{
    if (name !== 'apply_worktree') return false;
    if (args.action === 'preview') ok({ok:true, fingerprint:'review-1',message:'累计 1 个文件',target:'/repo',
      files:[{path:'later', patch:'<img src=x>',kind:'added',additions:1,deletions:0}]});
    else if (args.action === 'preview_discard') ok({ok:true,warning:'ignored.local',message:'无法清理',files:[]});
    else ok({ok:true,message:'已应用并保留'});
    return true;
  });
  const calls = () => get('apply_worktree');
  click('[data-wt-act="preview"]');
  await wait(()=>$('#modal-worktree summary'),'preview files');
  check(calls().length===1 && calls()[0].action==='preview','unexpected early apply');
  check($('#modal-worktree summary').textContent.includes('later') && !$('#modal-worktree img'),'wrong preview content');
  click('[data-wt-confirm]');
  await wait(()=>$('#modal-worktree').innerText.includes('已应用并保留'),'applied');
  check(calls().length===2 && calls()[1].action==='apply' && calls()[1].preview_fingerprint==='review-1'
    && calls()[1].conversation_id==='A' && calls()[1].dispatch_id==='ID','wrong confirmation');
  click('[data-wt-close]');
  await wait(()=>!$('#modal-worktree'),'modal close');
  click('[data-wt-act="preview_discard"]');
  await wait(()=>$('#modal-worktree')?.innerText.includes('ignored.local'),'discard warning');
  check($('[data-wt-confirm]').hidden,'unsafe discard available');
  send({method:'ui/notifications/tool-input',params:{arguments:{conversation_id:'B',cwd:state.activeCwd}}});
  await flush();
  check(!$('#modal-worktree') && calls().length===3,'stale review remained active');
});

panelTest('a recovered native stage needs review and explicit cancellation, retaining conflicts', async ({
  $,check,click,wait,get,state,task,show,flush,intercept,
})=>{
  state.settings.executor=task.executor='opencode';
  task.nativeTurnId='message';
  task.revertPending=true;
  state.tasks=[task];show();await flush();
  intercept((name,args,ok,fail)=>{
    if(name!=='run_opencode_action')return false;
    if(args.action==='revert_preview')ok({
      staged:true,files:[],messageId:'message',message:'previous stage',previewFingerprint:'restored',
    });
    else fail('文件已变化，已保留当前内容。');
    return true;
  });
  click('#tab-native');
  check($('[data-run-oc-cmd]').disabled,'command during pending revert');
  click('#tab-diff');
  const clear='[data-oc-act="revert_clear"]';
  const preview='[data-oc-act="revert_preview"]';
  check(!$(clear)&&$(preview).textContent.includes('核对'),'offered blind clear');
  click(preview);
  await wait(()=>$(clear)&&!$(clear).disabled,'restored stage');
  check(!$('[data-oc-act="revert_commit"]'),'empty stage could delete native messages');
  click(clear);await flush();
  check(get('run_opencode_action').length===1,'single click changed files');
  click(clear);
  await wait(()=>$('#panel-error-text').textContent.includes('文件已变化'),'conflict warning');
  check(get('run_opencode_action')[1].preview_fingerprint==='restored'&&!$(clear),'wrong stale confirmation');
});

panelTest('native model metadata on the live card stays separate from the composer default',async ({
  $,check,wait,flush,state,task,show,intercept,
})=>{
  let send;
  intercept((name,args,ok)=>{
    if (name!=='stream_task')return false;
    send=ok;
    return true;
  });
  state.settings.executor='opencode';
  state.executors.opencode.defaultModel='provider/default';
  state.tasks=[{...task,executor:'opencode',status:'running',model:'',endedMs:null}];
  show();
  await wait(()=>send && $('.task-model'),'initial card');
  check($('.task-model').innerText==='模型确认中','premature model');
  send({changed:true,dispatchId:'ID',status:'running',revision:2,model:'lab/team/actual',effort:'max',opencodeAgent:'orchestrator'});
  await flush();
  await wait(()=>$('.task-model')?.title==='lab/team/actual','model tooltip');
  const meta=$('.hero-meta-line').innerText;
  check(meta.includes('team/actual') && meta.includes('max') && meta.includes('orchestrator'),'missing actual values');
  check($('#pick-model-label').textContent==='default' && $('#btn-pick-model').title.includes('provider/default'),'model pinned into composer');
  state.executors.opencode.defaultModel='provider/other';
  state.tasks[0]={...state.tasks[0],revision:3,status:'completed',model:'lab/team/actual',opencodeAgent:'orchestrator',effort:'max'};
  show();await flush();
  check($('.task-model').title==='lab/team/actual' && $('#pick-model-label').textContent==='other' && $('#btn-pick-model').title.includes('provider/other'),'history changed');
});

panelTest('compact model and neutral reply heading for both executors',async({
  $,check,show,flush,state,task,wait,intercept,click,
})=>{
  const streams={};
  intercept((name,args,ok)=>{if(name!=='stream_task')return false;streams[args.dispatch_id]=ok;return true;});
  for(const executor of ['codex','opencode']){
    const model=executor==='codex'?'gpt-test':'opencode-go/deepseek-v4.1-flash-fast';
    const label=executor==='codex'?model:'deepseek-v4.1-flash-fast';
    Object.assign(state.settings,{executor,[executor+'Policy']:'custom',[executor+'Model']:model});
    state.tasks=[{...task,dispatchId:executor,executor,model,status:'running',endedMs:null,finalMessage:''}];
    state.focusDispatchId=executor;
    show();await flush();click('#btn-exec-'+executor);
    await wait(()=>streams[executor] && $('.task-model'),'card '+executor);
    check($('#pick-model-label').textContent===label && $('#btn-pick-model').title.includes(model),'wrong compact label');
    const answer='Codex 和 OpenCode 是正文的一部分';
    streams[executor]({changed:true,dispatchId:executor,status:'running',revision:2,finalMessage:answer});
    await wait(()=>$('#live-reply-content')?.textContent.includes(answer),'live reply');
    check($('.reply-box strong').innerText==='回复','agent repeated in live reply');
    state.tasks[0]={...state.tasks[0],revision:3,status:'completed',endedMs:120,finalMessage:answer};
    show();await flush();
    check($('.reply-box strong').innerText==='回复' && !!$('[data-copy-reply]'),'final reply heading or copy');
    check($('.reply-content').innerText.includes(answer),'reply content changed');
    check(!/Codex|OpenCode/.test($('#composer-input').placeholder),'executor repeated in prompt');
  }
});

panelTest('late running details cannot overwrite a newer terminal summary of the same instance',async({
  $,state,task,show,flush,intercept,wait,check,get,
})=>{
  let old;
  intercept((name,args,ok)=>{
    if(name!=='stream_task')return false;
    if(!old)old=()=>ok({changed:true,status:'running',revision:2,prompt:'old',finalMessage:'earlier reply'});
    else ok({changed:true,status:'completed',revision:3,prompt:'full prompt',finalMessage:'final reply'});
    return true;
  });
  state.tasks=[{...task,instanceId:'same',status:'running',summaryOnly:true,revision:2,finalMessage:''}];
  show();await wait(()=>old,'first detail request');
  state.tasks=[{...state.tasks[0],status:'completed',revision:3,prompt:'summary',finalMessage:''}];
  show();await flush();old();await flush();
  check(!$('#pane-inner').innerText.includes('earlier reply') && !$('[data-cancel-task="ID"]'),
    'late detail resurrected a completed task');
  await wait(()=>$('#live-reply-content')?.textContent==='final reply','missing fresh details');
  check($('.msg-bubble-body').textContent==='full prompt' &&
    get('stream_task').filter(c=>c.last_revision===0 && c.expected_instance_id==='same').length===2,
    'stale details pinned or repeated full reads');
});
panelTest('reused task IDs cannot suppress subsequent task detail requests',async({
  $,state,task,show,flush,intercept,wait,check,get,
})=>{
  let old;
  intercept((name,args,ok)=>{
    if(name==='poll_state'){ok({...state,changed:false,tasks:[]});return true;}
    if(name!=='stream_task')return false;
    if(args.expected_instance_id==='old')old=()=>ok({changed:true,status:'completed',revision:2,prompt:'old',finalMessage:'earlier reply'});
    else ok({changed:true,status:'completed',revision:3,prompt:'full prompt',finalMessage:'final reply'});
    return true;
  });
  state.tasks=[{...task,instanceId:'old',status:'completed',summaryOnly:true,revision:2,finalMessage:''}];
  show();await wait(()=>old,'first detail request');
  state.tasks=[{...state.tasks[0],instanceId:'new',createdMs:200,status:'completed',revision:3,prompt:'summary',finalMessage:''}];
  show();await flush();old();await flush();
  check(!$('#pane-inner').innerText.includes('earlier reply'),'stale response');
  check(get('stream_task').some(c=>c.expected_instance_id==='new'),'new detail not requested after recycled ID');
  await wait(()=>$('#live-reply-content')?.textContent==='final reply','missing fresh details');
});

panelTest('live progress already shown in the plan stays out of the reply without hiding real lists',async({
  $,state,task,show,flush,check,
})=>{
  const list='- [~] check notes\n- [ ] run tests';
  state.tasks=[{...task,status:'running',endedMs:null,planSteps:[
    {step:'check notes',status:'in_progress'},{step:'run tests',status:'pending'}],finalMessage:list}];
  show();await flush();
  check($('#live-plan-list').textContent.includes('check notes') && !$('#live-reply-content'),'duplicate running plan');
  state.tasks[0]={...state.tasks[0],revision:2,finalMessage:'Your list\n'+list};
  show();await flush();
  check($('#live-reply-content').textContent.includes('Your list'),'real text hidden');
  state.tasks[0]={...state.tasks[0],status:'completed',revision:3,endedMs:123,finalMessage:list};
  show();await flush();
  check($('#live-reply-content').textContent.includes('run tests') && $('[data-copy-reply]'),'final answer lost');
});
