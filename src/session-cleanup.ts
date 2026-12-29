import type { DispatchSummary, SupervisorStore } from './store.js';

export const sessionKey = (row: DispatchSummary) =>
  row.executor && row.nativeSessionId ? row.executor + ':' + row.nativeSessionId : '';

export function planCleanup(store: SupervisorStore, rows: DispatchSummary[], heldOpenCode?: Set<string>) {
  const busy = store.busySessions();
  const protectedIds = new Set<string>();
  const index = new Map(rows.map(row => [row.dispatchId,row]));
  const groups = new Map<string, DispatchSummary[]>();
  for (const row of rows) {
    const key = sessionKey(row);
    if (key) {
      const group = groups.get(key) || [];
      group.push(row);
      groups.set(key,group);
    }
    if ((row.executor === 'opencode' && heldOpenCode?.has(row.nativeSessionId)) || row.status === 'running' || row.compactingState === 'running' || row.compactingState === 'queued' ||
        (key && busy.has(key))) {
      if (key) busy.add(key);
      protectedIds.add(row.dispatchId);
    }
  }
  // A protected ancestor can belong to an older fork. Its entire session
  // and any earlier parent sessions must remain recoverable together.
  const protectedQueue = [...protectedIds];
  const seen = new Set<string>();
  const retain = (id: string) => {
    if (!protectedIds.has(id) && index.has(id)) {
      protectedIds.add(id);
      protectedQueue.push(id);
    }
  };
  for (const id of protectedQueue) {
    const row = index.get(id)!;
    retain(row.parentDispatchId);
    const key = sessionKey(row);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    for (const turn of groups.get(key) || []) retain(turn.dispatchId);
  }
  const native = new Set<string>();
  const ids = new Set(index.keys());
  for (const [key, group] of groups) {
    if (group.every(row => row.nativeOwned && !protectedIds.has(row.dispatchId)) &&
        !store.hasOtherNativeSessionReference(group[0].executor, group[0].nativeSessionId, ids)) {
      native.add(key);
    }
  }
  return {rows, protectedIds, native};
}

export type CleanupPlan = ReturnType<typeof planCleanup>;

// Freeze the exact targets in one short transaction. An unrelated arrival after
// confirmation never enters the batch and cannot roll back an external deletion.
export async function executeCleanup(
  store: SupervisorStore, prepare: () => CleanupPlan, deleteNative: boolean,
  removeNative: (rec: DispatchSummary, eligible: (id: string) => boolean) =>
    Promise<{ok:boolean; error?:string}>,
  cleanFiles: (row: DispatchSummary) => void,
) {
  const { rows, skipped, local, jobs } = store.withWriteLock(() => {
    const { rows, protectedIds, native } = prepare();
    const local: DispatchSummary[] = [];
    const jobs = new Map<string, { token:string; group:DispatchSummary[] }>();
    let skipped = 0;
    for (const row of rows) {
      if (protectedIds.has(row.dispatchId)) { skipped++; continue; }
      const key = sessionKey(row);
      if (!deleteNative || !native.has(key)) {
        if (key) store.clearInterruptedDeletion(row);
        local.push(row);
        continue;
      }
      if (!jobs.has(key)) jobs.set(key,{token:store.claimSession(row,'delete'),group:[]});
      jobs.get(key)!.group.push(row);
    }
    store.deleteRows(local.map(row => row.dispatchId));
    return {rows,skipped,local,jobs};
  });
  const failed: string[] = [];
  let deletedCodexNative = 0;
  let deletedOpenCodeNative = 0;
  let deletedDispatches = local.length;
  const deletedInstanceIds = local.map(row => row.instanceId!);
  const targets = new Set(rows.map(row => row.dispatchId));
  const protectedNative = new Set<string>();
  try {
    for (const row of local) cleanFiles(row);
    for (const [key, {token,group}] of jobs) {
      const first = group[0];
      try {
        const eligible = (id: string) => jobs.has('opencode:' + id) && !protectedNative.has(id) &&
          !store.hasOtherNativeSessionReference('opencode',id,targets);
        const result = await removeNative(first,eligible);
        if (result.error) throw new Error(result.error);
        if (result.ok) {
          if (first.executor === 'codex') deletedCodexNative++;
          else deletedOpenCodeNative++;
        }
        // The session stays reserved until the plugin rows have committed.
        store.withWriteLock(() => {
          store.deleteRows(group.map(r => r.dispatchId));
          store.releaseSession(token);
        });
        deletedDispatches += group.length;
        for (const row of group) deletedInstanceIds.push(row.instanceId!);
        for (const row of group) cleanFiles(row);
      } catch (err) {
        // A lost HTTP response or a failed local commit cannot prove that
        // the original session still exists. Keep it fenced until explicit retry.
        store.markDeletionUncertain(token);
        protectedNative.add(first.nativeSessionId);
        failed.push(first.dispatchId + '（' + (err instanceof Error ? err.message : String(err)).slice(0,180) + '）');
      } finally {
        jobs.delete(key);
      }
    }
  } finally {
    for (const {token} of jobs.values()) store.releaseSession(token);
  }
  const parts = [`已清除 ${deletedDispatches} 条监管器记录`];
  if (deletedCodexNative) parts.push(`${deletedCodexNative} 条对应 Codex 原生会话`);
  if (deletedOpenCodeNative) parts.push(`${deletedOpenCodeNative} 条对应 OpenCode 原生会话`);
  if (skipped) parts.push(`已跳过 ${skipped} 条运行中任务及关联记录`);
  if (failed.length) parts.push(`${failed.length} 个会话清理未完成，已保留记录以便核对和重试。 ${failed.slice(0,3).join('、')}`);
  const pendingAttachments = store.retryAttachmentCleanup();
  if (pendingAttachments) parts.push(`${pendingAttachments} 个附件目录清理未完成，下次清理或重启时重试`);
  return {deletedDispatches,deletedInstanceIds,deletedCodexNative,deletedOpenCodeNative,skippedRunning:skipped,failed,message:parts.join('，') + '。'};
}
