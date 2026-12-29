import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { after, test } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const tmp = mkdtempSync(join(tmpdir(), 'supervisor-codex-'));
const previousHome = process.env.CODEX_HOME;
process.env.CODEX_HOME = tmp;
after(() => {
  if (previousHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = previousHome;
  rmSync(tmp, { recursive: true, force: true });
});
const outfile = join(tmp, 'bridge.mjs');
await build({
  entryPoints: [fileURLToPath(new URL('../src/codex-bridge.ts', import.meta.url))],
  bundle: true, platform: 'node', format: 'esm', target: 'node22', outfile,
});
const { CodexBridge } = await import(pathToFileURL(outfile));

const threadId = '10000000-1000-4000-8000-100000000001';
const turnId = 'turn1';
const notification = (method, fields = {}) => ({ method, params: { threadId, turnId, ...fields } });
const request = (id, method, fields = {}) => ({ id, ...notification(method, fields) });
const item = (phase, item) => notification('item/' + phase, { item });
const completed = (text, thread = threadId, turn = turnId) => ({
  method: 'turn/completed',
  params: { threadId: thread, turn: {
    id: turn, status: 'completed', items: [{ type: 'agentMessage', phase: 'final_answer', text }],
  } },
});

// Replace the process boundary with deterministic pipes. A write contains exactly
// one stdout chunk, so packed responses do not depend on OS pipe scheduling.
function mockServer(t, onRequest) {
  const bridge = new CodexBridge();
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    exitCode: null, signalCode: null,
  });
  const close = () => {
    if (child.exitCode !== null) return;
    child.exitCode = 0;
    child.stdout.end();
    child.emit('exit', 0);
    child.emit('close', 0);
  };
  child.stdin.once('end', close);
  t.after(close);
  bridge.detectCli = bridge.detectCliAsync = () => ({ path: 'mock-only' });
  bridge.spawnAppServer = () => child;
  const messages = [];
  const write = (...frames) => child.stdout.write(frames.map(f => JSON.stringify(f) + '\n').join(''));
  child.stdin.on('data', line => {
    const msg = JSON.parse(line);
    messages.push(msg);
    if (!msg.method || msg.id == null) return;
    queueMicrotask(() => onRequest(msg, write));
  });
  return { bridge, write, messages };
}

async function launch(t, options = {}, { thread = {}, start } = {}) {
  const server = mockServer(t, (msg, write) => {
    if (msg.method === 'thread/start' || msg.method === 'thread/resume') {
      write({ id: msg.id, result: { thread: { id: threadId }, ...thread } });
    } else if (msg.method === 'turn/start') {
      const reply = { id: msg.id, result: { turn: { id: turnId, status: 'inProgress' } } };
      if (start) start(write, reply);
      else write(reply);
    } else {
      write({ id: msg.id, result: {} });
    }
  });
  const log = { usage: [], models: [], ready: [], events: [], diffs: [], questions: [], resolved: [], text: [], plans: [], done: [] };
  const handle = server.bridge.startTurn({
    dispatchId: 'test', prompt: 'test', workdir: tmp, mode: 'write', ...options,
  }, {
    onSessionReady: (...args) => log.ready.push(args),
    onModel: (...args) => log.models.push(args),
    onEvent: ev => log.events.push(ev),
    onDiffs: diffs => log.diffs.push(...diffs),
    onUsage(ctx,tokens) {log.usage.push({ctx,tokens})}, onCompaction() {},
    onTextDelta: text => log.text.push(text),
    onPlanUpdate: steps => log.plans.push(steps),
    onQuestion: q => log.questions.push(q),
    onQuestionResolved: id => log.resolved.push(id),
    onDone: (status, text, error) => log.done.push({ status, text, error, ready: log.ready.length }),
  });
  await tick();
  return { ...server, handle, ...log };
}

