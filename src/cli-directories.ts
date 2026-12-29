import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createScratch, removeScratch } from './scratch.js';

const prefix = 'agent-supervisor-probe-';
function canonical(dir: string) {
  return fs.realpathSync.native(dir, { encoding: 'utf8' });
}

function absolute(dir: string) {
  try { return canonical(dir); } catch { return path.resolve(dir); }
}

function inside(dir: string, root: string) {
  return dir === root || dir.startsWith(root + path.sep);
}

// Keep launch directories separate from the project's identity. A probe path
// must never be returned to the panel as a usable project, even across windows.
export class CliDirectories {
  private readonly reserved: string[];
  private readonly temp: string;
  private scratch?: string;

  constructor(pluginRoot?: string) {
    const config = path.join(os.homedir(), '.gemini/config');
    const roots = ['plugins', 'plugin-backups'].map(d => path.join(config, d, 'agent-supervisor'));
    // A developer can run the bundled server in a real source checkout.
    if (pluginRoot && !fs.existsSync(path.join(pluginRoot, 'src/server.ts'))) roots.push(pluginRoot);
    this.reserved = roots.map(absolute);
    const tmp = absolute(os.tmpdir());
    this.temp = this.reserved.some(root => inside(tmp, root)) ? absolute('/tmp') : tmp;
  }

  internal(dir: string): boolean {
    if (!dir) return false;
    const real = absolute(dir.trim());
    return this.reserved.some(root => inside(real, root)) ||
      /^agent-supervisor-probe-\d+-[a-zA-Z0-9]{6}(\/|$)/.test(path.relative(this.temp, real));
  }

  requireProject(dir: string): void {
    if (!dir?.trim()) throw new Error('尚未绑定项目目录，请先打开项目或指定实际项目的 cwd。');
    if (this.internal(dir)) throw new Error('监管器安装、备份或探测目录不能用作工作区，请指定实际项目目录。');
  }

  probe(): string {
    this.scratch ??= createScratch(this.temp, prefix);
    if (canonical(this.scratch) !== this.scratch) throw new Error('模型探测目录已变化，请重载插件。');
    return this.scratch;
  }

  close(): void {
    if (this.scratch) removeScratch(this.scratch);
  }
}
