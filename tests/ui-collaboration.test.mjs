import { panelTest } from './panel-harness.mjs';

panelTest('mixed collaboration isolates personal views, summaries, drafts and scroll positions across repeated agents',async ({
  $,state,task,show,flush,check,click,get,input,wait,intercept,
})=>{
  const make=(id,executor,status='completed')=>({
    id,title:'职责 '+id,dispatchId:'job-'+id,instanceId:'version-'+id,status,dependsOn:[],
    turnCount:1,tokens:20,prompt:'check',config:{executor,model:executor==='codex'?'cx':'team/check',
      mode:'write',agent:executor==='codex'?'':'build',permission:'native',role:'develop',effort:'high',
      codexApproval:'on-request',codexSandbox:'workspace-write',workspace:'auto',settingsRevision:1,schemaVersion:2},
  });
  const members=[make('a','opencode'),make('b','opencode'),make('c','codex'),make('d','codex','queued')];
  delete members[3].instanceId;
  const group={batchId:'mixed',status:'running',title:'Mixed group',createdMs:1,revision:1,totalTokens:60,tasks:members};
  const records=members.slice(0,3).map(m=>({...task,dispatchId:m.dispatchId,instanceId:m.instanceId,
    batchId:'mixed',batchMemberId:m.id,executor:m.config.executor,opencodeAgent:m.config.agent,nativeSessionId:'session-'+m.id,
    model:m.config.model,automation:m.config,title:'Member '+m.id,finalMessage:('Text '+m.id+'\n').repeat(200),
    workspaceKind:'worktree',workdir:'/tmp/wt-'+m.id,sourceCwd:state.activeCwd}));
  state.tasks=[{...task,title:'unrelated'},...records];
  state.batches=[group];
  state.batch=group;show();await flush();delete state.batch;
  check($('#exec-switch').dataset.active==='collab' && !$('#tab-groups').hidden &&
    $('#composer-dock').hidden && $('#task-sidebar').hidden && !$('#pane-inner').textContent,'non-group UI visible');
  check(!$('.app-shell').innerText.includes('unrelated'),'foreign session visible');
  click('#composer-send');
  check(!get('open_supervisor').length && !get('continue_task').length,'sent from overview');
  click('#btn-refresh');await wait(()=>get('poll_state').some(r=>r.overview),'summary polling');
  check(!get('poll_state').find(r=>r.overview).focus_dispatch_id,'unexpected personal focus');
  const frame=document.querySelector('iframe');
  for(const width of [320,375,410,470,552,570,640,850]){
    frame.width=String(width);
    await flush();
    const brand=$('.brand-title').getBoundingClientRect();
    const groupButton=$('#btn-exec-collab').getBoundingClientRect();
    check(groupButton.left>=0 && groupButton.width && groupButton.right<=width+1 &&
      (groupButton.top>=brand.bottom-1 || groupButton.left>=brand.right-1) &&
      $('.topbar').scrollWidth<=$('.topbar').clientWidth+1 && $('#pane-main').scrollWidth<=$('#pane-main').clientWidth+1,
      'narrow controls clipped at '+width);
  }
  frame.width='390';
  click('#tab-stats');
  check($('.collab-section').textContent.includes('60 tokens') && !get('stream_task').length,'unbounded details requested');
  click('#tab-changes');
  check($('.collab-row').textContent.includes('独立工作树') && $('#composer-dock').hidden,'overview changes unrelated');
  click('#tab-groups');
  click('.batch-text[data-id=a] [data-batch-action=view]');
  check($('#exec-switch').dataset.active==='opencode' && !$('#member-bar').hidden && $('#batch-groups').hidden &&
    !$('#composer-dock').hidden && $('#member-label').textContent.includes('职责 a') && $('.hero-title').innerText==='Member a','wrong first member');
  input('#composer-input','Private feedback to A');
  const file=$('#composer-file');
  const dt=new DataTransfer();dt.items.add(new File(['a'],'only-a.txt'));
  file.files=dt.files;file.dispatchEvent(new Event('change'));
  $('#pane-main').scrollTop=83;
  const position=$('#pane-main').scrollTop;
  check(position>0,'test must scroll');
  click('#btn-member-switch');
  check($('[data-member-index="3"]').disabled && $('[data-member-index="0"] .batch-access').textContent==='可编辑','unknown target can receive');
  click('[data-member-index="1"]');
  check($('.hero-title').innerText==='Member b' && !$('#composer-input').value && $('#composer-attachments').hidden,'A draft leaked to B');
  input('#composer-input','Only B');
  click('#btn-member-switch');click('[data-member-index="2"]');
  check($('.hero-title').innerText==='Member c' && $('#exec-switch').dataset.active==='codex' && !$('#composer-input').value,'cross-CLI selection wrong');
  click('#btn-member-back');
  check($('#composer-dock').hidden && !$('#batch-groups').hidden,'back did not restore active group');
  click('.batch-text[data-id=a] [data-batch-action=view]');
  check($('#composer-input').value==='Private feedback to A' && $('#composer-attachments').textContent.includes('only-a.txt') &&
    Math.abs($('#pane-main').scrollTop-position)<2,'A draft, attachment or scroll lost on return');
  click('#btn-member-switch');click('[data-member-index="1"]');
  check($('#composer-input').value==='Only B','member draft lost');
  intercept((name,args,ok)=>{
    if(name!=='continue_task')return false;
    ok({receipt:{dispatchId:'job-b'}});return true;
  });
  click('#composer-send');await wait(()=>get('continue_task').length===1,'one send');
  const req=get('continue_task')[0];
  check(req.parent_dispatch_id==='job-b' && req.expected_instance_id==='version-b' &&
    req.reply==='Only B' && !req.attachments && !get('save_settings').length,'wrong destination');
});

