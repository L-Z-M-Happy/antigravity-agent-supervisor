import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildSync } from 'esbuild';

const scratch = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'supervisor-cli-test-'));
after(()=>fs.rmSync(scratch,{recursive:true,force:true}));
const bundle = path.join(scratch,'cli-update.mjs');
buildSync({entryPoints:[fileURLToPath(new URL('../src/cli-update.ts',import.meta.url))],
  platform:'node', target:'node22', bundle:true, format:'esm', outfile:bundle});
const {detectCliInstall, installCliUpdate} = await import(pathToFileURL(bundle));
const posix = {skip: !['linux','darwin'].includes(process.platform)};

function fixture(t) {
  const home = fs.mkdtempSync(path.join(scratch,'user-'));
  const original = {...process.env};
  const location = relative=>path.join(home,relative);
  const project = location('workspace');
  Object.assign(process.env, {
    HOME:home, USERPROFILE:home, NODE_OPTIONS:'--require ./workspace.js', BASH_ENV:'from-project',
    PATH:project+':'+process.env.PATH, NPM_TOKEN:'do-not-forward', OPENAI_API_KEY:'do-not-forward',
    NPM_CONFIG_REGISTRY:'https://project.invalid', BUN_INSTALL:project, PNPM_HOME:project,
  });
  t.after(()=>{for (const k in process.env) if (!(k in original)) delete process.env[k]; Object.assign(process.env,original);});
  const write = (p,text,mode=0o644)=>{
    fs.mkdirSync(path.dirname(p),{recursive:true});
    fs.writeFileSync(p,text,{mode});
    return p;
  };
  const link=(destination,source)=>{
    fs.mkdirSync(path.dirname(destination),{recursive:true});
    fs.symlinkSync(source,destination);
  };
  const binary = (name,body='test')=>write(name, Buffer.concat([
    Buffer.from(process.platform==='linux'?'7f454c46':'cffaedfe','hex'), Buffer.from(body),
  ]),0o755);
  binary(path.join(project,'bun'));
  binary(path.join(project,'npm'));
  // OpenCode also needs npm when its own launcher is standalone or pnpm.
  // Supply the adjacent Node/npm layout instead of depending on the host's
  // global npm or the ownership of a CI runner's shared tool cache.
  const originalNode = process.execPath;
  process.execPath = binary(location('runtime/bin/node'));
  t.after(() => { process.execPath = originalNode; });
  const npmScript = write(location('runtime/lib/node_modules/npm/bin/npm-cli.js'),'test');
  link(location('runtime/bin/npm'),npmScript);
  const exists = fs.existsSync;
  t.mock.method(fs,'existsSync',file => {
    if (typeof file === 'string' && file.endsWith('/bin/npm') && !file.startsWith(home + path.sep)) return false;
    return exists(file);
  });
  const global = kind=>{
    const prefix=location(kind==='npm'?'.npm-global':kind==='bun'?'.bun':'.local/share/pnpm');
    const modules=path.join(prefix,kind==='npm'?'lib/node_modules':kind==='bun'?'install/global/node_modules':'global/5/node_modules');
    const pkg=path.join(modules,'@openai/codex');
    const install=version=>write(path.join(pkg,'package.json'),JSON.stringify({
      name:'@openai/codex',version,bin:{codex:'bin/codex.js'},
    }));
    install('0.177.4');
    const entry=write(path.join(pkg,'bin/codex.js'),'test',0o755);
    const cliPath=path.join(prefix,kind==='pnpm'?'codex':'bin/codex');
    if(kind==='pnpm')write(cliPath,'#!/bin/sh\nexec node "$basedir/global/5/node_modules/@openai/codex/bin/codex.js"',0o755);
    else link(cliPath,entry);
    let manager;
    if(kind==='npm'){
      manager=write(path.join(prefix,'lib/node_modules/npm/bin/npm-cli.js'),'test');
      link(path.join(prefix,'bin/npm'),manager);
    }else manager=binary(path.join(prefix,kind==='bun'?'bin/bun':'pnpm'));
    return {prefix,install,entry,cliPath,manager};
  };
  return {home,binary,write,location,link,global,project};
}

