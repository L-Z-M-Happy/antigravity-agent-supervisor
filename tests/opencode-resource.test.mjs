import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const temp = mkdtempSync(join(tmpdir(), 'supervisor-oc-process-'));
const old = { ...process.env };
const env = {
  HOME: temp, USERPROFILE: temp, AGENT_SUPERVISOR_OPENCODE_PATH: process.execPath,
  AGENT_SUPERVISOR_OPENCODE_INSPECT_IDLE_MS: '', AGENT_SUPERVISOR_OPENCODE_IDLE_MS: '',
};
Object.assign(process.env, env);
after(() => {
  for (const name in env) {
    if (name in old) process.env[name] = old[name];
    else delete process.env[name];
  }
  rmSync(temp, { recursive: true, force: true });
});
const bundle = join(temp, 'bridge.mjs');
await build({
  entryPoints: [fileURLToPath(new URL('../src/opencode-bridge.ts', import.meta.url))],
  bundle: true, platform: 'node', format: 'esm', target: 'node22', outfile: bundle,
});
const { OpenCodeBridge } = await import(pathToFileURL(bundle));

// Every spawn uses the test Node binary and this disposable script. No native
// command, external server, account or real session is involved.
const cli = join(temp, 'fixture.mjs');
writeFileSync(cli, `
import http from 'node:http';
if (process.argv[2] === '--version') {
  console.log('opencode-fixture');
} else {
  if (process.env.STUB_IGNORE_TERM) process.on('SIGTERM', () => {});
  const server = http.createServer((req, res) => {
    if (req.url === '/api/event') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      return res.write(': connected\\n\\n');
    }
    if (req.url === '/large') {
      res.writeHead(200, { 'Content-Length': '9000000' });
      return res.end('a');
    }
    if (req.url === '/stream') {
      for (let i = 0; i < 9; i++) res.write(Buffer.alloc(1024 * 1024, 32));
      return res.end();
    }
    if (req.url.includes('/diff?')) {
      const files = Array.from({length: 10}, (_,i) => ({file:'test-' + i, patch:'+' + 'a'.repeat(32000), additions: 1}));
      return res.end(JSON.stringify({ data: files }));
    }
    res.end(JSON.stringify({data: []}));
  });
  server.listen(0,'127.0.0.1', () => {
    console.log('listening on http://127.0.0.1:' + server.address().port);
    console.log('password test');
  });
}
`);

function fixture(t, ignoreTerm = false) {
  const bridge = new OpenCodeBridge();
  const kinds = [];
  const spawn = bridge.processes.spawn.bind(bridge.processes);
  bridge.processes.spawn = (cmd, args, _, kind) => {
    assert.equal(cmd, process.execPath);
    kinds.push(kind);
    return spawn(cmd, [cli, ...args], {
      cwd: temp, env: { ...env, STUB_IGNORE_TERM: ignoreTerm ? 'yes' : '' },
    }, kind);
  };
  t.after(async () => {
    await bridge.shutdownAndWait(50);
    assert.deepEqual(bridge.processes.list(), []);
  });
  return { bridge, kinds };
}

test('parallel version probes share one managed child', async t => {
  const { bridge, kinds } = fixture(t);
  const versions = await Promise.all(Array.from({ length: 6 }, () => bridge.detectCliAsync(true)));
  assert.ok(versions.every(v => v.version === 'opencode-fixture'));
  assert.deepEqual(kinds, ['version']);
  assert.deepEqual(bridge.processes.list(), []);
});

test('an interrupted cold start leaves no unowned OpenCode process', async t => {
  const { bridge } = fixture(t);
  process.env.AGENT_SUPERVISOR_OPENCODE_IDLE_MS = '150';
  t.after(() => { process.env.AGENT_SUPERVISOR_OPENCODE_IDLE_MS = ''; });
  let status;
  const turn = bridge.startTurn({
    dispatchId: 'test', workdir: temp, title: 'fixture', prompt: 'never submitted',
  }, { onDone: s => { status = s; } });
  await Promise.resolve();
  const ready = bridge.serverReadyPromise;
  assert.ok(ready);
  await turn.interrupt();
  await ready;
  const state = bridge.getResourceState();
  assert.equal(status, 'aborted');
  assert.equal(state.busy, false);
  assert.equal(state.workIdleMs, 150);
  assert.ok(!state.pid || state.idleDeadlineMs);
  for (let i = 0; i < 100 && bridge.processes.list().length; i++) await wait(25);
  assert.deepEqual(bridge.processes.list(), []);
  assert.equal(bridge.isServerAlive(), false);
});

