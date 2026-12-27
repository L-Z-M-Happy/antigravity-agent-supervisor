import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import type { DiffFile, TaskMode, WorkspaceKind, WorkspaceMode } from './types.js';
import { gitEnvironment, inspectGitDiff, startGitReview } from './git-review.js';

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
function assertNoSymlinkParentEscape(rootDir: string, relPath: string, allowLeafSymlink = true): string | null {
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
      if (st.isSymbolicLink() && (!isLeaf || !allowLeafSymlink)) {
        return `检测到符号链接目录穿越风险（${segments.slice(0, i + 1).join('/')}），已中止应用。`;
      }
      if (!isLeaf && !st.isDirectory()) {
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
  const res = spawnSync('git', ['-C', cwd, ...args], {
    input,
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
}): WorkspacePlan {
  let sourceCwd = opts.requestedCwd?.trim();
  if (!sourceCwd) {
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

  const headCommit = getHeadCommit(gitRoot);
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
  if (!hasConflict) {
    const scope = relSubdir ? ['--', ':(literal)' + relSubdir.split(path.sep).join('/')] : [];
    const failSeed = (reason: string): never => {
      removeWorktreeIfManaged(opts.dataDir, wtPath, sourceCwd);
      throw new Error('复制工作区基线失败，派单未启动。' + reason.slice(0, 240));
    };
    let seededAny = false;
    const patchRes = spawnSync(
      'git',
      ['-C', gitRoot, '-c', 'core.quotepath=false', 'diff', '--no-color', '--binary', '--src-prefix=a/', '--dst-prefix=b/', '--no-ext-diff', '--no-textconv', headCommit, ...scope],
      { env: gitEnvironment(), maxBuffer: 24 * 1024 * 1024, windowsHide: true },
    );
    if (patchRes.status !== 0) failSeed(patchRes.stderr?.toString() || 'Git 补丁超出限制');
    if (patchRes.stdout && patchRes.stdout.length > 0) {
      const appliedSeed = spawnSync('git', ['-C', wtPath, 'apply', '--whitespace=nowarn', '-'], {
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
  return {
    sourceCwd,
    workdir: finalWorkdir,
    workspaceKind: 'worktree',
    baseCommit: effectiveBaseCommit,
  };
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
  const removed = runGit(gitRoot, ['worktree', 'remove', '--force', topDir]);
  return removed.ok && !fs.existsSync(topDir);
}

export function applyWorktreeToMain(opts: {
  dataDir: string;
  workdir: string;
  sourceCwd: string;
  baseCommit?: string;
}): { ok: boolean; appliedFiles: string[]; message: string } {
  const wtRoot = path.resolve(path.join(opts.dataDir, 'worktrees'));
  const resolvedWorkdir = path.resolve(opts.workdir);
  if (!resolvedWorkdir.startsWith(wtRoot + path.sep)) {
    return { ok: false, appliedFiles: [], message: '目标目录不是由 Agent监管器 托管的隔离 Worktree。' };
  }
  if (!fs.existsSync(resolvedWorkdir)) {
    return { ok: false, appliedFiles: [], message: '该隔离 Worktree 目录已不存在。' };
  }
  const mainGitRoot = findGitRoot(opts.sourceCwd);
  const wtGitRoot = findGitRoot(resolvedWorkdir);
  if (!mainGitRoot || !wtGitRoot) {
    return { ok: false, appliedFiles: [], message: '无法定位主仓库或 Worktree 的 Git 根目录。' };
  }
  const subdir = path.relative(mainGitRoot, opts.sourceCwd);
  const wtSubdir = path.relative(wtGitRoot, opts.workdir);
  const commonDir = (root: string) => runGit(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']).stdout.trim();
  const mainCommon = commonDir(mainGitRoot);
  if (!mainCommon || mainCommon !== commonDir(wtGitRoot) || subdir !== wtSubdir ||
      path.dirname(wtGitRoot) !== resolveRealOrAbs(wtRoot) || !/^wt-[a-f0-9]{14}$/.test(path.basename(wtGitRoot))) {
    return { ok: false, appliedFiles: [], message: '工作树与原始仓库或子目录不匹配，已拒绝合回。' };
  }
  if (subdir) {
    const tracked = runGit(wtGitRoot, ['diff', '--no-renames', '--name-only', '-z', opts.baseCommit || 'HEAD']);
    const untracked = runGit(wtGitRoot, ['ls-files', '--others', '--exclude-standard', '-z']);
    const paths = (tracked.stdout + untracked.stdout).split('\0').filter(Boolean);
    if (!tracked.ok || !untracked.ok || paths.some(f => !f.startsWith(subdir.split(path.sep).join('/') + '/'))) {
      return { ok: false, appliedFiles: [], message: '变更涉及授权子目录之外的路径，或范围无法验证。已保留工作树。' };
    }
  }
  const realMainRoot = resolveRealOrAbs(mainGitRoot);
  if (applyingMainRepos.has(realMainRoot)) {
    return { ok: false, appliedFiles: [], message: '该主仓库正在执行另一次 Worktree 合回，请稍后重试。' };
  }
  applyingMainRepos.add(realMainRoot);
  try {
    return applyWorktreeToMainLocked(mainGitRoot, wtGitRoot, subdir, opts.baseCommit);
  } finally {
    applyingMainRepos.delete(realMainRoot);
  }
}

function applyWorktreeToMainLocked(
  mainGitRoot: string, wtGitRoot: string, subdir: string, baseCommit?: string,
): { ok: boolean; appliedFiles: string[]; message: string } {
  const fail = (message: string) => ({ ok: false, appliedFiles: [], message: message + ' 已保留隔离工作树。' });
  if (!baseCommit || !/^[0-9a-f]{40,64}$/.test(baseCommit)) return fail('缺少有效的工作树创建基线。');
  // Include new files in the same checked binary patch. Never apply a tracked
  // patch first and subsequently try to copy new files one by one.
  const review = startGitReview(wtGitRoot, { commit: baseCommit });
  try {
    const { files, data } = review.patch();
    const prefix = subdir ? subdir.split(path.sep).join('/') + '/' : '';
    for (const file of files) {
      if (!file.startsWith(prefix) || isGitMetadataPath(file)) return fail('变更超出授权范围。');
      const unsafe = assertNoSymlinkParentEscape(mainGitRoot, file) || assertNoSymlinkParentEscape(wtGitRoot, file);
      if (unsafe) return fail(unsafe);
    }
    if (!files.length) return { ok: true, appliedFiles: [], message: '工作树没有需要合回的变更。' };
    for (const check of [true, false]) {
      const result = runGit(mainGitRoot, ['apply', ...(check ? ['--check'] : []), '--whitespace=nowarn', '-'], data);
      if (!result.ok) {
        const action = check ? '补丁预检失败，主目录未被改动。' : '补丁应用失败，请核对主目录。';
        return fail(action + result.stderr.trim().slice(0, 600));
      }
    }
    return { ok: true, appliedFiles: files, message: '已将 ' + files.length + ' 个文件的变更应用回主工作区。' };
  } catch (error) {
    return fail('工作树合回失败。' + String(error).slice(0, 400));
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
