import { DatabaseSync } from 'node:sqlite';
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
      if(url.startsWith('/api/plugin?'))return data([{id:'builtin'}]);
      if(url.startsWith('/api/agent?'))return data([{id:'build',mode:'primary'}]);
      if(url.startsWith('/api/model/default?'))return data({providerID:'mock',id:'model'});
      if(url.startsWith('/api/model?'))return data([{providerID:'mock',id:'model'}]);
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

for (const pendingPost of [false, true]) {
  test('OpenCode refresh waits for the exiting process group with ' + (pendingPost ? 'a lost POST receipt' : 'a confirmed POST'), {
    skip: process.platform !== 'linux', timeout:15000,
  }, async t => {
    const { c, b, store, cwd, submit, scope } = fixture(t,'opencode',String.raw`
      import http from 'node:http';
      import fs from 'node:fs';
      import { spawn } from 'node:child_process';
      const first = !fs.existsSync('../exit');
      const sid = first ? 'original' : 'replacement';
      let connected;
      const stream = new Promise(resolve => { connected = resolve; });
      const server = http.createServer((req, res) => {
        const data = value => res.end(JSON.stringify({ data:value }));
        if (req.url === '/api/event') {
          connected(res);
          res.writeHead(200, {'Content-Type':'text/event-stream'});
          return res.write(': connected\n\n');
        }
        if(req.url.startsWith('/api/plugin?'))return data([{id:'builtin'}]);
        if(req.url.startsWith('/api/agent?'))return data([{id:'build',mode:'primary'}]);
        if(req.url.startsWith('/api/model/default?'))return data({providerID:'mock',id:'model'});
        if(req.url.startsWith('/api/model?'))return data([{providerID:'mock',id:'model'}]);
        if (req.url === '/api/session') return data({id:sid});
        if (req.url.endsWith('/prompt')) {
          req.resume();
          if (first && ${pendingPost}) {
            // A completion can arrive while the server still owes a POST receipt.
            stream.then(s => s.write('data: '+JSON.stringify({type:'session.execution.succeeded',data:{sessionID:sid}})+'\n\n'));
          } else data({id:'msg-' + sid,sessionID:sid});
          if (first) {
            // An inherited pipe keeps close pending after the wrapper exits.
            const child = spawn(process.execPath,['-e',[
              "const fs = require('node:fs');",
              "process.on('SIGTERM', () => {});",
              "setInterval(() => { if (fs.existsSync('../release')) {",
              "  fs.writeFileSync('late.txt','final write'); process.exit(0);",
              "} }, 10);",
              "setTimeout(() => process.exit(1), 6000); process.send('ready');"
            ].join('\n')],{stdio:['ignore','inherit','inherit','ipc']});
            child.once('message', () => setInterval(() => {
              if (fs.existsSync('../exit')) process.exit(1);
            }, 10));
          }
          return;
        }
        return data([]);
      });
      server.listen(0,'127.0.0.1',()=>console.log('listening on http://127.0.0.1:'+server.address().port+'\npassword fixture'));
      setTimeout(()=>process.exit(1),12000);
    `);
    c.codex.inspect = b.inspect;
    await submit('old');
    await until(() => pendingPost ? b.sessionListeners.size > 0 : store.getDispatch('old')?.nativeTurnId === 'msg-original',
      'old turn not ready');
    const old = b.serverProc;
    const exited = new Promise(resolve => old.once('exit',resolve));
    const order = [];
    old.once('close', () => order.push('closed'));
    const spawn = b.processes.spawn;
    b.processes.spawn = (...args) => {
      if (args[3] === 'serve') order.push('spawn');
      return spawn(...args);
    };
    writeFileSync(join(cwd,'..','exit'),'');
    await exited;
    assert.deepEqual(order, []);
    const inspect = b.inspect;
    delete b.inspect;
    const refresh = c.buildSnapshot({...scope, inspectExecutor:'opencode', refreshCapabilities:true});
    b.inspect = inspect;
    await assert.rejects(submit('blocked'), /冲突|正在执行写任务/);
    assert.equal(store.getDispatchStatus('old'), 'running');
    writeFileSync(join(cwd,'..','release'),'');
    await refresh;
    assert.deepEqual(order, ['closed','spawn']);
    await until(() => store.getDispatchStatus('old') === 'failed', 'old turn remained active');
    assert.deepEqual(store.getDispatch('old').diffs.map(d => d.path), ['late.txt']);
    assert.equal(b.sessionListeners.size, 0);
    assert.equal(c.liveTasks.size, 0);
    assert.ok(b.isServerAlive());
    assert.notEqual(b.serverProc, old);
    await submit('new');
    await until(() => store.getDispatch('new')?.nativeTurnId === 'msg-replacement', 'new turn failed to start');
    b.handleSseBlock('data: '+JSON.stringify({type:'session.execution.succeeded',data:{sessionID:'replacement'}}));
    await until(() => store.getDispatchStatus('new') === 'completed', 'new turn remained active');
    await until(() => !b.getResourceState().busy, 'new server still busy');
    assert.equal(await b.releaseIdle(), true);
  });
}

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
      if(req.url.startsWith('/api/plugin?'))return data([{id:'builtin'}]);
      if(req.url.startsWith('/api/agent?'))return data([{id:'build',mode:'primary'}]);
      if(req.url.startsWith('/api/model/default?'))return data({providerID:'mock',id:'model'});
      if(req.url.startsWith('/api/model?'))return data([{providerID:'mock',id:'model'}]);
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