test('final shutdown prevents a late launch after asynchronous CLI detection', async t => {
  const { bridge, kinds } = fixture(t);
  let finish;
  bridge.detectCliAsync = () => new Promise(resolve => { finish = resolve; });
  const ready = bridge.ensureServer();
  await bridge.shutdownAndWait(100);
  finish({ path: process.execPath });
  await assert.rejects(ready, /关闭/);
  await assert.rejects(bridge.ensureServer(), /关闭/);
  assert.deepEqual(kinds, []);
});

test('idle teardown and final shutdown both wait for close, even if TERM is ignored', async t => {
  const { bridge } = fixture(t, true);
  await bridge.ensureServer();
  const proc = bridge.serverProc;
  let closed = false;
  proc.once('close', () => { closed = true; });
  const releasing = bridge.releaseIdle();
  assert.ok(bridge.processes.list().some(entry => entry.pid === proc.pid && entry.status === 'stopping'));
  await bridge.shutdownAndWait(80);
  assert.equal(closed, true);
  assert.equal(await releasing, true);
  assert.deepEqual(bridge.processes.list(), []);
});

test('idle mode changes reuse elapsed time, never release active work, and allow restart', async t => {
  const { bridge, kinds } = fixture(t);
  await bridge.ensureServer();
  const first = bridge.getResourceState();
  assert.equal(first.inspectIdleMs, 15_000);
  assert.equal(first.workIdleMs, 60_000);
  assert.ok(first.idleDeadlineMs);
  bridge.setResourceMode('eco');
  const eco = bridge.getResourceState();
  assert.equal(eco.idleDeadlineMs, first.idleDeadlineMs - 10_000);
  assert.equal(eco.workIdleMs, 15_000);
  const release = bridge.beginDaemonOp(true);
  assert.equal(await bridge.releaseIdle(), false);
  bridge.setResourceMode('performance');
  assert.equal(bridge.getResourceState().idleDeadlineMs, undefined);
  release();
  const perf = bridge.getResourceState();
  assert.equal(perf.workIdleMs, 300_000);
  assert.equal(perf.inspectIdleMs, 60_000);
  assert.ok(perf.idleDeadlineMs > Date.now() + 295_000);
  const released = bridge.releaseIdle();
  await bridge.ensureServer();
  assert.equal(await released, true);
  assert.notEqual(bridge.getResourceState().pid, first.pid);
  assert.equal(bridge.isServerAlive(), true);
  assert.deepEqual(kinds, ['version', 'serve', 'serve']);
  assert.equal(bridge.processes.list().length, 1);
});

test('HTTP calls reject oversized fixed and streamed responses, and bound retained native patches', async t => {
  const { bridge } = fixture(t);
  await bridge.ensureServer();
  await assert.rejects(bridge.apiRequest('GET','/large'), /8 MiB/);
  await assert.rejects(bridge.apiRequest('GET','/stream'), /8 MiB/);
  const diffs = await bridge.getSessionDiff('fixture');
  assert.equal(diffs.length, 10);
  assert.ok(diffs.every(d => d.truncated && d.patch.length <= 28_000));
  assert.equal(diffs.reduce((n,d) => n + d.patch.length, 0), 220_000);
  assert.equal(await bridge.releaseIdle(), true);
  assert.equal(bridge.requests.size, 0);
});

test('native stats reuse the daemon, respect calendar day boundaries and never start it', async t => {
  const { bridge, kinds } = fixture(t);
  const requests = [];
  bridge.apiRequest = async (method, path) => {
    assert.equal(method, 'GET');
    assert.match(path, /^\/api\/experimental\/session\/stats\?/);
    const query = new URL(path, 'http://127.0.0.1').searchParams;
    const detail = query.get('tools') === 'detail';
    requests.push(query);
    return { data: {
      sessions: detail ? 2 : 1, cost: 2, prompts: 3, steps: 4,
      tokens: { input: 12, output: 2, reasoning: 1, cache: { read: 3, write: 4 } },
      models: [{model:{providerID:'fixture', id:'model'}, cost: 2, steps:4, tokens:{input:12}}],
      tools: detail ? { usage: [{name:'read', calls:3, succeeded:3, failed:0, durationP50:19}] } : {},
    } };
  };
  bridge.refreshStatsBackground(true);
  assert.deepEqual(kinds, []);
  await bridge.ensureServer();
  bridge.setResourceMode('eco');
  bridge.refreshStatsBackground();
  assert.equal(requests.length, 0);
  const deadline = bridge.getResourceState().idleDeadlineMs;
  bridge.refreshStatsBackground(true);
  bridge.refreshStatsBackground(true);
  await bridge.statsInFlight;
  assert.equal(requests.length, 2);
  assert.deepEqual(kinds, ['version', 'serve']);
  for (const [i,q] of requests.entries()) {
    const end = new Date(Number(q.get('to')));
    assert.equal(q.get('timezone'), Intl.DateTimeFormat().resolvedOptions().timeZone);
    assert.equal(Number(q.get('from')), new Date(end.getFullYear(),end.getMonth(),end.getDate() - (i ? 0 : 6)).getTime());
  }
  assert.equal(bridge.statsCache.stats7d.models[0].model, 'fixture/model');
  assert.equal(bridge.statsCache.stats7d.tools[0].durationP50, 19);
  assert.equal(bridge.statsCache.statsToday.sessions, 1);
  assert.equal(bridge.statsCache.statsToday.tokens.cacheRead, 3);
  assert.equal(bridge.getResourceState().idleDeadlineMs, deadline);
  assert.equal(await bridge.releaseIdle(), true);
  bridge.refreshStatsBackground(true);
  assert.equal(requests.length, 2);
});

