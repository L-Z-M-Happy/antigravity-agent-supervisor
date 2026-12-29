import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import type { DiffFile, TaskMode, WorkspaceKind, WorkspaceMode } from './types.js';
import { type GitBlob, gitEnvironment, inspectGitDiff, startGitReview } from './git-review.js';
import { worktreeIdentity } from './project-identity.js';

function hasParentTraversal(relPath: string): boolean {
  return relPath.split(/[\\/]/).includes('..');
}

function isGitMetadataPath(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, '/');
  return norm === '.git' || norm.startsWith('.git/');
}

function resolveRealOrAbs(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

/**
 * Walk every intermediate path component from rootDir to target relPath and reject any symlink
 * or realpath escape outside rootDir, preventing symlink directory traversal during worktree apply.
 */
function assertNoSymlinkParentEscape(rootDir: string, relPath: string, replacing?: Set<string>): string | null {
  if (!relPath || path.isAbsolute(relPath) || hasParentTraversal(relPath)) {
    return `非法相对路径：${relPath}`;
  }
  const realRoot = resolveRealOrAbs(rootDir);
  const segments = relPath.split(/[\\/]+/).filter(Boolean);
  let cur = realRoot;
  for (let i = 0; i < segments.length; i++) {
    const isLeaf = i === segments.length - 1;
    cur = path.join(cur, segments[i]);
    try {
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink() && !isLeaf) {
        return `检测到符号链接目录穿越风险（${segments.slice(0, i + 1).join('/')}），已中止应用。`;
      }
      if (!isLeaf && !st.isDirectory()) {
        // A single Git patch can delete a regular file and place a new
        // directory at that same path. The deleted file is hashed separately.
        if (st.isFile() && replacing?.has(segments.slice(0, i + 1).join('/'))) break;
        return `路径组件冲突（${segments.slice(0, i + 1).join('/')} 不是目录），已中止应用。`;
      }
      if (!isLeaf) {
        const realCur = fs.realpathSync(cur);
        const relCheck = path.relative(realRoot, realCur);
        if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
          return `路径解析越出仓库根目录（${relPath}），已中止应用。`;
        }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') break;
      return `检查目标路径失败（${relPath}），已中止应用。`;
    }
  }
  return null;
}

const applyingMainRepos = new Set<string>();

function runGit(cwd: string, args: string[], input?: Buffer | string): { ok: boolean; stdout: string; stderr: string } {
  const res = spawnSync('git', ['-C', cwd, '-c', 'core.filemode=true', ...args], {
    input,
    timeout: 30_000,
    env: gitEnvironment(),
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });
  return {
    ok: res.status === 0,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
  };
}

export function findGitRoot(cwd: string): string | null {
  if (!cwd || !fs.existsSync(cwd)) return null;
  const res = runGit(cwd, ['rev-parse', '--show-toplevel']);
  if (!res.ok) return null;
  const root = res.stdout.trim();
  return root ? path.resolve(root) : null;
}

