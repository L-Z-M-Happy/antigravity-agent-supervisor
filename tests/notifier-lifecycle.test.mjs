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
