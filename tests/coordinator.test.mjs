import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { after, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildSync } from 'esbuild';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'supervisor-coordinator-test-'));
after(() => fs.rmSync(temp, { recursive: true, force: true }));
for (const k in process.env) if (k.startsWith('GIT_')) delete process.env[k];
Object.assign(process.env, {
  HOME: temp, USERPROFILE: temp, GIT_CONFIG_NOSYSTEM: '1',
  AGENT_SUPERVISOR_CONVERSATION_DB: path.join(temp, 'missing.db'),
});
const out = path.join(temp, 'coordinator.mjs');
buildSync({
  stdin: {
    resolveDir: fileURLToPath(new URL('../src/', import.meta.url)),
    contents: "export * from './coordinator.ts'; export * from './store.ts'; export * from './git-review.ts';",
  },
  bundle: true, platform: 'node', format: 'esm', target: 'node22', outfile: out,
});
const { SupervisorCoordinator, SupervisorStore, inspectGitDiff } = await import(pathToFileURL(out));
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
function fixture(t) {
  const data = fs.mkdtempSync(path.join(temp, 'case-'));
  const cwd = path.join(data, 'repo');
  const other = path.join(data, 'outside');
  const pkg = path.join(cwd, 'pkg');
  fs.mkdirSync(pkg, { recursive: true });
  fs.mkdirSync(other);
  const write = (rel, text, root = cwd) => fs.writeFileSync(path.join(root, rel), text);
  const read = (rel, root = cwd) => fs.readFileSync(path.join(root, rel), 'utf8');
  git(cwd, 'init', '-q');
  git(cwd, 'config', 'user.name', 'test');
  git(cwd, 'config', 'user.email', 'test@local');
  write('pkg/file.txt', 'one\n');
  write('main.txt', 'base\n');
  git(cwd, 'add', '.');
  git(cwd, 'commit', '-qm', 'init');
  const scope = { cwd, conversationId: path.basename(data) };
  const brain = path.join(temp, '.gemini', 'antigravity', 'brain', scope.conversationId);
  fs.mkdirSync(brain, { recursive: true });
  const store = new SupervisorStore(data);
  const c = new SupervisorCoordinator(store);
  c.setWorkspaceRoots([cwd]);
  const turns = new Map();
  for (const b of [c.codex, c.opencode]) {
    b.inspect = async () => ({ status: { available: true }, models: [], fetchedAtMs: 1 });
    b.startTurn = (opts, cb) => {
      assert.ok(!turns.has(opts.dispatchId));
      turns.set(opts.dispatchId, { cb, opts });
      cb.onSessionReady(opts.resumeSessionId || 'sid-' + opts.dispatchId, 'msg-' + opts.dispatchId);
      return {
        interrupt: async () => { throw new Error('cannot confirm interrupt'); },
        answerQuestion: async () => true,
      };
    };
  }
  c.codex.refreshQuotaOnly = c.opencode.refreshUsageAfterTurn = () => {};
  t.after(() => {
    c.closeReviews();
    store.close();
  });
  const submit = (id, options = {}) => c.submitDispatch({ ...scope, prompt: 'test', strictWorkspace: true,
    executor: 'codex', dispatchId: id, ...options });
  const done = (id, text = 'done') => turns.get(id).cb.onDone('completed', text);
  const follow = (parent, id, reply = 'follow') => c.continueDispatch({
    ...scope, dispatchId: id, parentDispatchId: parent, reply,
  });
  const diff = id => c.getTaskDiff(id, scope.cwd, scope.conversationId, false, true);
  const receipt = r => JSON.parse(read(r.receiptFile, brain));
  const save = patch => store.saveChatSettings(scope.conversationId, patch);
  return { c, cwd, pkg, other, scope, store, write, read, turns, submit, done, follow, diff, receipt, save };
}

