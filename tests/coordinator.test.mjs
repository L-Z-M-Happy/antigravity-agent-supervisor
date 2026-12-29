import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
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
  assert.equal(files.binary.copyUnavailable, 'binary');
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

test('directory approval binds the named CLI across polls and retries without selecting a new default', async t => {
  const { c, store, other, scope, submit, turns, done, save, receipt } = fixture(t);
  for (const executor of ['codex', 'opencode']) {
    const opposite = executor === 'codex' ? 'opencode' : 'codex';
    const settings = save({ executor: opposite, codexSandbox: 'workspace-write', workspaceMode: 'in-place' });
    const id = 'dir-' + executor;
    const options = { executor, cwd: other, mode: 'read-only' };
    const request = await submit(id, options);
    const record = store.getDispatch(id);
    const panel = { ...scope, cwd: other, fromUi: true, expectedInstanceId: record.instanceId };
    assert.equal(request.status, 'pending');
    assert.equal(request.requestedExecutor, executor);
    assert.equal(receipt(request).requested_executor, executor);
    assert.equal(record.executor, '');
    assert.equal(record.startedMs, null);
    assert.equal(record.needsWorkspaceConfirmation, true);
    assert.equal(store.dispatchVersion(id).requestedExecutor, executor);
    assert.equal(store.listDispatches({ summary: true }).find(d => d.dispatchId === id).requestedExecutor, executor);
    const snap = await c.buildSnapshot({ ...panel, focusDispatchId: id });
    assert.equal(snap.tasks.find(d => d.dispatchId === id).requestedExecutor, executor);
    const retry = await submit(id, options);
    assert.ok(retry.replayed && retry.message.includes('授权'));
    assert.equal(retry.requestedExecutor, executor);
    await assert.rejects(submit(id, { ...options, executor: opposite }), /不能更换执行器/);
    await assert.rejects(c.continueDispatch({ ...panel, parentDispatchId: id, reply: 'wait' }), /无法续跑/);
    await assert.rejects(c.confirmPendingDispatch(id, opposite, panel, true), /不能更换执行器/);
    assert.equal(store.getDispatch(id).status, 'pending');
    assert.ok(!turns.has(id));
    assert.equal(store.getChatSettings(scope.conversationId).updatedMs, settings.updatedMs);
    const started = await c.confirmPendingDispatch(id, executor, panel, false, settings.updatedMs);
    assert.equal(started.executor, executor);
    assert.equal(turns.get(id).opts.mode, 'read-only');
    assert.deepEqual(store.getChatSettings(scope.conversationId), settings);
    assert.ok((await c.confirmPendingDispatch(id, executor, panel)).replayed);
    done(id);
  }
});

test('an external dispatch without an explicit CLI keeps the original directory and executor choice', async t => {
  const { c, store, other, scope, submit, done, save } = fixture(t);
  save({ executor: 'codex' });
  const grant = await submit('no-name', { executor: '', cwd: other });
  assert.equal(grant.status, 'pending');
  assert.equal(grant.requestedExecutor, undefined);
  const panel = { ...scope, cwd: other, fromUi: true, expectedInstanceId: store.getDispatch('no-name').instanceId };
  const started = await c.confirmPendingDispatch('no-name', 'opencode', panel);
  assert.equal(started.executor, 'opencode');
  assert.equal(store.getChatSettings(scope.conversationId).executor, 'codex');
  done('no-name');
});

test('first host dispatch uses confirmed defaults and respects an explicit executor and chat overrides', async t => {
  const { c, store, save, turns, submit, done } = fixture(t);
  c.saveSettings({
    conversationId: '_global', scope: 'global', settingsRevision: store.getGlobalDefaults().updatedMs,
    patch: {
      executor: 'codex', codexPolicy: 'custom', codexModel: 'demo-cx', codexEffort: 'high',
      codexSandbox: 'read-only', codexApproval: 'never',
      opencodePolicy: 'custom', opencodeModel: 'provider/demo-oc', opencodeVariant: 'max', opencodeAgent: 'plan',
    },
  });
  assert.equal((await submit('unspecified', {executor:undefined})).status,'pending');
  await submit('first', { executor:'codex' });
  const cx = turns.get('first').opts;
  assert.deepEqual([cx.model, cx.effort, cx.sandbox, cx.approval], ['demo-cx', 'high', 'read-only', 'never']);
  done('first');
  await submit('specific', { executor: 'opencode' });
  const oc = turns.get('specific').opts;
  assert.deepEqual([oc.model, oc.variant, oc.agent], ['provider/demo-oc', 'max', 'plan']);
  done('specific');
  save({ codexModel: 'chat-cx' });
  store.saveGlobalDefaults({ codexModel: 'new-default', codexSandbox: 'workspace-write' });
  await submit('override');
  const local = turns.get('override').opts;
  assert.deepEqual([local.model, local.sandbox], ['chat-cx', 'read-only']);
  done('override');
});

test('bound and unbound catalog browsing is read-only, selective and scoped to a single poll', async t => {
  const { c, cwd, scope, store, turns, save } = fixture(t);
  const defaults = store.saveGlobalDefaults({ executor: 'ask' });
  const chat = save({ executor: 'codex' });
  const inspections = {};
  for (const name of ['codex', 'opencode']) {
    const inspect = c[name].inspect;
    c[name].inspect = async (dir, force, options) => {
      inspections[name] = { force, ...options };
      return inspect(dir, force, options);
    };
  }
  const inactive = { force: false, backgroundOnly: true, skipRefresh: true };
  const background = { force: false, backgroundOnly: true, skipRefresh: false };
  const forced = { force: true, backgroundOnly: false, skipRefresh: false };
  const first = await c.buildSnapshot({ cwd, inspectExecutor: 'opencode' });
  assert.deepEqual(inspections, { codex: inactive, opencode: background });
  assert.equal(first.conversationId, '_global');
  assert.equal(first.settings.executor, 'ask');
  await c.buildSnapshot({ cwd, inspectExecutor: 'opencode', inspectOnDemand: true });
  assert.deepEqual(inspections, { codex: inactive, opencode: { ...background, backgroundOnly:false } });
  const next = await c.buildSnapshot({ cwd, conversationId: '_global', inspectExecutor: 'codex',
    lastFingerprint: first.fingerprint });
  assert.deepEqual(inspections, { codex: background, opencode: inactive });
  assert.equal(next.changed, true);
  assert.notEqual(next.fingerprint, first.fingerprint);
  assert.equal((await c.buildSnapshot({ cwd, inspectExecutor: 'codex', lastFingerprint: next.fingerprint })).changed, false);
  await c.buildSnapshot({ cwd, inspectExecutor: 'opencode', refreshCapabilities: true });
  assert.deepEqual(inspections, { codex: inactive, opencode: forced });
  await c.buildSnapshot({ cwd, inspectExecutor: 'codex', refreshCapabilities: true });
  assert.deepEqual(inspections, { codex: forced, opencode: inactive });
  await c.buildSnapshot({ cwd, refreshCapabilities: true });
  assert.deepEqual(inspections, { codex: forced, opencode: forced });
  const preview = { ...scope, inspectExecutor: 'opencode' };
  const bound = await c.buildSnapshot({ ...preview, refreshCapabilities: true });
  assert.deepEqual(inspections, { codex: inactive, opencode: forced });
  assert.equal((await c.buildSnapshot({ ...preview, lastFingerprint: bound.fingerprint })).changed, false);
  assert.deepEqual(inspections, { codex: inactive, opencode: background });
  const restored = await c.buildSnapshot({ ...scope, lastFingerprint: bound.fingerprint });
  assert.equal(restored.changed, true);
  assert.deepEqual(inspections, { codex: background, opencode: inactive });
  await c.buildSnapshot({ ...scope, refreshCapabilities: true });
  assert.deepEqual(inspections, { codex: forced, opencode: inactive });
  assert.deepEqual(store.getGlobalDefaults(), defaults);
  assert.deepEqual(store.getChatSettings(scope.conversationId), chat);
  assert.equal(turns.size, 0);
});

test('refresh follows a visible executor or a scoped focus without changing dispatch defaults', async t => {
  const { c, scope, other, store, save, submit, done } = fixture(t);
  const calls = [];
  for (const name of ['codex', 'opencode']) {
    const inspect = c[name].inspect;
    c[name].inspect = async (dir, force, options) => {
      if (!options.skipRefresh) calls.push({ name, force });
      return inspect(dir, force, options);
    };
  }
  for (const [executor, preferred] of [['opencode', 'codex'], ['codex', 'opencode']]) {
    const settings = save({ executor: preferred });
    store.saveChatSettings('other-chat', { executor: preferred });
    const focusDispatchId = 'explicit-' + executor;
    const view = { ...scope, focusDispatchId };
    await submit(focusDispatchId, { executor });
    calls.length = 0;
    const initial = await c.buildSnapshot(view);
    assert.equal(initial.focusDispatchId, focusDispatchId);
    assert.deepEqual(calls.splice(0), [{ name: executor, force: false }]);
    done(focusDispatchId);
    for (const [args, name] of [
      [view, executor],
      [{ ...view, inspectExecutor: preferred }, preferred],
      [{ ...view, conversationId: 'other-chat' }, 'codex'],
      [{ ...view, cwd: other }, 'codex'],
    ]) {
      const snap = await c.buildSnapshot({ ...args, refreshCapabilities: true });
      assert.deepEqual(calls.splice(0), [{ name, force: true }]);
      if (args.conversationId !== scope.conversationId || args.cwd !== scope.cwd) {
        assert.equal(snap.focusDispatchId, undefined);
        assert.deepEqual(snap.tasks, []);
      }
    }
    assert.deepEqual(store.getChatSettings(scope.conversationId), settings);
  }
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
  const { c, scope, turns, submit, done, store } = fixture(t);
  await submit('oc', { executor: 'opencode' });
  done('oc');
  const result = await c.runOpenCodeAction({ ...scope, dispatchId: 'oc', action: 'command', commandName: '/review', commandArgs: 'file' });
  const id = result.childDispatchId;
  assert.deepEqual(turns.get(id).opts.slashCommand, { name: 'review', text: 'file' });
  const revert = (dispatchId, action, expectedMessageId, previewFingerprint) =>
    c.runOpenCodeAction({ ...scope, dispatchId, action, expectedMessageId, previewFingerprint });
  await assert.rejects(revert(id, 'revert_stage'));
  done(id);
  let active = false;
  c.opencode.revertSession = async (sid, action, target, dir, confirm) => {
    assert.equal(dir, scope.cwd);
    assert.equal(target, 'msg-' + id);
    const view = () => ({messageId:target, staged:active, changes:[{file:'test',patch:'index 1234567..0000000'}]});
    if (action !== 'preview') {
      confirm(view());
      active = action==='stage';
    }
    return view();
  };
  await assert.rejects(revert('oc', 'revert_preview'));
  const preview = await revert(id, 'revert_preview');
  const staged = await revert(id, 'revert_stage', preview.messageId,preview.previewFingerprint);
  await assert.rejects(revert(id, 'revert_commit'));
  await assert.rejects(revert(id, 'revert_commit', staged.messageId), /确认/);
  await assert.rejects(revert(id, 'revert_commit', 'other', staged.previewFingerprint), /确认/);
  assert.ok((await revert(id, 'revert_commit', staged.messageId, staged.previewFingerprint)).ok);
  store.updateDispatch(id,row=>{row.nativeTurnId=''});
  await assert.rejects(revert(id, 'revert_stage'), /本轮没有/);
  await assert.rejects(revert(id, 'revert_commit', staged.messageId, staged.previewFingerprint), /本轮没有/);
});

async function rollbackFixture(t) {
  const test = fixture(t);
  const {c,scope,submit,done,store,save}=test;
  save({workspaceMode:'in-place'});
  await submit('oc',{executor:'opencode'});done('oc');
  const row=store.getDispatch('oc');
  const session={id:row.nativeSessionId,location:{directory:scope.cwd},time:{}};
  const base='/api/session/'+session.id;
  const file={file:'preview.txt',patch:'index 1234567..0000000'};
  const wire={files:[file],lost:false,commits:0,stages:0,clears:0};
  const bind=coordinator=>{
    const b=coordinator.opencode;
    b.ensureServer=async()=>{};
    b.apiRequest=async(method,url,body)=>{
      if(url===base)return {data:session};
      if(url.startsWith(base+'/message?'))return {data:[{type:'user',id:row.nativeTurnId}]};
      if(url===base+'/diff?from='+row.nativeTurnId)return {data:wire.files};
      if(url===base+'/inbox')return {data:wire.inbox||[]};
      if(url===base+'/revert/stage'){
        wire.stages++;
        session.revert={messageID:body.messageID,files:[file],snapshot:'snap'};
        if(wire.lost)throw Error('lost response');
        return {data:session.revert};
      }
      if(url===base+'/revert/commit'){wire.commits++;delete session.revert;return;}
      if(method==='DELETE'&&url===base+'/revert'){wire.clears++;delete session.revert;return;}
      throw Error('Unexpected request '+url);
    };
    return (action,preview)=>coordinator.runOpenCodeAction({...scope,dispatchId:'oc',action:'revert_'+action,
      expectedMessageId:preview?.messageId,previewFingerprint:preview?.previewFingerprint});
  };
  return {...test,wire,row,session,bind,call:bind(c)};
}

test('changed native content, stale stages and manual edits prevent commit or clear',async t=>{
  const {store,session,wire,call,write,read,cwd}=await rollbackFixture(t);
  const initial=await call('preview');
  assert.equal(wire.stages,0);
  await assert.rejects(call('stage'),/预览/);
  wire.inbox=[{id:'future'}];
  await assert.rejects(call('stage',initial),/排队/);
  wire.inbox=[];
  write('preview.txt','new');
  await assert.rejects(call('stage',initial),/文件已变化/);
  assert.equal(wire.stages,0);
  fs.unlinkSync(path.join(cwd,'preview.txt'));
  const staged=await call('stage',initial);
  const commit=()=>call('commit',staged);
  const clear=()=>call('clear',staged);
  const original=session.revert.files;
  session.revert.files=[{...original[0],file:'different.txt'}];
  await assert.rejects(commit(),/已变化/);
  session.revert.files=[{...original[0],patch:'index fedcba9..0000000'}];
  await assert.rejects(commit(),/已变化/);
  session.revert.files=original;
  session.revert.snapshot='changed';
  await assert.rejects(clear(),/已变化/);
  session.revert.snapshot='snap';
  write('preview.txt','manual during stage');
  await assert.rejects(clear(),/文件已变化/);
  await assert.rejects(commit(),/文件已变化/);
  await assert.rejects(call('preview'),/文件已变化/);
  assert.equal(read('preview.txt'),'manual during stage');
  assert.deepEqual([wire.clears,wire.commits],[0,0]);
  fs.unlinkSync(path.join(cwd,'preview.txt'));
  await clear();
  await assert.rejects(call('stage',initial),/已变化/);
  const current=await call('stage',await call('preview'));
  await assert.rejects(commit(),/已变化/);
  assert.equal((await call('commit',current)).ok,true);
  assert.equal(wire.commits,1);
  store.updateDispatch('oc',r=>{r.nativeTurnId=''});
  await assert.rejects(call('preview'),/没有可核对/);
  assert.equal(wire.stages,2);
});

test('the native revert reservation survives lost replies, another window and recovery',async t=>{
  const {store,call,wire,c,scope,bind,submit,done,follow}=await rollbackFixture(t);
  wire.lost=true;
  await assert.rejects(call('stage',await call('preview')),/lost response/);
  const other=new SupervisorStore(store.dataDir);
  const b=new SupervisorCoordinator(other);
  b.setWorkspaceRoots([scope.cwd]);
  t.after(async()=>{await b.shutdown();other.close()});
  const otherCall=bind(b);
  assert.equal((await c.buildSnapshot(scope)).tasks[0].revertPending,true);
  assert.equal((await c.buildSnapshot({...scope,query:'does-not-match'})).tasks[0].revertPending,true);
  assert.match(store.updateBlock('supervisor'),/回滚/);
  await assert.rejects(follow('oc','retry'),/回滚/);
  await assert.rejects(submit('blocked'),/冲突/);
  await assert.rejects(c.forkSession('oc',scope),/回滚/);
  const cleaned=await b.clearSessions({...scope,scope:'current_chat',previewFingerprint:b.listDispatchConversations(scope,'current_chat').fingerprint});
  assert.equal(cleaned.deletedDispatches,0);
  const restored=await otherCall('preview');
  assert.equal(restored.staged,true);
  assert.equal(wire.stages,1);
  await assert.rejects(call('clear',restored),/已变化/);
  await otherCall('clear',restored);
  assert.equal(store.stagedRevertIds().size,0);
  assert.equal((await submit('allowed')).status,'running');
  done('allowed');
});

test('empty turns never stage a native history change and legacy empty stages can be cleared',async t=>{
  const {call,wire,session,store,row}=await rollbackFixture(t);
  wire.files=[];
  const noChange=await call('preview');
  assert.equal(noChange.previewFingerprint,undefined);
  await assert.rejects(call('stage',noChange));
  assert.equal(wire.stages,0);
  session.revert={messageID:row.nativeTurnId,files:[],snapshot:'legacy'};
  store.createDispatch({...row,dispatchId:'failed-resume',parentDispatchId:'oc',nativeTurnId:'',
    createdMs:row.createdMs+5,status:'failed'});
  const legacy=await call('preview');
  assert.equal(legacy.staged,true);
  await assert.rejects(call('commit',legacy));
  await call('clear',legacy);
  assert.equal(wire.clears,1);
  assert.equal(store.stagedRevertIds().size,0);
});

function reviewedAction(c, id, scope, action) {
  const preview = c.applyWorktreeChanges(id, action === 'apply' ? 'preview' : 'preview_discard', scope);
  if (!preview.fingerprint) return { ok: false, message: preview.warning || preview.message };
  return c.applyWorktreeChanges(id, action, scope, preview.fingerprint);
}

test('forced isolation refuses in-place follow-ups without blocking read-only turns',async t=>{
  const {submit,follow,done,turns,save}=fixture(t);
  save({workspaceMode:'in-place',codexSandbox:'workspace-write'});
  await submit('direct');done('direct');
  await submit('review',{mode:'read-only'});done('review');
  save({workspaceMode:'worktree'});
  await assert.rejects(follow('direct','blocked'),/Worktree 隔离/);
  assert.equal(turns.has('blocked'),false);
  await follow('review','allowed');
  assert.equal(turns.get('allowed').opts.mode,'read-only');done('allowed');
  save({codexSandbox:'read-only'});
  await follow('direct','downgraded');
  assert.equal(turns.get('downgraded').opts.mode,'read-only');done('downgraded');
});

