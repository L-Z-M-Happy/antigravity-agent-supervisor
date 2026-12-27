import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const temp = mkdtempSync(join(tmpdir(), 'supervisor-lifecycle-'));
after(() => rmSync(temp, { recursive: true, force: true }));
for (const key in process.env) if (/^(GIT_|AGENT_SUPERVISOR_|CODEX_|OPENCODE_|XDG_)/.test(key)) delete process.env[key];
Object.assign(process.env, {
  HOME:temp, USERPROFILE:temp, CODEX_HOME:join(temp,'cx'), XDG_DATA_HOME:join(temp,'xdg'),
  AGENT_SUPERVISOR_CONVERSATION_DB:join(temp,'missing.db'), GIT_CONFIG_NOSYSTEM:'1',
});
const bundle = join(temp, 'bridge.mjs');
await build({
  stdin: { resolveDir:fileURLToPath(new URL('../src/', import.meta.url)),
    contents:"export * from './coordinator.ts'; export * from './store.ts';" },
  platform:'node', target:'node22', bundle:true, format:'esm', outfile:bundle,
});
const { SupervisorCoordinator, SupervisorStore } = await import(pathToFileURL(bundle));
const until = async (check, reason) => {
  for (let i = 0; i < 250; i++) {
    if (check()) return;
    await delay(20);
  }
  assert.fail(reason);
};

// Run actual IPC/HTTP and scoped write checks, with an isolated local worker
// in place of each CLI. Neither stub connects to a model provider.
function fixture(t, executor, script) {
  const home = mkdtempSync(join(temp, executor + '-'));
  const cwd = join(home, 'project');
  mkdirSync(cwd);
  execFileSync('git', ['-C',cwd,'init','-q']);
  const file = join(home,'worker.mjs');
  writeFileSync(file,script);
  const store = new SupervisorStore(join(home,'plugin'));
  const c = new SupervisorCoordinator(store);
  t.after(async () => { await c.shutdown(); store.close(); });
  c.setWorkspaceRoots([cwd]);
  const b = c[executor];
  b.inspect = async () => ({status:{available:true},models:[],fetchedAtMs:1});
  b.detectCliAsync = async () => ({path:process.execPath});
  b.detectCli = () => ({path:process.execPath});
  c.codex.refreshQuotaOnly = c.opencode.refreshUsageAfterTurn = () => {};
  const spawn = b.processes.spawn.bind(b.processes);
  b.processes.spawn = (_cmd,args,_opts,kind) => spawn(process.execPath,[file,...args],{
    cwd, env:{HOME:home, USERPROFILE:home},
  },kind);
  const scope = { conversationId:'test', cwd, fromUi:true };
  const submit = dispatchId => c.submitDispatch({
    ...scope, executor, dispatchId, prompt:'fixture', mode:'write', workspaceMode:'in-place', notifyParent:false,
  });
  return { c, b, store, cwd, submit, scope };
}

