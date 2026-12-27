import type { GlobalDefaults } from './types.js';

// A model and its reasoning level, or a sandbox and its approval policy,
// must remain a coherent choice when two panels edit settings concurrently.
export function relatedSettings(patch: Partial<GlobalDefaults>) {
  const fields = new Set(Object.keys(patch) as (keyof GlobalDefaults)[]);
  for (const group of [
    ['codexSandbox','codexApproval'], ['codexPolicy','codexModel','codexEffort'],
    ['opencodePolicy','opencodeModel','opencodeVariant'],
  ] as const) {
    if (group.some(k => fields.has(k))) group.forEach(k => fields.add(k));
  }
  return [...fields];
}
