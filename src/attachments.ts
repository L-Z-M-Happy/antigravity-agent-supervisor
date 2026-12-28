import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createScratch, recoverScratch, removeScratch } from './scratch.js';
import type { AttachmentUpload, DispatchRecord } from './types.js';

type InlineUpload = Extract<AttachmentUpload, { data: string }>;
// Only the server creates a file-backed upload. A wire argument never carries a path.
export type PreparedUpload = InlineUpload | { name: string; stagedPath: string; size: number; digest: string };

interface DecodedAttachment {
  name: string;
  bytes: Buffer;
}

export interface StoredAttachment {
  name: string;
  path: string;
  kind: 'image' | 'pdf' | 'file';
}

const MAX_FILENAME_LENGTH = 255;
export const MAX_ATTACHMENT_COUNT = 20;
export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024; // 20 MiB per file
export const MAX_TOTAL_ATTACHMENT_BYTES = 40 * 1024 * 1024; // 40 MiB total per turn

function estimateBase64DecodedBytes(data: string): number {
  const len = data.length;
  if (len === 0) return 0;
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((len * 3) / 4) - padding);
}

function isValidBase64(data: unknown): data is string {
  if (typeof data !== 'string') return false;
  const len = data.length;
  if (len % 4 !== 0) return false;
  if (len === 0) return true;
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
  const end = len - padding;
  for (let i = 0; i < end; i++) {
    const c = data.charCodeAt(i);
    const ok =
      (c >= 65 && c <= 90) || // A-Z
      (c >= 97 && c <= 122) || // a-z
      (c >= 48 && c <= 57) || // 0-9
      c === 43 || // +
      c === 47; // /
    if (!ok) return false;
  }
  return true;
}

function validateUploadName(name: unknown): string {
  if (typeof name !== 'string' || !name.trim() || name.length > MAX_FILENAME_LENGTH || /[\x00-\x1f\x7f]/.test(name)) {
    throw new Error('附件文件名无效。');
  }
  return name;
}

/**
 * Validate base64 metadata without decoding every attachment up front.
 * Large uploads are decoded and streamed to disk one file at a time in saveAttachments()
 * so peak memory stays close to a single file instead of all files + all decoded buffers.
 */
export function validateAttachments(uploads: PreparedUpload[] = []): void {
  if (!uploads.length) return;
  if (uploads.length > MAX_ATTACHMENT_COUNT) {
    throw new Error(`单次最多上传 ${MAX_ATTACHMENT_COUNT} 个附件（当前 ${uploads.length} 个）。`);
  }
  let totalBytes = 0;
  for (const upload of uploads) {
    const name = validateUploadName(upload?.name);
    const estimated = 'data' in upload ? estimateBase64DecodedBytes(upload.data) : upload.size;
    if (estimated > MAX_ATTACHMENT_BYTES) {
      throw new Error(`附件「${name}」超过单文件上限（最大 ${Math.round(MAX_ATTACHMENT_BYTES / (1024 * 1024))} MiB）。`);
    }
    totalBytes += estimated;
    if (totalBytes > MAX_TOTAL_ATTACHMENT_BYTES) {
      throw new Error(`附件总大小超过上限（最大 ${Math.round(MAX_TOTAL_ATTACHMENT_BYTES / (1024 * 1024))} MiB）。`);
    }
    if ('data' in upload && !isValidBase64(upload.data)) throw new Error('附件数据格式无效。');
  }
}

function decodeAttachment(upload: InlineUpload): DecodedAttachment {
  const name = validateUploadName(upload.name);
  const data = upload.data;
  if (!isValidBase64(data)) {
    throw new Error('附件数据格式无效。');
  }
  const bytes = Buffer.from(data, 'base64');
  return { name, bytes };
}

/** Kept for small/unit callers; coordinator uses validateAttachments + saveAttachments streaming path. */
export function decodeAttachments(uploads: InlineUpload[] = []): DecodedAttachment[] {
  validateAttachments(uploads);
  return uploads.map(decodeAttachment);
}

type Owner = Pick<DispatchRecord,'dispatchId'|'conversationId'|'instanceId'>;

export function attachmentKey(owner: Owner): string {
  if (!owner.instanceId) throw new Error('缺少任务实例，无法核对附件归属。');
  return createHash('sha256').update(JSON.stringify([owner.conversationId, owner.dispatchId, owner.instanceId])).digest('hex');
}

export function legacyAttachmentKey(dispatchId: string): string {
  return createHash('sha256').update(dispatchId).digest('hex');
}