panelTest('reviewer tracks exact source turn, cannot mutate a borrowed worktree and blocks stale continuation',async ({
  $,state,task,show,flush,check,click,get,input,wait,intercept,
})=>{
  const config={executor:'codex',model:'cx',mode:'read-only',role:'review',permission:'read-only',agent:'',
    codexSandbox:'read-only',codexApproval:'never',workspace:'auto',settingsRevision:1,schemaVersion:2};
  const reviewer={...task,batchId:'group',batchMemberId:'review',instanceId:'review-id',automation:config,
    model:'cx',mode:'read-only',workspaceKind:'worktree',workdir:'/tmp/bound',title:'Review',
    reviewTarget:{memberId:'writer',turn:2,dispatchId:'a',instanceId:'v1',version:'abc'}};
  const item={id:'review',title:'Review files',config,status:'completed',dependsOn:['writer'],prompt:'',
    instanceId:'review-id',dispatchId:task.dispatchId,reviewOf:'writer',reviewTurn:2};
  const group={batchId:'group',status:'running',title:'Check',createdMs:1,revision:1,totalTokens:10,tasks:[
    {id:'writer',title:'Design',dispatchId:'a',instanceId:'v1',prompt:'',dependsOn:[],status:'completed',config:{...config,mode:'write'}},item,
  ]};
  const writer={...task,instanceId:'v1',dispatchId:'a',batchId:'group',batchMemberId:'writer',nativeSessionId:'other',title:'Writer',
    workspaceKind:'worktree',workdir:reviewer.workdir,diffs:[{path:'main.ts',source:'git',kind:'added',patch:'+fix',additions:1,deletions:0}]};
  state.batch=group;state.batches=[group];state.tasks=[reviewer,writer];show();await flush();delete state.batch;
  click('.batch-text[data-id=review] [data-batch-action=view]');
  check($('.review-origin').textContent.includes('Design') && $('.review-origin').textContent.includes('第 2 轮') &&
    !$('#pane-inner [data-wt-act]') && !$('#pane-inner [data-fork]') && $('.hero-head .batch-access').innerText==='只读','unbound or mutable reviewer');
  click('[data-review-source]');
  check($('#tab-diff').classList.contains('active') && $('#diff-cards-host').textContent.includes('main.ts') &&
    $('#member-label').textContent.includes('Design'),'writer diff missing');
  click('#btn-member-back');click('.batch-text[data-id=review] [data-batch-action=view]');
  click('#tab-diff');
  check(!$('#pane-inner [data-wt-act]'),'borrowed diff offered merge');
  click('#tab-tasks');
  input('#composer-input','Is that still valid?');
  item.reviewStale=true;group.revision++;reviewer.revision++;reviewer.reviewStale=true;
  show();await flush();
  check(!$('[data-review-source]') && $('#composer-send').disabled && $('#composer-guard').textContent.includes('复审') && $('.diff-warning').textContent.includes('过期'),'stale review enabled');
  $('#composer-input').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',ctrlKey:true}));
  await flush();check(!get('continue_task').length,'stale review sent');
});

