/**
 * shipper-keys.js: API keys and webhook endpoints that belong to ONE shipper (docs/shipper-api-2026-11-23).
 *
 * A company gives a shipper's own system (their store, ERP, website) a key of its own. With it the shipper sees and
 * makes only their own orders: every order it creates is theirs (client_id comes from the key), every read is limited
 * to their orders, and it never reaches the company list of shippers, drivers or webhooks. A webhook endpoint with a
 * shipper sends that shipper's order events only (never cash settlements, never return requests).
 *
 * api_keys.client_id and webhook_endpoints.client_id: NULL = the whole company (as every key and endpoint was before).
 */
import { query, execute } from './database.js';

/** A shipper key starts with tds_, never td_: code from before shipper keys only takes td_, so if the old files ever come back
    (a rollback, a deploy built from old copies) a shipper key stops working instead of becoming a company key */
export const SHIPPER_KEY_PREFIX = 'tds_';

/** The most a shipper key can do: send, read and track their own orders */
export const SHIPPER_PERMISSIONS = ['orders:read', 'orders:write', 'tracking:read'];

/** The events a shipper's own endpoint can receive: their orders' steps and the driver on them */
export const SHIPPER_EVENTS = [
  'order.created', 'order.confirmed', 'order.pickup_assigned', 'order.assigned', 'order.picked_up', 'order.in_transit',
  'order.delivery_assigned', 'order.out_for_delivery', 'order.delivered', 'order.failed', 'order.returned',
  'order.cancelled', 'driver.assigned',
];

let ready = null;
/** Adds the two client_id columns once (idempotent; safe to call on every request) */
export function ensureShipperColumns() {
  if (!ready) {
    ready = (async () => {
      for (const table of ['api_keys', 'webhook_endpoints']) {
        try {
          const [has] = await query(
            "SELECT 1 AS x FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = 'client_id'",
            [table]
          );
          if (!has) await execute(`ALTER TABLE ${table} ADD COLUMN client_id INT NULL DEFAULT NULL, ADD INDEX idx_${table}_client (client_id)`);
        } catch (e) {
          // webhook_endpoints may not exist yet on a brand new database (webhooks.js creates it): try again next time
          console.error(`[shipper-keys] ${table}.client_id:`, e.message);
          ready = null;
        }
      }
    })();
  }
  return ready;
}

/** The shipper a key or endpoint is for: this company's, or null */
export async function shipperOf(tenantId, clientId) {
  const id = Number(clientId);
  if (!Number.isInteger(id) || id <= 0) return null;
  const [c] = await query(
    `SELECT id, full_name, company_name, phone, address_line1, area, city, emirate, latitude, longitude, is_active
     FROM clients WHERE id = ? AND tenant_id = ?`,
    [id, tenantId]
  );
  return c || null;
}

/** The name people know a shipper by: the business, else the person */
export const shipperName = (c) => (c ? (c.company_name || c.full_name || `#${c.id}`) : null);

/**
 * What a shipper's system leaves out is filled from the shipper's own record, as the shipper portal does:
 * sender name, phone and address, and the pickup pin when the shipper has one.
 */
export function fillSenderFromShipper(body, c) {
  const out = { ...body };
  const blank = (v) => v === undefined || v === null || String(v).trim() === '';
  if (blank(out.sender_name)) out.sender_name = c.company_name || c.full_name || null;
  if (blank(out.sender_phone)) out.sender_phone = c.phone || null;
  if (blank(out.sender_address)) {
    out.sender_address = [c.address_line1, c.area, c.city].filter((x) => !blank(x)).join(', ') || null;
    const lat = Number(c.latitude), lng = Number(c.longitude);
    if (blank(out.sender_lat) && blank(out.sender_lng) && Number.isFinite(lat) && Number.isFinite(lng) && lat !== 0 && lng !== 0) {
      out.sender_lat = lat;
      out.sender_lng = lng;
    }
  }
  return out;
}
