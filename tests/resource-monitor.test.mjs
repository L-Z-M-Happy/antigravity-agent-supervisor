import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { buildSync } from 'esbuild';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

function temporary(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'supervisor-resources-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function connect(dir) {
  const client = new Client({ name: 'resource-test', version: '1' });
  const transport = new StdioClientTransport({
    command:process.execPath, args:[fileURLToPath(new URL('../dist/server.mjs', import.meta.url))],
    cwd:dir, env:{ HOME:dir, USERPROFILE:dir, PATH:dir, AGENT_SUPERVISOR_DISABLE_AUTO_CHECK:'1', AGENT_SUPERVISOR_DATA_DIR:dir,
      CODEX_HOME:dir, XDG_DATA_HOME:dir, AGENT_SUPERVISOR_CONVERSATION_DB:path.join(dir, 'empty.db'),
      AGENT_SUPERVISOR_CODEX_PATH:process.execPath, AGENT_SUPERVISOR_OPENCODE_PATH:process.execPath },
  });
  await client.connect(transport);
  const token = (await client.callTool({ name:'ui_handshake', arguments:{} })).structuredContent.uiToken;
  const call = (name,args) => client.callTool({ name, arguments: { _ui_token:token, ...args } });
  const read = async (name,args) => {
    const res = await call(name,args);
    assert.ok(!res.isError,JSON.stringify(res.content));
    return res.structuredContent;
  };
  return { client,call,read };
}

test('real MCP monitor is app-only, does not spawn an executor and persists the global mode', async t => {
  const dir = temporary(t);
  const {client,call,read} = await connect(dir);
  try {
    const { tools } = await client.listTools();
    for (const name of ['resource_monitor','stage_attachment']) {
      assert.deepEqual(tools.find(x => x.name === name)._meta.ui.visibility,['app']);
    }
    const monitor = (action = 'status', mode) => read('resource_monitor', { action,mode });
    const first = await monitor();
    assert.equal(first.mode,'balanced');
    assert.equal(first.inspectIdleMs,15_000);
    assert.equal(first.workIdleMs,60_000);
    assert.deepEqual(first.processes.map(p=>p.role),['server']);
    assert.ok(first.totalBytes > 0);
    assert.equal(first.totalBytes,first.processes[0].bytes);
    assert.ok((await call('resource_monitor',{action:'release_idle',_ui_token:'wrong'})).isError);
    assert.ok((await call('resource_monitor',{action:'set_mode'})).isError);
    assert.equal((await monitor('set_mode','performance')).workIdleMs,300_000);
    assert.equal((await monitor('set_mode','eco')).workIdleMs,15_000);
    assert.equal((await monitor('release_idle')).processes.length,1);
  } finally { await client.close(); }
  const second = await connect(dir);
  try {
    assert.equal((await second.read('resource_monitor',{action:'status'})).mode,'eco');
  } finally { await second.client.close(); }
});

test('chunk IDs are private to the calling panel scope and materialize as independent attachments', async t => {
  const dir = temporary(t);
  const cwd = path.join(dir,'project');
  fs.mkdirSync(cwd);
  // Cache availability so the test job is pending executor choice; no native tasks run.
  for (const executor of ['codex','opencode']) {
    fs.writeFileSync(path.join(dir, executor + '-inspect-cache.json'),JSON.stringify({
      directory:cwd,status:{available:true},models:[],quota:{updatedMs:Date.now()},fetchedAtMs:Date.now(),
    }));
  }
  const { client,call,read } = await connect(dir);
  const scope = { conversation_id:'chatA',cwd };
  const input = Buffer.alloc(512*1024,0x51);
  const start = { ...scope,action:'append',name:'test.txt',data:input.toString('base64'),offset:0 };
  try {
    assert.ok((await call('stage_attachment',{...start,_ui_token:''})).isError);
    const first=await read('stage_attachment',start);
    assert.equal(first.offset,input.length);
    const attachment = { name:start.name,upload_id:first.uploadId };
    const job={ ...scope,dispatch_id:'fixture',attachments:[attachment] };
    assert.ok((await call('open_supervisor',job)).isError);
    const finish={ ...start,upload_id:first.uploadId,data:'IQ==',offset:first.offset,final:true };
    for(const invalid of [{offset:1},{cwd:dir},{conversation_id:'chatB'},{name:'other'}]) {
      assert.ok((await call('stage_attachment',{...finish,...invalid})).isError);
    }
    assert.equal((await read('stage_attachment',finish)).complete,true);
    assert.ok((await call('open_supervisor',{...job,_ui_token:''})).isError);
    assert.ok((await call('open_supervisor',{...job,conversation_id:'chatB'})).isError);
    assert.equal((await read('open_supervisor',job)).receipt.status,'pending');
    await read('stage_attachment',{...scope,action:'discard',upload_id:first.uploadId});
    assert.ok(!fs.readdirSync(dir).some(s=>s.startsWith('upload-')));
    const root=path.join(dir,'attachments');
    const target=path.join(root,fs.readdirSync(root)[0],'initial','1-test.txt');
    assert.deepEqual(fs.readFileSync(target),Buffer.concat([input,Buffer.from('!')]));
    await read('stage_attachment', start);
  } finally { await client.close(); }
  assert.ok(!fs.readdirSync(dir).some(s=>s.startsWith('upload-')));
});

test('registry bounds command output, removes failed spawns, and protects unrelated processes', async t => {
  const dir = temporary(t);
  const bundle = path.join(dir,'manager.mjs');
  buildSync({entryPoints:[fileURLToPath(new URL('../src/process-manager.ts',import.meta.url))],
    outfile:bundle,format:'esm',platform:'node',bundle:true,target:'node22'});
  const {ProcessManager}=await import(pathToFileURL(bundle));
  const manager = new ProcessManager('codex');
  const separate = spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{cwd:dir});
  const closed = once(separate,'close');
  try {
    await manager.stop(separate,0,0);
    for(let i=0;i<3;i++) await assert.rejects(manager.execFile(path.join(dir,'missing'),[],{timeout:300},'version'));
    await assert.rejects(manager.execFile(process.execPath,['-e','process.stdout.write("x".repeat(5000))'],
      {timeout:3000,maxBuffer:100},'version'),/超出/);
    await manager.shutdownAndWait(30);
    await sleep(25);
    assert.equal(separate.exitCode,null);
    assert.equal(separate.signalCode,null);
    assert.deepEqual(manager.list(),[]);
  } finally {
    separate.kill('SIGTERM');
    await closed;
    await manager.shutdownAndWait(0);
  }
});