test('Codex keeps live text immediate and reads fallback plans from the terminal snapshot', async t => {
  const f = await launch(t);
  const text = '- [x] review\n- [ ] test';
  f.write(notification('item/agentMessage/delta', { itemId: 'one', delta: 'early' }),
    notification('item/agentMessage/delta', { itemId: 'one', delta: ' text' }),
    completed(text));
  await tick();
  assert.deepEqual(f.text, ['early', 'early text']);
  assert.equal(f.done[0].text, text);
  assert.deepEqual(f.plans, [[{step:'review',status:'completed'}, {step:'test',status:'pending'}]]);
});

test('a missing list of supported reasoning levels remains unknown', async () => {
  const bridge = new CodexBridge();
  bridge.detectCliAsync = async () => ({path:'mock-only'});
  bridge.withRpcSession = async (_cwd, run) => run(async method => method === 'model/list'
    ? { data: [{ id:'unknown' }, { id:'known', supportedReasoningEfforts:[{reasoningEffort:'persistent'}] }] }
    : {});
  const result = await bridge.runInspect(tmp, false, () => {});
  assert.deepEqual(result.models.map(m => m.efforts), [[], ['persistent']]);
});

test('Codex full access keeps CLI approval defaults and forwards explicit policies on start and resume', async t => {
  for (const resumeSessionId of [undefined, threadId]) {
    for (const approval of ['inherit', undefined, 'on-request', 'untrusted', 'never']) {
      const f = await launch(t, { sandbox: 'danger-full-access', approval, resumeSessionId });
      const thread = f.messages.find(m => m.method === (resumeSessionId ? 'thread/resume' : 'thread/start'));
      const turn = f.messages.find(m => m.method === 'turn/start');
      assert.equal(thread.params.sandbox, 'danger-full-access');
      for (const msg of [thread, turn]) {
        if (approval === 'inherit' || approval === undefined) {
          assert.ok(!('approvalPolicy' in msg.params), msg.method + ' must let the CLI resolve approval');
        } else {
          assert.equal(msg.params.approvalPolicy, approval);
        }
      }
      f.write(completed('done'));
      await tick();
      assert.equal(f.done[0].status, 'completed');
    }
  }
});

test('read-only caps both new and resumed turns and denies escalation callbacks', async t => {
  for (const opts of [
    { mode: 'read-only', sandbox: 'workspace-write', approval: 'on-request' },
    { mode: 'read-only', sandbox: 'danger-full-access', approval: 'untrusted', resumeSessionId: threadId },
    { mode: 'write', sandbox: 'read-only', approval: 'on-request' },
  ]) {
    const f = await launch(t, opts);
    const thread = f.messages.find(m => m.method === (opts.resumeSessionId ? 'thread/resume' : 'thread/start'));
    const turn = f.messages.find(m => m.method === 'turn/start');
    assert.equal(thread.params.sandbox, 'read-only');
    assert.equal(thread.params.approvalPolicy, 'never');
    assert.equal(turn.params.approvalPolicy, 'never');
    assert.deepEqual(turn.params.sandboxPolicy, { type: 'readOnly', networkAccess: false });
    f.write(
      request(10, 'item/fileChange/requestApproval'),
      request(11, 'item/commandExecution/requestApproval'),
      request(12, 'item/permissions/requestApproval', { permissions: { fileSystem: { write: ['/sample'] } } }),
      { id: 13, method: 'applyPatchApproval', params: { conversationId: threadId } },
      completed('done'),
    );
    assert.equal(f.questions.length, 0);
    const replies = f.messages.filter(m => m.id >= 10).map(m => m.result);
    assert.deepEqual(replies.slice(0, 3), [{ decision: 'decline' }, { decision: 'decline' }, { permissions: {}, scope: 'turn' }]);
    assert.ok(replies[3].decision.denied);
    await tick();
    assert.equal(f.done[0].status, 'completed');
  }
});

