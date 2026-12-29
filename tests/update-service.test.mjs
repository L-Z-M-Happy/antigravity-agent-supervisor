import { test,after } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Readable } from 'node:stream';
import { EventEmitter } from 'node:events';
import https from 'node:https';
import { setTimeout as delay } from 'node:timers/promises';
import { buildSync } from 'esbuild';

const source = fileURLToPath(new URL('../',import.meta.url));
const current = JSON.parse(fs.readFileSync(path.join(source,'package.json'))).version;
const next = '99.4.0';
const releases = 'https://github.com/L-Z-M-Happy/antigravity-agent-supervisor/releases/';
const temp = fs.mkdtempSync(path.join(os.tmpdir(),'supervisor-updates-'));
after(()=>fs.rmSync(temp,{recursive:true,force:true}));
const file = path.join(temp,'test.mjs');
buildSync({stdin:{resolveDir:path.join(source,'src'),contents:`
  export * from './update-service.ts';
  export * from './update-version.ts';
  export * from './update-releases.ts';
  export * from './coordinator.ts';
  export * from './store.ts';
  export * from './ownership.ts';`},
  bundle:true,format:'esm',platform:'node',target:'node22',outfile:file});
const {validVersion,compareVersions,latestRelease,downloadSupervisor,SupervisorCoordinator,SupervisorStore,
  UpdateService,birth}=await import(pathToFileURL(file));

function response(data,statusCode=200,headers={}) {
  const stream=Readable.from([Buffer.isBuffer(data)?data:Buffer.from(JSON.stringify(data))]);
  return Object.assign(stream,{statusCode,headers});
}
function mockGitHub(t,fn) {
  const requests=[];
  t.mock.method(https,'get',(url,opts,cb)=>{
    const request=new EventEmitter();
    requests.push(url.href);
    assert.equal(url.protocol,'https:');
    assert.equal(opts.rejectUnauthorized,true);
    assert.deepEqual(Object.keys(opts.headers).sort(),['Accept','User-Agent']);
    void Promise.resolve().then(()=>fn(url)).then(cb,e=>request.emit('error',e));
    return request;
  });
  return requests;
}
const release=(tag,assets=[])=>({draft:false,prerelease:false,tag_name:tag,assets,
  body:'Example release',html_url:'https://invalid.example'});
const metadata=(url,assets=[])=>{
  if (url.hostname==='registry.npmjs.org') {
    const name=decodeURIComponent(url.pathname.slice(1,-7));
    return response({name,version:name==='@opencode/cli'?'2.6.7':next});
  }
  if (url.hostname==='github.com') return response({},302,{location:releases+'tag/v'+next});
  return response(release((url.pathname.includes('openai')?'rust-v':'v')+next,assets));
};
function setup(t) {
  const home=fs.mkdtempSync(path.join(temp,'host-'));
  const original={...process.env};
  for(const k of ['PLUGIN_DATA','AGENT_SUPERVISOR_DATA_DIR']) delete process.env[k];
  Object.assign(process.env,{HOME:home,USERPROFILE:home,PATH:home,
    AGENT_SUPERVISOR_CODEX_PATH:process.execPath, AGENT_SUPERVISOR_OPENCODE_PATH:process.execPath,
    AGENT_SUPERVISOR_CONVERSATION_DB:path.join(home,'no-host.db')});
  const root=path.join(home,'.gemini/config/plugins/agent-supervisor');
  fs.mkdirSync(path.join(root,'dist'),{recursive:true});
  fs.writeFileSync(path.join(root,'dist/server.mjs'),'test');
  for(const f of ['plugin.json','package.json']) fs.copyFileSync(path.join(source,f),path.join(root,f));
  const services=[];
  const open=()=>{
    const store=new SupervisorStore(path.join(home,'data'));
    const c=new SupervisorCoordinator(store);
    const service=new UpdateService(c,root);
    const status=()=>service.handle({action:'status'});
    const idle=async()=>{await service.task;return status()};
    services.push({service,c,store});
    return {service,c,store,root,home,status,idle};
  };
  t.after(async()=>{
    for(const {service,c,store} of services){await service.close();await c.shutdown();store.close();}
    for(const k in process.env)if(!(k in original))delete process.env[k];
    Object.assign(process.env,original);
  });
  return {...open(),open};
}
test('release comparison is numeric, strict, and handles prerelease precedence',()=>{
  for (const value of ['1.0','v1.2.3','01.1.1','1.0.0-beta.03','1.0.0\n','1.0.0+local','latest','1.2.3/4','1.0.1 ']) {
    assert.equal(validVersion(value),false);
    assert.throws(()=>compareVersions(value,'1.0.0'));
  }
  for(const [a,b] of [['1.12.0','1.9.2'],['1.0.0','1.0.0-alpha'],['1.0.0-beta.11','1.0.0-beta.2'],
    ['1.0.0-rc','1.0.0-1'],['2.0.0-alpha.1','2.0.0-alpha']]) {
    assert.ok(compareVersions(a,b)>0);
    assert.ok(compareVersions(b,a)<0);
    assert.equal(compareVersions(a,a),0);
  }
});

