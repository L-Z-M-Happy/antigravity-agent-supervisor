// Run from the repository root. Package only the requested Git snapshot.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { runtime } from './install-runtime.mjs';

const [out, revision = 'HEAD'] = process.argv.slice(2);
if (!out || process.argv.length > 4) throw Error('用法：node scripts/package-release.mjs <输出目录> [提交或树对象]');
const name = 'antigravity-agent-supervisor.tar.gz';
const prefix = 'antigravity-agent-supervisor/';
const MiB = 1024 * 1024;
const git = (...args) => execFileSync('git', args, { maxBuffer: 64 * MiB });
const snapshot = git('rev-parse', '--verify', '--end-of-options', revision + '^{}').toString().trim();

// Do not depend on the snapshot having an up-to-date .gitattributes.
const files = [];
for (const entry of git('ls-tree', '-rlz', snapshot).toString().split('\0')) {
  if (!entry) continue;
  const file = entry.slice(entry.indexOf('\t') + 1);
  if (/(^|\/)\.(opencode|codex|planning)(\/|$)/.test(file) || /^[^/]*agents\.md[^/]*$/i.test(file)) continue;
  // Keep the release compatible with the online updater's restricted tar reader.
  if (!/^100(644|755) blob /.test(entry) || !/^[a-zA-Z0-9_./-]+$/.test(file) || prefix.length + file.length > 100) {
    throw Error('发布包不支持此文件类型或路径 ' + file);
  }
  const size = Number(entry.slice(0, entry.indexOf('\t')).split(/ +/).at(-1));
  if (size > 16 * MiB || (runtime.includes(file) && (!size || (file.endsWith('.json') && size > 256 * 1024)))) {
    throw Error('文件大小不符合在线更新要求 ' + file);
  }
  files.push(file);
}
for (const file of ['install.sh', 'scripts/install-runtime.mjs', ...runtime]) {
  if (!files.includes(file)) throw Error('缺少安装文件 ' + file);
}

const tar = git('archive', '--format=tar', '--prefix=' + prefix, snapshot, '--', ...files);
const entries = execFileSync('tar', ['-tf', '-'], { input: tar, encoding: 'utf8' }).trimEnd().split('\n');
const paths = entries.filter(entry => !entry.endsWith('/'));
if (entries.length > 2048 || paths.length !== files.length || files.some((file, i) => paths[i] !== prefix + file)) {
  throw Error('归档与发布清单不一致，请核对 Git 导出规则和文件数量。');
}
const archive = gzipSync(tar);
if (archive.length > 16 * MiB) throw Error('安装包超过在线更新大小限制。');
const digest = createHash('sha256').update(archive).digest('hex');
fs.mkdirSync(out, { recursive: true });
const checksum = path.join(out, 'SHA256SUMS');
if (fs.lstatSync(checksum, { throwIfNoEntry: false })) throw Error('校验文件已存在，请使用新目录。');
fs.writeFileSync(path.join(out, name), archive, { flag: 'wx' });
fs.writeFileSync(checksum, digest + '  ' + name + '\n', { flag: 'wx' });
console.log(snapshot, files.length, '个文件', digest, name);
