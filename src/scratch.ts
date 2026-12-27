import fs from 'node:fs';
import path from 'node:path';

const active = new Set<string>();
const scanned = new Set<string>();
const marker = '.agent-supervisor-owner';

// A normal close removes its own directory immediately. After a crash only
// recover private scratch directories with our marker and a confirmed dead owner.
export function createScratch(parent: string, prefix: 'agent-supervisor-diff-' | 'upload-'): string {
  const key = path.join(parent, prefix);
  if (!scanned.has(key)) {
    scanned.add(key);
    try {
      for (const name of fs.readdirSync(parent)) {
        if (!name.startsWith(prefix)) continue;
        const match = /^(\d+)-[a-zA-Z0-9]{6}$/.exec(name.slice(prefix.length));
        if (!match) continue;
        try {
          const dir = path.join(parent, name);
          const st = fs.lstatSync(dir);
          if (!st.isDirectory() || (process.getuid && st.uid !== process.getuid())) continue;
          const file = path.join(dir, marker);
          const mark = fs.lstatSync(file);
          if (!mark.isFile() || mark.size > 128 || Date.now() - mark.mtimeMs < 15 * 60_000) continue;
          if (fs.readFileSync(file, 'utf8') !== name) continue;
          try { process.kill(Number(match[1]), 0); }
          catch (err) {
            if ((err as NodeJS.ErrnoException).code === 'ESRCH') fs.rmSync(dir, { recursive: true, force: true });
          }
        } catch { /* Gone or unverifiable. */ }
      }
    } catch { /* Scratch allocation itself reports any inaccessible parent. */ }
  }
  const dir = fs.mkdtempSync(key + process.pid + '-');
  active.add(dir);
  try {
    fs.writeFileSync(path.join(dir, marker), path.basename(dir), { flag: 'wx', mode: 0o600 });
  } catch (error) {
    removeScratch(dir);
    throw error;
  }
  return dir;
}

export function removeScratch(dir: string): void {
  if (!active.delete(dir)) return;
  try { fs.rmSync(dir, { recursive: true, force: true }); }
  catch { console.error('监管器暂存目录未能清理。'); }
}

process.once('exit', () => {
  for (const dir of active) removeScratch(dir);
});