test('lost OpenCode HTTP acknowledgement keeps the shared write lock until a confirmed interruption', {
  timeout:15000,
}, async t => {
  const { c, b, store, cwd, submit, scope } = fixture(t,'opencode',String.raw`
    import http from 'node:http';
    import fs from 'node:fs';
    const server=http.createServer((req,res)=>{
      const url=req.url;
      const data=value=>res.end(JSON.stringify({data:value}));
      if (url==='/api/event') {
        res.writeHead(200,{'Content-Type':'text/event-stream'});
        return res.write(': ok\n\n');
      }
      if (url.startsWith('/api/model?')) return data([{}]);
      if (url==='/api/session') return data({id:'sid'});
      if (url.endsWith('/prompt')) {
        req.on('end',()=>{
          fs.appendFileSync('requests','prompt\n');
          setTimeout(()=>fs.writeFileSync('late.txt','after response loss'),80);
          req.socket.destroy();
        });
        return req.resume();
      }
      if (url==='/api/session/sid') {
        return data({id:'sid', time: fs.existsSync('stopped') ? {idle:Date.now()} : {busy:Date.now()}, outcome:'interrupted'});
      }
      if (url.endsWith('/interrupt')) {
        fs.writeFileSync('stopped','');
        return res.end(JSON.stringify({interrupted:false}));
      }
      if (url.includes('/context/usage')) return data(null);
      return data([]);
    });
    server.listen(0,'127.0.0.1',()=>console.log('listening on http://127.0.0.1:'+server.address().port+'\npassword fixture'));
    setTimeout(()=>process.exit(1),12000);
  `);
  await submit('first');
  await until(() => c.getLiveOrStoredDispatch('first').events.some(e => /待核实/.test(e.title)), 'missing uncertainty event');
  assert.equal(store.getDispatchStatus('first'),'running');
  assert.equal(b.getResourceState().busy,true);
  assert.equal(await b.releaseIdle(),false);
  await assert.rejects(submit('second'),/冲突|正在执行写任务/);
  await until(() => existsSync(join(cwd,'late.txt')),'expected write from the managed daemon');
  assert.equal(readFileSync(join(cwd,'requests'),'utf8'),'prompt\n');
  await c.cancelDispatch('first','stop',scope);
  await until(() => store.getDispatchStatus('first')==='aborted','missing terminal state');
  assert.deepEqual(store.getDispatch('first').diffs.map(d=>d.path),['late.txt','requests','stopped']);
  assert.equal(await b.releaseIdle(),true);
  assert.equal(b.processes.list().length,0);
});

test('a Codex terminal reply precedes actual shutdown and final scan, without exposing a write gap', {
  skip: process.platform === 'win32', timeout:15000,
}, async t => {
  const { b, store, submit, cwd } = fixture(t,'codex',String.raw`
    import readline from 'node:readline';
    import fs from 'node:fs';
    process.on('SIGTERM',()=>{});
    for await (const line of readline.createInterface({input:process.stdin})) {
      const {id,method}=JSON.parse(line);
      if(id===undefined)continue;
      const threadId='10000000-1000-4000-8000-100000000001';
      const result=method==='thread/start'?{thread:{id:threadId}}:method==='turn/start'?{turn:{id:'turn'}}:{};
      console.log(JSON.stringify({id,result}));
      if(method==='turn/start') {
        console.log(JSON.stringify({method:'turn/completed',params:{threadId,turn:{id:'turn',status:'completed',items:[]}}}));
        const hold = setInterval(()=>{
          if(!fs.existsSync('release'))return;
          clearInterval(hold);
          fs.writeFileSync('late.txt','after terminal');
        },10);
      }
    }
  `);
  await submit('first');
  await until(() => b.processes.list().some(p=>p.status==='stopping'),'worker not stopping');
  assert.equal(store.getDispatchStatus('first'),'running');
  await assert.rejects(submit('second'),/冲突|正在执行写任务/);
  writeFileSync(join(cwd,'release'),'');
  await until(() => store.getDispatchStatus('first')==='completed','completion did not settle');
  assert.deepEqual(store.getDispatch('first').diffs.map(d=>d.path),['late.txt','release']);
  assert.equal(b.processes.list().length,0);
});

