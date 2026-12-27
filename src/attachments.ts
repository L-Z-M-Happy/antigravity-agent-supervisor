import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createScratch, removeScratch } from './scratch.js';
import type { AttachmentUpload } from './types.js';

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

function dispatchDirectory(dataDir: string, dispatchId: string): string {
  const key = createHash('sha256').update(dispatchId).digest('hex');
  return path.resolve(dataDir, 'attachments', key);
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

  constructor(private readonly dataDir: string) {}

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
  dispatchId: string,
  uploads: PreparedUpload[] | DecodedAttachment[],
): StagedAttachments | undefined {
  if (!uploads.length) return undefined;
  const root = dispatchDirectory(dataDir, dispatchId);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const temporary = fs.mkdtempSync(path.join(root, 'upload-'));
  const directory = path.join(root, 'initial');
  try {
    const files = writeUploads(uploads, temporary, directory);
    fs.writeFileSync(path.join(temporary, 'manifest.json'), JSON.stringify(files), { mode: 0o600 });
    return { temporary, directory, files };
  } catch (error) {
    removeAttachments(temporary);
    throw error;
  }
}

export function commitStagedAttachments(staged: StagedAttachments): { directory: string; files: StoredAttachment[] } {
  try {
    fs.rmSync(staged.directory, { recursive: true, force: true });
    fs.renameSync(staged.temporary, staged.directory);
    return { directory: staged.directory, files: staged.files };
  } catch (error) {
    removeAttachments(staged.temporary);
    throw error;
  }
}

export function saveAttachments(
  dataDir: string,
  dispatchId: string,
  uploads: PreparedUpload[] | DecodedAttachment[],
  initial: boolean,
): { directory: string; files: StoredAttachment[] } | undefined {
  if (!uploads.length) return undefined;
  if (initial) {
    const staged = stageInitialAttachments(dataDir, dispatchId, uploads);
    return staged ? commitStagedAttachments(staged) : undefined;
  }
  const root = dispatchDirectory(dataDir, dispatchId);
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

export function loadInitialAttachments(dataDir: string, dispatchId: string): StoredAttachment[] {
  const file = path.join(dispatchDirectory(dataDir, dispatchId), 'initial', 'manifest.json');
  let manifest: string;
  try {
    manifest = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  return JSON.parse(manifest) as StoredAttachment[];
}

export function removeAttachments(directory: string): void {
  try {
    fs.rmSync(directory, { recursive: true, force: true });
  } catch (error) {
    console.error('Agent监管器清理附件失败:', error);
  }
}

export function removeDispatchAttachments(dataDir: string, dispatchId: string): void {
  removeAttachments(dispatchDirectory(dataDir, dispatchId));
}

export function appendFileReferences(text: string, files: StoredAttachment[]): string {
  if (!files.length) return text;
  const refs = files.map(({ name, path }) => '- ' + JSON.stringify(name) + ' · ' + JSON.stringify(path));
  return [text, ['用户上传的附件可从以下本机路径读取。', ...refs].filter(Boolean).join('\n')].filter(Boolean).join('\n\n');
}
