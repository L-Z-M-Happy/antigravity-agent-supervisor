// @ts-check
// Used directly by install.sh and bundled into the running MCP server.
// During an online update, no code from the downloaded archive is imported.
import fs from 'node:fs';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';

export const name = 'agent-supervisor';
export const runtime = [
  'plugin.json', 'package.json', 'hooks.json', 'mcp_config.json', 'LICENSE', 'assets/logo.svg',
  'dist/server.mjs', 'dist/notifier.mjs', 'ui/app.html', 'scripts/hook.mjs',
  'rules/AGENTS.md', 'skills/agent-supervisor/SKILL.md', 'sidecars/notifier/sidecar.json',
];

export class SelfUpdateError extends Error {}

/** @param {string} dir @param {fs.Stats} expected */
function sameDirectory(dir, expected) {
  const actual = fs.lstatSync(dir, { throwIfNoEntry: false });
  return !!actual?.isDirectory() && actual.ino === expected.ino && actual.dev === expected.dev &&
    fs.realpathSync(dir) === dir;
}

/** @param {string} dir */
function vacant(dir) {
  return fs.realpathSync(path.dirname(dir)) === path.dirname(dir) && !fs.lstatSync(dir, { throwIfNoEntry: false });
}

/** @param {string} dir @param {fs.Stats} expected @param {Map<string, Buffer>} files */
function verifyCopy(dir, expected, files) {
  if (!sameDirectory(dir, expected)) throw new Error('安装目录已变化，请重新检查。');
  if (files.size !== runtime.length) throw new Error('待安装的文件清单不完整。');
  for (const entry of runtime) {
    const bytes = files.get(entry);
    if (!bytes) throw new Error('待安装的文件清单不完整。');
    const file = path.join(dir, entry);
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.size !== bytes.length || fs.realpathSync(file) !== file ||
        !fs.readFileSync(file).equals(bytes)) throw new Error('暂存的安装文件已变化，请重试。');
  }
  if (!sameDirectory(dir, expected)) throw new Error('安装目录已变化，请重新检查。');
}

// opencode-goal-plugin can create an empty v1 snapshot on an ordinary
// session event. Recognise only its complete v2 lease layout. A different
// shape, a ledger, or even one unverified owner preserves the entire tree.
/** @param {string} dir @param {fs.Stats} expected */
function cleanEmptyGoals(dir, expected) {
  /** @type {Map<string, fs.BigIntStats>} */
  const entries = new Map();
  /** @param {string} file */
  function inspect(file) {
    assert(entries.size < 4096);
    const st = fs.lstatSync(file, { bigint:true });
    assert(st.dev === BigInt(expected.dev) && !st.isSymbolicLink() && fs.realpathSync(file) === file);
    entries.set(file, st);
    return st;
  }
  /** @param {string} folder */
  function list(folder) {
    assert(inspect(folder).isDirectory());
    const names = fs.readdirSync(folder);
    assert(names.length <= 512);
    return names.sort();
  }
  /** @param {string} file */
  function read(file) {
    const st = inspect(file);
    assert(st.isFile() && st.nlink === 1n && st.size <= 4096n);
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const opened = fs.fstatSync(fd, { bigint:true });
      assert(opened.dev === st.dev && opened.ino === st.ino && opened.ctimeNs === st.ctimeNs);
      const bytes = Buffer.alloc(4097);
      const size = fs.readSync(fd, bytes);
      assert(BigInt(size) === st.size);
      const raw = bytes.toString('utf8', 0, size);
      const value = JSON.parse(raw);
      // Reject ambiguous JSON (for example, duplicate keys).
      assert(raw === JSON.stringify(value) || raw === JSON.stringify(value, null, 2));
      return value;
    } finally { fs.closeSync(fd); }
  }
  /** @param {string} folder */
  function lease(folder) {
    const lock = path.join(folder,'state.json.lock');
    const guard = read(lock);
    const { createdAt } = guard;
    assert(Number.isSafeInteger(createdAt) && createdAt > 0);
    assert.deepEqual(guard,{protocol:2, sentinel:true, token:'opencode-goal-plugin-immutable-claims-v2',
      pid:1, hostname:'opencode-goal-plugin-v2.invalid', createdAt});
    const mtime = fs.lstatSync(lock).mtimeMs;
    assert(mtime >= Date.UTC(2038,0,1)-2000 && mtime > Date.now()+30_000);
    const claims = lock+'.claims-v2';
    for (const name of list(claims)) {
      assert(/^claim-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\.json$/.test(name));
      const owner = read(path.join(claims,name));
      const { pid, createdAt } = owner;
      assert(Number.isSafeInteger(createdAt) && createdAt > 0);
      assert(Number.isSafeInteger(pid) && pid > 0 && pid <= 0x7fffffff);
      assert.deepEqual(owner, {protocol:2, token:name.slice(6,-5), pid, hostname:os.hostname(), createdAt});
      try { process.kill(pid,0); }
      catch (error) {
        if (error && typeof error === 'object' && 'code' in error && error.code === 'ESRCH') continue;
        throw error;
      }
      throw new Error('OpenCode 会话仍在使用中。');
    }
  }
  const base = path.join(dir,'.opencode');
  const goals = path.join(base,'goals');
  const sessions = path.join(goals,'state.json.sessions');
  const contents = list(base);
  if (contents.length) {
    assert.deepEqual(contents, ['goals']);
    const files = list(goals);
    if (files.length) {
      assert.deepEqual(files,['state.json.lock','state.json.lock.claims-v2','state.json.sessions']);
      lease(goals);
      const ids = list(sessions);
      assert(ids.shift() === '.migration-v1-complete');
      const marker = read(path.join(sessions,'.migration-v1-complete'));
      assert(Number.isSafeInteger(marker.migratedAt) && marker.migratedAt > 0);
      assert.deepEqual(marker,{version:1,migratedAt:marker.migratedAt});
      for (const id of ids) {
        assert(/^[a-f0-9]{64}$/.test(id));
        const folder = path.join(sessions,id);
        assert.deepEqual(list(folder),['state.json','state.json.lock','state.json.lock.claims-v2']);
        assert.deepEqual(read(path.join(folder,'state.json')), {version:1,goals:[],results:[],archives:[],orderedSessions:[]});
        lease(folder);
      }
    }
  }
  // Finish checking all sessions before any unlink. Never recurse into
  // newly added content, and recheck each object's identity before removal.
  for (const [file,st] of entries) {
    const current = fs.lstatSync(file, {bigint:true});
    assert(current.dev === st.dev && current.ino === st.ino && current.ctimeNs === st.ctimeNs);
  }
  for (const [file,st] of [...entries].reverse()) {
    const current = fs.lstatSync(file, { bigint:true });
    assert(sameDirectory(dir, expected) && fs.realpathSync(file) === file &&
      current.dev === st.dev && current.ino === st.ino);
    if (st.isDirectory()) fs.rmdirSync(file);
    else {
      assert(current.ctimeNs === st.ctimeNs && current.nlink === 1n);
      fs.unlinkSync(file);
    }
  }
}