test('startup is shared for 30 minutes, manual refresh bypasses cache, settings survive new windows',async t=>{
  const {service,open,store,idle}=setup(t);
  const second=open();
  const urls=mockGitHub(t,async url=>metadata(url));
  service.start();
  second.service.start();
  const initial=await idle();
  assert.equal(urls.length,4);
  assert.ok(initial.items.every(x=>x.latest===(x.component==='opencode'?'2.6.7':next)));
  assert.equal(initial.items[0].current,null);
  assert.equal(initial.items[0].source,'未知来源');
  assert.match(initial.items[2].blocked,/安装包/);
  assert.equal(initial.items[2].manualVersion,next);
  assert.equal(initial.items[2].available,false);
  second.service.start();
  assert.equal(urls.length,4);
  const cached=store.getKV('updates.stable').value;
  cached.codex.checkedMs-=1_800_001;
  store.setKV('updates.stable',cached);
  second.service.start();
  await second.idle();
  assert.equal(urls.length,5);
  await service.handle({action:'check'});
  await idle();
  assert.equal(urls.length,9);
  await service.handle({action:'settings',auto_check:false});
  const third=open();
  store.setKV('updates.stable',null);
  third.service.start();
  assert.equal((await third.status()).autoCheck,false);
  assert.equal(urls.length,9);
  assert.equal(urls.filter(u=>u.startsWith('https://api.github.com/repos/')).length,2);
  assert.equal(urls.filter(u=>u.startsWith('https://registry.npmjs.org/')).length,5);
});

test('preview channel excludes drafts, normalizes Codex tags and ignores external release links',async t=>{
  const {service,idle}=setup(t);
  mockGitHub(t,url=>{
    if (!url.search) return metadata(url);
    const prefix=url.pathname.includes('openai')?'rust-v':'v';
    return response([{...release(prefix+'999.0.0'),draft:true}, {...release(prefix+'101.0.0-beta.1'),prerelease:true},
      {...release(prefix+'101.0.0-beta.10'),prerelease:true},release(prefix+'4.x')]);
  });
  service.start();
  assert.equal((await idle()).items[0].latest,next);
  await service.handle({action:'settings',prerelease:true});
  const items=(await idle()).items;
  assert.ok(items.every(x=>x.latest==='101.0.0-beta.10'));
  assert.equal(items[0].releaseUrl,'https://github.com/openai/codex/releases/tag/rust-v101.0.0-beta.10');
});

test('a failed network check never becomes an install target and a retry clears the error',async t=>{
  const {service,idle}=setup(t);
  let pass=false;
  mockGitHub(t,url=>{
    if(pass) return metadata(url);
    if (url.pathname.includes('openai')) throw Error('private network detail');
    if (url.pathname.includes('opencode')) return response({},503);
    return response(release('v1.3.0-alpha'));
  });
  service.start();
  const failure=await idle();
  assert.ok(failure.items.every(i=>i.error&&!i.available));
  assert.doesNotMatch(JSON.stringify(failure),/private network detail/);
  assert.equal(failure.confirmation,undefined);
  pass=true;
  await service.handle({action:'check'});
  assert.ok((await idle()).items.every(i=>!i.error));
});

test('download destinations, tags and metadata sizes are bounded',async t=>{
  const controller=new AbortController();
  const paths=mockGitHub(t,url=>{
    if (url.hostname==='github.com') return response({},302,{location:'https://not-a-release-host.invalid/file'});
    if (url.pathname.includes('opencode')) return response({},200,{'content-length':10*1024*1024});
    return response(release('some-v1.2.3'));
  });
  const pkg={version:'2.0.0',tag:'v2.0.0',asset:{size:100,name:'antigravity-agent-supervisor.tar.gz'}};
  await assert.rejects(downloadSupervisor(pkg,controller.signal),/地址/);
  assert.equal(paths.length,1);
  await assert.rejects(downloadSupervisor({...pkg,tag:'v3.0.0'},controller.signal));
  assert.equal(paths.length,1);
  await assert.rejects(latestRelease('codex',false,controller.signal),/版本/);
  await assert.rejects(latestRelease('opencode',false,controller.signal),/大小限制/);
});

