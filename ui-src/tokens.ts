// Round the integer count before scaling so 999,950 never appears as 1000K.
export function fmtTokens(n?: number | null): string {
  if (!n || !Number.isFinite(n) || n < 0) return '0';
  if (n < 1_000) return String(Math.round(n));
  const k = Math.round(n / 100);
  if (k < 10_000) return k / 10 + 'K';
  const m = Math.round(n / 10_000);
  if (m < 100_000) return m / 100 + 'M';
  return Math.round(n / 10_000_000) / 100 + 'B';
}

export function exactTokens(n: number): string {
  return n.toLocaleString('zh-CN') + ' tokens';
}
