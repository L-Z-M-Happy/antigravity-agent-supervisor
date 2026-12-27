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
const metadata=(url,assets=[])=>response(release((url.pathname.includes('openai')?'rust-v':'v')+next,assets));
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
  assert.equal(urls.length,3);
  assert.ok(initial.items.every(x=>x.latest===next));
  assert.equal(initial.items[0].current,null);
  assert.equal(initial.items[0].source,'未知来源');
  assert.match(initial.items[2].blocked,/安装包/);
  second.service.start();
  assert.equal(urls.length,3);
  const cached=store.getKV('updates.stable').value;
  cached.codex.checkedMs-=1_800_001;
  store.setKV('updates.stable',cached);
  second.service.start();
  await second.idle();
  assert.equal(urls.length,4);
  await service.handle({action:'check'});
  await idle();
  assert.equal(urls.length,7);
  await service.handle({action:'settings',auto_check:false});
  const third=open();
  store.setKV('updates.stable',null);
  third.service.start();
  assert.equal((await third.status()).autoCheck,false);
  assert.equal(urls.length,7);
  assert.ok(urls.every(u=>u.startsWith('https://api.github.com/repos/')));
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
    if (url.pathname.includes('opencode')) return response({},429);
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

test('confirmed self-update revalidates the exact release and stages the verified runtime, locking other windows',async t=>{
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
  let gate;
  const urls=mockGitHub(t,async url=>{
    if (url.hostname==='github.com') return response(bytes);
    if (gate) await gate;
    return metadata(url,[asset]);
  });
  service.start();
  const preview=await idle();
  assert.ok(preview.confirmation);
  const install={action:'install',components:['supervisor'],confirmation:preview.confirmation};
  await assert.rejects(other.service.handle(install),/确认/);
  await assert.rejects(service.handle({...install,components:['supervisor','supervisor']}));
  assert.equal(urls.length,3);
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
  assert.equal(JSON.parse(fs.readFileSync(path.join(root,'plugin.json'))).version,next);
  assert.equal(store.updateJob(),null);
  await assert.rejects(service.handle(install));
  assert.equal(urls.length,5);
});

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
  assert.equal(urls.length,3);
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
  assert.throws(()=>other.c.checkWriteConflict({status:'running',executor:'codex'}),/更新/);
  assert.doesNotThrow(()=>other.c.opencode.processes.beforeSpawn());
  assert.doesNotThrow(()=>other.c.checkWriteConflict({status:'running',executor:'opencode'}));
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
  assert.equal(requests.length,4);
  assert.equal(fs.readFileSync(path.join(root,'dist/server.mjs'),'utf8'),'test');
  await assert.rejects(service.handle({action:'install',components:['supervisor'],confirmation}));
});
