import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import { buildSync } from 'esbuild';

const source = fileURLToPath(new URL('../',import.meta.url));
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'supervisor-self-update-'));
after(() => fs.rmSync(temp,{recursive:true,force:true}));
const modulePath = path.join(temp,'self-update.mjs');
buildSync({entryPoints:[path.join(source,'src/self-update.ts')], bundle:true, platform:'node', target:'node22',
  format:'esm', outfile:modulePath});
const { installSelfUpdate, selfUpdateBlock, SelfUpdateError } = await import(pathToFileURL(modulePath));
const currentVersion = '0.0.1';
const targetVersion = JSON.parse(fs.readFileSync(path.join(source,'package.json'),'utf8')).version;
const digest = archive => createHash('sha256').update(archive).digest('hex');
const prefix = 'antigravity-agent-supervisor/';
const runtime = ['LICENSE','plugin.json','package.json','hooks.json','mcp_config.json','assets/logo.svg',
  'rules/AGENTS.md','skills/agent-supervisor/SKILL.md','scripts/hook.mjs','sidecars/notifier/sidecar.json',
  'ui/app.html','dist/server.mjs','dist/notifier.mjs'];
const release = path.join(temp,prefix);
for (const entry of runtime) {
  fs.mkdirSync(path.dirname(path.join(release,entry)),{recursive:true});
  fs.copyFileSync(path.join(source,entry),path.join(release,entry));
}
const sentinel = path.join(temp,'should-never-run');
fs.writeFileSync(path.join(release,'install.sh'),'#!/bin/sh\ntouch "' + sentinel + '"\n',{mode:0o700});
fs.writeFileSync(path.join(release,'extra.log'),'skip');
for(const dir of ['.opencode','.codex']){
  fs.mkdirSync(path.join(release,dir));
  fs.writeFileSync(path.join(release,dir,'local.txt'),'never install');
}
fs.writeFileSync(path.join(release,'scripts/install-runtime.mjs'), 'throw Error("must not load from archive")');
const git = (...args) => execFileSync('git',args,{cwd:release, env:{PATH:process.env.PATH,HOME:temp,GIT_CONFIG_NOSYSTEM:'1'},
  maxBuffer:16*1024*1024});
git('init','-q');
git('add','.');
git('-c','user.name=Fixture','-c','user.email=test@example.invalid','commit','-qm','fixture');
const archive = git('archive','--prefix='+prefix,'--format=tar.gz','HEAD');

function fixture(t) {
  const home=fs.mkdtempSync(path.join(temp,'home '));
  const previous={...process.env};
  Object.assign(process.env,{HOME:home,USERPROFILE:home});
  delete process.env.PLUGIN_DATA;
  delete process.env.AGENT_SUPERVISOR_DATA_DIR;
  t.after(()=>{
    for(const key of ['HOME','USERPROFILE','PLUGIN_DATA','AGENT_SUPERVISOR_DATA_DIR']) {
      if (previous[key]===undefined) delete process.env[key]; else process.env[key]=previous[key];
    }
  });
  const config = path.join(home,'.gemini','config');
  const backups = path.join(config,'plugin-backups','agent-supervisor');
  const root = path.join(config,'plugins','agent-supervisor');
  const dataDir = path.join(home,'.gemini','antigravity','plugin_data','agent-supervisor');
  fs.mkdirSync(dataDir,{recursive:true});
  fs.writeFileSync(path.join(dataDir,'supervisor.sqlite'),'unchanged');
  fs.mkdirSync(path.join(root,'dist'), {recursive:true});
  fs.writeFileSync(path.join(root,'dist','server.mjs'),'original');
  fs.writeFileSync(path.join(root,'custom.txt'),'preserve');
  for(const name of ['plugin.json','package.json']){
    fs.writeFileSync(path.join(root,name),JSON.stringify({name:'agent-supervisor',version:currentVersion}));
  }
  const progress=[];
  const install=(overrides={})=>installSelfUpdate({
    root,dataDir,currentVersion,targetVersion,archive,sha256:digest(overrides.archive || archive),
    progress:msg=>progress.push(msg),...overrides,
  });
  const checkData=()=>{
    assert.equal(fs.readFileSync(path.join(dataDir,'supervisor.sqlite'),'utf8'),'unchanged');
    assert.ok(!fs.existsSync(sentinel));
  };
  const checkOld=()=>{
    checkData();
    assert.equal(fs.readFileSync(path.join(root,'dist/server.mjs'),'utf8'),'original');
    assert.equal(fs.readFileSync(path.join(root,'custom.txt'),'utf8'),'preserve');
  };
  return {root,dataDir,backups,progress,install,checkData,checkOld};
}