// Never recursively delete the previous directory. Staging cleanup must
// only touch the runtime list, including after a failed installation.
/** @param {string} dir @param {fs.Stats} expected */
export function cleanRuntime(dir, expected, previous = false) {
  try {
    if (!sameDirectory(dir, expected)) return false;
    const parents = new Set();
    for (const entry of runtime) {
      const file = path.join(dir, entry);
      const st = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!st?.isFile() || fs.realpathSync(file) !== file) continue;
      if (!sameDirectory(dir, expected)) return false;
      fs.unlinkSync(file);
      for (let parent = path.dirname(file); parent !== dir; parent = path.dirname(parent)) parents.add(parent);
    }
    for (const parent of [...parents].sort((a, b) => b.length - a.length)) {
      if (!sameDirectory(dir, expected)) return false;
      if (fs.realpathSync(parent) === parent && !fs.readdirSync(parent).length) fs.rmdirSync(parent);
    }
    if (previous && sameDirectory(dir, expected)) {
      const codex = path.join(dir,'.codex');
      if (fs.lstatSync(codex,{throwIfNoEntry:false})?.isDirectory() && !fs.readdirSync(codex).length) fs.rmdirSync(codex);
      if (fs.lstatSync(path.join(dir,'.opencode'),{throwIfNoEntry:false})?.isDirectory()) cleanEmptyGoals(dir, expected);
    }
    if (!sameDirectory(dir, expected) || fs.readdirSync(dir).length) return false;
    fs.rmdirSync(dir);
    return true;
  } catch {
    return false;
  }
}

/**
 * @param {string} root
 * @param {string} stage
 * @param {string} previous
 * @param {fs.Stats | undefined} initial
 * @param {fs.Stats} staged
 * @param {Map<string, Buffer>} files
 * @returns {string | undefined} A cleanup notice if the installation succeeded with leftovers.
 */
export function switchRuntime(root, stage, previous, initial, staged, files) {
  const recovery = '~/.gemini/config/plugin-backups/agent-supervisor/' + path.basename(path.dirname(previous)) + '/previous';
  verifyCopy(stage, staged, files);
  if (initial) {
    if (!sameDirectory(root, initial) || !vacant(previous)) throw new Error('安装目录已变化，请重新检查。');
    try { fs.renameSync(root, previous); }
    catch { throw new SelfUpdateError('无法暂存旧版。请检查安装目录和备份目录的写入权限后重试。'); }
  }
  try {
    if (!vacant(root)) throw new Error();
    fs.renameSync(stage, root);
    verifyCopy(root, staged, files);
  } catch {
    // Move only our own failed copy out of discovery. An intervening install
    // belongs to another process, even if its version is the same.
    try {
      if (sameDirectory(root, staged) && vacant(stage)) fs.renameSync(root, stage);
      if (initial) {
        if (!sameDirectory(previous, initial) || !vacant(root)) throw new Error();
        fs.renameSync(previous, root);
        if (!sameDirectory(root, initial)) throw new Error();
      }
    } catch {
      if (initial) throw new SelfUpdateError('切换失败，无法自动还原。请核对 ' + recovery +
        '，确认目标路径不存在后，将旧版移回 ~/.gemini/config/plugins/agent-supervisor 并重载插件。');
      throw new SelfUpdateError('无法核实新安装，请检查插件目录后重试。');
    }
    throw new SelfUpdateError(initial ? '切换或校验失败，已还原旧版。请重新打开面板，检查磁盘空间和目录权限后再试。' : '新安装切换或校验失败，请检查目录后重试。');
  }

  if (!initial) return;
  // The new installation is committed. Cleanup is best-effort and must not
  // roll it back, even if the old files become inaccessible.
  // An unrecognised directory can have a LICENSE or package.json of its own.
  try {
    for (const manifest of ['plugin.json','package.json']) {
      const file = path.join(previous, manifest);
      const st = fs.lstatSync(file);
      if (!st.isFile() || fs.realpathSync(file) !== file || st.size > 256 * 1024 ||
          JSON.parse(fs.readFileSync(file, 'utf8')).name !== name) throw new Error();
    }
  } catch {
    return '无法确认旧目录属于监管器，已完整保留在 ' + recovery + '。';
  }
  if (!cleanRuntime(previous, initial, true)) return '旧目录有额外文件或清理未完成，请核对 ' + recovery + '。';
}