test('compatibility stats use explicit local --server, sequentially, with no auth in arguments', async t => {
  const { bridge } = fixture(t);
  await bridge.ensureServer();
  const port = bridge.serverPort;
  bridge.apiRequest = async () => { throw Error('HTTP 404'); };
  let active = 0;
  const calls = [];
  bridge.processes.execFile = async (_cmd, args, opts, kind) => {
    calls.push({args, opts, kind});
    active++;
    assert.equal(active, 1);
    await wait(5);
    active--;
    return { stdout: '{"sessions":2,"tokens":{"input":42}}' };
  };
  bridge.refreshStatsBackground(true);
  await bridge.statsInFlight;
  assert.equal(calls.length, 2);
  assert.equal(bridge.statsCache.stats7d.tokens.input, 42);
  for (const {args, opts, kind} of calls) {
    assert.equal(kind, 'stats');
    assert.equal(args[args.indexOf('--server') + 1], 'http://127.0.0.1:' + port);
    assert.equal(opts.env.OPENCODE_SERVER_PASSWORD, 'test');
    assert.ok(!args.join(' ').includes('test'));
  }
});

test('wall-clock jumps adjust the shown deadline without expiring a still-idle daemon early', async t => {
  const { bridge } = fixture(t);
  await bridge.ensureServer();
  const before = bridge.getResourceState().idleDeadlineMs;
  const now = Date.now.bind(Date);
  t.mock.method(Date, 'now', () => now() + 3_600_000);
  const projected = bridge.getResourceState().idleDeadlineMs;
  assert.ok(Math.abs(projected - before - 3_600_000) < 200);
  bridge.setResourceMode('eco');
  const remaining = bridge.getResourceState().idleDeadlineMs - Date.now();
  assert.ok(remaining > 4000 && remaining <= 5100);
  await wait(20);
  assert.ok(bridge.isServerAlive());
});

test('model refresh restarts only the idle owned daemon, including across directories after global edits',async t=>{
  const {bridge}=fixture(t);
  bridge.setResourceMode('eco');
  bridge.refreshStatsBackground=()=>{};
  const global=join(temp,'opencode.json');
  const project=mkdtempSync(join(temp,'project-'));
  const other=mkdtempSync(join(temp,'other-'));
  const before=process.env.OPENCODE_CONFIG;
  process.env.OPENCODE_CONFIG=global;
  t.after(()=>{if(before===undefined)delete process.env.OPENCODE_CONFIG;else process.env.OPENCODE_CONFIG=before;});
  const api=bridge.apiRequest.bind(bridge);
  let offline=false;
  bridge.apiRequest=async(method,url,...args)=>{
    if(url.startsWith('/api/model?')) {
      if(offline)throw Error('offline');
      return {data:[{providerID:'mock',id:'only'}]};
    }
    return api(method,url,...args);
  };
  const pid=()=>bridge.getResourceState().pid;
  assert.equal((await bridge.inspect(project)).models[0].id,'mock/only');
  const initial=pid();
  assert.ok(initial);
  const release=bridge.beginDaemonOp(true);
  writeFileSync(global,'{}');
  assert.match((await bridge.inspect(other)).status.error,/正在使用/);
  assert.match((await bridge.inspect(project,true)).status.error,/正在使用/);
  assert.equal(pid(),initial);
  release();
  assert.equal((await bridge.inspect(other)).status.error,undefined);
  assert.notEqual(pid(),initial);
  await bridge.inspect(project);
  const next=pid();
  const endSample=bridge.beginDaemonOp(false,true);
  bridge.statsInFlight=wait(50).finally(()=>{endSample();bridge.statsInFlight=null;});
  writeFileSync(join(project,'opencode.json'),'{}');
  await bridge.inspect(project);
  assert.notEqual(pid(),next);
  const changed=pid();
  await bridge.inspect(project,true);
  assert.notEqual(pid(),changed);
  offline=true;
  const result=await bridge.inspect(project,true);
  assert.match(result.status.error,/无法核实/);
  assert.equal(result.models[0].id,'mock/only');
  assert.equal(await bridge.releaseIdle(),true);
  await bridge.inspect(project,false,{backgroundOnly:true});
  assert.equal(pid(),undefined);
});
