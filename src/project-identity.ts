import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { DispatchRecord } from './types.js';

const changed = '项目目录已移动、替换或无法核验，请重新选择目录后派单。';

// Approval is for the directory object, not whoever happens to occupy its
// pathname later. Do not use mtime, HEAD or the index: normal edits change them.
function directoryIdentity(cwd: string, linked: boolean): string {
  try {
    const ids: string[][] = [];
    const record = (dir: string) => {
      const st = fs.statSync(dir, { bigint: true });
      if (!st.isDirectory()) throw new Error(changed);
      ids.push([dir, String(st.dev), String(st.ino), String(st.birthtimeNs)]);
    };
    if (fs.realpathSync(cwd) !== cwd) throw new Error(changed);
    record(cwd);
    for (let root = cwd; ; root = path.dirname(root)) {
      const marker = path.join(root, '.git');
      const git = fs.lstatSync(marker, {throwIfNoEntry:false});
      if (git) {
        if (root !== cwd) record(root);
        if (git.isDirectory() && !linked) record(marker);
        else if (git.isFile() && git.size <= 8192) {
          // A linked worktree or submodule has a gitdir pointer.
          const pointer = /^gitdir: (.+)$/.exec(fs.readFileSync(marker,'utf8').trimEnd());
          if (!pointer) throw new Error(changed);
          const admin = fs.realpathSync(path.resolve(root,pointer[1]));
          record(admin);
          if (linked) {
            // Git also records a reverse link. A copy of the .git file
            // must not make a different checkout look like this worktree.
            const back = path.join(admin,'gitdir');
            const st = fs.lstatSync(back);
            if (!st.isFile() || st.size > 8192 ||
                path.resolve(admin,fs.readFileSync(back,'utf8').trimEnd()) !== marker) throw new Error(changed);
          }
        } else throw new Error(changed);
        break;
      }
      if (path.dirname(root) === root) {
        if (linked) throw new Error(changed);
        break;
      }
    }
    return createHash('sha256').update(JSON.stringify(ids)).digest('hex');
  } catch {
    throw new Error(changed);
  }
}

export function projectIdentity(cwd: string): string {
  return directoryIdentity(cwd,false);
}

export function assertProjectIdentity(cwd: string, expected?: string): void {
  if (!expected || expected !== projectIdentity(cwd)) throw new Error(changed);
}

const changedTree = '原 Worktree 或源项目已移动、替换或无法核验，请核对目录后新建会话。';

export function worktreeIdentity(sourceCwd: string, workdir: string): string {
  try {
    return createHash('sha256').update(projectIdentity(sourceCwd)).update(directoryIdentity(workdir,true)).digest('hex');
  } catch {
    throw new Error(changedTree);
  }
}

type WorktreeBinding = Pick<DispatchRecord,'workspaceKind'|'sourceCwd'|'workdir'|'worktreeIdentity'>;

export function assertWorktreeIdentity(rec: WorktreeBinding): void {
  if (rec.workspaceKind !== 'worktree') return;
  if (!rec.worktreeIdentity) throw new Error('旧记录缺少 Worktree 身份，无法安全续用，请核对文件后新建会话。');
  if (worktreeIdentity(rec.sourceCwd,rec.workdir) !== rec.worktreeIdentity) throw new Error(changedTree);
}
