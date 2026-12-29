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

test('a surviving notifier takes back registration and delivers only the latest batch after a UDP wakeup', {
  timeout:18000, skip:process.platform==='win32',
},async t=>{
  const dir=mkdtempSync(join(temp,'failover-'));
  const bin=join(dir,'.gemini','antigravity','bin');
  mkdirSync(bin,{recursive:true});
  const sent=join(dir,'delivered');
  writeFileSync(join(bin,'agentapi'),'#!'+process.execPath+'\n'+`
    require('node:fs').appendFileSync(process.env.SENT, process.argv[4]+'\\n');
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
  const group={batchId:'review',conversationId:'test-chat',instances:['first','second']};
  store.withWriteLock(()=>{
    store.enqueueBatchNotification({...group,revision:1,kind:'failed',message:'stale'});
    store.withdrawBatchNotification(group.batchId,1);
    store.enqueueBatchNotification({...group,revision:2,kind:'completed',message:'fresh'});
  });
  const udp=(await import('node:dgram')).createSocket('udp4');
  udp.send('wake',listener.port,'127.0.0.1',()=>udp.close());
  for(let i=0;i<250 && store.listPendingNotifications().length;i++)await delay(20);
  assert.deepEqual(store.listPendingNotifications(),[]);
  assert.equal(readFileSync(sent,'utf8'),'fresh\n');
});

test('an in-flight retry stays leased across notifier handoff and only the latest sender can acknowledge it', t => {
  const dir = mkdtempSync(join(temp, 'retry-lease-'));
  const a = new SupervisorStore(dir);
  const b = new SupervisorStore(dir);
  t.after(() => { a.close(); b.close(); });
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  a.enqueueNotification({id:'retry',conversationId:'example',dispatchId:'work',kind:'completed',message:'ok'});
  const { deliveryId } = a.listPendingNotifications()[0];
  const first = a.claimNotification('retry',0,deliveryId);
  assert.ok(first);
  a.markNotificationRetryFailed('retry','network busy',10,first);
  now += 11000;
  const second = a.claimNotification('retry',b.listPendingNotifications()[0].attemptedMs,deliveryId);
  assert.ok(second);
  const pending = b.listPendingNotifications()[0];
  now += 15000;
  assert.equal(b.claimNotification('retry',pending.attemptedMs,deliveryId),null);
  now = pending.leaseUntilMs + 1;
  const third = b.claimNotification('retry',pending.attemptedMs,deliveryId);
  assert.ok(third);
  assert.equal(a.markNotificationDelivered('retry',second),false);
  a.markNotificationRetryFailed('retry','late error',1,second);
  assert.equal(b.listPendingNotifications()[0].retryCount,1);
  assert.equal(b.markNotificationDelivered('retry',third),true);
  assert.equal(a.listPendingNotifications().length,0);
});

test('delivery acknowledgement during a write transaction in another MCP connection', {timeout:35000}, async t=>{
 const dir=mkdtempSync(join(temp,'case-'));
 const bin=join(dir,'.gemini','antigravity','bin');
 mkdirSync(bin,{recursive:true});
 const sent=join(dir,'sent.txt');
 writeFileSync(join(bin,'agentapi'),'#!'+process.execPath+'\n'+String.raw`
   const fs=require('node:fs');
   fs.appendFileSync(process.env.SENT, Date.now()+' request '+process.pid+'\n');
   const tick=setInterval(()=>{
     if(!fs.existsSync('ACK'))return;
     clearInterval(tick);
     fs.appendFileSync(process.env.SENT, Date.now()+' acknowledged '+process.pid+'\n');
     console.log(JSON.stringify({response:{sendMessage:{recipientId:'test-chat'}}}));
   },10);
 `,{mode:0o700});
 const store=new SupervisorStore(dir);
 const report=()=>store.db.prepare('select status,last_error,retry_count,attempted_ms,lease_until_ms from notifications').get();
 store.enqueueNotification({id:'test',dispatchId:'d',conversationId:'test-chat',kind:'completed',message:'fixture'});
 const p=spawn(process.execPath,[join(temp,'notifier.mjs')],{cwd:dir,
   env:{HOME:dir,USERPROFILE:dir,PATH:bin,SENT:sent,AGENT_SUPERVISOR_DATA_DIR:dir,AGENT_SUPERVISOR_CONVERSATION_DB:join(dir,'missing.db')},stdio:['ignore','ignore','pipe']});
 const done=once(p,'close');
 p.stderr.resume();
 t.after(async()=>{if(p.exitCode===null&&p.signalCode===null)p.kill('SIGTERM');await done;store.close()});
 for(let i=0;i<350 && !existsSync(sent);i++)await delay(20);
 assert.ok(existsSync(sent));
 assert.equal(report().status,'pending');
 store.db.exec('BEGIN IMMEDIATE');
 try{writeFileSync(join(dir,'ACK'),'yes');await delay(5800)}finally{store.db.exec('COMMIT');}
 await delay(300);

 for(let i=0;i<60 && report().status==='pending';i++)await delay(50);
 assert.equal(report().status,'delivered');
 assert.equal(report().retry_count,0);
 assert.equal(readFileSync(sent,'utf8').match(/acknowledged/g)?.length,1);
});

test('a stale queue listing cannot claim or cancel a replacement with the same key',t=>{
  const store=new SupervisorStore(mkdtempSync(join(temp,'notices-')));
  t.after(()=>store.close());
  const put=message=>store.enqueueNotification({id:'done:x:completed',dispatchId:'x',conversationId:message,kind:'completed',message});
  put('old');
  const [old]=store.listPendingNotifications();
  store.db.prepare('DELETE FROM notifications WHERE id=?').run(old.id);
  put('now');
  store.cancelNotification(old.id,old.deliveryId);
  assert.equal(store.claimNotification(old.id,0,old.deliveryId),null);
  const [fresh]=store.listPendingNotifications();
  assert.equal(fresh.message,'now');
  assert.ok(store.claimNotification(fresh.id,0,fresh.deliveryId));
});
