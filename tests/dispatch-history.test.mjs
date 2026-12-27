import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const temp = mkdtempSync(join(tmpdir(), 'supervisor-history-'));
const bundle = join(temp, 'coordinator.mjs');
const isolatedEnv = {
  HOME: temp,
  USERPROFILE: temp,
  AGENT_SUPERVISOR_CONVERSATION_DB: join(temp, 'no-host.db'),
};
const original = { ...process.env };
Object.assign(process.env, isolatedEnv);
after(() => {
  for (const key of Object.keys(isolatedEnv)) {
    if (key in original) process.env[key] = original[key];
    else delete process.env[key];
  }
  rmSync(temp, { recursive: true, force: true });
});

// Exercise real store/cleanup code, but never import either native CLI bridge.
await build({
  stdin: {
    resolveDir: fileURLToPath(new URL('../src/', import.meta.url)),
    contents: "export { SupervisorCoordinator } from './coordinator.ts'; export { SupervisorStore } from './store.ts';",
  },
  plugins: [{
    name: 'offline-bridges',
    setup(build) {
      build.onLoad({ filter: /(codex|opencode)-bridge\.ts$/ }, () => ({
        contents: `
          class OfflineBridge {
            setOnCacheUpdated() {}
            deleteNativeSession() { throw Error('Unexpected native deletion'); }
          }
          export { OfflineBridge as CodexBridge, OfflineBridge as OpenCodeBridge };
        `,
      }));
    },
  }],
  bundle: true, platform: 'node', format: 'esm', target: 'node22', outfile: bundle,
});
const { SupervisorCoordinator, SupervisorStore } = await import(pathToFileURL(bundle));

function fixture(t) {
  const data = mkdtempSync(join(temp, 'db-'));
  const scope = { conversationId: 'A', cwd: join(data, 'project') };
  mkdirSync(scope.cwd);
  const store = new SupervisorStore(data);
  t.after(() => store.close());
  const coordinator = new SupervisorCoordinator(store);
  let created = 0;
  const add = (id, overrides = {}) => store.createDispatch({
    dispatchId: id, conversationId: 'A', parentDispatchId: '', executor: 'codex',
    status: 'completed', mode: 'write', prompt: 'private request', title: id,
    sourceCwd: scope.cwd, workdir: scope.cwd, workspaceKind: 'plain', workspaceModeRequested: '',
    baseCommit: '', model: '', effort: '', codexSpeed: 'inherit', codexSandbox: 'inherit',
    codexApproval: 'inherit', opencodeAgent: '', nativeSessionId: id, nativeTurnId: '', nativeOwned: true,
    events: [], diffs: [], contextUsage: null, tokens: null, finalMessage: 'private answer', error: '',
    compactingState: 'idle', compactingError: '', createdMs: ++created, updatedMs: created,
    startedMs: created, endedMs: created, revision: 1, ...overrides,
  });
  const preview = () => coordinator.listDispatchConversations(scope);
  const clearAll = (opts = {}) => coordinator.clearSessions({
    ...scope, scope: 'all_dispatches', previewFingerprint: preview().fingerprint, ...opts,
  });
  const ids = () => store.listDispatchSummaries().map((row) => row.dispatchId).sort();
  return { coordinator, store, scope, data, add, preview, clearAll, ids };
}

test('preview groups only plugin history, newest turn per session, no conversation or task limit', async (t) => {
  const { coordinator, scope, data, add, preview, clearAll } = fixture(t);
  coordinator.readAntigravityConversations = () => new Map([
    ['A', { title: 'A host title' }], ['unused', { title: 'No dispatch here' }],
  ]);
  add('old', { nativeSessionId: 'shared', updatedMs: 1000 });
  add('latest', { nativeSessionId: 'shared', parentDispatchId: 'old' });
  add('oc', { nativeSessionId: 'shared', executor: 'opencode', sourceCwd: join(data, 'removed') });
  for (const id of ['p1', 'p2']) add(id, { executor: '', nativeSessionId: '', status: 'pending' });
  add('another', { conversationId: 'B', nativeSessionId: 'shared' });
  for (let i = 0; i < 210; i++) add('item-' + i, { conversationId: 'chat-' + i });
  for (let i = 0; i < 210; i++) add('legacy-' + i, { conversationId: 'legacy', sourceCwd: '', workdir: '' });
  const { conversations } = preview();
  assert.equal(conversations.length, 213);
  assert.equal(conversations.find((c) => c.conversationId === 'legacy').sessions.length, 210);
  assert.doesNotMatch(JSON.stringify(conversations), /No dispatch here|private request|private answer/);
  const a = conversations.find((c) => c.conversationId === 'A');
  assert.equal(a.title, 'A host title');
  assert.deepEqual(a.sessions.map((s) => s.dispatchId), ['p2', 'p1', 'oc', 'latest']);
  assert.deepEqual(a.sessions.at(-1), {
    dispatchId: 'latest', executor: 'codex', title: 'latest', cwd: scope.cwd, status: 'completed', turnCount: 2,
  });
  assert.equal((await clearAll()).deletedDispatches, 426);
  assert.deepEqual(preview().conversations, []);
});