for(const type of ['Git archive','tar']) {
  test(type+' self update installs exactly the runtime, retains extras and never runs archive code',async t=>{
    const {root,dataDir,backups,install,progress,checkData}=fixture(t);
    assert.equal(selfUpdateBlock(root,dataDir,currentVersion),undefined);
    const bundle=type==='tar' ? execFileSync('tar',['--exclude=.git','-czf','-',prefix],{cwd:temp,maxBuffer:16*1024*1024}) : archive;
    const warning=await install({archive:bundle});
    assert.match(warning,/额外文件.*previous/);
    assert.deepEqual(fs.readdirSync(root,{recursive:true}).filter(file=>fs.statSync(path.join(root,file)).isFile()).sort(),
      [...runtime].sort());
    for(const entry of runtime) assert.ok(fs.readFileSync(path.join(root,entry)).equals(fs.readFileSync(path.join(source,entry))));
    assert.equal(selfUpdateBlock(root,dataDir,targetVersion),undefined);
    assert.ok(selfUpdateBlock(root,dataDir,currentVersion));
    assert.ok(progress.length>=2);
    const old=path.join(backups,fs.readdirSync(backups)[0],'previous');
    assert.equal(fs.readFileSync(path.join(old,'custom.txt'),'utf8'),'preserve');
    for(const entry of runtime)assert.equal(fs.existsSync(path.join(old,entry)),false,entry);
    await assert.rejects(install(),/版本已变化/);
    checkData();
  });
}

test('unverified, malformed, incomplete or different-version releases cannot change the existing plugin',async t=>{
  const {install,checkOld}=fixture(t);
  await assert.rejects(install({sha256:'0'.repeat(64)}),/SHA-256/);
  await assert.rejects(install({archive:Buffer.from('bad')}),/损坏/);
  await assert.rejects(install({targetVersion:currentVersion}),/更高/);
  await assert.rejects(install({targetVersion:'99.0.0'}),/校验失败/);
  await assert.rejects(install({archive:git('archive','--prefix='+prefix,'--format=tar.gz','HEAD','plugin.json')}),/缺少/);
  const raw=gunzipSync(archive);
  const wrong=Buffer.from(raw);
  const marker=wrong.indexOf('/* agent-supervisor v'+targetVersion+' */');
  assert.ok(marker>0);
  wrong[marker]=0;
  await assert.rejects(install({archive:gzipSync(wrong)}),/校验失败/);
  checkOld();
});

test('archive metadata must be bounded, regular and unambiguous',async t=>{
  const {install,checkOld}=fixture(t);
  const tar=gunzipSync(archive);
  const start=tar.indexOf(prefix+'LICENSE');
  assert.ok(start>0 && start%512===0);
  for(const invalid of ['symlink','duplicate','outside','size','extended-header','header-checksum']){
    const candidate=Buffer.from(tar);
    const header=candidate.subarray(start,start+512);
    if (invalid==='symlink') header[156]=50;
    if (invalid==='extended-header') header[156]=120;
    if (invalid==='duplicate' || invalid==='outside') {
      header.fill(0,0,100);
      header.write(prefix+(invalid==='duplicate'?'plugin.json':'../outside'));
    }
    if (invalid==='size') header.write('77777777777',124);
    header.fill(32,148,156);
    const sum=header.reduce((a,b)=>a+b,0);
    header.write(sum.toString(8).padStart(6,'0')+'\0 ',148);
    if (invalid==='header-checksum') header[123]^=1;
    await assert.rejects(install({archive:gzipSync(candidate)}),/格式|缺少/,invalid);
  }
  await assert.rejects(install({archive:gzipSync(tar.subarray(0,start))}),/格式/);
  checkOld();
});

test('a source checkout, data under plugin root or linked backup path blocks replacement',async t=>{
  const {root,dataDir,backups,checkOld,install}=fixture(t);
  assert.ok(selfUpdateBlock(source,dataDir,currentVersion));
  await assert.rejects(install({dataDir:path.join(root,'data')}),/数据/);
  fs.mkdirSync(path.join(root,'.git'));
  await assert.rejects(install(),/标准目录/);
  fs.rmdirSync(path.join(root,'.git'));
  fs.symlinkSync(dataDir,path.dirname(backups),'dir');
  await assert.rejects(install(),/暂存路径/);
  checkOld();
});

test('installation is rechecked against a changed directory before committing the prepared files',async t=>{
  const {root,install,checkOld}=fixture(t);
  await assert.rejects(install({progress:msg=>{
    if (!msg.includes('切换')) return;
    fs.renameSync(root,root+'.old');
    fs.cpSync(root+'.old',root,{recursive:true});
  }}),/安装目录已变化/);
  checkOld();
});

test('compressed and expanded input limits apply before writing any staging files',async t=>{
  const {backups,checkOld,install}=fixture(t);
  const oneMiB = 1024*1024;
  await assert.rejects(install({archive:Buffer.alloc(16*oneMiB+1)}),/大小/);
  const member=gzipSync(Buffer.alloc(oneMiB));
  const bundle=Buffer.concat(Array(65).fill(member));
  await assert.rejects(install({archive:bundle}),/解压大小/);
  assert.ok(!fs.existsSync(backups));
  checkOld();
});