panelTest('queued follow-up cannot become a new dispatch or get a directory prompt',async ({
  $,state,task,show,flush,check,click,get,input,wait,intercept,
})=>{
  const config={executor:'opencode',model:'a/b',mode:'write',role:'develop',agent:'build',permission:'native',
    workspace:'worktree',settingsRevision:1,schemaVersion:2};
  const rec={...task,instanceId:'queued',executor:'opencode',batchId:'group',batchMemberId:'writer',
    automation:config,memberQueued:true,status:'pending',startedMs:null,endedMs:null,workspaceKind:'worktree'};
  const group={batchId:'group',title:'Check',createdMs:1,revision:1,totalTokens:0,status:'running',tasks:[
    {id:'writer',dispatchId:rec.dispatchId,instanceId:rec.instanceId,config,dependsOn:[],status:'queued',
      currentStep:'等待审查结束',prompt:'fix'},
  ]};
  state.batch=group;state.batches=[group];state.tasks=[rec];show();await flush();delete state.batch;
  click('.batch-text[data-id=writer] [data-batch-action=view]');
  check(!$('#pane-inner [data-confirm-exec]') && !$('#pane-inner [data-wt-act]') &&
    $('#composer-send').disabled && !$('#composer-stop').hidden && $('.review-origin').textContent.includes('等待审查结束'),'queued prompt leaked dispatch UI');
  intercept((name,args,ok)=>{if(name!=='cancel_task')return false;ok({status:'aborted'});return true;});
  click('#composer-stop');await wait(()=>get('cancel_task').length,'cancel');
  const cancel=get('cancel_task')[0];
  check(cancel.dispatch_id===rec.dispatchId && cancel.expected_instance_id===rec.instanceId && !get('open_supervisor').length,'wrong queued cancellation');
});

panelTest('historical member outside the current page is selected by exact identity and ignores late navigation',async ({
  $,state,task,show,flush,check,click,get,input,wait,intercept,send,
})=>{
  const config={executor:'codex',model:'cx',mode:'read-only',role:'review',permission:'read-only',workspace:'auto'};
  const group={batchId:'old',title:'Review',createdMs:3,status:'completed',revision:4,totalTokens:20,tasks:[
    {id:'old',title:'Past',config,prompt:'',instanceId:'old-instance',dispatchId:'old-task',dependsOn:[],status:'completed'},
  ]};
  state.batches=[group];state.tasks=[task];state.hasMore=true;show();await flush();
  check($('#btn-exec-collab').hidden,'history took permanent view');
  click('#btn-sessions');click('#session-batches');await flush();
  if(!$('.batch-card').open)click('.batch-card>summary');
  await wait(()=>$('[data-batch-action=view]'),'view historical member');
  let release;
  intercept((name,args,ok)=>{
    if(name!=='poll_state'||!args.member_focus)return false;
    release=()=>ok({...state,tasks:[task,{...task,batchId:'old',instanceId:'old-instance',
      dispatchId:'old-task',batchMemberId:'old',title:'Past record'}]});return true;
  });
  click('[data-batch-action=view]');await wait(()=>release,'load pinned member');
  const req=get('poll_state').find(r=>r.member_focus);
  check(req.history_limit===200 && req.focus_dispatch_id==='old-task' && $('#composer-dock').hidden,'paging failed');
  click('#btn-exec-opencode');release();await flush();
  check($('#exec-switch').dataset.active==='opencode' && $('#member-bar').hidden,'late response stole focus');
});