export function getHeadCommit(cwd: string): string {
  const res = runGit(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
  return res.ok ? res.stdout.trim() : '';
}

export function pathsOverlap(a: string, b: string): boolean {
  const pa = resolveRealOrAbs(a);
  const pb = resolveRealOrAbs(b);
  if (pa === pb) return true;
  const relAB = path.relative(pa, pb);
  const relBA = path.relative(pb, pa);
  return (!relAB.startsWith('..') && !path.isAbsolute(relAB)) || (!relBA.startsWith('..') && !path.isAbsolute(relBA));
}

export interface WorkspacePlan {
  sourceCwd: string;
  workdir: string;
  workspaceKind: WorkspaceKind;
  worktreeIdentity?: string;
  inheritedTree?: string;
  baseCommit: string;
}

export function planWorkspace(opts: {
  dataDir: string;
  conversationId: string;
  dispatchId: string;
  requestedCwd: string;
  mode: TaskMode;
  workspaceMode: WorkspaceMode;
  activeWriteDirs: string[];
  sharedInput?: boolean;
  seed?: { workdir:string; baseCommit:string };
}): WorkspacePlan {
  let sourceCwd = opts.requestedCwd?.trim();
  if (!sourceCwd) {
    if (opts.mode === 'write' && opts.workspaceMode === 'worktree') throw new Error('请先选择用于创建隔离 Worktree 的 Git 仓库。');
    const scratch = path.join(opts.dataDir, 'scratch', `chat-${shortHash(opts.conversationId || 'default')}`);
    fs.mkdirSync(scratch, { recursive: true });
    return {
      sourceCwd: scratch,
      workdir: scratch,
      workspaceKind: 'plain',
      baseCommit: '',
    };
  }

  sourceCwd = path.resolve(sourceCwd);
  if (!fs.existsSync(sourceCwd) || !fs.statSync(sourceCwd).isDirectory()) {
    throw new Error(`目标目录不存在：${sourceCwd}`);
  }

  const gitRoot = findGitRoot(sourceCwd);
  if (!gitRoot) {
    if (opts.mode === 'write') {
      if (opts.workspaceMode === 'worktree') throw new Error('当前目录不是 Git 仓库，无法按设置创建隔离 Worktree。请核对目录后再派单。');
      const hasPlainConflict = opts.activeWriteDirs.some((dir) => pathsOverlap(dir, sourceCwd));
      if (hasPlainConflict) {
        throw new Error(`并发写入冲突：非 Git 目录 ${sourceCwd} 正有另一个写任务运行，请等待其完成。`);
      }
    }
    return {
      sourceCwd,
      workdir: sourceCwd,
      workspaceKind: 'plain',
      baseCommit: '',
    };
  }

  const headCommit = opts.seed?.baseCommit || getHeadCommit(gitRoot);
  if (opts.mode === 'read-only') {
    return {
      sourceCwd,
      workdir: sourceCwd,
      workspaceKind: 'in-place',
      baseCommit: headCommit,
    };
  }

  const hasConflict = opts.activeWriteDirs.some((dir) => pathsOverlap(dir, gitRoot));
  if (opts.workspaceMode === 'in-place') {
    if (hasConflict) {
      throw new Error(`原地写入冲突：工作区 ${gitRoot} 正有另一个写任务运行。请等待其完成或切为「智能 / Worktree」隔离模式。`);
    }
    return {
      sourceCwd,
      workdir: sourceCwd,
      workspaceKind: 'in-place',
      baseCommit: headCommit,
    };
  }

  if (opts.sharedInput && hasConflict)
    throw new Error('上游代码仍在原地工作区，当前存在并发写入，请等写入完成后重试。');
  const shouldIsolate = opts.workspaceMode === 'worktree' || (opts.workspaceMode === 'auto' && hasConflict);
  if (!shouldIsolate) {
    return {
      sourceCwd,
      workdir: sourceCwd,
      workspaceKind: 'in-place',
      baseCommit: headCommit,
    };
  }
  if (!headCommit) {
    throw new Error(`当前 Git 仓库（${gitRoot}）尚无任何提交，无法创建隔离 Worktree；请先提交初始 commit 或切换为原地模式。`);
  }

  // Create an isolated git worktree under dataDir/worktrees/<hash>
  const wtRoot = path.join(opts.dataDir, 'worktrees');
  fs.mkdirSync(wtRoot, { recursive: true });
  const wtName = `wt-${shortHash(`${opts.conversationId}:${gitRoot}:${opts.dispatchId}`)}`;
  const wtPath = path.join(wtRoot, wtName);
  const relSubdir = path.relative(gitRoot, sourceCwd);

  const addRes = runGit(gitRoot, ['worktree', 'add', '--detach', wtPath, headCommit]);
  if (!addRes.ok) {
    throw new Error(`创建 Git Worktree 失败：${addRes.stderr.trim() || '未知错误'}`);
  }

  // If the main checkout isn't actively being written to, seed working-tree edits & untracked files,
  // then record an internal baseline commit in the detached worktree so diffs & applyWorktreeToMain
  // capture ONLY the executor's own edits (never re-applying main's pre-existing dirty state!).
  let effectiveBaseCommit = headCommit;
  let inheritedTree: string | undefined;
  if (opts.seed) {
    // Copy the approved producer's complete Git delta, including non-ignored
    // untracked files. Keep its base so the final patch includes both stages.
    try {
      const parent = findGitRoot(opts.seed.workdir);
      if (!parent || path.relative(parent,opts.seed.workdir)!==relSubdir ||
          checkedGit(parent,['rev-parse','--path-format=absolute','--git-common-dir']) !==
          checkedGit(gitRoot,['rev-parse','--path-format=absolute','--git-common-dir'])) throw Error('前置仓库已变化。');
      const source = startGitReview(parent,{commit:headCommit});
      try {
        const snap = source.patch();
        inheritedTree = snap.tree;
        if (snap.nested.length || (relSubdir && snap.files.some(f=>!f.startsWith(relSubdir+'/'))))
          throw Error('前置改动涉及子模块或超出授权目录。');
        if (physicalMismatch(parent,snap.blobs,ignoredPaths(parent))) throw Error('源工作树与 Git 快照不一致。');
        if (snap.data.length && !runGit(wtPath,['apply','--whitespace=nowarn','-'],snap.data).ok)
          throw Error('复制前置改动失败。');
        const clone = startGitReview(wtPath,{commit:headCommit});
        try {
          if (clone.patch().tree !== snap.tree || physicalMismatch(wtPath,snap.blobs)) throw Error('复制后的文件版本不一致。');
        } finally { clone.close(); }
      } finally { source.close(); }
    } catch (err) {
      removeWorktreeIfManaged(opts.dataDir,wtPath,sourceCwd);
      throw new Error('未能交接前置代码，已停止派单。'+String(err).slice(0,220));
    }
  } else if (!hasConflict) {
    const scope = relSubdir ? ['--', ':(literal)' + relSubdir.split(path.sep).join('/')] : [];
    const failSeed = (reason: string): never => {
      removeWorktreeIfManaged(opts.dataDir, wtPath, sourceCwd);
      throw new Error('复制工作区基线失败，派单未启动。' + reason.slice(0, 240));
    };
    let seededAny = false;
    const patchRes = spawnSync(
      'git',
      ['-C', gitRoot, '-c', 'core.filemode=true', '-c', 'core.quotepath=false', 'diff', '--no-color', '--binary', '--src-prefix=a/', '--dst-prefix=b/', '--no-ext-diff', '--no-textconv', headCommit, ...scope],
      { env: gitEnvironment(), maxBuffer: 24 * 1024 * 1024, windowsHide: true },
    );
    if (patchRes.status !== 0) failSeed(patchRes.stderr?.toString() || 'Git 补丁超出限制');
    if (patchRes.stdout && patchRes.stdout.length > 0) {
      const appliedSeed = spawnSync('git', ['-C', wtPath, '-c', 'core.filemode=true', 'apply', '--whitespace=nowarn', '-'], {
        env: gitEnvironment(), input: patchRes.stdout,
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
      });
      if (appliedSeed.status !== 0) failSeed(appliedSeed.stderr?.toString() || '补丁应用失败');
      seededAny = true;
    }
    // Copy untracked (non-ignored) files
    const untracked = runGit(gitRoot, ['ls-files', '--others', '--exclude-standard', '-z', ...scope]);
    if (!untracked.ok) failSeed(untracked.stderr);
    if (untracked.ok && untracked.stdout) {
      for (const rel of untracked.stdout.split('\0')) {
        if (!rel || hasParentTraversal(rel) || isGitMetadataPath(rel)) continue;
        const src = path.join(gitRoot, rel);
        const dst = path.join(wtPath, rel);
        const unsafe = assertNoSymlinkParentEscape(wtPath, rel) || assertNoSymlinkParentEscape(gitRoot, rel);
        if (unsafe) failSeed(unsafe);
        try {
          const st = fs.lstatSync(src);
          if (st.isSymbolicLink()) {
            fs.mkdirSync(path.dirname(dst), { recursive: true });
            fs.symlinkSync(fs.readlinkSync(src), dst);
            seededAny = true;
          } else if (st.isFile()) {
            if (st.size > 10 * 1024 * 1024) throw new Error('未跟踪文件超过 10 MiB，请先提交或排除 ' + rel);
            fs.mkdirSync(path.dirname(dst), { recursive: true });
            fs.copyFileSync(src, dst, fs.constants.COPYFILE_EXCL);
            seededAny = true;
          }
        } catch (error) {
          failSeed(String(error));
        }
      }
    }
    if (seededAny) {
      const addAll = runGit(wtPath, ['add', '-A']);
      if (!addAll.ok) failSeed(addAll.stderr);
      const seedCommit = runGit(wtPath, [
        '-c', 'user.name=Agent Supervisor',
        '-c', 'user.email=supervisor@local',
        '-c', 'commit.gpgsign=false',
        'commit', '--no-verify', '-q', '-m', 'supervisor-worktree-seed',
      ]);
      if (!seedCommit.ok) failSeed(seedCommit.stderr);
      effectiveBaseCommit = getHeadCommit(wtPath);
      if (!effectiveBaseCommit) failSeed('读取基线失败');
    }
  }

  const finalWorkdir = relSubdir && relSubdir !== '.' ? path.join(wtPath, relSubdir) : wtPath;
  if (!fs.existsSync(finalWorkdir) || resolveRealOrAbs(finalWorkdir) !== resolveRealOrAbs(wtPath) + (relSubdir ? path.sep + relSubdir : '')) {
    removeWorktreeIfManaged(opts.dataDir, wtPath, sourceCwd);
    throw new Error('隔离工作树缺少对应子目录，已拒绝扩大工作范围。');
  }
  if(!hasConflict && !opts.seed){
    // A Git diff alone cannot see line-ending or clean/smudge conversions.
    // Read the private index relative to the authorized directory and check
    // both on-disk versions against its file names, modes and raw bytes.
    const review=startGitReview(sourceCwd,{commit:effectiveBaseCommit});
    try {
      if(fs.realpathSync(sourceCwd)!==sourceCwd || fs.realpathSync(finalWorkdir)!==finalWorkdir)
        throw new Error('交接目录已变化。');
      const snap=review.patch();
      if(snap.files.length || snap.nested.length ||
          physicalMismatch(sourceCwd,snap.blobs,ignoredPaths(sourceCwd)) ||
          physicalMismatch(finalWorkdir,snap.blobs))
        throw new Error('原地文件与工作树基线无法逐字节核对，请检查执行权限、换行转换和 Git 过滤器。');
      if(opts.sharedInput)inheritedTree=checkedGit(wtPath,['rev-parse','HEAD^{tree}']).trim();
    } catch(err) {
      removeWorktreeIfManaged(opts.dataDir,wtPath,sourceCwd);
      throw new Error('无法确认原地代码快照。'+String(err).slice(0,200));
    } finally {review.close();}
  }

  return {
    sourceCwd,
    workdir: finalWorkdir,
    workspaceKind: 'worktree',
    worktreeIdentity: worktreeIdentity(sourceCwd,finalWorkdir),
    baseCommit: effectiveBaseCommit, inheritedTree,
  };
}

// Git's tree only reports gitlinks, not an independent repository created
// inside an already tracked folder. Check every physical directory, without
// following symlinks. An unreadable subtree must prevent removal.
function nestedGitMarkers(root: string): string[] {
  const pending = [root];
  const found: string[] = [];
  while (pending.length) {
    const dir = pending.pop()!;
    const entries = fs.readdirSync(dir, {withFileTypes: true});
    if (dir !== root && entries.some(entry => entry.name.toLowerCase() === '.git')) {
      found.push(path.relative(root, dir).split(path.sep).join('/'));
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name === '.git') continue;
      pending.push(path.join(dir, entry.name));
    }
  }
  return found;
}