test('each turn has a scoped starting tree and immutable result, without touching the real index', async t => {
  const { cwd, pkg, write, submit, done, follow, diff, store } = fixture(t);
  write('pkg/file.txt', 'staged\n');
  git(cwd, 'add', '.');
  write('pkg/file.txt', 'dirty\n');
  write('pkg/preexisting', 'alpha\n');
  write('outside', 'not part of review');
  const index = fs.readFileSync(path.join(cwd, '.git/index'));
  await submit('first', { cwd: pkg });
  assert.deepEqual((await diff('first')).files, []);
  write('pkg/file.txt', 'new\n');
  write('pkg/preexisting', 'beta\n');
  write('pkg/中文.txt', 'text\n');
  write('main.txt', 'concurrent outside\n');
  done('first');
  const original = await diff('first');
  assert.deepEqual(original.files.map(f => f.path), ['file.txt', 'preexisting', '中文.txt']);
  assert.match(original.files[0].patch, /-dirty\n\+new/);
  assert.match(original.files[1].patch, /-alpha\n\+beta/);
  assert.equal(original.files[2].additions, 1);
  assert.deepEqual(fs.readFileSync(path.join(cwd, '.git/index')), index);
  const revision = store.getDispatch('first').revision;
  await follow('first', 'next');
  write('pkg/later', 'later');
  git(cwd, 'add', 'pkg/later');
  git(cwd, 'commit', '-qm', 'new commit');
  done('next');
  assert.deepEqual((await diff('next')).files.map(f => f.path), ['later']);
  assert.deepEqual(await diff('first'), original);
  assert.equal(store.getDispatch('first').revision, revision);
});

test('added file patches handle final newline, missing newline, empty, executable, binary, renames', t => {
  const { cwd, write } = fixture(t);
  write('end', 'line\n');
  write('no-end', 'line');
  write('empty', '');
  write('script', '#!/bin/sh\n');
  fs.chmodSync(path.join(cwd, 'script'), 0o755);
  write('binary', Buffer.from([0, 1, 2]));
  git(cwd, 'mv', 'main.txt', 'moved.txt');
  const changes = inspectGitDiff(cwd);
  assert.equal(changes.warning, undefined);
  const files = Object.fromEntries(changes.files.map(f => [f.path, f]));
  assert.equal(files.end.additions, 1);
  assert.match(files['no-end'].patch, /No newline at end of file/);
  assert.equal(files.empty.additions, 0);
  assert.match(files.script.patch, /100755/);
  assert.equal(files.binary.kind, 'added');
  assert.equal(files['moved.txt'].oldPath, 'main.txt');
});

test('metadata and warnings survive both preview limits and Git failures', async t => {
  const { cwd, write, submit, done, diff, receipt } = fixture(t);
  for (let i = 0; i < 61; i++) write('new-' + i, 'one\n');
  const small = inspectGitDiff(cwd);
  assert.equal(small.files.length, 61);
  assert.ok(small.warning);
  const job = await submit('big');
  write('main.txt', 'z'.repeat(17 * 1024 * 1024) + '\n');
  done('big');
  const big = await diff('big');
  assert.ok(big.warning && big.files[0].truncated);
  assert.equal(big.files[0].path, 'main.txt');
  assert.equal(receipt(job).diff_warning, big.warning);
  assert.ok(inspectGitDiff(cwd, 'invalid-reference').warning);
});

test('read-only policy is enforced, observed changes and uncompleted steps are preserved', async t => {
  const { turns, write, submit, done, diff, save, store, receipt } = fixture(t);
  save({ codexSandbox: 'danger-full-access', opencodeAgent: 'build' });
  const task = await submit('review', { mode: 'read-only' });
  const { opts, cb } = turns.get('review');
  assert.equal(opts.sandbox, 'read-only');
  assert.equal(opts.approval, 'never');
  cb.onPlanUpdate([{ step: 'verify', status: 'pending' }]);
  write('external-change', 'concurrent edit');
  done('review', 'x'.repeat(13000));
  assert.match((await diff('review')).warning, /只读/);
  assert.equal(store.getDispatch('review').planSteps[0].status, 'pending');
  assert.equal(receipt(task).final_message.length, 13000);
  assert.match(store.listPendingNotifications()[0].message, /get_task_status/);
  await submit('oc', { executor: 'opencode', mode: 'read-only' });
  assert.equal(turns.get('oc').opts.agent, 'plan');
  done('oc');
});

