import { execFile, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createScratch, removeScratch } from './scratch.js';
import type { DiffFile } from './types.js';

export interface DiffSnapshot {
  files: DiffFile[];
  warning?: string;
}

export interface GitBlob { oid: string; mode: string }

export interface GitReview {
  read(): DiffSnapshot;
  readAsync(): Promise<DiffSnapshot>;
  patch(previous?: Buffer, seedParent?: string): {
    indexTree: string; onlyInIndex: string[];
    seedAndApplied?: Buffer; appliedModes: Map<string,string>; blobs: Map<string,GitBlob>;
    files: string[]; data: Buffer; cumulative: Buffer; preview: DiffSnapshot; nested: string[]; tree: string;
  };
  close(): void;
}

const PATCH_FILE_LIMIT = 60;
const PATCH_CHAR_LIMIT = 28_000;
const TOTAL_CHAR_LIMIT = 220_000;
const OVERFLOW = '… [补丁数据超限]';

export function gitEnvironment(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE',
    'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_PREFIX']) delete env[key];
  return env;
}

function gitArgs(dir: string, args: string[]) {
  // Read the executable bit for the private index even if the checkout
  // was originally configured on a filesystem that ignores it.
  return ['-C', dir, '-c', 'core.filemode=true', '-c', 'core.quotepath=false', '-c', 'core.fsmonitor=false',
    '-c', 'core.splitIndex=false', '-c', 'core.hooksPath=' + os.devNull, ...args];
}

function options(env: NodeJS.ProcessEnv, preview: boolean) {
  return { env, encoding: 'utf8' as const, maxBuffer: (preview ? 2 : 16) * 1024 * 1024, timeout: 30_000, windowsHide: true };
}

function git(dir: string, args: string[], env = gitEnvironment(), preview = false): string {
  const result = spawnSync('git', gitArgs(dir, args), options(env, preview));
  if (preview && (result.error as NodeJS.ErrnoException)?.code === 'ENOBUFS') {
    return (result.stdout || '') + '\n' + OVERFLOW;
  }
  if (result.error || result.status !== 0) {
    throw new Error(result.error?.message || result.stderr?.trim().slice(0, 320) || 'Git 读取失败');
  }
  return result.stdout;
}

function gitAsync(dir: string, args: string[], env: NodeJS.ProcessEnv, signal: AbortSignal, preview = false): Promise<string> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error('Git 扫描已结束'));
    execFile('git', gitArgs(dir, args), { ...options(env, preview), signal }, (err, stdout, stderr) => {
      if (preview && err?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return resolve(stdout + '\n' + OVERFLOW);
      if (err) return reject(new Error((stderr?.trim() || err.message).slice(0, 320)));
      resolve(stdout);
    });
  });
}

function warning(error: unknown): DiffSnapshot {
  return { files: [], warning: '无法完整读取 Git 差异，请在工作目录中核验。' + String(error).slice(0, 340) };
}