test('conflicting server policy or wrong resumed ID prevents turn/start', async t => {
  for (const thread of [{ sandbox: { type: 'workspaceWrite' } }, { approvalPolicy: 'on-request' }, { thread: { id: 'other' } }]) {
    const f = await launch(t, { mode: 'read-only', resumeSessionId: threadId }, { thread });
    assert.equal(f.messages.some(m => m.method === 'turn/start'), false);
    assert.equal(f.done[0].status, 'failed');
  }
});

test('session binds before packed completion and ignores unrelated turns, text, approvals and terminal events', async t => {
  const f = await launch(t, {}, { start: (write, reply) => write(
    notification('item/agentMessage/delta', { itemId: 'one', delta: 'early' }),
    completed('previous', threadId, 'turn0'),
    reply,
    notification('item/agentMessage/delta', { threadId: 'other', itemId: 'one', delta: 'wrong' }),
    request(12, 'item/tool/requestUserInput', { turnId: 'turn0' }),
    completed('foreign', 'other'),
    completed('current'),
    completed('duplicate'),
  ) });
  assert.deepEqual(f.ready, [[threadId, turnId]]);
  assert.deepEqual(f.text, ['early']);
  assert.equal(f.questions.length, 0);
  assert.ok(f.messages.find(m => m.id === 12).error);
  assert.deepEqual(f.done.map(d => [d.status, d.text, d.ready]), [['completed', 'current', 1]]);
});

test('only successful file changes reach native diffs, and explicit command failures override exit codes', async t => {
  const f = await launch(t);
  const patch = { id: 'p', type: 'fileChange', changes: [{ path: 'absent', kind: { type: 'add' }, diff: '+no' }] };
  f.write(item('started', { ...patch, status: 'inProgress' }),
    item('completed', { ...patch, status: 'declined' }),
    item('completed', { ...patch, id: 'failed', status: 'failed' }));
  assert.deepEqual(f.diffs, []);
  assert.ok(f.events.every(e => !e.changes?.length));
  const command = { type: 'commandExecution', command: 'example' };
  f.write(item('completed', { ...command, id: 'd', status: 'declined', exitCode: null }),
    item('completed', { ...command, id: 'f', status: 'failed', exitCode: 0 }),
    item('completed', { ...command, id: 's', status: 'completed', exitCode: 0 }),
    item('completed', { ...patch, id: 'ok', status: 'completed', changes: [{ path: 'written', kind: { type: 'add' }, diff: '+ok' }] }),
    completed('done'));
  assert.deepEqual(f.diffs.map(d => d.path), ['written']);
  assert.deepEqual(f.events.filter(e => e.kind === 'command').map(e => e.status), ['error', 'error', 'ok']);
  assert.match(f.events.find(e => e.id === 'd').title, /拒绝/);
});

test('file and permission prompts show the latest full scope, including moved files, legacy paths and entry 13', async t => {
  const f = await launch(t, { sandbox: 'workspace-write', approval: 'on-request' });
  const changes = [{ path: 'old.txt', kind: { type: 'update', move_path: 'new.txt' }, diff: 'body' }];
  const entries = Array.from({ length: 13 }, (_, i) => ({ path: { type: 'path', path: '/dir/' + i }, access: 'write' }));
  f.write(
    item('started', { id: 'file', type: 'fileChange', status: 'inProgress', changes: [] }),
    notification('item/fileChange/patchUpdated', { itemId: 'file', changes }),
    request(10, 'item/fileChange/requestApproval', { itemId: 'file', grantRoot: '/root-dir' }),
    request(11, 'item/permissions/requestApproval', { permissions: { fileSystem: { entries } } }),
    { id: 12, method: 'applyPatchApproval', params: { conversationId: threadId,
      fileChanges: Object.fromEntries(entries.map(e => [e.path.path, { type: 'add' }])) } },
  );
  const [file, perm, legacy] = f.questions;
  assert.match(file.prompt, /old\.txt.*new\.txt/);
  assert.match(file.prompt, /本会话.*\/root-dir/);
  assert.deepEqual(file.details.changes, changes);
  assert.ok(!file.prompt.includes('body'));
  assert.ok(perm.prompt.includes('/dir/12') && legacy.prompt.includes('/dir/12'));
  await f.handle.answerQuestion(file.questionId, 'decline');
  await f.handle.answerQuestion(perm.questionId, 'turn');
  assert.deepEqual(f.messages.find(m => m.id === 11).result.permissions.fileSystem.entries, entries);
  f.write(completed('done'));
  assert.match(f.events.at(-1).title, /拒绝/);
  assert.equal(f.events.at(-1).status, 'error');
  assert.deepEqual(f.diffs, []);
});