function selfUpdateFixture(t) {
  const systemPath=process.env.PATH;
  const tar=systemPath.split(path.delimiter).map(d=>path.join(d,'tar')).find(f=>fs.existsSync(f));
  const {root,home,service,open,store,idle}=setup(t);
  const other=open();
  const prefix='antigravity-agent-supervisor';
  const stage=path.join(home,prefix);
  fs.mkdirSync(stage);
  for(const f of ['plugin.json','package.json','scripts','rules','mcp_config.json','hooks.json','assets','ui','dist','sidecars','skills','LICENSE']) {
    fs.cpSync(path.join(source,f),path.join(stage,f),{recursive:true});
  }
  for(const f of ['plugin.json','package.json','dist/server.mjs','dist/notifier.mjs','ui/app.html']) {
    const file=path.join(stage,f);
    fs.writeFileSync(file,fs.readFileSync(file,'utf8').replaceAll(current,next));
  }
  const bytes=execFileSync(tar,['-czf','-',prefix],{cwd:home,env:{PATH:systemPath,HOME:home},maxBuffer:16*1024*1024});
  const asset={state:'uploaded',name:'antigravity-agent-supervisor.tar.gz',size:bytes.length,
    digest:'sha256:'+createHash('sha256').update(bytes).digest('hex')};
  return {root,home,service,other,store,idle,bytes,asset};
}

test('confirmed self-update revalidates the exact release and stages the verified runtime, locking other windows',async t=>{
  const {root,service,other,store,idle,bytes,asset}=selfUpdateFixture(t);
  let gate;
  const urls=mockGitHub(t,async url=>{
    if (url.hostname==='github.com' && url.pathname.includes('/download/')) return response(bytes);
    if (gate) await gate;
    return metadata(url,[asset]);
  });
  service.start();
  const preview=await idle();
  assert.ok(preview.confirmation);
  const install={action:'install',components:['supervisor'],confirmation:preview.confirmation};
  await assert.rejects(other.service.handle(install),/确认/);
  await assert.rejects(service.handle({...install,components:['supervisor','supervisor']}));
  assert.equal(urls.length,4);
  let unlock;
  gate=new Promise(res=>{unlock=res;});
  assert.equal((await service.handle(install)).installing,true);
  assert.ok((await other.status()).installing);
  assert.throws(()=>other.store.assertUpdateIdle('codex'),/更新/);
  assert.throws(()=>other.store.assertUpdateIdle('opencode'),/更新/);
  await assert.rejects(other.service.handle(install));
  await assert.rejects(other.service.handle({action:'check'}));
  unlock();
  const done=await idle();
  assert.equal(done.items[2].phase,'success',JSON.stringify(done.items[2]));
  assert.ok(done.items[2].message.includes('v'+next));
  assert.equal(done.items[2].blocked,undefined);
  assert.equal(done.items[2].available,false);
  assert.deepEqual(fs.readdirSync(path.join(root,'../../plugin-backups/agent-supervisor')),[]);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root,'plugin.json'))).version,next);
  assert.equal(store.updateJob(),null);
  await assert.rejects(service.handle(install));
  assert.equal(urls.length,7);
});

for(const fault of ['restore','cannot-restore','cleanup']) {
  test('switch fault is accurately reported to the panel and its other window: '+fault,async t=>{
    const {root,service,other,idle,bytes,asset,home}=selfUpdateFixture(t);
    mockGitHub(t,url=>url.hostname==='github.com' && url.pathname.includes('/download/')
      ? response(bytes) : metadata(url,[asset]));
    service.start();
    const {confirmation}=await idle();
    const base=path.join(home,'.gemini/config/plugin-backups/agent-supervisor');
    const rename=fs.renameSync,unlink=fs.unlinkSync;
    t.mock.method(fs,'renameSync',(from,to)=>{
      if(to===root && (fault==='cannot-restore' || (fault==='restore' && from.endsWith('/staged')))) {
        throw Error('confidential fixture path: '+root);
      }
      return rename(from,to);
    });
    t.mock.method(fs,'unlinkSync',file=>{
      if(fault==='cleanup' && file.startsWith(base) && file.includes('/previous/'))throw Error('internal error');
      return unlink(file);
    });
    await service.handle({action:'install',components:['supervisor'],confirmation});
    const result=(await idle()).items[2];
    assert.equal((await other.status()).items[2].message,result.message);
    assert.ok(!result.message.includes(home));
    assert.doesNotMatch(result.message,/internal error|confidential|检查网络/);
    assert.equal(result.available,false);
    if(fault==='cleanup'){
      assert.equal(result.phase,'success');
      assert.match(result.message,/清理/);
      assert.equal(JSON.parse(fs.readFileSync(path.join(root,'plugin.json'))).version,next);
    }else{
      assert.equal(result.phase,'failed');
      assert.equal(result.recovery,true);
      if(fault==='cannot-restore'){
        assert.equal(fs.existsSync(root),false);
        const [folder]=fs.readdirSync(base);
        assert.ok(result.message.includes('~/.gemini/config/plugin-backups/agent-supervisor/'+folder+'/previous'));
        assert.equal(fs.readFileSync(path.join(base,folder,'previous/dist/server.mjs'),'utf8'),'test');
      }else{
        assert.match(result.message,/已还原旧版/);
        assert.equal(fs.readFileSync(path.join(root,'dist/server.mjs'),'utf8'),'test');
      }
    }
    await assert.rejects(service.handle({action:'install',components:['supervisor'],confirmation}),/确认/);
  });
}

