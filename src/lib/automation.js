/**
 * automation.js — Settings › Automation: which automatic jobs run for a company, and their limits.
 *
 *   auto_assign_enabled                                   new orders get a driver (lib/auto-assign.js), default off
 *   auto_unassign_enabled + order_accept_timeout_minutes  orders a driver doesn't accept go back (lib/acceptance-timeout.js), default on, 30 min
 *   driver_offline_enabled + driver_stale_timeout_minutes drivers whose app sends no location go offline (lib/stale-driver-checker.js), default on, 60 min
 *   late_alerts_enabled + late_alert_assigned_hours / late_alert_transit_hours
 *                                                         late order alerts (lib/delivery-delay-checker.js), default on, 6 h / 3 h
 *
 * Before the switches existed, a limit of 0 or less was how a job got turned off (0 was read as the
 * default, so only negative numbers worked). With no switch saved, such a limit still reads as off.
 */
import { query } from './database.js';

export const AUTOMATION_KEYS = [
  'auto_assign_enabled',
  'auto_unassign_enabled', 'order_accept_timeout_minutes',
  'driver_offline_enabled', 'driver_stale_timeout_minutes',
  'late_alerts_enabled', 'late_alert_assigned_hours', 'late_alert_transit_hours',
];

// Allowed ranges: the jobs run every 5 (unassign) and 10 (offline) minutes, so shorter limits can't be kept
export const LIMITS = {
  order_accept_timeout_minutes: { min: 5, max: 1440, def: 30 },
  driver_stale_timeout_minutes: { min: 10, max: 1440, def: 60 },
  late_alert_assigned_hours:    { min: 1, max: 72, def: 6 },
  late_alert_transit_hours:     { min: 1, max: 72, def: 3 },
};

const isSet = (v) => v !== undefined && v !== null && String(v).trim() !== '';
const flag = (v, def) => (isSet(v) ? ['true', '1', 'yes'].includes(String(v).trim().toLowerCase()) : def);
const limit = (map, key) => {
  const { min, max, def } = LIMITS[key];
  const n = Number(map[key]);
  if (!isSet(map[key]) || !Number.isFinite(n) || n <= 0) return def;
  return Math.min(max, Math.max(min, Math.round(n)));
};
const legacyOn = (v) => !isSet(v) || !Number.isFinite(Number(v)) || Number(v) > 0;

export function readAutomation(map = {}) {
  return {
    autoAssign: { enabled: flag(map.auto_assign_enabled, false) },
    acceptTimeout: {
      enabled: flag(map.auto_unassign_enabled, legacyOn(map.order_accept_timeout_minutes)),
      minutes: limit(map, 'order_accept_timeout_minutes'),
    },
    driverOffline: {
      enabled: flag(map.driver_offline_enabled, legacyOn(map.driver_stale_timeout_minutes)),
      minutes: limit(map, 'driver_stale_timeout_minutes'),
    },
    lateAlerts: {
      enabled: flag(map.late_alerts_enabled, true),
      assignedHours: limit(map, 'late_alert_assigned_hours'),
      transitHours: limit(map, 'late_alert_transit_hours'),
    },
  };
}

export const AUTOMATION_DEFAULTS = readAutomation({});

const keyList = AUTOMATION_KEYS.map(() => '?').join(',');

export async function getAutomation(tenantId) {
  const rows = await query(
    `SELECT \`key\`, \`value\` FROM settings WHERE tenant_id = ? AND \`key\` IN (${keyList})`,
    [tenantId, ...AUTOMATION_KEYS]
  );
  return readAutomation(Object.fromEntries(rows.map((r) => [r.key, r.value])));
}

// Every company that saved any of these settings (the others use AUTOMATION_DEFAULTS)
export async function getAutomationByTenant() {
  const rows = await query(`SELECT tenant_id, \`key\`, \`value\` FROM settings WHERE \`key\` IN (${keyList})`, AUTOMATION_KEYS);
  const maps = new Map();
  for (const r of rows) {
    if (!maps.has(r.tenant_id)) maps.set(r.tenant_id, {});
    maps.get(r.tenant_id)[r.key] = r.value;
  }
  return new Map([...maps].map(([tenantId, map]) => [tenantId, readAutomation(map)]));
}