test('old settings and stale roots do not launch; external authorization must be explicit', async t => {
  const { scope, c, store, other, save, submit, done, receipt } = fixture(t);
  const first = save({ codexSandbox: 'workspace-write' });
  const current = save({ codexSandbox: 'read-only' });
  await assert.rejects(submit('stale', { settingsRevision: first.updatedMs }), /配置/);
  c.setWorkspaceRoots([]);
  const waiting = await submit('wait');
  assert.equal(waiting.status, 'pending');
  await c.cancelDispatch('wait', '', scope);
  assert.equal(receipt(waiting).status, 'aborted');
  const externalScope = { ...scope, fromUi: true, cwd: other };
  const external = id => submit(id, { cwd: other });
  await external('ext');
  assert.equal(store.getDispatch('ext').needsWorkspaceConfirmation, true);
  await assert.rejects(c.confirmPendingDispatch('ext', 'codex', externalScope, true, first.updatedMs), /配置/);
  await c.confirmPendingDispatch('ext', 'codex', externalScope, false, current.updatedMs);
  done('ext');
  assert.equal((await external('again')).status, 'pending');
  await c.confirmPendingDispatch('again', 'codex', externalScope, true);
  done('again');
  assert.equal((await external('allowed')).status, 'running');
  done('allowed');
  store.saveChatSettings('_global', { codexSandbox: 'workspace-write' });
  const result = c.saveSettings({ scope: 'global', conversationId: '_global', patch: { codexSandbox: 'read-only' } });
  assert.equal(result.settings.codexSandbox, 'read-only');
});

test('resume replay is scoped, interrupt failures retain ownership, answers stay private', async t => {
  const { c, scope, store, turns, submit, follow, done } = fixture(t);
  await submit('parent');
  done('parent');
  await follow('parent', 'child');
  assert.equal((await follow('parent', 'child')).replayed, true);
  await assert.rejects(follow('parent', 'child', 'different'));
  assert.equal(turns.size, 2);
  const cb = turns.get('child').cb;
  cb.onQuestion({ questionId: 'q', title: 'test', kind: 'user_input', prompt: 'test', options: [], fields: [
    { id: 'secret', label: 'test', isSecret: true },
  ] });
  await assert.rejects(c.cancelDispatch('child', '', scope), /cannot confirm/);
  assert.equal(store.getDispatchStatus('child'), 'running');
  assert.ok(store.isQuestionOpen('q'));
  await c.replyQuestion('q', { secret: ['fake-private-value'] }, scope);
  assert.doesNotMatch(JSON.stringify(store.getQuestion('q')), /fake-private-value/);
  done('child');
  assert.equal(store.getDispatchStatus('child'), 'completed');
});

test('slash commands get a tracked turn; only latest, confirmed messages may be reverted', async t => {
  const { c, scope, turns, submit, done } = fixture(t);
  await submit('oc', { executor: 'opencode' });
  done('oc');
  const result = await c.runOpenCodeAction({ ...scope, dispatchId: 'oc', action: 'command', commandName: '/review', commandArgs: 'file' });
  const id = result.childDispatchId;
  assert.deepEqual(turns.get(id).opts.slashCommand, { name: 'review', text: 'file' });
  const revert = (dispatchId, action, expectedMessageId) => c.runOpenCodeAction({ ...scope, dispatchId, action, expectedMessageId });
  await assert.rejects(revert(id, 'revert_stage'));
  done(id);
  c.opencode.revertSession = async (sid, action, target, dir) => {
    assert.equal(dir, scope.cwd);
    assert.equal(target, 'msg-' + id);
    return { messageId: target, files: ['test'] };
  };
  await assert.rejects(revert('oc', 'revert_stage'));
  const staged = await revert(id, 'revert_stage');
  await assert.rejects(revert(id, 'revert_commit'));
  assert.ok((await revert(id, 'revert_commit', staged.messageId)).ok);
});

