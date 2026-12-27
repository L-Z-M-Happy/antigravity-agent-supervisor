import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createScratch, removeScratch } from './scratch.js';
import type { DiffFile } from './types.js';

export interface DiffSnapshot {
  files: DiffFile[];
  warning?: string;
}

export interface GitReview {
  read(): DiffSnapshot;
  patch(): { files: string[]; data: Buffer };
  close(): void;
}

const PATCH_FILE_LIMIT = 60;
const PATCH_CHAR_LIMIT = 28_000;
const TOTAL_CHAR_LIMIT = 220_000;

export function gitEnvironment(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE',
    'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_PREFIX']) delete env[key];
  return env;
}

function git(dir: string, args: string[], env = gitEnvironment(), preview = false): string {
  const result = spawnSync('git', ['-C', dir, '-c', 'core.quotepath=false', '-c', 'core.fsmonitor=false',
    '-c', 'core.splitIndex=false', '-c', 'core.hooksPath=' + os.devNull, ...args], {
    env, encoding: 'utf8', maxBuffer: (preview ? 2 : 16) * 1024 * 1024, timeout: 30_000, windowsHide: true,
  });
  if (preview && (result.error as NodeJS.ErrnoException)?.code === 'ENOBUFS') {
    // Retain the beginning of the last file but mark it incomplete even if
    // the short read happened exactly at a hunk boundary.
    return (result.stdout || '') + '\n… [补丁数据超限]';
  }
  if (result.error || result.status !== 0) {
    throw new Error(result.error?.message || result.stderr?.trim().slice(0, 320) || 'Git 读取失败');
  }
  return result.stdout;
}

function warning(error: unknown): DiffSnapshot {
  return { files: [], warning: '无法完整读取 Git 差异，请在工作目录中核验。' + String(error).slice(0, 340) };
}

// File counts and paths must survive preview limits, binary content, and filenames
// containing tabs/newlines. Name-status and numstat use the same rename policy.
function compare(dir: string, before: string, after: string, env: NodeJS.ProcessEnv): DiffSnapshot {
  const diff = (flags: string[]) => git(dir, [
    'diff', '--no-ext-diff', '--no-textconv', '--no-color', '--relative', '--find-renames',
    ...flags, before, after, '--', '.',
  ], env, flags.includes('--patch'));
  const entries = diff(['--name-status', '-z']).split('\0');
  const files: DiffFile[] = [];
  for (let i = 0; i < entries.length && entries[i];) {
    const code = entries[i++][0];
    const oldPath = code === 'R' ? entries[i++] : undefined;
    const file = entries[i++];
    if (!file || path.isAbsolute(file) || file.split('/').includes('..')) throw new Error('Git 返回了无效文件名');
    files.push({
      path: file, oldPath, source: 'git', patch: '', additions: 0, deletions: 0,
      kind: code === 'A' ? 'added' : code === 'D' ? 'deleted' : code === 'R' ? 'renamed' : 'modified',
    });
  }
  if (!files.length) return { files };
  const warnings: string[] = [];
  try {
    const stats = diff(['--numstat', '-z']).split('\0');
    let i = 0;
    for (const file of files) {
      const m = /^(\d+|-)\t(\d+|-)\t(.*)$/s.exec(stats[i++] || '');
      if (!m) throw new Error();
      if (!m[3]) i++; // rename source
      if ((m[3] || stats[i++]) !== file.path) throw new Error();
      file.additions = Number(m[1]) || 0;
      file.deletions = Number(m[2]) || 0;
    }
  } catch {
    warnings.push('部分增删行数不可用');
  }
  let preview = '';
  try {
    preview = diff(['--patch', '--unified=3', '--src-prefix=a/', '--dst-prefix=b/']);
    if (preview.endsWith('… [补丁数据超限]')) warnings.push('补丁预览超限，已保留文件清单');
  } catch {
    warnings.push('补丁超限或读取失败，已保留文件清单');
  }
  // Avoid RegExp.lastMatch retaining a multi-MiB buffer. Copy only each
  // visible excerpt; unpreviewed files still retain their Git statistics.
  let start = 0;
  let remaining = TOTAL_CHAR_LIMIT;
  for (const [index, file] of files.entries()) {
    const next = preview.indexOf('\ndiff --git ', start);
    const end = next < 0 ? preview.length : next + 1;
    const limit = index < PATCH_FILE_LIMIT ? Math.min(PATCH_CHAR_LIMIT, remaining) : 0;
    file.truncated = end === start || end - start > limit || (next < 0 && preview.endsWith('… [补丁数据超限]'));
    file.patch = Buffer.from(preview.slice(start, Math.min(end, start + limit))).toString();
    start = end;
    remaining -= file.patch.length;
    if (file.truncated) file.patch += '\n… [补丁预览已省略或截断]';
  }
  const omitted = files.filter(f => f.truncated).length;
  if (omitted) warnings.push('共 ' + files.length + ' 个文件，其中 ' + omitted + ' 个补丁预览不完整');
  return { files, warning: warnings.join('。') || undefined };
}

