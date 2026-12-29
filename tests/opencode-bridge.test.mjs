import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const workdir = mkdtempSync(join(tmpdir(), 'supervisor-oc-'));
after(() => rmSync(workdir, { recursive: true, force: true }));
const outfile = join(workdir, 'bridge.mjs');
await build({
  entryPoints: [fileURLToPath(new URL('../src/opencode-bridge.ts', import.meta.url))],
  platform: 'node', target: 'node22', format: 'esm', bundle: true, outfile,
});
const { OpenCodeBridge } = await import(pathToFileURL(outfile));
const sid = 'ses_test';
const root = '/api/session/' + sid;
const agentRules = [
  { action: '*', resource: '*', effect: 'allow' },
  { action: 'edit', resource: '/project/plans/*', effect: 'allow' },
  { action: 'read', resource: '*.env', effect: 'ask' },
];

// Fixtures follow the local OpenCode 2.5.1 schema. No native executable, HTTP
// connection or user database is used. Drive the real SSE parser and poll timer.
function setup(t) {
  const bridge = new OpenCodeBridge();
  const calls = [];
  const fixture = {
    bridge, calls, usage: [], models: [], session: { id: sid, location: { directory: workdir }, time: {} },
    inbox: [], history: [], diffs: [], warnings: [], events: [], texts: [], plans: [], questions: [], resolved: [], ready: [], done: [],
    emit: (type, data = {}, meta = {}) => bridge.handleSseBlock('data: ' + JSON.stringify({
      type, ...meta, data: { sessionID: sid, ...data },
    })),
    start: async (opts = {}) => {
      const handle = bridge.startTurn({
        dispatchId: 'd1', prompt: 'fixture', title: 'title', workdir, mode: 'write', ...opts,
      }, {
        onSessionReady: (...args) => fixture.ready.push(args),
        onUsage:(ctx,tokens)=>fixture.usage.push({ctx,tokens}),
        onModel: (...args) => fixture.models.push(args),
        onEvent: (e) => fixture.events.push(e),
        onDiffs: files => fixture.diffs.push(files),
        onDiffWarning: warning => fixture.warnings.push(warning),
        onTextDelta: (text) => fixture.texts.push(text),
        onPlanUpdate: (steps) => fixture.plans.push(steps),
        onQuestion: (q) => fixture.questions.push(q),
        onQuestionResolved: (id) => fixture.resolved.push(id),
        onDone: (status, text, error) => fixture.done.push({ status, text, error }),
      });
      await flush();
      return handle;
    },
  };
  bridge.ensureServer = async () => {};
  bridge.warmLocation = async () => {};
  bridge.getSessionContextUsage = async () => null;
  bridge.getSessionDiff = async () => [];
  bridge.isServerAlive = () => true;
  t.after(() => bridge.shutdown());
  t.mock.method(globalThis, 'setInterval', (cb, ms) => {
    assert.ok(ms === 3000 || ms === 2500);
    fixture.tick = async () => { cb(); await flush(); };
    return {};
  });
  bridge.apiRequest = async (method, path, body) => {
    calls.push({ method, path, body });
    if (path.startsWith('/api/agent?')) return { data: [{ id: 'plan', permissions: agentRules }] };
    if (path.startsWith('/api/model?')) return {data:fixture.availableModels??[
      {providerID:'local',id:'default'},
      {providerID:'opencode-go',id:'deepseek-v4.1-flash-fast',variants:[{id:'high'}]},
      {providerID:'custom',id:'ns/model',variants:[{id:'high'}]},
    ]};
    if (path.startsWith('/api/model/default?')) return { data: { providerID: 'local', id: 'default' } };
    if (path === root+'/model') { fixture.session.model = body.model; return {}; }
    if (path === '/api/session') {
      fixture.session.agent=body.agent;
      fixture.session.model=body.model;
      if (!fixture.dropPermissions) fixture.session.permissions = body.permissions;
      return { data: fixture.session };
    }
    if (path === root) return { data: fixture.session };
    if (path === root + '/form' || path === root + '/permission') return { data: [] };
    if (path === root + '/interrupt') return fixture.interrupt();
    if (path === root + '/inbox') return { data: fixture.inbox };
    if (path === root + '/prompt') return { data: { id: 'msg_user', sessionID: sid } };
    if (path === root + '/command') return fixture.command?.();
    if (path.startsWith(root + '/diff?from=')) return {data:[{file:'example.ts'}]};
    if (path === root + '/revert/commit' || (path === root + '/revert' && method === 'DELETE')) {
      delete fixture.session.revert;
      return;
    }
    if (path === root + '/revert/stage') {
      fixture.session.revert = { messageID: body.messageID, files: [{ file: 'example.ts' }] };
      return { data: fixture.session.revert };
    }
    if (path.startsWith(root + '/message?')) {
      const params = new URLSearchParams(path.split('?')[1]);
      const rows = fixture.history.filter(m => m.type === params.get('type'));
      if (params.get('order') === 'desc') rows.reverse();
      return { data: rows.slice(0, Number(params.get('limit'))) };
    }
    if (path.endsWith('/reply') && fixture.failReply) throw new Error('HTTP 400');
    if (path.endsWith('/reply') || path.endsWith('/commit') || path.endsWith('/model') || path.endsWith('/agent')) return;
    throw new Error('Unexpected mock request ' + path);
  };
  return fixture;
}