panelTest('a one-member follow-up opens its queued receipt without rerouting other member drafts',async ({
  $,state,task,show,flush,check,click,get,input,wait,intercept,
})=>{
  const config={executor:'codex',model:'cx',mode:'write',role:'develop',agent:'',permission:'native',
    workspace:'auto',codexSandbox:'inherit',codexApproval:'inherit',settingsRevision:1,schemaVersion:2};
  const a={...task,instanceId:'a1',dispatchId:'a1',nativeSessionId:'sa',batchId:'group',batchMemberId:'a',automation:config,
    effectiveSandbox:'workspace-write',effectiveApproval:'on-request'};
  const b={...a,instanceId:'b1',dispatchId:'b1',nativeSessionId:'sb',batchMemberId:'b',title:'B'};
  const item={id:'a',dispatchId:'a1',instanceId:'a1',title:'A',status:'completed',config,dependsOn:[],prompt:''};
  const group={batchId:'group',title:'Group',status:'running',revision:2,createdMs:1,totalTokens:2,tasks:[
    item,{...item,id:'b',dispatchId:'b1',instanceId:'b1',title:'B'},
  ]};
  state.batch=group;state.batches=[group];state.tasks=[a,b];show();await flush();delete state.batch;
  click('.batch-text[data-id=b] [data-batch-action=view]');
  input('#composer-input','keep this');
  click('#btn-member-switch');click('[data-member-index="0"]');
  check($('.hero-head .batch-access').textContent==='可编辑','missing native access');
  let queued;
  intercept((name,args,ok)=>{
    if(name!=='continue_task')return false;
    queued={...a,instanceId:'a2',dispatchId:args.dispatch_id,parentDispatchId:'a1',startedMs:null,endedMs:null,
      createdMs:500,revision:1,title:'queued turn',prompt:args.reply,memberQueued:true,status:'pending'};
    Object.assign(item,{instanceId:queued.instanceId,dispatchId:queued.dispatchId,status:'queued',currentStep:'等待审查释放工作树'});
    state.tasks.unshift(queued);
    group.revision++;
    ok({receipt:{dispatchId:queued.dispatchId,status:'pending'}});
    return true;
  });
  input('#composer-input','new A');click('#composer-send');
  await wait(()=>$('.hero-title')?.innerText==='queued turn','new queued turn');
  check($('#composer-send').disabled && $('#member-label').textContent.includes('A') &&
    !$('#pane-inner [data-confirm-exec]')&& !get('open_supervisor').length,'member detached from group');
  queued.status='running';queued.memberQueued=false;queued.revision++;item.status='running';group.revision++;
  show();await flush();
  check(!$('#composer-send').disabled && $('#composer-stop').dataset.stopId===queued.dispatchId,'queue remained paused');
  click('#btn-member-switch');click('[data-member-index="1"]');
  check($('#composer-input').value==='keep this','other draft was consumed');
});

