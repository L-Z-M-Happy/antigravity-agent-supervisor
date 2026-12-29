/**
 * Agent监管器 Event-Driven Completion Notifier Sidecar.
 * Wakes the originating Antigravity conversation ONLY when a Codex or OpenCode
 * task completes, fails, or requires user approval/input — zero polling tokens!
 */
import { ProcessManager } from './process-manager.js';
import dgram from 'node:dgram';
import { setTimeout as delay } from 'node:timers/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SupervisorStore } from './store.js';
import { startOrExit } from './startup.js';

const store = startOrExit('完成通知服务', () => new SupervisorStore());
const processes = new ProcessManager('notifier');
const idleSince = new Map<string, number>();
let busy = false;
let pendingWakeup = false;
let shuttingDown = false;
let listenReady = false;
let activeQueuePromise: Promise<void> | null = null;
let retryTimer: NodeJS.Timeout | null = null;
let lastMaintenanceMs = 0;

function resolveAgentApiBin(): string {
  const localBin = path.join(os.homedir(), '.gemini', 'antigravity', 'bin', 'agentapi');
  if (fs.existsSync(localBin)) return localBin;
  return 'agentapi';
}

function isConversationIdle(conversationId: string): boolean {
  const summaryDbPath =
    process.env.AGENT_SUPERVISOR_CONVERSATION_DB?.trim() ||
    path.join(os.homedir(), '.gemini', 'antigravity', 'conversation_summaries.db');
  if (!fs.existsSync(summaryDbPath)) return true;
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(summaryDbPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 2000;');
    const row = db
      .prepare('SELECT status, not_fully_idle FROM conversation_summaries WHERE conversation_id = ?')
      .get(conversationId) as { status?: string; not_fully_idle?: number } | undefined;
    if (!row || !row.status) return true;
    return row.status === 'CASCADE_RUN_STATUS_IDLE' && !Number(row.not_fully_idle || 0);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // If DB is locked by an active Antigravity write, assume busy instead of injecting mid-turn!
    if (/BUSY|LOCKED/i.test(msg)) return false;
    return true;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

async function sendViaAgentApi(conversationId: string, content: string): Promise<void> {
  const { stdout } = await processes.execFile(
    resolveAgentApiBin(),
    ['send-message', conversationId, content],
    { timeout: 60_000, maxBuffer: 4 * 1024 * 1024 },
    'notify',
  );
  const trimmed = stdout.trim();
  if (!trimmed.startsWith('{')) return;
  let parsed: { response?: { sendMessage?: { recipientId?: string } }; error?: unknown };
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    // Legacy clients may return plain text on successful delivery.
    return;
  }
  if (parsed?.error) throw new Error('agentapi reported an error');
  if (parsed?.response?.sendMessage && parsed.response.sendMessage.recipientId !== conversationId) {
    throw new Error('agentapi recipientId mismatch');
  }
}

// agentapi has already acknowledged the delivery. A write conflict here
// must only retry the local receipt, never the external send. Keep the lease
// while waiting, including during a normal overlapping sidecar reload.
async function recordAcknowledgement(id:string, lease:string): Promise<void> {
  let wait = 50;
  let shutdownDeadline = 0;
  for (;;) {
    if (store.tryWrite(() => { store.markNotificationDelivered(id, lease); })) return;
    if (shuttingDown) {
      shutdownDeadline ||= performance.now()+2000;
      if (performance.now() >= shutdownDeadline) return;
    }
    await delay(wait);
    wait = Math.min(500, wait*2);
  }
}

async function processQueue(): Promise<void> {
  if (shuttingDown) return;
  if (busy) {
    pendingWakeup = true;
    return;
  }
  busy = true;
  let needsQuickRetry = false;
  const run = (async () => {
    try {
      // A replacement may overlap this instance during host reload. Only
      // the elected listener sends. A surviving standby can take over.
      if (store.getActiveNotifierListener()?.pid !== process.pid) return;
      const nowTick = Date.now();
      if (nowTick - lastMaintenanceMs >= 60_000) {
        lastMaintenanceMs = nowTick;
        store.expireStaleNotifications(24 * 3600 * 1000);
        store.pruneFinishedNotifications(7 * 24 * 3600 * 1000);
      }
      if (idleSince.size > 200) {
        for (const key of Array.from(idleSince.keys()).slice(0, idleSince.size - 100)) idleSince.delete(key);
      }
      // Keyset-paginate through ALL pending notifications by (created_ms, id) so status mutations mid-scan
      // never skip rows and >200 backed-off/busy rows can never starve ready notifications behind them.
      let cursor: { createdMs: number; id: string } | undefined = undefined;
      const pageSize = 100;
      let deliveredThisTick = 0;
      const maxDeliveriesPerTick = 20;
      while (!shuttingDown && deliveredThisTick < maxDeliveriesPerTick) {
        const pending = store.listPendingNotifications(pageSize, cursor);
        if (pending.length === 0) break;
        const last = pending[pending.length - 1];
        cursor = { createdMs: last.createdMs, id: last.id };
        for (const item of pending) {
          if (shuttingDown || deliveredThisTick >= maxDeliveriesPerTick) break;
          // A stopped member does not invalidate its siblings' results.
          const group = item.id.startsWith('batch:');
          if (item.kind === 'aborted' || (!group && store.getDispatchStatus(item.dispatchId) === 'aborted')) {
            store.cancelNotification(item.id,item.deliveryId);
            idleSince.delete(item.conversationId);
            continue;
          }
          // Re-check question state before waking: answered/expired approvals must never notify.
          if (item.id.startsWith('q:')) {
            const qid = item.id.slice(2);
            if (!store.isQuestionOpen(qid)) {
              store.cancelNotification(item.id,item.deliveryId);
              idleSince.delete(item.conversationId);
              continue;
            }
          }
          const now = Date.now();
          // Exponential backoff on repeated failures (min 10s after first error, capped at 90s)
          const backoffMs = item.retryCount > 0 ? Math.min(90_000, 10_000 * item.retryCount) : 90_000;
          if (now < item.leaseUntilMs || (item.attemptedMs && now - item.attemptedMs < backoffMs)) {
            needsQuickRetry = true;
            continue;
          }
          if (!isConversationIdle(item.conversationId)) {
            idleSince.delete(item.conversationId);
            needsQuickRetry = true;
            continue;
          }
          const firstIdle = idleSince.get(item.conversationId);
          if (!firstIdle) {
            idleSince.set(item.conversationId, now);
            needsQuickRetry = true;
            continue;
          }
          if (now - firstIdle < 600) {
            needsQuickRetry = true;
            continue;
          }

          const lease = store.claimNotification(item.id, item.attemptedMs, item.deliveryId);
          if (!lease) {
            needsQuickRetry = true;
            continue;
          }
          // Cleanup or retry can withdraw an already claimed report.
          if (!store.notificationClaimActive(item.id, lease)) continue;
          if (
            item.kind === 'aborted' ||
            (!group && store.getDispatchStatus(item.dispatchId) === 'aborted') ||
            (item.id.startsWith('q:') && !store.isQuestionOpen(item.id.slice(2)))
          ) {
            store.cancelNotification(item.id,item.deliveryId);
            idleSince.delete(item.conversationId);
            continue;
          }
          try {
            await sendViaAgentApi(item.conversationId, item.message);
          } catch (err) {
            // A host reload is not a delivery failure. Keep the pending claim's
            // backoff window intact in case the recipient already got the message.
            if (shuttingDown) break;
            const errMsg = err instanceof Error ? err.message : String(err);
            const exhausted = store.markNotificationRetryFailed(item.id, errMsg, 10, lease);
            console.error(
              `[agent-supervisor-notifier] delivery ${exhausted ? 'permanently failed' : 'failed'} for ${item.id} (retry ${item.retryCount + 1}/10):`,
              errMsg,
            );
            if (!exhausted) needsQuickRetry = true;
            continue;
          }
          await recordAcknowledgement(item.id, lease);
          idleSince.delete(item.conversationId);
          deliveredThisTick += 1;
        }
        if (pending.length < pageSize) break;
      }
    } catch (err) {
      if (!shuttingDown) {
        console.error('[agent-supervisor-notifier] queue error:', err instanceof Error ? err.message : String(err));
        needsQuickRetry = true;
      }
    } finally {
      busy = false;
      activeQueuePromise = null;
      if (!shuttingDown) {
        if (pendingWakeup) {
          pendingWakeup = false;
          setImmediate(() => void processQueue());
        } else if (needsQuickRetry) {
          if (retryTimer) clearTimeout(retryTimer);
          retryTimer = setTimeout(() => void processQueue(), 1200);
        }
      }
    }
  })();
  activeQueuePromise = run;
  await run;
}

const sock = dgram.createSocket('udp4');
sock.on('message', () => {
  void processQueue();
});
sock.on('error', (err) => {
  console.error('[agent-supervisor-notifier] udp error:', err);
  if (!listenReady) {
    process.exit(1);
  }
});

sock.bind(0, '127.0.0.1', () => {
  if (shuttingDown) return;
  listenReady = true;
  const addr = sock.address();
  startOrExit('完成通知服务', () => store.registerNotifierListener(addr.port, process.pid));
  void processQueue();
});

// Fallback check every 8 seconds in case a UDP datagram was missed
const fallbackInterval = setInterval(() => {
  void processQueue();
}, 8000);

async function shutdown(): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(fallbackInterval);
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
  try {
    store.unregisterNotifierListener(process.pid);
  } catch {
    // ignore
  }
  try {
    sock.close();
  } catch {
    // ignore
  }
  // Give an already-running send a short chance to acknowledge. If it hangs,
  // stop its private process group and observe close before releasing SQLite.
  const deadline = setTimeout(() => {
    processes.killChildrenSync();
    store.close();
    process.exit(1);
  }, 5000);
  deadline.unref();
  const pending = activeQueuePromise;
  if (pending && processes.list().length > 0) {
    let grace: NodeJS.Timeout | undefined;
    await Promise.race([pending, new Promise<void>(resolve => { grace = setTimeout(resolve, 1000); })]);
    clearTimeout(grace);
  }
  await processes.shutdownAndWait(1000);
  await pending;
  clearTimeout(deadline);
  store.close();
  process.exit(0);
}

process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
