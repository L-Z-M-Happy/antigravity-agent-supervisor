import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const temp = mkdtempSync(join(tmpdir(), 'supervisor-notifier-'));
after(() => rmSync(temp, { recursive: true, force: true }));
await build({
  entryPoints: ['store', 'notifier'].map(name => fileURLToPath(new URL('../src/' + name + '.ts', import.meta.url))),
  platform: 'node', target: 'node22', bundle: true, format: 'esm', outdir: temp,
  outExtension: { '.js': '.mjs' },
});
const { SupervisorStore } = await import(pathToFileURL(join(temp, 'store.mjs')));

for (const hung of [true, false]) {
  test(hung ? 'notifier shutdown reaps a hung agentapi and keeps an unacknowledged delivery pending'
            : 'notifier shutdown lets an in-flight acknowledgement commit before closing SQLite',
    { skip: process.platform === 'win32', timeout: 15000 }, async t => {
      const dir = mkdtempSync(join(temp, 'case-'));
      const bin = join(dir, '.gemini', 'antigravity', 'bin');
      mkdirSync(bin, { recursive: true });
      const pidFile = join(dir, 'child.pid');
      writeFileSync(join(bin, 'agentapi'), '#!' + process.execPath + '\n' + String.raw`
        const fs = require('node:fs');
        process.on('SIGTERM', () => {});
        if (process.argv[2] !== 'send-message' || process.argv[3] !== 'temporary-chat') process.exit(1);
        fs.writeFileSync(process.env.PID_FILE, String(process.pid));
        if (process.env.HUNG === 'yes') setTimeout(() => process.exit(2), 12000);
        else setTimeout(() => console.log(JSON.stringify({
          response: { sendMessage: { recipientId: 'temporary-chat' } },
        })), 250);
      `, { mode: 0o700 });
      const store = new SupervisorStore(dir);
      store.enqueueNotification({
        id:'dummy', conversationId:'temporary-chat', dispatchId:'dummy',
        kind:'completed', message:'fixture data should not be logged',
      });
      const side = spawn(process.execPath, [join(temp, 'notifier.mjs')], {
        cwd: dir, env: {
          HOME:dir, USERPROFILE:dir, PATH:bin, PID_FILE:pidFile, HUNG:hung ? 'yes' : 'no',
          AGENT_SUPERVISOR_DATA_DIR:dir, AGENT_SUPERVISOR_CONVERSATION_DB:join(dir, 'missing.db'),
        },
        stdio:['ignore', 'ignore', 'pipe'],
      });
      let errors = '';
      side.stderr.on('data', chunk => { errors += chunk; });
      const closed = once(side, 'close');
      t.after(async () => {
        if (side.exitCode === null && side.signalCode === null) side.kill('SIGTERM');
        await closed;
        store.close();
      });
      for (let i = 0; i < 400 && !existsSync(pidFile); i++) await delay(20);
      assert.ok(existsSync(pidFile), errors);
      const pid = Number(readFileSync(pidFile, 'utf8'));
      assert.ok(pid > 1);
      assert.ok(side.kill('SIGTERM'));
      assert.deepEqual(await closed, [0, null], errors);
      assert.throws(() => process.kill(pid, 0), { code:'ESRCH' });
      assert.equal(store.getActiveNotifierListener(), null);
      assert.doesNotMatch(errors, /fixture data/);
      const pending = store.listPendingNotifications();
      assert.equal(pending.length, hung ? 1 : 0);
      if (hung) {
        assert.equal(pending[0].retryCount, 0);
        assert.ok(pending[0].attemptedMs > 0);
      }
    });
}

test('a surviving notifier takes back registration and receives a new UDP wakeup after reload', {
  timeout:18000, skip:process.platform==='win32',
},async t=>{
  const dir=mkdtempSync(join(temp,'failover-'));
  const bin=join(dir,'.gemini','antigravity','bin');
  mkdirSync(bin,{recursive:true});
  const sent=join(dir,'delivered');
  writeFileSync(join(bin,'agentapi'),'#!'+process.execPath+'\n'+`
    require('node:fs').appendFileSync(process.env.SENT, 'sent\\n');
    console.log(JSON.stringify({response:{sendMessage:{recipientId:'test-chat'}}}));
  `,{mode:0o700});
  const store=new SupervisorStore(dir);
  const children=[];
  const start=async()=>{
    const p=spawn(process.execPath,[join(temp,'notifier.mjs')],{cwd:dir,
      env:{HOME:dir,USERPROFILE:dir,PATH:bin,SENT:sent,AGENT_SUPERVISOR_DATA_DIR:dir,
        AGENT_SUPERVISOR_CONVERSATION_DB:join(dir,'missing.db')},stdio:'ignore'});
    p.done=once(p,'close');
    children.push(p);
    for(let i=0;i<250 && store.getActiveNotifierListener()?.pid!==p.pid;i++) await delay(20);
    assert.equal(store.getActiveNotifierListener().pid,p.pid);
    return p;
  };
  t.after(async()=>{
    for(const p of children) { if(p.exitCode===null&&p.signalCode===null)p.kill('SIGTERM'); await p.done; }
    store.close();
  });
  const a=await start();
  const b=await start();
  b.kill('SIGTERM');
  await b.done;
  const listener=store.getActiveNotifierListener();
  assert.equal(listener?.pid,a.pid);
  store.enqueueNotification({id:'test',conversationId:'test-chat',dispatchId:'demo',kind:'completed',message:'fixture'});
  const udp=(await import('node:dgram')).createSocket('udp4');
  udp.send('wake',listener.port,'127.0.0.1',()=>udp.close());
  for(let i=0;i<250 && store.listPendingNotifications().length;i++)await delay(20);
  assert.deepEqual(store.listPendingNotifications(),[]);
  assert.equal(readFileSync(sent,'utf8'),'sent\n');
});