function reviewedAction(c, id, scope, action) {
  const preview = c.applyWorktreeChanges(id, action === 'apply' ? 'preview' : 'preview_discard', scope);
  if (!preview.fingerprint) return { ok: false, message: preview.warning || preview.message };
  return c.applyWorktreeChanges(id, action, scope, preview.fingerprint);
}

test('legacy history deletion retains worktrees; explicit cleanup detaches every related turn', async t => {
  const { save, scope, c, store, submit, done, follow, write, read } = fixture(t);
  save({ workspaceMode: 'worktree' });
  for (const id of ['single', 'batch']) {
    const task = await submit(id);
    write('only-copy', 'keep', task.workdir);
    done(id);
    if (id === 'single') await c.deleteTask(id, true, false, scope);
    else await c.clearSessions({ ...scope, cleanupWorktrees: true, deleteNative: false,
      previewFingerprint: c.listDispatchConversations(scope, 'current_chat').fingerprint });
    assert.equal(read('only-copy', task.workdir), 'keep');
  }
  const parent = await submit('parent');
  done('parent');
  await follow('parent', 'child');
  write('committed', 'new', parent.workdir);
  done('child');
  assert.equal(c.applyWorktreeChanges('child', 'apply_and_cleanup', scope).ok, false);
  assert.ok(reviewedAction(c, 'child', scope, 'apply').ok);
  assert.equal(read('committed'), 'new');
  assert.equal(read('committed', parent.workdir), 'new');
  assert.ok(reviewedAction(c, 'child', scope, 'discard').ok);
  for (const id of ['parent', 'child']) assert.equal(store.getDispatch(id).workdir, scope.cwd);
});

test('a subdirectory worktree cannot apply unrelated changes to the rest of a repository', async t => {
  const { cwd, pkg, save, scope, c, submit, done, write, read } = fixture(t);
  save({ workspaceMode: 'worktree' });
  const job = await submit('pkg', { cwd: pkg });
  write('main.txt', 'unrelated', path.dirname(job.workdir));
  write('file.txt', 'wanted', job.workdir);
  done('pkg');
  assert.equal(c.applyWorktreeChanges('pkg', 'preview', scope).ok, false);
  assert.equal(read('main.txt', cwd), 'base\n');
  assert.equal(read('file.txt', job.workdir), 'wanted');
});


test('review rejects replaced directories, skips real Git hooks and limits seeding to authorized paths', async t => {
  const { cwd, pkg, write, submit, save, done, diff, read } = fixture(t);
  write('.git/hooks/post-index-change', '#!/bin/sh\ntouch "' + cwd + '/hook-ran"\n');
  fs.chmodSync(path.join(cwd, '.git/hooks/post-index-change'), 0o755);
  write('pkg/kept.txt', 'keep');
  write('excluded.txt', 'not in scope');
  const inside = inspectGitDiff(pkg);
  assert.deepEqual(inside.files.map(f => f.path), ['kept.txt']);
  assert.ok(!fs.existsSync(path.join(cwd, 'hook-ran')));
  fs.unlinkSync(path.join(cwd, '.git/hooks/post-index-change'));
  save({ workspaceMode: 'worktree' });
  const job = await submit('isolated', { cwd: pkg });
  assert.equal(read('kept.txt', job.workdir), 'keep');
  assert.ok(!fs.existsSync(path.join(job.workdir, '..', 'excluded.txt')));
  done('isolated');
  save({ workspaceMode: 'auto' });
  await submit('renamed', { cwd: pkg });
  fs.renameSync(pkg, pkg + '.original');
  fs.mkdirSync(pkg);
  write('pkg/replaced', 'outside');
  done('renamed');
  const replaced = await diff('renamed');
  assert.ok(replaced.warning?.includes('目录'));
  assert.deepEqual(replaced.files, []);
});

test('atomic launch only reserves a dispatch ID once and a permission downgrade blocks steering', async t => {
  const { c, turns, done, save, scope, submit } = fixture(t);
  const results = await Promise.all([submit('dup'), submit('dup')]);
  assert.deepEqual(results.map(r => r.replayed).sort(), [false, true]);
  assert.equal(turns.size, 1);
  save({ codexSandbox: 'read-only' });
  await assert.rejects(c.steerDispatch({ ...scope, dispatchId: 'dup', message: 'another' }), /写权限/);
  done('dup');
});