test('turn snapshot fills missing operation results and never promotes an incomplete patch', async t => {
  const f = await launch(t);
  const action = id => ({ id, type: 'fileChange', status: 'inProgress', changes: [{ path: id, kind: { type: 'add' }, diff: '+ok' }] });
  const end = completed('done');
  end.params.turn.items.push({ ...action('committed'), status: 'completed' });
  f.write(item('started', action('missed')), item('started', action('committed')), end);
  assert.deepEqual(f.diffs.map(d => d.path), ['committed']);
  assert.equal(f.events.findLast(e => e.id === 'committed').status, 'ok');
  assert.match(f.events.findLast(e => e.id === 'missed').title, /未确认/);
});

test('Codex private input and MCP password fields retain sensitivity and only reply on the active channel', async t => {
  const f = await launch(t);
  f.write(request(20, 'item/tool/requestUserInput', { questions: [
    { id: 'private', header: 'private', question: 'enter value', isSecret: true, isOther: false, options: null },
  ] }), request(21, 'mcpServer/elicitation/request', { turnId: null, mode: 'form', requestedSchema: {
    required: ['pw'], properties: { pw: { type: 'string', format: 'password' }, second: { writeOnly: true } },
  } }));
  const [privateInput, form] = f.questions;
  assert.ok(privateInput.fields[0].isSecret && privateInput.fields[0].allowFreeText);
  assert.ok(form.fields.every(field => field.isSecret));
  assert.equal(form.fields[0].required, true);
  assert.equal(form.fields[1].required, false);
  assert.equal(await f.handle.answerQuestion(privateInput.questionId, { private: ['synthetic'] }), true);
  assert.deepEqual(f.messages.find(m => m.id === 20).result.answers, { private: { answers: ['synthetic'] } });
  assert.doesNotMatch(JSON.stringify(f.questions), /synthetic/);
  f.write(completed('done'));
});

test('manual compaction ignores notifications preceding the request or from other threads and turns', async t => {
  const { bridge } = mockServer(t, (msg, write) => {
    if (msg.method === 'thread/resume') write(completed('past'), { id: msg.id, result: {} });
    else if (msg.method === 'thread/compact/start') write(
      { id: msg.id, result: {} },
      { method: 'turn/started', params: { threadId, turn: { id: turnId } } },
      completed('foreign', 'other'),
      completed('old', threadId, 'old'),
      notification('thread/tokenUsage/updated', { tokenUsage: { last: { totalTokens: 42 } } }),
      completed('done'),
    );
    else write({ id: msg.id, result: {} });
  });
  assert.equal((await bridge.compactThread(threadId, tmp)).usedTokens, 42);
});