export function removeWorktreeIfManaged(dataDir: string, workdir: string, sourceCwd: string): boolean {
  const wtRoot = path.resolve(path.join(dataDir, 'worktrees'));
  const resolved = path.resolve(workdir);
  if (!resolved.startsWith(wtRoot + path.sep)) return false;
  const gitRoot = findGitRoot(sourceCwd);
  // Find the top-level worktree folder right under wtRoot
  const rel = path.relative(wtRoot, resolved);
  const topDir = path.join(wtRoot, rel.split(path.sep)[0]);
  if (!fs.existsSync(topDir)) return false;
  if (!gitRoot || !/^wt-[a-f0-9]{14}$/.test(path.basename(topDir)) || fs.lstatSync(topDir).isSymbolicLink()) return false;
  try {
    if (!fs.lstatSync(path.join(topDir, '.git')).isFile() || nestedGitMarkers(topDir).length) return false;
  } catch { return false; }
  const removed = runGit(gitRoot, ['worktree', 'remove', '--force', topDir]);
  return removed.ok && !fs.existsSync(topDir);
}

export type WorktreeAction = 'preview' | 'preview_discard' | 'apply' | 'apply_and_cleanup' | 'discard';

export interface WorktreeResult {
  ok: boolean;
  appliedFiles: string[];
  message: string;
  files?: DiffFile[];
  warning?: string;
  fingerprint?: string;
  target?: string;
}