test('a live task, approval or overlapping session operation blocks installation before any download',async t=>{
  const {store,status,service,idle}=setup(t);
  const urls=mockGitHub(t,url=>metadata(url,[{name:'antigravity-agent-supervisor.tar.gz',size:42,state:'uploaded',digest:'sha256:'+'a'.repeat(64)}]));
  service.start();
  const snapshot=await idle();
  assert.ok(snapshot.confirmation);
  const db=store.db;
  db.exec(`INSERT INTO dispatches(dispatch_id,conversation_id,executor,status,prompt,title,source_cwd,workdir,created_ms,updated_ms)
    VALUES ('task','other','codex','running','','','/folder','/folder',1,1)`);
  assert.ok((await status()).items[2].blocked);
  await assert.rejects(service.handle({action:'install',confirmation:snapshot.confirmation,components:['supervisor']}));
  assert.equal(urls.length,4);
  assert.ok(store.updateBlock('codex'));
  assert.equal(store.updateBlock('opencode'),undefined);
  db.exec(`UPDATE dispatches SET status='completed';
    INSERT INTO questions(question_id,dispatch_id,conversation_id,executor,kind,title,prompt,created_ms)
    VALUES ('ask','task','other','opencode','approval','','',1)`);
  assert.ok(store.updateBlock('opencode'));
  assert.equal(store.updateBlock('codex'),undefined);
  db.exec("UPDATE questions SET status='expired'");
  const token=store.withWriteLock(()=>store.claimSession({executor:'codex',nativeSessionId:'s',dispatchId:'task'},'compact'));
  assert.ok(store.updateBlock('supervisor'));
  store.releaseSession(token);
  assert.equal(store.updateBlock('supervisor'),undefined);
});

test('an interrupted installer remains fenced and a busy SQLite commit only retries releasing the reservation',async t=>{
  const {store,service}=setup(t);
  const work={kind:'install',components:['codex'],owner:2147483647,birth:'unknown',progress:{},id:'dead'};
  store.setKV('updates.job',work);
  const forget=store.ownership.register('codex',process.pid,'update');
  assert.equal(store.updateJob(),null);
  assert.throws(()=>store.assertUpdateIdle('codex'),/更新/);
  assert.doesNotThrow(()=>store.assertUpdateIdle('opencode'));
  forget();
  const job=store.withWriteLock(()=>service.reserve('install',['codex']));
  assert.equal(job.birth,birth);
  const blocker=new DatabaseSync(store.dbPath);
  let calls=0;
  try {
    blocker.exec('BEGIN IMMEDIATE');
    service.launch(job,async()=>{calls++;job.progress.codex={phase:'success'};});
    await delay(150);
    assert.equal(store.updateJob().id,job.id);
    assert.throws(()=>store.assertUpdateIdle('codex'));
    blocker.exec('ROLLBACK');
  } finally {blocker.close();}
  await service.task;
  assert.equal(calls,1);
  assert.equal(store.updateJob(),null);
  assert.equal(store.getKV('updates.outcome').value.progress.codex.phase,'success');
});

test('installing only Codex prevents cross-window launches and does not disable OpenCode',async t=>{
  const {store,service,open}=setup(t);
  const other=open();
  const job=store.withWriteLock(()=>service.reserve('install',['codex']));
  assert.throws(()=>other.c.codex.processes.beforeSpawn(),/更新/);
  assert.throws(()=>other.store.withWriteLock(()=>other.store.claimSession({
    executor:'codex',nativeSessionId:'s',dispatchId:'d'},'fork')),/更新/);
  const task={status:'running',sourceCwd:temp,workdir:temp};
  assert.throws(()=>other.c.checkWriteConflict({...task,executor:'codex'}),/更新/);
  assert.doesNotThrow(()=>other.c.opencode.processes.beforeSpawn());
  assert.doesNotThrow(()=>other.c.checkWriteConflict({...task,executor:'opencode'}));
  service.launch(job,async()=>{});
  await service.task;
  assert.doesNotThrow(()=>other.c.codex.processes.beforeSpawn());
});

