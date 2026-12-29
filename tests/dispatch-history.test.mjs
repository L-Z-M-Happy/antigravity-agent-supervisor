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
    contents: "export { projectIdentity } from './project-identity.ts'; export { SupervisorCoordinator } from './coordinator.ts'; export { SupervisorStore } from './store.ts';",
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
const { SupervisorCoordinator, SupervisorStore, projectIdentity } = await import(pathToFileURL(bundle));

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
    sourceIdentity:projectIdentity(scope.cwd), sourceCwd: scope.cwd, workdir: scope.cwd, workspaceKind: 'plain', workspaceModeRequested: '',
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
    dispatchId: 'latest', executor: 'codex', title: 'latest', cwd: scope.cwd, status: 'completed', turnCount: 2, busy:false, nativeDeletable:true,
  });
  assert.equal((await clearAll()).deletedDispatches, 426);
  assert.deepEqual(preview().conversations, []);
});

test('quick deletion binds the exact turns and cannot grant native or bulk deletion', async t=>{
  const {coordinator:c,scope,add,ids}=fixture(t);
  add('first');add('other');
  const initial=c.previewDeleteTask('first',scope);
  assert.equal(initial.turnCount,1);
  await assert.rejects(c.deleteTask('first',false,false,scope),/预览/);
  await assert.rejects(c.deleteTask('other',false,false,scope,initial.fingerprint),/预览/);
  await assert.rejects(c.deleteTask('first',false,true,scope,initial.fingerprint),/预览/);
  await assert.rejects(c.clearSessions({...scope,scope:'current_chat',previewFingerprint:initial.fingerprint}),/预览/);
  add('second',{nativeSessionId:'first',parentDispatchId:'first'});
  await assert.rejects(c.deleteTask('first',false,false,scope,initial.fingerprint),/预览/);
  assert.deepEqual(ids(),['first','other','second']);
  const current=c.previewDeleteTask('first',scope);
  assert.equal(current.turnCount,2);
  assert.ok((await c.deleteTask('first',false,false,scope,current.fingerprint)).ok);
  assert.deepEqual(ids(),['other']);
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
  const previewFingerprint = coordinator.listDispatchConversations(scope,'current_chat').fingerprint;
  const result = await coordinator.clearSessions({ ...scope, scope: 'all', previewFingerprint, deleteNative: false });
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
  const { coordinator, store, add, clearAll, ids } = fixture(t);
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
  const removed = store.listDispatchSummaries().filter(row => row.dispatchId !== 'failed').map(row => row.instanceId);
  const result = await clearAll({ deleteNative: true });
  assert.deepEqual(result.deletedInstanceIds.sort(), removed.sort());
  assert.deepEqual(calls.sort(), ['failed', 'oc', 'plugin']);
  assert.equal(result.deletedCodexNative, 1);
  assert.equal(result.deletedOpenCodeNative, 1);
  assert.deepEqual(ids(), ['failed']);
});

test('arrival during native deletion cannot invalidate already committed work or expand the batch', async (t) => {
  const { coordinator, add, clearAll, ids } = fixture(t);
  add('old', { executor: 'opencode' });
  coordinator.opencode.deleteNativeSession = async () => {
    add('arrived', { conversationId: 'B' });
    return { ok: true };
  };
  assert.equal((await clearAll({ deleteNative:true })).deletedDispatches,1);
  assert.deepEqual(ids(), ['arrived']);
  assert.equal((await clearAll()).deletedDispatches, 1);
});