// Use a private index and object directory. Neither the user's staging area nor
// the repository's object store receives a snapshot of uncommitted files.
export function startGitReview(dir: string, baseline?: 'HEAD' | { commit: string }): GitReview {
  let temp = '';
  const close = () => {
    if (temp) {
      removeScratch(temp);
      temp = '';
    }
  };
  try {
    const resolved = fs.realpathSync(dir);
    const origin = fs.statSync(resolved);
    const objects = git(dir, ['rev-parse', '--path-format=absolute', '--git-path', 'objects']).trim();
    temp = createScratch(os.tmpdir(), 'agent-supervisor-diff-');
    const base = path.join(temp, 'base');
    const current = path.join(temp, 'current');
    fs.mkdirSync(base);
    const env: NodeJS.ProcessEnv = {
      ...gitEnvironment(), GIT_INDEX_FILE: path.join(temp, 'index'), GIT_OBJECT_DIRECTORY: base,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(objects), GIT_OPTIONAL_LOCKS: '0',
    };
    // Copying the index preserves staged additions (including force-added ignored
    // files) and stat caches. A repository without an index starts with an empty tree.
    const snapshot = (working: boolean): string => {
      const stat = fs.statSync(dir);
      if (fs.realpathSync(dir) !== resolved || stat.dev !== origin.dev || stat.ino !== origin.ino ||
          git(dir, ['rev-parse', '--path-format=absolute', '--git-path', 'objects']).trim() !== objects) {
        throw new Error('工作目录或 Git 仓库已变化，已停止读取。');
      }
      const index = git(dir, ['rev-parse', '--path-format=absolute', '--git-path', 'index']).trim();
      if (working && fs.existsSync(index)) {
        fs.copyFileSync(index, env.GIT_INDEX_FILE!);
      } else {
        const head = git(dir, ['rev-parse', '--revs-only', 'HEAD']).trim();
        git(dir, head ? ['read-tree', head] : ['read-tree', '--empty'], env);
      }
      if (working) git(dir, ['add', '-A', '--', '.'], env);
      return git(dir, ['write-tree'], env).trim();
    };
    const before = typeof baseline === 'object' ? baseline.commit : snapshot(!baseline);
    env.GIT_ALTERNATE_OBJECT_DIRECTORIES = [base, objects].map(p => JSON.stringify(p)).join(path.delimiter);
    env.GIT_OBJECT_DIRECTORY = current;
    const capture = () => {
      // Keep the initial tree but never all intermediate versions of edited files.
      fs.rmSync(current, { recursive: true, force: true });
      fs.mkdirSync(current);
      return snapshot(true);
    };
    return {
      read: () => {
        try { return compare(dir, before, capture(), env); }
        catch (error) { return warning(error); }
      },
      patch: () => {
        const after = capture();
        const flags = ['diff', '--no-ext-diff', '--no-textconv', '--no-renames'];
        const files = git(dir, [...flags, '--name-only', '-z', before, after, '--', '.'], env)
          .split('\0').filter(Boolean);
        const result = spawnSync('git', [
          '-C', dir, ...flags, '--no-color', '--binary', '--src-prefix=a/', '--dst-prefix=b/', before, after, '--', '.',
        ], { env, timeout: 30_000, maxBuffer: 32 * 1024 * 1024, windowsHide: true });
        if (result.status !== 0 || result.error || (files.length && !result.stdout?.length)) {
          throw new Error(result.error?.message || result.stderr?.toString().slice(0, 320) || 'Git 补丁生成失败');
        }
        return { files, data: result.stdout };
      },
      close,
    };
  } catch (error) {
    close();
    return { read: () => warning(error), patch: () => { throw error; }, close };
  }
}

export function inspectGitDiff(dir: string, baseCommit?: string): DiffSnapshot {
  const review = startGitReview(dir, baseCommit ? { commit: baseCommit } : 'HEAD');
  try { return review.read(); }
  finally { review.close(); }
}