test('inspection caches never mix project-local defaults or late replies from another directory', async t => {
  const { cwd, other } = fixture(t);
  const c = new SupervisorCoordinator(new SupervisorStore(fs.mkdtempSync(path.join(temp, 'catalog-'))));
  t.after(() => c.store.close());
  for (const b of [c.codex, c.opencode]) {
    const response = dir => ({
      status: { available: true, defaultModel: dir }, models: [], fetchedAtMs: Date.now(), capabilities: { agents: [] },
    });
    b.scheduleQuotaRefresh = () => {};
    b.refreshStatsBackground = () => {};
    let finishFirst;
    b.runInspect = dir => dir === cwd ? new Promise(resolve => { finishFirst = () => resolve(response(cwd)); })
      : Promise.resolve(response(dir));
    const slow = b.inspect(cwd, true);
    const fast = await b.inspect(other, true);
    finishFirst();
    assert.equal((await slow).status.defaultModel, cwd);
    assert.equal(fast.status.defaultModel, other);
    assert.equal((await b.inspect(other, false, { skipRefresh: true })).status.defaultModel, other);
    b.runInspect = dir => Promise.resolve(response(dir));
    assert.equal((await b.inspect(cwd)).status.defaultModel, cwd);
  }
});

test('an untracked conflict prevents tracked changes, retry can merge text and binary together', async t => {
  const { c, cwd, scope, write, save, submit, read, done } = fixture(t);
  save({workspaceMode:'worktree'});
  const job = await submit('patch');
  write('main.txt', 'from executor\n', job.workdir);
  write('name with space.txt', 'new', job.workdir);
  const bytes = Buffer.from([0, 1, 255, 2]);
  write('logo.bin', bytes, job.workdir);
  done('patch');
  write('name with space.txt', 'unrelated');
  const merge = () => reviewedAction(c, 'patch', scope, 'apply');
  assert.equal(merge().ok, false);
  assert.equal(read('main.txt'), 'base\n');
  assert.equal(read('name with space.txt'), 'unrelated');
  assert.equal(fs.existsSync(path.join(cwd, 'logo.bin')), false);
  fs.unlinkSync(path.join(cwd, 'name with space.txt'));
  const merged = merge();
  assert.equal(merged.ok, true, merged.message);
  assert.equal(read('main.txt'), 'from executor\n');
  assert.deepEqual(fs.readFileSync(path.join(cwd, 'logo.bin')), bytes);
  assert.equal(read('name with space.txt'), 'new');
  assert.equal(fs.existsSync(job.workdir), true);
  assert.ok(reviewedAction(c, 'patch', scope, 'discard').ok);
  assert.equal(fs.existsSync(job.workdir), false);
});

test('unchanged stream and snapshot skip heavy records, including after ownership ends', async t => {
  const { c, store, submit, done, scope, turns } = fixture(t);
  await submit('heavy');
  const cb = turns.get('heavy').cb;
  for (let i = 0; i < 260; i++) {
    cb.onEvent({ id: String(i), ts: i, kind: 'command', output: '界'.repeat(12000) });
  }
  const initial = c.getTaskStream('heavy', 0, scope);
  assert.ok(Buffer.byteLength(JSON.stringify(initial.events)) <= 2 * 1024 * 1024);
  assert.equal(initial.events.at(-1).id, '259');
  const read = store.getDispatch.bind(store);
  let reads = 0;
  store.getDispatch = id => { reads++; return read(id); };
  for (let i = 0; i < 100; i++) assert.ok(!c.getTaskStream('heavy', initial.revision, scope).changed);
  assert.throws(() => c.getTaskStream('heavy', initial.revision, { ...scope, conversationId: 'different' }));
  const snap = await c.buildSnapshot({ ...scope, focusDispatchId: 'heavy' });
  assert.equal(reads, 0);
  const list = store.listDispatches.bind(store);
  let lists = 0;
  store.listDispatches = (...args) => { lists++; return list(...args); };
  assert.equal((await c.buildSnapshot({ ...scope, focusDispatchId:'heavy', lastFingerprint:snap.fingerprint })).changed,false);
  assert.equal(lists,0);
  done('heavy');
  const terminal = read('heavy');
  reads = 0;
  assert.equal(c.getTaskStream('heavy', terminal.revision, scope).changed, false);
  assert.equal(reads,0);
  assert.equal((await c.buildSnapshot({ ...scope, focusDispatchId:'heavy', lastFingerprint:snap.fingerprint })).changed,true);
});

