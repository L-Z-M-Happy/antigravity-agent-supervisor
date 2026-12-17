import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AttachmentUpload } from './types.js';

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
export function validateAttachments(uploads: AttachmentUpload[] = []): void {
  if (!uploads.length) return;
  for (const upload of uploads) {
    validateUploadName(upload?.name);
    const data = upload?.data;
    if (typeof data !== 'string') throw new Error('附件数据格式无效。');
    if (!isValidBase64(data)) throw new Error('附件数据格式无效。');
  }
}

function decodeAttachment(upload: AttachmentUpload): DecodedAttachment {
  const name = validateUploadName(upload.name);
  const data = upload.data;
  if (!isValidBase64(data)) {
    throw new Error('附件数据格式无效。');
  }
  const bytes = Buffer.from(data, 'base64');
  return { name, bytes };
}

/** Kept for small/unit callers; coordinator uses validateAttachments + saveAttachments streaming path. */
export function decodeAttachments(uploads: AttachmentUpload[] = []): DecodedAttachment[] {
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

export function saveAttachments(
  dataDir: string,
  dispatchId: string,
  uploads: AttachmentUpload[] | DecodedAttachment[],
  initial: boolean,
): { directory: string; files: StoredAttachment[] } | undefined {
  if (!uploads.length) return undefined;
  const root = dispatchDirectory(dataDir, dispatchId);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const temporary = fs.mkdtempSync(path.join(root, initial ? 'upload-' : 'steer-'));
  const directory = initial ? path.join(root, 'initial') : temporary;
  try {
    const files = uploads.map((upload, index): StoredAttachment => {
      const decoded = 'bytes' in upload ? upload : decodeAttachment(upload as AttachmentUpload);
      const { name, bytes } = decoded;
      const { kind, extension } = detectFileType(bytes);
      const safeName = name.replace(/[<>:"/\\|?*]/g, '_').replace(/[. ]+$/, '');
      const originalExtension = path.extname(safeName);
      const suffix = extension || (originalExtension.length <= 16 ? originalExtension : '');
      const stem = suffix ? safeName.slice(0, safeName.length - originalExtension.length) : safeName;
      const filename = index + 1 + '-' + ([...stem].slice(0, 44).join('') || 'file') + suffix;
      fs.writeFileSync(path.join(temporary, filename), bytes, { flag: 'wx', mode: 0o600 });
      return { name, path: path.join(directory, filename), kind };
    });
    if (initial) {
      fs.writeFileSync(path.join(temporary, 'manifest.json'), JSON.stringify(files), { mode: 0o600 });
      fs.renameSync(temporary, directory);
    }
    return { directory, files };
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