test('cancellation or a staging change cannot replace the installed plugin',async t=>{
  const {backups,install,checkOld}=fixture(t);
  await assert.rejects(install({progress:msg=>{
    if (msg.includes('切换')) throw new Error('停止更新');
  }}),/停止更新/);
  checkOld();
  await assert.rejects(install({progress:msg=>{
    if (!msg.includes('切换')) return;
    const target=path.join(backups,fs.readdirSync(backups)[0],'staged','dist/server.mjs');
    fs.writeFileSync(target,'changed');
  }}),/暂存/);
  assert.deepEqual(fs.readdirSync(backups),[]);
  checkOld();
});

test('self-update prunes the prior runtime only after verification and leaves unrelated backups alone',async t=>{
  const {install,root,backups,checkData}=fixture(t);
  fs.unlinkSync(path.join(root,'custom.txt'));
  fs.mkdirSync(path.join(root,'.codex'));
  fs.mkdirSync(path.join(root,'.opencode/goals'),{recursive:true});
  const history=path.join(backups,'history','previous');
  fs.mkdirSync(history,{recursive:true});
  fs.writeFileSync(path.join(history,'plugin.json'),'unrelated');
  assert.equal(await install(),undefined);
  assert.deepEqual(fs.readdirSync(backups),['history']);
  assert.equal(fs.readFileSync(path.join(history,'plugin.json'),'utf8'),'unrelated');
  assert.equal(JSON.parse(fs.readFileSync(path.join(root,'plugin.json'))).version,targetVersion);
  checkData();
});

test('self-update preserves user folders and does not unlink files through symlinks',async t=>{
  const {install,root,backups,dataDir,checkData}=fixture(t);
  const extra=path.join(root,'.opencode','settings');
  fs.mkdirSync(path.dirname(extra));
  fs.writeFileSync(extra,'user');
  fs.writeFileSync(path.join(dataDir,'logo.svg'),'outside');
  fs.symlinkSync(dataDir,path.join(root,'assets'),'dir');
  assert.match(await install(),/额外文件/);
  const previous=path.join(backups,fs.readdirSync(backups)[0],'previous');
  assert.equal(fs.readFileSync(path.join(previous,'.opencode','settings'),'utf8'),'user');
  assert.ok(fs.lstatSync(path.join(previous,'assets')).isSymbolicLink());
  assert.equal(fs.readFileSync(path.join(dataDir,'logo.svg'),'utf8'),'outside');
  assert.equal(fs.existsSync(path.join(previous,'dist/server.mjs')),false);
  checkData();
});

for(const fault of ['backup','stage','corrupt','restore','concurrent','cleanup']){
  test('self-update handles '+fault+' during the final switch',async t=>{
    const {install,root,backups,checkOld,checkData}=fixture(t);
    const rename=fs.renameSync,unlink=fs.unlinkSync;
    t.mock.method(fs,'renameSync',(from,to)=>{
      if(fault==='backup' && from===root)throw Error('synthetic first');
      if((fault==='stage' && from.endsWith('/staged') || fault==='restore') && to===root)throw Error('synthetic second');
      rename(from,to);
      if(from.endsWith('/staged')){
        if(fault==='corrupt')fs.writeFileSync(path.join(to,'plugin.json'),'bad');
        if(fault==='concurrent'){
          rename(to,to+'.moved');
          fs.mkdirSync(to);
          fs.writeFileSync(path.join(to,'foreign'),'concurrent');
        }
      }
    });
    if(fault==='cleanup'){
      t.mock.method(fs,'unlinkSync',file=>{
        if(file.includes('/previous/'))throw Error('synthetic cleanup');
        return unlink(file);
      });
      const warning=await install();
      assert.match(warning,/清理未完成.*previous/);
      assert.equal(JSON.parse(fs.readFileSync(path.join(root,'plugin.json'))).version,targetVersion);
    }else{
      await assert.rejects(install(),e=>{
        assert.ok(e instanceof SelfUpdateError);
        assert.doesNotMatch(e.message,/synthetic/);
        assert.ok(!e.message.includes(temp));
        if(fault==='restore'||fault==='concurrent'){
          assert.match(e.message,/无法自动还原.*~\/.gemini\/config\/plugin-backups/);
          assert.ok(e.message.includes(fs.readdirSync(backups)[0]+'/previous'));
        }else assert.match(e.message,fault==='backup'?/无法暂存旧版/:/已还原旧版/);
        return true;
      });
      if(fault==='concurrent')assert.deepEqual(fs.readdirSync(root),['foreign']);
      else if(fault==='restore')assert.equal(fs.existsSync(root),false);
      else{
        checkOld();
        assert.deepEqual(fs.readdirSync(backups),[]);
        return;
      }
    }
    const previous=path.join(backups,fs.readdirSync(backups)[0],'previous');
    assert.equal(fs.readFileSync(path.join(previous,'dist/server.mjs'),'utf8'),'original');
    assert.equal(fs.readFileSync(path.join(previous,'custom.txt'),'utf8'),'preserve');
    checkData();
  });
}