for (const executor of ['codex','opencode']) {
  test(executor + ' saves each approval and notification together after contention and fences replies', async t => {
    const { c, b, store, scope } = fixture(t, executor, '');
    let cb, resolveReply, rejectStop;
    const sent = [];
    b.startTurn = (_, callbacks) => {
      cb = callbacks;
      return {
        interrupt: () => new Promise((_, reject) => { rejectStop = reject; }),
        answerQuestion: (_, answer) => new Promise(resolve => { sent.push(answer); resolveReply = resolve; }),
      };
    };
    const observer = new SupervisorCoordinator(new SupervisorStore(store.dataDir));
    observer.codex.inspect = observer.opencode.inspect = b.inspect;
    t.after(async () => { await observer.shutdown(); observer.store.close(); });
    await c.submitDispatch({...scope, executor, prompt:'test', dispatchId:'turn', notifyParent:true});
    const lock = new DatabaseSync(store.dbPath);
    t.after(() => lock.close());
    const ask = questionId => cb.onQuestion({ questionId, kind:'permission', title:'test', prompt:'test', options:[] });
    lock.exec('BEGIN IMMEDIATE');
    try {
      ask('waiting'); ask('waiting'); ask('withdrawn'); cb.onQuestionResolved('withdrawn');
      assert.equal(store.getQuestion('waiting'), null);
      assert.equal(store.listPendingNotifications().length, 0);
    } finally { lock.exec('ROLLBACK'); }
    await until(() => store.isQuestionOpen('waiting'), 'approval was not retried');
    assert.equal(store.getQuestion('withdrawn'), null);
    assert.deepEqual(store.listPendingNotifications().map(n => n.id), ['q:waiting']);
    assert.equal((await observer.buildSnapshot(scope)).pendingQuestions[0].otherWindow, true);
    await assert.rejects(observer.replyQuestion('waiting','reject',scope), /发起任务的窗口/);
    const stop = c.cancelDispatch('turn','',scope);
    await assert.rejects(c.replyQuestion('waiting','once',scope), /停止/);
    rejectStop(new Error('retry'));
    await assert.rejects(stop, /retry/);
    const first = c.replyQuestion('waiting','reject',scope);
    await assert.rejects(c.replyQuestion('waiting','once',scope), /重复/);
    lock.exec('BEGIN IMMEDIATE');
    try {
      resolveReply(true);
      assert.ok((await first).ok);
      await assert.rejects(c.replyQuestion('waiting','once',scope), /重复/);
      assert.deepEqual(sent, ['reject']);
    } finally { lock.exec('ROLLBACK'); }
    await until(() => !store.isQuestionOpen('waiting'), 'resolution was not retried');
    assert.equal(store.listPendingNotifications().length, 0);
    lock.exec('BEGIN IMMEDIATE');
    try {
      ask('late');
      cb.onDone('aborted','');
    } finally { lock.exec('ROLLBACK'); }
    await until(() => store.getDispatchStatus('turn') === 'aborted', 'turn remained active');
    assert.equal(store.getQuestion('late'), null);
    assert.equal(store.listPendingNotifications().length, 0);
  });

  test(executor + ' coalesces inspections across alternating directories with a bounded pool', async t => {
    const { b, cwd } = fixture(t, executor, '');
    delete b.inspect;
    const dirs = ['A','B','C'].map(name => join(cwd,name));
    for (const dir of dirs) mkdirSync(dir);
    const calls = [];
    const releases = new Map();
    b.runInspect = dir => new Promise(resolve => {
      calls.push(dir);
      releases.set(dir, () => resolve({
        status:{available:true,defaultModel:dir}, models:[{id:dir}], fetchedAtMs:Date.now(),
        capabilities:{agents:[]},
      }));
    });
    const read = dir => b.inspect(dir, false, {backgroundOnly:true});
    for (let i = 0; i < 8; i++) await read(dirs[i % 2]);
    assert.deepEqual(calls, dirs.slice(0,2));
    const third = b.inspect(dirs[2],true);
    const same = b.inspect(dirs[0],true);
    assert.equal(calls.length,2);
    releases.get(dirs[0])();
    assert.equal((await same).models[0].id,dirs[0]);
    await until(() => releases.has(dirs[2]),'next directory did not start');
    releases.get(dirs[2])(); releases.get(dirs[1])();
    await third;
    for (const dir of [...dirs,...dirs]) assert.equal((await read(dir)).models[0].id,dir);
    assert.deepEqual(calls,dirs);
  });
}