for (const kind of ['bun','npm','pnpm']) {
  test(kind+' resolves the real global installation, uses exact trusted arguments and isolates project configuration',posix,async t=>{
    const {global,project}=fixture(t);
    const {cliPath,manager:tool,prefix,install}=global(kind);
    const source=detectCliInstall('codex',cliPath);
    assert.equal(source.kind,kind);
    assert.equal(source.command,tool);
    assert.equal(source.version,'0.177.4');
    let cwd;
    const calls=[];
    const manager={execFile:async(file,args,opts,operation)=>{
      calls.push(args);
      assert.equal(operation,'update');
      assert.ok(opts.timeout>0&&opts.timeout<=240000);
      assert.equal(opts.cwd,opts.env.HOME);
      assert.ok(!opts.cwd.startsWith(project));
      assert.ok(!opts.env.PATH.includes(project));
      assert.equal(opts.env.NPM_TOKEN,undefined);
      assert.equal(opts.env.NODE_OPTIONS,undefined);
      assert.equal(opts.env.OPENAI_API_KEY,undefined);
      assert.equal(opts.env.BASH_ENV,undefined);
      assert.equal(opts.env.NPM_CONFIG_REGISTRY,undefined);
      assert.equal(opts.env.npm_config_registry,'https://registry.npmjs.org/');
      if (file===cliPath) {
        assert.deepEqual(args,['--version']);
        return { stdout:'codex-cli 0.180.0\n' };
      }
      cwd=opts.cwd;
      assert.equal(kind==='npm'?args[0]:file,tool);
      if(kind==='bun')assert.equal(opts.env.BUN_INSTALL,prefix);
      else assert.ok(args.includes(kind==='npm'?prefix:path.join(prefix,'global')));
      assert.ok(args.includes('--ignore-scripts')&&args.includes('--global'));
      assert.ok(args.includes('--registry=https://registry.npmjs.org/'));
      assert.equal(args.at(-1),'@openai/codex@0.180.0');
      install('0.180.0');
      return {stdout:''};
    }};
    await installCliUpdate({component:'codex',cliPath, manager,targetVersion:'0.180.0',progress:()=>{}});
    assert.equal(calls.length,2);
    assert.ok(!fs.existsSync(cwd));
  });
}

test('rejects arbitrary projects, redirected package scripts, symlinks and unsupported manager paths without starting a command',posix,async t=>{
  const {location,binary,link,global,project}=fixture(t);
  const fake=binary(path.join(project,'codex'));
  const {entry,cliPath,manager}=global('bun');
  const evil=location('project/bin/codex');
  link(evil,entry);
  for(const file of [fake,evil,'codex','./codex']){
    assert.ok(detectCliInstall('codex',file).blocked);
  }
  fs.unlinkSync(manager);
  link(manager,path.join(project,'bun'));
  const readOnly=detectCliInstall('codex',cliPath);
  assert.ok(readOnly.blocked);
  assert.equal(readOnly.version,'0.177.4');
  const standalone=location('.opencode/bin/opencode');
  link(standalone,fake);
  assert.ok(detectCliInstall('opencode',standalone).blocked);
  let ran=false;
  await assert.rejects(installCliUpdate({component:'codex',cliPath,targetVersion:'1.2.3',progress:()=>{},
    manager:{execFile:async()=>{ran=true;}}}));
  assert.equal(ran,false);
});

test('rejects noncanonical versions, platforms, downgrades and unexpected target changes',posix,async t=>{
  const {global}=fixture(t);
  const {cliPath}=global('bun');
  let ran=false;
  const attempt=targetVersion=>installCliUpdate({component:'codex',cliPath,targetVersion,progress:()=>{},
    manager:{execFile:async()=>{ran=true;return {stdout:'codex-cli 0.177.4'};}}});
  for (const target of ['latest','0.177.4','0.1.0','0.180.0-linux-x64','0.180.0\n','0.180.0 --global','--help']) {
    await assert.rejects(attempt(target));
  }
  assert.equal(ran,false);
  await assert.rejects(attempt('0.180.0'),/版本/);
  assert.equal(ran,true);
});