test('rollback stages the newest user message across pages and confirms exactly that boundary', async t => {
  const f = setup(t);
  for (const count of [2, 50, 105]) {
    f.history = Array.from({ length: count }, (_, i) => ({ id: 'msg_' + (i + 1), type: 'user' }));
    f.history.push({ type: 'assistant' }, { type: 'compaction' }, { type: 'idle' });
    const target = 'msg_' + count;
    await assert.rejects(f.bridge.revertSession(sid, 'stage', undefined, workdir), /本轮/);
    const preview = await f.bridge.revertSession(sid,'preview',target,workdir);
    assert.deepEqual(preview,{messageId:target,staged:false,changes:[{file:'example.ts'}]});
    assert.equal(f.session.revert,undefined);
    await assert.rejects(f.bridge.revertSession(sid,'stage',target,workdir),/确认/);
    const stage = await f.bridge.revertSession(sid,'stage',target,workdir,view=>assert.deepEqual(view,preview));
    assert.equal(stage.staged,true);
    assert.deepEqual(f.calls.filter(c=>c.path.endsWith('/stage')).at(-1).body,{messageID:target,files:true});
    await assert.rejects(f.bridge.revertSession(sid, 'stage', 'msg_1', workdir), /最新一轮/);
    await assert.rejects(f.bridge.revertSession(sid, 'commit', undefined, workdir), /暂存/);
    f.session.revert.messageID = 'msg_other';
    await assert.rejects(f.bridge.revertSession(sid, 'commit', target, workdir), /暂存/);
    f.session.revert.messageID = target;
    const commit = () => f.bridge.revertSession(sid,'commit',target,workdir,
      actual=>assert.deepEqual(actual,stage,'文件列表已变化'));
    await assert.rejects(f.bridge.revertSession(sid, 'commit', target, workdir), /确认/);
    await assert.rejects(f.bridge.revertSession(sid, 'clear', target, workdir), /确认/);
    f.session.revert.files = [{file:'different.ts'}];
    await assert.rejects(commit(), /文件列表/);
    f.session.revert.files = [];
    await assert.rejects(commit(), /文件列表/);
    f.session.revert.files = [{file:'example.ts'}];
    await commit();
    f.history.push({ id: 'msg_new', type: 'user' });
    await assert.rejects(f.bridge.revertSession(sid, 'commit', target, workdir), /最新一轮/);
  }
  assert.equal(f.calls.filter(c => c.path.endsWith('/commit')).length, 3);
  assert.equal(f.calls.filter(c => c.path.endsWith('/stage')).length, 3);
  f.session.time.busy = Date.now();
  await assert.rejects(f.bridge.revertSession(sid, 'stage', undefined, workdir), /运行/);
});

test('native read-only rules deny writes and preserve existing read restrictions', async t => {
  const f = setup(t);
  await f.start({ mode: 'read-only' });
  assert.deepEqual(f.ready, [[sid], [sid, 'msg_user']]);
  const { permissions, agent } = f.calls.find(c => c.path === '/api/session').body;
  assert.equal(agent, 'plan');
  assert.deepEqual(permissions[0], { action: '*', resource: '*', effect: 'deny' });
  assert.ok(permissions.some(r => r.action === 'read' && r.resource === '*.env' && r.effect === 'ask'));
  assert.ok(permissions.some(r => r.action === 'read' && r.effect === 'allow'));
  assert.ok(!permissions.some(r => ['edit', 'bash', 'shell', 'write', 'task'].includes(r.action)));
  f.emit('session.execution.succeeded');
  await flush();
  await f.start({ mode: 'read-only', agent: 'build' });
  f.dropPermissions = true;
  f.session.permissions = undefined;
  await f.start({ mode: 'read-only' });
  await f.start({ mode: 'read-only', resumeSessionId: sid });
  assert.deepEqual(f.done.map(x => x.status), ['completed', 'failed', 'failed', 'failed']);
  assert.equal(f.calls.filter(c => c.path.endsWith('/prompt')).length, 1);
});

test('failed or unconfirmed interrupt keeps the listener until an actual terminal event', async t => {
  const f = setup(t);
  const turn = await f.start();
  f.session.time.busy = Date.now();
  f.interrupt = () => { throw new Error('HTTP 500'); };
  await assert.rejects(turn.interrupt(), /停止未确认/);
  f.interrupt = () => ({ interrupted: false });
  await assert.rejects(turn.interrupt(), /停止未确认/);
  await f.tick();
  assert.equal(f.done.length, 0);
  assert.equal(f.bridge.sessionListeners.size, 1);
  assert.equal(f.bridge.activeDaemonOps, 1);
  f.interrupt = () => {
    f.emit('session.execution.interrupted');
    return { interrupted: true };
  };
  await turn.interrupt();
  await flush();
  assert.deepEqual(f.done.map(x => x.status), ['aborted']);
  assert.equal(f.bridge.sessionListeners.size, 0);
  assert.equal(f.bridge.activeDaemonOps, 0);
});

test('polling uses native outcome and never reports an unknown result as success', async t => {
  const f = setup(t);
  for (const [key, value, expected] of [
    ['outcome', 'failed', 'failed'], ['outcome', 'interrupted', 'aborted'], ['outcome', 'succeeded', 'completed'],
    ['idleOutcome', 'failed', 'failed'], ['idle_outcome', 'interrupted', 'aborted'],
  ]) {
    await f.start();
    f.session[key] = value;
    f.session.time.idle = Date.now();
    await f.tick();
    assert.equal(f.done.at(-1).status, expected);
    delete f.session[key];
  }
  await f.start();
  f.session.time.idle = Date.now();
  await f.tick();
  assert.equal(f.done.length, 5);
  await f.tick();
  await f.tick();
  assert.equal(f.done.at(-1).status, 'failed');
});

test('final text replaces incomplete deltas per message and ordinal and ignores stale history', async t => {
  const f = setup(t);
  f.history = [{ id: 'msg_old', type: 'assistant', time: { created: 10 }, content: [{ type: 'text', text: 'old' }] }];
  await f.start({ resumeSessionId: sid });
  const step = { assistantMessageID: 'msg_a', ordinal: 0 };
  f.emit('session.text.delta', { ...step, assistantMessageID: 'msg_old', delta: 'stale' });
  f.emit('session.execution.succeeded', {}, { created: 1 });
  f.emit('session.text.delta', { ...step, delta: 'par' });
  f.emit('session.text.ended', { ...step, text: 'partial recovered' });
  f.emit('session.text.delta', { ...step, delta: 'late' });
  f.emit('session.text.ended', { ...step, ordinal: 1, text: 'second' });
  f.emit('session.text.delta', { ...step, assistantMessageID: 'msg_b', delta: 'fi' });
  f.history.push({ id: 'msg_b', type: 'assistant', time: { created: Date.now() }, content: [{ type: 'text', text: 'final answer' }] });
  f.emit('session.execution.succeeded');
  await flush();
  assert.equal(f.done[0].text, 'partial recovered\nsecond\n\nfinal answer');
  await f.start({ resumeSessionId: sid });
  f.history.push({ id: 'different_old', type: 'assistant', time: { created: 10 }, content: [{ type: 'text', text: 'stale' }] });
  f.emit('session.execution.succeeded');
  await flush();
  assert.equal(f.done[1].text, '');
});