interface WorktreeOptions {
  dataDir: string;
  workdir: string;
  sourceCwd: string;
  baseCommit: string;
  action: WorktreeAction;
  fingerprint?: string;
  sign: (digest: string) => string;
  beforeApply?: (files:string[],prefix:string,blobs:Map<string,GitBlob>)=>string|undefined;
}

function failWorktree(message: string): WorktreeResult {
  return { ok: false, appliedFiles: [], message: message + ' 已保留隔离工作树。' };
}

function checkedGit(cwd: string, args: string[]): string {
  const result = runGit(cwd, args);
  if (!result.ok) throw new Error(result.stderr.trim().slice(0, 320) || 'Git 预检失败。');
  return result.stdout;
}

// Check the exact receiving files, including mode and symlink targets. A different
// file elsewhere in the main workspace need not invalidate the user's confirmation.
function hashTarget(hash: crypto.Hash, root: string, file: string, replacing: Set<string>,
  replacedDirectory: boolean) {
  // Children of a file being replaced cannot exist yet (lstat would fail
  // with ENOTDIR). Their parent is covered by the deletion in this patch.
  for (let i = file.indexOf('/'); i >= 0; i = file.indexOf('/', i+1)) {
    if (replacing.has(file.slice(0,i))) return;
  }
  const name = path.join(root, file);
  const stat = fs.lstatSync(name, { throwIfNoEntry: false });
  hash.update(JSON.stringify([file, stat?.mode, stat?.size]));
  if (!stat) return;
  if (replacedDirectory && stat.isDirectory()) return; // Each descendant is hashed separately.
  if (stat.isSymbolicLink()) {
    hash.update(fs.readlinkSync(name, { encoding: 'buffer' }));
  } else if (stat.isFile()) {
    const handle = fs.openSync(name, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    try {
      const buffer = Buffer.allocUnsafe(64 * 1024);
      let count = 0, crlf = false, lastCR = false;
      while ((count = fs.readSync(handle, buffer))) {
        const bytes = buffer.subarray(0, count);
        hash.update(bytes);
        crlf ||= (lastCR && bytes[0] === 10) || bytes.includes('\r\n');
        lastCR = bytes[count - 1] === 13;
      }
      return crlf;
    } finally { fs.closeSync(handle); }
  } else {
    throw new Error('主目录的目标路径不是普通文件或符号链接。');
  }
}

// A clean patch preflight alone does not guarantee the bytes Git writes.
// Pin implicit line endings for this command only. Explicit filters and
// encodings must not be silently bypassed, including newly added attributes.
const applyArgs = ['-c','core.autocrlf=false','-c','core.eol=lf','apply'];

function conversionRisk(root:string, files:string[], crlf:Set<string>):string | undefined {
  const attrs=['filter','working-tree-encoding','ident','eol','text','crlf'];
  const res=runGit(root,['check-attr','-z','--stdin',...attrs],files.join('\0')+'\0');
  const rows=res.stdout.split('\0');
  if(!res.ok || rows.length!==files.length*attrs.length*3+1)
    throw new Error('无法核实目标文件的 Git 转换规则。');
  for(let i=0;i<rows.length-1;i+=3){
    const file=rows[i], name=rows[i+1], value=rows[i+2];
    if(value==='unspecified' || value==='unset')continue;
    if(name==='text' || name==='crlf' || name==='eol'){
      if(value!=='crlf' && !crlf.has(file))continue;
    }
    return file;
  }
}

export function applyWorktreeToMain(opts: WorktreeOptions): WorktreeResult {
  if (opts.action === 'apply_and_cleanup') return failWorktree('请更新面板，分别预览合回和清理操作。');
  const wtRoot = path.resolve(path.join(opts.dataDir, 'worktrees'));
  const resolvedWorkdir = path.resolve(opts.workdir);
  if (!resolvedWorkdir.startsWith(wtRoot + path.sep) || !fs.existsSync(resolvedWorkdir) ||
      resolveRealOrAbs(resolvedWorkdir) !== resolvedWorkdir || resolveRealOrAbs(opts.sourceCwd) !== opts.sourceCwd) {
    return failWorktree('工作树或目标路径已发生变化。');
  }
  const main = findGitRoot(opts.sourceCwd);
  const wt = findGitRoot(resolvedWorkdir);
  if (!main || !wt) return failWorktree('无法定位主仓库或 Worktree 的 Git 根目录。');
  const subdir = path.relative(main, opts.sourceCwd);
  const commonDir = (root: string) => runGit(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']).stdout.trim();
  const common = commonDir(main);
  const admin = runGit(wt, ['rev-parse', '--absolute-git-dir']).stdout.trim();
  if (!common || common !== commonDir(wt) || subdir !== path.relative(wt, opts.workdir) ||
      path.dirname(wt) !== resolveRealOrAbs(wtRoot) || !/^wt-[a-f0-9]{14}$/.test(path.basename(wt)) ||
      path.dirname(admin) !== path.join(common, 'worktrees') || resolveRealOrAbs(admin) !== admin ||
      !/^[0-9a-f]{40,64}$/.test(opts.baseCommit)) {
    return failWorktree('工作树与原始仓库、基线或子目录不匹配。');
  }
  const lock = resolveRealOrAbs(main);
  if (applyingMainRepos.has(lock)) return failWorktree('主仓库正在合回另一份变更，请稍后重试。');
  applyingMainRepos.add(lock);
  try {
    return reviewWorktree(opts, main, wt, admin, subdir);
  } catch (error) {
    return failWorktree('工作树操作失败。' + String(error).slice(0, 400));
  } finally {
    applyingMainRepos.delete(lock);
  }
}

// Git's clean filters and case folding may hide the only copy of a file.
// Verify byte-for-byte against the private index before allowing removal.
function physicalMismatch(root:string, blobs:Map<string,GitBlob>, ignored?:Set<string>): string | undefined {
  const remaining = new Map(blobs);
  const pending = [''];
  const chunk = Buffer.allocUnsafe(128*1024);
  let budget = 512*1024*1024;
  while (pending.length) {
    const dir = pending.pop()!;
    for (const name of fs.readdirSync(path.join(root,dir))) {
      if (!dir && name==='.git') continue;
      const rel=path.join(dir,name);
      if(ignored?.has(rel))continue;
      const file=path.join(root,rel);
      const st=fs.lstatSync(file);
      if (st.isDirectory()) { pending.push(rel); continue; }
      const blob=remaining.get(rel);
      if (!blob || (budget-=st.size)<0 || !matchesBlob(file,st,blob,chunk))return rel;
      remaining.delete(rel);
    }
  }
  return remaining.keys().next().value;
}

export function matchesBlob(file:string,st:fs.Stats,blob:GitBlob,chunk:Buffer):boolean {
  const mode=st.isSymbolicLink()?'120000':st.isFile()?(st.mode&0o100?'100755':'100644'):'';
  if (blob.mode!==mode) return false;
  const {oid}=blob;
  const hash=crypto.createHash(oid.length===64?'sha256':'sha1');
  hash.update('blob '+st.size+'\0');
  if(st.isSymbolicLink())hash.update(fs.readlinkSync(file,{encoding:'buffer'}));
  else {
    const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
    try {
      const opened=fs.fstatSync(fd);
      if(!opened.isFile() || opened.dev!==st.dev || opened.ino!==st.ino) return false;
      for(let left=st.size;left>0;){
        const n=fs.readSync(fd,chunk,0,Math.min(left,chunk.length),null);
        if(!n)return false;
        hash.update(chunk.subarray(0,n));
        left-=n;
      }
      if(fs.fstatSync(fd).ctimeMs!==st.ctimeMs)return false;
    } finally {fs.closeSync(fd);}
  }
  if(hash.digest('hex')!==oid)return false;
  return true;
}

// The apply API is synchronous. Read the producer's private Git tree again
// at preview and confirmation, including untracked files and mode bits.
export function verifyInheritedTree(workdir:string, baseCommit:string, expected:string):void {
  const root=findGitRoot(workdir);
  if(!root || !expected)throw new Error('无法核对上游工作树。');
  const review=startGitReview(root,{commit:baseCommit});
  try {
    const snapshot=review.patch();
    if(snapshot.tree!==expected || physicalMismatch(root,snapshot.blobs,ignoredPaths(root)))
      throw new Error('上游工作树内容已变化，请重新核对代码来源。');
  } finally { review.close(); }
}

function ignoredPaths(root:string):Set<string> {
  return new Set(checkedGit(root,['ls-files','--others','--ignored','--exclude-standard','--directory','-z'])
    .split('\0').filter(Boolean).map(n=>n.replace(/\/$/,'')));
}

// After successive approvals even a non-empty change can disappear from the
// cumulative patch. Keep the last approved file modes beside that patch. A
// pre-upgrade worktree may only have the patch, which review.patch restores.
const MODE_LIMIT = 16 * 1024 * 1024;
const patchDigest = (data:Buffer)=>crypto.createHash('sha256').update(data).digest('hex');

function readAppliedModes(file:string, patch:Buffer|undefined, modes:Map<string,string>) {
  const st=fs.lstatSync(file,{throwIfNoEntry:false});
  if(!st)return;
  const invalid=()=>new Error('上次合回的文件权限记录不可用。');
  if(!patch || !st.isFile() || st.size>MODE_LIMIT)throw invalid();
  const saved=JSON.parse(fs.readFileSync(file,'utf8'));
  if(saved?.digest!==patchDigest(patch) || !Array.isArray(saved.modes))throw invalid();
  for(const entry of saved.modes){
    if(!Array.isArray(entry) || entry.length!==2)throw invalid();
    const [name,mode]=entry;
    if(typeof name!=='string' || !name || path.normalize(name)!==name || path.isAbsolute(name) ||
        hasParentTraversal(name) || isGitMetadataPath(name) ||
        (mode!=='100644' && mode!=='100755') || (modes.has(name) && modes.get(name)!==mode))throw invalid();
    modes.set(name,mode);
  }
}

function reviewWorktree(opts: WorktreeOptions, main: string, wt: string, admin: string, subdir: string): WorktreeResult {
  const discard = opts.action === 'preview_discard' || opts.action === 'discard';
  const previewing = opts.action === 'preview' || opts.action === 'preview_discard';
  const prefix = subdir ? subdir.split(path.sep).join('/') + '/' : '';
  const list = (...args: string[]) => checkedGit(wt, args).split('\0').filter(Boolean);
  if (prefix) {
    const paths = [...list('diff', '--no-renames', '--name-only', '-z', opts.baseCommit),
      ...list('ls-files', '--others', '--exclude-standard', '-z')];
    if (paths.some(file => !file.startsWith(prefix))) return failWorktree('变更涉及授权子目录之外的路径。');
  }
  // A linked checkout has its own Git administration directory, outside the
  // checkout. Git removes both the approved patch and its mode list with it.
  const checkpoint = path.join(admin, 'agent-supervisor-applied.patch');
  const pending = checkpoint + '.pending';
  const modeFile = checkpoint + '.modes';
  const pendingModes = modeFile + '.pending';
  if (fs.lstatSync(pending, { throwIfNoEntry: false }) || fs.lstatSync(pendingModes, { throwIfNoEntry: false })) {
    return failWorktree('上次合回意外中断，请手动核对主目录并保留工作树中的文件。');
  }
  const stat = fs.lstatSync(checkpoint, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.size > 32 * 1024 * 1024)) return failWorktree('上次合回记录不可用。');
  const prior = stat ? fs.readFileSync(checkpoint) : undefined;
  const review = startGitReview(wt, { commit: opts.baseCommit });
  try {
    // The seed also contains drafts copied from the main checkout. They never
    // appear in the task diff. Check the seed plus any approved edits against
    // main both during preview and again immediately before removal.
    const [subject, parent] = discard
      ? checkedGit(wt, ['show', '-s', '--format=%s%n%P', opts.baseCommit]).trim().split('\n')
      : [];
    const seeded = subject === 'supervisor-worktree-seed';
    if (seeded && !/^[0-9a-f]{40,64}$/.test(parent || '')) return failWorktree('无法核对初始工作区的草稿。');
    const { files, preview, data, nested, tree, indexTree, onlyInIndex, cumulative, seedAndApplied, blobs, appliedModes } = review.patch(prior, seeded ? parent : undefined);
    readAppliedModes(modeFile,prior,appliedModes);
    const hash = crypto.createHash('sha256');
    const head = checkedGit(wt, ['rev-parse', '--verify', 'HEAD']).trim();
    hash.update(JSON.stringify([discard, opts.baseCommit, head, main, wt, subdir, tree, indexTree, Boolean(prior)]));
    hash.update(data);
    const warnings: string[] = [];
    const ignored = list('ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z');
    const unreferenced = Number(checkedGit(wt, ['rev-list', '--count', 'HEAD', '--not', opts.baseCommit,
      '--branches', '--tags', '--remotes']).trim());
    const skipped = list('ls-files', '-v', '-z').filter(entry => /^[a-zS] /.test(entry)).map(entry => entry.slice(2));
    const describe = (kind: string, names: string[]) => {
      if (!names.length) return;
      const visible = names.filter(n => n.startsWith(prefix)).slice(0, 8).map(n => JSON.stringify(n.slice(prefix.length)));
      warnings.push(kind + '共 ' + names.length + ' 项' + (visible.length ? '，包括 ' + visible.join('、') : '') + '。');
    };
    describe('Git 忽略的文件或目录', ignored);
    describe('嵌套仓库或子模块', discard ? [...new Set([...nested, ...nestedGitMarkers(wt)])] : nested);
    describe('与工作区不同的暂存版本', onlyInIndex);
    describe('标为跳过检查的路径', skipped);
    if (unreferenced) warnings.push('有 ' + unreferenced + ' 个新提交没有分支或标签引用。');
    if (prior?.length && !runGit(main, [...applyArgs, '--check', '--reverse', '--whitespace=nowarn', '-'], prior).ok) {
      warnings.push('主目录已变化，无法确认上次合回的改动仍然存在。' + (discard ? '' : '本次仅应用新增差异，请先核对主目录。'));
    }
    if (seedAndApplied?.length && !runGit(main, [...applyArgs, '--check', '--reverse', '--whitespace=nowarn', '-'], seedAndApplied).ok) {
      warnings.push('主目录已变化，无法确认创建工作树时复制的草稿仍然存在。');
    }
    if(discard && !warnings.length){
      for(const [file,expected] of appliedModes){
        if(!file.startsWith(prefix) || isGitMetadataPath(file) || assertNoSymlinkParentEscape(main,file))
          return failWorktree('无法核对主目录的文件权限，请先保留工作树。');
        const stat=fs.lstatSync(path.join(main,file),{throwIfNoEntry:false});
        const actual=stat?.isFile() ? (stat.mode&0o100?'100755':'100644') : '';
        hash.update(JSON.stringify([file,expected,actual]));
        if(actual!==expected){
          warnings.push('主目录文件类型或执行权限已变化，已阻止清理。'+JSON.stringify(file.slice(prefix.length)));
          break;
        }
      }
    }
    if (discard && !warnings.length) {
      const mismatch=physicalMismatch(wt,blobs);
      if(mismatch)warnings.push('磁盘内容无法与 Git 快照逐字节核对，已阻止清理。'+
        (mismatch.startsWith(prefix)?JSON.stringify(mismatch.slice(prefix.length)):'请检查工作树中的其他目录。'));
    }
    const protectedContent = warnings.length > 0;
    if (protectedContent) warnings.push('上述内容无法随补丁完整迁移。请另外保留并手动处理后再清理工作树。');
    let blocked = (discard && protectedContent) || skipped.some(p => p.startsWith(prefix));
    const parentsOf = (kind: 'added' | 'deleted') => {
      const parents = new Set<string>();
      for (const file of preview.files) {
        if (file.kind !== kind) continue;
        for (let i = file.path.indexOf('/'); i >= 0; i = file.path.indexOf('/', i+1)) {
          parents.add(file.path.slice(0,i));
        }
      }
      return parents;
    };
    const addedParents = parentsOf('added');
    const deletedParents = parentsOf('deleted');
    const deleted = new Set(preview.files.filter(f => f.kind === 'deleted').map(f => f.path));
    const replacing = new Set([...deleted].filter(p => addedParents.has(p)));
    const collapsing = new Set(preview.files.filter(f => f.kind === 'added' && deletedParents.has(f.path)).map(f => f.path));
    // Git can replace a tree of tracked files with a single file. Reject
    // unrelated contents (including ignored files) before touching any path.
    const checkContents = (parent: string) => {
      const pending = [parent];
      while (pending.length) {
        const dir = pending.pop()!;
        const absolute = path.join(main,dir);
        if (!fs.lstatSync(absolute).isDirectory()) throw new Error('主目录的待替换路径已变化。');
        for (const entry of fs.readdirSync(absolute,{withFileTypes:true})) {
          const child = dir + '/' + entry.name;
          if (entry.isDirectory() && deletedParents.has(child)) pending.push(child);
          else if (entry.isDirectory() || !deleted.has(child)) {
            throw new Error('要替换的目录包含未列入补丁的内容，请先核对 ' + JSON.stringify(parent));
          }
        }
      }
    };
    const targetCRLF=new Set<string>();
    for (const file of preview.files) {
      if (!file.path.startsWith(prefix) || isGitMetadataPath(file.path)) return failWorktree('变更超出授权范围。');
      // A removed child is no longer addressable in the isolated tree
      // when its parent is now a regular file. Never descend through links.
      const unsafe = assertNoSymlinkParentEscape(wt, file.path, collapsing) ||
        (!discard && assertNoSymlinkParentEscape(main, file.path, replacing));
      if (unsafe) return failWorktree(unsafe);
      if (nested.includes(file.path)) {
        blocked = true;
        continue;
      }
      const belowReplacement = file.kind === 'deleted' && file.path.split('/').slice(0,-1)
        .some((_,i,segments) => collapsing.has(segments.slice(0,i+1).join('/')));
      const remaining = file.kind === 'deleted' && !belowReplacement &&
        fs.lstatSync(path.join(wt, file.path), { throwIfNoEntry: false });
      if (remaining && !(remaining.isDirectory() && replacing.has(file.path))) {
        warnings.push('Git 报告删除但工作树仍有同名文件，请手动核对 ' + JSON.stringify(file.path) + '。');
        blocked = true;
      }
      if (!discard) {
        if (collapsing.has(file.path)) checkContents(file.path);
        if(hashTarget(hash, main, file.path, replacing, collapsing.has(file.path)))targetCRLF.add(file.path);
      }
    }
    // Clean filters can hide changes to a generator's inputs even when
    // the generated output is the only file in the patch.
    if (!discard && !blocked) {
      const scoped = prefix ? new Map([...blobs].filter(([name])=>name.startsWith(prefix))
        .map(([name,blob])=>[name.slice(prefix.length),blob])) : blobs;
      const mismatch = physicalMismatch(opts.workdir, scoped, ignoredPaths(opts.workdir));
      if (mismatch) {
        warnings.push('工作树内容无法与 Git 快照逐字节核对，已阻止合回。请检查换行、过滤器和权限。'+JSON.stringify(mismatch));
        blocked = true;
      }
    }
    if(!discard && files.length && !blocked){
      const risk=conversionRisk(main,files,targetCRLF) ||
        (files.some(file=>path.basename(file)==='.gitattributes') && conversionRisk(wt,files,targetCRLF));
      if(risk){
        blocked=true;
        warnings.push('Git 属性可能转换文件内容，已阻止合回，请人工核对。'+JSON.stringify(risk.slice(prefix.length)));
      }
    }
    if (preview.warning) warnings.push(preview.warning);
    if (discard && preview.files.some(f => f.truncated)) {
      blocked = true;
      warnings.push('预览不完整，请在本机核对并手动清理。');
    }
    if (!discard && files.length && !blocked) {
      const result = runGit(main, [...applyArgs, '--check', '--whitespace=nowarn', '-'], data);
      if (!result.ok) {
        warnings.push('补丁预检失败，主目录未被改动。' + result.stderr.trim().slice(0, 600));
        blocked = true;
      }
    }
    if(!discard && !blocked && files.length){
      const note=opts.beforeApply?.(files,prefix,blobs);
      if(note)warnings.push(note);
    }
    hash.update(JSON.stringify(warnings));
    const fingerprint = opts.sign(hash.digest('hex'));
    const version = tree.slice(0, 10);
    const count = files.length + ' 个文件';
    const message = discard
      ? '清理将移除整个隔离工作树。' + (files.length ? '尚未合回的 ' + count + ' 的改动也将丢失。' : '没有待合回的改动。')
      : !files.length ? (prior ? '此版本已应用，当前没有新增改动。' : '工作树没有可合回的变更。')
      : (prior ? '上次合回后' : '从工作树创建起') + '累计 ' + count + '，包含后续轮次、提交与手动编辑。仅应用补丁，保留工作树。';
    if (previewing) {
      return { ok: true, message, appliedFiles: [], target: discard ? wt : main, files: preview.files,
        warning: warnings.join('\n'), fingerprint: blocked || (!discard && !files.length) ? undefined : fingerprint };
    }
    if (blocked || !opts.fingerprint || opts.fingerprint !== fingerprint) {
      return failWorktree('预览缺失、已变化或存在未处理内容，请重新预览后再确认。');
    }
    if (discard) {
      if (!removeWorktreeIfManaged(opts.dataDir, opts.workdir, opts.sourceCwd)) return failWorktree('清理失败。');
      return { ok: true, appliedFiles: [], message: '已清理隔离 Worktree，主工作区未受影响。' };
    }
    if (!files.length) return { ok: true, appliedFiles: [], message };
    // Leave a marker after a crash between git apply and committing our
    // checkpoint. Replaying a patch with a missing acknowledgement is unsafe.
    for(const file of files){
      const mode=blobs.get(file)?.mode;
      if(mode==='100644' || mode==='100755')appliedModes.set(file,mode);
      else appliedModes.delete(file);
    }
    const modeData=JSON.stringify({digest:patchDigest(cumulative),modes:[...appliedModes]});
    if(Buffer.byteLength(modeData)>MODE_LIMIT)return failWorktree('合回文件过多，无法保存权限记录。');
    fs.writeFileSync(pending, cumulative, { flag: 'wx', mode: 0o600 });
    fs.writeFileSync(pendingModes, modeData, {flag:'wx',mode:0o600});
    const applied = runGit(main, [...applyArgs, '--whitespace=nowarn', '-'], data);
    if (!applied.ok) {
      fs.rmSync(pendingModes, { force: true });
      fs.rmSync(pending, { force: true });
      return failWorktree('补丁应用失败，请核对主目录。' + applied.stderr.trim().slice(0, 600));
    }
    try {
      fs.renameSync(pendingModes, modeFile);
      fs.renameSync(pending, checkpoint);
    } catch {
      return { ok: false, appliedFiles: files, message: '主目录已应用补丁，但保存合回记录失败。请核对两个目录，勿重复合回。' };
    }
    return { ok: true, appliedFiles: files, message: '已应用 ' + count + '，保留隔离工作树。版本 ' + version };
  } finally {
    review.close();
  }
}

export function countPatchStats(patch: string): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  let inHunk = false;
  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) {
      inHunk = false;
      continue;
    }
    if (line.startsWith('@@ ')) {
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith('\\ ')) continue;
    if (line.startsWith('+')) additions += 1;
    else if (line.startsWith('-')) deletions += 1;
  }
  return { additions, deletions };
}

