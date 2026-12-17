import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import type { DiffFile, TaskMode, WorkspaceKind, WorkspaceMode } from './types.js';

const MAX_DIFF_FILES = 60;
const MAX_PATCH_CHARS_PER_FILE = 28_000;
const MAX_TOTAL_DIFF_CHARS = 220_000;
const EMPTY_TREE_SHA = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

function hasParentTraversal(relPath: string): boolean {
  return relPath.split(/[\\/]/).includes('..');
}

function runGit(cwd: string, args: string[], input?: Buffer | string): { ok: boolean; stdout: string; stderr: string } {
  const res = spawnSync('git', ['-C', cwd, ...args], {
    input,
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
  const pa = path.resolve(a);
  const pb = path.resolve(b);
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
    let seededAny = false;
    const patchRes = spawnSync(
      'git',
      ['-C', gitRoot, '-c', 'core.quotepath=false', 'diff', '--no-color', '--binary', '--src-prefix=a/', '--dst-prefix=b/', headCommit],
      { maxBuffer: 24 * 1024 * 1024, windowsHide: true },
    );
    if (patchRes.status === 0 && patchRes.stdout && patchRes.stdout.length > 0) {
      const appliedSeed = spawnSync('git', ['-C', wtPath, 'apply', '--whitespace=nowarn', '-'], {
        input: patchRes.stdout,
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
      });
      if (appliedSeed.status === 0) seededAny = true;
    }
    // Copy untracked (non-ignored) files
    const untracked = runGit(gitRoot, ['ls-files', '--others', '--exclude-standard', '-z']);
    if (untracked.ok && untracked.stdout) {
      for (const rel of untracked.stdout.split('\0')) {
        if (!rel || hasParentTraversal(rel) || rel.startsWith('.git')) continue;
        const src = path.join(gitRoot, rel);
        const dst = path.join(wtPath, rel);
        try {
          const st = fs.lstatSync(src);
          if (st.isSymbolicLink()) {
            fs.mkdirSync(path.dirname(dst), { recursive: true });
            fs.symlinkSync(fs.readlinkSync(src), dst);
            seededAny = true;
          } else if (st.isFile() && st.size <= 10 * 1024 * 1024) {
            fs.mkdirSync(path.dirname(dst), { recursive: true });
            fs.copyFileSync(src, dst);
            seededAny = true;
          }
        } catch {
          // ignore individual copy failures
        }
      }
    }
    if (seededAny) {
      const addAll = runGit(wtPath, ['add', '-A']);
      if (addAll.ok) {
        const seedCommit = runGit(wtPath, [
          '-c', 'user.name=Agent Supervisor',
          '-c', 'user.email=supervisor@local',
          'commit', '--no-verify', '-q', '-m', 'supervisor-worktree-seed',
        ]);
        if (seedCommit.ok) {
          const seedSha = getHeadCommit(wtPath);
          if (seedSha) effectiveBaseCommit = seedSha;
        }
      }
    }
  }

  const finalWorkdir = relSubdir && relSubdir !== '.' ? path.join(wtPath, relSubdir) : wtPath;
  return {
    sourceCwd,
    workdir: fs.existsSync(finalWorkdir) ? finalWorkdir : wtPath,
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
  if (gitRoot) {
    runGit(gitRoot, ['worktree', 'remove', '--force', topDir]);
  }
  try {
    fs.rmSync(topDir, { recursive: true, force: true });
  } catch {
    // fall through to existence check
  }
  // Report success only when the managed worktree directory is actually gone.
  return !fs.existsSync(topDir);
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

  const ref = opts.baseCommit?.trim() || getHeadCommit(wtGitRoot);
  const diffArgs = ['-c', 'core.quotepath=false', 'diff', '--no-color', '--binary', '--src-prefix=a/', '--dst-prefix=b/'];
  if (ref) diffArgs.push(ref);
  const patchRes = spawnSync('git', ['-C', wtGitRoot, ...diffArgs], {
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
  });
  if (patchRes.status !== 0) {
    return { ok: false, appliedFiles: [], message: `生成 Worktree 补丁失败：${patchRes.stderr?.toString('utf8') || ''}` };
  }
  const patchBuf = patchRes.stdout || Buffer.alloc(0);

  // Collect untracked new files inside worktree
  const untrackedRes = runGit(wtGitRoot, ['ls-files', '--others', '--exclude-standard', '-z']);
  const untrackedFiles =
    untrackedRes.ok && untrackedRes.stdout
      ? untrackedRes.stdout.split('\0').filter((rel) => rel && !hasParentTraversal(rel) && !rel.startsWith('.git'))
      : [];

  if (patchBuf.length === 0 && untrackedFiles.length === 0) {
    return { ok: true, appliedFiles: [], message: 'Worktree 中没有需要应用回主工作区的变更。' };
  }

  // Dry-run conflict check before modifying main working tree!
  if (patchBuf.length > 0) {
    const check = spawnSync('git', ['-C', mainGitRoot, 'apply', '--check', '--whitespace=nowarn', '-'], {
      input: patchBuf,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
    });
    if (check.status !== 0) {
      const detail = (check.stderr?.toString('utf8') || '').trim().slice(0, 600);
      return {
        ok: false,
        appliedFiles: [],
        message: `主工作区存在补丁冲突，已中止应用（主目录未被改动）：\n${detail || 'git apply --check failed'}`,
      };
    }
  }

  // Pre-validate all untracked files (size, type, conflict) BEFORE applying anything so cleanup never loses files
  for (const rel of untrackedFiles) {
    const src = path.join(wtGitRoot, rel);
    const dst = path.join(mainGitRoot, rel);
    let srcSt: fs.Stats;
    try {
      srcSt = fs.lstatSync(src);
    } catch {
      return { ok: false, appliedFiles: [], message: `无法读取 Worktree 新文件 ${rel}，已中止应用。` };
    }
    if (srcSt.isFile() && srcSt.size > 20 * 1024 * 1024) {
      return { ok: false, appliedFiles: [], message: `Worktree 新文件 ${rel} 超过 20 MB，已中止自动应用以防丢失。` };
    }
    if (!srcSt.isFile() && !srcSt.isSymbolicLink()) {
      return { ok: false, appliedFiles: [], message: `Worktree 中存在非普通文件对象 ${rel}，请手动检查后再清理。` };
    }
    let dstSt: fs.Stats | null = null;
    try {
      dstSt = fs.lstatSync(dst);
    } catch {
      dstSt = null;
    }
    if (dstSt) {
      try {
        if (srcSt.isSymbolicLink() && dstSt.isSymbolicLink()) {
          if (fs.readlinkSync(src) !== fs.readlinkSync(dst)) {
            return { ok: false, appliedFiles: [], message: `符号链接冲突：主工作区已存在不同指向的 ${rel}，已中止应用。` };
          }
        } else if (srcSt.isFile() && dstSt.isFile()) {
          if (!fs.readFileSync(src).equals(fs.readFileSync(dst))) {
            return {
              ok: false,
              appliedFiles: [],
              message: `新文件冲突：主工作区已存在不同内容的 ${rel}，已中止应用以防覆盖。`,
            };
          }
        } else {
          return { ok: false, appliedFiles: [], message: `路径类型冲突：主工作区已存在 ${rel}，已中止应用。` };
        }
      } catch {
        return { ok: false, appliedFiles: [], message: `检查目标文件 ${rel} 失败，已中止应用。` };
      }
    }
  }

  const appliedFiles = new Set<string>();
  if (patchBuf.length > 0) {
    const apply = spawnSync('git', ['-C', mainGitRoot, 'apply', '--whitespace=nowarn', '-'], {
      input: patchBuf,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
    });
    if (apply.status !== 0) {
      return {
        ok: false,
        appliedFiles: [],
        message: `应用补丁失败：${(apply.stderr?.toString('utf8') || '').trim().slice(0, 500)}`,
      };
    }
    const statRes = runGit(wtGitRoot, ['-c', 'core.quotepath=false', 'diff', '--name-only', '-z', ...(ref ? [ref] : [])]);
    if (statRes.ok) {
      for (const f of statRes.stdout.split('\0').filter(Boolean)) appliedFiles.add(f);
    }
  }

  for (const rel of untrackedFiles) {
    const src = path.join(wtGitRoot, rel);
    const dst = path.join(mainGitRoot, rel);
    try {
      const st = fs.lstatSync(src);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      if (st.isSymbolicLink()) {
        try {
          fs.rmSync(dst, { force: true });
        } catch {
          // ignore
        }
        fs.symlinkSync(fs.readlinkSync(src), dst);
        appliedFiles.add(rel);
      } else if (st.isFile()) {
        fs.copyFileSync(src, dst);
        appliedFiles.add(rel);
      }
    } catch (err) {
      return {
        ok: false,
        appliedFiles: Array.from(appliedFiles),
        message: `复制新文件 ${rel} 回主工作区失败（Worktree 已保留未删除）：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  const list = Array.from(appliedFiles);
  return {
    ok: true,
    appliedFiles: list,
    message: `已成功将 ${list.length} 个文件的 Worktree 改动应用回主工作区（${mainGitRoot}）。`,
  };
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

function unquoteGitPath(raw: string): string {
  const s = raw.trim();
  if (s.startsWith('"') && s.endsWith('"')) {
    try {
      return JSON.parse(s) as string;
    } catch {
      return s.slice(1, -1);
    }
  }
  return s;
}

function extractDiffPaths(lines: string[]): { oldPath: string; newPath: string } {
  let oldPath = '';
  let newPath = '';
  for (const line of lines.slice(1, 20)) {
    if (line.startsWith('@@ ')) break;
    if (line.startsWith('rename from ')) oldPath = unquoteGitPath(line.slice('rename from '.length));
    else if (line.startsWith('rename to ')) newPath = unquoteGitPath(line.slice('rename to '.length));
    else if (line.startsWith('--- a/')) oldPath = unquoteGitPath(line.slice('--- a/'.length));
    else if (line.startsWith('--- "a/')) oldPath = unquoteGitPath('"' + line.slice('--- "a/'.length));
    else if (line.startsWith('+++ b/')) newPath = unquoteGitPath(line.slice('+++ b/'.length));
    else if (line.startsWith('+++ "b/')) newPath = unquoteGitPath('"' + line.slice('+++ "b/'.length));
  }
  if (!oldPath && !newPath) {
    const header = lines[0] || '';
    const m = header.match(/^diff --git (?:"?a\/(.+?)"?) (?:"?b\/(.+?)"?)$/);
    if (m) {
      oldPath = m[1] || '';
      newPath = m[2] || oldPath;
    }
  }
  return { oldPath, newPath: newPath || oldPath };
}

function splitUnifiedDiffByFile(rawDiff: string): DiffFile[] {
  const files: DiffFile[] = [];
  if (!rawDiff.trim()) return files;
  const chunks = rawDiff.split(/^diff --git /m).filter(Boolean);
  let totalChars = 0;

  for (const chunk of chunks) {
    if (files.length >= MAX_DIFF_FILES || totalChars >= MAX_TOTAL_DIFF_CHARS) break;
    const fullChunk = 'diff --git ' + chunk;
    const lines = fullChunk.split('\n');
    const { oldPath, newPath } = extractDiffPaths(lines);

    let kind: DiffFile['kind'] = 'modified';
    if (fullChunk.includes('\nnew file mode ') || fullChunk.includes('\n--- /dev/null\n')) {
      kind = 'added';
    } else if (fullChunk.includes('\ndeleted file mode ') || fullChunk.includes('\n+++ /dev/null\n')) {
      kind = 'deleted';
    } else if (fullChunk.includes('\nrename from ') || (oldPath && newPath && oldPath !== newPath)) {
      kind = 'renamed';
    }

    const stats = countPatchStats(fullChunk);
    let patch = fullChunk;
    let truncated = false;
    if (patch.length > MAX_PATCH_CHARS_PER_FILE) {
      patch = patch.slice(0, MAX_PATCH_CHARS_PER_FILE) + '\n... [diff truncated]';
      truncated = true;
    }
    totalChars += patch.length;
    files.push({
      path: newPath || oldPath,
      oldPath: kind === 'renamed' ? oldPath : undefined,
      kind,
      additions: stats.additions,
      deletions: stats.deletions,
      patch,
      truncated,
      source: 'git',
    });
  }
  return files;
}

export function collectGitDiff(dir: string, baseCommit?: string): DiffFile[] {
  if (!dir || !fs.existsSync(dir)) return [];
  const gitRoot = findGitRoot(dir);
  if (!gitRoot) return [];

  const ref = baseCommit?.trim() || getHeadCommit(gitRoot) || EMPTY_TREE_SHA;
  const diffArgs = [
    '-c',
    'core.quotepath=false',
    'diff',
    '--no-color',
    '--unified=3',
    '--find-renames',
    '--src-prefix=a/',
    '--dst-prefix=b/',
    ref,
  ];
  const tracked = runGit(gitRoot, diffArgs);
  const files = tracked.ok ? splitUnifiedDiffByFile(tracked.stdout) : [];
  const seen = new Set(files.map((f) => f.path));

  // Also include newly created untracked files so reviewers see brand-new files!
  const untracked = runGit(gitRoot, ['ls-files', '--others', '--exclude-standard', '-z']);
  let totalChars = files.reduce((acc, f) => acc + f.patch.length, 0);
  if (untracked.ok && untracked.stdout) {
    for (const rel of untracked.stdout.split('\0')) {
      if (!rel || seen.has(rel)) continue;
      if (files.length >= MAX_DIFF_FILES || totalChars >= MAX_TOTAL_DIFF_CHARS) break;
      const fullPath = path.join(gitRoot, rel);
      try {
        const st = fs.lstatSync(fullPath);
        if (!st.isFile()) continue;
        if (st.size > 256 * 1024) {
          files.push({
            path: rel,
            kind: 'added',
            additions: 0,
            deletions: 0,
            patch: `--- /dev/null\n+++ b/${rel}\n@@ -0,0 +1,1 @@\n+[新文件过大 (${Math.round(st.size / 1024)} KB)，已省略正文预览]`,
            truncated: true,
            source: 'git',
          });
          continue;
        }
        const buf = fs.readFileSync(fullPath);
        // Quick binary check
        if (buf.subarray(0, 4096).includes(0)) {
          files.push({
            path: rel,
            kind: 'added',
            additions: 0,
            deletions: 0,
            patch: `Binary file ${rel} added (${st.size} bytes)`,
            source: 'git',
          });
          continue;
        }
        const text = buf.toString('utf8');
        const contentLines = text.split('\n');
        const header = `diff --git a/${rel} b/${rel}\nnew file mode 100644\n--- /dev/null\n+++ b/${rel}\n@@ -0,0 +1,${contentLines.length} @@\n`;
        let body = contentLines.map((l) => '+' + l).join('\n');
        let truncated = false;
        if (header.length + body.length > MAX_PATCH_CHARS_PER_FILE) {
          body = body.slice(0, MAX_PATCH_CHARS_PER_FILE - header.length) + '\n... [diff truncated]';
          truncated = true;
        }
        const patch = header + body;
        totalChars += patch.length;
        files.push({
          path: rel,
          kind: 'added',
          additions: contentLines.length,
          deletions: 0,
          patch,
          truncated,
          source: 'git',
        });
      } catch {
        // ignore unreadable files
      }
    }
  }
  return files;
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

export function resolveExecutable(name: string, envOverride?: string, extraPaths: string[] = []): string | null {
  if (envOverride && fs.existsSync(envOverride)) return envOverride;
  try {
    const cmd = process.platform === 'win32' ? 'where' : 'which';
    const out = execFileSync(cmd, [name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const first = out.split(/\r?\n/)[0]?.trim();
    if (first && fs.existsSync(first)) return first;
  } catch {
    // fallback to common paths
  }
  const home = os.homedir();
  const candidates = [
    ...extraPaths,
    path.join(home, '.bun', 'bin', name),
    path.join(home, '.opencode', 'bin', name),
    path.join(home, '.local', 'bin', name),
    path.join(home, '.npm-global', 'bin', name),
    `/usr/local/bin/${name}`,
    `/usr/bin/${name}`,
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}