test('a changed release checksum after confirmation stops before downloading or switching versions',async t=>{
  const {service,idle,root}=setup(t);
  let hash='a';
  const requests=mockGitHub(t,url=>metadata(url,[{name:'antigravity-agent-supervisor.tar.gz',size:42,state:'uploaded',digest:'sha256:'+hash.repeat(64)}]));
  service.start();
  const {confirmation}=await idle();
  hash='b';
  await service.handle({action:'install',components:['supervisor'],confirmation});
  const result=await idle();
  assert.equal(result.items[2].phase,'failed');
  assert.equal(requests.length,6);
  assert.equal(fs.readFileSync(path.join(root,'dist/server.mjs'),'utf8'),'test');
  await assert.rejects(service.handle({action:'install',components:['supervisor'],confirmation}));
});

test('v1.2.0 failed checks recover instantly via independent stable metadata when GitHub REST is exhausted',async t=>{
  const {store,service,open,idle}=setup(t);
  const legacy=Object.fromEntries(['supervisor','codex','opencode'].map(k=>[k,{
    checkedMs:Date.now(),error:'GitHub 限制了请求，请稍后重试。',
  }]));
  store.setKV('updates.stable',legacy);
  store.setKV('updates.apiResume',Date.now()+900000);
  // GitHub's stable /latest redirect never points at a local release candidate.
  const stable = current.includes('-') ? '1.2.5' : current;
  const requests=mockGitHub(t,url=>url.hostname==='github.com'
    ? response({},302,{location:releases+'tag/v'+stable}):metadata(url));
  service.start();
  const first=await idle();
  assert.equal(requests.length,3);
  assert.ok(first.items.every(i=>i.latest&&!i.error&&!i.retryAtMs&&!i.stale));
  assert.equal(first.items.find(i=>i.component==='supervisor').latest, stable);
  assert.ok(first.githubRetryAtMs>Date.now());
  assert.equal(first.retryAtMs,undefined);
  await service.handle({action:'check'});
  const rechecked=await idle();
  assert.ok(rechecked.retryAtMs>Date.now());
  const other=open();
  await other.service.handle({action:'check'});
  await other.idle();
  assert.equal(requests.length,6);
  assert.equal(requests.filter(url=>url.includes('api.github.com')).length,0);
});

test('shared REST limit honors server reset, keeps last verified result and never authorizes a stale installation',async t=>{
  const {service,open,idle,store}=setup(t);
  const asset={name:'antigravity-agent-supervisor.tar.gz',state:'uploaded',size:42,digest:'sha256:'+'a'.repeat(64)};
  const serverDate=Date.parse('2026-01-01T10:00:00Z');
  let limited=false;
  const requests=mockGitHub(t,url=>{
    if(limited && url.hostname==='api.github.com') return response({},403,{
      'x-ratelimit-remaining':'0','x-ratelimit-reset':String(serverDate/1000+600),date:new Date(serverDate).toUTCString(),
    });
    return metadata(url,[asset]);
  });
  service.start();
  const before=await idle();
  assert.ok(before.confirmation);
  const start=Date.now();
  limited=true;
  await service.handle({action:'check'});
  const result=await idle();
  assert.ok(result.githubRetryAtMs>=start+600000 && result.githubRetryAtMs<=Date.now()+602000);
  assert.equal(result.items[2].retryAtMs,result.githubRetryAtMs);
  assert.equal(result.items[2].stale,true);
  assert.equal(result.items[2].available,false);
  assert.equal(result.items[2].latest,next);
  assert.equal(result.items[2].checkedMs,before.items[2].checkedMs);
  assert.equal(result.confirmation,undefined);
  assert.ok(result.items.slice(0,2).every(i=>!i.error&&!i.stale));
  await assert.rejects(service.handle({action:'install',components:['supervisor'],confirmation:before.confirmation}));
  const other=open();
  const count=requests.length;
  await other.service.handle({action:'settings',prerelease:true});
  const preview=await other.idle();
  assert.equal(requests.length,count);
  assert.ok(preview.items.every(i=>i.stale&&i.retryAtMs===result.githubRetryAtMs));
  assert.equal(preview.retryAtMs,result.githubRetryAtMs);
  await other.service.handle({action:'check'});
  assert.equal(requests.length,count);
  assert.equal(store.updateJob(),null);
});

