import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const name = 'agent-supervisor';
const runtime = ['LICENSE','plugin.json','package.json','hooks.json','mcp_config.json',
  'assets/logo.svg','rules/AGENTS.md','skills/agent-supervisor/SKILL.md','scripts/hook.mjs',
  'sidecars/notifier/sidecar.json','ui/app.html','dist/server.mjs','dist/notifier.mjs'];

function fixture(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(),'supervisor-install-'));
  t.after(() => fs.rmSync(tmp,{recursive:true,force:true}));
  const home = path.join(tmp,'test home');
  const src = path.join(tmp,'test source');
  for (const file of [...runtime,'install.sh','scripts/install-runtime.mjs']) {
    fs.mkdirSync(path.dirname(path.join(src,file)),{recursive:true});
    fs.copyFileSync(path.join(root,file),path.join(src,file));
  }
  const config = path.join(home,'.gemini','config');
  const target = path.join(config,'plugins',name);
  const data = path.join(home,'.gemini','antigravity','plugin_data',name);
  const backups = path.join(config,'plugin-backups',name);
  fs.mkdirSync(data,{recursive:true});
  fs.writeFileSync(path.join(data,'supervisor.sqlite'),'existing data');
  const run = (options = {}) => spawnSync('bash',['install.sh'],{
    cwd:src, encoding:'utf8', timeout:15000,
    env:{ PATH:process.env.PATH, HOME:home, TMPDIR:tmp, PLUGIN_DATA:data, ...options },
  });
  const verifyData = () => assert.equal(fs.readFileSync(path.join(data,'supervisor.sqlite'),'utf8'),'existing data');
  return {run,src,target,backups,tmp,data,verifyData};
}

test('clean install and upgrade remove old runtime files but retain extras outside discovery', t => {
  const {run,src,target,backups,verifyData} = fixture(t);
  for (const extra of ['debug.log','local.sqlite','assets/test.svg','dist/development.mjs']) {
    fs.writeFileSync(path.join(src,extra),'not shipped');
  }
  const install = run();
  assert.equal(install.status,0,install.stderr);
  const listing = () => fs.readdirSync(target,{recursive:true}).filter(file=>fs.statSync(path.join(target,file)).isFile()).sort();
  assert.deepEqual(listing(),runtime.slice().sort());
  assert.deepEqual(fs.readdirSync(backups),[]);
  for (const file of ['user-owned.txt','.opencode/overrides.json','node_modules/test/module.js']) {
    fs.mkdirSync(path.dirname(path.join(target,file)),{recursive:true});
    fs.writeFileSync(path.join(target,file),'keep');
  }
  const upgrade = run();
  assert.equal(upgrade.status,0,upgrade.stderr);
  assert.deepEqual(listing(),runtime.slice().sort());
  assert.deepEqual(fs.readdirSync(path.dirname(target)),[name]);
  const dirs = fs.readdirSync(backups);
  assert.equal(dirs.length,1);
  const previous = path.join(backups,dirs[0],'previous');
  assert.ok(upgrade.stdout.includes('~/.gemini/config/plugin-backups/agent-supervisor/'+dirs[0]+'/previous'));
  for (const entry of runtime) assert.equal(fs.existsSync(path.join(previous,entry)),false,entry);
  for (const file of ['user-owned.txt','.opencode/overrides.json','node_modules/test/module.js']) {
    assert.equal(fs.readFileSync(path.join(previous,file),'utf8'),'keep');
  }
  verifyData();
});

test('a damaged package or inconsistent bundled version never displaces the installed plugin', t => {
  const {run,src,target,backups,verifyData} = fixture(t);
  fs.mkdirSync(target,{recursive:true});
  fs.writeFileSync(path.join(target,'existing'),'keep');
  for (const [file,change] of [
    ['dist/notifier.mjs', s=>s.replace('agent-supervisor v','agent-supervisor v0.')],
    ['dist/server.mjs', s=>s+'\nconst invalid = ;'],
    ['ui/app.html', s=>s.replace('agent-supervisor-version','missing-version')],
    ['package.json', s=>s.replace('"version": "','"version": "0.')],
    ['scripts/hook.mjs', ()=>null],
    ['scripts/install-runtime.mjs', ()=>null],
  ]) {
    const location = path.join(src,file);
    const before = fs.readFileSync(location,'utf8');
    const broken = change(before);
    if (broken === null) fs.unlinkSync(location);
    else fs.writeFileSync(location,broken);
    const result = run();
    assert.notEqual(result.status,0,file);
    assert.deepEqual(fs.readdirSync(target),['existing']);
    assert.deepEqual(fs.readdirSync(backups),[]);
    verifyData();
    fs.writeFileSync(location,before);
  }
});