test('an acknowledged OpenCode queue retains the writer through the last native turn and its final diff', async t => {
  const {c,b,store,cwd,submit,scope} = fixture(t,'opencode',String.raw`
    import http from 'node:http';
    import fs from 'node:fs';
    let stream, count=0, busy=0, idle=0, queued=[], latest='first';
    const emit=type=>stream.write('data: '+JSON.stringify({type,created:Date.now(),data:{sessionID:'sid'}})+'\n\n');
    const server=http.createServer((req,res)=>{
      const url=req.url;
      const data=value=>res.end(JSON.stringify({data:value}));
      if(url==='/api/event') {
        stream=res;res.writeHead(200,{'Content-Type':'text/event-stream'});return res.write(': ok\n\n');
      }
      if(url.startsWith('/api/plugin?'))return data([{id:'builtin'}]);
      if(url.startsWith('/api/agent?'))return data([{id:'build',mode:'primary'}]);
      if(url.startsWith('/api/model/default?'))return data({providerID:'mock',id:'model'});
      if(url.startsWith('/api/model?'))return data([{providerID:'mock',id:'model'}]);
      if(url==='/api/session')return data({id:'sid'});
      if(url.endsWith('/prompt')){
        req.resume();
        if(!count++){busy=Date.now();data({id:'first'});emit('session.execution.started');return;}
        queued=[{id:'queued',type:'user',sessionID:'sid'}];data(queued[0]);
        idle=Date.now();emit('session.execution.succeeded');
        const timer=setInterval(()=>{
          if(!fs.existsSync('../allow-next'))return;
          clearInterval(timer);
          busy=Date.now(); latest='queued';queued=[];emit('session.execution.started');
          setTimeout(()=>{
            fs.writeFileSync('queued.txt','written after initial completion');
            idle=Date.now();emit('session.execution.succeeded');
          },90);
        },20);
        return;
      }
      if(url==='/api/session/sid')return data({id:'sid',time:{busy,idle},outcome:'succeeded'});
      if(url.endsWith('/inbox')){
        if(queued.length)fs.writeFileSync('../checked','');
        return data(queued);
      }
      if(url.includes('/message?type=user'))return data([{type:'user',id:latest}]);
      return data([]);
    });
    server.listen(0,'127.0.0.1',()=>console.log('listening on http://127.0.0.1:'+server.address().port+'\npassword fixture'));
    setTimeout(()=>process.exit(1),15000);
  `);
  await submit('first');
  await until(() => store.getDispatch('first')?.nativeTurnId === 'first', 'missing initial receipt');
  assert.equal((await c.steerDispatch({...scope,dispatchId:'first',message:'second',deliveryMode:'queue'})).mode,'queue');
  await until(() => existsSync(join(cwd,'..','checked')), 'missing inbox check');
  assert.equal(store.getDispatchStatus('first'),'running');
  assert.ok(b.getResourceState().busy);
  await assert.rejects(submit('other'), /冲突|正在执行写任务/);
  writeFileSync(join(cwd,'..','allow-next'),'');
  await until(() => store.getDispatchStatus('first') === 'completed','queued task never completed');
  assert.deepEqual(store.getDispatch('first').diffs.map(d => d.path),['queued.txt']);
  assert.equal(store.getDispatch('first').nativeTurnId,'queued');
  assert.equal(await b.releaseIdle(),true);
});

