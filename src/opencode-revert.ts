import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { findGitRoot } from './workspace.js';

export interface RevertFile {
  file: string;
  patch?: string;
  status?: string;
  more?: boolean;
}

export interface RevertState {
  staged: boolean;
  messageId: string;
  snapshot?: string;
  changes: RevertFile[];
}

// Compare the working file to the *destination* of OpenCode's native patch.
// The native /diff is the pre-stage preview. Once staged, revert.files describes
// the inverse patch already applied to disk. A changed path must prevent undo,
// even on a fresh preview, so a refresh cannot silently bless a conflicting edit.
function checkFile(root: string, row: RevertFile): string {
  const parts = row.file.split('/');
  if (parts.some(p => !p || p === '.' || p === '..' || p.toLowerCase() === '.git') ||
      /[\\\0]/.test(row.file) || path.isAbsolute(row.file)) throw new Error('回滚路径不在当前目录内。');
  const index = row.patch?.match(/^index [0-9a-f]+\.\.([0-9a-f]{7,64})(?: (\d{6}))?$/m);
  if (!index || row.more || /^((old|new)( file)?|deleted file) mode (120000|160000)/m.test(row.patch!)) {
    throw new Error('无法核实回滚文件的内容或类型，已停止操作。');
  }
  const missing = /^0+$/.test(index[1]);
  let target = root;
  for (let i = 0; i < parts.length; i++) {
    target = path.join(target,parts[i]);
    const stat = fs.lstatSync(target, {throwIfNoEntry:false});
    if (!stat) {
      if (missing) return 'absent';
      break;
    }
    if (i !== parts.length - 1) {
      if (!stat.isDirectory()) throw new Error('回滚路径含链接或目录已变化，请先检查。');
      continue;
    }
    if (missing || !stat.isFile()) break;
    const mode = index[2] || row.patch?.match(/^new file mode (\d{6})$/m)?.[1];
    if (mode && mode !== ((stat.mode & 0o100) ? '100755' : '100644')) break;
    const fd = fs.openSync(target, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    try {
      const opened = fs.fstatSync(fd);
      if (opened.dev !== stat.dev || opened.ino !== stat.ino) break;
      const git = crypto.createHash('sha1').update('blob ' + opened.size + '\0');
      const content = crypto.createHash('sha256');
      const chunk = Buffer.allocUnsafe(64 * 1024);
      let bytes = 0;
      while (bytes < opened.size) {
        const n = fs.readSync(fd,chunk,0,Math.min(chunk.length,opened.size-bytes),bytes);
        if (!n) break;
        git.update(chunk.subarray(0,n));
        content.update(chunk.subarray(0,n));
        bytes += n;
      }
      const after = fs.fstatSync(fd);
      if (bytes === opened.size && after.ctimeMs === opened.ctimeMs && git.digest('hex').startsWith(index[1])) {
        return content.digest('hex') + ':' + opened.mode;
      }
    } finally { fs.closeSync(fd); }
    break;
  }
  throw new Error('文件已变化，已保留当前内容。请另存后再核对：' + row.file);
}

export function checkRevertState(workdir: string, state: RevertState) {
  if (fs.realpathSync(workdir) !== path.resolve(workdir)) throw new Error('回滚工作目录已变化。');
  // OpenCode 2 uses repo-relative file names even when the session is
  // rooted in a subdirectory. Do not inspect sibling projects.
  const root = findGitRoot(workdir) || workdir;
  const prefix = root === workdir ? '' : path.relative(root,workdir).split(path.sep).join('/') + '/';
  const h = crypto.createHash('sha256').update(JSON.stringify(state));
  const files = state.changes.map(change => {
    if (!change?.file || !change.file.startsWith(prefix)) throw new Error('回滚范围超出本次派单目录。');
    const file = change.file.slice(prefix.length);
    h.update(checkFile(workdir,{...change,file})).update('\0');
    return file;
  });
  return {files,digest:h.digest('hex')};
}
