import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

test('MCP snapshots stay local, including when a different conversation was recently active', async (t) => {
  const data = mkdtempSync(join(tmpdir(), 'supervisor-scope-'));
  const cwd = join(data, 'project');
  mkdirSync(cwd);
  const env = {
    AGENT_SUPERVISOR_DISABLE_AUTO_CHECK:'1', AGENT_SUPERVISOR_DATA_DIR: data, AGENT_SUPERVISOR_CONVERSATION_DB: join(data, 'summaries.db'),
    HOME: data, PATH: data, XDG_DATA_HOME: data, CODEX_HOME: data,
  };
  const client = new Client({ name: 'scope-test', version: '1' });
  let db;
  t.after(async () => {
    await client.close();
    db?.close();
    rmSync(data, { recursive: true, force: true });
  });
  // A fresh catalog avoids running either executor during inspection.
  for (const executor of ['codex', 'opencode']) {
    writeFileSync(join(data, executor + '-inspect-cache.json'), JSON.stringify({
      directory: cwd, status: { available: false }, models: [], quota: { updatedMs: Date.now() }, fetchedAtMs: Date.now(),
    }));
  }
  const ag = new DatabaseSync(env.AGENT_SUPERVISOR_CONVERSATION_DB);
  ag.exec(`CREATE TABLE conversation_summaries (
    conversation_id TEXT PRIMARY KEY, title TEXT, workspace_uris TEXT,
    parent_conversation_id TEXT, nesting_depth INTEGER, killed INTEGER,
    status TEXT, last_modified_time TEXT, last_user_input_time TEXT)`);
  const putChat = ag.prepare('INSERT INTO conversation_summaries(conversation_id, title, workspace_uris) VALUES (?, ?, ?)');
  for (const cid of ['chatA', 'chatB', 'empty']) putChat.run(cid, 'Title-' + cid, JSON.stringify([pathToFileURL(cwd).href]));
  ag.close();
  const hook = (name) => JSON.parse(execFileSync(process.execPath, [
    fileURLToPath(new URL('../scripts/hook.mjs', import.meta.url)), 'pre-tool',
  ], {
    cwd, env, encoding: 'utf8', input: JSON.stringify({
      conversationId: 'chatB', cwd, workspacePaths: [cwd],
      toolCall: { name: 'mcp_agent-supervisor_hub_' + name, args: {} },
    }),
  }));
  assert.equal(hook('open_supervisor').overwrite.conversation_id, 'chatB');
  assert.equal(hook('list_dispatch_conversations').decision, 'deny');
  assert.equal(hook('clear_sessions').decision, 'deny');
  assert.equal(hook('manage_updates').decision, 'deny');
  const server = fileURLToPath(new URL('../dist/server.mjs', import.meta.url));
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [server], env, cwd }));
  const { tools } = await client.listTools();
  assert.deepEqual(tools.find(x => x.name === 'list_dispatch_conversations')._meta.ui.visibility, ['app']);
  const call = (name, args = {}) => client.callTool({ name, arguments: args });
  const read = async (name, args) => {
    const res = await call(name, args);
    assert.ok(!res.isError, JSON.stringify(res.content));
    return res.structuredContent;
  };
  db = new DatabaseSync(join(data, 'supervisor.sqlite'));
  // The server may still be committing cleanup when the fixture reuses an ID.
  db.exec('PRAGMA busy_timeout=3000');
  const insert = db.prepare(`INSERT INTO dispatches
    (dispatch_id,conversation_id,status,executor,prompt,title,source_cwd,workdir,created_ms,updated_ms)
    VALUES (?,?,'completed',?,?,?,?,?,?,?)`);
  for (const [id, exec] of [['chatA', 'codex'], ['chatB', 'opencode']]) {
    insert.run('job-' + id, id, exec, 'private-' + id, 'job-' + id, cwd, cwd, 1, 1);
    db.prepare(`INSERT INTO questions
      (question_id,dispatch_id,conversation_id,executor,kind,title,prompt,created_ms)
      VALUES (?,?,?,?,'approval','question',?,1)`).run('q-' + id,'job-' + id,id,exec,'ask-' + id);
  }
  const scope = { conversation_id: 'chatA', cwd };
  const current = await read('open_supervisor', { ...scope, dispatch_id: 'job-chatB' });
  assert.equal(current.inheritsGlobalDefaults, true);
  assert.equal(current.conversationTitle, 'Title-chatA');
  assert.equal(current.focusDispatchId, 'job-chatA');
  assert.deepEqual(current.tasks.map(t => t.dispatchId), ['job-chatA']);
  // A conversational request alone cannot narrow a live native grant or
  // relocate a session. Check both the continuation and the late-steer path.
  for(const [name,params] of [
    ['continue_task',{parent_dispatch_id:'job-chatA',reply:'只读解释'}],
    ['steer_task',{dispatch_id:'job-chatA',message:'只读解释'}]
  ]){
    for(const optional of [{},{mode:'read-only'},{mode:'write',workspace_mode:'worktree'}]){
      const result=await call(name,{...scope,...params,...optional});
      assert.ok(result.isError,name);
      assert.match(result.structuredContent.error, optional.workspace_mode ? /独立工作树/ : /未发送只读追问/);
    }
  }
  assert.deepEqual(current.pendingQuestions.map(q => q.questionId), ['q-chatA']);
  assert.doesNotMatch(JSON.stringify(current), /chatB|Title-empty|latestActiveConversationId|"conversations"/);
  const unbound = await read('open_supervisor', { cwd });
  assert.equal(unbound.conversationId, '_global');
  assert.deepEqual(unbound.tasks, []);
  assert.doesNotMatch(JSON.stringify(unbound), /chatA|chatB/);
  const handshake = await read('ui_handshake');
  assert.equal(handshake.serverVersion, JSON.parse(readFileSync(new URL('../package.json', import.meta.url))).version);
  const auth = { ...scope, _ui_token: handshake.uiToken };
  assert.deepEqual(tools.find(t => t.name === 'poll_state')._meta.ui.visibility, ['app']);
  const browse = { cwd, _ui_token: handshake.uiToken, inspect_executor: 'opencode' };
  assert.ok((await call('poll_state', { cwd, inspect_executor: 'opencode' })).isError);
  assert.ok((await call('poll_state', { ...browse, inspect_executor: 'ask' })).isError);
  const oc = await read('poll_state', browse);
  const cx = await read('poll_state', { ...browse, inspect_executor: 'codex', last_fingerprint: oc.fingerprint });
  assert.equal(cx.changed, true);
  assert.notEqual(cx.fingerprint, oc.fingerprint);
  for (const snap of [oc, cx]) {
    assert.deepEqual(snap.settings, unbound.settings);
    assert.deepEqual(snap.globalDefaults, unbound.globalDefaults);
    assert.deepEqual(snap.tasks, []);
    assert.deepEqual(snap.pendingQuestions, []);
  }
  const focus = { ...auth, focus_dispatch_id: 'job-chatA' };
  const focused = await read('poll_state', focus);
  const switched = await read('poll_state', {
    ...focus, inspect_executor: 'opencode', last_fingerprint: focused.fingerprint,
  });
  assert.equal(switched.changed, true);
  assert.notEqual(switched.fingerprint, focused.fingerprint);
  assert.equal(switched.focusDispatchId, 'job-chatA');
  assert.deepEqual(switched.settings, current.settings);
  assert.deepEqual(switched.globalDefaults, current.globalDefaults);
  assert.doesNotMatch(JSON.stringify(switched), /chatB|Title-empty/);
  assert.deepEqual(tools.find(t => t.name==='manage_updates')._meta.ui.visibility,['app']);
  for(const action of ['status','check','settings','install']) {
    assert.ok((await call('manage_updates',{action})).isError);
  }
  const updates = await read('manage_updates',{...auth,action:'status'});
  assert.equal(updates.autoCheck,true);
  assert.equal(updates.prerelease,false);
  assert.equal(updates.items.length,3);
  assert.ok((await call('manage_updates',{...auth,action:'install',components:['codex'],confirmation:'0'.repeat(64)})).isError);
  for (const last_fingerprint of ['', current.fingerprint]) {
    const snapshot = await read('poll_state', { ...auth, history_scope: 'all', last_fingerprint });
    assert.equal(snapshot.historyScope, 'current');
    assert.doesNotMatch(JSON.stringify(snapshot), /chatB|Title-empty|"conversations"/);
  }
  const old = current.settings;
  const readOnly = await read('save_settings',{...auth,settings_revision:old.updatedMs,
    codex_sandbox:'read-only',codex_approval:'never'});
  assert.equal(readOnly.inheritsGlobalDefaults, false);
  assert.ok(readOnly.settings.updatedMs>old.updatedMs);
  const merged = await read('save_settings',{...auth,settings_revision:old.updatedMs,
    base_values:{workspaceMode:old.workspaceMode},workspace_mode:'worktree'});
  assert.equal(merged.settings.codexSandbox,'read-only');
  assert.equal(merged.settings.workspaceMode,'worktree');
  for (const changes of [{codex_sandbox:'workspace-write'},{codex_approval:'on-request'}]) {
    const conflict=await call('save_settings',{...auth,settings_revision:old.updatedMs,
      base_values:{codexSandbox:old.codexSandbox,codexApproval:old.codexApproval},...changes});
    assert.ok(conflict.isError);
    assert.match(conflict.structuredContent.error,/配置冲突/);
  }
  assert.ok((await call('save_settings',{...auth,codex_sandbox:'danger-full-access'})).isError);
  const globalRevision = current.globalDefaults.updatedMs;
  const global = await read('save_settings',{...auth,scope:'global',settings_revision:globalRevision,
    codex_sandbox:'read-only',codex_approval:'never'});
  assert.ok(global.globalDefaults.updatedMs>globalRevision);
  assert.equal(global.inheritsGlobalDefaults, false);
  const inherited = await read('poll_state', { ...auth, conversation_id: 'empty' });
  assert.equal(inherited.inheritsGlobalDefaults, true);
  assert.equal(inherited.settings.codexSandbox, 'read-only');
  assert.equal((await read('poll_state', auth)).inheritsGlobalDefaults, false);
  assert.ok((await call('save_settings',{...auth,scope:'global',settings_revision:globalRevision,
    codex_sandbox:'workspace-write'})).isError);
  assert.equal((await read('poll_state',auth)).settings.codexSandbox,'read-only');
  assert.ok((await call('poll_state',{...auth,cwd:join(data,'no-such-folder')})).isError);
  assert.ok((await call('list_dispatch_conversations', scope)).isError);
  const preview = await read('list_dispatch_conversations', auth);
  assert.deepEqual(preview.conversations.map(c => c.title).sort(), ['Title-chatA','Title-chatB']);
  assert.doesNotMatch(JSON.stringify(preview), /private-|ask-/);
  const clear = { ...auth, scope: 'all_dispatches', preview_fingerprint: preview.fingerprint };
  assert.ok((await call('clear_sessions', { ...clear, _ui_token: '' })).isError);
  assert.ok((await call('clear_sessions', { ...clear, conversation_id: 'chatB' })).isError);
  assert.ok((await call('clear_sessions', { ...clear, preview_fingerprint: undefined })).isError);
  assert.equal((await read('clear_sessions', clear)).deletedDispatches, 2);
  assert.equal((await read('list_dispatch_conversations', auth)).conversations.length, 0);

  // Reusing an ID must not attach an old panel or a late request to the new row.
  const oldInstance=current.tasks[0].instanceId;
  assert.ok(oldInstance);
  insert.run('job-chatA','chatA','codex','new turn','new title',cwd,cwd,1,1);
  const replacement=(await read('poll_state',auth)).tasks[0];
  assert.ok(replacement.instanceId && oldInstance !== replacement.instanceId);
  for (const name of ['continue_task','confirm_pending','stream_task','cancel_task','run_opencode_action','fork_session']) {
    const request=name==='continue_task'
      ? {parent_dispatch_id:'job-chatA',reply:'stale reply'}
      : {dispatch_id:'job-chatA',executor:'codex',action:'command',command_name:'review'};
    const result=await call(name,{...auth,...request,expected_instance_id:oldInstance});
    assert.ok(result.isError,name);
    assert.match(result.structuredContent.error,/替换/,name);
  }
  const actual=await read('stream_task',{...auth,dispatch_id:'job-chatA',expected_instance_id:replacement.instanceId});
  assert.equal(actual.status,'completed');
  assert.equal((await read('poll_state',auth)).tasks.length,1);
});