test('local preview covers all pages, filters by conversation, protects old approvals and defaults to keeping native', async t => {
  const {coordinator:c,store,scope,add,ids,preview} = fixture(t);
  c.codex.inspect=c.opencode.inspect=async()=>({status:{available:true},models:[],fetchedAtMs:1});
  add('other',{conversationId:'B'});
  add('early',{status:'running'});
  store.createQuestion({questionId:'q1',dispatchId:'early',conversationId:'A',executor:'codex',kind:'approval',
    status:'open',title:'approve',prompt:'yes?',createdMs:1});
  store.withWriteLock(()=>{for(let i=0;i<205;i++) add('turn-'+i);});
  const page=await c.buildSnapshot({...scope,focusDispatchId:'early'});
  assert.equal(page.hasMore,true);
  assert.equal(page.tasks.length,201);
  assert.equal(page.pendingQuestions[0].dispatchId,'early');
  assert.equal(page.focusDispatchId,'early');
  const search=await c.buildSnapshot({...scope,query:'turn-103'});
  assert.equal(search.pendingQuestions[0].dispatchId,'early');
  const full=await c.buildSnapshot({...scope,historyLimit:400});
  assert.equal(full.hasMore,false);
  assert.equal(full.tasks.length,206);
  const local=()=>c.listDispatchConversations(scope,'current_chat');
  const list=local();
  assert.equal(list.conversations.length,1);
  assert.equal(list.conversations[0].sessions.length,206);
  const clear=fp=>c.clearSessions({...scope,scope:'current_chat',previewFingerprint:fp});
  await assert.rejects(clear(),/预览/);
  await assert.rejects(clear(preview().fingerprint),/预览/);
  add('new-task');
  await assert.rejects(clear(list.fingerprint),/预览/);
  const result=await clear(local().fingerprint);
  assert.equal(result.deletedDispatches,206);
  assert.equal(result.deletedCodexNative,0);
  assert.deepEqual(ids(),['early','other']);
});

test('native deletion is reserved across windows for both single and batch operations',async t=>{
  const {coordinator:a,data,scope,add,ids,clearAll}=fixture(t);
  const other=new SupervisorStore(data);
  const b=new SupervisorCoordinator(other);
  t.after(()=>other.close());
  for(const single of [false,true]){
    add('prior',{executor:'opencode'});
    let release;
    a.opencode.deleteNativeSession=async()=>new Promise(res=>{release=res;});
    const fp=a.listDispatchConversations(scope,'current_chat').fingerprint;
    if(single) await assert.rejects(a.deleteTask('prior',false,true,scope),/预览/);
    const pending=single?a.deleteTask('prior',false,true,scope,fp):clearAll({deleteNative:true});
    assert.equal(typeof release,'function');
    await assert.rejects(b.continueDispatch({...scope,fromUi:true,parentDispatchId:'prior',reply:'next'}),/清理/);
    await assert.rejects(b.compactContext('prior','start',scope),/清理/);
    await assert.rejects(b.forkSession('prior',scope),/清理/);
    assert.deepEqual(ids(),['prior']);
    release({ok:true});
    await pending;
    assert.deepEqual(ids(),[]);
    assert.equal(other.busySessions().size,0);
  }
});

test('compression is asynchronous, exclusive across connections, and fork metadata starts clean',async t=>{
  const {coordinator:a,data,store,scope,add}=fixture(t);
  const other=new SupervisorStore(data);
  const b=new SupervisorCoordinator(other);
  t.after(()=>other.close());
  add('parent',{diffs:[{path:'old.txt'}],attachmentNames:['a.txt'],tokens:{input:1}});
  let release;
  let calls=0;
  a.codex.compactThread=b.codex.compactThread=async()=>new Promise(res=>{release=res;calls++});
  const first=await a.compactContext('parent','start',scope);
  const second=await b.compactContext('parent','start',scope);
  assert.equal(first.state,'running');
  assert.equal(second.state,'running');
  assert.equal(calls,1);
  await assert.rejects(b.compactContext('parent','cancel',scope),/仅可取消/);
  await assert.rejects(b.forkSession('parent',scope),/压缩/);
  await assert.rejects(b.deleteTask('parent',false,false,scope),/运行/);
  release({usedTokens:10,limitTokens:100,percent:10,compactions:1});
  await new Promise(r=>setImmediate(r));
  assert.equal(store.getDispatch('parent').compactingState,'completed');
  a.codex.forkThread=async()=> 'branch';
  const f=store.getDispatch((await a.forkSession('parent',scope)).newDispatchId);
  assert.equal(f.compactingState,'idle');
  assert.deepEqual(f.diffs,[]);
  assert.deepEqual(f.attachmentNames,[]);
  assert.equal(f.tokens,null);
  assert.equal(f.contextUsage,null);
  add('running',{status:'running',parentDispatchId:'parent',nativeSessionId:'parent'});
  await assert.rejects(b.compactContext('parent','start',scope),/窗口/);
  assert.equal(calls,1);
});