test('short history summaries keep full text searchable and pending prompts intact', async t => {
  const { c, store, submit, done, scope, other } = fixture(t);
  const prompt = 'x'.repeat(16000) + 'needle';
  await submit('summary', { prompt });
  done('summary');
  const results = store.listDispatches({ ...scope, query:'needle', summary:true, filter:()=>true });
  assert.equal(results[0].prompt.length, 400);
  assert.equal(c.getTaskStream('summary',0,scope).prompt,prompt);
  await submit('approval',{cwd:other,prompt});
  assert.equal(store.listDispatches({ ...scope,summary:true }).find(d => d.dispatchId==='approval').prompt,prompt);
});

test('shutdown drains delayed persistence, expires questions and releases private reviews', async t => {
  const { c, turns, store, submit, receipt } = fixture(t);
  const r = await submit('exit');
  const cb = turns.get('exit').cb;
  cb.onQuestion({questionId:'ask',kind:'approval',title:'approval',prompt:'fixture',options:[]});
  cb.onTextDelta('unsaved');
  const a=c.shutdown();
  assert.equal(c.shutdown(),a);
  await a;
  const saved=store.getDispatch('exit');
  assert.equal(saved.status,'aborted');
  assert.equal(saved.finalMessage,'unsaved');
  assert.equal(receipt(r).status,'aborted');
  assert.equal(store.isQuestionOpen('ask'),false);
  assert.equal(store.listPendingNotifications().length,0);
  assert.equal(c.gitReviews.size,0);
  assert.equal(c.persistTimers.size,0);
  assert.equal(c.liveTasks.size,0);
  cb.onTextDelta('late');
  assert.equal(c.liveTasks.size,0);
  assert.throws(()=>c.codex.processes.spawn(process.execPath,['--version'],{},'version'),/关闭/);
});

test('stream deltas preserve replacements, order and evictions and independent chats do not invalidate snapshots',async t=>{
  const {c,store,scope,turns,submit,done}=fixture(t);
  await submit('stream');
  const cb=turns.get('stream').cb;
  for(let i=0;i<260;i++) cb.onEvent({id:'ev'+i,kind:'command',ts:i,output:'x'.repeat(7100)});
  cb.onTextDelta('Text');
  const initial=c.getTaskStream('stream',0,scope);
  const snap=await c.buildSnapshot({...scope,focusDispatchId:'stream'});
  store.createDispatch({...store.getDispatch('stream'),dispatchId:'other-chat',conversationId:'B',status:'completed'});
  const stable=await c.buildSnapshot({...scope,focusDispatchId:'stream',lastFingerprint:snap.fingerprint});
  assert.equal(stable.changed,false);
  cb.onEvent({id:'ev259',kind:'command',ts:259,output:'x'.repeat(7100)+'!'});
  cb.onEvent({id:'ev260',kind:'command',ts:260,output:'new'});
  cb.onTextDelta('Text more');
  const delta=c.getTaskStream('stream',initial.revision,scope,initial.versions);
  assert.equal(delta.events,undefined);
  assert.deepEqual(delta.eventDelta.upserts.map(e=>e.id),['ev259','ev260']);
  assert.equal(delta.eventDelta.ids[0],'ev1');
  assert.equal(delta.baseRevision,initial.revision);
  assert.deepEqual(delta.textAppend,{offset:4,text:' more'});
  assert.ok(Buffer.byteLength(JSON.stringify(delta))<16000);
  cb.onTextDelta('Another message');
  assert.equal(c.getTaskStream('stream',delta.revision,scope,delta.versions).finalMessage,'Another message');
  assert.equal(c.getTaskStream('stream',0,scope).events.length,260);
  done('stream');
});