test('standalone OpenCode uses a verified platform package in private staging before a single matching binary replacement',posix,async t=>{
  const {binary,location,write}=fixture(t);
  const cliPath=binary(location('.opencode/bin/opencode'),'original');
  const source=detectCliInstall('opencode',cliPath);
  assert.equal(source.kind,'standalone');
  assert.equal(source.command,location('runtime/lib/node_modules/npm/bin/npm-cli.js'));
  for(const fault of ['version','bad-result','target-change','none']){
    let pkgDir;
    const manager={execFile:async(file,args,opts)=>{
      if(file===process.execPath){
        assert.equal(args[0],source.command);
        const name=args.at(-1).slice(0,-'@2.6.7'.length);
        assert.match(name,/^@opencode\/cli-(linux|darwin)-(arm64|x64)(-baseline)?(-musl)?$/);
        assert.ok(args.includes('--ignore-scripts')&&args.includes('--registry=https://registry.npmjs.org/'));
        assert.ok(!args.includes('--global'));
        const dest=args[args.indexOf('--prefix')+1];
        assert.equal(path.dirname(dest),opts.cwd);
        pkgDir=path.join(dest,'node_modules',name);
        write(path.join(pkgDir,'package.json'),JSON.stringify({name,version:fault==='version'?'1.2.3':'2.6.7'}));
        binary(path.join(pkgDir,'bin/opencode'),'new');
        if(fault==='target-change')binary(cliPath,'external');
        return {stdout:''};
      }
      assert.deepEqual(args,['--version']);
      const first=fs.readFileSync(file).toString().endsWith('new');
      return {stdout:first&&fault!=='bad-result'?'opencode v2.6.7':'opencode v2.5.1'};
    }};
    const work=installCliUpdate({component:'opencode',cliPath,targetVersion:'2.6.7',manager,progress:()=>{}});
    if(fault==='none')await work;
    else await assert.rejects(work);
    assert.ok(!fs.existsSync(pkgDir));
    assert.ok(fs.readFileSync(cliPath).toString().endsWith(fault==='none'?'new':fault==='target-change'?'external':'original'));
  }
});

test('OpenCode managed by pnpm keeps its generated launcher and installs only the verified binary at the package entry',posix,async t=>{
  const {location,binary,write}=fixture(t);
  const root=location('.local/share/pnpm');
  const cliPath=path.join(root,'opencode');
  const entry=path.join(root,'global/5/node_modules/@opencode/cli');
  const binaryFile=path.join(entry,'bin/opencode.exe');
  const shim='#!/bin/sh\nexec "$basedir/global/5/node_modules/@opencode/cli/bin/opencode.exe" "$@"';
  const install=version=>write(path.join(entry,'package.json'),JSON.stringify({
    name:'@opencode/cli',version,bin:{opencode:'./bin/opencode.exe'},
  }));
  binary(path.join(root,'pnpm'));
  write(cliPath,shim,0o755);
  install('2.5.1');
  binary(binaryFile,'old');
  const source=detectCliInstall('opencode',cliPath);
  assert.equal(source.kind,'pnpm');
  const calls=[];
  const manager={execFile:async(file,args)=>{
    calls.push(file);
    if(file===process.execPath){
      const name=args.at(-1).slice(0,-'@2.6.7'.length);
      const pkgDir=path.join(args[args.indexOf('--prefix')+1],'node_modules',name);
      write(path.join(pkgDir,'package.json'),JSON.stringify({name,version:'2.6.7'}));
      binary(path.join(pkgDir,'bin/opencode'),'platform');
      return {stdout:''};
    }
    if(file===source.command){
      assert.equal(args.at(-1),'@opencode/cli@2.6.7');
      assert.ok(args.includes('--ignore-scripts'));
      install('2.6.7');
      write(binaryFile,'disabled postinstall wrapper',0o755);
      return {stdout:''};
    }
    assert.deepEqual(args,['--version']);
    return {stdout:'opencode v2.6.7'};
  }};
  await installCliUpdate({component:'opencode',cliPath,targetVersion:'2.6.7',manager,progress:()=>{}});
  assert.equal(calls.length,4);
  assert.equal(fs.readFileSync(cliPath,'utf8'),shim);
  assert.ok(fs.readFileSync(binaryFile).toString().endsWith('platform'));
});
