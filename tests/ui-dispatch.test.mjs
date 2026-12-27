import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

// Browser tests run the actual built panel; all tools end at this fake iframe host.
async function exercise(html, scenario, serverVersion) {
  const frame = document.querySelector('iframe');
  const $ = (sel) => frame.contentDocument.querySelector(sel);
  const check = (condition, text) => { if (!condition) throw Error(text); };
  const wait = async (predicate, text, attempts = 250) => {
    for (let i = 0; i < attempts; i++) {
      if (predicate()) return;
      await new Promise(r => setTimeout(r, 10));
    }
    throw Error('Timeout ' + text);
  };
  const click = sel => {
    const el = $(sel);
    check(el && !el.disabled, 'Unavailable ' + sel);
    el.click();
  };
  const send = msg => frame.contentWindow.postMessage({jsonrpc:'2.0', ...msg}, '*');
  const input = (sel, text) => {
    $(sel).value = text;
    $(sel).dispatchEvent(new Event('input', { bubbles:true }));
  };
  const calls = [];
  const get = name => calls.filter(c => c.name === name);
  const settings = {
    executor:'codex', workspaceMode:'auto', codexPolicy:'inherit', codexModel:'', codexEffort:'',
    codexSpeed:'inherit', codexSandbox:'workspace-write', codexApproval:'never', opencodePolicy:'inherit',
    opencodeModel:'', opencodeVariant:'', opencodeAgent:'build', updatedMs:1, conversationId:'A',
  };
  const task = {
    dispatchId:'ID', title:'Example task', nativeSessionId:'session', executor:'codex',
    mode:'write', status:'completed', events:[], planSteps:[], diffs:[], model:'', effort:'', error:'',
    prompt:'Sample', finalMessage:'Completed', conversationId:'A', sourceCwd:'/repo/pkg', workdir:'/repo/pkg',
    workspaceKind:'in-place', compactingState:'idle', createdMs:100, startedMs:100, endedMs:110, updatedMs:110, revision:1,
    codexSandbox:'workspace-write', codexApproval:'never',
  };
  const state = {
    conversationId:'A', activeCwd:task.workdir, conversationTitle:'Title-A', changed:true,
    tasks:[], pendingQuestions:[], focusDispatchId:task.dispatchId, globalDefaults:settings, settings,
    executors:{codex:{available:true},opencode:{available:true}},codexModels:[],opencodeModels:[],
    opencodeCapabilities:{agents:[],commands:[{name:'review'}],skills:[],mcps:[],plugins:[]},
  };
  const show = () => send({method:'ui/notifications/tool-result',params:{structuredContent:state}});
  const question = (id, extras) => ({
    questionId:id,dispatchId:'ID',conversationId:'A',status:'open',executor:task.executor,
    kind:'form',title:'Form',prompt:'Details',options:[],...extras,
  });
  let onTool;
  let ping = 0, pong;
  const flush = async () => {
    const id = 'ping-' + ++ping;
    send({method:'ping',id});
    await wait(() => pong === id, id);
  };
  window.addEventListener('message', e => {
    if (e.source !== frame.contentWindow) return;
    const {id,method,params} = e.data;
    if (!method) { pong = id; return; }
    const result = value => send({id,result:value});
    if (method === 'ui/initialize') result({protocolVersion:params.protocolVersion,hostCapabilities:{},hostContext:{}});
    if (method === 'ui/notifications/initialized') {
      send({method:'ui/notifications/tool-input',params:{arguments:{conversation_id:'A',cwd:task.workdir}}});
      show();
    }
    if (method === 'com.google.antigravity/toggle-aux-pane') {
      calls.push({name:'openFile',...params});
      result({});
    }
    if (method !== 'tools/call') return;
    const ok = data => result({structuredContent:data,content:[]});
    const fail = error => result({isError:true,structuredContent:{error},content:[]});
    const {name,arguments:args} = params;
    calls.push({name,...args});
    if (name === 'ui_handshake') ok({uiToken:'test-token',serverVersion});
    else if (name === 'poll_state') ok(state);
    else if (!onTool?.(name,args,ok,fail)) ok(name === 'stream_task' ? {changed:false} : {});
  });
  frame.srcdoc = html;
  await wait(() => $('#conv-bind-label')?.textContent === 'Title-A', 'initial snapshot');
  await scenario({$,check,click,wait,get,input,state,task,question,send,show,flush,intercept:fn => {onTool=fn;}});
}

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
function panelTest(title, scenario, serverVersion = version, virtualTimeBudget = '--virtual-time-budget=6500') {
  test(title, t => {
    const browser = process.env.CHROME_BIN || ['google-chrome','chromium','chromium-browser']
      .find(name => spawnSync(name,['--version'],{timeout:5000}).status === 0);
    if (!browser) return t.skip('Install Chrome or set CHROME_BIN');
    const dir = mkdtempSync(join(tmpdir(), 'supervisor-panel-'));
    t.after(() => rmSync(dir,{recursive:true,force:true}));
    const app = readFileSync(new URL('../ui/app.html',import.meta.url),'base64');
    const file = join(dir,'index.html');
    writeFileSync(file, `<!doctype html><meta charset="utf-8"><iframe width="410" height="740"></iframe><script>
      const report=text=>document.documentElement.dataset.report=encodeURIComponent(text);
      const html=new TextDecoder().decode(Uint8Array.from(atob('${app}'), c=>c.charCodeAt(0)));
      (${exercise})(html,${scenario},${JSON.stringify(serverVersion)}).then(()=>report('ok'),err=>report(err.stack||String(err)));
    </script>`);
    const run = spawnSync(browser, [
      '--headless','--user-data-dir='+join(dir,'profile'),'--no-first-run','--disable-background-networking',
      '--disable-sync','--disable-component-update','--disable-extensions','--disable-gpu',
      virtualTimeBudget,'--dump-dom',pathToFileURL(file).href,
    ],{encoding:'utf8',timeout:30000,maxBuffer:4*1024*1024});
    if (run.error) throw run.error;
    assert.equal(run.status,0,run.stderr);
    const result = run.stdout.match(/data-report="([^"]*)"/)?.[1];
    assert.equal(decodeURIComponent(result || 'No browser report'),'ok');
  });
}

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
  await wait(() => get('save_settings').length === 3 && !$('#composer-send').disabled, 'three failed saves');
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
    release = () => ok({settings:{...state.settings,updatedMs:55}});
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
    } else ok({messageId:'message-105',files:['one.ts','two.ts'],message:'staged'});
    return true;
  });
  click('#tab-diff');
  const commit='[data-oc-act="revert_commit"]';
  check($(commit).disabled,'unpreviewed commit');
  click('[data-oc-act="revert_stage"]');
  await wait(()=>!$(commit).disabled,'stage');
  check(['message-105','one.ts','two.ts'].every(s=>$('#pane-inner').textContent.includes(s)),'missing scope');
  click(commit);
  await flush();
  check(get('run_opencode_action').length===1,'single click committed');
  click(commit);
  await wait(()=>get('run_opencode_action').length===2,'commit');
  check(get('run_opencode_action')[1].expected_message_id==='message-105','missing staged ID');
  await wait(()=>!$('[data-oc-act="revert_stage"]').disabled,'commit completion');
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
