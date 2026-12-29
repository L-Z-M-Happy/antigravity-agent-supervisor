import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const root = fs.mkdtempSync(path.join(tmpdir(), 'supervisor-stream-test-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const outfile = path.join(root, 'test.mjs');
await build({
  stdin: {
    resolveDir: fileURLToPath(new URL('../src/', import.meta.url)),
    contents: "export * from './plan-utils.ts'; export * from './scratch.ts';",
  },
  bundle: true, platform: 'node', format: 'esm', target: 'node22', outfile,
});
const { buildDispatchedPrompt, stripSupervisorPromptPrefix, createPlanTracker, createScratch, removeScratch } = await import(pathToFileURL(outfile));

test('streamed plans coalesce a burst and flush the newest checklist, not fenced examples', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(performance, 'now', () => 0);
  const events = [];
  const plans = createPlanTracker(steps => events.push(steps));
  const prefix = '~~~\n- [ ] example\n- [ ] ignore\n~~~\n';
  plans.text(prefix);
  for (let i = 0; i < 2000; i++) plans.text(prefix + '- [x] read\n- [~] edit ' + i);
  assert.deepEqual(events, []);
  t.mock.timers.tick(250);
  assert.deepEqual(events, [[{ step:'read', status:'completed' }, { step:'edit 1999', status:'in_progress' }]]);
  plans.text('- [x] build\n- [ ] verify', 'next');
  plans.flush();
  assert.equal(events.at(-1)[1].step, 'verify');
  t.mock.timers.runAll();
  assert.equal(events.length, 2);
});

test('pending text flushes at item boundaries, and native plans cancel delayed text scans', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(performance, 'now', () => 0);
  const events = [];
  const plans = createPlanTracker((steps, explanation) => events.push({ steps, explanation }));
  plans.text('draft', 'a');
  plans.text('- [x] read\n- [ ] check', 'a');
  plans.text('第 2 步已完成', 'b', true);
  assert.deepEqual(events.map(e => e.steps[1].status), ['pending', 'completed']);
  plans.text('- [~] obsolete\n- [ ] obsolete', 'c');
  const native = [{step:'native',status:'in_progress'}];
  plans.plan(native, true, 'CLI');
  plans.plan(native, true, 'CLI');
  plans.text('- [ ] should\n- [ ] ignore', 'd', true);
  t.mock.timers.runAll();
  plans.flush();
  assert.equal(events.length, 3);
  assert.deepEqual(events[2], {steps:native, explanation:'CLI'});
});

for (const prefix of ['upload-', 'agent-supervisor-diff-']) {
  test(prefix + ' recovery retries a recent orphan and revalidates ownership on each scan', t => {
    const parent = fs.mkdtempSync(path.join(root, 'scratch-'));
    const dead = execFileSync(process.execPath, ['-p','process.pid'], {encoding:'utf8'}).trim();
    const now = Math.floor(Date.now() / 1000) * 1000;
    const make = (pid, suffix) => {
      const name = prefix + pid + '-' + suffix;
      const dir = path.join(parent, name);
      fs.mkdirSync(dir);
      const marker = path.join(dir,'.agent-supervisor-owner');
      fs.writeFileSync(marker, name);
      fs.utimesSync(marker, now / 1000, now / 1000);
      return { dir, marker };
    };
    const orphan = make(dead, 'orphan');
    const changed = make(dead, 'change');
    const live = make(process.pid, 'active');
    t.mock.timers.enable({ apis:['setTimeout','Date'], now });
    const scan = () => removeScratch(createScratch(parent, prefix));
    scan();
    assert.ok(fs.existsSync(orphan.dir));
    fs.writeFileSync(changed.marker, 'no longer ours');
    for (let i=0; i<14; i++) t.mock.timers.tick(60_000);
    assert.ok(fs.existsSync(orphan.dir), 'grace period');
    t.mock.timers.tick(60_000);
    assert.ok(!fs.existsSync(orphan.dir), 'a restart should not be necessary');
    assert.ok(fs.existsSync(changed.dir));
    assert.ok(fs.existsSync(live.dir));
    const late = make(dead, 'arrive');
    scan();
    assert.ok(fs.existsSync(late.dir), 'rate limit');
    t.mock.timers.tick(60_000);
    scan();
    assert.ok(!fs.existsSync(late.dir));
  });
}

test('progress goes to native planning tools without asking for repeated chat checklists',()=>{
  for(const executor of ['codex','opencode']){
    const prompt='实现新的目录检查，完成后列出测试结果。';
    const message=buildDispatchedPrompt({executor,prompt,mode:'write'});
    assert.match(message,executor==='codex'?/update_plan/:/todowrite/);
    assert.doesNotMatch(message,/\[~\]|\[x\]|每步完成时.*输出/);
    assert.equal(stripSupervisorPromptPrefix(message),prompt);
    assert.equal(buildDispatchedPrompt({executor,prompt:'你好',mode:'write'}),'你好');
  }
});