test('v2 tools carry names across SSE events, extract todos, outputs and permission IDs', async t => {
  const f = setup(t);
  await f.start();
  const call = { assistantMessageID: 'msg_a', id: 'tool1' };
  const input = { todos: [{ content: 'A', status: 'completed' }, { content: 'B', status: 'pending' }] };
  f.emit('session.tool.input.started', { ...call, name: 'todowrite' });
  f.emit('session.tool.input.ended', { ...call, text: JSON.stringify(input) });
  f.emit('session.tool.called', { ...call, input });
  f.emit('session.tool.progress', { ...call, metadata: { output: 'progress' } });
  assert.equal(f.events.at(-1).output, 'progress');
  f.emit('session.tool.success', { ...call, content: [{ type: 'text', text: 'written' }] });
  assert.match(f.events.at(-1).title, /todowrite/);
  assert.equal(f.events.at(-1).output, 'written');
  assert.equal(f.plans.length, 1);
  assert.deepEqual(f.plans[0].map(s => s.status), ['completed', 'pending']);
  f.emit('permission.asked', { id: 'per_1', action: 'edit', resources: ['a'] });
  f.emit('permission.replied', { requestID: 'per_1' });
  assert.deepEqual(f.resolved, ['oc-perm-per_1']);
  f.emit('session.execution.succeeded');
  await flush();
});

test('typed form answers preserve empty, single and multiple selections, including retry', async t => {
  const f = setup(t);
  const handle = await f.start();
  for (const choices of [[], ['A'], ['A', 'B']]) {
    f.emit('form.created', { form: { id: 'frm_1', fields: [
      { key: 'features', type: 'multiselect', required: false, options: ['A', 'B'] },
      { key: 'enabled', type: 'boolean' }, { key: 'count', type: 'integer' },
      { key: 'ack', type: 'external', url: 'https://example.invalid' },
    ] } });
    const q = f.questions.at(-1);
    assert.equal(q.fields[0].type, 'multiselect');
    const input = { features: choices, enabled: ['false'], count: ['4'], ack: ['true'] };
    f.failReply = true;
    await assert.rejects(handle.answerQuestion(q.questionId, input), /400/);
    f.failReply = false;
    assert.equal(await handle.answerQuestion(q.questionId, input), true);
    assert.deepEqual({ ...f.calls.at(-1).body.answer }, { features: choices, enabled: false, count: 4, ack: true });
  }
  f.emit('session.execution.succeeded');
  await flush();
});

test('resume refuses missing or stale workdirs before sending, and resets a custom model to project default', async t => {
  const f = setup(t);
  f.session.location = { directory: join(workdir, 'removed') };
  await f.start({ resumeSessionId: sid });
  assert.equal(f.done[0].status, 'failed');
  assert.ok(!f.calls.some(c => c.method === 'POST'));
  f.session.location = { directory: workdir };
  f.session.model = { providerID: 'other', id: 'old', variant: 'high' };
  await f.start({ resumeSessionId: sid });
  assert.deepEqual(f.calls.find(c => c.path.endsWith('/model')).body.model, { providerID: 'local', id: 'default' });
  assert.ok(f.calls.some(c => c.path.endsWith('/prompt')));
  f.emit('session.execution.succeeded');
  await flush();
});

test('slash commands observe early SSE and keep a live listener through approvals, then release it', async t => {
  const f = setup(t);
  f.command = () => f.emit('permission.asked', { id: 'per_1', action: 'edit', resources: ['example.ts'] });
  const handle = await f.start({ resumeSessionId: sid, slashCommand: { name: '/review', text: 'fixture' } });
  assert.equal(f.questions.length, 1);
  assert.equal(f.done.length, 0);
  assert.equal(f.bridge.sessionListeners.size, 1);
  assert.equal(f.bridge.activeDaemonOps, 1);
  assert.ok(!f.calls.some(c => c.path.endsWith('/prompt')));
  await handle.answerQuestion('oc-perm-per_1', 'reject');
  f.emit('session.text.ended', { assistantMessageID: 'msg_a', ordinal: 0, text: 'reviewed' });
  f.emit('session.execution.succeeded');
  await flush();
  assert.equal(f.done[0].text, 'reviewed');
  assert.equal(f.bridge.sessionListeners.size, 0);
  assert.equal(f.bridge.activeDaemonOps, 0);
  f.command = undefined;
  await f.start({ resumeSessionId: sid, slashCommand: { name: 'immediate', text: '' } });
  f.inbox = [{ id: 'msg_waiting' }];
  await f.tick();
  await f.tick();
  assert.equal(f.done.length, 1);
  f.inbox = [];
  await f.tick();
  await f.tick();
  assert.equal(f.done.length, 2);
  assert.match(f.done[1].text, /未产生新的模型轮次/);
});

test('cancellation during startup cannot interrupt someone else on a resumed native session', async t => {
  const f = setup(t);
  const done = [];
  const handle = f.bridge.startTurn({
    dispatchId: 'cancel-before-boot', title: 'cancel', prompt: 'test', workdir, resumeSessionId: sid,
  }, { onDone: status => done.push(status) });
  await handle.interrupt();
  await flush();
  assert.deepEqual(done, ['aborted']);
  assert.equal(f.calls.length, 0);
});

test('a prompt response and its inbox event save the rollback ID once, even on early completion', async t => {
  const f = setup(t);
  const api = f.bridge.apiRequest;
  f.bridge.apiRequest = async (method, path, body) => {
    if (path.endsWith('/prompt')) {
      await flush();
      f.emit('session.inbox.enqueued', { item: { type: 'user' }, inboxID: 'msg_user' });
      f.emit('session.execution.succeeded');
    }
    return api(method, path, body);
  };
  await f.start();
  await flush();
  assert.deepEqual(f.ready, [[sid], [sid, 'msg_user']]);
  assert.deepEqual(f.done.map(x => x.status), ['completed']);
  assert.equal(f.bridge.activeDaemonOps, 0);
});