test('global cleanup requires an unchanged preview from the same panel scope and retains worktrees', async (t) => {
  const { data, scope, add, preview, clearAll, ids } = fixture(t);
  const workdir = join(data, 'worktrees', 'wt-fixture');
  mkdirSync(workdir, { recursive: true });
  writeFileSync(join(workdir, 'unmerged'), 'keep');
  add('first', { workspaceKind: 'worktree', workdir });
  const previewFingerprint = preview().fingerprint;
  await assert.rejects(clearAll({ previewFingerprint: undefined }), /预览/);
  await assert.rejects(clearAll({ previewFingerprint, conversationId: 'B' }), /预览/);
  await assert.rejects(clearAll({ previewFingerprint, cwd: join(scope.cwd, 'other') }), /预览/);
  add('new', { conversationId: 'B' });
  await assert.rejects(clearAll({ previewFingerprint }), /预览/);
  assert.deepEqual(ids(), ['first', 'new']);
  assert.equal((await clearAll({ cleanupWorktrees: true })).deletedDispatches, 2);
  assert.equal(readFileSync(join(workdir, 'unmerged'), 'utf8'), 'keep');
});

test('legacy all remains confined to the current conversation and directory', async (t) => {
  const { coordinator, scope, data, add, ids } = fixture(t);
  add('local');
  add('same-project', { conversationId: 'B' });
  add('other-project', { sourceCwd: join(data, 'other') });
  const result = await coordinator.clearSessions({ ...scope, scope: 'all', deleteNative: false });
  assert.equal(result.deletedDispatches, 1);
  assert.deepEqual(ids(), ['other-project', 'same-project']);
});

test('a second MCP process preserves the live owner, its ancestors and other native session turns', (t) => {
  const { scope, data, store, add, ids } = fixture(t);
  add('ancestor');
  add('same-native', { nativeSessionId: 'live', conversationId: 'B' });
  add('live', { status: 'running', parentDispatchId: 'ancestor' });
  add('confirmed', { status: 'pending' });
  store.updateDispatch('confirmed', (row) => { row.status = 'running'; });
  add('finished');
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { SupervisorCoordinator, SupervisorStore } from './coordinator.mjs';
    const c = new SupervisorCoordinator(new SupervisorStore(process.env.DATA_DIR));
    const scope = JSON.parse(process.env.PANEL_SCOPE);
    const { fingerprint } = c.listDispatchConversations(scope);
    const result = await c.clearSessions({ ...scope, scope: 'all_dispatches', previewFingerprint: fingerprint });
    c.store.close();
    console.log(JSON.stringify(result));
  `], { cwd: temp, encoding: 'utf8', env: { ...isolatedEnv, DATA_DIR: data, PANEL_SCOPE: JSON.stringify(scope) } });
  assert.equal(JSON.parse(output).skippedRunning, 4);
  assert.deepEqual(ids(), ['ancestor', 'confirmed', 'live', 'same-native']);
  assert.equal(store.getDispatch('live').status, 'running');
  assert.equal(store.getDispatch('confirmed').status, 'running');
});

test('explicit native cleanup verifies every reference and keeps failed records for retry', async (t) => {
  const { coordinator, add, clearAll, ids } = fixture(t);
  add('plugin');
  add('follow-up', { nativeSessionId: 'plugin' });
  add('external', { nativeOwned: false });
  add('resumed', { nativeSessionId: 'external', conversationId: 'B' });
  add('oc', { executor: 'opencode' });
  add('failed', { executor: 'opencode' });
  const calls = [];
  coordinator.codex.deleteNativeSession = (id) => { calls.push(id); return { ok: true }; };
  coordinator.opencode.deleteNativeSession = async (id, canDelete) => {
    calls.push(id);
    assert.equal(canDelete('unregistered-child'), false);
    return id === 'failed' ? { ok: false, error: 'mock failure' } : { ok: true };
  };
  const result = await clearAll({ deleteNative: true });
  assert.deepEqual(calls.sort(), ['failed', 'oc', 'plugin']);
  assert.equal(result.deletedCodexNative, 1);
  assert.equal(result.deletedOpenCodeNative, 1);
  assert.deepEqual(ids(), ['failed']);
});

test('rechecks the preview inside the write transaction after asynchronous native deletion', async (t) => {
  const { coordinator, add, clearAll, ids } = fixture(t);
  add('old', { executor: 'opencode' });
  coordinator.opencode.deleteNativeSession = async () => {
    add('arrived', { conversationId: 'B' });
    return { ok: true };
  };
  await assert.rejects(clearAll({ deleteNative: true }), /预览/);
  assert.deepEqual(ids(), ['arrived', 'old']);
  assert.equal((await clearAll()).deletedDispatches, 2);
});
