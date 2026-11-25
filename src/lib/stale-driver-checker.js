/**
 * stale-driver-checker.js — Auto-offline drivers with stale GPS
 *
 * Runs every 10 minutes. For each tenant:
 *  1. Reads Settings › Automation (lib/automation.js): switched off → nothing; else the limit
 *     `driver_stale_timeout_minutes` (default 60)
 *  2. Finds drivers whose last GPS ping is older than the threshold
 *     and whose status is still 'available' or 'busy'
 *  3. Marks them as 'offline'
 *  4. Emits socket event so Live Map updates immediately
 */

import cron from 'node-cron';
import { query, execute } from './database.js';
import { getIO } from './socket.js';
import { getAutomation } from './automation.js';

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

// (exported so a test can run one pass without the cron)
export async function checkStaleDrivers() {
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
  // Settings › Automation › "Set drivers offline when their app goes quiet"
  const { driverOffline } = await getAutomation(tenantId);
  if (!driverOffline.enabled) return;
  const timeoutMin = driverOffline.minutes;

  // Find drivers with stale GPS whose status is still active
  const staleDrivers = await query(
    // Each driver's own latest ping (it grouped every company's location rows; release 1.1, N7)
    `SELECT * FROM (
       SELECT d.id, d.full_name, d.status,
              (SELECT MAX(x.recorded_at) FROM driver_locations x WHERE x.driver_id = d.id) AS last_ping
       FROM drivers d
       WHERE d.tenant_id = ? AND d.is_active = TRUE AND d.status IN ('available', 'busy')
     ) s
     WHERE s.last_ping IS NULL OR s.last_ping < DATE_SUB(NOW(), INTERVAL ? MINUTE)`,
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