test('Git edits send a rescan signal without fetching a native Diff, including completion', async t => {
  const f = setup(t);
  let reads = 0;
  f.bridge.getSessionDiff = async () => { reads++; return []; };
  await f.start({ gitReview: true });
  f.emit('session.tool.success', { id: 'tool', name: 'edit' });
  f.emit('session.tool.success', { id: 'bash', name: 'bash' });
  f.emit('session.execution.succeeded');
  await flush();
  assert.equal(reads, 0);
  assert.deepEqual(f.diffs, [[], []]);
  assert.equal(f.done.length, 1);
});

test('non-Git edit bursts allow one in-flight Diff and a final authoritative refresh', async t => {
  const f = setup(t);
  let release;
  let reads = 0;
  f.bridge.getSessionDiff = async () => {
    if (++reads === 1) return new Promise(resolve => { release = resolve; });
    return [{ path: 'fresh', truncated: true }];
  };
  await f.start();
  for (let i = 0; i < 16; i++) f.emit('session.tool.success', { id: 'tool-' + i, name: 'apply_patch' });
  assert.equal(reads, 1);
  f.emit('session.execution.succeeded');
  await flush();
  assert.equal(reads, 1);
  assert.equal(f.done.length, 0);
  release([{ path: 'outdated' }]);
  await flush();
  assert.equal(reads, 2);
  assert.deepEqual(f.diffs, [[{ path: 'fresh', truncated: true }]]);
  assert.match(f.warnings[0], /不完整/);
  assert.equal(f.done.length, 1);
});

test('dirty native snapshots are refreshed once, failure warns without erasing earlier results', async t => {
  const f = setup(t);
  let release;
  let reads = 0;
  f.bridge.getSessionDiff = async () => {
    if (++reads === 1) return new Promise(resolve => { release = resolve; });
    if (reads === 2) return [];
    return null;
  };
  await f.start();
  for (let i = 0; i < 4; i++) f.emit('session.tool.success', { id: 'tool-' + i, name: 'write' });
  release([{ path: 'old' }]);
  await flush();
  assert.equal(reads, 2);
  assert.deepEqual(f.diffs, [[{ path: 'old' }], []]);
  f.emit('session.execution.succeeded');
  await flush();
  assert.equal(reads, 3);
  assert.equal(f.diffs.length, 2);
  assert.match(f.warnings.at(-1), /无法取得/);
  assert.equal(f.done.length, 1);
});

test('unacknowledged prompt retains the turn, checks inbox and idle outcome, never retries a POST', async t => {
  const f = setup(t);
  const api = f.bridge.apiRequest;
  let sends = 0;
  f.bridge.apiRequest = async (method,path,body) => {
    if (path.endsWith('/prompt')) {
      sends++;
      f.inbox = [{id:body.id, type:'user', time:{created:Date.now()}}];
      throw new Error('socket hang up');
    }
    return api(method,path,body);
  };
  const h = await f.start();
  assert.equal(f.done.length, 0);
  assert.equal(f.bridge.getResourceState().busy, true);
  assert.equal(await f.bridge.releaseIdle(), false);
  assert.ok(f.events.some(e => /待核实/.test(e.title)));
  assert.equal((await h.steer('do not send')).ok, false);
  f.session.outcome = 'succeeded';
  f.session.time.idle = Date.now();
  f.emit('session.execution.succeeded');
  await f.tick();
  assert.equal(f.done.length, 0, 'an undelivered prompt is still in the inbox');
  f.history = f.inbox;
  f.inbox = [];
  f.session.time.busy = f.session.time.idle + 1;
  f.emit('session.execution.succeeded');
  await f.tick();
  assert.equal(f.done.length, 0);
  f.session.time.idle = f.session.time.busy + 5;
  await f.tick();
  assert.equal(sends, 1);
  assert.match(f.history[0].id, /^msg_/);
  assert.deepEqual(f.ready, [[sid], [sid,f.history[0].id]]);
  assert.deepEqual(f.done.map(x => x.status), ['completed']);
  assert.equal(f.bridge.activeDaemonOps, 0);
  assert.equal(f.bridge.sessionListeners.size, 0);
});

test('an unacknowledged slash command stays pending and can be stopped without a second send', async t => {
  const f = setup(t);
  f.command = () => {throw new Error('timeout');};
  const h = await f.start({ slashCommand:{name:'review',text:''} });
  await f.tick();
  await f.tick();
  assert.equal(f.done.length, 0);
  f.session.time.busy = Date.now();
  f.interrupt = () => ({interrupted:false});
  await assert.rejects(h.interrupt(),/未确认/);
  assert.equal(f.done.length, 0);
  f.interrupt = () => {
    f.session.time.idle = Date.now();
    f.emit('session.execution.interrupted');
    return {interrupted:true};
  };
  await h.interrupt();
  await flush();
  assert.deepEqual(f.done.map(x=>x.status),['aborted']);
  assert.equal(f.calls.filter(c => c.path.endsWith('/command')).length,1);
});

test('SSE compaction failure before POST response is delivered through done without an unhandled rejection', async t => {
  const f = setup(t);
  const api = f.bridge.apiRequest;
  f.bridge.apiRequest = async (method,path,body) => {
    if (path.endsWith('/compact')) {
      f.emit('session.compaction.failed', {error:'fixture failure'});
      await flush();
      return;
    }
    return api(method,path,body);
  };
  const handle = await f.bridge.startCompaction(sid);
  await assert.rejects(handle.done,/fixture failure/);
  assert.equal(f.bridge.activeDaemonOps,0);
  assert.equal(f.bridge.sessionListeners.size,0);
});