export function collectGitDiff(dir: string, baseCommit?: string): DiffFile[] {
  return inspectGitDiff(dir, baseCommit).files;
}

export function mergeDiffLists(nativeDiffs: DiffFile[], gitDiffs: DiffFile[]): DiffFile[] {
  const byPath = new Map<string, DiffFile>();
  // Start with native diffs as baseline, then let fresh authoritative gitDiffs take precedence on matching paths
  for (const d of nativeDiffs) {
    if (!d.path) continue;
    byPath.set(d.path, d);
  }
  for (const d of gitDiffs) {
    if (!d.path) continue;
    const existing = byPath.get(d.path);
    if (!existing || (d.patch && d.patch.length > 0)) {
      byPath.set(d.path, d);
    }
  }
  return Array.from(byPath.values());
}

export function shortHash(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex').slice(0, 14);
}

export function detectGitBranch(cwd: string): string {
  const res = runGit(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']);
  return res.ok ? res.stdout.trim() : '';
}

function isExecutableSync(filePath: string): boolean {
  try {
    fs.accessSync(filePath, process.platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK);
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

async function isExecutableAsync(filePath: string): Promise<boolean> {
  try {
    await fs.promises.access(filePath, process.platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK);
    const st = await fs.promises.stat(filePath);
    return st.isFile();
  } catch {
    return false;
  }
}

function buildExecutableCandidates(name: string, extraPaths: string[] = []): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (p: string) => {
    if (!p || seen.has(p)) return;
    seen.add(p);
    out.push(p);
  };
  const pathEnv = process.env.PATH || '';
  const sep = process.platform === 'win32' ? ';' : ':';
  for (const dir of pathEnv.split(sep)) {
    const trimmed = dir.trim();
    if (!trimmed) continue;
    add(path.join(trimmed, name));
    if (process.platform === 'win32' && !/\.(exe|cmd|bat)$/i.test(name)) {
      add(path.join(trimmed, `${name}.exe`));
      add(path.join(trimmed, `${name}.cmd`));
    }
  }
  const home = os.homedir();
  for (const p of extraPaths) add(p);
  add(path.join(home, '.bun', 'bin', name));
  add(path.join(home, '.opencode', 'bin', name));
  add(path.join(home, '.local', 'bin', name));
  add(path.join(home, '.npm-global', 'bin', name));
  add(`/usr/local/bin/${name}`);
  add(`/usr/bin/${name}`);
  return out;
}

export function resolveExecutable(name: string, envOverride?: string, extraPaths: string[] = []): string | null {
  if (envOverride && isExecutableSync(envOverride)) return envOverride;
  for (const c of buildExecutableCandidates(name, extraPaths)) {
    if (isExecutableSync(c)) return c;
  }
  if (process.platform === 'win32') {
    try {
      const out = execFileSync('where', [name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      const first = out.split(/\r?\n/)[0]?.trim();
      if (first && fs.existsSync(first)) return first;
    } catch {
      // ignore
    }
  }
  return null;
}

export async function resolveExecutableAsync(
  name: string,
  envOverride?: string,
  extraPaths: string[] = [],
): Promise<string | null> {
  if (envOverride && (await isExecutableAsync(envOverride))) return envOverride;
  for (const c of buildExecutableCandidates(name, extraPaths)) {
    if (await isExecutableAsync(c)) return c;
  }
  if (process.platform === 'win32') {
    return new Promise((resolve) => {
      execFile('where', [name], { encoding: 'utf8', timeout: 3000, windowsHide: true }, (err, stdout) => {
        if (err || !stdout) return resolve(null);
        const first = stdout.split(/\r?\n/)[0]?.trim();
        resolve(first && fs.existsSync(first) ? first : null);
      });
    });
  }
  return null;
}
