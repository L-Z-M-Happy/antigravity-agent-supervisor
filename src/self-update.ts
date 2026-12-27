import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { Script } from 'node:vm';
import { gunzip } from 'node:zlib';
import { promisify } from 'node:util';
import { compareVersions, validVersion } from './update-version.js';

const NAME = 'agent-supervisor';
const PREFIX = 'antigravity-agent-supervisor/';
const MiB = 1024 * 1024;
const unpack = promisify(gunzip);
// Match install.sh. Archive paths, modes and ownership are never used to write files.
const RUNTIME = [
  'plugin.json', 'package.json', 'hooks.json', 'mcp_config.json', 'LICENSE', 'assets/logo.svg',
  'dist/server.mjs', 'dist/notifier.mjs', 'ui/app.html', 'scripts/hook.mjs',
  'rules/AGENTS.md', 'skills/agent-supervisor/SKILL.md', 'sidecars/notifier/sidecar.json',
];

function octal(field: Buffer): number {
  const value = field.toString('latin1').replace(/[\0 ]+$/, '').trimStart();
  if (!/^[0-7]+$/.test(value)) throw new Error('安装包文件头不正确。');
  return parseInt(value, 8);
}

// The project's release is git archive --prefix=antigravity-agent-supervisor/
// or a regular ustar/GNU tar. No extended file names, links or special devices.
function readRuntime(tar: Buffer): Map<string, Buffer> {
  const bad = () => new Error('安装包格式不受支持，或包含异常路径、重复文件或链接。');
  const seen = new Set<string>();
  const selected = new Map<string, Buffer>();
  for (let pos = 0; pos + 512 <= tar.length;) {
    const header = tar.subarray(pos, pos + 512);
    if (header.every(byte => !byte)) {
      if (tar.length - pos < 1024 || tar.length % 512 || tar.subarray(pos).some(Boolean)) throw bad();
      if (selected.size !== RUNTIME.length) throw new Error('安装包缺少必要的运行文件。');
      return selected;
    }
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += (i >= 148 && i < 156) ? 32 : header[i];
    if (octal(header.subarray(148, 156)) !== sum || header.toString('latin1', 257, 262) !== 'ustar' ||
        header.subarray(157, 257).some(Boolean) || header.subarray(345, 500).some(Boolean)) throw bad();
    const type = header[156];
    const name = header.toString('latin1', 0, 100).replace(/\0+$/, '');
    const size = octal(header.subarray(124, 136));
    if (size > 16 * MiB || pos + 512 + size > tar.length) throw bad();
    const contents = tar.subarray(pos + 512, pos + 512 + size);
    const first = pos === 0;
    pos += 512 + Math.ceil(size / 512) * 512;
    // Git emits a leading global PAX header containing only the commit ID.
    if (first && type === 103 && name === 'pax_global_header' && size <= 100 &&
        /^(?:52 comment=[a-f0-9]{40}|76 comment=[a-f0-9]{64})\n$/.test(contents.toString('latin1'))) continue;
    const dir = type === 53;
    if (dir ? size !== 0 : type !== 0 && type !== 48) throw bad();
    if (!name.startsWith(PREFIX) || !/^[A-Za-z0-9_./-]+$/.test(name)) throw bad();
    const key = dir ? name.replace(/\/$/, '') : name;
    if (key.split('/').some(s => !s || s === '.' || s === '..') || seen.has(key) || seen.size >= 2048) throw bad();
    seen.add(key);
    const entry = name.slice(PREFIX.length);
    if (!RUNTIME.includes(entry)) continue;
    if (dir || !size || (entry.endsWith('.json') && size > 256 * 1024)) throw bad();
    selected.set(entry, contents);
  }
  throw bad();
}

function validateRuntime(files: Map<string, Buffer>, targetVersion: string): void {
  const decoder = new TextDecoder('utf8', { fatal: true });
  const read = (name: string) => decoder.decode(files.get(name)!);
  const json = (name: string) => JSON.parse(read(name));
  try {
    for (const file of ['plugin.json', 'package.json']) {
      const manifest = json(file);
      if (manifest.name !== NAME || manifest.version !== targetVersion) throw new Error();
    }
    const hub = json('mcp_config.json').mcpServers.hub;
    const sidecar = json('sidecars/notifier/sidecar.json');
    const hooks = json('hooks.json');
    if (hub.command !== 'node' || hub.args?.[0] !== '${PLUGIN_ROOT}/dist/server.mjs' ||
        sidecar.command !== 'node' || sidecar.args?.[0] !== '../../dist/notifier.mjs' ||
        !hooks['supervisor-context'] || !hooks['supervisor-conversation']) throw new Error();
    const banner = '/* agent-supervisor v' + targetVersion + ' */';
    const html = read('ui/app.html');
    const script = html.match(/<script>([\s\S]+)<\/script>/i)?.[1];
    if (!read('dist/server.mjs').startsWith(banner) || !read('dist/notifier.mjs').startsWith(banner) ||
        !html.includes('<meta name="agent-supervisor-version" content="' + targetVersion + '">') ||
        !script?.includes(JSON.stringify(targetVersion))) throw new Error();
    // Syntax checks only. Neither the installer nor the new code runs during staging.
    new Script(script);
    for (const file of ['dist/server.mjs', 'dist/notifier.mjs', 'scripts/hook.mjs']) {
      execFileSync(process.execPath, ['--input-type=module', '--check', '-'], {
        input: files.get(file), cwd: os.homedir(), env: {}, stdio: ['pipe','ignore','ignore'],
        timeout: 5000, windowsHide: true,
      });
    }
  } catch {
    throw new Error('安装包中的版本、配置或脚本校验失败，未替换插件。');
  }
}