// core.quotepath=false still quotes control characters, backslashes and quotes.
// Compare complete headers, never split a path on spaces or assume one hunk per path.
function quotedPath(file: string): string {
  if (!/[\x00-\x1f\x7f"\\]/.test(file)) return file;
  const escaped = file.replace(/[\x00-\x1f\x7f"\\]/g, c => {
    const n = c.charCodeAt(0);
    return '\\' + (n === 34 || n === 92 ? c : n >= 7 && n <= 13 ? 'abtnvfr'[n - 7] : n.toString(8).padStart(3, '0'));
  });
  return '"' + escaped + '"';
}

function diffArgs(before: string, after: string, renames: boolean, ...flags: string[]): string[] {
  return ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--relative', renames ? '--find-renames' : '--no-renames',
    ...flags, before, after, '--', '.'];
}

const PATCH_ARGS = ['--patch', '--unified=3', '--src-prefix=a/', '--dst-prefix=b/'];

// File counts and paths must survive preview limits, binary content, and filenames
// containing tabs/newlines. Name-status and numstat use the same rename policy.
function compare(names: string, numstat: string, preview: string): DiffSnapshot {
  const entries = names.split('\0');
  const files: DiffFile[] = [];
  const typeChanges = new Set<string>();
  for (let i = 0; i < entries.length && entries[i];) {
    const code = entries[i++][0];
    const oldPath = code === 'R' ? entries[i++] : undefined;
    const file = entries[i++];
    if (!file || path.isAbsolute(file) || file.split('/').includes('..')) throw new Error('Git 返回了无效文件名');
    if (code === 'T') typeChanges.add(file);
    files.push({
      path: file, oldPath, source: 'git', patch: '', additions: 0, deletions: 0,
      kind: code === 'A' ? 'added' : code === 'D' ? 'deleted' : code === 'R' ? 'renamed' : 'modified',
    });
  }
  if (!files.length) return { files };
  const warnings: string[] = [];
  try {
    const stats = numstat.split('\0');
    let i = 0;
    for (const file of files) {
      const m = /^(\d+|-)\t(\d+|-)\t(.*)$/s.exec(stats[i++] || '');
      if (!m) throw new Error();
      if (!m[3]) i++; // rename source
      if ((m[3] || stats[i++]) !== file.path) throw new Error();
      if (m[1] === '-' || m[2] === '-') file.copyUnavailable = 'binary';
      file.additions = Number(m[1]) || 0;
      file.deletions = Number(m[2]) || 0;
    }
  } catch {
    warnings.push('部分增删行数不可用');
  }
  if (preview.endsWith(OVERFLOW)) warnings.push('补丁预览超限，已保留文件清单');
  if (!preview) warnings.push('补丁超限或读取失败，已保留文件清单');

  // A type change can generate two consecutive diff --git sections (delete + add).
  // Ambiguous, missing or partial sections must not enable copying a wrong patch.
  const byHeader = new Map<string, { start: number; end: number; count: number }>();
  for (let start = 0; start < preview.length;) {
    const newline = preview.indexOf('\n', start);
    if (newline < 0) break;
    const next = preview.indexOf('\ndiff --git ', newline);
    const end = next === -1 ? preview.length : next + 1;
    const header = preview.slice(start, newline);
    const previous = byHeader.get(header);
    if (!previous) byHeader.set(header, { start, end, count: 1 });
    else {
      previous.count = previous.end === start ? previous.count + 1 : Infinity;
      previous.end = end;
    }
    start = end;
  }
  let remaining = TOTAL_CHAR_LIMIT;
  for (const [index, file] of files.entries()) {
    const header = 'diff --git ' + quotedPath('a/' + (file.oldPath || file.path)) + ' ' + quotedPath('b/' + file.path);
    const block = byHeader.get(header);
    const limit = index < PATCH_FILE_LIMIT ? Math.min(PATCH_CHAR_LIMIT, remaining) : 0;
    if (!block || block.count !== (typeChanges.has(file.path) ? 2 : 1)) {
      file.truncated = true;
    } else {
      file.truncated = block.end - block.start > limit || (block.end === preview.length && preview.endsWith(OVERFLOW));
      file.patch = Buffer.from(preview.slice(block.start, Math.min(block.end, block.start + limit))).toString();
      // The preview has gone through UTF-8 decoding. Do not export a patch
      // with replacement characters as though it preserved the original bytes.
      if (!file.copyUnavailable && file.patch.includes('\uFFFD')) file.copyUnavailable = 'encoding';
    }
    remaining -= file.patch.length;
    if (file.truncated) file.patch += '\n… [补丁预览已省略或截断]';
  }
  const omitted = files.filter(f => f.truncated).length;
  if (omitted) warnings.push('共 ' + files.length + ' 个文件，其中 ' + omitted + ' 个补丁预览不完整');
  return { files, warning: warnings.join('。') || undefined };
}

function compareSync(dir: string, before: string, after: string, env: NodeJS.ProcessEnv, renames = true) {
  const diff = (...flags: string[]) => git(dir, diffArgs(before, after, renames, ...flags), env, flags.includes('--patch'));
  const names = diff('--name-status', '-z');
  if (!names) return { files: [] };
  let stats = '', patch = '';
  try { stats = diff('--numstat', '-z'); } catch { /* preserve path list */ }
  try { patch = diff(...PATCH_ARGS); } catch { /* preserve path list */ }
  return compare(names, stats, patch);
}

// Use a private index and object directory. Neither the user's staging area nor
// the repository's object store receives a snapshot of uncommitted files.
export function startGitReview(dir: string, baseline?: 'HEAD' | { commit: string }): GitReview {
  let temp = '';
  const cancel = new AbortController();
  let pending: Promise<DiffSnapshot> | undefined;
  const close = () => {
    cancel.abort();
    if (temp && !pending) {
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
    const prepare = (working: boolean, target: NodeJS.ProcessEnv) => {
      const stat = fs.statSync(dir);
      if (cancel.signal.aborted || fs.realpathSync(dir) !== resolved || stat.dev !== origin.dev || stat.ino !== origin.ino ||
          git(dir, ['rev-parse', '--path-format=absolute', '--git-path', 'objects']).trim() !== objects) {
        throw new Error('工作目录或 Git 仓库已变化，已停止读取。');
      }
      const index = git(dir, ['rev-parse', '--path-format=absolute', '--git-path', 'index']).trim();
      if (working && fs.existsSync(index)) {
        fs.copyFileSync(index, target.GIT_INDEX_FILE!);
        if (typeof baseline === 'object') {
          // Snapshot handoff, merge and discard must see the actual bytes
          // even for rapid, equal-size rewrites with unchanged stat data.
          // Recreate just our private index, retaining the staged file list.
          const staged = git(dir, ['write-tree'], target).trim();
          fs.unlinkSync(target.GIT_INDEX_FILE!);
          git(dir, ['read-tree', staged], target);
          return staged;
        }
      } else {
        const head = git(dir, ['rev-parse', '--revs-only', 'HEAD']).trim();
        git(dir, head ? ['read-tree', head] : ['read-tree', '--empty'], target);
      }
    };
    let indexTree = '';
    const snapshot = (working: boolean): string => {
      indexTree = prepare(working, env) || '';
      if (working) git(dir, ['add', '-A', '--', '.'], env);
      return git(dir, ['write-tree'], env).trim();
    };
    const before = typeof baseline === 'object' ? baseline.commit : snapshot(!baseline);
    env.GIT_ALTERNATE_OBJECT_DIRECTORIES = [base, objects].map(p => JSON.stringify(p)).join(path.delimiter);
    env.GIT_OBJECT_DIRECTORY = current;
    const capture = () => {
      if (cancel.signal.aborted) throw new Error('Git 扫描已结束');
      fs.rmSync(current, { recursive: true, force: true });
      fs.mkdirSync(current);
      return snapshot(true);
    };
    // Background refreshes share one scan and never contend with the authoritative
    // final capture, which has a separate private object directory and index.
    const captureAsync = async (): Promise<DiffSnapshot> => {
      const out = path.join(temp, 'live');
      const target = { ...env, GIT_INDEX_FILE: path.join(temp, 'live-index'), GIT_OBJECT_DIRECTORY: out };
      await fs.promises.rm(out, { recursive: true, force: true });
      await fs.promises.mkdir(out);
      prepare(true, target);
      const run = (args: string[], preview = false) => gitAsync(dir, args, target, cancel.signal, preview);
      await run(['add', '-A', '--', '.']);
      const after = (await run(['write-tree'])).trim();
      const diff = (...flags: string[]) => run(diffArgs(before, after, true, ...flags), flags.includes('--patch'));
      const names = await diff('--name-status', '-z');
      if (!names) return { files: [] };
      return compare(names, await diff('--numstat', '-z').catch(() => ''), await diff(...PATCH_ARGS).catch(() => ''));
    };
    return {
      read: () => {
        try { return compareSync(dir, before, capture(), env); }
        catch (error) { return warning(error); }
      },
      readAsync: () => {
        if (cancel.signal.aborted) return Promise.resolve(warning('Git 扫描已结束'));
        return pending ??= captureAsync().catch(warning).finally(() => {
          pending = undefined;
          if (cancel.signal.aborted) close();
        });
      },
      patch: (previous, seedParent) => {
        const after = capture();
        const flags = ['diff', '--no-ext-diff', '--no-textconv', '--no-renames'];
        // Compare the copied index to a freshly populated tree. A working
        // directory diff can miss same-length edits with restored timestamps.
        const onlyInIndex:string[]=[];
        if(indexTree && indexTree!==after){
          const names=(a:string,b:string)=>git(dir,[...flags,'--name-only','-z',a,b,'--','.'],env).split('\0').filter(Boolean);
          const staged=new Set(names('HEAD',indexTree));
          for(const name of names(indexTree,after))if(staged.has(name))onlyInIndex.push(name);
        }
        // Reconstruct the last approved tree in our private index. Neither staged
        // nor committed state in the isolated checkout changes when applying.
        let from = before;
        if (previous?.length) {
          git(dir, ['read-tree', before], env);
          const restore = spawnSync('git', gitArgs(dir, ['apply', '--cached', '--whitespace=nowarn', '-']),
            { env, input: previous, timeout: 30_000, windowsHide: true });
          if (restore.error || restore.status !== 0) throw new Error('无法恢复上次合回的基线，请手动核对工作树。');
          from = git(dir, ['write-tree'], env).trim();
        }
        const preview = compareSync(dir, from, after, env, false);
        const files = preview.files.map(f => f.path);
        const blobs = new Map<string,GitBlob>();
        const links = (tree: string) => {
          const nested: string[] = [];
          for (const entry of git(dir, ['ls-tree', '-rz', tree], env).split('\0')) {
            if (!entry) continue;
            const sep = entry.indexOf('\t');
            const name = entry.slice(sep+1);
            if (entry.startsWith('160000 ')) nested.push(name);
            else if (tree === after) {
              const [mode,,oid] = entry.slice(0,sep).split(' ');
              blobs.set(name,{mode,oid});
            }
          }
          return nested;
        };
        const nested = [...new Set([...links(after), ...links(from)])];
        const patchFrom = (start: string, end = after) => {
          const result = spawnSync('git', gitArgs(dir, [
            ...flags, '--no-color', '--binary', '--src-prefix=a/', '--dst-prefix=b/', start, end, '--', '.',
          ]), { env, timeout: 30_000, maxBuffer: 32 * 1024 * 1024, windowsHide: true });
          if (result.status !== 0 || result.error) {
            throw new Error(result.error?.message || result.stderr?.toString().slice(0, 320) || 'Git 补丁生成失败');
          }
          return result.stdout;
        };
        const data = patchFrom(from);
        if (Boolean(files.length) !== Boolean(data.length)) throw new Error('Git 补丁与文件列表不一致');
        const seedAndApplied = seedParent ? patchFrom(seedParent, from) : undefined;
        // Reverse-apply may only warn on a mode mismatch. Obtain the
        // expected modes from Git trees, never from human-readable patches.
        const appliedModes=new Map<string,string>();
        const collectModes=(start:string,end:string)=>{
          const raw=git(dir,[...flags,'--raw','-z',start,end,'--','.'],env).split('\0');
          for(let i=0;i<raw.length-1;i+=2){
            const mode=raw[i].split(' ')[1];
            if(!raw[i+1] || !/^\d{6}$/.test(mode))throw new Error('无法核对已合回文件的权限。');
            if(mode==='100644' || mode==='100755')appliedModes.set(raw[i+1],mode);
            else appliedModes.delete(raw[i+1]);
          }
        };
        // Preserve paths whose two changes cancel in a direct HEAD-to-final
        // diff. The applied patch supersedes the draft, including deletions.
        if(seedParent)collectModes(seedParent,before);
        if(previous?.length)collectModes(before,from);
        return { files, data, blobs, appliedModes, indexTree, onlyInIndex, cumulative: previous?.length ? patchFrom(before) : data, seedAndApplied, preview, nested, tree: after };
      },
      close,
    };
  } catch (error) {
    close();
    return { read: () => warning(error), readAsync: async () => warning(error), patch: () => { throw error; }, close };
  }
}

export function inspectGitDiff(dir: string, baseCommit?: string): DiffSnapshot {
  const review = startGitReview(dir, baseCommit ? { commit: baseCommit } : 'HEAD');
  try { return review.read(); }
  finally { review.close(); }
}