panelTest('switching into the overview during upload fences the late receipt and keeps staged text',async ({
  $,state,task,show,flush,check,click,get,input,wait,intercept,
})=>{
  const config={executor:'codex',model:'cx',mode:'write',role:'develop',agent:'',permission:'native',
    workspace:'auto',settingsRevision:1,schemaVersion:2};
  const m={...task,batchId:'group',batchMemberId:'a',instanceId:'old',automation:config};
  const item={id:'a',dispatchId:'ID',instanceId:'old',title:'A',status:'completed',config,dependsOn:[],prompt:''};
  const group={batchId:'group',title:'Group',status:'running',revision:2,createdMs:1,totalTokens:2,tasks:[item]};
  state.batch=group;state.batches=[group];state.tasks=[m];show();await flush();delete state.batch;
  click('[data-batch-action=view]');
  let send;
  intercept((name,args,ok)=>{
    if(name!=='stage_attachment')return false;
    if(!send)send=()=>ok({upload_id:'00000000-0000-4000-b000-000000000000'});
    else ok({});
    return true;
  });
  input('#composer-input','do not send');
  const file=$('#composer-file');
  const dt=new DataTransfer();dt.items.add(new File([new Uint8Array(600*1024)],'test.txt'));
  file.files=dt.files;file.dispatchEvent(new Event('change'));
  click('#composer-send');await wait(()=>send,'staging');
  click('#btn-member-back');send();await flush();await flush();
  check($('#composer-dock').hidden && !get('continue_task').length && !get('open_supervisor').length,'late send');
  click('[data-batch-action=view]');
  check($('#composer-input').value==='do not send','draft missing');
});
panelTest('partial stop preserves independent member chat while a group stop blocks it',async ({$,state,show,task,click,flush,check,input,wait,get})=>{
 const config={executor:'codex',model:'cx',mode:'read-only',role:'plan',permission:'read-only',agent:'',codexSandbox:'read-only',codexApproval:'never',workspace:'auto',settingsRevision:1,schemaVersion:2};
 const b={batchId:'g',title:'Test',revision:5,createdMs:1,stopped:false,status:'aborted',totalTokens:5,tasks:[
  {id:'a',dispatchId:'old',instanceId:'v1',status:'aborted',title:'A',prompt:'',dependsOn:[],config,turnCount:2},
  {id:'b',dispatchId:'current',instanceId:'v2',status:'completed',title:'B',prompt:'',dependsOn:[],config,turnCount:1}]};
 state.tasks=b.tasks.map(x=>({...task,dispatchId:x.dispatchId,instanceId:x.instanceId,status:x.status,nativeSessionId:'session'+x.id,batchId:'g',batchMemberId:x.id,automation:config,mode:'read-only',title:x.title}));
 state.batches=[b];state.batch=b;show();await flush();delete state.batch;
 if(!$('.batch-text[data-id=b] [data-batch-action=view]')){if($('.batch-history')&&!$('.batch-history').open)click('.batch-history>summary');await flush();}
 if(!$('.batch-card').open)click('.batch-card>summary');
 await wait(()=>$('.batch-text[data-id=b] [data-batch-action=view]'),'view');
 click('.batch-text[data-id=b] [data-batch-action=view]');await flush();input('#composer-input','follow independent B');
 check(!$("#composer-send").disabled,"partial stop blocked B");
 b.stopped=true;b.revision++;show();await flush();
 check($("#composer-send").disabled && $("#composer-guard").textContent.includes("此组已停止"),"whole stop allowed B");
});

panelTest('a previous report is marked for refresh in the overview and its own chat',async ({
  $,state,task,show,flush,click,check,input,
})=>{
  const config={executor:'codex',model:'cx',mode:'read-only',role:'plan',permission:'read-only',agent:'',
    codexSandbox:'read-only',codexApproval:'never',workspace:'auto',settingsRevision:1,schemaVersion:2};
  const item={id:'report',dispatchId:'current',instanceId:'v2',status:'completed',title:'Report',
    prompt:'',dependsOn:[],config,turnCount:1,resultStale:true,result:'OLD PASS'};
  const b={batchId:'g',title:'Test',revision:5,createdMs:1,stopped:false,status:'completed',totalTokens:5,tasks:[item]};
  state.tasks=[{...task,dispatchId:item.dispatchId,instanceId:item.instanceId,status:item.status,
    nativeSessionId:'report',batchId:'g',batchMemberId:item.id,automation:config,mode:'read-only',title:item.title,resultStale:true}];
  state.batches=[b];state.batch=b;show();await flush();delete state.batch;
  check($('.batch-heading .badge').textContent==='待更新' && $('.batch-count').textContent==='0/1','expired report counted');
  click('.batch-text[data-id=report] summary');
  check(!$('.batch-card').innerText.includes('OLD PASS'),'old conclusion still visible in current summary');
  click('.batch-text[data-id=report] [data-batch-action=view]');await flush();
  input('#composer-input','refresh');
  check($('.diff-warning').innerText.includes('旧回复')&&!$('#composer-send').disabled,'cannot refresh report');
});

