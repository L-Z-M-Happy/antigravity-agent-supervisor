#!/usr/bin/env bash
set -euo pipefail
: "${HOME:?请先设置 HOME}"
command -v node >/dev/null || { echo "请先安装支持 node:sqlite 的 Node.js 22 或更高版本。" >&2; exit 1; }
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"

# No npm, source checkout, or CLI credentials are needed at install time.
exec node --input-type=module - "$SCRIPT_DIR" <<'NODE'
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Script } from 'node:vm';
import { pathToFileURL } from 'node:url';

const source = process.argv[2];
const helper = path.join(source, 'scripts/install-runtime.mjs');
if (!fs.lstatSync(helper, {throwIfNoEntry:false})?.isFile() || fs.realpathSync(helper) !== helper) {
  console.error('安装脚本不完整，请重新下载并解压完整安装包。');
  process.exit(1);
}
const {name, runtime, switchRuntime, cleanRuntime} = await import(pathToFileURL(helper).href);
function directory(dir) {
  if (!fs.lstatSync(dir, { throwIfNoEntry: false })) fs.mkdirSync(dir, { mode: 0o700 });
  if (!fs.lstatSync(dir).isDirectory()) throw Error('目标必须是普通目录，已停止安装 ' + dir);
  return dir;
}

function stagePlugin(stage) {
  const files = new Map();
  for (const entry of runtime) {
    const src = path.join(source, entry);
    const file = path.join(stage, entry);
    if (!fs.lstatSync(src).isFile() || fs.realpathSync(src) !== src || !fs.statSync(src).size) {
      throw Error('安装文件缺失、为空或是链接 ' + entry);
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const contents = fs.readFileSync(src);
    files.set(entry, contents);
    fs.writeFileSync(file, contents, {flag:'wx', mode:0o600});
  }
  const read = entry => fs.readFileSync(path.join(stage, entry), 'utf8');
  const manifest = JSON.parse(read('plugin.json'));
  const pkg = JSON.parse(read('package.json'));
  for (const entry of ['hooks.json', 'mcp_config.json', 'sidecars/notifier/sidecar.json']) JSON.parse(read(entry));
  const version = manifest.version;
  const banner = '/* agent-supervisor v' + version + ' */';
  const html = read('ui/app.html');
  const script = html.match(/<script>([\s\S]+)<\/script>/i)?.[1];
  if (manifest.name !== name || pkg.name !== name || typeof version !== 'string' || !version || version !== pkg.version ||
      !read('dist/server.mjs').startsWith(banner) || !read('dist/notifier.mjs').startsWith(banner) ||
      !html.includes('<meta name="agent-supervisor-version" content="' + version + '">') ||
      !script?.includes(JSON.stringify(version))) {
    throw Error('安装包版本不一致或面板不完整，请重新下载完整发行包或重新构建。');
  }
  new Script(script, { filename:'ui/app.html' });
  for (const entry of ['dist/server.mjs', 'dist/notifier.mjs', 'scripts/hook.mjs']) {
    execFileSync(process.execPath, ['--check', path.join(stage, entry)], { stdio:'pipe' });
  }
  return {version, files};
}

async function install() {
  try {
    if (Number(process.versions.node.split('.')[0]) < 22) throw Error();
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(':memory:');
    try { db.prepare('SELECT 1').iterate().next(); } finally { db.close(); }
  } catch {
    throw Error('需要支持 node:sqlite 和 StatementSync.iterate 的 Node.js 22 或更高版本。');
  }
  fs.mkdirSync(process.env.HOME, { recursive:true, mode:0o700 });
  const home = fs.realpathSync(process.env.HOME);
  const gemini = directory(path.join(home, '.gemini'));
  const config = directory(path.join(gemini, 'config'));
  const target = path.join(directory(path.join(config, 'plugins')), name);
  const existing = fs.lstatSync(target, { throwIfNoEntry:false });
  if (existing && !existing.isDirectory()) throw Error('安装目录是链接或文件，请先核对 ' + target);
  if (existing && ['.git', 'install.sh', 'src'].some(entry => fs.lstatSync(path.join(target,entry), {throwIfNoEntry:false}))) {
    throw Error('安装目录包含源码，请先移出并保留源码目录。');
  }
  if (source === target || source.startsWith(target + path.sep)) throw Error('请从插件安装目录之外运行安装脚本。');
  for (const data of [process.env.PLUGIN_DATA, process.env.AGENT_SUPERVISOR_DATA_DIR]) {
    if (!data) continue;
    const dir = fs.existsSync(data) ? fs.realpathSync(data) : path.resolve(data);
    if (dir === target || dir.startsWith(target + path.sep)) throw Error('插件数据位于安装目录中，请先单独备份并迁移数据。');
  }

  // A sibling of plugins on the same filesystem keeps staged and previous
  // copies out of discovery. Rename never follows old node_modules or symlinks.
  const backups = directory(path.join(config, 'plugin-backups'));
  const parent = directory(path.join(backups, name));
  const folder = fs.mkdtempSync(path.join(parent, new Date().toISOString().replace(/:/g, '-') + '-'));
  const stage = directory(path.join(folder, 'staged'));
  const backup = path.join(folder, 'previous');
  const staged = fs.lstatSync(stage);
  try {
    const {version, files} = stagePlugin(stage);
    const warning = switchRuntime(target, stage, backup, existing, staged, files);
    console.log('已安装 Agent监管器 v' + version + ' 到 ' + target);
    if (warning) console.log(warning);
    console.log('请在 Antigravity 中启用或重载插件和完成通知 Sidecar，再重新打开面板。');
  } finally {
    cleanRuntime(stage, staged);
    try { fs.rmdirSync(folder); } catch { /* A retained backup or staging files. */ }
  }
}

install().catch(err => {
  console.error('安装失败，' + err.message);
  process.exitCode = 1;
});
NODE