test('completed output is bounded, patches are separate from timeline summaries, and terminal replay is deduplicated', async t => {
  const f = await launch(t);
  const command = {
    id: 'command', type: 'commandExecution', command: 'fixture',
    aggregatedOutput: 'x'.repeat(128 * 1024) + 'last bytes', exitCode: 0, status: 'completed',
  };
  const patch = {
    id: 'patch', type: 'fileChange', status: 'completed',
    changes: [{ path: 'file', kind: { type: 'add' }, diff: 'a'.repeat(256 * 1024) }],
  };
  const end = completed('done');
  end.params.turn.items.push(command, patch);
  f.write(item('completed', command), item('completed', patch),
    notification('item/commandExecution/outputDelta', { itemId: 'command', delta: 'stale' }), end);
  assert.equal(f.events.length, 2);
  assert.equal(f.events[0].output.length, 8000);
  assert.ok(f.events[0].output.endsWith('last bytes'));
  assert.equal(f.events[1].changes[0].patch, '');
  assert.equal(f.diffs.length, 1);
  assert.ok(f.diffs[0].truncated && f.diffs[0].patch.length === 28_000);
  const git = await launch(t, { gitReview: true });
  git.write(item('completed', patch), completed('done'));
  assert.deepEqual(git.diffs, []);
  assert.equal(git.events[0].changes[0].path, 'file');
  assert.equal(git.events[0].changes[0].patch, '');
});

test('active reasoning stays bounded, streamed commentary does not truncate final answers', async t => {
  const f = await launch(t);
  const payload = '文'.repeat(64 * 1024);
  f.write(notification('item/reasoning/summaryTextDelta', { itemId:'r', delta: payload + 'end' }),
    item('started', { id:'r2', type:'reasoning', summary:['new summary'] }),
    item('completed', { id:'c', type:'agentMessage', phase:'commentary', text:payload }),
    completed(payload));
  assert.equal(f.events[0].text.length, 6000);
  assert.ok(f.events[0].text.endsWith('end'));
  assert.equal(f.events[1].text, 'new summary');
  assert.equal(f.events[2].text.length, 12_000);
  await tick();
  assert.equal(f.done[0].text, payload);
});

test('Codex probes coalesce, closing during lookup prevents late startup, eco suppresses automatic quota work', async t => {
  const before = process.env.AGENT_SUPERVISOR_CODEX_PATH;
  process.env.AGENT_SUPERVISOR_CODEX_PATH = process.execPath;
  t.after(() => {
    if (before === undefined) delete process.env.AGENT_SUPERVISOR_CODEX_PATH;
    else process.env.AGENT_SUPERVISOR_CODEX_PATH = before;
  });
  const b = new CodexBridge();
  let probes = 0;
  b.processes.execFile = async (_cmd, args, _opts, kind) => {
    assert.equal(kind, 'version');
    assert.deepEqual(args, ['--version']);
    probes++;
    return { stdout: 'fake-1.0\n', stderr:'' };
  };
  const results = await Promise.all(Array.from({ length: 6 }, () => b.detectCliAsync(true)));
  assert.equal(probes, 1);
  assert.ok(results.every(r => r.version === 'fake-1.0'));
  let refreshes = 0;
  b.fetchQuota = async () => { refreshes++; };
  b.setResourceMode('eco');
  b.refreshQuotaOnly(tmp);
  assert.equal(refreshes, 0);
  b.setResourceMode('balanced');
  b.inspectDirectory = tmp;
  b.cachedInspect = { configStamp: 'none', status: { available: true }, models: [], fetchedAtMs: Date.now() };
  b.refreshQuotaOnly(tmp);
  b.refreshQuotaOnly(tmp);
  await b.inspect(tmp, false, { skipRefresh: true });
  assert.equal(refreshes, 0);
  await b.inspect(tmp);
  assert.equal(refreshes, 1);
  await tick();
  b.setResourceMode('performance');
  b.quotaLastAttemptMs = 0;
  b.refreshQuotaOnly(tmp);
  assert.equal(refreshes, 2);
  const pending = b.detectCliAsync(true);
  await b.shutdownAndWait();
  assert.equal((await pending).path, null);
  assert.equal(probes, 1);
  assert.throws(() => b.startTurn({ workdir: tmp }, {}), /关闭/);
  await assert.rejects(b.inspect(tmp), /关闭/);
});

