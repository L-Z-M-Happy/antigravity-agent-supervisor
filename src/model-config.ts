import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Executor } from './types.js';

// No long-lived watchers or config contents in the cache. Include the inode
// and ctime so editor replacements and same-size changes invalidate it too.
export function modelConfigStamp(executor: Executor, directory?: string): string {
  const home = os.homedir();
  const files = new Set<string>();
  const openCodeFiles = (dir: string) => {
    for (const name of ['opencode.json', 'opencode.jsonc']) files.add(path.join(dir, name));
  };
  if (executor === 'codex') {
    const dir = process.env.CODEX_HOME?.trim() || path.join(home, '.codex');
    files.add(path.join(dir, 'config.toml'));
    files.add(path.join(dir, 'auth.json'));
  } else {
    const dir = path.join(process.env.XDG_CONFIG_HOME?.trim() || path.join(home, '.config'), 'opencode');
    openCodeFiles(dir);
    files.add(path.join(dir, 'config.json'));
    files.add(path.join(process.env.XDG_DATA_HOME?.trim() || path.join(home, '.local/share'), 'opencode/auth.json'));
    if (process.env.OPENCODE_CONFIG) files.add(path.resolve(process.env.OPENCODE_CONFIG));
    if (process.env.OPENCODE_CONFIG_DIR) openCodeFiles(path.resolve(process.env.OPENCODE_CONFIG_DIR));
  }
  for (let dir = directory; dir; dir = path.dirname(dir)) {
    if (executor === 'codex') files.add(path.join(dir, '.codex/config.toml'));
    else {
      openCodeFiles(dir);
      openCodeFiles(path.join(dir, '.opencode'));
    }
    if (dir === home || dir === path.dirname(dir) || fs.existsSync(path.join(dir, '.git'))) break;
  }
  const hash = createHash('sha256');
  let found = false;
  for (const file of files) {
    try {
      const s = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
      if (!s) continue;
      hash.update(JSON.stringify([file, String(s.dev), String(s.ino), String(s.size), String(s.mtimeNs), String(s.ctimeNs)]));
    } catch {
      hash.update(JSON.stringify([file, 'unreadable']));
    }
    found = true;
  }
  return found ? hash.digest('hex') : 'none';
}