test('crash during manual compression on a completed turn does not permanently block it',async t=>{
  const {scope,data,store,add}=fixture(t);
  add('manual');
  assert.throws(()=>execFileSync(process.execPath,['--input-type=module','-e',`
    import { SupervisorCoordinator, SupervisorStore } from './coordinator.mjs';
    const c = new SupervisorCoordinator(new SupervisorStore(process.env.DATA_DIR));
    c.codex.compactThread=()=>process.exit(19);
    await c.compactContext('manual','start',JSON.parse(process.env.PANEL_SCOPE));
  `],{cwd:temp,env:{...isolatedEnv,DATA_DIR:data,PANEL_SCOPE:JSON.stringify(scope)}}),e=>e.status===19);
  assert.equal(store.getDispatch('manual').compactingState,'running');
  const restarted=new SupervisorCoordinator(store);
  assert.equal(store.getDispatch('manual').compactingState,'failed');
  assert.equal(store.busySessions().size,0);
  assert.ok((await restarted.deleteTask('manual',false,false,scope,restarted.previewDeleteTask('manual',scope).fingerprint)).ok);
});

test('running forks protect the entire original session even on single deletion', async t=>{
  const {coordinator:c,scope,add,ids,clearAll}=fixture(t);
  add('root');
  add('later',{parentDispatchId:'root',nativeSessionId:'root'});
  add('fork',{parentDispatchId:'root',status:'running'});
  const local=c.listDispatchConversations(scope,'current_chat');
  assert.ok(local.conversations[0].sessions.every(t=>t.busy&&!t.nativeDeletable));
  await assert.rejects(c.deleteTask('later',false,false,scope),/运行/);
  const res=await clearAll();
  assert.equal(res.skippedRunning,3);
  assert.deepEqual(ids(),['fork','later','root']);
});

test('failed plugin commit after external deletion prevents unsafe continuation until explicit cleanup',async t=>{
  const {coordinator:c,store,scope,add,clearAll,ids}=fixture(t);
  add('pending-cleanup',{executor:'opencode'});
  const del=store.deleteRows.bind(store);
  store.deleteRows=rows=>{if(rows.length)throw Error('temporary failure');return del(rows);};
  c.opencode.deleteNativeSession=async()=>({ok:true});
  const result=await clearAll({deleteNative:true});
  assert.equal(result.deletedDispatches,0);
  assert.equal(result.deletedOpenCodeNative,1);
  assert.equal(result.failed.length,1);
  assert.deepEqual(ids(),['pending-cleanup']);
  await assert.rejects(c.continueDispatch({...scope,fromUi:true,parentDispatchId:'pending-cleanup',reply:'test'}),/清理/);
  store.deleteRows=del;
  c.opencode.deleteNativeSession=async()=>({ok:false});
  assert.equal((await clearAll({deleteNative:true})).deletedDispatches,1);
  assert.deepEqual(ids(),[]);
});

test('contended compaction commit retries the result only and shutdown flushes a queued write', async t=>{
  const {coordinator:c,store,scope,add}=fixture(t);
  const { DatabaseSync }=await import('node:sqlite');
  const blocker=new DatabaseSync(store.dbPath);
  t.after(()=>blocker.close());
  store.db.exec('PRAGMA busy_timeout=25');
  c.codex.shutdownAndWait=c.opencode.shutdownAndWait=async()=>{};
  for(const mode of ['success','failure','shutdown']){
    const failed=mode==='failure';
    add(mode,{executor:failed?'opencode':'codex'});
    let calls=0;
    let settle;
    const done=new Promise((resolve,reject)=>{
      settle=()=>failed?reject(new Error('native error')):resolve({usedTokens:4,limitTokens:10});
    });
    c.codex.compactThread=()=>{calls++;return done;};
    c.opencode.startCompaction=async()=>{calls++;return {done};};
    await c.compactContext(mode,'start',scope);
    blocker.exec('BEGIN IMMEDIATE');
    settle();
    await new Promise(r=>setImmediate(r));
    assert.equal(c.pendingCompactionWrites.size,1);
    assert.equal(store.getDispatch(mode).compactingState,'running');
    assert.equal(store.busySessions().size,1);
    blocker.exec('ROLLBACK');
    if(mode==='shutdown'){
      await c.shutdown();
    }else{
      for(let i=0;i<100 && c.pendingCompactionWrites.size;i++)await new Promise(r=>setTimeout(r,20));
    }
    const result=store.getDispatch(mode);
    assert.equal(result.compactingState,failed?'failed':'completed');
    if(failed)assert.equal(result.compactingError,'native error');
    else assert.equal(result.contextUsage.compactions,1);
    assert.equal(c.pendingCompactionWrites.size,0);
    assert.equal(c.compactingInFlight.size,0);
    assert.equal(store.busySessions().size,0);
    assert.equal(calls,1);
  }
});