test('legacy history deletion retains worktrees; explicit cleanup detaches every related turn', async t => {
  const { save, scope, c, store, submit, done, follow, write, read } = fixture(t);
  save({ workspaceMode: 'worktree' });
  for (const id of ['single', 'batch']) {
    const task = await submit(id);
    write('only-copy', 'keep', task.workdir);
    done(id);
    if (id === 'single') await c.deleteTask(id, true, false, scope, c.previewDeleteTask(id,scope).fingerprint);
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
  c.codex.forkThread=async()=> 'fork-thread';
  const fork=await c.forkSession('child',scope);
  const preview = c.applyWorktreeChanges('child','preview_discard',scope);
  assert.match(preview.warning,/2 个会话共享/);
  assert.ok(preview.warning.includes(fork.newDispatchId));
  assert.ok(c.applyWorktreeChanges('child','discard',scope,preview.fingerprint).ok);
  fs.mkdirSync(parent.workdir);
  for (const id of ['parent', 'child', fork.newDispatchId]) {
    const history=store.getDispatch(id);
    assert.equal(history.workdir,parent.workdir);
    assert.equal(history.workspaceKind,'discarded');
    await assert.rejects(follow(id,'late'),/已清理/);
    await assert.rejects(c.forkSession(id,scope),/已清理/);
    await assert.rejects(c.compactContext(id,'start',scope),/已清理/);
  }
  assert.equal(store.getDispatch('late'),null);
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
  const pending=c.runOpenCodeAction({...scope,dispatchId:'op',action:'revert_preview'});
  await assert.rejects(submit('cx'),/冲突|正在执行/);
  release({messageId:'msg-op',staged:false,changes:[]});
  await pending;
  assert.equal((await submit('cx')).status,'running');
  done('cx');
});

for (const executor of ['codex','opencode']) {
  test(executor + ' rejects a delayed steer after a stop or failure but permits explicit follow-up', async t=>{
    const { submit,store,scope,c,turns,done,follow }=fixture(t);
    for (const result of ['aborted','completed','failed']) {
      const did='original-'+result;
      await submit(did,{executor,notifyParent:false});
      const active=(executor==='codex'?c.activeCodex:c.activeOpenCode).get(did);
      let respond;
      active.steer=()=>new Promise(resolve=>{respond=resolve});
      active.interrupt=async()=>turns.get(did).cb.onDone(result,'finished');
      const steer=()=>c.steerDispatch({...scope,dispatchId:did,message:'pending',fallback:'continue'});
      const delayed=steer();
      if(result==='failed')turns.get(did).cb.onDone(result,'error');
      else await c.cancelDispatch(did,'stop',scope);
      respond({ok:false,error:'expired'});
      await assert.rejects(delayed,/未自动续跑/);
      await assert.rejects(steer(),/未自动续跑/);
      assert.equal(store.listRunningDispatches().length,0);
      assert.equal((await follow(did,'user-'+result)).status,'running');
      done('user-'+result);
    }
    await submit('normal',{executor,notifyParent:false});
    done('normal');
    const next=await c.steerDispatch({...scope,dispatchId:'normal',message:'next',fallback:'continue'});
    assert.equal(next.mode,'continued');
    done(next.childDispatchId);
    await assert.rejects(c.steerDispatch({...scope,dispatchId:'normal',message:'stale'}),/未自动续跑/);
  });
}

test('new and resumed turns revalidate permissions under the dispatch insertion lock',async t=>{
  const {scope,c,submit,store,turns,save,done}=fixture(t);
  const other=new SupervisorStore(store.dataDir);
  t.after(()=>other.close());
  save({executor:'codex',codexSandbox:'workspace-write'});
  await submit('parent');
  done('parent');
  const lock=store.withWriteLock.bind(store);
  for (const flow of ['submit','continue']) {
    const revision=save({codexSandbox:'workspace-write'}).updatedMs;
    let changed=false;
    store.withWriteLock=fn=>{
      if(!changed){
        changed=true;
        other.withWriteLock(()=>other.saveChatSettings(scope.conversationId,{codexSandbox:'read-only'}));
      }
      return lock(fn);
    };
    const opts={...scope,fromUi:true,settingsRevision:revision,attachments:[{name:'demo.txt',data:'QQ=='}]};
    await assert.rejects(flow==='submit'?submit(flow,opts):c.continueDispatch({
      ...opts,reply:'continue',parentDispatchId:'parent',dispatchId:flow,
    }), /配置/);
    store.withWriteLock=lock;
    assert.ok(changed);
    assert.equal(store.getDispatch(flow),null);
    assert.equal(turns.size,1);
  }
});

test('an explicit directory that disappeared never falls back to a different project', async t=>{
  const {scope,c,submit,done,other}=fixture(t);
  await submit('visible');
  done('visible');
  fs.rmdirSync(other);
  await assert.rejects(c.buildSnapshot({...scope,cwd:other}),/目录/);
});

test('reuse of a deleted dispatch ID cannot retarget an old follow-up or pending choice',async t=>{
  const {c,store,scope,submit,done,turns,save}=fixture(t);
  save({executor:'codex',codexSandbox:'workspace-write',workspaceMode:'in-place'});
  const remove=id=>c.deleteTask(id,false,false,scope,c.previewDeleteTask(id,scope).fingerprint);
  await submit('reuse',{mode:'read-only'});
  done('reuse');
  const shown=await c.buildSnapshot({...scope,focusDispatchId:'reuse'});
  const first=shown.tasks[0];
  assert.ok(first.instanceId);
  assert.equal(store.listDispatches({summary:true})[0].instanceId,first.instanceId);
  assert.equal(store.dispatchVersion('reuse').instanceId,first.instanceId);
  assert.equal(store.listDispatchSummaries()[0].instanceId,first.instanceId);
  await remove('reuse');
  turns.delete('reuse');
  await submit('reuse',{mode:'write'});
  done('reuse');
  const newId=store.getDispatch('reuse').instanceId;
  assert.notEqual(newId,first.instanceId);
  const reply={...scope,parentDispatchId:'reuse',reply:'for original',settingsRevision:shown.settings.updatedMs,
    fromUi:true,dispatchId:'child',expectedInstanceId:first.instanceId};
  await assert.rejects(c.continueDispatch(reply),/替换/);
  assert.equal(turns.has('child'),false);
  await c.continueDispatch({...reply,expectedInstanceId:newId});
  done('child');
  save({executor:'ask'});
  await submit('choice',{executor:'',mode:'read-only'});
  const original=store.getDispatch('choice');
  await c.cancelDispatch('choice','',scope);
  await remove('choice');
  await submit('choice',{executor:'',mode:'write'});
  await assert.rejects(c.confirmPendingDispatch('choice','codex',{...scope,fromUi:true,
    expectedInstanceId:original.instanceId}),/替换/);
  assert.equal(store.getDispatch('choice').status,'pending');
  assert.ok(!turns.has('choice'));
  await c.confirmPendingDispatch('choice','codex',{...scope,fromUi:true,
    expectedInstanceId:store.getDispatch('choice').instanceId});
  done('choice');
});

test('clearing a workspace revokes old implicit roots across hooks and windows but preserves explicit directory grants', async t => {
  const { c, store, scope, cwd, other, submit, turns, done } = fixture(t);
  const event = (changes, conversationId=scope.conversationId) => {
    execFileSync(process.execPath, [fileURLToPath(new URL('../scripts/hook.mjs', import.meta.url)), 'record-context'], {
      input: JSON.stringify({conversationId,...changes}), env: {...process.env,PLUGIN_DATA:store.dataDir,AGENT_SUPERVISOR_DATA_DIR:store.dataDir},
    });
  };
  event({workspacePaths:[cwd]});
  event({});
  assert.equal((await submit('in-project')).status,'running');
  done('in-project');
  // A stale summary or MCP root must not override an explicit close event.
  c.readConversation=()=>({cwd});
  event({workspacePaths:[]});
  event({});
  const ctx=JSON.parse(fs.readFileSync(path.join(store.dataDir,'active-context.json'),'utf8'));
  assert.equal(ctx.cwd,'');
  assert.deepEqual(ctx.workspacePaths,[]);
  const old=await submit('closed');
  assert.equal(old.status,'pending');
  assert.equal(turns.has('closed'),false);
  const card=c.listDispatchConversations(scope,'current_chat').conversations[0].sessions.find(s=>s.dispatchId==='closed');
  assert.equal(card.requestedExecutor,'codex');
  assert.equal(card.needsWorkspaceConfirmation,true);
  await c.cancelDispatch('closed','',scope);
  event({workspacePaths:[cwd]},'another-window');
  const wait=await submit('closed-other');
  assert.equal(wait.status,'pending');
  await c.confirmPendingDispatch('closed-other','codex',{...scope,fromUi:true},true);
  done('closed-other');
  event({workspacePaths:[]});
  assert.equal((await submit('granted')).status,'running');
  done('granted');
  assert.equal((await submit('not-granted',{cwd:other})).status,'pending');
  await c.cancelDispatch('not-granted','',{...scope,cwd:other});
  event({workspacePaths:[other]});
  assert.equal((await submit('new-root',{cwd:other})).status,'running');
  done('new-root');
});

test('startup failure or early stop cannot become a new task through continue_task', async t => {
  const { c, store, scope, submit, follow, turns } = fixture(t);
  for (const executor of ['codex','opencode']) {
    const original=c[executor].startTurn;
    for (const status of ['aborted','failed']) {
      const id=executor+'-'+status;
      c[executor].startTurn=(_,cb)=>{
        if(status==='failed') queueMicrotask(()=>cb.onDone('failed','','start failed'));
        return {interrupt:async()=>cb.onDone('aborted','','cancelled')};
      };
      await submit(id,{executor});
      if(status==='aborted') await c.cancelDispatch(id,'stop',scope);
      await new Promise(resolve=>setImmediate(resolve));
      assert.equal(store.getDispatch(id).status,status);
      assert.equal(store.getDispatch(id).nativeSessionId,'');
      c[executor].startTurn=original;
      await assert.rejects(follow(id,id+'-next'),/原生会话尚未建立/);
      assert.equal(store.getDispatch(id+'-next'),null);
      assert.equal(turns.size,0);
    }
  }
});

test('dispatch replay checks exact directory, mode, executor, and file contents independently',async t=>{
  const { submit, pkg, cwd, scope, turns, done, c }=fixture(t);
  const original={cwd:pkg,mode:'write',executor:'codex',attachments:[{name:'a.txt',data:'QQ=='}]};
  await submit('replay',original);
  assert.equal((await submit('replay',original)).replayed,true);
  for(const change of [{cwd},{mode:'read-only'},{executor:'opencode'},{executor:''},
      {attachments:[{name:'a.txt',data:'Qg=='}]},{notifyParent:false}]) {
    await assert.rejects(submit('replay',{...original,...change}),/不同的请求|跨范围重放/);
  }
  assert.equal(turns.size,1);
  done('replay');
  const request={...scope,cwd:pkg,dispatchId:'reply',parentDispatchId:'replay',reply:'follow',fromUi:true,model:'cx-one'};
  await c.continueDispatch(request);
  assert.equal((await c.continueDispatch(request)).replayed,true);
  await assert.rejects(c.continueDispatch({...request,model:'cx-two'}),/不同的请求/);
  await assert.rejects(c.continueDispatch({...request,cwd}),/不同的请求/);
  done('reply');
});

test('a failed disk cleanup is reported, retried, and can never supply attachments to a reused ID',async t=>{
  const { scope,c,store,turns,submit,done,other }=fixture(t);
  const id='reusable';
  await submit(id,{attachments:[{name:'old.txt',data:'QQ=='}]});
  const old=store.getDispatch(id);
  const file=turns.get(id).opts.attachments[0].path;
  done(id);
  const rm=fs.rmSync;
  try {
    fs.rmSync=(f,...args)=>{
      if (f===path.dirname(path.dirname(file))) throw new Error('disk unavailable');
      return rm(f,...args);
    };
    const deleted=await c.deleteTask(id,false,false,scope,c.previewDeleteTask(id,scope).fingerprint);
    assert.deepEqual(deleted.deletedInstanceIds,[old.instanceId]);
    assert.match(deleted.message,/附件目录清理未完成/);
    assert.ok(fs.existsSync(file));
  } finally {fs.rmSync=rm;}
  turns.delete(id);
  const target={conversationId:'another',cwd:other};
  await submit(id,{...target,executor:'opencode',mode:'read-only'});
  const rec=store.getDispatch(id);
  assert.equal(rec.status,'pending');
  assert.notEqual(rec.instanceId,old.instanceId);
  assert.deepEqual(rec.attachmentNames,[]);
  await c.confirmPendingDispatch(id,'opencode',{...target,fromUi:true,expectedInstanceId:rec.instanceId});
  assert.deepEqual(turns.get(id).opts.attachments,[]);
  done(id);
  assert.equal(store.retryAttachmentCleanup(),0);
  assert.ok(!fs.existsSync(file));
});

test('pending attachments must still match the confirmed manifest, contents and instance',async t=>{
  const { c,scope,other,store,submit,turns,done }=fixture(t);
  const panel={...scope,cwd:other,fromUi:true};
  await submit('manifest',{cwd:other,attachments:[{name:'note.txt',data:'QQ=='}]});
  const root=path.join(store.dataDir,'attachments');
  const directory=path.join(root,fs.readdirSync(root)[0],'initial');
  const file=path.join(directory,'manifest.json');
  const manifest=JSON.parse(fs.readFileSync(file,'utf8'));
  const item=manifest.files[0];
  const check=async()=>{
    await assert.rejects(c.confirmPendingDispatch('manifest','codex',panel,true),/附件/);
    assert.equal(store.getDispatch('manifest').status,'pending');
    assert.equal(turns.size,0);
  };
  fs.unlinkSync(file);
  await check();
  for(const invalid of [{...manifest,conversationId:'other'},{...manifest,instanceId:'other'},
      {...manifest,files:[]},{...manifest,files:[{...item,name:'other.txt'}]}]){
    fs.writeFileSync(file,JSON.stringify(invalid));
    await check();
  }
  fs.writeFileSync(file,JSON.stringify(manifest));
  fs.writeFileSync(item.path,'B');
  await check();
  fs.writeFileSync(item.path,'A');
  await c.confirmPendingDispatch('manifest','codex',panel);
  assert.equal(turns.get('manifest').opts.attachments[0].name,'note.txt');
  done('manifest');
});

test('pending attachment integrity survives restart and cleanup retries cannot delete newer files', async t => {
  const {c,store,scope,other,submit,turns,done}=fixture(t);
  const file = Buffer.alloc(512*1024+7, 65);
  const name='test.txt', stagedPath=path.join(store.dataDir,name);
  fs.writeFileSync(stagedPath,file);
  const digest=createHash('sha256').update(file).digest('hex');
  const first=await submit('old-id',{attachments:[{name,data:'QQ=='}]});
  const oldPath=turns.get(first.dispatchId).opts.attachments[0].path;
  done(first.dispatchId);
  // Simulate process death between the SQLite commit and directory cleanup.
  store.withWriteLock(()=>store.deleteRows([first.dispatchId]));
  turns.delete(first.dispatchId);
  const newOrder=await submit(first.dispatchId,{cwd:other,attachments:[{name,size:file.length,stagedPath,digest}]});
  assert.equal(newOrder.status,'pending');
  const replay=await submit(first.dispatchId,{cwd:other,attachments:[{name,data:file.toString('base64')}]});
  assert.equal(replay.replayed,true);
  const restarted=new SupervisorCoordinator(new SupervisorStore(store.dataDir));
  t.after(()=>{restarted.closeReviews();restarted.store.close();});
  assert.ok(!fs.existsSync(oldPath));
  await c.confirmPendingDispatch(first.dispatchId,'codex',{...scope,cwd:other,fromUi:true});
  const newPath=turns.get(first.dispatchId).opts.attachments[0].path;
  assert.notEqual(newPath,oldPath);
  assert.deepEqual(fs.readFileSync(newPath),file);
  done(first.dispatchId);
});

test('pre-upgrade pending attachments require a matching legacy request and exact filenames',async t=>{
  const { c,scope,store,other,submit,turns,done }=fixture(t);
  const sha = value=>createHash('sha256').update(value).digest('hex');
  const bytes=Buffer.alloc(113011,65);
  const name='old.txt';
  for(const inline of [true,false]){
    const id=inline?'legacy-inline':'legacy-chunk';
    await submit(id,{cwd:other,prompt:'old task'});
    const folder=path.join(store.dataDir,'attachments',sha(id),'initial');
    fs.mkdirSync(folder,{recursive:true});
    const target=path.join(folder,'1-old.txt');
    fs.writeFileSync(target,bytes);
    fs.writeFileSync(path.join(folder,'manifest.json'),JSON.stringify([{name,path:target,kind:'file'}]));
    const data=bytes.toString('base64');
    const hash=sha(JSON.stringify(['','old task'])+(inline?JSON.stringify([name,data.length])+data:JSON.stringify([name,bytes.length,sha(bytes)])));
    store.db.prepare('UPDATE dispatches SET attachments_json=?, request_hash=? WHERE dispatch_id=?').run(JSON.stringify([name]),hash,id);
    const panel={...scope,cwd:other,fromUi:true};
    fs.writeFileSync(target,'changed');
    await assert.rejects(c.confirmPendingDispatch(id,'codex',panel),/附件/);
    fs.writeFileSync(target,bytes);
    await c.confirmPendingDispatch(id,'codex',panel);
    assert.equal(turns.get(id).opts.attachments[0].path,target);
    done(id);
  }
});

test('workspace switches reject stale roots, and failed context writes cannot authorize a new dispatch',async t=>{
  const { c,scope,cwd,other,store,submit,turns,done }=fixture(t);
  const event=(workspacePaths,dir=store.dataDir,tool='open_supervisor')=>JSON.parse(execFileSync(process.execPath,[
    fileURLToPath(new URL('../scripts/hook.mjs',import.meta.url)), 'pre-tool',
  ],{input:JSON.stringify({conversationId:scope.conversationId,workspacePaths,cwd,
    toolCall:{name:'mcp_agent-supervisor_hub_'+tool,args:{}}}),
    env:{...process.env,AGENT_SUPERVISOR_DATA_DIR:dir,PLUGIN_DATA:dir}}));
  event([cwd]);
  c.readConversation=()=>({cwd});
  await submit('active-root');
  done('active-root');
  event([other]);
  const old=await submit('previous-root');
  assert.equal(old.status,'pending');
  assert.ok(!turns.has('previous-root'));
  assert.equal((await submit('after-switch',{cwd:other})).status,'running');
  done('after-switch');
  event([]);
  assert.equal((await submit('cleared-root',{cwd:other})).status,'pending');
  const notDirectory=path.join(cwd,'main.txt');
  assert.equal(event([],notDirectory).decision,'deny');
  assert.notEqual(event([],notDirectory,'cancel_task').decision,'deny');
});

function automationFixture(t, {confirmEach = true, count = 1, write = false, maxConcurrent = 1, notifyParent = false} = {}) {
  const f = fixture(t);
  const { c, scope } = f;
  const defaults = {defaultSandbox:'workspace-write', defaultApproval:'on-request', codexConfigVerified:true};
  c.codex.inspect = async () => ({
    status:{available:true, defaultModel:'demo', ...defaults}, models:[{id:'demo',efforts:['high']}], fetchedAtMs:1,
  });
  c.codex.readPermissionDefaults = async () => ({...defaults});
  c.automation.savePolicy({...c.automation.policy(),maxConcurrent,minFreeMiB:0});
  const start = async (batchId='review',target=scope) => {
    const group=await c.automation.submit(target,{
    batchId,title:'review',notifyParent,tasks:Array.from({length:count},(_,i)=>({
      id:String(i),executor:'codex',prompt:'test',mode:write?'write':'read-only',dependsOn:[],options:{model:'demo'},
      })),
    });
    assert.equal(group.status,'awaiting');
    if (!confirmEach) await c.automation.control(target,batchId,'approve',group.revision);
    return group;
  };
  const wait = async predicate => {
    for (let i=0;i<250;i++) {
      if (predicate()) return;
      await new Promise(resolve=>setTimeout(resolve,10));
    }
    assert.fail('batch state did not settle');
  };
  return {...f,defaults,start,wait};
}

test('an approval is bound to directory and repository identity, not mutable files or just a path', async t=>{
  for (const replacement of ['folder','git','edit']) {
    const {c,scope,cwd,start,turns,wait,done}=automationFixture(t);
    const batch=await start();
    const pathToChange=replacement==='git'?path.join(cwd,'.git'):cwd;
    if (replacement==='edit') fs.writeFileSync(path.join(cwd,'changes.txt'),'normal edit');
    else {
      fs.renameSync(pathToChange,pathToChange+'-moved');
      fs.mkdirSync(pathToChange);
    }
    const approve=()=>c.automation.control(scope,batch.batchId,'approve',batch.revision);
    if (replacement==='edit') {
      await approve();
      await wait(()=>turns.size===1);
      done(batch.tasks[0].dispatchId);
    } else {
      await assert.rejects(approve,/项目目录/);
      assert.equal(turns.size,0);
    }
  }
});

test('a queued task cannot follow a new project into the approved path when capacity opens', async t=>{
  const {c,cwd,scope,submit,done,turns,start,wait,store}=automationFixture(t);
  await submit('busy',{mode:'read-only',fromUi:true});
  const group=await start();
  await c.automation.control(scope,group.batchId,'approve',group.revision);
  const current=()=>c.automation.batches.get(scope,group.batchId);
  await wait(()=>current().message?.includes('并发'));
  fs.renameSync(cwd,cwd+'-old');fs.mkdirSync(cwd);
  done('busy');
  await wait(()=>current().status==='aborted');
  assert.match(current().message,/项目目录/);
  assert.equal(turns.size,1);
  assert.equal(store.getDispatch(group.tasks[0].dispatchId),null);
});

test('a directory swap during asynchronous model inspection is rejected before reservation', async t=>{
  const {c,scope,cwd,start,turns}=automationFixture(t);
  const inspect=c.codex.inspect;
  c.codex.inspect=async()=>{
    fs.renameSync(cwd,cwd+'-original');fs.mkdirSync(cwd);
    return inspect();
  };
  await assert.rejects(start(),/项目目录/);
  assert.deepEqual(c.automation.batches.list(scope),[]);
  assert.equal(turns.size,0);
});

test('moving the project does not strand live members or allow another chat to stop them', async t=>{
  const {c,scope,cwd,start,wait,store}=automationFixture(t,{confirmEach:false});
  let interruptions=0;
  c.codex.startTurn=(_,cb)=>({
    interrupt:async()=>{interruptions++;cb.onDone('aborted','','user stop');},
    answerQuestion:async()=>true,
  });
  const b=await start();
  const id=b.tasks[0].dispatchId;
  const current=()=>c.automation.batches.get(scope,b.batchId);
  await wait(()=>current().tasks[0].status==='running');
  fs.renameSync(cwd,cwd+'-moved');
  const original=c.automation.recordedScope(scope);
  await assert.rejects(c.automation.control({...scope,conversationId:'other'},b.batchId,'stop',current().revision));
  await assert.rejects(c.cancelDispatch(id,'',{...original,expectedInstanceId:'wrong'},b.batchId));
  assert.equal(interruptions,0);
  await c.automation.control(original,b.batchId,'stop',current().revision);
  await wait(()=>current().status==='aborted');
  assert.equal(interruptions,1);
  assert.equal(store.getDispatchStatus(id),'aborted');
  assert.equal(store.updateBlock('supervisor'),undefined);
});

test('first manual dispatch in ask mode does not change the revision or cancel queued jobs',async t=>{
  const {c,scope,submit,done,turns,start,wait,store}=automationFixture(t,{confirmEach:false,count:2});
  const before=store.getChatSettings(scope.conversationId);
  assert.equal(before.executor,'ask');
  const b=await start();
  const [a,z]=b.tasks.map(task=>task.dispatchId);
  await wait(()=>turns.has(a));
  await assert.rejects(submit('manual',{fromUi:true,executor:'opencode',mode:'read-only'}),/并发上限/);
  assert.deepEqual(store.getChatSettings(scope.conversationId),before);
  assert.equal(store.getDispatch('manual'),null);
  done(a);
  await wait(()=>turns.has(z));
  done(z);
  await wait(()=>c.automation.batches.get(scope,b.batchId).status==='completed');
  await submit('manual',{fromUi:true,executor:'opencode',mode:'read-only'});
  done('manual');
  assert.deepEqual(store.getChatSettings(scope.conversationId),before);
});

test('Codex inherited limits are checked at approval, after queuing, directory confirmation and follow-up',async t=>{
  const {c,scope,submit,turns,start,wait,store,other,defaults,done}=automationFixture(t,{write:true});
  const approve=b=>c.automation.control(scope,b.batchId,'approve',b.revision);
  const first=await start('changed');
  defaults.defaultSandbox='read-only';
  await assert.rejects(approve(first),/核实|收紧/);
  assert.equal(turns.size,0);
  defaults.defaultSandbox='workspace-write';
  await submit('slot',{fromUi:true,mode:'read-only'});
  await approve(first);
  defaults.defaultSandbox='read-only';
  done('slot');
  await wait(()=>c.automation.batches.get(scope,'changed').status==='failed');
  assert.ok(!turns.has(first.tasks[0].dispatchId));
  defaults.defaultSandbox='workspace-write';
  const panel={...scope,cwd:other};
  const outside=await start('external',panel);
  const id=outside.tasks[0].dispatchId;
  assert.ok(outside.needsDirectoryGrant);
  await assert.rejects(c.automation.control(panel,'external','approve',outside.revision),/目录/);
  defaults.codexConfigVerified=false;
  const approveOutside=()=>c.automation.control(panel,'external','approve',outside.revision,{authorizeDirectory:true});
  await assert.rejects(approveOutside(),/核实/);
  assert.equal(store.getDispatch(id),null);
  defaults.codexConfigVerified=true;
  await approveOutside();
  await wait(()=>turns.has(id));
  assert.equal(c.isDirAuthorized(other,scope.conversationId,true),false);
  done(id);
  defaults.defaultSandbox='read-only';
  await assert.rejects(c.continueDispatch({...panel,fromUi:true,parentDispatchId:id,dispatchId:'unsafe',reply:'more'}),/核实|收紧/);
  assert.equal(store.getDispatch('unsafe'),null);
});

async function notifyingGroup(t, options={}) {
  const f=automationFixture(t,{confirmEach:false,count:2,maxConcurrent:2,notifyParent:true,...options});
  const {c,store,scope,start,turns,wait}=f;
  const wakes=[];
  c.notifySidecar=()=>wakes.push(store.listPendingNotifications().map(n=>n.id));
  const batch=await start('review:group');
  const [a,b]=batch.tasks.map(task=>task.dispatchId);
  const current=()=>c.automation.batches.get(scope,batch.batchId);
  const control=action=>c.automation.control(scope,batch.batchId,action,current().revision);
  if (!options.confirmEach) await wait(()=>turns.size===2);
  return {...f,a,b,current,control,wakes};
}

for (const result of ['completed','failed']) test('stopping one member preserves the '+result+' group report',async t=>{
  const {a,b,turns,current,store,wait,wakes}=await notifyingGroup(t);
  turns.get(a).cb.onDone('aborted','','stopped');
  turns.get(b).cb.onDone(result,'success detail','failure detail');
  await wait(()=>current().status===(result==='failed'?'failed':'aborted'));
  const pending=store.listPendingNotifications();
  assert.equal(pending.length,1);
  const [report]=pending;
  assert.equal(report.kind,result);
  assert.equal(store.getDispatchStatus(report.dispatchId),null);
  assert.match(report.message,/aborted/);
  assert.match(report.message,result==='failed'?/failure detail/:/success detail/);
  assert.deepEqual(wakes,[[report.id]]);
});

test('a stop for the whole group stays silent even when one member has already finished',async t=>{
  const {a,b,done,turns,current,control,store,wait,wakes}=await notifyingGroup(t);
  done(a);
  await wait(()=>current().tasks[0].status==='completed');
  await control('stop');
  turns.get(b).cb.onDone('aborted','','stopped');
  await wait(()=>current().status==='aborted');
  assert.deepEqual(store.listPendingNotifications(),[]);
  assert.deepEqual(wakes,[]);
});

test('withdrawing authorization while awaiting group approval does not notify',async t=>{
  const {c,scope,turns,current,store,wait,wakes}=await notifyingGroup(t,{confirmEach:true});
  store.saveChatSettings(scope.conversationId,{codexSandbox:'read-only'});
  c.automation.batches.wake();
  await wait(()=>current().status==='aborted');
  assert.equal(turns.size,0);
  assert.deepEqual(store.listPendingNotifications(),[]);
  assert.deepEqual(wakes,[]);
});

test('retry supersedes only the previous pending report and invalidates its lease',async t=>{
  const {a,b,done,turns,current,control,store,wait}=await notifyingGroup(t);
  done(a,'unchanged peer');
  turns.get(b).cb.onDone('failed','','old failure');
  await wait(()=>current().status==='failed');
  const [previous]=store.listPendingNotifications();
  assert.match(previous.message,/old failure/);
  const lease=store.claimNotification(previous.id,0,previous.deliveryId);
  assert.ok(lease);
  const retry=await control('retry');
  assert.ok(!store.notificationClaimActive(previous.id,lease));
  assert.deepEqual(store.listPendingNotifications(),[]);
  const newId=retry.tasks[1].dispatchId;
  await wait(()=>turns.has(newId));
  done(newId,'retry result');
  await wait(()=>current().status==='completed');
  const pending=store.listPendingNotifications();
  assert.deepEqual(pending.map(n=>n.kind),['completed']);
  assert.doesNotMatch(pending[0].message,/old failure/);
  assert.match(pending[0].message,/unchanged peer/);
  assert.match(pending[0].message,/retry result/);
  assert.equal(turns.size,3);
});

for(const first of [true,false]) test('cleaning the '+(first?'first':'last')+' member erases its queued group excerpt',async t=>{
  const {a,b,done,c,current,scope,store,wait}=await notifyingGroup(t);
  done(a,'report A'); done(b,'report B');
  await wait(()=>current().status==='completed');
  const [report]=store.listPendingNotifications();
  assert.match(report.message,/report A/);
  assert.match(report.message,/report B/);
  const id=first?a:b;
  await c.deleteTask(id,false,false,scope,c.previewDeleteTask(id,scope).fingerprint);
  assert.deepEqual(store.listPendingNotifications(),[]);
  assert.equal(store.claimNotification(report.id,0,report.deliveryId),null);
  assert.equal(store.db.prepare('SELECT count(*) n FROM batch_notification_members').get().n,0);
});

test('a transient report write failure retries only the terminal transaction and sends one wake',async t=>{
  const {a,b,done,turns,current,store,wait,wakes}=await notifyingGroup(t);
  const enqueue=store.enqueueNotification.bind(store);
  let attempts=0;
  store.enqueueNotification=item=>{
    enqueue(item);
    if (++attempts===1) throw Object.assign(new Error('synthetic busy'),{errcode:5});
  };
  done(a,'first');done(b,'second');
  await wait(()=>current().status==='completed');
  assert.equal(attempts,2);
  assert.equal(turns.size,2);
  const reports=store.listPendingNotifications();
  assert.equal(reports.length,1);
  assert.deepEqual(wakes,[[reports[0].id]]);
  assert.equal(store.updateBlock('supervisor'),undefined);
});

test('upgrading a legacy group report verifies its revision and binds all retained instances',async t=>{
  const {a,b,done,current,store,wait,scope}=await notifyingGroup(t);
  done(a);done(b);
  await wait(()=>current().status==='completed');
  const [report]=store.listPendingNotifications();
  store.db.exec('DROP TABLE batch_notification_members');
  store.db.prepare('UPDATE notifications SET dispatch_id=? WHERE id=?').run(a,report.id);
  store.enqueueNotification({...report,id:'batch:review:group:1',dispatchId:a,conversationId:scope.conversationId});
  const migrated=new SupervisorStore(store.dataDir);
  t.after(()=>migrated.close());
  assert.deepEqual(migrated.listPendingNotifications().map(n=>n.id),[report.id]);
  assert.equal(migrated.listPendingNotifications()[0].dispatchId,report.dispatchId);
  // History can be evicted independently of notification retention.
  migrated.batchRows.remove(current().batchId);
  migrated.deleteDispatch(b);
  assert.deepEqual(migrated.listPendingNotifications(),[]);
});

for (const result of ['completed','failed','completed-before-withdrawal','stopped-by-user']) {
  test('revoking queued work keeps the correct summary when the first member is '+result,async t=>{
    const {c,scope,start,turns,wait,store,done}=automationFixture(t,{confirmEach:false,count:2,maxConcurrent:1,notifyParent:true});
    const wakes=[];
    c.notifySidecar=()=>wakes.push(store.listPendingNotifications().map(n=>n.id));
    const group=await start();
    const [first,second]=group.tasks.map(task=>task.dispatchId);
    const current=()=>c.automation.batches.get(scope,group.batchId);
    await wait(()=>current().tasks[0].status==='running' && current().tasks[1].status==='queued');
    // A CLI result and a policy edit can arrive before the same scheduler pass.
    if (result==='completed-before-withdrawal') done(first,'kept result');
    store.saveChatSettings(scope.conversationId,{codexSandbox:'read-only'}); c.automation.batches.wake();
    await wait(()=>current().tasks[1].status==='aborted');
    if (result!=='completed-before-withdrawal') {
      assert.equal(current().tasks[0].status,'running');
      assert.deepEqual(store.listPendingNotifications(),[]);
      if (result==='stopped-by-user') await c.automation.control(scope,group.batchId,'stop',current().revision);
      if (result==='failed') turns.get(first).cb.onDone('failed','','kept failure');
      else done(first,'kept result');
    }
    await wait(()=>current().status==='aborted');
    assert.equal(turns.size,1);
    assert.equal(store.getDispatch(second),null);
    const reports=store.listPendingNotifications();
    if (result==='stopped-by-user') {
      assert.deepEqual(reports,[]);
      assert.deepEqual(wakes,[]);
      return;
    }
    assert.match(current().message,/授权或对话配置已改变/);
    assert.equal(reports.length,1);
    assert.equal(reports[0].kind,result==='failed'?'failed':'completed');
    assert.match(reports[0].message,/部分中止/);
    assert.match(reports[0].message,result==='failed'?/kept failure/:/kept result/);
    assert.deepEqual(wakes,[[reports[0].id]]);
  });
}

test('revoking a fully queued group before any member starts stays silent',async t=>{
  const {c,scope,submit,start,turns,wait,store,done}=automationFixture(t,{confirmEach:false,notifyParent:true});
  await submit('busy',{mode:'read-only',fromUi:true,notifyParent:false});
  const group=await start();
  const current=()=>c.automation.batches.get(scope,group.batchId);
  await wait(()=>current().message?.includes('并发'));
  store.saveChatSettings(scope.conversationId,{codexSandbox:'read-only'}); c.automation.batches.wake();
  await wait(()=>current().status==='aborted');
  done('busy');
  assert.deepEqual([...turns.keys()],['busy']);
  assert.deepEqual(store.listPendingNotifications(),[]);
});

test('automated worktree follow-ups require the original checkout even when its Git marker is copied',async t=>{
  const {c,store,scope,save,start,wait,turns,done,follow}=automationFixture(t,{confirmEach:false,write:true});
  save({workspaceMode:'worktree'});
  const batch=await start();
  const id=batch.tasks[0].dispatchId;
  await wait(()=>turns.has(id));
  done(id);
  await wait(()=>c.automation.batches.get(scope,batch.batchId).status==='completed');
  const rec=store.getDispatch(id);
  assert.equal(rec.workspaceKind,'worktree');
  const wt=rec.workdir;
  fs.renameSync(wt,wt+'-original');
  fs.mkdirSync(wt);
  fs.copyFileSync(path.join(wt+'-original','.git'),path.join(wt,'.git'));
  await assert.rejects(follow(id,'replaced'),/Worktree/);
  assert.equal(store.getDispatch('replaced'),null);
  assert.equal(turns.size,1);
  fs.renameSync(wt,wt+'-copy');
  fs.renameSync(wt+'-original',wt);
  fs.writeFileSync(path.join(wt,'main.txt'),'normal edit');
  git(wt,'commit','-qam','normal commit');
  await follow(id,'restored');
  assert.match(rec.worktreeIdentity,/^[a-f0-9]{64}$/);
  assert.equal(store.getDispatch('restored').worktreeIdentity,rec.worktreeIdentity);
  done('restored');
  await wait(()=>c.automation.batches.get(scope,batch.batchId).status==='completed');
  assert.ok(store.getDispatch('restored').outputVersion);
});

test('worktree registration persists through pending confirmation, a second store and a fork',async t=>{
  const {c,store,scope,save,submit,done,follow}=fixture(t);
  save({workspaceMode:'worktree'});
  assert.equal((await submit('pending-wt',{executor:''})).status,'pending');
  const {workdir}=await c.confirmPendingDispatch('pending-wt','opencode',{...scope,fromUi:true});
  done('pending-wt');
  const second=new SupervisorStore(store.dataDir);
  t.after(()=>second.close());
  const original=second.getDispatch('pending-wt');
  assert.equal(original.workspaceKind,'worktree');
  assert.match(original.worktreeIdentity,/^[a-f0-9]{64}$/);
  c.opencode.forkSession=async()=> 'new-fork';
  const fork=await c.forkSession('pending-wt',scope);
  assert.equal(second.getDispatch(fork.newDispatchId).worktreeIdentity,original.worktreeIdentity);
  fs.renameSync(workdir,workdir+'-old');
  fs.mkdirSync(workdir);
  await assert.rejects(follow(fork.newDispatchId,'changed-fork'),/Worktree/);
  await assert.rejects(c.forkSession('pending-wt',scope),/Worktree/);
  assert.equal(second.getDispatch('changed-fork'),null);
});

test('a replaced worktree subdirectory cannot receive prompts, approvals or steering while stop remains available',async t=>{
  const {c,pkg,scope,submit,save,turns,store}=fixture(t);
  save({workspaceMode:'worktree'});
  const panel={...scope,cwd:pkg,fromUi:true};
  const id='live-wt';
  const {workdir}=await submit(id,{cwd:pkg});
  const {opts,cb}=turns.get(id);
  opts.assertBeforePrompt();
  cb.onQuestion({questionId:'wt-approve',kind:'approval',title:'approve',prompt:'test',options:[]});
  const handle=c.activeCodex.get(id);
  let sent=0;
  handle.steer=async()=>{sent++;return {ok:true};};
  handle.answerQuestion=async()=>{sent++;return true;};
  handle.interrupt=async()=>cb.onDone('aborted','','stopped');
  fs.renameSync(workdir,workdir+'-old');
  fs.mkdirSync(workdir);
  assert.throws(()=>opts.assertBeforePrompt(),/Worktree/);
  await assert.rejects(c.steerDispatch({...panel,dispatchId:id,message:'test'}),/Worktree/);
  await assert.rejects(c.replyQuestion('wt-approve','accept',panel),/Worktree/);
  assert.equal(sent,0);
  await c.cancelDispatch(id,'stop',panel);
  assert.equal(store.getDispatchStatus(id),'aborted');
});

test('a pre-upgrade worktree with no saved identity remains reviewable but cannot be resumed by path',async t=>{
  const {c,scope,submit,save,done,store,follow}=fixture(t);
  save({workspaceMode:'worktree'});
  await submit('old-wt');
  done('old-wt','saved result');
  store.db.prepare("UPDATE dispatches SET worktree_identity='' WHERE dispatch_id=?").run('old-wt');
  await assert.rejects(follow('old-wt','cannot-rebind'),/缺少 Worktree/);
  assert.equal(store.getDispatch('old-wt').finalMessage,'saved result');
  assert.ok(c.applyWorktreeChanges('old-wt','preview_discard',scope).ok);
});

test('worktree is checked again after an asynchronous Codex permission read',async t=>{
  const {c,scope,save,start,wait,turns,done,follow,store}=automationFixture(t,{confirmEach:false,write:true});
  save({workspaceMode:'worktree'});
  const batch=await start();
  const id=batch.tasks[0].dispatchId;
  await wait(()=>turns.has(id));
  done(id);
  await wait(()=>c.automation.batches.get(scope,batch.batchId).status==='completed');
  const wt=store.getDispatch(id).workdir;
  const read=c.codex.readPermissionDefaults;
  c.codex.readPermissionDefaults=async(...args)=>{
    fs.renameSync(wt,wt+'-old');
    fs.mkdirSync(wt);
    return read(...args);
  };
  await assert.rejects(follow(id,'swap-during-read'),/Worktree/);
  assert.equal(turns.size,1);
  assert.equal(store.getDispatch('swap-during-read'),null);
});

test('native model metadata streams and persists per turn without pinning CLI defaults',async t=>{
  const {c,scope,store,turns,done,submit,follow}=fixture(t);
  const before=store.getChatSettings(scope.conversationId);
  await submit('native',{executor:'opencode'});
  const start=c.getTaskStream('native',0,scope);
  const report=turns.get('native').cb.onModel;
  assert.equal(start.model,'');
  report('provider/team/actual','max','orchestrator');
  const live=c.getTaskStream('native',start.revision,scope,start.versions);
  assert.deepEqual([live.model,live.effort,live.opencodeAgent],['provider/team/actual','max','orchestrator']);
  report('provider/team/actual','max','orchestrator');
  assert.equal(c.getTaskStream('native',live.revision,scope,live.versions).changed,false);
  done('native');
  assert.equal(store.getDispatch('native').model,'provider/team/actual');
  const saved=store.getChatSettings(scope.conversationId);
  assert.equal(saved.opencodePolicy,before.opencodePolicy);
  assert.equal(saved.opencodeAgent,before.opencodeAgent);
  assert.equal(saved.opencodeModel,before.opencodeModel);
  await follow('native','next-native');
  const next=turns.get('next-native');
  assert.equal(next.opts.model,undefined);
  assert.equal(next.opts.agent,undefined);
  next.cb.onModel('provider/next','high','build');
  done('next-native');
  assert.equal(store.getDispatch('next-native').model,'provider/next');
  assert.equal(store.getDispatch('native').model,'provider/team/actual');
});

test('one-off model overrides survive directory confirmation and later turns retain the source identity',async t=>{
  const {c,scope,other,store,turns,done}=automationFixture(t);
  const panel={...scope,cwd:other,fromUi:true};
  const config=await c.automation.single(panel,{id:'main',executor:'codex',mode:'write',
    prompt:'test',options:{model:'demo',effort:'max'},dependsOn:[]});
  const settings=store.getChatSettings(scope.conversationId);
  const request={...scope,cwd:other,prompt:'test',strictWorkspace:true,executor:'codex',mode:'write',
    dispatchId:'one-off',automation:config};
  assert.equal((await c.submitDispatch(request)).status,'pending');
  assert.equal(store.batchRows.isBusy(),false);
  await c.confirmPendingDispatch('one-off','codex',panel);
  assert.equal(turns.get('one-off').opts.model,'demo');
  assert.equal(turns.get('one-off').opts.effort,'high');
  done('one-off');
  assert.deepEqual(store.getChatSettings(scope.conversationId),settings);
  const next=dispatchId=>c.continueDispatch({...panel,parentDispatchId:'one-off',dispatchId,reply:'again'});
  await next('second');
  assert.equal(turns.get('second').opts.model,undefined);
  done('second');
  fs.renameSync(other,other+'-prior');fs.mkdirSync(other);
  await assert.rejects(next('third'),/项目目录/);
  assert.equal(turns.size,2);
});

for(const action of ['stop','stop_member']) test('cross-window '+action+' blocks an in-flight handshake before native prompt',async t=>{
  const {store,scope,start,c,turns,wait}=automationFixture(t,{confirmEach:false});
  const b=await start();
  const did=b.tasks[0].dispatchId;
  await wait(()=>turns.has(did));
  const {opts}=turns.get(did);
  assert.notEqual(opts.assertBeforePrompt(),false);
  const second=new SupervisorStore(store.dataDir);
  const remote=new SupervisorCoordinator(second);
  t.after(()=>{remote.closeReviews();second.close()});
  const current=c.automation.batches.get(scope,b.batchId);
  await remote.automation.control(scope,b.batchId,action,current.revision,{taskId:b.tasks[0].id});
  assert.equal(opts.assertBeforePrompt(),false);
  turns.get(did).cb.onDone('aborted','','');
  await wait(()=>c.automation.batches.get(scope,b.batchId).status==='aborted');
});

test('group limits and dynamic resource changes preserve accepted work, no extra operations after stopping a prerequisite',async t=>{
  const {store,scope,c,turns,wait,start,done}=automationFixture(t,{maxConcurrent:3,count:3});
  const b=await start();
  const current=()=>c.automation.batches.get(scope,b.batchId);
  await c.automation.control(scope,b.batchId,'approve',b.revision,{maxConcurrent:1});
  await wait(()=>current().tasks[0].status==='running');
  const [first,second,third]=b.tasks.map(t=>t.dispatchId);
  c.automation.savePolicy({...c.automation.policy(),maxConcurrent:2,minFreeMiB:1});
  await wait(()=>current().message?.includes('本组并发'));
  assert.equal(turns.size,1);
  await c.automation.control(scope,b.batchId,'stop_member',current().revision,{taskId:'1'});
  done(first);
  await wait(()=>turns.has(third));
  assert.equal(store.getDispatch(second),null);
  done(third);
  await wait(()=>current().status==='aborted');
  assert.deepEqual(current().tasks.map(t=>t.status),['completed','aborted','completed']);
});

test('multiple writers in a non-Git workspace serialize without initializing Git or changing the workspace policy',async t=>{
  const {c,scope,other,store,turns,wait,start,done}=automationFixture(t,{maxConcurrent:3,count:2,write:true});
  const target={...scope,cwd:other};
  const b=await start('serial',target);
  assert.equal(b.serializeWrites,true);
  assert.equal(turns.size,0);
  assert.ok(!fs.existsSync(path.join(other,'.git')));
  await c.automation.control(target,b.batchId,'approve',b.revision,{authorizeDirectory:true});
  const [a,z]=b.tasks.map(t=>t.dispatchId);
  const current=()=>c.automation.batches.get(target,b.batchId);
  await wait(()=>current().tasks[0].status==='running');
  assert.equal(turns.size,1);
  done(a);await wait(()=>turns.has(z));done(z);
  await wait(()=>current().status==='completed');
  assert.equal(store.getChatSettings(scope.conversationId).workspaceMode,'auto');
  assert.equal(c.isDirAuthorized(other,scope.conversationId,true),false);
  assert.ok(!fs.existsSync(path.join(other,'.git')));
});

async function reviewFixture(t,workspaceMode='worktree', options={}) {
  const f=fixture(t);
  const {c,scope,save,turns,store}=f;
  save({workspaceMode});
  c.automation.savePolicy({...c.automation.policy(),maxConcurrent:3,minFreeMiB:0});
  c.codex.inspect=async()=>({status:{available:true,defaultModel:'cx'},models:[{id:'cx',efforts:['high']}]});
  c.opencode.inspect=async()=>({status:{available:true,defaultModel:'local/oc',defaultAgent:'build'},
    models:[{id:'local/oc',efforts:['high']}],capabilities:{agents:[{id:'build',mode:'primary'}]}});
  const state=()=>c.automation.batches.get(scope,'handoff');
  const wait=async fn=>{
    for(let i=0;i<350;i++){if(fn())return;await new Promise(r=>setTimeout(r,15));}
    throw Error('Timeout '+JSON.stringify(state()));
  };
  const w=id=>({id,executor:'opencode',prompt:'write code',mode:'write',options:{agent:'build'},dependsOn:[]});
  const b=await c.automation.submit(scope,{batchId:'handoff',title:'review',notifyParent:true,
    tasks:[w('write'),...(options.pair?[w('two')]:[]),{id:'review',executor:'codex',prompt:'review changed code',
    mode:'read-only',options:{role:'review'},dependsOn:options.pair?['write','two']:['write'],reviewOf:options.reviewOf},
    ...(options.gate?[{id:'gate',executor:'codex',prompt:'gate',mode:'read-only',options:{role:'plan'},dependsOn:[]}]:[]),
    ...(options.downstream?[{id:'report',executor:'codex',prompt:'report',mode:'read-only',options:{role:'plan'},dependsOn:['review',...(options.gate?['gate']:[])]}]:[]),
    ...(options.final?[{id:'final',executor:'codex',prompt:'final',mode:'read-only',options:{role:'plan'},dependsOn:['report']}]:[])]});
  const first=b.tasks[0].dispatchId,review=b.tasks.find(t=>t.id==='review').dispatchId;
  const act=(action,opts)=>c.automation.control(scope,b.batchId,action,state().revision,opts);
  const start=async()=>{
    await act('approve');await wait(()=>turns.has(first));return turns.get(first).opts.workdir;
  };
  const begin=async()=>{
    const dir=await start();
    f.write('main.txt','version one',dir);f.write('new-source.ts','new contents',dir);
    turns.get(first).cb.onUsage(null,{total:15});
    f.done(first,'written summary');
    await wait(()=>turns.has(review));
    return dir;
  };
  const followWriter=(dispatchId='follow',attachments)=>c.continueDispatch({...scope,fromUi:true,
    parentDispatchId:first,dispatchId,reply:'continue implementation',attachments,notifyParent:false});
  return {...f,state,wait,b,first,review,act,start,begin,followWriter};
}

for(const mode of ['auto','worktree'])test('handoff: '+mode+' review receives exact files, baseline and a read lock',async t=>{
  const {begin,act,b,first,review,state,c,scope,wait,store,cwd,turns,done,read,followWriter}=await reviewFixture(t,mode);
  assert.equal(b.tasks[1].reviewOf,'write');
  const dir=await begin();
  const opts=turns.get(review).opts;
  assert.equal(opts.mode,'read-only');assert.equal(opts.workdir,dir);
  assert.equal(read('new-source.ts',dir),'new contents');
  assert.match(opts.prompt,/new-source.ts/);assert.match(opts.prompt,/written summary/);
  assert.doesNotMatch(opts.prompt,/new contents/);
  if(mode==='worktree'){
    assert.notEqual(dir,cwd);
    assert.equal(read('main.txt'),'base\n');
    assert.throws(()=>c.applyWorktreeChanges(first,'preview_discard',scope),/运行中/);
  }else assert.equal(dir,cwd);
  const author=store.getDispatch(first);
  assert.equal(store.getDispatch(review).reviewTarget.instanceId,author.instanceId);
  assert.equal(store.getDispatch(review).reviewTarget.version,author.outputVersion);
  const pending=await followWriter('follow',[{name:'note.txt',data:Buffer.from('verified').toString('base64')}]);
  assert.equal(pending.status,'pending');
  assert.ok(!turns.has('follow'));assert.equal(state().tasks[0].status,'queued');
  await assert.rejects(c.confirmPendingDispatch('follow','opencode',{...scope,fromUi:true}),/排队/);
  await assert.rejects(followWriter('double'),/排队/);
  assert.equal(read('main.txt',dir),'version one');
  done(review,'review one');
  await wait(()=>turns.has('follow'));
  assert.equal(turns.get('follow').opts.resumeSessionId,author.nativeSessionId);
  assert.equal(turns.get('follow').opts.attachments.length,1);
  assert.equal(store.getDispatch('follow').batchMemberId,'write');
  assert.equal(state().tasks[0].turnCount,2);
  assert.ok(state().tasks[1].reviewStale);
  assert.equal(state().status,'running');
  assert.equal(store.listPendingNotifications().length,0);
  fs.writeFileSync(path.join(dir,'main.txt'),'version two');
  turns.get('follow').cb.onUsage(null,{total:24});
  done('follow','updated summary');
  await wait(()=>state().status==='completed');
  assert.equal(state().totalTokens,39);
  assert.equal(store.listPendingNotifications().length,1);
  assert.ok(!store.listPendingNotifications()[0].message.includes('review one'));
  await act('rereview',{taskId:'review'});
  const next=state().tasks[1].dispatchId;
  assert.notEqual(next,review);
  await wait(()=>turns.has(next));
  assert.equal(turns.get(next).opts.workdir,dir);
  assert.equal(store.getDispatch(next).reviewTarget.turn,2);
  assert.equal(read('main.txt',dir),'version two');
  done(next,'review two');
  await wait(()=>state().status==='completed');
  assert.ok(!state().tasks[1].reviewStale);
  assert.equal(store.listPendingNotifications().length,1);
  assert.match(store.listPendingNotifications()[0].message,/review two/);
});

test('handoff: stopping the group cancels a queued follow-up and no member restarts',async t=>{
  const {begin,review,state,act,wait,store,turns,followWriter}=await reviewFixture(t);
  await begin();
  await followWriter();
  await act('stop');
  turns.get(review).cb.onDone('aborted','','cancelled');
  await wait(()=>state().status==='aborted');
  assert.equal(store.getDispatch('follow').status,'aborted');
  assert.equal(turns.size,2);
  assert.equal(store.batchRows.booked(),0);
  assert.deepEqual(store.listPendingNotifications(),[]);
});

test('handoff: changes outside the supervisor during review invalidate the verdict',async t=>{
  const {begin,review,state,wait,store,done,write,c,scope}=await reviewFixture(t);
  const dir=await begin();
  write('main.txt','external update',dir);
  done(review,'old verdict');
  await wait(()=>state().status==='completed');
  assert.equal(state().tasks[1].reviewStale,true);
  assert.equal(store.getDispatch(review).reviewStale,true);
  await assert.rejects(c.continueDispatch({...scope,fromUi:true,parentDispatchId:review,dispatchId:'bad',reply:'more'}),/过期|版本/);
});

test('handoff: two writers require selecting a code source rather than reviewing the unchanged main checkout',async t=>{
  const f=await reviewFixture(t,'auto',{pair:true});
  await assert.rejects(f.act('approve'),/审查对象/);
  assert.equal(f.turns.size,0);
  const g=await reviewFixture(t,'auto',{pair:true,reviewOf:'two'});
  const firstDir=await g.start();
  const second=g.b.tasks[1].dispatchId;
  await g.wait(()=>g.turns.has(second));
  const secondDir=g.turns.get(second).opts.workdir;
  assert.notEqual(firstDir,secondDir);
  g.write('main.txt','first',firstDir);
  g.write('main.txt','second',secondDir);
  g.done(g.first);g.done(second);
  await g.wait(()=>g.turns.has(g.review));
  assert.equal(g.turns.get(g.review).opts.workdir,secondDir);
  g.done(g.review);await g.wait(()=>g.state().status==='completed');
});

test('handoff: a completed member resumes as a new group turn, dismissal keeps later chat independent',async t=>{
  const {begin,state,wait,act,done,review,store,followWriter}=await reviewFixture(t);
  await begin();done(review);await wait(()=>state().status==='completed');
  assert.equal(store.listPendingNotifications().length,1);
  await followWriter();assert.equal(state().status,'running');
  assert.equal(store.listPendingNotifications().length,0);
  done('follow');await wait(()=>state().status==='completed');
  await act('dismiss');
  await followWriter('detached');assert.equal(store.getDispatch('detached').batchId,undefined);
  done('detached');assert.ok(!store.batchRows.isBusy());
});

test('handoff: stale reviews hold transitive dependencies until a deliberate re-review',async t=>{
  const {begin,review,state,act,wait,done,turns,write}=await reviewFixture(t,'worktree',{downstream:true});
  const dir=await begin();
  write('main.txt','updated by editor',dir);
  done(review,'outdated');
  await wait(()=>state().status==='failed');
  assert.equal(state().tasks[2].status,'blocked');
  assert.equal(turns.size,2);
  await assert.rejects(act('retry'),/重新审查/);
  await act('rereview',{taskId:'review'});
  const again=state().tasks[1].dispatchId;
  await wait(()=>turns.has(again));
  assert.equal(turns.size,3);
  done(again,'corrected review');
  const report=state().tasks[2].dispatchId;
  await wait(()=>turns.has(report));
  assert.match(turns.get(report).opts.prompt,/corrected review/);
  assert.doesNotMatch(turns.get(report).opts.prompt,/outdated/);
  done(report);await wait(()=>state().status==='completed');
});

test('handoff: scope checks fence review forks, independent writes and early cancellation',async t=>{
  const {begin,scope,c,review,wait,state,done,turns,submit,followWriter,act}=await reviewFixture(t,'auto');
  await begin();
  await assert.rejects(c.forkSession(review,scope),/不可分叉/);
  await assert.rejects(submit('incompatible',{mode:'write'}),/审查/);
  await followWriter();
  await act('stop_member',{taskId:'write'});
  await wait(()=>state().tasks[0].status==='completed');
  done(review,'reviewed first');
  await wait(()=>state().status==='completed');
  assert.equal(turns.size,2);
  assert.equal(state().tasks[0].turnCount,1);
  assert.equal(state().totalTokens,15);
  assert.equal(c.store.getDispatchStatus('follow'),'aborted');
  assert.equal(c.store.getDispatch('follow').nativeSessionId,'');
  assert.equal(c.store.canAutoContinue(state().tasks[0].dispatchId),false);
  await c.continueDispatch({...scope,parentDispatchId:review,dispatchId:'ask',reply:'more'});
  done('ask');await wait(()=>state().status==='completed');
  await followWriter('later');assert.ok(turns.has('later'));done('later');
  await wait(()=>state().status==='completed');
});

test('handoff: a waiting writer does not monopolize the next free slot',async t=>{
  const {begin,scope,c,review,wait,state,done,turns,followWriter}=await reviewFixture(t);
  await begin();await wait(()=>state().tasks[1].status==='running');
  await followWriter();
  const group=await c.automation.submit(scope,{batchId:'other',title:'other',notifyParent:false,
    tasks:[{id:'independent',executor:'codex',prompt:'other',mode:'read-only',options:{role:'review'},dependsOn:[]}]});
  await c.automation.control(scope,group.batchId,'approve',group.revision);
  await wait(()=>turns.has(group.tasks[0].dispatchId));
  assert.ok(!turns.has('follow'));
  done(group.tasks[0].dispatchId);done(review);
  await wait(()=>turns.has('follow'));done('follow');
  await wait(()=>state().status==='completed');
});

test('handoff: stale marking is atomic with a second window resuming before the scheduler sync',async t=>{
  const {c,scope,first,begin,review,wait,state,done,store,write}=await reviewFixture(t);
  const dir=await begin();await wait(()=>state().tasks[1].status==='running');
  const wake=c.automation.batches.wake.bind(c.automation.batches);
  c.automation.batches.wake=()=>{};
  done(review,'obsolete approval');
  await wait(()=>store.getDispatchStatus(review)==='completed');
  const db=new SupervisorStore(store.dataDir);
  const remote=new SupervisorCoordinator(db);
  remote.setWorkspaceRoots([scope.cwd]);
  t.after(()=>{remote.closeReviews();db.close()});
  let finish;
  remote.opencode.inspect=c.opencode.inspect;
  remote.opencode.startTurn=(_,cb)=>{finish=cb.onDone;return {interrupt:async()=>{}}};
  remote.opencode.refreshUsageAfterTurn=()=>{};
  await remote.continueDispatch({...scope,fromUi:true,parentDispatchId:first,dispatchId:'more',reply:'again'});
  assert.equal(store.getDispatch(review).reviewStale,true);
  write('main.txt','V2',dir);
  c.automation.batches.wake=wake;wake();
  finish('completed','new version');
  await wait(()=>state().status==='completed');
  assert.ok(state().tasks[1].reviewStale);
  assert.ok(store.listPendingNotifications().every(n=>!n.message.includes('obsolete approval')));
});

test('handoff: review after completion can expire on an external edit without mutating the accepted snapshot',async t=>{
  const {c,scope,begin,review,state,done,store,wait,write}=await reviewFixture(t);
  const dir=await begin();done(review,'earlier receipt');
  await wait(()=>state().status==='completed');
  assert.equal(store.listPendingNotifications().length,1);
  const snapshot=await c.buildSnapshot({...scope,overview:true});
  assert.ok(snapshot.tasks.every(t=>t.summaryOnly));
  const target=store.getDispatch(review).reviewTarget;
  assert.equal(target.turn,1);
  await wait(()=>!c.reviews.checking);
  write('manual-change.txt','manual',dir);
  c.reviews.lastCheck.clear();
  await c.buildSnapshot({...scope,overview:true});
  await wait(()=>state().tasks[1].reviewStale);
  assert.equal(store.listPendingNotifications().length,0);
  assert.equal(store.getDispatch(review).reviewStale,true);
  assert.deepEqual(store.getDispatch(review).reviewTarget,target);
});

test('handoff: confirmed Codex permissions survive summary, history and streaming updates',async t=>{
  const {scope,c,store,turns,submit,done}=fixture(t);
  await submit('permission');
  const initial=c.getTaskStream('permission',0,scope);
  turns.get('permission').cb.onPermissions('workspace-write','on-request');
  const stream=c.getTaskStream('permission',initial.revision,scope,initial.versions);
  assert.equal(stream.effectiveSandbox,'workspace-write');
  assert.equal(stream.effectiveApproval,'on-request');
  done('permission');
  assert.equal(store.getDispatch('permission').effectiveSandbox,'workspace-write');
  assert.equal(store.listDispatches({...scope,summary:true})[0].effectiveApproval,'on-request');
  assert.equal(store.getChatSettings(scope.conversationId).codexSandbox,'inherit');
});

test('handoff: closing a workspace blocks queued MCP prompts and a late native handshake',async t=>{
  for (const queued of [true,false]) {
    const f=await reviewFixture(t,'auto');await f.begin();
    if(!queued){f.done(f.review);await f.wait(()=>f.state().status==='completed');}
    const receipt=await f.follow(f.first,'more');
    f.c.setWorkspaceRoots([]);
    if(queued){
      assert.equal(receipt.status,'pending');f.done(f.review);
      await f.wait(()=>f.store.getDispatchStatus('more')==='failed');
      assert.match(f.store.getDispatch('more').error,/授权已失效/);
      assert.ok(!f.turns.has('more'));
      f.c.setWorkspaceRoots([f.cwd]);f.c.automation.batches.wake();
      await f.wait(()=>f.state().status==='failed');
      assert.ok(!f.turns.has('more'));
    }else{
      assert.throws(()=>f.turns.get('more').opts.assertBeforePrompt(),/工作区/);
      f.turns.get('more').cb.onDone('failed','','workspace closed');
      await f.wait(()=>f.state().status==='failed');
    }
  }
});

test('handoff: the first queued reviewer gets the previous turn before a later writer',async t=>{
  const f=await reviewFixture(t);await f.begin();f.done(f.review);await f.wait(()=>f.state().status==='completed');
  f.c.automation.savePolicy({...f.c.automation.policy(),maxConcurrent:1});
  await f.submit('other',{mode:'read-only'});
  assert.equal((await f.follow(f.review,'reader')).status,'pending');
  assert.equal((await f.followWriter()).status,'pending');
  f.done('other');await f.wait(()=>f.turns.has('reader'));
  assert.ok(!f.turns.has('follow'));
  assert.notEqual(await f.turns.get('reader').opts.assertBeforePrompt(),false);
  f.done('reader');await f.wait(()=>f.turns.has('follow'));
  assert.ok(f.state().tasks[1].reviewStale);f.done('follow');
  await f.wait(()=>f.state().status==='completed');
});

test('partial cancellation preserves other member chat, whole-group cancellation fences it',async t=>{
  for(const stop of [true,false]){
    const f=await notifyingGroup(t);f.done(f.a);
    await f.wait(()=>f.current().tasks[0].status==='completed');
    if(stop)await f.control('stop');
    f.turns.get(f.b).cb.onDone('aborted','','cancelled');
    await f.wait(()=>f.current().status==='aborted');
    assert.equal(f.current().stopped,stop);
    if(stop)await assert.rejects(f.follow(f.a,'follow'),/停止/);
    else{
      await f.follow(f.a,'follow');f.done('follow');
      await f.wait(()=>f.current().status==='aborted');
    }
  }
});

test('direct, single override, pending confirmation and chat share the group capacity budget',async t=>{
  const f=automationFixture(t,{confirmEach:false});
  await f.submit('prev',{mode:'read-only'});f.done('prev');
  const pending=await f.submit('pick',{executor:'',mode:'read-only'});
  assert.equal(pending.status,'pending');
  const group=await f.start();await f.wait(()=>f.turns.has(group.tasks[0].dispatchId));
  const automation=await f.c.automation.single(f.scope,{executor:'codex',mode:'read-only',options:{}});
  await assert.rejects(f.submit('override',{automation,mode:'read-only'}),/并发上限/);
  await assert.rejects(f.submit('plain',{mode:'read-only'}),/并发上限/);
  await assert.rejects(f.follow('prev','resumed'),/并发上限/);
  await assert.rejects(f.c.confirmPendingDispatch('pick','codex',{...f.scope,fromUi:true}),/并发上限/);
  assert.equal(f.store.getDispatchStatus('pick'),'pending');
  assert.equal(f.store.listRunningDispatches().length,1);
  f.done(group.tasks[0].dispatchId);
  await f.c.confirmPendingDispatch('pick','codex',{...f.scope,fromUi:true});f.done('pick');
});

test('handoff: downstream admission verifies the directory even without panel polling',async t=>{
  const f=await reviewFixture(t,'worktree',{downstream:true,gate:true});
  const dir=await f.begin();
  f.done(f.review,'obsolete verdict');await f.wait(()=>f.state().tasks[1].status==='completed');
  f.write('main.txt','edited while waiting',dir);
  const gate=f.b.tasks[2].dispatchId;await f.wait(()=>f.turns.has(gate));f.done(gate);
  await f.wait(()=>f.state().status==='failed');
  assert.equal(f.state().tasks[3].status,'blocked');
  assert.equal(f.state().tasks[1].reviewStale,true);
  assert.ok(!f.turns.has(f.b.tasks[3].dispatchId));
  assert.ok(f.store.listPendingNotifications().every(n=>!n.message.includes('obsolete verdict')));
  await f.act('rereview',{taskId:'review'});
  const fresh=f.state().tasks[1].dispatchId;await f.wait(()=>f.turns.has(fresh));f.done(fresh,'fresh review');
  const report=f.state().tasks[3].dispatchId;await f.wait(()=>f.turns.has(report));
  assert.match(f.turns.get(report).opts.prompt,/fresh review/);f.done(report);
  await f.wait(()=>f.state().status==='completed');
});

test('handoff: versions are checked again at prompt and completion, and stale summaries stay out of the outbox',async t=>{
  for(const during of [false,true]){
    const f=await reviewFixture(t,'worktree',{downstream:true});
    const dir=await f.begin();f.done(f.review,'accepted first');
    const report=f.b.tasks[2].dispatchId;await f.wait(()=>f.turns.has(report));
    const check=f.turns.get(report).opts.assertBeforePrompt;
    if(during)assert.notEqual(await check(),false);
    f.write('main.txt','new code',dir);
    if(!during)await assert.rejects(async()=>await check(),/变化|核验/);
    f.done(report,'outdated downstream');
    await f.wait(()=>f.state().status==='completed');
    assert.equal(f.state().tasks[1].reviewStale,true);
    assert.equal(f.state().tasks[2].resultStale,true);
    assert.ok(f.store.listPendingNotifications().every(n=>!n.message.includes('outdated downstream')));
  }
});

test('handoff: rereview excludes all stale descendants until explicit follow-up gets fresh evidence',async t=>{
  const f=await reviewFixture(t,'worktree',{downstream:true,final:true});const dir=await f.begin();
  f.done(f.review,'old review');const [report,final]=f.b.tasks.slice(2).map(t=>t.dispatchId);
  await f.wait(()=>f.turns.has(report));f.done(report,'PASS version one');
  await f.wait(()=>f.turns.has(final));f.done(final,'ACCEPT version one');await f.wait(()=>f.state().status==='completed');
  await f.follow(f.first,'rewrite');f.write('main.txt','version two',dir);f.done('rewrite');
  await f.wait(()=>f.state().status==='completed');
  await f.act('rereview',{taskId:'review'});
  const next=f.state().tasks[1].dispatchId;await f.wait(()=>f.turns.has(next));f.done(next,'FAIL version two');
  await f.wait(()=>f.state().status==='completed');
  const summary=f.c.automation.summarize(f.scope,f.state());
  for(const row of summary.tasks.slice(2)){
    assert.equal(row.resultStale,true);assert.equal(row.result,undefined);
    assert.ok(f.store.getDispatch(row.dispatchId).resultStale);
  }
  const [notice]=f.store.listPendingNotifications();
  assert.match(notice.message,/FAIL version two/);assert.doesNotMatch(notice.message,/PASS version one|ACCEPT version one/);
  await assert.rejects(f.follow(final,'too-early'),/前置/);
  await f.follow(report,'report-two');
  assert.match(f.turns.get('report-two').opts.prompt,/FAIL version two/);
  f.done('report-two','new report');await f.wait(()=>f.state().status==='completed');
  assert.ok(!f.state().tasks[2].resultStale);assert.ok(f.state().tasks[3].resultStale);
  await f.follow(final,'final-two');assert.match(f.turns.get('final-two').opts.prompt,/new report/);
  f.done('final-two');await f.wait(()=>f.state().status==='completed');
  assert.ok(f.state().tasks.every(t=>!t.reviewStale&&!t.resultStale));
});

test('handoff: in-place review runs after its chosen writer without leaking extra dependency summaries',async t=>{
  const f=await reviewFixture(t,'in-place',{pair:true,reviewOf:'write'});
  const other=f.b.tasks[1].dispatchId;
  assert.deepEqual(f.b.tasks[0].serialAfter,['two']);
  assert.deepEqual(f.b.tasks[0].dependsOn,[]);
  await f.act('approve');await f.wait(()=>f.turns.has(other));assert.ok(!f.turns.has(f.first));
  f.write('pkg/file.txt','second writer');f.done(other,'private peer');
  await f.wait(()=>f.turns.has(f.first));assert.doesNotMatch(f.turns.get(f.first).opts.prompt,/private peer/);
  f.write('main.txt','first writer');f.done(f.first);
  await f.wait(()=>f.turns.has(f.review));assert.equal(f.turns.get(f.review).opts.workdir,f.cwd);
  assert.equal(f.read('pkg/file.txt'),'second writer');f.done(f.review);
  await f.wait(()=>f.state().status==='completed');
  assert.ok(!f.state().tasks[2].reviewStale);
});

test('resource reserve also applies to direct requests without parking a hidden job',async t=>{
  const f=fixture(t);
  const policy=f.c.automation.policy();
  const available=t.mock.method(process,'availableMemory',()=>1024*1024);
  await assert.rejects(f.submit('limited',{mode:'read-only'}),/可用内存/);
  assert.equal(f.store.getDispatch('limited'),null);
  assert.equal(f.turns.size,0);
  available.mock.restore();
  f.c.automation.savePolicy({...policy,minFreeMiB:0});
  await f.submit('limited',{mode:'read-only'});f.done('limited');
});

test('receipts: Sidecar availability is independent of per-turn delivery, including replay and confirmation',async t=>{
  const f=fixture(t);
  let online=true;
  f.store.getActiveNotifierListener=()=>online?{port:1000,pid:process.pid}:null;
  f.c.notifySidecar=()=>{};
  const opts={notifyParent:false,mode:'read-only'};
  const quiet=await f.submit('quiet',opts);
  assert.equal(quiet.notifierReady,true);
  assert.equal(quiet.notifyParent,false);
  assert.equal(quiet.instanceId,f.store.getDispatch('quiet').instanceId);
  assert.match(quiet.message,/未请求通知/);
  assert.doesNotMatch(quiet.message,/会自动推送|完成通知已启用/);
  f.done('quiet');
  const replay=await f.submit('quiet',opts);
  assert.equal(replay.status,'completed');assert.ok(replay.replayed);
  assert.doesNotMatch(replay.message,/会通知|继续派单/);
  const continuation=await f.c.continueDispatch({...f.scope,parentDispatchId:'quiet',dispatchId:'chat',reply:'check',notifyParent:false});
  assert.match(continuation.message,/未请求通知/);f.done('chat');
  const pending=await f.submit('choose',{...opts,executor:''});
  assert.equal(pending.pendingReason,'executor');assert.match(pending.message,/尚未启动/);
  const confirmed=await f.c.confirmPendingDispatch('choose','codex',{...f.scope,fromUi:true});
  assert.equal(confirmed.pendingReason,undefined);assert.equal(confirmed.notifyParent,false);
  assert.match(confirmed.message,/未请求通知/);f.done('choose');
  assert.equal(f.store.listPendingNotifications().length,0);
  online=false;
  const offline=await f.submit('offline',{mode:'read-only'});
  assert.equal(offline.notifierReady,false);assert.equal(offline.notifyParent,true);
  assert.match(offline.message,/Sidecar 当前未连接/);f.done('offline');
  online=true;
  const yes=await f.submit('yes',{mode:'read-only'});
  assert.match(yes.message,/完成通知已启用/);f.done('yes');
  assert.ok(f.store.listPendingNotifications().some(n=>n.dispatchId==='yes'));
});

test('receipts: late steering returns the actual queued member, never a false start or second grant',async t=>{
  const f=await reviewFixture(t);
  await f.begin();
  await assert.rejects(f.c.steerDispatch({...f.scope,dispatchId:f.first,message:'only live',fallback:'fail'}),/无法中途插队/);
  const next=await f.c.steerDispatch({...f.scope,dispatchId:f.first,message:'follow',notifyParent:false});
  assert.equal(next.mode,'continued');
  assert.equal(next.childDispatchId,next.receipt.dispatchId);
  assert.equal(next.receipt.batchId,'handoff');
  assert.equal(next.receipt.status,'pending');
  assert.equal(next.receipt.pendingReason,'member_queue');
  assert.equal(next.receipt.notifyParent,false);
  assert.match(next.message,/已排队，尚未启动/);assert.doesNotMatch(next.message,/已自动无缝|已在.*继续派单/);
  assert.equal(f.receipt(next.receipt).pending_reason,'member_queue');
  assert.equal(f.store.getDispatch(next.childDispatchId).memberQueued,true);
  assert.ok(!f.turns.has(next.childDispatchId));
  const retry=await f.c.continueDispatch({...f.scope,parentDispatchId:f.first,reply:'follow',
    dispatchId:next.childDispatchId,notifyParent:false});
  assert.ok(retry.replayed);assert.equal(retry.pendingReason,'member_queue');assert.match(retry.message,/未重复提交/);
  f.done(f.review);await f.wait(()=>f.turns.has(next.childDispatchId));
  const started=await f.c.continueDispatch({...f.scope,parentDispatchId:f.first,reply:'follow',
    dispatchId:next.childDispatchId,notifyParent:false});
  assert.equal(started.status,'running');assert.equal(started.pendingReason,undefined);
  assert.equal(f.turns.size,3);
  f.done(next.childDispatchId);await f.wait(()=>f.state().status==='completed');
});

test('receipts: a group follow-up refers to the batch summary and preserves the source session',async t=>{
  const f=await reviewFixture(t);await f.begin();f.done(f.review);await f.wait(()=>f.state().status==='completed');
  f.store.getActiveNotifierListener=()=>({port:1000,pid:process.pid});
  f.c.notifySidecar=()=>{};
  const next=await f.follow(f.first,'author-follow');
  assert.equal(next.batchId,'handoff');
  assert.match(next.message,/按任务组汇总/);
  assert.equal(next.nativeSessionId,f.store.getDispatch(f.first).nativeSessionId);
  f.done(next.dispatchId);await f.wait(()=>f.state().status==='completed');
  assert.equal(f.store.listPendingNotifications().length,1);
});

test('queued cancellation binds the child instance and restores the previous member turn',async t=>{
  const f=await reviewFixture(t);
  await f.begin();
  const next=await f.followWriter('queued');
  assert.equal(next.pendingReason,'member_queue');
  const cancel=expectedInstanceId=>f.c.cancelDispatch(next.dispatchId,'',{
    ...f.scope,onlyIfMemberQueued:true,expectedInstanceId,
  });
  await assert.rejects(cancel(),/expected_instance_id/);
  await assert.rejects(cancel('wrong'),/替换/);
  assert.equal(f.store.getDispatch(next.dispatchId).memberQueued,true);
  assert.deepEqual(await cancel(next.instanceId),{ok:true,status:'aborted',stopping:false});
  await assert.rejects(cancel(next.instanceId),/未撤销或中断/);
  assert.equal(f.store.getDispatchStatus(f.review),'running');
  f.done(f.review);
  await f.wait(()=>f.state().status==='completed');
  assert.equal(f.state().tasks[0].dispatchId,f.first);
  assert.ok(!f.state().tasks[1].reviewStale);
  assert.equal(f.store.getDispatchStatus(next.dispatchId),'aborted');
  assert.equal(f.turns.has(next.dispatchId),false);
});

test('queued cancellation refuses directory and executor prompts without affecting normal cancellation',async t=>{
  const {c,store,submit,scope,other}=fixture(t);
  for(const [id,opts] of [['executor',{executor:''}],['directory',{cwd:other}]]){
    const next=await submit(id,{mode:'read-only',...opts});
    assert.equal(next.pendingReason,id);
    const target={...scope,cwd:opts.cwd||scope.cwd,expectedInstanceId:next.instanceId};
    await assert.rejects(c.cancelDispatch(id,'',{...target,onlyIfMemberQueued:true}),/未撤销或中断/);
    assert.equal(store.getDispatchStatus(id),'pending');
    assert.equal((await c.cancelDispatch(id,'',target)).status,'aborted');
  }
});

test('queued cancellation rechecks the stored turn under lock and never interrupts a started follow-up',async t=>{
  const f=await reviewFixture(t);
  await f.begin();
  const next=await f.followWriter('queued');
  const target={...f.scope,onlyIfMemberQueued:true,expectedInstanceId:next.instanceId};
  const pending=f.store.getDispatch(next.dispatchId);
  f.done(f.review);
  await f.wait(()=>f.turns.has(next.dispatchId));
  const active=f.c.activeOpenCode.get(next.dispatchId);
  let interrupts=0;
  active.interrupt=async()=>{interrupts++;};
  await assert.rejects(f.c.cancelDispatch(next.dispatchId,'',target),/未撤销或中断/);
  // Simulate a second window that read a queued record just before activation.
  const other=new SupervisorCoordinator(new SupervisorStore(f.store.dataDir));
  t.after(()=>{other.closeReviews();other.store.close();});
  const get=other.store.getDispatch.bind(other.store);
  other.store.getDispatch=id=>{other.store.getDispatch=get;assert.equal(id,next.dispatchId);return pending;};
  await assert.rejects(other.cancelDispatch(next.dispatchId,'',target),/未撤销或中断/);
  assert.equal(interrupts,0);
  assert.equal(f.store.getDispatchStatus(next.dispatchId),'running');
  f.done(next.dispatchId);
  await f.wait(()=>f.state().status==='completed');
});

test('queued cancellation cannot withdraw a native OpenCode queue entry by interrupting its parent',async t=>{
  const {c,scope,submit,done}=fixture(t);
  const next=await submit('original',{executor:'opencode',mode:'read-only'});
  const active=c.activeOpenCode.get(next.dispatchId);
  active.steer=async(_message,mode)=>({ok:mode==='queue'});
  let interrupts=0;
  active.interrupt=async()=>{interrupts++;};
  const result=await c.steerDispatch({...scope,dispatchId:next.dispatchId,deliveryMode:'queue',message:'more'});
  assert.equal(result.mode,'queue');
  assert.equal(result.childDispatchId,undefined);
  assert.match(result.message,/原生队列.*没有独立派单编号.*无法单独撤销.*中断整轮/);
  const target={...scope,expectedInstanceId:next.instanceId};
  await assert.rejects(c.cancelDispatch(next.dispatchId,'',{...target,onlyIfMemberQueued:true}),/未撤销或中断/);
  assert.equal(interrupts,0);
  assert.equal((await c.cancelDispatch(next.dispatchId,'',target)).stopping,true);
  assert.equal(interrupts,1);
  done(next.dispatchId);
});

test('mode and worktree checks fence active steering, late continuation and replay without changing grants',async t=>{
  for(const executor of ['codex','opencode']){
    const {c,scope,submit,done,turns,store}=fixture(t);
    const task=await submit('parent',{executor,mode:'write'});
    const active=(executor==='codex'?c.activeCodex:c.activeOpenCode).get(task.dispatchId);
    let steered=0;
    active.steer=async()=>{steered++;return {ok:true};};
    const send=overrides=>c.steerDispatch({...scope,dispatchId:task.dispatchId,message:'follow',expectedInstanceId:task.instanceId,...overrides});
    await assert.rejects(send({expectedMode:'read-only'}),/未发送只读追问/);
    await assert.rejects(send({expectedMode:'write',requireWorktree:true}),/独立工作树/);
    await assert.rejects(send({expectedInstanceId:'replaced'}),/替换/);
    assert.equal(steered,0);
    assert.equal((await send({expectedMode:'write'})).mode,'steer');
    done(task.dispatchId);
    await assert.rejects(send({expectedMode:'read-only'}),/未发送只读追问/);
    const follow=more=>c.continueDispatch({...scope,parentDispatchId:task.dispatchId,dispatchId:'new',reply:'next',...more});
    await assert.rejects(follow({expectedMode:'read-only'}),/未发送只读追问/);
    await assert.rejects(follow({expectedMode:'write',requireWorktree:true}),/独立工作树/);
    assert.equal(turns.size,1);
    const child=await follow({expectedMode:'write'});
    assert.equal(child.mode,'write');
    assert.equal((await follow({expectedMode:'write'})).replayed,true);
    await assert.rejects(follow({expectedMode:'read-only'}),/未发送只读追问/);
    assert.equal(turns.size,2);done(child.dispatchId);
    const ro=await submit('reader',{executor,mode:'read-only'});done(ro.dispatchId);
    await assert.rejects(c.continueDispatch({...scope,parentDispatchId:ro.dispatchId,reply:'edit',expectedMode:'write'}),/会话只读/);
    const reply=await c.continueDispatch({...scope,parentDispatchId:ro.dispatchId,reply:'explain',expectedMode:'read-only'});
    assert.equal(store.getDispatch(reply.dispatchId).mode,'read-only');done(reply.dispatchId);
  }
});

test('explicit handoff verification separates a negative verdict, external edits and old turn diffs',async t=>{
  const f=await reviewFixture(t,'worktree');
  const dir=await f.begin();
  f.done(f.review,'审查不通过');
  await f.wait(()=>f.state().status==='completed');
  const verify=async()=>f.c.automation.summarize(f.scope,await f.c.reviews.verify(f.scope,f.state,
    (group,id,instance)=>f.c.automation.batches.markReviewStale(f.scope,group,id,instance)));
  const accepted=await verify();
  assert.equal(accepted.reviewsVerified,true);
  assert.equal(accepted.tasks[1].reviewVerification.status,'matched');
  assert.match(accepted.tasks[1].result,/不通过/);
  f.write('external.txt','not from the author',dir);
  const expired=await verify();
  assert.equal(expired.reviewsVerified,false);
  assert.equal(expired.tasks[1].reviewVerification.status,'stale');
  assert.equal(expired.tasks[1].result,undefined);
  assert.ok(!(await f.diff(f.first)).files.some(x=>x.path==='external.txt'));
  const extra=await f.c.continueDispatch({...f.scope,parentDispatchId:f.first,reply:'fix',expectedMode:'write',requireWorktree:true});
  assert.equal(extra.workspaceKind,'worktree');assert.equal(extra.workdir,dir);
  f.done(extra.dispatchId);await f.wait(()=>f.state().status==='completed');
});

test('approval and queued launches recheck the confirmed model and effort without switching defaults',async t=>{
  const {c,scope,start,turns}=automationFixture(t);
  const group=await start();
  const original=c.codex.inspect;
  const config=group.tasks[0].config;
  const settings=c.store.getChatSettings(scope.conversationId);
  const approve=()=>c.automation.control(scope,group.batchId,'approve',group.revision);
  c.codex.inspect=async()=>({...await original(),models:[{id:'replacement',efforts:['high']}]});
  await assert.rejects(approve,/模型或思考档位/);
  await assert.rejects(c.automation.checkLaunch(config,scope.cwd,settings),/模型或思考档位/);
  c.codex.inspect=async()=>({...await original(),status:{available:true,error:'offline'}});
  await assert.rejects(approve,/核实模型/);
  c.codex.inspect=original;
  await assert.rejects(c.automation.checkLaunch({...config,effort:'max'},scope.cwd,settings),/模型或思考档位/);
  assert.equal(turns.size,0);
  assert.equal(c.automation.batches.get(scope,group.batchId).status,'awaiting');
});

test('an empty newly selected project wins over the last used project and an explicit close wins over history',async t=>{
  const {c,cwd,other,scope,store,submit,done}=fixture(t);
  await submit('prior',{mode:'read-only'});done('prior');
  const dir=path.join(store.dataDir,'workspace-contexts');
  fs.mkdirSync(dir,{recursive:true});
  for (const selected of [other,'']) {
    fs.writeFileSync(path.join(dir,scope.conversationId+'.json'),JSON.stringify({
      conversationId:scope.conversationId,cwd:selected,workspacePaths:selected?[selected]:[],workspaceKnown:true,
    }));
    const view=await c.buildSnapshot({conversationId:scope.conversationId,cwd:''});
    assert.equal(view.activeCwd,selected);
    assert.deepEqual(view.tasks,[]);
  }
  assert.equal((await c.buildSnapshot(scope)).activeCwd,cwd);
});

test('ordinary approval, stored grant and follow-up cannot follow a replacement project',async t=>{
  const {c,other,scope,submit,done,turns}=fixture(t);
  const outside={...scope,cwd:other,fromUi:true};
  for (const id of ['pending','approved']) assert.equal((await submit(id,{cwd:other,mode:'write'})).status,'pending');
  await c.confirmPendingDispatch('approved','codex',outside,true);done('approved');
  fs.renameSync(other,other+'.old');fs.mkdirSync(other);
  await assert.rejects(c.confirmPendingDispatch('pending','codex',outside),/项目目录/);
  await assert.rejects(c.continueDispatch({...outside,parentDispatchId:'approved',reply:'continue'}),/项目目录/);
  assert.equal((await submit('fresh',{cwd:other,mode:'write'})).status,'pending');
  assert.equal(turns.size,1);
});

for (const executor of ['codex','opencode']) test('pending '+executor+' keeps the confirmed read-only mode on disk and follow-up',async t=>{
  const {scope,store,c,turns,submit,done,save,follow}=fixture(t);
  assert.equal((await submit('pick',{executor:'',mode:'write'})).status,'pending');
  save(executor==='codex'?{codexSandbox:'read-only'}:{opencodeAgent:'plan'});
  const approved=await c.confirmPendingDispatch('pick',executor,{...scope,fromUi:true});
  assert.equal(approved.mode,'read-only');
  assert.equal(store.getDispatch('pick').mode,'read-only');
  done('pick');
  save(executor==='codex'?{codexSandbox:'workspace-write'}:{opencodeAgent:'build'});
  assert.equal(store.getDispatch('pick').mode,'read-only');
  await follow('pick','again');
  assert.equal(turns.get('again').opts.mode,'read-only');
  done('again');
});

for(const fails of [false,true])test('a waiting downstream write rechecks a queued upstream follow-up, failure='+fails,async t=>{
  const {c,scope,store,turns,submit,done,follow,wait}=automationFixture(t);
  const state=()=>c.automation.batches.get(scope,'queue');
  const b=await c.automation.submit(scope,{batchId:'queue',title:'audit',notifyParent:true,tasks:[
    {id:'A',executor:'codex',prompt:'analyze',mode:'read-only',options:{role:'plan'},dependsOn:[]},
    {id:'B',executor:'codex',prompt:'implement',mode:'write',options:{role:'develop'},allowAfterCompletion:true,dependsOn:['A']},
  ]});
  await c.automation.control(scope,'queue','approve',b.revision);
  const [a,d]=b.tasks.map(x=>x.dispatchId);
  await wait(()=>turns.has(a));done(a,'OLD_SUMMARY_A');
  await wait(()=>turns.has(d));done(d,'OLD_REPORT_B');
  await wait(()=>state().status==='completed');
  await submit('busy',{mode:'read-only'});
  assert.equal((await follow(a,'a2')).status,'pending');
  assert.equal((await follow(d,'b2')).status,'pending');
  done('busy');
  await wait(()=>turns.has('a2'));
  if(fails){
    turns.get('a2').cb.onDone('failed','','failed analysis');
    await wait(()=>state().status==='failed');
    assert.ok(!turns.has('b2'));
    assert.match(store.getDispatch('b2').error,/前置/);
  }else{
    done('a2','FRESH_A');
    await wait(()=>turns.has('b2'));
    assert.match(turns.get('b2').opts.prompt,/FRESH_A/);
    assert.notEqual(await turns.get('b2').opts.assertBeforePrompt(),false);
    done('b2');
  }
});

test('dependent writers inherit the upstream checkout but keep independent worktrees and a cumulative patch',async t=>{
  const {c,cwd,scope,turns,done,wait,write,read}=automationFixture(t);
  const writer=(id,dependsOn=[])=>({id,executor:'codex',mode:'write',prompt:'work',options:{role:'develop'},dependsOn,allowAfterCompletion:true});
  const proposal=(batchId,tasks)=>c.automation.submit(scope,{batchId,title:'chain',notifyParent:false,tasks});
  await assert.rejects(proposal('many',[writer('a'),writer('b'),writer('c',['a','b'])]),/多份前置/);
  const b=await proposal('chain',[writer('a'),writer('b',['a'])]);
  const [a,d]=b.tasks.map(x=>x.dispatchId);
  assert.equal(b.tasks[1].codeFrom,'a');
  await c.automation.control(scope,'chain','approve',b.revision);
  await wait(()=>turns.has(a));
  const first=turns.get(a).opts.workdir;
  write('main.txt','parent',first);write('added.txt','new',first);
  done(a);
  await wait(()=>turns.has(d));
  const next=turns.get(d).opts.workdir;
  assert.notEqual(next,first);assert.notEqual(next,cwd);
  assert.equal(read('main.txt',next),'parent');
  assert.equal(read('added.txt',next),'new');
  write('main.txt','child',next);done(d);
  await wait(()=>c.automation.batches.get(scope,'chain').status==='completed');
  assert.equal(read('main.txt',first),'parent');assert.equal(read('main.txt'),'base\n');
  const pre=c.applyWorktreeChanges(d,'preview',scope);
  assert.ok(pre.fingerprint,pre.message);
  const applied=c.applyWorktreeChanges(d,'apply',scope,pre.fingerprint);
  assert.ok(applied.ok,applied.message);
  assert.equal(read('main.txt'),'child');assert.equal(read('added.txt'),'new');
});

test('old OpenCode revert preview cannot be staged in a replacement project',async t=>{
  const {cwd,wire,call}=await rollbackFixture(t);
  const preview=await call('preview');
  fs.renameSync(cwd,cwd+'.old');
  fs.mkdirSync(cwd);git(cwd,'init','-q');
  await assert.rejects(call('stage',preview),/项目目录/);
  assert.equal(wire.stages,0);
});

// Real scheduler, SQLite, Git and prompt checks with disposable CLI handles.
function developer(id,dependsOn=[],workspace) {
  return {id,executor:'codex',mode:'write',prompt:'work '+id,options:{role:'develop',workspace},dependsOn,allowAfterCompletion:true};
}
function observer(id,dependsOn=[],reviewOf) {
  return {id,executor:'codex',mode:'read-only',prompt:'read '+id,options:{role:reviewOf?'review':'plan'},dependsOn,reviewOf};
}
async function relayFixture(t,tasks,n=2) {
  const f=automationFixture(t,{maxConcurrent:n});
  const {c,scope,turns,done,write,wait}=f;
  const state=()=>c.automation.batches.get(scope,'relay');
  const member=id=>state().tasks.find(x=>x.id===id);
  const act=(action,opts={})=>c.automation.control(scope,'relay',action,state().revision,opts);
  await c.automation.submit(scope,{batchId:'relay',title:'Relay',notifyParent:true,tasks});
  await act('approve');
  const turn=id=>turns.get(member(id).dispatchId);
  const running=async id=>{
    await wait(()=>turn(id)&&member(id).status==='running');
    assert.notEqual(await turn(id).opts.assertBeforePrompt?.(),false);
    return turn(id).opts.workdir;
  };
  const complete=async (id,edit)=>{
    const dir=await running(id);
    if(edit)write('main.txt',edit,dir);
    done(member(id).dispatchId,id+' result');
    await wait(()=>member(id).status==='completed');
    return dir;
  };
  const settle=()=>wait(()=>['completed','failed','aborted'].includes(state().status));
  const follow=(id,next)=>f.follow(member(id).dispatchId,next);
  return {...f,state,member,act,turn,running,complete,settle,follow};
}

test('a failed deferred handoff stays stale on resubmission and final review',async t=>{
  const f=await relayFixture(t,[developer('a'),developer('b',['a']),observer('r',['b'],'b')],1);
  await f.complete('a','v1');const b=await f.complete('b');await f.complete('r');await f.settle();
  await f.submit('busy',{mode:'read-only'});
  await f.follow('a','a2');await f.follow('b','b2');f.done('busy');
  await f.complete('a','v2');await f.settle();
  assert.equal(f.member('b').status,'failed');
  await assert.rejects(f.follow('b','b3'),/前置代码|上游/);
  assert.equal(f.turns.has('b3'),false);
  assert.equal(f.read('main.txt',b),'v1');
  const checked=await f.c.reviews.verify(f.scope,f.state,()=>{});
  assert.notEqual(checked.reviewsVerified,true);
});

test('a superseded upstream invalidates an outstanding merge preview and a new one',async t=>{
  const f=await relayFixture(t,[developer('a'),developer('b',['a'])]);
  await f.complete('a','one');await f.complete('b','B-on-one');await f.settle();
  const id=f.member('b').dispatchId;
  const pre=f.c.applyWorktreeChanges(id,'preview',f.scope);assert.ok(pre.fingerprint);
  await f.follow('a','a2');await f.complete('a','two');await f.settle();
  assert.ok(f.member('b').resultStale);
  assert.equal(f.c.applyWorktreeChanges(id,'apply',f.scope,pre.fingerprint).ok,false);
  assert.ok(!f.c.applyWorktreeChanges(id,'preview',f.scope).fingerprint);
  assert.equal(f.read('main.txt'),'base\n');
});

test('mixed auto and in-place never start on main after unexpected upstream isolation',async t=>{
  const f=await relayFixture(t,[developer('a'),developer('b',['a'],'in-place')]);
  await f.submit('occupy',{mode:'write',fromUi:true,workspaceMode:'in-place'});
  const a=await f.running('a');assert.notEqual(a,f.cwd);
  f.done('occupy');await f.complete('a','from-a');
  await f.wait(()=>!!f.turn('b')||f.state().status==='failed');
  assert.ok(!f.turn('b'));assert.match(f.member('b').error,/原地|实际工作/);
  assert.equal(f.read('main.txt'),'base\n');
});

test('a fresh re-review authorizes the exact updated checkout for the unstarted downstream writer',async t=>{
  const f=await relayFixture(t,[developer('a'),observer('r',['a'],'a'),developer('b',['r'])]);
  const a=await f.complete('a','v1');await f.running('r');
  f.write('main.txt','v2',a);f.done(f.member('r').dispatchId);await f.settle();
  assert.ok(f.member('r').reviewStale);
  await f.act('rereview',{taskId:'r'});
  const r=await f.complete('r');assert.equal(f.read('main.txt',r),'v2');
  await f.wait(()=>!!f.turn('b')||f.state().status==='failed');
  assert.ok(f.turn('b'),f.member('b').error);
  const b=await f.complete('b');assert.notEqual(a,b);assert.equal(f.read('main.txt',b),'v2');
});

test('combined review and dependency wait cycle rejects only the last follow-up',async t=>{
  const f=await relayFixture(t,[developer('a'),observer('p',['a']),observer('r',['a','p'],'a')],1);
  for(const id of ['a','p','r'])await f.complete(id);await f.settle();
  await f.submit('busy',{mode:'read-only'});
  for(const id of ['p','r'])assert.equal((await f.follow(id,id+'2')).status,'pending');
  await assert.rejects(f.follow('a','a2'),/循环等待/);
  assert.equal(f.store.getDispatch('a2'),null);
  f.done('busy');await f.complete('p');await f.complete('r');await f.settle();
  assert.equal(f.state().status,'completed');
});

test('a mode-only change survives handoff, preview and apply with core.filemode disabled',async t=>{
  const f=await relayFixture(t,[developer('a'),developer('b',['a'])]);
  const a=await f.running('a');git(a,'config','core.filemode','false');
  fs.chmodSync(path.join(a,'main.txt'),0o755);await f.complete('a');
  const b=await f.complete('b');await f.settle();
  assert.ok(fs.statSync(path.join(b,'main.txt')).mode&0o100);
  const discard=f.c.applyWorktreeChanges(f.member('a').dispatchId,'preview_discard',f.scope);
  assert.ok(discard.files?.some(x=>x.path==='main.txt') || !discard.fingerprint);
  const id=f.member('b').dispatchId;
  const pre=f.c.applyWorktreeChanges(id,'preview',f.scope);
  assert.ok(pre.fingerprint,pre.message);
  const res=f.c.applyWorktreeChanges(id,'apply',f.scope,pre.fingerprint);
  assert.ok(res.ok,res.message);assert.ok(fs.statSync(path.join(f.cwd,'main.txt')).mode&0o100);
  assert.equal(git(f.cwd,'config','core.filemode').trim(),'false');
});

test('a manual upstream edit invalidates transitive approval and merge even after opening another store',async t=>{
  const f=await relayFixture(t,[developer('a'),developer('b',['a']),developer('c',['b']),observer('r',['c'],'c')]);
  const a=await f.complete('a','first');await f.complete('b','second');
  const c=await f.complete('c','third');assert.equal(await f.complete('r'),c);await f.settle();
  const verify=()=>f.c.reviews.verify(f.scope,f.state,()=>{});
  assert.equal((await verify()).reviewsVerified,true);
  const id=f.member('c').dispatchId;
  const pre=f.c.applyWorktreeChanges(id,'preview',f.scope);
  assert.ok(pre.fingerprint,pre.message);
  f.write('main.txt','outside edit',a);
  assert.equal((await verify()).reviewsVerified,false);
  assert.equal(f.c.applyWorktreeChanges(id,'apply',f.scope,pre.fingerprint).ok,false);
  const other=new SupervisorStore(f.store.dataDir);
  const remote=new SupervisorCoordinator(other);
  try {
    assert.equal(other.getDispatch(id).codeSource.memberId,'b');
    assert.equal(remote.applyWorktreeChanges(id,'preview',f.scope).ok,false);
  } finally { await remote.shutdown();other.close(); }
  assert.equal(f.read('main.txt'),'base\n');
});

test('writer with a changed source and no reviewer is retryable after the source is renewed',async t=>{
  const f=await relayFixture(t,[developer('a'),observer('gate'),developer('b',['a','gate'])]);
  const a=await f.complete('a','one');f.write('main.txt','manual',a);await f.complete('gate');await f.settle();
  assert.equal(f.member('b').status,'failed');assert.ok(!f.member('b').reviewStale);
  await f.follow('a','a2');await f.complete('a','two');await f.settle();
  await f.act('retry');
  const b=await f.complete('b');assert.equal(f.read('main.txt',b),'two');
});

test('runtime auto isolation feeds an independent downstream Worktree when a third writer requires in-place',async t=>{
  const f=await relayFixture(t,[developer('a'),developer('b',['a'],'worktree'),developer('c',[],'in-place')]);
  await f.submit('other',{mode:'write',fromUi:true,workspaceMode:'in-place'});
  const a=await f.running('a');assert.notEqual(a,f.cwd);
  f.done('other');await f.complete('a','from-a');
  const b=await f.complete('b');assert.equal(f.read('main.txt',b),'from-a');
  assert.equal(f.member('b').codeFrom,'a');assert.notEqual(a,b);
  assert.equal(await f.complete('c'),f.cwd);await f.settle();
});

const handoffId=(f,key)=>f.member(key).dispatchId;
const relayPreview=(f,key)=>f.c.applyWorktreeChanges(handoffId(f,key),'preview',f.scope);

test('v141 queued in-place to Worktree handoff cannot resume an older baseline',async t=>{
  const f=await relayFixture(t,[developer('a',[],'in-place'),developer('b',['a'],'worktree'),observer('r',['b'],'b')],1);
  assert.equal(await f.complete('a','V1'),f.cwd);
  const b=await f.complete('b');await f.complete('r');await f.settle();
  assert.equal(f.read('main.txt',b),'V1');
  await f.submit('busy',{mode:'read-only'});
  await f.follow('a','a2');await f.follow('b','b2');f.done('busy');
  await f.complete('a','V2');
  await f.wait(()=>f.turns.has('b2')||f.state().status==='failed');
  assert.ok(!f.turns.has('b2'));
  assert.ok(f.member('b').resultStale);
  assert.equal((await f.c.reviews.verify(f.scope,f.state,()=>{})).reviewsVerified,false);
  assert.equal(f.read('main.txt'),'V2');
});

test('v141 a mixed handoff verifies the live main baseline before applying only the downstream delta',async t=>{
  const f=await relayFixture(t,[developer('a',[],'in-place'),developer('b',['a'],'worktree'),observer('r',['b'],'b')]);
  await f.complete('a','V1');
  const b=await f.running('b');f.write('derived.txt','from V1',b);
  await f.complete('b');await f.complete('r');await f.settle();
  const pre=relayPreview(f,'b');assert.ok(pre.fingerprint,pre.message);
  assert.deepEqual(pre.files.map(x=>x.path),['derived.txt']);
  f.write('main.txt','V2');
  assert.equal((await f.c.reviews.verify(f.scope,f.state,()=>{})).reviewsVerified,false);
  assert.equal(f.c.applyWorktreeChanges(handoffId(f,'b'),'apply',f.scope,pre.fingerprint).ok,false);
  assert.ok(!fs.existsSync(path.join(f.cwd,'derived.txt')));
});

test('v141 a fork cannot shed old plan or review dependencies of a shared checkout',async t=>{
  const f=await relayFixture(t,[developer('a'),observer('r',['a'],'a'),developer('b',['r'])]);
  await f.complete('a','V1');await f.complete('r');await f.complete('b','old plan');await f.settle();
  f.c.codex.forkThread=async()=> 'test-fork';
  const d=handoffId(f,'b');
  const {newDispatchId:fork}=await f.c.forkSession(d,f.scope);
  const pre=f.c.applyWorktreeChanges(fork,'preview',f.scope);assert.ok(pre.fingerprint,pre.message);
  await f.follow('r','r2');await f.complete('r');await f.settle();
  assert.ok(f.member('b').resultStale);
  assert.equal(f.c.applyWorktreeChanges(fork,'apply',f.scope,pre.fingerprint).ok,false);
  assert.ok(!f.c.applyWorktreeChanges(fork,'preview',f.scope).fingerprint);
  await assert.rejects(f.c.forkSession(d,f.scope),/过期|前置|上游/);
  assert.equal(f.read('main.txt'),'base\n');
});

test('v141 upstream changes while reviewing block automatic reports without panel polling',async t=>{
  const f=await relayFixture(t,[developer('a'),developer('b',['a']),observer('r',['b'],'b'),observer('report',['r'])]);
  const a=await f.complete('a','V1');await f.complete('b');await f.running('r');
  f.write('main.txt','V2',a);f.done(handoffId(f,'r'));
  await f.wait(()=>f.turn('report')||f.state().status==='failed');
  assert.ok(!f.turn('report'));assert.ok(f.member('r').reviewStale || f.member('r').resultStale);
});

test('v141 a completed review cannot release a report after its inherited upstream changes',async t=>{
  const f=await relayFixture(t,[developer('a'),developer('b',['a']),observer('r',['b'],'b'),observer('gate'),observer('p',['gate','r'])],3);
  const a=await f.complete('a','V1');await f.complete('b');await f.complete('r');
  f.write('main.txt','V2',a);await f.complete('gate');
  await f.wait(()=>f.turn('p')||f.state().status==='failed');
  assert.ok(!f.turn('p'));assert.ok(f.member('r').reviewStale);
});

test('v141 text-only input updates allow a reviewer to refresh without replacing the checkout',async t=>{
  const f=await relayFixture(t,[developer('a'),developer('b',['a']),observer('p',['b']),observer('r',['b','p'],'b')]);
  for(const id of ['a','b','p','r'])await f.complete(id);
  await f.settle();await f.follow('p','p2');await f.complete('p');await f.settle();
  assert.ok(f.member('r').resultStale);assert.ok(!f.member('r').reviewStale);
  await f.follow('r','r2');await f.complete('r');await f.settle();
  assert.equal((await f.c.reviews.verify(f.scope,f.state,()=>{})).reviewsVerified,true);
});

test('v141 reverting the applied executable bit invalidates a discard confirmation',async t=>{
  const f=await relayFixture(t,[developer('a',[],'worktree')]);
  const a=await f.running('a');git(a,'config','core.filemode','false');
  fs.chmodSync(path.join(a,'main.txt'),0o755);await f.complete('a');await f.settle();
  const d=handoffId(f,'a');
  assert.ok(f.c.applyWorktreeChanges(d,'apply',f.scope,relayPreview(f,'a').fingerprint).ok);
  const pre=f.c.applyWorktreeChanges(d,'preview_discard',f.scope);assert.ok(pre.fingerprint,pre.warning);
  fs.chmodSync(path.join(f.cwd,'main.txt'),0o644);
  assert.equal(f.c.applyWorktreeChanges(d,'discard',f.scope,pre.fingerprint).ok,false);
  assert.ok(fs.existsSync(a));assert.ok(!f.c.applyWorktreeChanges(d,'preview_discard',f.scope).fingerprint);
});

test('v141 changed upstream blocks approval and steering but still permits rejection',async t=>{
  const f=await relayFixture(t,[developer('a'),developer('b',['a'])]);
  const a=await f.complete('a','V1');await f.running('b');
  const d=handoffId(f,'b'),h=f.c.activeCodex.get(d),scope={...f.scope,fromUi:true};
  const calls=[];
  h.steer=async()=>{calls.push('steer');return {ok:true}};
  h.answerQuestion=async(_,answer)=>{calls.push(answer);return true};
  f.turn('b').cb.onQuestion({questionId:'q',kind:'approval',title:'approve',prompt:'test',options:[]});
  f.write('main.txt','V2',a);
  await assert.rejects(f.c.replyQuestion('q','accept',scope),/上游|前置/);
  await assert.rejects(f.c.steerDispatch({...scope,dispatchId:d,message:'follow'}),/上游|前置/);
  await f.c.replyQuestion('q','decline',scope);assert.deepEqual(calls,['decline']);
  f.done(d);await f.settle();assert.ok(f.member('b').resultStale);
});

test('v141 a commit without byte changes invalidates verification and the old merge preview together',async t=>{
  const f=await relayFixture(t,[developer('a'),developer('b',['a']),observer('r',['b'],'b')]);
  const a=await f.complete('a','V1');await f.complete('b','B');await f.complete('r');await f.settle();
  const pre=relayPreview(f,'b');assert.ok(pre.fingerprint);
  git(a,'commit','-qam','new revision');
  assert.equal((await f.c.reviews.verify(f.scope,f.state,()=>{})).reviewsVerified,false);
  assert.equal(f.c.applyWorktreeChanges(handoffId(f,'b'),'apply',f.scope,pre.fingerprint).ok,false);
  assert.equal(f.read('main.txt'),'base\n');
});

test('v141 valid in-place handoff merges only the new delta and keeps original settings',async t=>{
  const f=await relayFixture(t,[developer('a',[],'in-place'),developer('b',['a'],'worktree')]);
  const a=await f.running('a');f.write('new-source','new',a);await f.complete('a','draft');
  const b=await f.running('b');assert.equal(f.read('new-source',b),'new');
  f.write('derived','generated',b);await f.complete('b');await f.settle();
  assert.equal(f.member('b').codeFrom,'a');
  const pre=relayPreview(f,'b');assert.ok(pre.fingerprint,pre.message);
  assert.deepEqual(pre.files.map(x=>x.path),['derived']);
  assert.ok(f.c.applyWorktreeChanges(handoffId(f,'b'),'apply',f.scope,pre.fingerprint).ok);
  assert.equal(f.read('derived'),'generated');assert.equal(f.read('main.txt'),'draft');
  assert.equal(git(f.cwd,'diff','--cached','--name-only'),'');
});

test('v141 an existing executable draft is protected when its main copy loses its mode',async t=>{
  const f=await relayFixture(t,[developer('a',[],'worktree')]);
  git(f.cwd,'config','core.filemode','false');
  fs.chmodSync(path.join(f.cwd,'main.txt'),0o755);
  const dir=await f.complete('a');await f.settle();
  assert.ok(fs.statSync(path.join(dir,'main.txt')).mode&0o100);
  const preview=()=>f.c.applyWorktreeChanges(handoffId(f,'a'),'preview_discard',f.scope);
  assert.ok(preview().fingerprint);
  fs.chmodSync(path.join(f.cwd,'main.txt'),0o644);
  assert.ok(!preview().fingerprint);assert.match(preview().warning,/权限/);
});

test('v141 ordinary audit checks a completed reviewer’s inherited sources',async t=>{
  const f=await relayFixture(t,[developer('a'),developer('b',['a']),observer('r',['b'],'b')]);
  const a=await f.complete('a','V1');await f.complete('b');await f.complete('r');await f.settle();
  f.write('main.txt','V2',a);
  await f.c.reviews.audit(f.scope,[f.state()],(g,d,i)=>f.c.automation.batches.markReviewStale(f.scope,g,d,i),true);
  assert.ok(f.member('r').reviewStale);
});

for(const expiry of ['dismiss','ttl'])test('v142 '+expiry+' cannot revive stale shared checkout through history or forks',async t=>{
  const f=await relayFixture(t,[developer('a'),observer('p',['a']),developer('b',['p'])]);
  await f.complete('a','A');await f.complete('p');await f.complete('b','B');await f.settle();
  const first=handoffId(f,'b');
  f.c.codex.forkThread=async()=> 'fork';
  const {newDispatchId:fork}=await f.c.forkSession(first,f.scope);
  await f.follow('b','b2');await f.complete('b','stale');await f.settle();
  const pre=relayPreview(f,'b');assert.ok(pre.fingerprint);
  await f.follow('p','p2');await f.complete('p');await f.settle();
  assert.ok(f.member('b').resultStale);
  if(expiry==='dismiss')await f.act('dismiss');
  else f.store.db.prepare('UPDATE task_batches SET updated_ms=? WHERE batch_id=?').run(Date.now()-86400000*8,'relay');
  const db=new SupervisorStore(f.store.dataDir),c=new SupervisorCoordinator(db);
  try{
    c.setWorkspaceRoots([f.cwd]);assert.ok(!db.batchRows.get('relay'));
    for(const d of [first,fork,'b2']){
      assert.ok(!c.applyWorktreeChanges(d,'preview',f.scope).fingerprint);
      assert.equal(c.applyWorktreeChanges(d,'apply',f.scope,pre.fingerprint).ok,false);
    }
    assert.equal(f.read('main.txt'),'base\n');
  }finally{await c.shutdown();db.close();}
});

test('v142 valid completed handoff remains verifiable after removing the group',async t=>{
  const f=await relayFixture(t,[developer('a'),developer('b',['a'])]);
  await f.complete('a','A');await f.complete('b','B');await f.settle();
  const d=handoffId(f,'b');await f.act('dismiss');
  const pre=f.c.applyWorktreeChanges(d,'preview',f.scope);
  assert.ok(pre.fingerprint,pre.message);
  assert.ok(f.c.applyWorktreeChanges(d,'apply',f.scope,pre.fingerprint).ok);
  assert.equal(f.read('main.txt'),'B');
});

test('v142 a legacy mixed checkout without source evidence cannot be trusted after dismissal',async t=>{
  const f=await relayFixture(t,[developer('a',[],'in-place'),developer('b',['a'],'worktree')]);
  await f.complete('a','V1');const b=await f.running('b');f.write('derived','V1',b);
  await f.complete('b');await f.settle();
  const d=handoffId(f,'b');f.store.updateDispatch(d,row=>{delete row.codeSource});
  await f.act('dismiss');f.write('main.txt','V2');
  assert.ok(!f.c.applyWorktreeChanges(d,'preview',f.scope).fingerprint);
  await assert.rejects(f.c.forkSession(d,f.scope),/来源|前置|过期/);
});

for(const change of ['clean','overlap','outside','commit','staged'])test('v142 independent merges from one in-place source: '+change,async t=>{
  const f=await relayFixture(t,[developer('a',[],'in-place'),developer('b',['a'],'worktree'),developer('c',['a'],'worktree')]);
  await f.complete('a','draft');
  for(const id of ['b','c']){
    const wt=await f.running(id);f.write(change==='overlap'?'pkg/file.txt':id+'.txt',id,wt);await f.complete(id);
  }
  await f.settle();
  const old=relayPreview(f,'c');assert.ok(old.fingerprint);
  assert.ok(f.c.applyWorktreeChanges(handoffId(f,'b'),'apply',f.scope,relayPreview(f,'b').fingerprint).ok);
  if(change==='outside')f.write('new','unrelated');
  if(change==='commit')git(f.cwd,'commit','--allow-empty','-qm','other');
  if(change==='staged')git(f.cwd,'add','main.txt');
  assert.equal(f.c.applyWorktreeChanges(handoffId(f,'c'),'apply',f.scope,old.fingerprint).ok,false);
  const db=new SupervisorStore(f.store.dataDir),c=new SupervisorCoordinator(db);
  try{
    c.setWorkspaceRoots([f.cwd]);
    const d=handoffId(f,'c'),pre=c.applyWorktreeChanges(d,'preview',f.scope);
    if(change==='clean'){
      assert.ok(pre.fingerprint,pre.message);
      assert.match(pre.warning||pre.message,/并行|其他分支/);
      const result=c.applyWorktreeChanges(d,'apply',f.scope,pre.fingerprint);
      assert.ok(result.ok,result.message);
      assert.equal(f.read('b.txt'),'b');assert.equal(f.read('c.txt'),'c');
      assert.equal(f.read('main.txt'),'draft');
      assert.equal(git(f.cwd,'diff','--cached','--name-only'),'');
    }else assert.ok(!pre.fingerprint,change);
  }finally{await c.shutdown();db.close();}
});

test('v142 restoring the seed mode to HEAD cannot hide an obsolete discard preview',async t=>{
  const f=await relayFixture(t,[developer('a',[],'worktree')]);
  git(f.cwd,'config','core.filemode','false');
  const mode=(dir,value)=>fs.chmodSync(path.join(dir,'main.txt'),value);
  mode(f.cwd,0o755);const a=await f.running('a');mode(a,0o644);await f.complete('a');await f.settle();
  const d=handoffId(f,'a');
  assert.ok(f.c.applyWorktreeChanges(d,'apply',f.scope,relayPreview(f,'a').fingerprint).ok);
  const pre=f.c.applyWorktreeChanges(d,'preview_discard',f.scope);assert.ok(pre.fingerprint,pre.warning);
  mode(f.cwd,0o755);
  assert.equal(f.c.applyWorktreeChanges(d,'discard',f.scope,pre.fingerprint).ok,false);
  assert.ok(fs.existsSync(a));
});

test('v142 in-place handoff rejects silent line ending conversion',async t=>{
  const f=await relayFixture(t,[developer('a',[],'in-place'),developer('b',['a'],'worktree')]);
  const a=await f.running('a');git(a,'config','core.autocrlf','input');
  await f.complete('a','V1\r\n');await f.wait(()=>f.turn('b')||f.state().status==='failed');
  if(f.turn('b')){
    const b=await f.complete('b');assert.equal(f.read('main.txt',b),'V1\r\n');
  }else assert.match(f.member('b').error,/快照|基线|交接|字节/);
  assert.equal(f.read('main.txt'),'V1\r\n');
});

for(const role of ['review','report','plan-change'])test('v142 rechecks approvals and steering for '+role,async t=>{
  const plan=role==='plan-change';
  const f=await relayFixture(t,plan
    ? [developer('a'),observer('p',['a']),developer('b',['a','p'])]
    : [developer('a'),developer('b',['a']),observer('r',['b'],'b'),observer('p',['r'])]);
  const a=await f.complete('a','A');
  if(plan)await f.complete('p');
  const b=plan ? await f.running('b') : await f.complete('b','B');
  if(role==='report')await f.complete('r');
  const id=plan?'b':role==='report'?'p':'r';
  await f.running(id);
  const d=handoffId(f,id),h=f.c.activeCodex.get(d),scope={...f.scope,fromUi:true};
  const calls=[];
  h.steer=async()=>{calls.push('steer');return {ok:true}};
  h.answerQuestion=async(_,answer)=>{calls.push(answer);return true};
  const ask=questionId=>f.turn(id).cb.onQuestion({questionId,kind:'approval',title:'approve',prompt:'test',options:[]});
  const steer=()=>f.c.steerDispatch({...scope,dispatchId:d,message:'follow'});
  ask('before-change');
  assert.ok((await f.c.replyQuestion('before-change','accept',scope)).ok);
  assert.ok((await steer()).ok);
  ask('after-change');
  if(plan){
    await f.follow('p','p2');await f.complete('p');assert.ok(f.member('b').resultStale);
  }else f.write('main.txt','new',role==='review'?b:a);
  await assert.rejects(f.c.replyQuestion('after-change','accept',scope),/前置|审查|上游/);
  await assert.rejects(steer(),/前置|审查|上游/);
  await f.c.replyQuestion('after-change','decline',scope);
  assert.deepEqual(calls,['accept','steer','decline']);
  f.done(d);await f.settle();
  assert.ok(f.member(id).reviewStale || f.member(id).resultStale);
});

test('v142 an unreviewed report cannot consume or notify an inherited obsolete result',async t=>{
  const f=await relayFixture(t,[developer('a'),developer('b',['a']),observer('hold'),observer('p',['b','hold'])],3);
  const a=await f.complete('a','A');await f.complete('b','B');
  f.write('main.txt','manual edit',a);await f.complete('hold');
  await f.wait(()=>f.turn('p') || f.state().status==='failed');
  assert.ok(!f.turn('p'));assert.ok(f.member('b').resultStale);
  const [notice]=f.store.listPendingNotifications();
  assert.doesNotMatch(notice.message,/b result/);
  assert.match(notice.message,/hold result/);
});

test('v142 a shared directory report uses the latest in-place writer and recovers on renewed output',async t=>{
  const f=await relayFixture(t,[developer('a',[],'in-place'),developer('b',[],'in-place'),observer('hold'),observer('p',['a','b','hold'])],2);
  await f.complete('a','A');await f.complete('b','B');
  f.write('main.txt','edited outside');await f.complete('hold');
  await f.wait(()=>f.turn('p') || f.state().status==='failed');
  assert.ok(!f.turn('p'));assert.ok(!f.member('a').resultStale);assert.ok(f.member('b').resultStale);
  await f.follow('b','b2');await f.complete('b','new version');await f.settle();
  await f.act('retry');await f.complete('p');await f.settle();
  assert.equal(f.state().status,'completed');assert.ok(!f.member('p').resultStale);
});

test('v142 sampling a queued ancestor does not expire its downstream review after cancellation',async t=>{
  const f=await relayFixture(t,[developer('a'),developer('b',['a']),observer('r',['b'],'b')],1);
  for(const id of ['a','b','r'])await f.complete(id);
  await f.settle();await f.submit('busy',{mode:'read-only'});
  const pending=await f.follow('a','a2');assert.equal(pending.status,'pending');
  const invalidate=(g,d,i)=>f.c.automation.batches.markReviewStale(f.scope,g,d,i);
  await f.c.reviews.audit(f.scope,[f.state()],invalidate,true);
  assert.equal((await f.c.reviews.verify(f.scope,f.state,invalidate)).reviewsVerified,false);
  assert.ok(!f.member('r').reviewStale);
  await f.c.cancelDispatch('a2','cancel',{...f.scope,onlyIfMemberQueued:true,expectedInstanceId:pending.instanceId});
  f.done('busy');await f.settle();
  assert.equal((await f.c.reviews.verify(f.scope,f.state,invalidate)).reviewsVerified,true);
  assert.equal(f.member('a').turnCount,1);
});

test('v142 wait for siblings, then allow an independent merge after audit without certifying combined code',async t=>{
  const f=await relayFixture(t,[developer('a',[],'in-place'),observer('r',['a'],'a'),
    developer('b',['r'],'worktree'),developer('c',['r'],'worktree'),observer('s',['c'],'c')]);
  await f.complete('a','A');await f.complete('r');
  const b=await f.running('b');f.write('b.txt','B',b);await f.complete('b');
  const c=await f.running('c');f.write('c.txt','C',c);
  assert.ok(!relayPreview(f,'b').fingerprint);
  await f.complete('c');await f.complete('s');await f.settle();
  const invalidate=(g,d,i)=>f.c.automation.batches.markReviewStale(f.scope,g,d,i);
  assert.equal((await f.c.reviews.verify(f.scope,f.state,invalidate)).reviewsVerified,true);
  const apply=id=>f.c.applyWorktreeChanges(handoffId(f,id),'apply',f.scope,relayPreview(f,id).fingerprint);
  assert.ok(apply('b').ok);
  await f.c.reviews.audit(f.scope,[f.state()],invalidate,true);
  const state=await f.c.reviews.verify(f.scope,f.state,invalidate);
  assert.equal(state.reviewsVerified,false);
  assert.equal(state.tasks.find(t=>t.id==='r').reviewVerification.status,'unverified');
  assert.ok(!f.member('c').resultStale);assert.ok(apply('c').ok);
  assert.equal(f.read('b.txt'),'B');assert.equal(f.read('c.txt'),'C');
});

test('v142 pre-upgrade mixed worktrees require evidence of byte-exact handoff',async t=>{
  const f=await relayFixture(t,[developer('a',[],'in-place'),developer('b',['a'],'worktree'),observer('r',['b'],'b')]);
  await f.complete('a','one');await f.complete('b','two');await f.complete('r');await f.settle();
  const d=handoffId(f,'b');
  assert.ok(f.store.getDispatch(d).codeSource.rawVerified);
  f.store.updateDispatch(d,row=>{delete row.codeSource.rawVerified});
  assert.equal((await f.c.reviews.verify(f.scope,f.state,()=>{})).reviewsVerified,false);
  assert.ok(!relayPreview(f,'b').fingerprint);
  await f.act('dismiss');assert.ok(!f.c.applyWorktreeChanges(d,'preview',f.scope).fingerprint);
});

for(const [consumer,queued] of [['b','a'],['r','a'],['p','a'],['p','b'],['p','r']]){
  test('v142 finish '+consumer+' while '+queued+' is queued and then withdrawn',async t=>{
    const review=consumer==='r' || queued==='r';
    const f=await relayFixture(t,[developer('a'),developer('b',['a']),
      ...(review?[observer('r',['b'],'b')]:[]),
      ...(consumer==='p'?[observer('p',[review?'r':'b'])]:[])],1);
    await f.complete('a','one');
    if(consumer!=='b')await f.complete('b','two');
    if(queued==='r')await f.complete('r');
    await f.running(consumer);
    const pending=await f.follow(queued,'queued-turn');assert.equal(pending.status,'pending');
    f.done(handoffId(f,consumer));
    await f.c.cancelDispatch('queued-turn','cancel',{...f.scope,onlyIfMemberQueued:true,expectedInstanceId:pending.instanceId});
    await f.settle();
    assert.equal(f.member(queued).turnCount,1);assert.ok(!f.turns.has('queued-turn'));
    assert.ok(f.state().tasks.every(t=>t.status==='completed' && !t.resultStale && !t.reviewStale));
    if(review)assert.equal((await f.c.reviews.verify(f.scope,f.state,()=>{})).reviewsVerified,true);
    assert.ok(relayPreview(f,'b').fingerprint);
  });
}

for(const change of ['edit','activation'])test('v142 queued ancestor never masks a real '+change+' at finish',async t=>{
  const f=await relayFixture(t,[developer('a'),developer('b',['a']),observer('p',['b'])],1);
  const a=await f.complete('a','one');await f.complete('b','two');await f.running('p');
  const pending=await f.follow('a','a2');assert.equal(pending.status,'pending');
  if(change==='edit')f.write('main.txt','external change',a);
  f.done(handoffId(f,'p'));
  if(change==='edit')await f.c.cancelDispatch('a2','cancel',{...f.scope,onlyIfMemberQueued:true,expectedInstanceId:pending.instanceId});
  else await f.complete('a','updated');
  await f.settle();assert.ok(f.member('p').resultStale);
  assert.ok(!relayPreview(f,'b').fingerprint);
});

for(const order of ['cd','dc'])test('v142 independent multi-hop siblings merge in either order '+order,async t=>{
  const f=await relayFixture(t,[developer('a',[],'in-place'),developer('b',['a'],'worktree'),
    developer('c',['b'],'worktree'),developer('d',['a'],'worktree')]);
  await f.complete('a','draft');
  for(const id of 'bcd'){
    const dir=await f.running(id);f.write(id+'.txt',id,dir);await f.complete(id);
  }
  await f.settle();
  for(const id of order){
    const pre=relayPreview(f,id);assert.ok(pre.fingerprint,pre.message);
    assert.ok(f.c.applyWorktreeChanges(handoffId(f,id),'apply',f.scope,pre.fingerprint).ok);
  }
  for(const id of 'bcd')assert.equal(f.read(id+'.txt'),id);
  assert.equal(f.read('main.txt'),'draft');
});

for(const target of ['in-place','auto'])test('in-place handoff rejects pre-launch edit for '+target+' and can retry after producer refresh',async t=>{
  const f=await relayFixture(t,[developer('a',[],'in-place'),observer('hold'),developer('b',['a','hold'],target)]);
  await f.complete('a','V1');f.write('main.txt','manual V2');await f.complete('hold');
  await f.wait(()=>f.turn('b') || f.state().status==='failed');
  assert.ok(!f.turn('b'));assert.ok(f.member('a').resultStale);
  assert.doesNotMatch(f.store.listPendingNotifications()[0].message,/a result/);
  await f.follow('a','renewed');await f.complete('a','V3');await f.settle();
  await f.act('retry');const b=await f.complete('b');await f.settle();
  assert.equal(b,f.cwd);assert.equal(f.read('main.txt',b),'V3');
});

test('in-place handoff rechecks the shared directory after the native handshake',async t=>{
  const f=await relayFixture(t,[developer('a',[],'in-place'),developer('b',['a'],'in-place')]);
  await f.complete('a','V1');await f.wait(()=>f.turn('b'));
  f.write('main.txt','changed before prompt');
  await assert.rejects(async()=>f.turn('b').opts.assertBeforePrompt(),/前置|上游/);
  f.turn('b').cb.onDone('failed','','stale');await f.settle();
});

test('in-place handoff accepts the latest shared output and allows the recipient to edit and continue',async t=>{
  const f=await relayFixture(t,[developer('a',[],'in-place'),developer('b',[],'in-place'),developer('c',['a','b'],'in-place')]);
  await f.complete('a','V1');await f.complete('b','V2');await f.running('c');
  f.write('main.txt','own edit');
  const d=handoffId(f,'c'),handle=f.c.activeCodex.get(d);
  handle.steer=async()=>({ok:true});
  assert.ok((await f.c.steerDispatch({...f.scope,fromUi:true,dispatchId:d,message:'follow'})).ok);
  f.done(d);await f.settle();
  await f.follow('c','next');await f.complete('c');await f.settle();
  assert.ok(f.state().tasks.every(t=>!t.resultStale));
});

test('in-place handoff honors a fresh re-review of newer code before first delivery',async t=>{
  const f=await relayFixture(t,[developer('a',[],'in-place'),observer('r',['a'],'a'),developer('b',['r'],'in-place')]);
  await f.complete('a','V1');await f.running('r');f.write('main.txt','V2');
  f.done(handoffId(f,'r'));await f.settle();assert.ok(f.member('r').reviewStale);
  await f.act('rereview',{taskId:'r'});await f.complete('r');
  const b=await f.complete('b');await f.settle();assert.equal(f.read('main.txt',b),'V2');
});

test('in-place handoff checks renewed producer output again before a dependent follow-up',async t=>{
  const f=await relayFixture(t,[developer('a',[],'in-place'),developer('b',['a'],'in-place')]);
  await f.complete('a','A');await f.complete('b','B');await f.settle();
  await f.follow('a','a2');await f.complete('a','A2');await f.settle();
  await f.follow('b','b2');
  f.write('main.txt','unrelated edit');
  await assert.rejects(async()=>f.turn('b').opts.assertBeforePrompt(),/前置|上游/);
  f.turn('b').cb.onDone('failed','','stale');await f.settle();
});

test('queued follow-ups protect a shared checkout from cleanup via a previous turn',async t=>{
  const f=await relayFixture(t,[developer('a',[],'worktree'),observer('p',['a'])],1);
  const a=await f.complete('a','A');await f.complete('p');await f.settle();
  const d=handoffId(f,'a');
  const pre=f.c.applyWorktreeChanges(d,'preview_discard',f.scope);
  assert.ok(pre.fingerprint,pre.warning);
  await f.submit('busy',{mode:'read-only'});assert.equal((await f.follow('a','a2')).status,'pending');
  assert.ok(!f.c.applyWorktreeChanges(d,'preview_discard',f.scope).fingerprint);
  assert.equal(f.c.applyWorktreeChanges(d,'discard',f.scope,pre.fingerprint).ok,false);
  assert.ok(fs.existsSync(a));f.done('busy');await f.complete('a');await f.settle();
});

test('staging the reviewed worktree invalidates the previous merge confirmation',async t=>{
  const f=await relayFixture(t,[developer('a',[],'worktree'),observer('r',['a'],'a')]);
  const a=await f.complete('a','A');await f.complete('r');await f.settle();
  const pre=relayPreview(f,'a');assert.ok(pre.fingerprint);
  git(a,'add','main.txt');
  assert.equal(f.c.applyWorktreeChanges(handoffId(f,'a'),'apply',f.scope,pre.fingerprint).ok,false);
  assert.equal(f.read('main.txt'),'base\n');
  assert.ok(relayPreview(f,'a').fingerprint);
});
