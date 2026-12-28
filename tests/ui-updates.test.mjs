import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

// Real prebuilt panel, local mock host. No tooling, URLs or installers leave this document.
async function exercise(html, serverVersion, scenario) {
  const frame = document.querySelector('iframe');
  const $ = selector => frame.contentDocument.querySelector(selector);
  const check = (ok, message) => { if (!ok) throw Error(message); };
  const click = selector => {
    const node = $(selector);
    check(node && !node.disabled && !node.closest('[hidden]'), 'Unavailable control ' + selector);
    node.click();
  };
  const wait = async (predicate, message) => {
    for (let i = 0; i < 250; i++) {
      if (predicate()) return;
      await new Promise(resolve => setTimeout(resolve,10));
    }
    throw Error('Timeout ' + message);
  };
  const pause = ms => new Promise(r => setTimeout(r,ms));
  const send = data => frame.contentWindow.postMessage({jsonrpc:'2.0', ...data},'*');
  const calls = [];
  const links = [];
  const get = action => calls.filter(args => args.action === action);
  const rows = {
    codex: {component:'codex', current:'0.90.0', latest:'0.91.0', source:'Bun', checkedMs:10, available:true,
      releaseUrl:'https://github.com/openai/codex/releases/tag/rust-v0.91.0', notes:'<img src=x onerror=alert(1)> 更新内容'},
    opencode: {component:'opencode', current:'2.5.0', latest:'2.5.1', source:'独立安装', checkedMs:10, available:true,
      blocked:'有任务正在运行', releaseUrl:'https://github.com/unverified/source/releases/tag/v2.5.1', notes:'[下载](ignored)'},
    supervisor: {component:'supervisor', current:serverVersion, latest:'7.0.0', source:'GitHub', checkedMs:10, available:true,
      releaseUrl:'javascript:alert(1)'},
  };
  const snap = {autoCheck:true,prerelease:false,checking:false,installing:false,items:Object.values(rows),confirmation:'frozen'};
  const deferred = [];
  let defer = false;
  let fail = '';
  let handshake = false;
  window.addEventListener('message', ({source,data}) => {
    if (source !== frame.contentWindow) return;
    const {id,method,params} = data;
    const reply = result => send({id,result});
    const ok = value => reply({structuredContent:value, content:[]});
    if (method === 'ui/initialize') {
      reply({protocolVersion:params.protocolVersion,hostCapabilities:{openLinks:{}},hostContext:{}});
    } else if (method === 'ui/open-link') {
      links.push(params.url);
      reply({});
    } else if (method === 'tools/call') {
      const args = params.arguments;
      if(params.name === 'ui_handshake') {
        handshake = true;
        ok({serverVersion,uiToken:'test-token'});
      } else if (params.name === 'manage_updates') {
        calls.push({...args,handshake});
        if (defer) {
          deferred.push(result => ok(result));
        } else if (fail) {
          reply({isError:true,content:[],structuredContent:{error:fail}});
        } else {
          if (args.action === 'check') snap.checking = true;
          if (args.action === 'settings') {
            if (typeof args.auto_check === 'boolean') snap.autoCheck = args.auto_check;
            if (typeof args.prerelease === 'boolean') snap.prerelease = args.prerelease;
          }
          if (args.action === 'install') {
            snap.installing = true;
            rows.codex.phase = 'installing';
            rows.codex.message = '正在核验安装结果';
          }
          ok(snap);
        }
      } else ok({});
    }
  });
  frame.srcdoc = html;
  const open = async () => {
    click('#btn-updates');
    await wait(() => !$('#updates-all').disabled, 'dialog controls');
  };
  const api = {$,check,click,wait,pause,send,get,links,calls,rows,snap,open,frame,deferred,
    hold: value => {defer=value;}, error: value => {fail=value;}};
  await scenario(api);
  check(calls.every(c => c.handshake && c._ui_token==='test-token'), 'Missing authorization');
}