test('failure during the final swap restores the old directory and rejects links to external data', {
  skip:process.platform==='win32',
}, t => {
  const { run, tmp, data, target, backups, verifyData } = fixture(t);
  fs.mkdirSync(path.dirname(target), {recursive:true});
  fs.symlinkSync(data,target);
  assert.notEqual(run().status,0);
  verifyData();
  fs.unlinkSync(target);
  fs.mkdirSync(target);
  fs.writeFileSync(path.join(target,'existing'),'keep');
  assert.notEqual(run({PLUGIN_DATA:target}).status,0);
  const injection = path.join(tmp,'fail-swap.cjs');
  fs.writeFileSync(injection,`
    const fs=require('node:fs');
    const rename=fs.renameSync;
    fs.renameSync=(src,dst)=>{
      if (src.endsWith('/staged')) throw Error('synthetic failure during rename');
      return rename(src,dst);
    };
  `);
  const result = run({NODE_OPTIONS:'--require '+JSON.stringify(injection)});
  assert.notEqual(result.status,0);
  assert.match(result.stderr,/已还原旧版/);
  assert.deepEqual(fs.readdirSync(target),['existing']);
  assert.equal(fs.readFileSync(path.join(target,'existing'),'utf8'),'keep');
  assert.deepEqual(fs.readdirSync(backups),[]);
  verifyData();
});

test('a manual upgrade removes only its own validated runtime and leaves previous backups alone',t=>{
  const {run,backups,target,verifyData}=fixture(t);
  const history=path.join(backups,'history','previous');
  fs.mkdirSync(history,{recursive:true});
  fs.writeFileSync(path.join(history,'plugin.json'),'history');
  for(let i=0;i<3;i++){
    const result=run();
    assert.equal(result.status,0,result.stderr);
    assert.deepEqual(fs.readdirSync(backups),['history']);
    assert.equal(fs.readFileSync(path.join(history,'plugin.json'),'utf8'),'history');
    assert.ok(fs.existsSync(path.join(target,'plugin.json')));
    verifyData();
  }
});

test('manual installation protects a source checkout and does not purge files in an unidentified old directory',t=>{
  const {run,target,backups,verifyData}=fixture(t);
  fs.mkdirSync(path.join(target,'.git'),{recursive:true});
  fs.writeFileSync(path.join(target,'LICENSE'),'not from the plugin');
  assert.notEqual(run().status,0);
  assert.equal(fs.readFileSync(path.join(target,'LICENSE'),'utf8'),'not from the plugin');
  fs.rmdirSync(path.join(target,'.git'));
  const result=run();
  assert.equal(result.status,0,result.stderr);
  assert.match(result.stdout,/完整保留/);
  const previous=path.join(backups,fs.readdirSync(backups)[0],'previous');
  assert.equal(fs.readFileSync(path.join(previous,'LICENSE'),'utf8'),'not from the plugin');
  verifyData();
});

for(const fault of ['backup','corrupt','restore','concurrent','cleanup']){
  test('manual upgrade handles '+fault+' without overwriting user data',t=>{
    const {run,target,backups,tmp,verifyData}=fixture(t);
    assert.equal(run().status,0);
    fs.writeFileSync(path.join(target,'LICENSE'),'old');
    const injection=path.join(tmp,'inject.cjs');
    fs.writeFileSync(injection,`
      const fs=require('node:fs');
      const rename=fs.renameSync, unlink=fs.unlinkSync;
      const fault=process.env.TEST_FAULT;
      fs.renameSync=(from,to)=>{
        if(fault==='backup' && to.endsWith('/previous'))throw Error('synthetic');
        if(fault==='restore' && (from.endsWith('/staged') || from.endsWith('/previous')))throw Error('synthetic');
        if(fault==='concurrent' && from.endsWith('/staged')){
          fs.mkdirSync(to);
          fs.writeFileSync(to+'/foreign.txt','other install');
          throw Error('synthetic');
        }
        rename(from,to);
        if(fault==='corrupt' && from.endsWith('/staged'))fs.writeFileSync(to+'/plugin.json','corrupt');
      };
      fs.unlinkSync=file=>{
        if(fault==='cleanup' && file.includes('/previous/'))throw Error('synthetic');
        unlink(file);
      };
    `);
    const result=run({NODE_OPTIONS:'--require '+JSON.stringify(injection), TEST_FAULT:fault});
    assert.doesNotMatch(result.stderr,/synthetic/);
    verifyData();
    if(fault==='cleanup'){
      assert.equal(result.status,0,result.stderr);
      assert.match(result.stdout,/清理未完成/);
      assert.notEqual(fs.readFileSync(path.join(target,'LICENSE'),'utf8'),'old');
    }else{
      assert.notEqual(result.status,0);
      if(fault==='backup'||fault==='corrupt'){
        assert.match(result.stderr,fault==='backup'?/无法暂存旧版/:/已还原旧版/);
        assert.equal(fs.readFileSync(path.join(target,'LICENSE'),'utf8'),'old');
        assert.deepEqual(fs.readdirSync(backups),[]);
        return;
      }
      assert.match(result.stderr,/无法自动还原.*previous/);
      if(fault==='concurrent')assert.equal(fs.readFileSync(path.join(target,'foreign.txt'),'utf8'),'other install');
      else assert.equal(fs.existsSync(target),false);
    }
    const [id]=fs.readdirSync(backups);
    assert.ok((result.stderr+result.stdout).includes(id+'/previous'));
    assert.equal(fs.readFileSync(path.join(backups,id,'previous','LICENSE'),'utf8'),'old');
  });
}