test('one 429 with Retry-After stops the rest of the preview batch, recovery after expiry is automatic',async t=>{
  const {service,idle,store}=setup(t);
  let limited=true;
  const requests=mockGitHub(t,url=>{
    if(limited) return response({},429,{'retry-after':'180'});
    const tag=(url.pathname.includes('openai')?'rust-v':'v')+next;
    return response([release(tag)]);
  });
  const start=Date.now();
  await service.handle({action:'settings',prerelease:true});
  const snapshot=await idle();
  assert.equal(requests.length,1);
  assert.ok(snapshot.retryAtMs>=start+180000);
  assert.ok(snapshot.items.every(i=>!i.latest&&!i.checkedMs&&!i.available&&i.retryAtMs));
  limited=false;
  store.setKV('updates.apiResume',start-1);
  const cached=store.getKV('updates.preview').value;
  for(const row of Object.values(cached))row.retryAtMs=start-1;
  store.setKV('updates.preview',cached);
  service.start();
  const recovered=await idle();
  assert.equal(requests.length,4);
  assert.ok(recovered.items.every(i=>i.latest===next&&!i.error&&!i.stale&&!i.retryAtMs));
});

test('network outage after success retains previous version and installation outcome without allowing install',async t=>{
  const {service,store,idle}=setup(t);
  const checkedMs=Date.now()-300000;
  store.setKV('updates.stable',{codex:{checkedMs,release:{version:next,notes:'prior',tag:'rust-v'+next}}});
  store.setKV('updates.outcome',{at:Date.now(), progress:{codex:{phase:'success'}}});
  mockGitHub(t,()=>{throw new Error('offline')});
  await service.handle({action:'check'});
  const snapshot=await idle();
  const codex=snapshot.items[0];
  assert.ok(codex.error&&codex.stale&&!codex.available);
  assert.equal(codex.checkedMs,checkedMs);
  assert.equal(codex.latest,next);
  assert.match(codex.message,/更新已完成/);
  assert.equal(snapshot.confirmation,undefined);
});

test('stable CLI install requires exact agreement between the canonical npm name, stable version and release page',async t=>{
  const controller=new AbortController();
  let name='not-the-package', version='0.180.0',tag='rust-v0.181.0';
  const requests=mockGitHub(t,url=>url.hostname==='registry.npmjs.org'
    ? response({name,version,dist:{tarball:'https://example.invalid'}})
    : response({},302,{location:'https://github.com/openai/codex/releases/tag/'+tag}));
  const load=()=>latestRelease('codex',false,controller.signal,{installing:true});
  await assert.rejects(load(),/包名称/);
  name='@openai/codex';
  await assert.rejects(load(),/同步/);
  version='0.181.0-beta.1';
  await assert.rejects(load(),/包名称/);
  version='0.181.0';
  assert.equal((await load()).version,version);
  assert.ok(requests.every(s=>s==='https://registry.npmjs.org/@openai%2fcodex/latest' ||
    s==='https://github.com/openai/codex/releases/latest'));
});

const verifiedAsset = {name:'antigravity-agent-supervisor.tar.gz', state:'uploaded',size:1024,digest:'sha256:'+'a'.repeat(64)};

test('an offline result waits for SQLite, then atomically disables all stale targets without fetching twice', async t=>{
  const {service,idle,store,open}=setup(t);
  const other=open();
  const blocker=new DatabaseSync(store.dbPath);
  t.after(()=>blocker.close());
  store.db.exec('PRAGMA busy_timeout=25');
  let offline=false;
  const requests=mockGitHub(t,url=>{
    if(offline) throw Error('offline');
    return metadata(url,[verifiedAsset]);
  });
  service.start();
  const before=await idle();
  assert.ok(before.confirmation);
  offline=true;
  const request=service.handle({action:'check'});
  blocker.exec('BEGIN IMMEDIATE');
  try {
    await request;
    await delay(180);
    const during=await other.status();
    assert.equal(during.checking,true);
    assert.equal(during.confirmation,undefined);
  } finally { blocker.exec('ROLLBACK'); }
  const after=await idle();
  assert.equal(requests.length,7);
  assert.ok(after.items.every(row=>row.stale && row.error && !row.available));
  assert.equal(after.confirmation,undefined);
  assert.equal((await other.status()).confirmation,undefined);
  assert.equal(after.items[2].checkedMs,before.items[2].checkedMs);
});

test('switching channels after a rate-limited install cannot reenable the paused component',async t=>{
  const {service,idle}=setup(t);
  let limited=false;
  const requests=mockGitHub(t,url=>limited && url.hostname==='api.github.com'
    ? response({},429,{'retry-after':'100'}) : metadata(url,[verifiedAsset]));
  service.start();
  const before=await idle();
  limited=true;
  await service.handle({action:'install',components:['supervisor'],confirmation:before.confirmation});
  const failure=await idle();
  assert.equal(failure.items[2].phase,'failed');
  assert.ok(failure.items[2].retryAtMs>Date.now());
  for(const prerelease of [true,false]) {
    await service.handle({action:'settings',prerelease});
    await idle();
  }
  const after=await idle();
  assert.equal(after.items[2].available,false);
  assert.equal(after.items[2].retryAtMs,after.githubRetryAtMs);
  assert.equal(after.confirmation,undefined);
  assert.ok(after.items.slice(0,2).every(i=>!i.stale && !i.retryAtMs));
  assert.equal(requests.filter(x=>x.includes('/download/')).length,0);
});