function panelTest(name, scenario, width = 320) {
  test(name,t=>{
    const browser = process.env.CHROME_BIN || ['google-chrome','chromium','chromium-browser']
      .find(name => spawnSync(name,['--version'],{timeout:5000}).status===0);
    if (!browser) return t.skip('Install Chrome or set CHROME_BIN');
    const dir = mkdtempSync(join(tmpdir(),'supervisor-update-panel-'));
    t.after(()=>rmSync(dir,{recursive:true,force:true}));
    const html = readFileSync(new URL('../ui/app.html',import.meta.url),'base64');
    const {version} = JSON.parse(readFileSync(new URL('../package.json',import.meta.url),'utf8'));
    const host = join(dir,'index.html');
    writeFileSync(host,'<!doctype html><meta charset="utf-8"><style>body{margin:0}iframe{border:0}</style><iframe width="'+width+
      '" height="640"></iframe><script>const html=new TextDecoder().decode(Uint8Array.from(atob("'+html+'"),c=>c.charCodeAt(0)));'+
      'const report=text=>document.body.dataset.report=encodeURIComponent(text);('+exercise+')(html,'+JSON.stringify(version)+
      ','+scenario+').then(()=>report("ok"),err=>report(err.stack||String(err)));</script>');
    const result=spawnSync(browser,['--headless','--user-data-dir='+join(dir,'profile'),'--no-first-run',
      '--disable-background-networking','--disable-sync','--disable-component-update','--disable-extensions','--disable-gpu',
      '--virtual-time-budget=20000','--dump-dom',pathToFileURL(host).href],
    {encoding:'utf8',timeout:30000,maxBuffer:4*1024*1024});
    assert.equal(result.status,0,result.stderr);
    assert.equal(decodeURIComponent(result.stdout.match(/data-report="([^"]*)"/)?.[1]||'No browser report'),'ok');
  });
}

panelTest('update badge, guarded links and settings work on a narrow panel without installing',async ({
  $,check,click,wait,pause,links,calls,get,snap,open,frame,
}) => {
  snap.checking=true;
  await wait(()=>calls.length===1,'startup');
  snap.checking=false;
  await wait(()=>get('status').length===2,'startup polling');
  check(!$('#updates-dot').hidden && calls.every(c=>c.action==='status'),'startup mutated data or missing badge');
  for (const width of [320,331,356,375,376,410,420,461,496,526,636,736,320]) {
    frame.width=width;
    await pause(10);
    for (const id of ['#cnt-codex','#cnt-opencode']) { $(id).hidden=false; $(id).textContent='99999'; }
    $('#running-pulse').hidden=false;
    check($('#btn-refresh').getBoundingClientRect().right<=width,'clipped topbar '+width);
  }
  await open();
  check($('#updates-auto').checked&&!$('#updates-prerelease').checked,'settings');
  check($('#updates-all').textContent.includes('2')&&$('[data-update="opencode"]').disabled,'busy item');
  check($('#updates-list').innerText.includes('有任务正在运行'),'busy reason');
  for (const sel of ['.topbar','#modal-updates','#updates-main','.modal-foot','#updates-list']) {
    const node=sel==='.modal-foot'?$('#modal-updates .modal-foot'):$(sel);
    check(node.scrollWidth<=node.clientWidth+1,'overflow '+sel);
  }
  check(!$('[data-update-component="opencode"] a[href]')&&!$('[data-update-component="supervisor"] a[href]'),'unsafe link');
  click('[data-update-component="codex"] summary');
  const notes=$('[data-update-component="codex"] .update-notes');
  check(!notes.querySelector('img')&&notes.innerText.includes('<img'),'release notes were treated as HTML');
  click('[data-update-component="codex"] a');
  await wait(()=>links.length===1,'link');
  check(links[0]==='https://github.com/openai/codex/releases/tag/rust-v0.91.0','wrong URL');
  click('#updates-auto');
  await wait(()=>!$('#updates-auto').checked&&!$('#updates-auto').disabled,'disable startup');
  click('#updates-prerelease');
  await wait(()=>$('#updates-prerelease').checked&&!$('#updates-auto').disabled,'enable prerelease');
  check(get('settings')[0].auto_check===false&&get('settings')[1].prerelease===true,'settings calls');
  click('#updates-check');
  await wait(()=>snap.checking&&$('#updates-check').disabled,'check');
  snap.checking=false;
  await wait(()=>!$('#updates-all').disabled,'check done');
  click('#updates-close');
  const count=calls.length;
  await pause(6500);
  check(!get('install').length&&calls.length===count,'Unexpected install or idle polling');
});

panelTest('updates need explicit version confirmation and send only eligible components once, supervisor last',async ({
  $,check,click,wait,get,snap,rows,open,
})=>{
  await wait(()=>get('status').length>0,'startup');
  await open();
  click('[data-update="codex"]');
  check($('#updates-review').innerText.includes('0.90.0 → 0.91.0')&&!$('#updates-review').innerText.includes('OpenCode'),'single target');
  click('#updates-back');
  await wait(()=>!$('#updates-all').disabled,'cancel confirmation');
  click('#updates-all');
  check(!get('install').length,'auto-installed');
  const review=$('#updates-targets').innerText;
  check(review.includes('Agent 监管器')&&review.includes('Codex CLI')&&!review.includes('OpenCode'),'bad batch');
  click('#updates-confirm');
  $('#updates-confirm').click();
  await wait(()=>$('#updates-list').innerText.includes('正在核验安装结果'),'installation');
  const req=get('install')[0];
  check(req.components.join()==='codex,supervisor'&&req.confirmation==='frozen','wrong install payload');
  check(!req.command&&!req.url&&!req.path&&$('#updates-all').disabled&&$('#updates-check').disabled,'unexpected install arguments');
  snap.installing=false;
  for(const row of snap.items){row.current=row.latest;row.available=false;row.phase='success';delete row.message;delete row.blocked;}
  await wait(()=>$('#updates-list').innerText.includes('更新成功')&&$('#updates-dot').hidden,'successful installation');
  check(get('install').length===1&&!$('#updates-auto').disabled,'duplicate install or controls stuck');
},390);

panelTest('update management rejects stale state, dismisses confirmations and never replays a failed install',async ({
  $,check,click,wait,get,send,pause,snap,open,deferred,hold,error,
})=>{
  hold(true);
  await wait(()=>deferred.length===1,'stale startup');
  hold(false);
  await open();
  deferred[0]({...snap,confirmation:'stale',message:'stale',items:[]});
  await pause(30);
  check(!$('#updates-status').innerText.includes('stale'),'stale response replaced current status');
  click('[data-update="codex"]');
  send({method:'ui/notifications/host-context-changed',params:{conversationId:'other',cwd:'/other'}});
  await wait(()=>!$('#modal-updates').open,'scope switch');
  $('#updates-confirm').click();
  await pause(20);
  check(!get('install').length,'old confirmation remained live');
  await open();
  click('[data-update="codex"]');
  error('侧边栏面板内触发 <b>失效</b>');
  click('#updates-confirm');
  await wait(()=>!$('#updates-feedback').hidden,'install failure');
  check(get('install').length===1&&get('install')[0].confirmation==='frozen'&&get('install')[0].components.join()==='codex','install replay');
  check(!$('#updates-feedback b')&&$('#updates-feedback').textContent.includes('<b>')&&$('#updates-all').disabled,'unsafe failure');
  check($('#updates-feedback').innerText.includes('安装状态未确认'),'missing recovery guidance');
  error('');
  click('#updates-check');
  await wait(()=>snap.checking,'manual retry');
  const count=get('status').length;
  send({id:'stop',method:'ui/resource-teardown',params:{}});
  await pause(1600);
  check(get('status').length===count&&get('install').length===1,'poll or install after teardown');
});

panelTest('unknown versions are distinct from missing CLIs, and a failed install requires a fresh check',async ({
  $,check,click,wait,get,rows,snap,open,pause,
})=>{
  Object.assign(rows.opencode,{current:null,source:'Homebrew',available:false,blocked:'请使用原安装工具更新。'});
  await wait(()=>get('status').length>0,'startup');
  await open();
  const card=()=>$('[data-update-component="opencode"]').innerText;
  check(card().includes('已安装，版本未核实')&&!card().includes('未安装'),'wrong installation status');
  click('[data-update="codex"]');
  click('#updates-confirm');
  await wait(()=>snap.installing,'installation');
  click('#updates-close');
  Object.assign(rows.codex,{phase:'failed',message:'安装文件被占用。'});
  Object.assign(rows.opencode,{source:'未安装',blocked:'未找到可执行文件。'});
  snap.installing=false;
  await pause(1500);
  await open();
  check(card().includes('未安装')&&!card().includes('已安装，版本未核实'),'missing CLI status');
  const text=$('[data-update-component="codex"]').innerText;
  check(text.includes('安装文件被占用')&&text.includes('请先检查更新')&&$('[data-update="codex"]').disabled,'failed reason or retry guard');
  check(get('install').length===1,'dialog close replayed installation');
});


panelTest('hidden panels stop polling and old or malformed version targets never enter confirmation',async ({
  $,check,click,send,get,rows,snap,frame,wait,pause,open,
})=>{
  rows.supervisor.latest='0.0.1';
  rows.opencode.latest='2.6.0 / extra text';
  delete rows.opencode.blocked;
  await wait(()=>get('status').length>0,'startup');
  await open();
  check($('#updates-all').textContent.includes('(1)'),'unsafe targets');
  click('#updates-all');
  check(!$('#updates-review').innerText.includes('OpenCode')&&!$('#updates-review').innerText.includes('监管器'),'invalid target reviewed');
  const doc=frame.contentDocument;
  const hidden=value=>{
    Object.defineProperty(doc,'hidden',{configurable:true,value});
    doc.dispatchEvent(new Event('visibilitychange'));
  };
  hidden(true);
  $('#updates-confirm').click();
  hidden(false);
  await wait(()=>!$('#updates-all').disabled,'resume');
  check(!get('install').length&&$('#updates-review').hidden,'resumed old confirmation');
  click('#updates-check');
  await wait(()=>snap.checking,'checking');
  hidden(true);
  const calls=get('status').length;
  await pause(1600);
  check(get('status').length===calls,'background poll');
  snap.checking=false;
  hidden(false);
  await wait(()=>get('status').length>calls&&!$('#updates-all').disabled,'visible refresh');
  check(!get('install').length,'installation after visibility');
});

panelTest('one rate-limit notice keeps installed versions and stale releases separate, with an independent manual cooldown',async ({
  $,check,click,wait,get,rows,snap,pause,
})=>{
  const retry = Date.now()+15*60_000;
  const deadline = new Date(retry).toLocaleTimeString('zh-CN',{hour12:false});
  snap.githubRetryAtMs = retry;
  snap.retryAtMs = Date.now()+1200;
  for(const row of snap.items) {
    delete row.blocked;
    Object.assign(row,{stale:true,retryAtMs:retry,checkedMs:Date.now()-60000});
  }
  Object.assign(rows.codex,{current:'0.91.0',message:'上次更新已完成。',available:false});
  Object.assign(rows.supervisor,{checkedMs:undefined,latest:null,available:false});
  await wait(()=>get('status').length>0,'startup');
  click('#btn-updates');
  await wait(()=>!$('#updates-limit').hidden,'limit shown');
  const text=$('#updates-main').innerText;
  check(text.includes(deadline) && text.split('GitHub 暂时限制').length===2,'missing local time or repeated limit');
  check(text.includes('上次更新已完成') && text.includes('上次查到 2.5.1') && text.includes('待核实'),'installed and cached versions not preserved');
  check(!/已是最新|无需更新|检查失败|有新版本/.test(text) && !$('.update-reason.error'),'misleading verification status');
  check($('#updates-dot').hidden && $('#updates-all').disabled && $('[data-update="opencode"]').disabled,'stale install allowed');
  check($('[data-update-component="codex"] a[href]'),'valid cached release link unavailable');
  check($('#updates-check').disabled && $('#updates-check').textContent.includes('秒后重试'),'missing cooldown');
  check($('#modal-updates .modal-foot').scrollWidth<=$('#modal-updates .modal-foot').clientWidth+1,'overflow');
  await pause(1500);
  check(!$('#updates-check').disabled && $('#updates-check').textContent==='检查更新','local cooldown did not end');
  check(!get('check').length && !get('install').length,'automatic request during cooldown');
  click('#updates-check');
  await wait(()=>get('check').length===1,'manual recheck available before API reset');
});

panelTest('GitHub API cooldown does not mask independently verified releases, and offline history is read-only',async ({
  $,check,click,wait,get,rows,snap,open,
})=>{
  snap.githubRetryAtMs=Date.now()+60_000;
  rows.codex.warning='已通过 npm 核实版本。';
  delete rows.opencode.blocked;
  await wait(()=>get('status').length>0,'startup');
  await open();
  check($('#updates-limit').hidden && !$('#updates-check').disabled,'API-only cooldown blocks working sources');
  check($('#updates-all').textContent.includes('(3)') && $('#updates-list').innerText.includes('通过 npm 核实'),'verified updates missing');
  Object.assign(rows.opencode,{stale:true,error:'暂时离线，无法查询。'});
  click('#updates-close');
  await open();
  await wait(()=>$('#updates-list').innerText.includes('暂时离线'),'offline result');
  check($('#updates-limit').hidden && $('[data-update="opencode"]').disabled,'offline history accepted for install');
  check($('#updates-all').textContent.includes('(2)'),'wrong batch count');
  click('#updates-all');
  check(!$('#updates-targets').innerText.includes('OpenCode') && !get('install').length,'cached offline version entered batch');
},390);

panelTest('a stable tag under GitHub throttling stays visible and linkable, never installable with cached metadata',async ({
  $,check,click,wait,get,rows,snap,links,open,
})=>{
  const retry=Date.now()+10*60_000;
  snap.githubRetryAtMs=retry;
  Object.assign(rows.supervisor,{manualVersion:'8.0.0',retryAtMs:retry,stale:true,
    notes:'cached release 7.0.0',releaseUrl:'https://example.invalid/old'});
  await wait(()=>get('status').length>0,'startup');
  await open();
  const card=$('[data-update-component="supervisor"]');
  const link=card.querySelector('a');
  const url='https://github.com/L-Z-M-Happy/antigravity-agent-supervisor/releases/tag/v8.0.0';
  check(card.innerText.includes(rows.supervisor.current+' → 8.0.0') && card.innerText.includes('手动下载'),'missing manual version');
  check(card.innerText.includes('SHA256SUMS') && !card.innerText.includes('7.0.0') && card.querySelector('details').hidden,'cache mixed with unverified tag');
  check($('#updates-limit').innerText.includes(new Date(retry).toLocaleTimeString('zh-CN',{hour12:false})),'no retry time');
  check(link.href===url && link.offsetWidth>0 && link.rel.includes('noopener'),'unexpected manual link');
  check(card.scrollWidth<=card.clientWidth+1,'narrow card overflow');
  click('[data-update-component="supervisor"] a');
  await wait(()=>links.length===1,'manual link');
  check(links[0]===url && !get('install').length,'manual link attempted install or left official repository');
  check(card.querySelector('button').disabled && card.querySelector('button').hidden,'supervisor update enabled');
  check($('#updates-all').textContent.includes('(1)') && !$('[data-update="codex"]').disabled,'independent update blocked');
  click('#updates-all');
  check(!$('#updates-targets').innerText.includes('监管器'),'limited component selectable');
  click('#updates-confirm');
  await wait(()=>get('install').length===1,'independent update');
  check(get('install')[0].components.join()==='codex','unverified release included in batch');
});

panelTest('a manual download never trusts malformed tags and reverts to ordinary release notes after recheck',async ({
  $,check,click,wait,get,rows,snap,links,open,
})=>{
  snap.githubRetryAtMs=Date.now()+90_000;
  const prefix='https://github.com/L-Z-M-Happy/antigravity-agent-supervisor/releases/';
  Object.assign(rows.supervisor,{latest:null,available:false,retryAtMs:snap.githubRetryAtMs,stale:true});
  await wait(()=>get('status').length>0,'startup');
  for(const value of [undefined,'8.0.0/../other','8.0.0-rc.1','0.0.1','8.0.0\n']){
    rows.supervisor.manualVersion=value;
    await open();
    const link=$('[data-update-component="supervisor"] a');
    check(link.href===prefix+'latest' && link.offsetWidth>0,'invalid or missing target escaped latest release');
    check(!$('[data-update-component="supervisor"] .update-version').innerText.includes('→'),'invalid version displayed');
    click('#updates-close');
  }
  Object.assign(rows.supervisor,{manualVersion:'8.0.0',retryAtMs:undefined,blocked:'该版本没有附带可核验的安装包。'});
  snap.githubRetryAtMs=undefined;
  await open();
  check($('[data-update-component="supervisor"] a').href===prefix+'tag/v8.0.0','missing fallback for unavailable metadata');
  check($('#updates-limit').hidden && $('[data-update="supervisor"]').disabled,'non-limit error misreported');
  check(!$('#updates-list').innerText.includes('暂无法核验安装包') && $('#updates-list').innerText.includes('SHA256SUMS'),'duplicate manual guidance');
  click('#updates-close');
  Object.assign(rows.supervisor,{manualVersion:undefined,latest:'8.0.0',available:true,stale:false,blocked:undefined,
    notes:'verified notes',releaseUrl:prefix+'tag/v8.0.0'});
  await open();
  check(!$('[data-update="supervisor"]').disabled,'verified update unavailable');
  click('[data-update-component="supervisor"] summary');
  check($('[data-update-component="supervisor"] details').innerText.includes('verified notes'),'notes not restored');
  click('[data-update-component="supervisor"] details a');
  await wait(()=>links.length===1,'verified link');
  check(links[0]===prefix+'tag/v8.0.0' && !get('install').length,'download action became install');
});

panelTest('specific restoration advice, cleanup status and unsupported CLI migrations take precedence over generic prompts',async ({
  $,check,click,wait,get,rows,open,
})=>{
  Object.assign(rows.opencode,{current:'1.2.3',manualOnly:true,blocked:'请手动迁移至 OpenCode 2.x。'});
  Object.assign(rows.supervisor,{phase:'failed',recovery:true,stale:true,available:false,
    message:'未能恢复旧版，请从备份目录恢复。',error:'通用错误'});
  await wait(()=>get('status').length>0,'startup');
  await open();
  const card=component=>$('[data-update-component="'+component+'"]');
  check(card('opencode').innerText.includes('需手动迁移') && !/无需更新|已是最新/.test(card('opencode').innerText),'legacy CLI status');
  check(card('opencode').querySelector('button').hidden && $('#updates-all').innerText.includes('(1)'),'legacy CLI entered install');
  check(card('supervisor').innerText.includes('从备份目录恢复') &&
    !/请先检查更新|通用错误|上次查到/.test(card('supervisor').innerText),'specific restoration advice lost');
  click('#updates-close');
  Object.assign(rows.supervisor,{phase:'success',recovery:false,stale:false,available:false,error:undefined,
    message:'已安装 7.0.0，请重新打开面板。旧文件未清理。'});
  await open();
  const text=card('supervisor').innerText;
  check(text.includes('旧文件未清理') && text.split('请重新打开面板').length===2,'cleanup warning or success message lost');
  check(text.includes(rows.supervisor.current+' → 7.0.0'),'success implies the old version is still current');
  check(card('supervisor').querySelector('button').hidden && !get('install').length,'success still offers install');
  click('#updates-close');
  Object.assign(rows.codex,{available:false,current:rows.codex.latest});
  Object.assign(rows.supervisor,{current:rows.supervisor.latest,phase:undefined,message:undefined});
  click('#btn-updates');
  await wait(()=>$('#updates-status').innerText.includes('需手动处理'),'manual migration missing from summary');
  check($('#updates-all').disabled && !card('supervisor').innerText.includes('→'),'reloaded version or disabled controls incorrect');
});
