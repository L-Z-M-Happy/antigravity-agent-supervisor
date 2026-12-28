import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url))).version;

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'supervisor-startup-'));
  const filename = join(dir, 'supervisor.sqlite');
  const children = [];
  const start = role => {
    const entry = fileURLToPath(new URL('../dist/' + role + '.mjs', import.meta.url));
    const child = spawn(process.execPath, [entry], {
      cwd:dir, env:{HOME:dir, USERPROFILE:dir, PATH:dir, NODE_NO_WARNINGS:'1',
        AGENT_SUPERVISOR_DATA_DIR:dir, AGENT_SUPERVISOR_CONVERSATION_DB:join(dir,'missing.db'),
        AGENT_SUPERVISOR_DISABLE_AUTO_CHECK:'1'},
    });
    const proc = {child, role, done:once(child,'close'), out:'', err:''};
    children.push(proc);
    child.stdout.setEncoding('utf8').on('data', text=>{proc.out+=text;});
    child.stderr.setEncoding('utf8').on('data', text=>{proc.err+=text;});
    if (role==='server') child.stdin.write(JSON.stringify({
      jsonrpc:'2.0', id:1, method:'initialize',
      params:{protocolVersion:'2025-06-18', capabilities:{}, clientInfo:{name:'startup-test', version:'1'}},
    })+'\n');
    return proc;
  };
  async function stop(proc) {
    if (proc.child.exitCode===null && proc.child.signalCode===null) proc.child.kill('SIGTERM');
    return proc.done;
  }
  t.after(async () => {
    await Promise.all(children.map(stop));
    rmSync(dir,{recursive:true,force:true});
  });
  const open = () => new DatabaseSync(filename);
  async function ready(group) {
    // Do not open the database from the parent until MCP has initialized:
    // fresh-start tests must let the child processes race to create it.
    let db;
    try {
      for(let i=0;i<600;i++){
        for(const p of group) assert.equal(p.child.exitCode,null,p.err);
        if(group.filter(p=>p.role==='server').every(p=>p.out.includes('\n'))){
          db??=open();
          db.exec('PRAGMA busy_timeout=1000');
          const registrations=db.prepare('SELECT pid FROM notifier_instances').all().map(r=>r.pid);
          if(group.filter(p=>p.role==='notifier').every(p=>registrations.includes(p.child.pid))){
            for(const p of group.filter(p=>p.role==='server')){
              const result=JSON.parse(p.out.split('\n')[0]);
              assert.equal(result.id,1);
              assert.equal(result.result.serverInfo.version,version);
            }
            assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode,'wal');
            assert.equal(db.prepare('PRAGMA quick_check').get().quick_check,'ok');
            assert.equal(db.prepare('SELECT COUNT(*) AS n FROM global_defaults').get().n,1);
            assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
            return;
          }
        }
        await delay(20);
      }
      assert.fail('Services did not become ready: '+group.map(p=>p.err.slice(-250)).join('\n'));
    } finally { db?.close(); }
  }
  return {start,open,ready,stop,filename};
}

test('two fresh MCPs and two notifiers share schema and survive concurrent restart', {timeout:35000}, async t=>{
  const {start,open,ready,stop}=fixture(t);
  for(let round=0;round<2;round++){
    const group=['server','server','notifier','notifier'].map(start);
    await ready(group);
    for(const p of group)assert.deepEqual(await stop(p),[0,null],p.err);
    const db=open();
    try {
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM notifier_instances').get().n,0);
      if(!round){
        db.exec("INSERT INTO chat_settings VALUES('saved','{}',123)");
        db.exec("INSERT INTO dispatches (dispatch_id,conversation_id,executor,status,prompt,title,source_cwd,workdir,created_ms,updated_ms) VALUES ('keep','saved','codex','completed','demo','demo','','',1,1)");
        // Simulate a pre-upgrade installation. Both processes must observe
        // one migration without resetting preferences or rewriting history.
        db.exec('ALTER TABLE notifications DROP COLUMN lease_token');
      }else{
        assert.ok(db.prepare('PRAGMA table_info(notifications)').all().some(c=>c.name==='lease_token'));
        assert.equal(db.prepare("SELECT updated_ms FROM chat_settings WHERE conversation_id='saved'").get().updated_ms,123);
        assert.equal(db.prepare("SELECT status FROM dispatches WHERE dispatch_id='keep'").get().status,'completed');
      }
    }finally{db.close();}
  }
});

for(const journal of ['DELETE','WAL']){
  test('both services retry during temporary contention in '+journal+' mode', {timeout:20000},async t=>{
    const {start,open,ready}=fixture(t);
    const holder=open();
    let group;
    try{
      holder.exec('PRAGMA journal_mode='+journal+'; BEGIN IMMEDIATE');
      group=[start('server'),start('notifier')];
      await delay(700);
      for(const p of group){
        assert.equal(p.child.exitCode,null,p.err);
        assert.equal(p.out,'');
      }
    }finally{holder.exec('ROLLBACK');holder.close();}
    await ready(group);
  });
}

test('persistent contention exits with a concise diagnostic and a later start works', {timeout:24000},async t=>{
  const {start,open,ready}=fixture(t);
  const db=open();
  try{
    db.exec('BEGIN IMMEDIATE');
    const started=performance.now();
    const group=[start('server'),start('notifier')];
    for(const p of group){
      assert.deepEqual(await p.done,[1,null]);
      assert.equal(p.out,'');
      assert.match(p.err,/数据库仍被占用/);
      assert.match(p.err,/请勿删除数据库/);
      assert.doesNotMatch(p.err,/file:\/\/|\.mjs:|\n\s+at /);
      assert.ok(p.err.length<240);
    }
    assert.ok(performance.now()-started>=4500);
  }finally{db.exec('ROLLBACK');db.close();}
  await ready([start('server'),start('notifier')]);
});

test('invalid database is left intact, non-lock errors have separate diagnostics', {timeout:12000},async t=>{
  const {start,filename}=fixture(t);
  const bytes=Buffer.from('not a database; do not erase this fixture'.repeat(100));
  writeFileSync(filename,bytes);
  const p=start('server');
  assert.deepEqual(await p.done,[1,null]);
  assert.match(p.err,/SQLite 26/);
  assert.doesNotMatch(p.err,/仍被占用|file:\/\/|fixture/);
  assert.deepEqual(readFileSync(filename),bytes);
});

test('failure while preparing task groups rolls back all startup schema changes', {timeout:12000},async t=>{
  const {start,open}=fixture(t);
  const old=open();
  old.exec("CREATE TABLE task_batches (legacy TEXT); INSERT INTO task_batches VALUES ('keep')");
  old.close();
  const p=start('server');
  assert.deepEqual(await p.done,[1,null]);
  assert.match(p.err,/无法初始化监管器数据库/);
  const db=open();
  try{
    assert.deepEqual(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r=>r.name),['task_batches']);
    assert.equal(db.prepare('SELECT legacy FROM task_batches').get().legacy,'keep');
  }finally{db.close();}
});
