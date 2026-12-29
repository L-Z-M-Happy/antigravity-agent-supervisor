import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runtime } from '../scripts/install-runtime.mjs';

const script = fileURLToPath(new URL('../scripts/package-release.mjs', import.meta.url));
const attributes = fs.readFileSync(new URL('../.gitattributes', import.meta.url), 'utf8');
const prefix = 'antigravity-agent-supervisor/';
const archive = prefix.slice(0, -1) + '.tar.gz';
const files = ['install.sh', 'scripts/install-runtime.mjs', ...runtime, 'README.md', 'src/server.ts'];
const local = ['AGENTS.md', 'agents.md', '.agents.md.swp', 'AGENTS.md~', '.planning/sample/task_plan.md',
  '.opencode/goals/state.json', '.codex/config.toml', 'src/.opencode/session', 'example/nested/.codex/state'];

// Construct a disposable tree directly, without staging developer-only files.
function fixture(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'release-check-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const env = { HOME: cwd, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1' };
  const run = (cmd, args, input) => execFileSync(cmd, args, { cwd, env, input, encoding: 'utf8', stdio:'pipe' }).trim();
  run('git', ['init', '-q']);
  const blob = value => run('git', ['hash-object', '-w', '--stdin'], value);
  const content = blob('test');
  function tree(paths, attrs) {
    const root = {};
    for (const file of paths) {
      const parts = file.split('/');
      const name = parts.pop();
      const dir = parts.reduce((dir, part) => dir[part] ??= {}, root);
      dir[name] = content;
    }
    if (attrs) root['.gitattributes'] = blob(attrs);
    const write = dir => run('git', ['mktree'], Object.entries(dir).map(([name, child]) =>
      (typeof child === 'string' ? '100644 blob ' + child : '040000 tree ' + write(child)) + '\t' + name + '\n').join(''));
    return write(root);
  }
  const pack = id => run(process.execPath, [script, 'out', id]);
  return { cwd, tree, pack, run };
}

test('source archives and release packaging exclude executor state at every depth and keep plugin rules', t => {
  const { cwd, tree, pack, run } = fixture(t);
  const tracked = [...files, ...local];
  run('git', ['archive', '--output=source.tar', tree(tracked, attributes)]);
  const source = run('tar', ['-tf','source.tar']).split('\n').filter(p => !p.endsWith('/'));
  assert.deepEqual(source.sort(), [...files, '.gitattributes'].sort());
  // The package guard also works for a tree predating the export rules.
  pack(tree(tracked));
  const entries = run('tar', ['-tzf', 'out/' + archive]).split('\n');
  assert.deepEqual(entries.filter(p => !p.endsWith('/')).sort(), files.map(p => prefix + p).sort());
  assert.ok(entries.every(p => !/\/\.(opencode|codex|planning)\//.test(p)));
  execFileSync('sha256sum', ['--check', 'SHA256SUMS'], { cwd: path.join(cwd, 'out') });
});

test('missing runtime files or unexpected archive exclusions stop packaging before output', t => {
  const { cwd, tree, pack } = fixture(t);
  assert.throws(() => pack(tree(files.filter(file => file !== 'rules/AGENTS.md'))), /缺少安装文件/);
  assert.throws(() => pack(tree(files, 'README.md export-ignore\n')), /归档与发布清单不一致/);
  assert.ok(!fs.existsSync(path.join(cwd,'out')));
});