panelTest('group counts use decimal K, M and B, promote rounded units and retain exact totals on hover',async({
  $,state,show,flush,check,click,
})=>{
  const config={executor:'codex',model:'cx',effort:'high',role:'review',mode:'read-only',permission:'read-only',workspace:'auto'};
  const member={id:'a',title:'Inspect',dispatchId:'first',status:'running',prompt:'Check',dependsOn:[],config};
  const batch={batchId:'group',title:'Group',status:'running',revision:1,createdMs:1,tasks:[member]};
  state.batches=[batch];state.batch=batch;
  for(const [n,short] of [[999,'999'],[1000,'1K'],[14051,'14.1K'],[999949,'999.9K'],[999950,'1M'],
    [1234567,'1.23M'],[999994999,'999.99M'],[999995000,'1B'],[1234567890,'1.23B']]){
    member.tokens=batch.totalTokens=n;
    show();await flush();delete state.batch;
    const precise=n.toLocaleString('zh-CN')+' tokens';
    for(const label of [$('.batch-usage span'),$('.batch-meta span:last-child')]){
      check(label.innerText===short+' tokens' && label.title===precise,'wrong count for '+n);
    }
  }
  click('#tab-stats');
  for(const label of [$('.collab-row small:last-child'),$('.collab-summary')]){
    check(label.innerText.includes('1.23B tokens') && label.title==='1,234,567,890 tokens','inconsistent stats');
  }
});

panelTest('stale inherited worktree blocks resubmission and both merge buttons but keeps the discard preview',async ({
  $,state,task,show,flush,click,check,input,get,
})=>{
  const config={executor:'codex',model:'cx',mode:'write',role:'develop',permission:'native',agent:'',
    codexSandbox:'workspace-write',codexApproval:'on-request',workspace:'worktree',settingsRevision:1,schemaVersion:2};
  const item={id:'b',dispatchId:'b2',instanceId:'v2',status:'failed',title:'Build',
    prompt:'',dependsOn:['a'],codeFrom:'a',config,turnCount:2,resultStale:true,workspaceKind:'worktree'};
  const b={batchId:'g',title:'Test',revision:5,createdMs:1,stopped:false,status:'failed',totalTokens:5,tasks:[item]};
  state.tasks=[{...task,dispatchId:item.dispatchId,instanceId:item.instanceId,status:item.status,workspaceKind:'worktree',
    nativeSessionId:'old',batchId:'g',batchMemberId:item.id,automation:config,mode:'write',title:item.title,resultStale:true}];
  state.batches=[b];state.batch=b;show();await flush();delete state.batch;
  check(!$('[data-batch-action=retry]'),'offered unsafe retry');
  click('.batch-text[data-id=b] [data-batch-action=view]');await flush();
  input('#composer-input','continue');
  check($('#composer-send').disabled && $('#composer-guard').innerText.includes('重新派单'),'stale input enabled');
  check(!$('[data-fork]') || $('[data-fork]').disabled,'stale fork enabled');
  check($('[data-wt-act=preview]').disabled && !$('[data-wt-act=preview_discard]').disabled,'worktree controls');
  click('#tab-diff');await flush();
  check($('[data-wt-act=preview]').disabled && !get('apply_worktree').length,'diff merge enabled');
});