test('failed interrupt holds the turn open through forced termination; shutdown waits for close', {
  skip: process.platform === 'win32', timeout: 12000,
}, async t => {
  const file = join(tmp, 'fake-codex');
  writeFileSync(file, '#!' + process.execPath + '\n' + String.raw`
    const reader = require('node:readline').createInterface({input:process.stdin});
    process.on('SIGTERM', () => {});
    setTimeout(() => process.exit(2), 10000);
    reader.on('line', line => {
      const { id, method } = JSON.parse(line);
      if (id == null) return;
      const result = method === 'thread/start' ? { thread: { id: 'sid' } }
        : method === 'turn/start' ? { turn: { id:'tid' } } : {};
      process.stdout.write(JSON.stringify(method === 'turn/interrupt'
        ? { id, error: { message:'fixture refused interrupt' } } : { id, result }) + '\n');
    });
  `, { mode: 0o700 });
  for (const method of ['interrupt', 'shutdown']) {
    const b = new CodexBridge();
    t.after(() => b.shutdownAndWait(50));
    b.detectCli = () => ({ path: file });
    const ready = Promise.withResolvers();
    const done = Promise.withResolvers();
    let doneAtClose = false;
    const h = b.startTurn({ dispatchId:'fixture', prompt:'local fixture', workdir:tmp, mode:'write' }, {
      onSessionReady: ready.resolve,
      onDone(status) {
        doneAtClose = b.processes.list().length === 0;
        done.resolve(status);
      },
    });
    await ready.promise;
    const [{ pid, kind }] = b.processes.list();
    assert.equal(kind, 'turn');
    if (method === 'interrupt') {
      await h.interrupt();
      assert.equal(b.processes.list()[0]?.status, 'stopping');
    } else {
      await b.shutdownAndWait(100);
      assert.ok(doneAtClose);
    }
    assert.equal(await done.promise, 'aborted');
    assert.equal(doneAtClose, true);
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  }
});

test('long turns release raw command frames even when the 260 visible previews remain', () => {
  // Run in a separate VM with explicit GC. Test live heap retention rather
  // than RSS, which depends on allocator and operating-system policies.
  const measured = execFileSync(process.execPath, ['--expose-gc', '--input-type=module', '-e', `
    import { CodexBridge } from '${pathToFileURL(outfile).href}';
    import { EventEmitter } from 'node:events';
    import { PassThrough } from 'node:stream';
    import { setImmediate as tick } from 'node:timers/promises';
    import assert from 'node:assert/strict';
    const threadId = '${threadId}', turnId = '${turnId}';
    const tmp = process.cwd();
    const mockServer = ${mockServer};
    const launch = ${launch};
    const cleanup = [];
    const f = await launch({ after: fn => cleanup.push(fn) });
    const heap = async () => {
      await tick(); global.gc();
      await tick(); global.gc();
      return process.memoryUsage().heapUsed;
    };
    const initial = await heap();
    for (let i = 0; i < 400; i++) {
      f.write({ method:'item/completed', params: { threadId, turnId, item: {
        id: 'entry-' + i, type: 'commandExecution', command:'fixture',
        status:'completed', exitCode:0, aggregatedOutput:i + '-'.repeat(128 * 1024),
      }}});
      if (f.events.length > 260) f.events.shift();
    }
    const delta = await heap() - initial;
    assert.equal(f.events.length, 260);
    assert.equal(f.done.length, 0);
    for (const fn of cleanup) fn();
    console.log(delta);
  `], {
    encoding: 'utf8', cwd: tmp, timeout: 15000,
    env: { HOME:tmp, CODEX_HOME:tmp, USERPROFILE:tmp },
  });
  // Keeping 52 MiB of raw frames or 34 MiB through V8 substring references
  // would both exceed this generous allowance for ~2 MiB of previews.
  assert.ok(Number(measured.trim()) < 12 * 1024 * 1024, measured);
});

