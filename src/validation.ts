export const DISPATCH_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
// Conversation IDs are used as directory names under Antigravity's brain folder,
// so dots/slashes are intentionally rejected (UUIDs and test-safe IDs still match).
export const CONVERSATION_ID_RE = /^(?:_global|[A-Za-z0-9][A-Za-z0-9_-]{0,127})$/;
export const CODEX_THREAD_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isValidDispatchId(value: unknown): value is string {
  return typeof value === 'string' && DISPATCH_ID_RE.test(value);
}

export function isValidConversationId(value: unknown): value is string {
  return typeof value === 'string' && CONVERSATION_ID_RE.test(value);
}

export function isValidCodexThreadId(value: unknown): value is string {
  return typeof value === 'string' && CODEX_THREAD_ID_RE.test(value);
}

export function assertValidConversationId(value: string): string {
  const id = (value || '').trim();
  if (!isValidConversationId(id)) {
    throw new Error('conversation_id 格式无效（仅允许字母、数字、下划线与连字符）。');
  }
  return id;
}

export function assertValidDispatchId(value: string): string {
  const id = (value || '').trim();
  if (!isValidDispatchId(id)) {
    throw new Error('dispatch_id 格式无效（仅允许字母、数字、点、下划线、冒号与连字符，长度 1-128）。');
  }
  return id;
}
