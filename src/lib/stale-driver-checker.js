/**
 * stale-driver-checker.js — Auto-offline drivers with stale GPS
 *
 * Runs every 10 minutes. For each tenant:
 *  1. Reads `driver_stale_timeout_minutes` from settings (default: 60)
 *  2. Finds drivers whose last GPS ping is older than the threshold
 *     and whose status is still 'available' or 'busy'
 *  3. Marks them as 'offline'
 *  4. Emits socket event so Live Map updates immediately
 */

import cron from 'node-cron';
import { query, execute } from './database.js';
import { getIO } from './socket.js';

const DEFAULT_STALE_MINUTES = 60;
let cronJob = null;

export function startStaleDriverChecker() {
  if (cronJob) return;

  cronJob = cron.schedule('*/10 * * * *', async () => {
    try {
      await checkStaleDrivers();
    } catch (err) {
      console.error('[StaleDriver] Error:', err.message);
    }
  });

  console.log('[StaleDriver] Cron started — checking every 10 minutes');
}

async function checkStaleDrivers() {
  const tenants = await query('SELECT id FROM tenants WHERE is_active = TRUE');

  for (const tenant of tenants) {
    try {
      await processTenantStaleDrivers(tenant.id);
    } catch (err) {
      console.error(`[StaleDriver] tenant ${tenant.id}:`, err.message);
    }
  }
}

async function processTenantStaleDrivers(tenantId) {
  const [setting] = await query(
    "SELECT `value` FROM settings WHERE tenant_id = ? AND `key` = 'driver_stale_timeout_minutes'",
    [tenantId]
  );
  const timeoutMin = parseInt(setting?.value, 10) || DEFAULT_STALE_MINUTES;
  if (timeoutMin <= 0) return;

  // Find drivers with stale GPS whose status is still active
  const staleDrivers = await query(
    `SELECT d.id, d.full_name, d.status, dl.recorded_at as last_ping
     FROM drivers d
     LEFT JOIN (
       SELECT driver_id, MAX(recorded_at) as recorded_at
       FROM driver_locations
       GROUP BY driver_id
     ) dl ON dl.driver_id = d.id
     WHERE d.tenant_id = ? AND d.is_active = TRUE
       AND d.status IN ('available', 'busy')
       AND (
         dl.recorded_at IS NULL
         OR dl.recorded_at < DATE_SUB(NOW(), INTERVAL ? MINUTE)
       )`,
    [tenantId, timeoutMin]
  );

  if (!staleDrivers.length) return;

  const ids = staleDrivers.map(d => d.id);
  await execute(
    `UPDATE drivers SET status = 'offline' WHERE id IN (${ids.map(() => '?').join(',')}) AND status IN ('available', 'busy')`,
    ids
  );

  // Emit so Live Map updates
  const io = getIO();
  if (io) {
    for (const d of staleDrivers) {
      io.to(`tenant:${tenantId}`).emit('driver:location', {
        driver_id: d.id,
        status: 'offline',
        stale: true,
        timestamp: new Date().toISOString(),
      });
    }
  }

  console.log(`[StaleDriver] tenant ${tenantId}: marked ${staleDrivers.length} driver(s) offline (>${timeoutMin}min stale)`);
}