test('a native interruption acknowledgement keeps the turn stopping until process-tree cleanup', async t => {
  const f = await launch(t);
  const closed = Promise.withResolvers();
  f.bridge.processes.stop = () => closed.promise;
  await f.handle.interrupt();
  f.write(notification('turn/completed', { turn: { id:turnId, status:'interrupted' } }));
  await tick();
  assert.equal(f.done.length, 0);
  closed.resolve();
  await tick();
  assert.deepEqual(f.done.map(d => d.status), ['aborted']);
});

test('terminal success and failure wait for process-tree cleanup before releasing a turn', async t => {
  for (const status of ['completed', 'failed']) {
    const f = await launch(t);
    const closed = Promise.withResolvers();
    f.bridge.processes.stop = () => closed.promise;
    f.write(notification('turn/completed', { turn: { id:turnId, status } }));
    await tick();
    assert.equal(f.done.length, 0);
    closed.resolve();
    await tick();
    assert.deepEqual(f.done.map(d => d.status), [status]);
  }
});

test('deferred Codex constraints roll back every state DB and preserve both rollouts for retry', t => {
  const cache = mkdtempSync(join(tmp,'cache-'));
  const states = [1, 2].map(i => {
    const db = new DatabaseSync(join(tmp, 'state_' + i + '.sqlite'));
    t.after(() => db.close());
    const file = join(tmp,'test-' + i + '.jsonl');
    writeFileSync(file, '{}');
    db.exec('PRAGMA journal_mode=WAL; CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT)');
    db.prepare('INSERT INTO threads VALUES (?,?)').run(threadId, file);
    return { db, file };
  });
  const db = states[1].db;
  db.exec('CREATE TABLE link(k TEXT REFERENCES threads(id) DEFERRABLE INITIALLY DEFERRED)');
  db.prepare('INSERT INTO link VALUES (?)').run(threadId);
  const failure = new CodexBridge(cache).deleteNativeSession(threadId);
  assert.ok(!failure.ok && failure.error && failure.deletedFiles === 0);
  assert.doesNotMatch(failure.error, /已全部回滚/);
  for (const {db, file} of states) {
    assert.ok(existsSync(file));
    assert.ok(db.prepare('SELECT id FROM threads WHERE id = ?').get(threadId));
  }
  db.exec('DELETE FROM link');
  assert.deepEqual(new CodexBridge(cache).deleteNativeSession(threadId), {ok:true, deletedFiles:2});
  for (const {db, file} of states) {
    assert.ok(!existsSync(file));
    assert.equal(db.prepare('SELECT id FROM threads WHERE id = ?').get(threadId), undefined);
  }
});

test('native model metadata uses Codex thread defaults unless the turn sets an override',async t=>{
  const thread={model:'default-native',reasoningEffort:'high'};
  const first=await launch(t,{},{thread});
  assert.deepEqual(first.models,[['default-native','high']]);
  const second=await launch(t,{resumeSessionId:threadId,model:'new-model',effort:'medium'},{thread});
  assert.deepEqual(second.models,[['new-model','medium']]);
});

for (const prior of [0,8000]) test('turn tokens exclude previous turns and retain all model calls, baseline '+prior,async t=>{
  const f=await launch(t,prior?{resumeSessionId:threadId}:{});
  const sample=(last,total)=>notification('thread/tokenUsage/updated',{tokenUsage:{last:{totalTokens:last},total:{totalTokens:prior+total}}});
  f.write(sample(1100,1100),sample(1700,2800),sample(1700,2800),completed('done'));
  await tick();
  assert.equal(f.usage.at(-1).ctx.usedTokens,1700);
  assert.equal(f.usage.at(-1).tokens.total,2800);
});