test('a lost compaction acknowledgement retains monitoring until the next real outcome', async t => {
  const f = setup(t);
  const api = f.bridge.apiRequest;
  f.history = [{type:'compaction',id:'past',status:'completed'}];
  f.bridge.apiRequest = async (method,path,body) => {
    if (path.endsWith('/compact')) throw new Error('socket hang up');
    return api(method,path,body);
  };
  const h = await f.bridge.startCompaction(sid);
  f.bridge.getSessionContextUsage = async () => ({compactions:12});
  await f.tick();
  assert.equal(f.bridge.activeDaemonOps,1,'missing baseline must not infer success from old counts');
  f.emit('session.compaction.ended');
  assert.equal((await h.done).compactions,12);
  assert.equal(f.bridge.activeDaemonOps,0);
});

test('native cleanup protects a live or referenced tree and does not override an API failure with SQL writes', async t => {
  const prev=process.env.XDG_DATA_HOME;
  const data = mkdtempSync(join(workdir,'db-'));
  process.env.XDG_DATA_HOME=data;
  t.after(() => {
    if (prev===undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME=prev;
  });
  const b=new OpenCodeBridge();
  assert.ok((await b.deleteNativeSession('parent')).error);
  mkdirSync(join(data,'opencode'));
  const db=new DatabaseSync(join(data,'opencode','opencode.db'));
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE session_v2 (id TEXT PRIMARY KEY,parent_id TEXT,time_busy INTEGER,time_idle INTEGER);
    ALTER TABLE session_v2 ADD COLUMN revert TEXT;
    CREATE TABLE session_inbox(session_id TEXT);
    INSERT INTO session_v2(id,parent_id,time_busy,time_idle) VALUES('parent',NULL,100,101),('protected','parent',100,99),('leaf','protected',NULL,NULL)
  `);
  const ids=()=>db.prepare('SELECT id FROM session_v2 ORDER BY id').all().map(r=>r.id);
  assert.ok((await b.deleteNativeSession('parent',()=>true)).error);
  db.exec('UPDATE session_v2 SET time_idle=101');
  for(const condition of ["INSERT INTO session_inbox VALUES('leaf')","UPDATE session_v2 SET revert='{}' WHERE id='leaf'"]){
    db.exec(condition);
    assert.ok(b.pendingNativeSessions().has('parent'));
    assert.ok((await b.deleteNativeSession('parent',()=>true)).error);
    assert.equal(ids().length,3);
    db.exec('DELETE FROM session_inbox; UPDATE session_v2 SET revert=NULL');
  }
  assert.ok((await b.deleteNativeSession('parent',()=>false)).error);
  b.isServerAlive=()=>true;
  let attempts=0;
  b.apiRequest=async()=>{attempts++;throw Error('HTTP 409')};
  assert.ok((await b.deleteNativeSession('parent',()=>true)).error);
  assert.deepEqual(ids(),['leaf','parent','protected']);
  assert.equal((await b.deleteNativeSession('parent',id=>id==='parent')).ok,true);
  assert.equal(attempts,1);
  assert.deepEqual(ids(),['leaf','protected']);
  assert.equal(db.prepare("SELECT parent_id FROM session_v2 WHERE id='protected'").get().parent_id,null);
  b.isServerAlive=()=>false;
  await b.shutdownAndWait();
});

test('a stale poll cannot complete a follow-up, including steers delivered ahead of the queue', async t => {
  const f = setup(t);
  const h = await f.start();
  const api = f.bridge.apiRequest;
  const ids = ['queued','priority'];
  let stalePoll;
  f.bridge.apiRequest = async (method,url,body) => {
    if (url.endsWith('/prompt')) return {data:{id:ids.shift(), sessionID:sid}};
    if (url.endsWith('/message/priority')) return {data:{id:'priority', type:'user', time:{created:now}}};
    if (url === root && !stalePoll) {
      return new Promise(resolve => {
        stalePoll = () => resolve({data:{id:sid, outcome:'succeeded',time:{idle:Date.now()+10}}});
      });
    }
    return api(method,url,body);
  };
  await f.tick();
  await h.steer('wait','queue');
  stalePoll();
  await flush();
  assert.equal(f.done.length,0);
  await h.steer('now','steer');
  const now = Date.now();
  f.session.time = { busy:now, idle:now+5 };
  f.session.outcome = 'succeeded';
  f.history = [{type:'user',id:'msg_user',time:{created:1}}];
  await f.tick();
  assert.equal(f.done.length,0, 'the queue has not reached history');
  f.history.push({type:'user',id:'priority',time:{created:now}},{type:'user',id:'queued',time:{created:now+1}});
  f.inbox = [{type:'user',id:'queued'}];
  f.emit('session.execution.succeeded');
  await flush();
  assert.equal(f.done.length,0);
  f.inbox = [];
  f.emit('session.execution.succeeded');
  await flush();
  assert.equal(f.done[0].status,'completed');
  assert.deepEqual(f.ready.at(-1),[sid,'queued']);
});

test('stop cancels only verified, still-pending OpenCode inbox IDs and rechecks the queue', async t => {
  const f = setup(t);
  const h = await f.start();
  const api = f.bridge.apiRequest;
  const deleted = [];
  f.bridge.apiRequest = async (method,url,body) => {
    if (url.endsWith('/prompt')) return {data:{id:'mine',sessionID:sid}};
    if (method==='DELETE' && url.startsWith(root+'/inbox/')) {
      const id = url.split('/').at(-1);
      deleted.push(id);
      f.inbox = f.inbox.filter(x=>x.id!==id);
      return;
    }
    return api(method,url,body);
  };
  await h.steer('second','queue');
  f.inbox = [{id:'mine',type:'user'},{id:'another',type:'user'}];
  f.interrupt = () => {
    f.session.time = {idle:Date.now()};
    f.session.outcome = 'interrupted';
    f.emit('session.execution.interrupted');
    return {interrupted:true};
  };
  await assert.rejects(h.interrupt(),/未确认/);
  assert.deepEqual(deleted,['mine']);
  assert.equal(f.done.length,0);
  f.inbox = [];
  await f.tick();
  assert.equal(f.done[0].status,'aborted');
  assert.equal(f.bridge.getResourceState().busy,false);
});

test('pending OpenCode approvals cannot be answered twice or during an outstanding stop', async t => {
  const f = setup(t);
  const h = await f.start();
  f.emit('permission.asked', {id:'per_2',action:'edit'});
  const question = f.questions[0].questionId;
  let fail;
  f.interrupt = () => new Promise((_,reject) => { fail = reject; });
  const stopping = h.interrupt();
  assert.equal(await h.answerQuestion(question,'once'),false);
  fail(new Error('network busy'));
  await assert.rejects(stopping,/未确认/);
  const answers = await Promise.all([h.answerQuestion(question,'reject'),h.answerQuestion(question,'once')]);
  assert.deepEqual(answers,[true,false]);
  assert.equal(f.calls.filter(c=>c.path.endsWith('/reply')).length,1);
});

test('a lost queue receipt can still be cancelled by its preassigned native ID only', async t => {
  const f = setup(t);
  const h = await f.start();
  const api = f.bridge.apiRequest;
  let requested;
  const cancelled = [];
  f.bridge.apiRequest = async (method, path, body) => {
    if (path === root + '/prompt') {
      requested = body.id;
      f.inbox = [
        { type:'user', id:body.id, sessionID:sid, time:{created:Date.now()} },
        { type:'user', id:'msg_elsewhere', sessionID:sid, time:{created:Date.now()} },
      ];
      throw new Error('connection dropped after enqueue');
    }
    if (method === 'DELETE' && path.startsWith(root + '/inbox/')) {
      const id = path.split('/').at(-1);
      cancelled.push(id);
      f.inbox = f.inbox.filter(m=>m.id!==id);
      return;
    }
    return api(method, path, body);
  };
  await assert.rejects(h.steer('extra', 'queue'), /待核实/);
  assert.match(requested, /^msg_[0-9a-f]{32}$/);
  assert.notEqual(f.calls.find(c=>c.path===root+'/prompt').body.id, requested);
  f.interrupt = () => {
    f.session.time = { idle:Date.now() };
    f.session.outcome = 'interrupted';
    f.emit('session.execution.interrupted');
    return {interrupted:true};
  };
  await assert.rejects(h.interrupt(), /停止未确认/);
  assert.deepEqual(cancelled, [requested]);
  assert.deepEqual(f.inbox.map(m=>m.id), ['msg_elsewhere']);
  assert.equal(f.done.length, 0);
  f.inbox = [];
  await f.tick();
  assert.equal(f.done[0].status, 'aborted');
});

test('a preexisting inbox, pending revert or busy foreign session cannot be awakened by another operation', async t => {
  const f = setup(t);
  for (const [field,expected] of [['inbox', /收件箱/], ['revert', /暂存回滚/], ['busy', /仍在运行/]]) {
    f.session.revert = field === 'revert' ? {messageID:'msg_old',files:[]} : undefined;
    f.session.time = field === 'busy' ? {busy:Date.now()} : {};
    f.inbox = field === 'inbox' ? [{type:'user',id:'msg_old'}] : [];
    for (const slashCommand of [undefined,{name:'review',text:''}]) {
      await f.start({resumeSessionId:sid, slashCommand, agent:'plan', model:'local/example'});
      assert.equal(f.done.at(-1).status, 'failed');
      assert.match(f.done.at(-1).error,expected);
    }
    await assert.rejects(f.bridge.startCompaction(sid),expected);
    await assert.rejects(f.bridge.forkSession(sid),expected);
  }
  assert.ok(f.calls.every(c=>c.method==='GET'), 'must not modify or interrupt other native work');
  assert.equal(f.bridge.getResourceState().busy,false);
});

test('an active user stop and shutdown share one native interrupt before closing the process manager', async t=>{
  const f=setup(t);
  const turn=await f.start();
  let release;
  f.interrupt=()=>new Promise(resolve=>{release=()=>{
    f.session.time={idle:Date.now()};
    f.session.outcome='interrupted';
    f.emit('session.execution.interrupted');
    resolve({interrupted:true});
  }});
  const stopping=turn.interrupt();
  const closing=f.bridge.shutdownAndWait(200);
  assert.equal(f.bridge.shutdownAndWait(),closing);
  assert.equal(f.bridge.processes.closing,false);
  assert.throws(()=>f.bridge.startTurn({},{}),/关闭/);
  release();
  await Promise.all([stopping,closing]);
  assert.equal(f.calls.filter(c=>c.path===root+'/interrupt').length,1);
  assert.deepEqual(f.done.map(m=>m.status),['aborted']);
  assert.equal(f.bridge.stopUnconfirmed('d1'),false);
  assert.equal(f.bridge.processes.closing,true);
});

test('shutdown still reaps an unresponsive daemon and records the missing stop confirmation', {timeout:2000}, async t=>{
  const f=setup(t);
  await f.start();
  f.interrupt=()=>new Promise(()=>{});
  await f.bridge.shutdownAndWait(30);
  assert.equal(f.bridge.processes.closing,true);
  assert.equal(f.bridge.stopUnconfirmed('d1'),true);
  assert.deepEqual(f.done.map(m=>m.status),['aborted']);
  assert.equal(f.bridge.getResourceState().busy,false);
});

test('OpenCode appends tail text, reassembles corrections, and flushes outstanding plans on finish', async t => {
  const f = setup(t);
  await f.start();
  const a = {assistantMessageID:'msg_a', ordinal:1};
  const b = {assistantMessageID:'msg_b', ordinal:0};
  f.emit('session.text.delta', {...a, delta:'part'});
  f.emit('session.text.delta', {...a, delta:' two'});
  f.emit('session.text.delta', {...a, ordinal:0, delta:'first'});
  f.emit('session.text.delta', {...b, delta:''});
  f.emit('session.text.delta', {...b, delta:'- [x] read'});
  f.emit('session.text.ended', {...a, text:'second'});
  f.emit('session.text.delta', {...a, delta:'ignore'});
  f.emit('session.text.delta', {...b, delta:'\n- [~] verify'});
  assert.deepEqual(f.texts.slice(0,3), ['part', 'part two', 'first\npart two']);
  const expected = 'first\nsecond\n\n- [x] read\n- [~] verify';
  assert.equal(f.texts.at(-1), expected);
  f.emit('session.execution.succeeded');
  await flush();
  assert.equal(f.done[0].text, expected);
  assert.deepEqual(f.plans.at(-1), [{step:'read',status:'completed'}, {step:'verify',status:'in_progress'}]);
});

test('native model metadata comes from this OpenCode step, including agent overrides',async t=>{
  const f=setup(t);
  f.history.push({type:'assistant',id:'previous',model:{providerID:'provider',id:'old'}});
  await f.start({resumeSessionId:sid});
  const data={assistantMessageID:'new',model:{providerID:'lab',id:'team/actual',variant:'max'},agent:'orchestrator'};
  f.emit('session.step.started',{...data,assistantMessageID:'previous'});
  f.emit('session.step.started',data,{created:1});
  f.emit('session.step.started',{...data,model:{id:'unknown'}});
  assert.deepEqual(f.models,[]);
  f.emit('session.step.started',data);
  assert.deepEqual(f.models,[['lab/team/actual','max','orchestrator']]);
  f.emit('session.execution.succeeded');
  await flush();
  assert.equal(f.models.length,1);
});

test('native model metadata recovers from a fresh assistant message after a missed step',async t=>{
  const f=setup(t);
  await f.start();
  f.history.push({type:'assistant',id:'latest',time:{created:Date.now()},model:{providerID:'lab',id:'actual',variant:'high'},agent:'build'});
  f.emit('session.execution.succeeded');
  await flush();
  assert.deepEqual(f.models,[['lab/actual','high','build']]);
});

test('compacted text segments preserve order, corrections and final native replacement',async t=>{
  const f=setup(t);await f.start();
  const emit=(id,ordinal,text)=>f.emit('session.text.ended',{assistantMessageID:id,ordinal,text});
  emit('msg_a',1,'later');emit('msg_b',0,'b');emit('msg_a',0,'first');
  assert.equal(f.texts.at(-1),'first\nlater\n\nb');
  emit('msg_a',1,'corrected text');emit('msg_a',0,undefined);
  f.emit('session.text.delta',{assistantMessageID:'msg_c',ordinal:0,delta:'new'});
  f.emit('session.text.delta',{assistantMessageID:'msg_c',ordinal:0,delta:'er'});
  emit('msg_b',0,'');emit('msg_c',0,undefined);
  assert.equal(f.texts.at(-1),'first\ncorrected text\n\nnewer');
  f.history.push({id:'msg_c',type:'assistant',time:{created:Date.now()},content:[{type:'text',text:'latest native answer'}]});
  f.emit('session.execution.succeeded');await flush();
  assert.equal(f.done[0].text,'first\ncorrected text\n\nlatest native answer');
  assert.equal(f.bridge.sessionListeners.size,0);
});

test('usage should not be overwritten with context', async t=>{
 const f=setup(t);
 f.bridge.getSessionContextUsage=async()=>({usedTokens:18000,lastOutput:80,lastReasoning:10,cacheRead:0,cacheWrite:0});
 await f.start();
 f.emit('session.usage.updated',{tokens:{input:1000,output:80,reasoning:10,cache:{read:0,write:0}},cost:0.035});
 await flush();
 f.emit('session.execution.succeeded'); await flush();
 assert.equal(f.usage.at(-1).tokens.total,1090); assert.equal(f.usage.at(-1).tokens.costUsd,0.035); assert.equal(f.usage.at(-1).tokens.input,1000);
});

test('priority receipt lost, existing queued input delivered last', async t=>{
 const f=setup(t);const h=await f.start();
 const api=f.bridge.apiRequest;
 let queued, urgent, queries=0;
 f.bridge.apiRequest=async(method,url,body)=>{
  if(url.endsWith('/prompt')){
   if(body.delivery==='queue'){queued=body.id;return {data:{id:queued,sessionID:sid}};}
   urgent=body.id;throw Error('timeout');
  }
  if(urgent&&url.endsWith('/message/'+urgent)){queries++;return {data:f.history.find(m=>m.id===urgent)};}
  return api(method,url,body);
 };
 await h.steer('later','queue');
 await assert.rejects(h.steer('first','steer'),/待核实/);
 const now=Date.now();
 f.history=[{type:'user',id:'msg_user',time:{created:1}},{type:'user',id:urgent,time:{created:now}},{type:'user',id:queued,time:{created:now+1}}];
 f.inbox=[];f.session.time={busy:now+1,idle:now+5};f.session.outcome='succeeded';
 f.emit('session.execution.succeeded');await flush();
 for(let i=0;i<10;i++)await f.tick();
 assert.ok(queries>0);
 assert.equal(f.done[0]?.status,'completed');
 assert.equal(f.bridge.getResourceState().busy,false);
});

test('OpenCode resume deducts prior session counters and separates context from usage',async t=>{
  const f=setup(t);
  f.session.tokens={input:1000,output:90,cache:{read:10,write:20}};
  f.session.cost=0.03;
  await f.start({resumeSessionId:sid});
  f.session.tokens={input:2000,output:180,cache:{read:20,write:40}};
  f.session.cost=0.06;
  f.bridge.getSessionContextUsage=async()=>({usedTokens:32000});
  f.emit('session.execution.succeeded');await flush();
  const last=f.usage.at(-1);
  assert.equal(last.tokens.total,1120);
  assert.equal(last.tokens.costUsd,0.03);
  assert.equal(last.ctx.usedTokens,32000);
});

for(const resume of [false,true])test('v143 stale provider is rejected before any session write, resume='+resume,async t=>{
  const f=setup(t);
  await f.start({model:'opencode/deepseek-v4.1-flash-fast',resumeSessionId:resume?sid:undefined});
  assert.equal(f.calls.some(c=>c.method==='POST'),false);
  assert.match(f.done[0]?.error,/opencode\/deepseek-v4\.1-flash-fast.*重新选择/);
  assert.match(f.done[0].error,/opencode-go\//);
});
test('v143 exact OpenCode Go provider and nested custom IDs are never rewritten',async t=>{
  for(const [providerID,id] of [['opencode-go','deepseek-v4.1-flash-fast'],['custom','ns/model']]){
    const f=setup(t);
    await f.start({model:providerID+'/'+id,variant:'high'});
    assert.deepEqual(f.calls.find(c=>c.path==='/api/session')?.body.model,{providerID,id,variant:'high'});
    assert.ok(f.calls.some(c=>c.path.endsWith('/prompt')));
    f.emit('session.execution.succeeded');await flush();
  }
});
test('v143 unsupported variant and model disappearance during session creation never send a prompt',async t=>{
  for(const variant of ['old','high']){
    const f=setup(t);
    const api=f.bridge.apiRequest;
    f.bridge.apiRequest=async(m,p,b)=>{
      if(p==='/api/session')f.availableModels=[];
      return api(m,p,b);
    };
    await f.start({model:'custom/ns/model',variant});
    assert.equal(f.calls.some(c=>c.path==='/api/session'),variant==='high');
    assert.ok(!f.calls.some(c=>c.path.endsWith('/prompt')));
    assert.match(f.done[0]?.error,/不可用|已失效/);
  }
});

for(const mode of ['wrong-provider','retired-variant','valid'])test('v143 inherited Agent selection: '+mode,async t=>{
  const f=setup(t),api=f.bridge.apiRequest;
  const model={providerID:'opencode-go',id:'deepseek-v4.1-flash-fast',variant:mode==='retired-variant'?'retired':'high'};
  f.bridge.apiRequest=async(m,url,body)=>{
    if(url.startsWith('/api/agent?'))return {data:[{id:'build',mode:'primary',model}]};
    const result=await api(m,url,body);
    if(url==='/api/session')result.data.model=mode==='wrong-provider'?{...model,providerID:'opencode'}:model;
    return result;
  };
  await f.start({agent:'build'});
  assert.equal(f.calls.some(c=>c.path.endsWith('/prompt')),mode==='valid');
  if(mode==='valid'){
    assert.equal(f.calls.find(c=>c.path==='/api/session').body.model,undefined);
    f.emit('session.execution.succeeded');await flush();
  }else assert.equal(f.done[0]?.status,'failed');
});

for (const change of ['rules','directory','inbox','busy','revert','agent']) {
  test('OpenCode resume revalidates changed '+change+' after setting the Agent',async t=>{
    const f=setup(t);
    f.session.agent='plan';
    await f.start({mode:'read-only'});
    f.emit('session.execution.succeeded');
    await flush();
    f.calls.length=0;
    const api=f.bridge.apiRequest;
    f.bridge.apiRequest=async(method,url,body)=>{
      const result=await api(method,url,body);
      if(method==='POST' && url===root+'/agent'){
        if(change==='rules')f.session.permissions=undefined;
        if(change==='directory')f.session.location={directory:tmpdir()};
        if(change==='inbox')f.inbox=[{type:'user',id:'another'}];
        if(change==='busy')f.session.time.busy=Date.now();
        if(change==='revert')f.session.revert={messageID:'reverted'};
        if(change==='agent')f.session.agent='build';
      }
      return result;
    };
    await f.start({mode:'read-only',resumeSessionId:sid});
    assert.ok(!f.calls.some(c=>c.path.endsWith('/prompt')),'unexpected prompt');
    assert.equal(f.done.at(-1)?.status,'failed');
  });
}

test('OpenCode explicit manual model does not skip the resumed native permission check',async t=>{
  const f=setup(t);
  f.session.permissions=[{action:'*',resource:'*',effect:'allow'}];
  await f.start({resumeSessionId:sid,model:'custom/ns/model'});
  assert.ok(!f.calls.some(c=>c.method==='POST'),'unexpected mutation');
  assert.match(f.done[0]?.error,/权限/);
});

for (const mode of ['read-only','write'])test('OpenCode stable explicit '+mode+' session can resume with matching grants',async t=>{
  const f=setup(t);
  const agent=mode==='read-only'?'plan':'build';
  const opts={mode,agent,model:'custom/ns/model',variant:'high'};
  f.session.agent=agent;
  await f.start(opts);
  f.emit('session.execution.succeeded');await flush();
  await f.start({...opts,resumeSessionId:sid});
  assert.equal(f.calls.filter(c=>c.path.endsWith('/prompt')).length,2);
  f.emit('session.execution.succeeded');await flush();
  assert.deepEqual(f.done.map(d=>d.status),['completed','completed']);
});

for(const detail of ['missing','matching','different'])test('a short creation receipt requires a confirmed Agent in the full session: '+detail,async t=>{
  const f=setup(t),api=f.bridge.apiRequest;
  f.bridge.apiRequest=async(method,url,body)=>{
    const res=await api(method,url,body);
    if(url!=='/api/session')return res;
    f.session.agent=detail==='missing'?undefined:detail==='matching'?'build':'other';
    return {data:{id:sid}};
  };
  await f.start({agent:'build',model:'custom/ns/model'});
  assert.equal(f.calls.some(c=>c.path.endsWith('/prompt')),detail==='matching');
  if(detail==='matching'){f.emit('session.execution.succeeded');await flush();}
  assert.equal(f.done.at(-1)?.status,detail==='matching'?'completed':'failed');
});

for(const change of ['agent','permissions','inbox','cancel','none'])test('OpenCode revalidates consent after the async handoff: '+change,async t=>{
  const f=setup(t),api=f.bridge.apiRequest;
  f.session.agent='plan';
  const opts={agent:'plan',mode:'read-only',model:'custom/ns/model'};
  await f.start(opts);f.emit('session.execution.succeeded');await flush();
  f.calls.length=0;
  let allowed=true,afterPermit=false;
  f.bridge.apiRequest=async(method,url,body)=>{
    if(afterPermit && change==='cancel' && url===root)allowed=false;
    return api(method,url,body);
  };
  await f.start({...opts,resumeSessionId:sid,assertBeforePrompt:async()=>{
    if(change==='agent')f.session.agent=undefined;
    if(change==='permissions')f.session.permissions=undefined;
    if(change==='inbox')f.inbox=[{type:'user',id:'other'}];
    afterPermit=true;
  },assertBeforeSubmit:()=>allowed});
  assert.equal(f.calls.some(c=>c.path.endsWith('/prompt')),change==='none');
  if(change==='none'){f.emit('session.execution.succeeded');await flush();}
  assert.equal(f.done.at(-1)?.status,change==='none'?'completed':change==='cancel'?'aborted':'failed');
});
