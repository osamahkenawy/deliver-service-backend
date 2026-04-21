/**
 * notification-cleanup.js — Notification table retention
 *
 * Daily cron that prunes the user_notifications table so it never grows
 * unbounded. Without this, a flood of delay alerts would compound forever.
 *
 * Retention rules (configurable via env):
 *   - READ rows older than NOTIF_READ_RETENTION_DAYS (default 30)   → delete
 *   - UNREAD rows older than NOTIF_UNREAD_RETENTION_DAYS (default 90) → delete
 *
 * Deletion is batched (BATCH_SIZE rows per statement) to keep transaction
 * size bounded and avoid replication / lock pressure on busy databases.
 */

import cron from 'node-cron';
import { execute } from './database.js';

let cronJob = null;
let isRunning = false;

const READ_RETENTION_DAYS   = parseInt(process.env.NOTIF_READ_RETENTION_DAYS   || '30', 10);
const UNREAD_RETENTION_DAYS = parseInt(process.env.NOTIF_UNREAD_RETENTION_DAYS || '90', 10);
const BATCH_SIZE            = 1000;
const MAX_BATCHES_PER_TICK  = 50; // safety: 50k rows max per category per night

async function pruneCategory(label, where, retentionDays) {
  let totalDeleted = 0;
  for (let i = 0; i < MAX_BATCHES_PER_TICK; i++) {
    const result = await execute(
      `DELETE FROM user_notifications
        WHERE ${where}
          AND created_at < DATE_SUB(NOW(), INTERVAL ? DAY)
        LIMIT ?`,
      [retentionDays, BATCH_SIZE]
    );
    const affected = result.affectedRows || 0;
    totalDeleted += affected;
    if (affected < BATCH_SIZE) break; // nothing left to delete in this category
  }
  if (totalDeleted > 0) {
    console.log(`[NotifCleanup] ${label}: pruned ${totalDeleted} rows older than ${retentionDays} days`);
  }
  return totalDeleted;
}

export async function runNotificationCleanup() {
  const startedAt = Date.now();
  let read = 0, unread = 0;
  try {
    read   = await pruneCategory('read',   'is_read = TRUE',  READ_RETENTION_DAYS);
    unread = await pruneCategory('unread', 'is_read = FALSE', UNREAD_RETENTION_DAYS);
  } catch (err) {
    console.error('[NotifCleanup] Error:', err.message);
  }
  console.log(`[NotifCleanup] Done in ${Date.now() - startedAt}ms — read=${read} unread=${unread}`);
  return { read, unread };
}

/**
 * Start the cleanup cron (daily at 03:15 server time).
 */
export function startNotificationCleanup() {
  if (cronJob) return;
  cronJob = cron.schedule('15 3 * * *', async () => {
    if (isRunning) {
      console.warn('[NotifCleanup] Previous run still in progress — skipping.');
      return;
    }
    isRunning = true;
    try {
      await runNotificationCleanup();
    } finally {
      isRunning = false;
    }
  });
  console.log('[NotifCleanup] Cron scheduled — daily at 03:15');
}
