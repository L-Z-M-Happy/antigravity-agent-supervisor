// @ts-check
// Used directly by install.sh and bundled into the running MCP server.
// During an online update, no code from the downloaded archive is imported.
import fs from 'node:fs';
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

// Never recursively delete the previous directory. Only unlink regular files
// from the runtime list, without following links or traversing unknown trees.
/** @param {string} dir @param {fs.Stats} expected */
export function cleanRuntime(dir, expected) {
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
  if (!cleanRuntime(previous, initial)) return '旧目录有额外文件或清理未完成，请核对 ' + recovery + '。';
}