function dispatchDirectory(dataDir: string, owner: Owner): string {
  return path.resolve(dataDir, 'attachments', attachmentKey(owner));
}

export function attachmentDigest(files: Array<Pick<StoredAttachment, 'name'> & {digest:string}>): string {
  return createHash('sha256').update(JSON.stringify(files.map(f => [f.name, f.digest]))).digest('hex');
}

function detectFileType(bytes: Buffer): { kind: StoredAttachment['kind']; extension?: string } {
  const header = bytes.subarray(0, 12);
  if (header.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) {
    return { kind: 'image', extension: '.png' };
  }
  if (header.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))) {
    return { kind: 'image', extension: '.jpg' };
  }
  const ascii = header.toString('latin1');
  if (ascii.startsWith('GIF87a') || ascii.startsWith('GIF89a')) return { kind: 'image', extension: '.gif' };
  if (ascii.startsWith('RIFF') && ascii.slice(8, 12) === 'WEBP') return { kind: 'image', extension: '.webp' };
  if (ascii.startsWith('%PDF-')) return { kind: 'pdf', extension: '.pdf' };
  return { kind: 'file' };
}

function writeUploads(uploads: Array<PreparedUpload | DecodedAttachment>, temp: string, dest: string): StoredAttachment[] {
  return uploads.map((upload, index) => {
    const { name } = upload;
    const file = 'data' in upload ? decodeAttachment(upload) : upload;
    let header: Buffer;
    if ('stagedPath' in file) {
      const fd = fs.openSync(file.stagedPath, 'r');
      try {
        header = Buffer.alloc(12);
        header = header.subarray(0, fs.readSync(fd, header, 0, header.length, 0));
      } finally { fs.closeSync(fd); }
    } else header = file.bytes;
    const { kind, extension } = detectFileType(header);
    const safeName = name.replace(/[<>:"/\\|?*]/g, '_').replace(/[. ]+$/, '');
    const original = path.extname(safeName);
    const suffix = extension || (original.length <= 16 ? original : '');
    const stem = suffix ? safeName.slice(0, safeName.length - original.length) : safeName;
    const filename = index + 1 + '-' + ([...stem].slice(0, 44).join('') || 'file') + suffix;
    const target = path.join(temp, filename);
    if ('stagedPath' in file) fs.copyFileSync(file.stagedPath, target, fs.constants.COPYFILE_EXCL);
    else fs.writeFileSync(target, file.bytes, { flag: 'wx', mode: 0o600 });
    return { name, path: path.join(dest, filename), kind };
  });
}

export const UPLOAD_CHUNK_BYTES = 512 * 1024;
interface UploadPart {
  name: string;
  scope: string;
  path: string;
  size: number;
  hash: ReturnType<typeof createHash>;
  digest?: string;
  touched: number;
}

export class AttachmentStager {
  private parts = new Map<string, UploadPart>();
  private root?: string;
  private timer?: NodeJS.Timeout;

  constructor(private readonly dataDir: string) {
    recoverScratch(dataDir, 'upload-');
  }

  private drop(id: string): void {
    const part = this.parts.get(id);
    if (!part) return;
    fs.rmSync(part.path, { force: true });
    this.parts.delete(id);
    if (!this.parts.size) this.close();
  }

  private find(id: string, scope: string): UploadPart {
    const part = this.parts.get(id);
    if (!part || part.scope !== scope) throw new Error('附件已过期或不属于当前对话和目录，请重新发送。');
    return part;
  }

  stage(scope: string, args: {
    action: 'append' | 'discard'; name?: string; upload_id?: string; offset?: number; data?: string; final?: boolean;
  }) {
    const id = args.upload_id || randomUUID();
    let part = args.upload_id ? this.find(id, scope) : undefined;
    if (args.action === 'discard') {
      if (part) this.drop(id);
      return { uploadId: id, offset: 0, complete: false };
    }
    const name = validateUploadName(args.name ?? part?.name);
    if (part?.digest || name !== (part?.name ?? name) || (args.offset ?? 0) !== (part?.size || 0)) {
      throw new Error('附件分块顺序或文件名不匹配。');
    }
    if (typeof args.data !== 'string' || !isValidBase64(args.data)) throw new Error('附件分块格式无效。');
    const size = estimateBase64DecodedBytes(args.data);
    if ((!size && !args.final) || size > UPLOAD_CHUNK_BYTES || size + (part?.size || 0) > MAX_ATTACHMENT_BYTES) {
      throw new Error('附件分块为空或超过上传限制。');
    }
    if ((!part && this.parts.size >= 80) ||
        [...this.parts.values()].reduce((total, p) => total + p.size, size) > 2 * MAX_TOTAL_ATTACHMENT_BYTES) {
      throw new Error('临时附件空间已满，请稍后重试。');
    }
    if (!part) {
      if (!this.root) {
        this.root = createScratch(this.dataDir, 'upload-');
        this.timer = setInterval(() => {
          for (const [key, item] of this.parts) {
            if (Date.now() - item.touched > 15 * 60_000) this.drop(key);
          }
        }, 60_000);
        this.timer.unref();
      }
      part = { name, path: path.join(this.root, id), scope, hash: createHash('sha256'), size: 0, touched: Date.now() };
      this.parts.set(id, part);
    }
    const bytes = Buffer.from(args.data, 'base64');
    try {
      fs.writeFileSync(part.path, bytes, { flag: part.size ? 'a' : 'wx', mode: 0o600 });
    } catch (error) {
      this.drop(id);
      throw error;
    }
    part.size += bytes.length;
    part.hash.update(bytes);
    if (args.final) part.digest = part.hash.digest('hex');
    part.touched = Date.now();
    return { uploadId: id, offset: part.size, complete: !!part.digest };
  }

  resolve(scope: string, uploads: AttachmentUpload[]): PreparedUpload[] {
    return uploads.map(upload => {
      if ('data' in upload) return upload;
      const p = this.find(upload.upload_id, scope);
      if (!p.digest || p.name !== upload.name) throw new Error('附件分块尚未完成或文件名已变化。');
      p.touched = Date.now();
      return { name: p.name, size: p.size, digest: p.digest, stagedPath: p.path };
    });
  }

  close(): void {
    clearInterval(this.timer);
    this.parts.clear();
    if (this.root) removeScratch(this.root);
    this.root = undefined;
  }
}

export interface StagedAttachments {
  temporary: string;
  directory: string;
  files: StoredAttachment[];
}

export function stageInitialAttachments(
  dataDir: string,
  owner: Owner,
  uploads: PreparedUpload[] | DecodedAttachment[],
): StagedAttachments | undefined {
  if (!uploads.length) return undefined;
  const root = dispatchDirectory(dataDir, owner);
  fs.mkdirSync(path.dirname(root), { recursive: true, mode: 0o700 });
  fs.mkdirSync(root, { mode: 0o700 });
  const directory = path.join(root, 'initial');
  try {
    const temporary = fs.mkdtempSync(path.join(root, 'upload-'));
    const files = writeUploads(uploads, temporary, directory);
    const manifest = {
      dispatchId: owner.dispatchId, conversationId: owner.conversationId, instanceId: owner.instanceId,
      files,
    };
    fs.writeFileSync(path.join(temporary, 'manifest.json'), JSON.stringify(manifest), { mode: 0o600 });
    return { temporary, directory, files };
  } catch (error) {
    removeAttachments(root);
    throw error;
  }
}

export function commitStagedAttachments(staged: StagedAttachments): { directory: string; files: StoredAttachment[] } {
  try {
    fs.renameSync(staged.temporary, staged.directory);
    return { directory: staged.directory, files: staged.files };
  } catch (error) {
    removeAttachments(staged.temporary);
    throw error;
  }
}

export function saveAttachments(
  dataDir: string,
  owner: Owner,
  uploads: PreparedUpload[] | DecodedAttachment[],
  initial: boolean,
): { directory: string; files: StoredAttachment[] } | undefined {
  if (!uploads.length) return undefined;
  if (initial) {
    const staged = stageInitialAttachments(dataDir, owner, uploads);
    return staged ? commitStagedAttachments(staged) : undefined;
  }
  const root = dispatchDirectory(dataDir, owner);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const temporary = fs.mkdtempSync(path.join(root, 'steer-'));
  try {
    const files = writeUploads(uploads, temporary, temporary);
    return { directory: temporary, files };
  } catch (error) {
    removeAttachments(temporary);
    throw error;
  }
}

export function loadInitialAttachments(dataDir: string, rec: DispatchRecord): StoredAttachment[] {
  const names = rec.attachmentNames ?? [];
  if (!names.length) return [];
  const invalid = new Error('无法核对附件归属或内容，请撤销后重新添加附件派单。');
  const legacy = !rec.requestHash?.startsWith('v2:');
  const key = legacy ? legacyAttachmentKey(rec.dispatchId) : attachmentKey(rec);
  const dir = path.resolve(dataDir, 'attachments', key, 'initial');
  const file = path.join(dir, 'manifest.json');
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 256 * 1024 || fs.realpathSync(file) !== file) throw invalid;
    const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!legacy && (manifest.dispatchId !== rec.dispatchId || manifest.conversationId !== rec.conversationId ||
        manifest.instanceId !== rec.instanceId)) throw invalid;
    const files = legacy ? manifest : manifest.files;
    if (!Array.isArray(files) || files.length !== names.length || files.length > MAX_ATTACHMENT_COUNT) throw invalid;
    // Legacy manifests had no owner. Only accept them with the original request's
    // matching content hash (old inline and chunked encodings used different hashes).
    const prompts = rec.prompt === '请查看本条消息中的附件。' ? [rec.prompt, ''] : [rec.prompt];
    const legacyHashes = legacy ? prompts.flatMap(prompt =>
      [true, false].map(inline => ({ inline, hash: createHash('sha256').update(JSON.stringify([rec.parentDispatchId, prompt])) }))) : [];
    const result: StoredAttachment[] = [];
    const verified: Array<{name:string;digest:string}> = [];
    // A multiple of three keeps the old inline Base64 representation intact
    // without loading the entire file or building a second copy of it.
    const buffer = Buffer.allocUnsafe(96 * 1024);
    let total = 0;
    for (const [i, entry] of files.entries()) {
      const { name, path: target } = entry;
      if (validateUploadName(name) !== names[i] || path.dirname(target) !== dir ||
          !path.basename(target).startsWith((i + 1) + '-') || fs.realpathSync(target) !== target) throw invalid;
      const info = fs.lstatSync(target);
      total += info.size;
      if (!info.isFile() || info.size > MAX_ATTACHMENT_BYTES || total > MAX_TOTAL_ATTACHMENT_BYTES) throw invalid;
      const content = createHash('sha256');
      const fd = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      let kind: StoredAttachment['kind'] = 'file';
      const inlineHashes = legacyHashes.filter(h => h.inline || !info.size);
      try {
        const opened = fs.fstatSync(fd);
        if (opened.dev !== info.dev || opened.ino !== info.ino || opened.size !== info.size) throw invalid;
        for (const {hash} of inlineHashes) hash.update(JSON.stringify([name, 4 * Math.ceil(info.size / 3)]));
        for (let pos = 0; pos < info.size; pos += buffer.length) {
          const length = Math.min(buffer.length, info.size - pos);
          if (fs.readSync(fd, buffer, 0, length, pos) !== length) throw invalid;
          const chunk = buffer.subarray(0, length);
          if (!pos) kind = detectFileType(chunk).kind;
          content.update(chunk);
          if (inlineHashes.length) {
            const data = chunk.toString('base64');
            for (const {hash} of inlineHashes) hash.update(data);
          }
        }
      } finally { fs.closeSync(fd); }
      const digest = content.digest('hex');
      for (const {inline,hash} of legacyHashes) {
        if (!inline && info.size) hash.update(JSON.stringify([name, info.size, digest]));
      }
      verified.push({name,digest});
      result.push({ name, path: target, kind });
    }
    if (legacy && !legacyHashes.some(({hash}) => hash.digest('hex') === rec.requestHash)) throw invalid;
    if (!legacy && !rec.requestHash?.endsWith(':' + attachmentDigest(verified))) throw invalid;
    return result;
  } catch {
    throw invalid;
  }
}

export function removeAttachments(directory: string): void {
  try {
    fs.rmSync(directory, { recursive: true, force: true });
  } catch (error) {
    console.error('Agent监管器清理附件失败:', error);
  }
}

export function removeDispatchAttachments(dataDir: string, key: string): void {
  if (!/^[a-f0-9]{64}$/.test(key)) throw new Error('附件目录标识无效。');
  const root = path.resolve(dataDir, 'attachments');
  if (fs.existsSync(root) && fs.realpathSync(root) !== root) throw new Error('附件目录已变化。');
  fs.rmSync(path.join(root, key), { recursive: true, force: true });
}

export function appendFileReferences(text: string, files: StoredAttachment[]): string {
  if (!files.length) return text;
  const refs = files.map(({ name, path }) => '- ' + JSON.stringify(name) + ' · ' + JSON.stringify(path));
  return [text, ['用户上传的附件可从以下本机路径读取。', ...refs].filter(Boolean).join('\n')].filter(Boolean).join('\n\n');
}