test('a fresh supervisor check clears only its failed install even if the CLI registry is offline',async t=>{
  const {service,idle}=setup(t);
  let failedHost='';
  mockGitHub(t,url=>{
    if(url.hostname===failedHost)throw Error('offline');
    return metadata(url,[verifiedAsset]);
  });
  service.start();
  const before=await idle();
  failedHost='api.github.com';
  await service.handle({action:'install',components:['supervisor'],confirmation:before.confirmation});
  const failure=await idle();
  assert.equal(failure.items[2].phase,'failed');
  assert.equal(failure.confirmation,undefined);
  failedHost='registry.npmjs.org';
  await service.handle({action:'check'});
  const after=await idle();
  assert.ok(after.items.slice(0,2).every(i=>i.stale));
  assert.ok(after.items[2].available && !after.items[2].phase);
  assert.ok(after.confirmation);
});

test('a failed offline precheck cannot be cleared by changing the preview preference', async t=>{
  const {service,store,idle}=setup(t);
  let online=true;
  const reqs=mockGitHub(t,url=>{
    if(!online)throw new Error('offline');
    return metadata(url,[verifiedAsset]);
  });
  service.start();
  const first=await idle();
  online=false;
  const install={action:'install',components:['supervisor'],confirmation:first.confirmation};
  await service.handle(install);
  assert.equal((await idle()).items[2].phase,'failed');
  await service.handle({action:'settings',prerelease:true});
  await idle();
  await service.handle({action:'settings',prerelease:false});
  const returned=await idle();
  assert.equal(returned.confirmation,undefined);
  assert.ok(returned.items[2].stale && !returned.items[2].available);
  await assert.rejects(service.handle(install),/确认/);
  assert.equal(reqs.filter(url=>url.includes('/download/')).length,0);
  online=true;
  await service.handle({action:'check'});
  const fresh=await idle();
  assert.ok(fresh.confirmation && !fresh.items[2].stale);
  assert.equal(store.updateJob(),null);
});

test('startup retries a busy database once across panels, respecting disabled checks and shutdown', async t=>{
  const {service,store,open,idle}=setup(t);
  const other=open();
  const blocker=new DatabaseSync(store.dbPath);
  t.after(()=>blocker.close());
  const reqs=mockGitHub(t,url=>metadata(url,[verifiedAsset]));
  blocker.exec('BEGIN IMMEDIATE');
  try {
    service.start(); service.start(); other.service.start();
    const pending=await service.handle({action:'status'});
    assert.equal(pending.checking,true);
    assert.equal(pending.confirmation,undefined);
  } finally { blocker.exec('ROLLBACK'); }
  assert.equal(reqs.length,0);
  await delay(500);
  assert.ok((await idle()).items.every(i=>i.latest));
  assert.equal(reqs.length,4);
  store.setKV('updates.stable',{});
  blocker.exec('BEGIN IMMEDIATE');
  try { service.start(); other.service.start(); }
  finally { blocker.exec('ROLLBACK'); }
  await other.service.close();
  store.setKV('updates.settings',{autoCheck:false,prerelease:false});
  await delay(300);
  assert.equal(reqs.length,4);
  assert.equal(service.startupRetry,undefined);
  assert.equal(other.service.startupRetry,undefined);
});

test('first 429 keeps only a stable tag for manual download, never installs it, and recovers after cooldown',async t=>{
  const {store,service,idle,open}=setup(t);
  let throttled=true;
  const urls=mockGitHub(t,url=>{
    if(throttled && url.hostname==='api.github.com')return response({},429,{'retry-after':'60'});
    return metadata(url,[verifiedAsset]);
  });
  service.start();
  const initial=await idle(),item=initial.items[2];
  assert.equal(item.latest,null);
  assert.equal(item.checkedMs,undefined);
  assert.equal(item.manualVersion,next);
  assert.equal(item.releaseUrl,releases+'tag/v'+next);
  assert.ok(item.stale && item.retryAtMs>Date.now());
  assert.equal(item.available,false);
  assert.equal(initial.confirmation,undefined);
  assert.ok(initial.items.slice(0,2).every(i=>!i.stale && i.latest));
  const other=open();
  assert.equal((await other.status()).items[2].manualVersion,next);
  await other.service.handle({action:'check'});
  await other.idle();
  assert.equal(urls.filter(s=>s.includes('api.github.com')).length,1);
  assert.equal(urls.filter(s=>s.includes('/download/')).length,0);
  assert.equal(store.getKV('updates.stable').value.supervisor.release,undefined);
  // A retry time passing alone is not a fresh verification.
  throttled=false;
  const catalog=store.getKV('updates.stable').value;
  catalog.supervisor.retryAtMs=Date.now()-10;
  store.setKV('updates.stable',catalog);
  store.setKV('updates.apiResume',Date.now()-10);
  assert.equal((await other.status()).confirmation,undefined);
  service.start();
  const recovered=await idle();
  assert.equal(recovered.items[2].manualVersion,undefined);
  assert.ok(recovered.items[2].available && recovered.confirmation);
  assert.equal(urls.filter(s=>s.includes('api.github.com')).length,2);
});