test('compression requested from an older Codex turn queues on the active turn, once',async t=>{
  const {c,scope,submit,done,follow,store}=fixture(t);
  await submit('first');
  done('first');
  await follow('first','second');
  let calls=0;
  c.codex.compactThread=async()=>{calls++;return {usedTokens:3,limitTokens:10,compactions:1};};
  assert.equal((await c.compactContext('first','start',scope)).state,'queued');
  assert.equal(store.getDispatch('second').compactingState,'queued');
  assert.equal(calls,0);
  done('second');
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(calls,1);
  assert.equal(store.getDispatch('second').compactingState,'completed');
  assert.equal(store.getDispatch('first').compactingState,'idle');
});

test('late live Git reads cannot replace the final per-turn snapshot', async t => {
  const { submit, done, diff, write, store } = fixture(t);
  await submit('racing-snapshot');
  write('a.txt','started');
  const reading = diff('racing-snapshot');
  write('final.txt','last');
  done('racing-snapshot');
  const final = store.getDispatch('racing-snapshot');
  assert.deepEqual(final.diffs.map(f=>f.path),['a.txt','final.txt']);
  assert.deepEqual((await reading).files,final.diffs);
  assert.equal(store.getDispatch('racing-snapshot').revision,final.revision);
});

test('SQLite contention retries a terminal turn exactly once, preserving final files and closing its questions',async t=>{
  const {DatabaseSync}=await import('node:sqlite');
  const { c,store,submit,done,write,turns,receipt }=fixture(t);
  store.db.exec('PRAGMA busy_timeout=25');
  const r=await submit('held');
  turns.get('held').cb.onQuestion({questionId:'waiting',kind:'approval',title:'test',prompt:'test',options:[]});
  write('final.txt','answer');
  const blocker=new DatabaseSync(store.dbPath);
  try {
    blocker.exec('BEGIN IMMEDIATE');
    turns.get('held').cb.onTextDelta('partial');
    await new Promise(resolve=>setTimeout(resolve,700));
    assert.ok(c.persistTimers.has('held'));
    done('held','first result');
    done('held','duplicate');
    assert.equal(store.getDispatchStatus('held'),'running');
    assert.equal(store.db.prepare('PRAGMA busy_timeout').get().timeout,25);
    write('later.txt','external');
    await new Promise(resolve=>setTimeout(resolve,300));
    assert.equal(store.getDispatchStatus('held'),'running');
    blocker.exec('ROLLBACK');
  } finally {blocker.close();}
  for(let i=0;i<100&&store.getDispatchStatus('held')==='running';i++)await new Promise(resolve=>setTimeout(resolve,20));
  const result=store.getDispatch('held');
  assert.equal(result.status,'completed');
  assert.equal(result.finalMessage,'first result');
  assert.deepEqual(result.diffs.map(f=>f.path),['final.txt']);
  assert.equal(receipt(r).status,'completed');
  assert.equal(store.isQuestionOpen('waiting'),false);
  assert.equal(store.listPendingNotifications().length,1);
  assert.equal(c.finishing.size,0);
  assert.equal(c.persistTimers.size,0);
});

test('OpenCode file rollback reserves the entire target directory until the native call settles',async t=>{
  const {c,submit,done,scope,save}=fixture(t);
  save({workspaceMode:'in-place'});
  await submit('op',{executor:'opencode'});
  done('op');
  let release;
  c.opencode.revertSession=()=>new Promise(resolve=>{release=resolve});
  const pending=c.runOpenCodeAction({...scope,dispatchId:'op',action:'revert_stage'});
  await assert.rejects(submit('cx'),/冲突|正在执行/);
  release({messageId:'test', files:[]});
  await pending;
  assert.equal((await submit('cx')).status,'running');
  done('cx');
});