function checkDirectory(dir: string, create = false): void {
  if (create && !fs.lstatSync(dir, { throwIfNoEntry: false })) fs.mkdirSync(dir, { mode: 0o700 });
  if (!fs.lstatSync(dir).isDirectory() || fs.realpathSync(dir) !== dir) throw new Error('插件安装或暂存路径异常。');
}

export function selfUpdateBlock(root: string, dataDir: string, currentVersion: string): string | undefined {
  try {
    const home = fs.realpathSync(os.homedir());
    const expected = path.join(home, '.gemini', 'config', 'plugins', NAME);
    if (root !== expected || fs.existsSync(path.join(root, '.git'))) return '仅支持更新标准目录内的已安装插件。';
    checkDirectory(root);
    for (const file of [dataDir, process.env.AGENT_SUPERVISOR_DATA_DIR, process.env.PLUGIN_DATA]) {
      if (!file) continue;
      const dir = fs.existsSync(file) ? fs.realpathSync(file) : path.resolve(file);
      if (dir === expected || dir.startsWith(expected + path.sep)) return '插件数据位于安装目录内，请先单独迁移数据。';
    }
    for (const file of ['plugin.json', 'package.json', 'dist/server.mjs']) {
      const p = path.join(root, file);
      const st = fs.lstatSync(p);
      if (!st.isFile() || fs.realpathSync(p) !== p) throw new Error();
      if (file.endsWith('.json')) {
        if (st.size > 256 * 1024) throw new Error();
        const current = JSON.parse(fs.readFileSync(p, 'utf8'));
        if (current.name !== NAME || current.version !== currentVersion) return '安装版本已变化，请重载监管器。';
      }
    }
    fs.accessSync(path.dirname(root), fs.constants.W_OK);
  } catch {
    return '无法验证插件安装目录或写入权限，请手动更新。';
  }
}

export async function installSelfUpdate(opts: {
  root: string; dataDir: string; currentVersion: string; targetVersion: string;
  archive: Buffer; sha256: string; progress: (message: string) => void;
}): Promise<void> {
  const { root, dataDir, currentVersion, targetVersion, archive, sha256, progress } = opts;
  const check = () => {
    const blocked = selfUpdateBlock(root, dataDir, currentVersion);
    if (blocked) throw new Error(blocked);
    return fs.statSync(root);
  };
  if (!validVersion(currentVersion) || !validVersion(targetVersion) ||
      compareVersions(targetVersion, currentVersion) <= 0) throw new Error('只能安装更高的监管器版本。');
  const initial = check();
  progress('正在核对安装包摘要和文件清单');
  if (!archive.length || archive.length > 16 * MiB || !/^[0-9a-f]{64}$/.test(sha256) ||
      createHash('sha256').update(archive).digest('hex') !== sha256) {
    throw new Error('安装包大小或 SHA-256 校验失败。');
  }
  const tar = await unpack(archive, { maxOutputLength: 64 * MiB }).catch(() => {
    throw new Error('安装包损坏或解压大小超过限制。');
  });
  const files = readRuntime(tar);
  progress('正在验证监管器版本、面板和程序语法');
  validateRuntime(files, targetVersion);
  const backups = path.join(path.dirname(path.dirname(root)), 'plugin-backups');
  checkDirectory(backups, true);
  const base = path.join(backups, NAME);
  checkDirectory(base, true);
  const transaction = fs.mkdtempSync(path.join(base, new Date().toISOString().replace(/:/g, '-') + '-'));
  const stage = path.join(transaction, 'staged');
  const previous = path.join(transaction, 'previous');
  let moved = false;
  try {
    fs.mkdirSync(stage, { mode: 0o700 });
    for (const entry of RUNTIME) {
      const dest = path.join(stage, entry);
      fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
      fs.writeFileSync(dest, files.get(entry)!, { flag: 'wx', mode: 0o600 });
    }
    progress('正在切换监管器，完成后请重新打开面板');
    const current = check();
    if (initial.ino !== current.ino || initial.dev !== current.dev) throw new Error('安装目录已变化，请重新检查。');
    checkDirectory(stage);
    for (const entry of RUNTIME) {
      const file = path.join(stage, entry);
      const st = fs.lstatSync(file);
      const expected = files.get(entry)!;
      if (!st.isFile() || st.size !== expected.length || fs.realpathSync(file) !== file ||
          !fs.readFileSync(file).equals(expected)) throw new Error('暂存的安装文件已变化，请重试。');
    }
    // Finish both renames in one synchronous step. Do not invoke an installer
    // supplied by the archive or modify the plugin data directory.
    fs.renameSync(root, previous);
    moved = true;
    try {
      fs.renameSync(stage, root);
    } catch {
      throw new Error('无法将暂存文件移入安装目录。原插件保留在 ' + previous);
    }
  } finally {
    if (!moved && fs.existsSync(transaction) && fs.realpathSync(transaction) === transaction) {
      fs.rmSync(transaction, { recursive: true, force: true });
    }
  }
}