for(const step of ['check','install']){
  test('a newer public tag cannot borrow a cached digest after a 403 during '+step,async t=>{
    const {service,idle,store}=setup(t);
    let limited=false;
    const requests=mockGitHub(t,url=>{
      if(limited && url.hostname==='github.com')return response({},302,{location:releases+'tag/v100.0.0'});
      if(limited && url.hostname==='api.github.com')return response({},403,{'retry-after':'75'});
      return metadata(url,[verifiedAsset]);
    });
    service.start();
    const trusted=await idle();
    assert.ok(trusted.confirmation);
    limited=true;
    const install={action:'install',confirmation:trusted.confirmation,components:['supervisor']};
    await service.handle(step==='install'?install:{action:'check'});
    const result=await idle(),item=result.items[2];
    assert.equal(item.latest,next);
    assert.equal(item.checkedMs,trusted.items[2].checkedMs);
    assert.equal(item.manualVersion,'100.0.0');
    assert.equal(item.notes,undefined);
    assert.equal(item.releaseUrl,releases+'tag/v100.0.0');
    assert.ok(item.stale && !item.available && item.retryAtMs>Date.now());
    assert.equal(result.confirmation,undefined);
    assert.equal(store.getKV('updates.stable').value.supervisor.release.version,next);
    await assert.rejects(service.handle(install),/确认/);
    assert.ok(!requests.some(u=>u.includes('/download/')));
  });
}

test('shared API cooldown still permits an independent HEAD check and never trusts a foreign redirect',async t=>{
  const {service,idle,store}=setup(t);
  store.setKV('updates.apiResume',Date.now()+120000);
  let valid=false;
  const urls=mockGitHub(t,url=>url.hostname==='github.com' && !valid?
    response({},302,{location:'https://example.invalid/releases/tag/v9.9.9'}):metadata(url,[verifiedAsset]));
  service.start();
  const rejected=(await idle()).items[2];
  assert.equal(rejected.manualVersion,undefined);
  assert.equal(rejected.releaseUrl,undefined);
  valid=true;
  await service.handle({action:'check'});
  const result=await idle();
  assert.equal(result.items[2].manualVersion,next);
  assert.equal(result.confirmation,undefined);
  assert.ok(!urls.some(s=>s.includes('api.github.com')));
});

test('unsupported legacy OpenCode and platform-specific Codex releases are blocked before confirmation',async t=>{
  const {service,store}=setup(t);
  const missing={source:'未安装',identity:'',current:null};
  const opencode={current:'1.2.3',source:'独立安装',identity:'test'};
  const codex={current:'0.177.0',source:'npm 全局',identity:'test'};
  const snapshot=()=>service.snapshot({opencode,codex,supervisor:missing});
  assert.equal(snapshot().items[1].manualOnly,true);
  store.setKV('updates.stable',{
    opencode:{checkedMs:Date.now(),release:{version:'2.6.7'}},
    codex:{checkedMs:Date.now(),release:{version:'0.181.0-linux-x64'}}
  });
  const s=snapshot();
  assert.equal(s.confirmation,undefined);
  assert.ok(s.items.slice(0,2).every(i=>i.manualOnly && !i.available && i.blocked));
  assert.match(s.items[1].blocked,/手动迁移/);
  opencode.current='2.6.0';
  const ready=snapshot();
  assert.ok(ready.confirmation && ready.items[1].available && !ready.items[1].blocked);
});

test('API cooldown cannot hide a successful update or offer a redundant manual installation',async t=>{
  const {store,status}=setup(t);
  store.setKV('updates.stable',{supervisor:{checkedMs:Date.now(),release:{version:next}}});
  store.setKV('updates.outcome',{at:Date.now(),progress:{supervisor:{phase:'success',installedVersion:next,message:'done'}}});
  store.setKV('updates.apiResume',Date.now()+60000);
  const item=(await status()).items[2];
  assert.equal(item.phase,'success');
  assert.equal(item.manualVersion,undefined);
  assert.equal(item.available,false);
});