test('Codex only reports the configured model or a declared CLI default', async t => {
  const bridge = new CodexBridge();
  t.after(() => bridge.shutdownAndWait());
  bridge.detectCliAsync = async () => ({ path:'mock-only' });
  const config = {};
  let models = [{ id:'only-choice', isDefault:'false' }];
  bridge.withRpcSession = async (_,run) => run(async method =>
    method === 'model/list' ? {data:models} : {config});
  const inspect = () => bridge.runInspect(tmp,false,()=>{});
  assert.equal((await inspect()).status.defaultModel,null);
  models = [...models, { id:'declared',isDefault:true }];
  assert.equal((await inspect()).status.defaultModel,'declared');
  config.model = 'personal/model';
  assert.equal((await inspect()).status.defaultModel,'personal/model');
});

test('Codex rejects repeated cursors and incomplete pagination without caching partial models', async t => {
  const bridge = new CodexBridge();
  t.after(() => bridge.shutdownAndWait());
  bridge.detectCliAsync = async () => ({ path:'mock-only' });
  bridge.setResourceMode('eco');
  let reply, pages;
  bridge.withRpcSession = async (_,run) => run(async (method,{cursor}) => {
    if (method !== 'model/list') return {config:{}};
    pages++;
    return reply(cursor);
  });
  const inspect = schedule => {
    pages=0;
    reply=schedule;
    return bridge.inspect(tmp);
  };
  const good = await inspect(cursor => cursor
    ? {data:[{id:'selected',isDefault:true}]} : {data:[{id:'first'}],nextCursor:'second'});
  assert.deepEqual(good.models.map(m=>m.id), ['first','selected']);
  assert.equal(good.status.defaultModel,'selected');
  good.fetchedAtMs=0;
  for (const [next, expectedPages] of [[()=> 'same',2],[()=> String(pages),16]]) {
    const result=await inspect(()=>({data:[{id:'partial'}],nextCursor:next()}));
    assert.match(result.status.error,/分页/);
    assert.deepEqual(result.models,good.models);
    assert.equal(pages,expectedPages);
  }
  const recovered=await inspect(()=>({data:[{id:'fresh'}]}));
  assert.deepEqual(recovered.models.map(m=>m.id),['fresh']);
  assert.ok(!recovered.status.error);
});

test('Codex quota updates cannot promote a pre-upgrade guessed model to a verified default', async t => {
  const dir = mkdtempSync(join(tmp,'legacy-'));
  const file = join(dir,'codex-inspect-cache.json');
  writeFileSync(file, JSON.stringify({
    directory:dir, configStamp:'none', fetchedAtMs:Date.now(),
    status:{available:true,codexConfigVerified:true,defaultModel:'guessed'},
    models:[{id:'guessed',isDefault:true}],
  }));
  const bridge = new CodexBridge(dir);
  t.after(()=>bridge.shutdownAndWait());
  bridge.setResourceMode('eco');
  const legacy = await bridge.inspect(dir,false,{skipRefresh:true});
  assert.equal(legacy.models[0].id,'guessed');
  assert.ok(!legacy.status.defaultModel && !legacy.models[0].isDefault);
  assert.equal(legacy.fetchedAtMs,0);
  bridge.applyQuota({updatedMs:Date.now()});
  assert.notEqual(JSON.parse(readFileSync(file,'utf8')).catalogVersion,2);
  let lookups=0;
  bridge.runInspect=async()=>{
    lookups++;
    return {status:{available:true,codexConfigVerified:true,defaultModel:'current'},
      models:[{id:'current',isDefault:true}],fetchedAtMs:Date.now()};
  };
  assert.equal((await bridge.inspect(dir)).status.defaultModel,'current');
  assert.equal(lookups,1);
  assert.equal(JSON.parse(readFileSync(file,'utf8')).catalogVersion,2);
  const next = new CodexBridge(dir);
  t.after(()=>next.shutdownAndWait());
  assert.equal((await next.inspect(dir,false,{skipRefresh:true})).status.defaultModel,'current');
});