test('after SIGKILL, a fresh coordinator retains the writer until the orphaned OpenCode group has exited', {
  skip: process.platform !== 'linux' || !existsSync('/proc/sys/kernel/random/boot_id'), timeout:20000,
}, async t => {
  const home = mkdtempSync(join(temp,'crash-'));
  const cwd = join(home,'project');
  mkdirSync(cwd);
  writeFileSync(join(home,'worker.mjs'),String.raw`
    import fs from 'node:fs';
    import http from 'node:http';
    const server=http.createServer((req,res)=>{
      if (req.url==='/api/event') {
        res.writeHead(200,{'Content-Type':'text/event-stream'});
        return res.write(': connected\n\n');
      }
      const data=value=>res.end(JSON.stringify({data:value}));
      if(req.url.startsWith('/api/model?'))return data([{}]);
      if(req.url==='/api/session')return data({id:'sid'});
      if(req.url.endsWith('/prompt')){
        fs.writeFileSync('daemon.pid',String(process.pid));
        return data({id:'user1',sessionID:'sid'});
      }
      return data([]);
    });
    process.on('SIGTERM',()=>fs.writeFileSync('received-term','yes'));
    server.listen(0,'127.0.0.1',()=>console.log('listening on http://127.0.0.1:'+server.address().port+'\npassword fixture'));
    // Even if an assertion fails before recovery begins, the stub cannot leak.
    setTimeout(()=>process.exit(1),10000);
  `);
  const input = {conversationId:'demo',cwd,executor:'opencode',mode:'write',fromUi:true,
    prompt:'fixture',workspaceMode:'in-place',notifyParent:false};
  const owner = spawnSync(process.execPath,['--input-type=module','-e',`
    import fs from 'node:fs';
    import { setTimeout as wait } from 'node:timers/promises';
    import { SupervisorCoordinator, SupervisorStore } from '${pathToFileURL(bundle).href}';
    const c=new SupervisorCoordinator(new SupervisorStore(process.cwd()+'/plugin'));
    c.opencode.detectCliAsync=async()=>({path:process.execPath});
    c.opencode.inspect=async()=>({status:{available:true},models:[],fetchedAtMs:1});
    const spawn=c.opencode.processes.spawn.bind(c.opencode.processes);
    c.opencode.processes.spawn=(_cmd,args,_opts,kind)=>spawn(process.execPath,['worker.mjs',...args],{cwd:process.cwd()},kind);
    await c.submitDispatch({...JSON.parse(process.argv[1]),dispatchId:'first'});
    for(let i=0;i<250;i++){
      if(fs.existsSync('daemon.pid') && c.store.getDispatch('first')?.nativeTurnId==='user1'){
        process.kill(process.pid,'SIGKILL');
      }
      await wait(20);
    }
    await c.shutdown();
    throw Error('failed to start mock OpenCode worker');
  `,JSON.stringify(input)], { cwd:home, timeout:9000, encoding:'utf8',
    env:{ HOME:home, USERPROFILE:home, TMPDIR:home, PATH:'/usr/bin:/bin',
      AGENT_SUPERVISOR_CONVERSATION_DB:join(home,'absent.db') } });
  assert.equal(owner.signal,'SIGKILL',owner.stderr);
  const pid = Number(readFileSync(join(home,'daemon.pid'),'utf8'));
  assert.ok(pid>1 && pid!==process.pid);
  const living = () => {
    try { return !/\) [ZX] /.test(readFileSync('/proc/'+pid+'/stat','utf8')); }
    catch (err) { if (err.code==='ENOENT') return false; throw err; }
  };
  assert.ok(living());
  const store = new SupervisorStore(join(home,'plugin'));
  const c = new SupervisorCoordinator(store);
  t.after(async()=>{ await c.shutdown(); store.close(); });
  c.opencode.inspect=async()=>({status:{available:true},models:[],fetchedAtMs:1});
  c.opencode.startTurn=()=>({}); // avoid any real CLI if the reservation were lost
  assert.equal(store.getDispatchStatus('first'),'running');
  const snapshot = await c.resourceMonitor('status');
  assert.ok(snapshot.processes.some(p=>p.pid===pid && p.role==='opencode' && p.status==='stopping'));
  assert.ok(snapshot.warnings.some(w=>w.includes(String(pid))));
  await assert.rejects(c.submitDispatch({...input,dispatchId:'blocked'}),/冲突|正在执行写任务/);
  await until(()=>existsSync(join(home,'received-term')),'orphan never received graceful shutdown');
  assert.ok(living(), 'the TERM-resistant worker should still be running');
  // No status polling through the coordinator. Its timer must finish recovery.
  await until(()=>store.getDispatchStatus('first')==='aborted','orphaned task was not recovered');
  assert.ok(!living(),'writer was released before the worker stopped');
  assert.ok(!(await c.resourceMonitor('status')).processes.some(p=>p.pid===pid));
  assert.equal((await c.submitDispatch({...input,dispatchId:'retry'})).status,'running');
});
