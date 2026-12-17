/**
 * Agent监管器 Event-Driven Completion Notifier Sidecar.
 * Wakes the originating Antigravity conversation ONLY when a Codex or OpenCode
 * task completes, fails, aborts, or requires user approval/input — zero polling tokens!
 */
import { execFile } from 'node:child_process';
import dgram from 'node:dgram';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SupervisorStore } from './store.js';

const store = new SupervisorStore();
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

function sendViaAgentApi(conversationId: string, content: string): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(
      resolveAgentApiBin(),
      ['send-message', conversationId, content],
      { timeout: 60_000, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(`agentapi failed: ${err.message}${stderr ? ` (${stderr.trim()})` : ''}`));
          return;
        }
        try {
          const parsed = JSON.parse(stdout) as { response?: { sendMessage?: { recipientId?: string } } };
          if (parsed?.response?.sendMessage?.recipientId === conversationId) {
            resolve();
            return;
          }
        } catch {
          // Some agentapi builds return empty/plain success output with exit code 0
        }
        resolve();
      },
    );
  });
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
      const nowTick = Date.now();
      if (nowTick - lastMaintenanceMs >= 60_000) {
        lastMaintenanceMs = nowTick;
        store.expireStaleNotifications(24 * 3600 * 1000);
        store.pruneFinishedNotifications(7 * 24 * 3600 * 1000);
      }
      if (idleSince.size > 200) {
        for (const key of Array.from(idleSince.keys()).slice(0, idleSince.size - 100)) idleSince.delete(key);
      }
      const pending = store.listPendingNotifications(20);
      for (const item of pending) {
        if (shuttingDown) break;
        // Re-check question state before waking: answered/expired approvals must never notify.
        if (item.id.startsWith('q:')) {
          const qid = item.id.slice(2);
          if (!store.isQuestionOpen(qid)) {
            store.cancelNotification(item.id);
            idleSince.delete(item.conversationId);
            continue;
          }
        }
        const now = Date.now();
        // Exponential backoff on repeated failures (min 10s after first error, capped at 90s)
        const backoffMs = item.retryCount > 0 ? Math.min(90_000, 10_000 * item.retryCount) : 90_000;
        if (item.attemptedMs && now - item.attemptedMs < backoffMs) {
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

        // Atomically claim the row so overlapping notifier instances can never double-deliver
        if (!store.claimNotification(item.id, item.attemptedMs)) {
          continue;
        }
        if (item.id.startsWith('q:') && !store.isQuestionOpen(item.id.slice(2))) {
          store.cancelNotification(item.id);
          idleSince.delete(item.conversationId);
          continue;
        }
        try {
          await sendViaAgentApi(item.conversationId, item.message);
          store.markNotificationDelivered(item.id);
          idleSince.delete(item.conversationId);
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          const exhausted = store.markNotificationRetryFailed(item.id, errMsg, 10);
          console.error(
            `[agent-supervisor-notifier] delivery ${exhausted ? 'permanently failed' : 'failed'} for ${item.id} (retry ${item.retryCount + 1}/10):`,
            errMsg,
          );
          if (!exhausted) needsQuickRetry = true;
        }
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
  listenReady = true;
  const addr = sock.address();
  store.registerNotifierListener(addr.port, process.pid);
  void processQueue();
});

// Fallback check every 8 seconds in case a UDP datagram was missed
const fallbackInterval = setInterval(() => {
  void processQueue();
}, 8000);

function shutdown(): void {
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
  const finishExit = () => {
    store.close();
    process.exit(0);
  };
  if (activeQueuePromise) {
    const grace = setTimeout(finishExit, 5000);
    void activeQueuePromise.finally(() => {
      clearTimeout(grace);
      finishExit();
    });
  } else {
    finishExit();
  }
}

process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
