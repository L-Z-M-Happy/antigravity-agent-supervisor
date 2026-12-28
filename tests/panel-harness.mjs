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
    if (method === 'ui/initialize') result({protocolVersion:params.protocolVersion,hostCapabilities:{message:{}},hostContext:{}});
    if (method === 'ui/notifications/initialized') {
      send({method:'ui/notifications/tool-input',params:{arguments:{conversation_id:'A',cwd:task.workdir}}});
      show();
    }
    if (method === 'com.google.antigravity/toggle-aux-pane') {
      calls.push({name:'openFile',...params});
      if (!onTool?.('openFile',params,result)) result({});
    }
    if (method === 'ui/message') {
      calls.push({name:'ui/message',...params});
      if (!onTool?.('ui/message',params,result)) result({});
    }
    if (method !== 'tools/call') return;
    const ok = data => result({structuredContent:data,content:[]});
    const fail = error => result({isError:true,structuredContent:{error},content:[]});
    const {name,arguments:args} = params;
    calls.push({...args,name});
    if (name === 'ui_handshake') ok({uiToken:'test-token',serverVersion});
    else if (!onTool?.(name,args,ok,fail)) {
      if (name === 'poll_state') ok(state);
      else ok(name === 'stream_task' ? {changed:false} : {});
    }
  });
  frame.srcdoc = html;
  await wait(() => $('#conv-bind-label')?.textContent === 'Title-A', 'initial snapshot');
  await scenario({$,check,click,wait,get,input,state,task,question,send,show,flush,intercept:fn => {onTool=fn;}});
}

export const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
export function panelTest(title, scenario, serverVersion = version, virtualTimeBudget = '--virtual-time-budget=6500') {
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