test('shutdown interrupts the original OpenCode run and removes a queued item even when its POST never returns', {
  timeout:15000,
}, async t=>{
  const {c,b,store,cwd,submit,scope}=fixture(t,'opencode',String.raw`
    import http from 'node:http';
    import fs from 'node:fs';
    let stream, inbox=[], idle=0;
    const emit=type=>stream.write('data: '+JSON.stringify({type,created:Date.now(),data:{sessionID:'sid'}})+'\n\n');
    const server=http.createServer((req,res)=>{
      const url=req.url;
      const data=value=>res.end(JSON.stringify({data:value}));
      if(url==='/api/event'){
        stream=res;res.writeHead(200,{'Content-Type':'text/event-stream'});return res.write(': ok\n\n');
      }
      if(url.startsWith('/api/plugin?'))return data([{id:'builtin'}]);
      if(url.startsWith('/api/agent?'))return data([{id:'build',mode:'primary'}]);
      if(url.startsWith('/api/model/default?'))return data({providerID:'mock',id:'model'});
      if(url.startsWith('/api/model?'))return data([{providerID:'mock',id:'model'}]);
      if(url==='/api/session')return data({id:'sid'});
      if(url.endsWith('/prompt')){
        let body='';req.on('data',b=>{body+=b});
        req.on('end',()=>{
          const {delivery,id}=JSON.parse(body);
          if(delivery==='steer'){data({id:'first'});emit('session.execution.started');return;}
          inbox=[{id,type:'user',sessionID:'sid'}];
          fs.writeFileSync('queued',id);
          // Simulate a server which received the request but never replies.
        });
        return;
      }
      if(url.endsWith('/interrupt')){
        idle=Date.now();fs.writeFileSync('stop','yes');
        res.end(JSON.stringify({interrupted:true}));emit('session.execution.interrupted');return;
      }
      if(url.endsWith('/inbox'))return data(inbox);
      if(req.method==='DELETE' && url.includes('/inbox/')){
        fs.writeFileSync('delete',url.split('/').at(-1)); inbox=[];res.writeHead(204);res.end();return;
      }
      if(url==='/api/session/sid')return data({id:'sid',time:{idle},outcome:'interrupted'});
      return data([]);
    });
    server.listen(0,'127.0.0.1',()=>console.log('listening on http://127.0.0.1:'+server.address().port+'\npassword fixture'));
    setTimeout(()=>process.exit(1),11000);
  `);
  await submit('short');
  await until(()=>store.getDispatch('short')?.nativeTurnId==='first','first prompt missing');
  const pending=c.steerDispatch({...scope,dispatchId:'short',message:'follow-up',deliveryMode:'queue'})
    .catch(err=>err.message);
  await until(()=>existsSync(join(cwd,'queued')),'queue was not accepted');
  await c.shutdown();
  assert.match(await pending,/待核实/);
  assert.equal(readFileSync(join(cwd,'stop'),'utf8'),'yes');
  assert.equal(readFileSync(join(cwd,'delete'),'utf8'),readFileSync(join(cwd,'queued'),'utf8'));
  assert.equal(store.getDispatchStatus('short'),'aborted');
  assert.equal(b.stopUnconfirmed('short'),false);
  assert.equal(b.processes.list().length,0);
});
