/**
 * integrations/engine.js: the connector framework (docs/integrations-2026-11/PLAN.md, release I1).
 *
 *   checkIntegration(integ)   asks the store for orders changed since the last check (I-D4) and handles each one once:
 *                             new open orders become Traseallo orders through lib/api-order.js (the API's own rules) or
 *                             wait for review (I-D7); a store cancel cancels ours when it is not picked up yet (I-D12)
 *   storeStatusBack(...)      called for every status change (webhook-dispatcher.js): picked up → tracking to the store,
 *                             delivered → delivered in the store (I-D11). Never throws, never blocks a status change
 *   startIntegrationChecks()  every minute, the integrations whose last check is 2 minutes old
 *   retryEvent / acceptWaiting / skipWaiting   the dashboard's buttons
 *
 * Salla (I5) pushes instead of being asked: salla-events.js hands each shipment to handleStoreOrder; here the shipment gets
 * our number and tracking link once the order exists, every status after that, and the store's access is kept fresh.
 */
import { query, execute } from '../database.js';
import { config } from '../../config.js';
import { decryptSecret } from '../secrets.js';
import { createApiOrder } from '../api-order.js';
import { onOrderCancelled } from '../order-lifecycle.js';
import { notifyStatusChange, createInAppNotification } from '../notify.js';
import { dispatchOrderWebhooks } from '../webhook-dispatcher.js';
import { ensureIntegrationSchema, integrationTablesExist, logEvent, jsonOf, statusBackOf, PROVIDER_NAMES } from './schema.js';
import { shopify } from './shopify.js';
import { woocommerce } from './woocommerce.js';
import { StoreError } from './http.js';
import { SALLA_STATUS, updateShipment, sallaMayFollow, accessToken, storeInfo, installOf } from './salla.js';
import * as gsheets from './sheets.js';
import { booksSync, booksRetry } from './books-sync.js';
import { sweepAccountingAddons } from '../accounting-addon.js';

export const CLIENTS = { shopify, woocommerce };

const CHECK_EVERY_S = 120;
const OVERLAP_MS = 2 * 60 * 1000;
const NOT_PICKED_UP = ['pending', 'confirmed', 'assigned', 'accepted', 'pickup_assigned', 'delivery_assigned'];
const SHIPPED = ['picked_up', 'in_transit', 'out_for_delivery'];

export function credsOf(integ) {
  const c = jsonOf(decryptSecret(integ.credentials || ''), {}) || {};
  return { shop: integ.shop, ...c };
}

export function trackingUrl(token) {
  let base = config.frontendUrl || 'http://localhost:5173';
  if (process.env.NODE_ENV === 'production' && base.includes('localhost')) base = 'https://delivery.traseallo.com';
  return `${base.replace(/\/+$/, '')}/track/${token}`;
}

const statusesOf = (integ) => {
  const s = jsonOf(integ.statuses, null);
  return Array.isArray(s) && s.length ? s : ['processing'];
};

/** The order body (API v1 fields) for one store order */
export function orderBody(integ, so) {
  const items = so.items || [];
  const description = items.map((i) => `${i.quantity} × ${i.name}`).join(', ').slice(0, 500) || null;
  if (so.isReturn) return returnBody(integ, so, description);
  if (integ.provider === 'sheets') return sheetBody(integ, so);
  const body = {
    recipient_name: so.recipient.name,
    recipient_phone: so.recipient.phone,
    recipient_address: so.recipient.address || [so.recipient.area, so.recipient.region].filter(Boolean).join(', ') || so.recipient.country || '',
    recipient_area: so.recipient.area || null,
    recipient_emirate: so.recipient.region || null,
    payment_method: so.cod ? 'cod' : 'prepaid',
    cod_amount: so.cod ? so.codAmount : 0,
    description,
    special_instructions: so.note ? String(so.note).slice(0, 500) : null,
    reference_id: String(so.number).slice(0, 100),
    items: items.slice(0, 50).map((i) => ({ name: i.name, quantity: i.quantity })),
    // I-D9: the store already charged its customer for shipping; our fee is the sender's, the cash stays the store's amount
    fee_payer: 'sender',
  };
  if (so.recipient.lat != null && so.recipient.lng != null) { body.recipient_lat = so.recipient.lat; body.recipient_lng = so.recipient.lng; }
  if (so.weightKg) body.weight_kg = so.weightKg;
  if (integ.client_id) body.client_id = integ.client_id;
  else if (integ.pickup_warehouse_id) body.pickup_warehouse_id = integ.pickup_warehouse_id;
  return body;
}

/** A Google Sheets row (I-D20): the fee follows the company's own rules and default payer, like Upload orders */
function sheetBody(integ, so) {
  const notes = [so.altPhone ? `Second phone: ${so.altPhone}` : null, so.source ? `Google Sheets: ${so.source.sheet}, row ${so.source.row}` : null]
    .filter(Boolean).join('. ');
  const body = {
    recipient_name: so.recipient.name,
    recipient_phone: so.recipient.phone,
    recipient_address: so.recipient.address,
    recipient_area: so.recipient.area || null,
    recipient_emirate: so.recipient.region || null,
    payment_method: so.cod ? 'cod' : 'prepaid',
    cod_amount: so.cod ? so.codAmount : 0,
    description: so.description || null,
    special_instructions: so.note || null,
    notes: notes || null,
    reference_id: so.reference ? String(so.reference).slice(0, 100) : null,
  };
  if (so.recipient.lat != null && so.recipient.lng != null) { body.recipient_lat = so.recipient.lat; body.recipient_lng = so.recipient.lng; }
  if (so.weightKg) body.weight_kg = so.weightKg;
  if (integ.client_id) body.client_id = integ.client_id;
  else if (integ.pickup_warehouse_id) body.pickup_warehouse_id = integ.pickup_warehouse_id;
  return body;
}

/** A Salla return: picked up from the customer (sender), taken back to the store (recipient), nothing to collect */
function returnBody(integ, so, description) {
  const s = so.sender || {};
  const body = {
    order_type: 'return',
    sender_name: s.name || 'Customer',
    sender_phone: s.phone || null,
    sender_address: s.address || [s.area, s.region].filter(Boolean).join(', ') || null,
    recipient_name: so.recipient.name,
    recipient_phone: so.recipient.phone,
    recipient_address: so.recipient.address || [so.recipient.area, so.recipient.region].filter(Boolean).join(', ') || so.recipient.country || '',
    recipient_area: so.recipient.area || null,
    recipient_emirate: so.recipient.region || null,
    payment_method: 'prepaid',
    cod_amount: 0,
    description: description ? `Return: ${description}`.slice(0, 500) : 'Return',
    special_instructions: so.note ? String(so.note).slice(0, 500) : null,
    reference_id: String(so.number).slice(0, 100),
    items: (so.items || []).slice(0, 50).map((i) => ({ name: i.name, quantity: i.quantity })),
    fee_payer: 'sender',
  };
  if (s.lat != null && s.lng != null) { body.sender_lat = s.lat; body.sender_lng = s.lng; }
  if (so.recipient.lat != null && so.recipient.lng != null) { body.recipient_lat = so.recipient.lat; body.recipient_lng = so.recipient.lng; }
  if (so.weightKg) body.weight_kg = so.weightKg;
  // A return goes back to the store, never out of a pickup place
  if (integ.client_id) body.client_id = integ.client_id;
  return body;
}

const summaryOf = (so) => ({
  name: so.recipient.name, phone: so.recipient.phone, area: so.recipient.area || so.recipient.region || '',
  address: so.recipient.address, cod: so.cod ? so.codAmount : 0, currency: so.currency, items: (so.items || []).length,
  created: so.createdAt, store_order_id: so.storeOrderId || undefined, return: so.isReturn || undefined,
});

/** Makes the Traseallo order for one store_integration_orders row (auto, accept, retry) */
async function createFromRow(integ, row, { by = 'auto' } = {}) {
  const body = jsonOf(row.payload, null);
  if (!body) return { ok: false, code: 'NO_PAYLOAD', message: 'Nothing to create' };
  const name = PROVIDER_NAMES[integ.provider] || integ.provider;
  const r = await createApiOrder({
    tenantId: integ.tenant_id, body, via: integ.provider,
    statusNote: `Order from ${name} ${row.external_number || ''}`.trim(),
    auditAction: 'order.created_via_integration',
    source: { integration_id: integ.id, provider: integ.provider, store_order: row.external_number, by },
  });
  if (r.status === 201 && r.json?.data?.id) {
    const orderId = r.json.data.id;
    await execute("UPDATE store_integration_orders SET state = 'created', order_id = ?, error = NULL, error_code = NULL WHERE id = ?", [orderId, row.id]);
    await logEvent(integ, { kind: 'order_in', number: row.external_number, orderId,
      message: `Order ${row.external_number} came in as ${r.json.data.order_number}`,
      detail: { order_number: r.json.data.order_number, by, ...(body.order_type === 'return' ? { return: true } : {}) } });
    // Salla: the shipment gets our number and the tracking link now (a failure is logged with Retry, the order stays)
    if (integ.provider === 'salla') await sallaSend(integ, { ...row, order_id: orderId, back_state: null }, 'created');
    if (integ.provider === 'sheets') await sheetsBack(integ, { external_id: row.external_id, external_number: row.external_number, order_id: orderId }, 'created');
    return { ok: true, orderId, orderNumber: r.json.data.order_number };
  }
  const code = r.json?.code || (r.status >= 500 ? 'SERVER' : 'REFUSED');
  const message = String(r.json?.message || 'Could not create the order').slice(0, 500);
  await execute("UPDATE store_integration_orders SET state = 'failed', error = ?, error_code = ? WHERE id = ?", [message, code, row.id]);
  if (integ.provider === 'sheets') await sheetsNote(integ, row.external_id, 'not_made', message);
  await logEvent(integ, { kind: 'order_failed', ok: false, number: row.external_number,
    message: `Order ${row.external_number} could not be created: ${message}`, detail: { code, reason: message },
    retry: { type: 'order', row_id: row.id } });
  return { ok: false, code, message };
}

/** Cancels our order when the store cancels and it is not picked up yet (I-D12) */
export async function storeCancelledRow(integ, row) {
  return storeCancelled(integ, row);
}
async function storeCancelled(integ, row) {
  if (row.state === 'waiting' || row.state === 'failed') {
    await execute("UPDATE store_integration_orders SET state = 'cancelled' WHERE id = ?", [row.id]);
    await logEvent(integ, { kind: 'store_cancelled', number: row.external_number, message: `Order ${row.external_number} was cancelled in the store`, detail: { ours: 'none' } });
    return;
  }
  if (row.state !== 'created' || !row.order_id) return;
  const [order] = await query('SELECT id, status, driver_id, order_number FROM orders WHERE id = ? AND tenant_id = ?', [row.order_id, integ.tenant_id]);
  if (!order || order.status === 'cancelled') return;
  if (!NOT_PICKED_UP.includes(order.status)) {
    await execute("UPDATE store_integration_orders SET state = 'cancelled' WHERE id = ?", [row.id]);
    await logEvent(integ, { kind: 'store_cancelled', ok: false, number: row.external_number, orderId: order.id,
      message: `Order ${row.external_number} was cancelled in the store, but ${order.order_number} is already ${order.status}: nothing was cancelled`,
      detail: { ours: 'kept', order_number: order.order_number, status: order.status } });
    await alertAdmins(integ, 'cancel_after_pickup', { number: row.external_number, order_number: order.order_number });
    return;
  }
  const upd = await execute("UPDATE orders SET status = 'cancelled', cancelled_at = NOW(), updated_at = NOW() WHERE id = ? AND status = ?", [order.id, order.status]);
  if (!upd.affectedRows) return;
  // Before the status hooks run, so the cancel is not sent back to the store that made it
  await execute("UPDATE store_integration_orders SET state = 'cancelled' WHERE id = ?", [row.id]);
  const name = PROVIDER_NAMES[integ.provider] || integ.provider;
  await execute("INSERT INTO order_status_logs (order_id, status, note, changed_by) VALUES (?, 'cancelled', ?, NULL)", [order.id, `Cancelled in ${name}`]);
  await onOrderCancelled({ tenantId: integ.tenant_id, orderId: order.id, note: `Cancelled in ${name}`, driverId: order.driver_id });
  notifyStatusChange({ orderId: order.id, status: 'cancelled', tenantId: integ.tenant_id });
  dispatchOrderWebhooks({ tenantId: integ.tenant_id, orderId: order.id, status: 'cancelled' });
  await logEvent(integ, { kind: 'store_cancelled', number: row.external_number, orderId: order.id,
    message: `Order ${row.external_number} was cancelled in the store, so ${order.order_number} was cancelled`, detail: { ours: 'cancelled', order_number: order.order_number } });
}

/** One store order, once (I-D5, I-D7) */
export async function handleStoreOrder(integ, so) {
  // A paused Salla store keeps sending shipments (the merchant chose us): they wait for review instead
  if (integ.provider === 'salla' && integ.state === 'paused') integ = { ...integ, mode: 'review' };
  const [row] = await query('SELECT * FROM store_integration_orders WHERE integration_id = ? AND external_id = ?', [integ.id, so.externalId]);
  if (so.cancelled) { if (row) await storeCancelled(integ, row); return 'cancelled'; }
  if (row) return 'known';
  if (!so.open || !so.unfulfilled) return 'not_open';
  if (so.createdAt && new Date(so.createdAt) < new Date(integ.since)) return 'before';
  const body = orderBody(integ, so);
  const ins = await execute(
    `INSERT IGNORE INTO store_integration_orders (integration_id, tenant_id, external_id, external_number, state, payload, summary)
     VALUES (?, ?, ?, ?, 'new', ?, ?)`,
    [integ.id, integ.tenant_id, so.externalId, String(so.number).slice(0, 64), JSON.stringify(body), JSON.stringify(summaryOf(so))]);
  if (!ins.affectedRows) return 'known';
  const [fresh] = await query('SELECT * FROM store_integration_orders WHERE id = ?', [ins.insertId]);
  if (integ.mode === 'review') {
    await execute("UPDATE store_integration_orders SET state = 'waiting' WHERE id = ?", [fresh.id]);
    await logEvent(integ, { kind: 'order_waiting', number: fresh.external_number, message: `Order ${fresh.external_number} is waiting for your review` });
    if (integ.provider === 'sheets') await sheetsNote(integ, fresh.external_id, 'waiting');
    return 'waiting';
  }
  const r = await createFromRow(integ, fresh);
  return r.ok ? 'created' : 'failed';
}

export async function alertAdmins(integ, reason, extra = {}) {
  try {
    const name = PROVIDER_NAMES[integ.provider] || integ.provider;
    const store = integ.name || integ.shop;
    const users = await query("SELECT id FROM users WHERE tenant_id = ? AND role = 'admin' AND is_active = TRUE", [integ.tenant_id]);
    const linked = reason === 'salla_linked';
    const title = linked ? 'Store connected' : 'Integration needs attention';
    const body = linked
      ? `${name} ${extra.store || store}: connected. New shipments will come in as orders.`
      : reason === 'cancel_after_pickup'
        ? `${name} ${store}: order ${extra.number} was cancelled in the store after ${extra.order_number} was picked up.`
        : `${name} ${store}: ${extra.message || 'the last checks failed'}. Open the integration to fix it.`;
    for (const u of users) {
      await createInAppNotification({ tenantId: integ.tenant_id, userId: u.id, title, body, type: linked ? 'success' : 'warning', icon: linked ? '🔗' : '⚠️', link: `/integrations/${integ.id}` });
    }
  } catch (e) {
    console.error('[Integrations] alert:', e.message);
  }
}

/** One check of one store; never two at once for the same store (the minute job and Check now) */
const inFlight = new Set();
export async function checkIntegration(integ, opts = {}) {
  if (inFlight.has(integ.id)) return { ok: false, code: 'BUSY', message: 'A check of this store is running. Try again in a moment.' };
  inFlight.add(integ.id);
  try {
    // The row as it is now (the caller's copy can be a few seconds old)
    const [fresh] = await query('SELECT * FROM store_integrations WHERE id = ?', [integ.id]);
    return await checkOnce(fresh || integ, opts);
  } finally {
    inFlight.delete(integ.id);
  }
}

async function checkOnce(integ, { manual = false } = {}) {
  if (integ.provider === 'salla') return sallaCheck(integ, { manual });
  if (integ.provider === 'sheets') return sheetsCheck(integ, { manual });
  // Accounting apps (Zoho Books ZB1, QuickBooks QB1): the same engine (books-sync.js)
  if (integ.provider === 'zoho_books' || integ.provider === 'quickbooks') return booksCheck(integ, { manual });
  const client = CLIENTS[integ.provider];
  if (!client) return { ok: false, code: 'PROVIDER' };
  const creds = credsOf(integ);
  const sinceMs = Math.max(new Date(integ.cursor_at || integ.since).getTime() - OVERLAP_MS, new Date(integ.since).getTime() - OVERLAP_MS);
  const since = new Date(sinceMs).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const counts = { created: 0, waiting: 0, failed: 0, cancelled: 0 };
  try {
    const raw = integ.provider === 'woocommerce'
      ? await client.fetchChanged(creds, since, statusesOf(integ))
      : await client.fetchChanged(creds, since);
    let cursor = integ.cursor_at ? new Date(integ.cursor_at).getTime() : null;
    for (const o of raw) {
      const so = integ.provider === 'woocommerce' ? client.toStoreOrder(o, statusesOf(integ)) : client.toStoreOrder(o);
      try {
        const r = await handleStoreOrder(integ, so);
        if (counts[r] !== undefined) counts[r] += 1;
      } catch (e) {
        console.error(`[Integrations] ${integ.provider} #${integ.id} order ${so.number}:`, e.message);
      }
      const t = so.updatedAt ? new Date(so.updatedAt).getTime() : null;
      if (t && Number.isFinite(t) && (!cursor || t > cursor)) cursor = Math.min(t, Date.now());
    }
    await execute(
      `UPDATE store_integrations SET last_ok_at = NOW(), last_check_at = NOW(), fail_count = 0, last_error = NULL, last_error_code = NULL,
         alerted_at = NULL, cursor_at = COALESCE(?, cursor_at), state = IF(state = 'error', 'active', state) WHERE id = ?`,
      [cursor ? new Date(cursor) : null, integ.id]);
    if (integ.state === 'error') await logEvent(integ, { kind: 'working_again', message: 'The store answers again' });
    return { ok: true, ...counts };
  } catch (e) {
    const code = e instanceof StoreError ? e.code : 'SERVER';
    const message = String(e.message || 'Check failed').slice(0, 500);
    const fails = (Number(integ.fail_count) || 0) + 1;
    const hard = ['AUTH', 'FORBIDDEN', 'NOT_FOUND'].includes(code);
    await execute(
      "UPDATE store_integrations SET last_check_at = NOW(), fail_count = ?, last_error = ?, last_error_code = ?, state = IF(? AND state = 'active', 'error', state) WHERE id = ?",
      [fails, message, code, hard ? 1 : 0, integ.id]);
    // One log line per problem, not one every two minutes
    if (fails === 1 || hard || manual || integ.last_error_code !== code) {
      await logEvent(integ, { kind: 'check_failed', ok: false, message: `Could not check the store: ${message}`, detail: { code, reason: message } });
    }
    if (hard || fails >= 3) {
      // One alert per problem: whoever sets alerted_at first sends it
      const claim = await execute('UPDATE store_integrations SET alerted_at = NOW() WHERE id = ? AND alerted_at IS NULL', [integ.id]);
      if (claim.affectedRows) await alertAdmins(integ, 'check', { message });
    }
    return { ok: false, code, message };
  }
}

/**
 * The activity is kept for one day (owner, Nov 16 2026: "no need to save it in db, after one day remove it"). A problem that
 * still offers Retry stays until it is retried, at most 30 days, so a record that did not go is not lost from Problems.
 * What was sent (store_integration_orders, books_links) is not activity and is kept. Check now's result shows in its toast
 * only (no activity line). Runs hourly from the tick.
 */
export async function pruneActivity() {
  let gone = 0;
  for (let i = 0; i < 20; i++) {
    const r = await execute(
      `DELETE FROM store_integration_events WHERE created_at < DATE_SUB(NOW(), INTERVAL 1 DAY)
         AND NOT (ok = 0 AND retry IS NOT NULL AND retried_at IS NULL AND created_at >= DATE_SUB(NOW(), INTERVAL 30 DAY))
       LIMIT 5000`);
    gone += r.affectedRows || 0;
    if ((r.affectedRows || 0) < 5000) break;
  }
  return gone;
}
let prunedAt = 0;

let running = false;
async function tick() {
  if (running) return;
  running = true;
  try {
    if (!(await integrationTablesExist())) return;
    if (Date.now() - prunedAt > 60 * 60 * 1000) {
      prunedAt = Date.now();
      await pruneActivity().catch((e) => console.error('[Integrations] activity cleanup:', e.message));
      // The accounting connector add-on (QB1): every company's bill matches its accounting app, also after a Stripe outage
      sweepAccountingAddons().catch((e) => console.error('[Integrations] accounting add-on check:', e.message));
    }
    const due = await query(
      `SELECT * FROM store_integrations
        WHERE state IN ('active', 'error') AND credentials IS NOT NULL AND credentials <> ''
          AND (last_check_at IS NULL OR last_check_at < DATE_SUB(NOW(), INTERVAL ${CHECK_EVERY_S - 10} SECOND))
        ORDER BY last_check_at IS NULL DESC, last_check_at ASC LIMIT 25`);
    for (const integ of due) {
      // A store with a refused key is checked every 30 minutes, not every 2
      if (integ.state === 'error' && ['AUTH', 'FORBIDDEN', 'NOT_FOUND', 'SETUP'].includes(integ.last_error_code)
          && integ.last_check_at && Date.now() - new Date(integ.last_check_at).getTime() < 30 * 60 * 1000) continue;
      await checkIntegration(integ).catch((e) => console.error('[Integrations] check:', e.message));
    }
  } catch (e) {
    console.error('[Integrations] tick:', e.message);
  } finally {
    running = false;
  }
}

export function startIntegrationChecks() {
  setTimeout(tick, 20 * 1000);
  setInterval(tick, 60 * 1000);
  console.log('[Integrations] store checks started (every 2 minutes)');
}

/* ── Status back (I-D11) ─────────────────────────────────────────────── */

async function companyName(tenantId) {
  const [t] = await query('SELECT name FROM tenants WHERE id = ?', [tenantId]);
  return t?.name || 'Traseallo';
}

export async function storeStatusBack({ tenantId, orderId, status, retry = false }) {
  try {
    if (!(await integrationTablesExist())) return { skipped: 'no_tables' };
    const [row] = await query(
      `SELECT io.id AS io_id, io.external_id, io.external_number, io.back_state, i.*
         FROM store_integration_orders io JOIN store_integrations i ON i.id = io.integration_id
        WHERE io.order_id = ? AND io.tenant_id = ? AND io.state = 'created' LIMIT 1`, [orderId, tenantId]);
    if (!row || row.state === 'disconnected' || !row.credentials) return { skipped: 'none' };
    const integ = row;
    if (integ.provider === 'sheets') {
      const step = gsheets.stepOf(status);
      if (!step) return { skipped: 'status' };
      return sheetsBack(integ, { external_id: row.external_id, external_number: row.external_number, order_id: orderId }, step, { retry });
    }
    if (integ.provider === 'salla') {
      // pending or confirmed: only sends when the first update (our number) failed before, as its Retry
      const to = SALLA_STATUS[status] || (['pending', 'confirmed'].includes(status) ? 'created' : null);
      if (!to) return { skipped: 'status' };
      return sallaSend({ ...integ, id: integ.id }, { id: row.io_id, external_id: row.external_id, external_number: row.external_number,
        order_id: orderId, back_state: row.back_state }, to, { retry });
    }
    const sw = statusBackOf(integ);
    const back = jsonOf(row.back_state, {}) || {};
    const step = SHIPPED.includes(status) ? 'picked_up' : status === 'delivered' ? 'delivered' : ['failed', 'returned'].includes(status) ? status : null;
    if (!step) return { skipped: 'status' };
    if (step === 'picked_up' && (!sw.picked_up || back.picked_up)) return { skipped: 'done_or_off' };
    if (step === 'delivered' && (!sw.delivered || back.delivered)) return { skipped: 'done_or_off' };
    if ((step === 'failed' || step === 'returned') && (!sw.problems || integ.provider !== 'woocommerce' || back[step])) return { skipped: 'done_or_off' };
    const [order] = await query('SELECT id, order_number, tracking_token, failure_reason FROM orders WHERE id = ? AND tenant_id = ?', [orderId, tenantId]);
    if (!order) return { skipped: 'order' };
    const creds = credsOf(integ);
    const company = await companyName(tenantId);
    const url = order.tracking_token ? trackingUrl(order.tracking_token) : null;
    const done = { ...back };
    try {
      if (integ.provider === 'shopify') {
        const gid = `gid://shopify/Order/${row.external_id}`;
        if (!done.fulfillment_id && (step === 'picked_up' || step === 'delivered')) {
          const f = await shopify.fulfil(creds, gid, { company, number: order.order_number, url, notifyCustomer: sw.notify_customer });
          done.fulfillment_id = f.fulfillmentId;
          done.picked_up = true;
        }
        if (step === 'delivered' && done.fulfillment_id) {
          await shopify.markDelivered(creds, done.fulfillment_id);
          done.delivered = true;
        }
      } else if (integ.provider === 'woocommerce') {
        const id = row.external_id;
        if (step === 'picked_up' || (step === 'delivered' && !done.picked_up && sw.picked_up)) {
          await woocommerce.addNote(creds, id, `${company} picked up the order (${order.order_number}). Track it: ${url}`, sw.notify_customer);
          done.picked_up = true;
        }
        if (step === 'delivered') {
          await woocommerce.setStatus(creds, id, 'completed');
          done.delivered = true;
        }
        if (step === 'failed' || step === 'returned') {
          const why = order.failure_reason ? `: ${order.failure_reason}` : '';
          await woocommerce.addNote(creds, id, step === 'failed'
            ? `${company} could not deliver ${order.order_number}${why}`
            : `${company} is returning ${order.order_number} to the sender`, false);
          done[step] = true;
        }
      }
      await execute('UPDATE store_integration_orders SET back_state = ? WHERE id = ?', [JSON.stringify(done), row.io_id]);
      await logEvent(integ, { kind: 'status_back', number: row.external_number, orderId,
        message: `Sent ${step.replace('_', ' ')} for ${row.external_number} to the store`, detail: { step, order_number: order.order_number, retry } });
      return { ok: true, step };
    } catch (e) {
      const code = e instanceof StoreError ? e.code : 'SERVER';
      await logEvent(integ, { kind: 'status_back_failed', ok: false, number: row.external_number, orderId,
        message: `Could not send ${step.replace('_', ' ')} for ${row.external_number}: ${e.message}`,
        detail: { step, code, reason: String(e.message).slice(0, 300), order_number: order.order_number },
        retry: { type: 'back', order_id: orderId, status } });
      return { ok: false, code, message: e.message };
    }
  } catch (e) {
    console.error('[Integrations] status back:', e.message);
    return { ok: false, code: 'SERVER' };
  }
}

/* ── Buttons ─────────────────────────────────────────────────────────── */

export async function loadIntegration(tenantId, id) {
  await ensureIntegrationSchema();
  const [integ] = await query('SELECT * FROM store_integrations WHERE id = ? AND tenant_id = ?', [id, tenantId]);
  return integ || null;
}

export async function acceptWaiting(integ, rowId) {
  const [row] = await query("SELECT * FROM store_integration_orders WHERE id = ? AND integration_id = ? AND state IN ('waiting', 'failed')", [rowId, integ.id]);
  if (!row) return { ok: false, code: 'NOT_WAITING' };
  const claim = await execute("UPDATE store_integration_orders SET state = 'new' WHERE id = ? AND state = ?", [row.id, row.state]);
  if (!claim.affectedRows) return { ok: false, code: 'NOT_WAITING' };
  return createFromRow(integ, row, { by: 'review' });
}

export async function skipWaiting(integ, rowId) {
  const upd = await execute("UPDATE store_integration_orders SET state = 'skipped' WHERE id = ? AND integration_id = ? AND state IN ('waiting', 'failed')", [rowId, integ.id]);
  if (!upd.affectedRows) return { ok: false, code: 'NOT_WAITING' };
  const [row] = await query('SELECT external_number FROM store_integration_orders WHERE id = ?', [rowId]);
  await logEvent(integ, { kind: 'order_skipped', number: row?.external_number, message: `Order ${row?.external_number} was skipped` });
  return { ok: true };
}

export async function retryEvent(integ, eventId) {
  const [ev] = await query('SELECT * FROM store_integration_events WHERE id = ? AND integration_id = ? AND ok = 0', [eventId, integ.id]);
  const retry = jsonOf(ev?.retry, null);
  if (!ev || !retry) return { ok: false, code: 'NOTHING_TO_RETRY' };
  if (ev.retried_at) return { ok: false, code: 'ALREADY_RETRIED' };
  await execute('UPDATE store_integration_events SET retried_at = NOW() WHERE id = ?', [ev.id]);
  if (retry.type === 'order') return acceptWaiting(integ, retry.row_id);
  if (retry.type === 'back') return storeStatusBack({ tenantId: integ.tenant_id, orderId: retry.order_id, status: retry.status, retry: true });
  if (retry.type === 'books') {
    const r = await booksRetry(integ, retry);
    if (r.ok) checkIntegration(integ, { manual: true }).catch((e) => console.error('[Integrations] books retry:', e.message));
    return r;
  }
  return { ok: false, code: 'NOTHING_TO_RETRY' };
}

/* ── Salla (I5) ──────────────────────────────────────────────────────── */

const merchantOf = (integ) => Number(integ.shop) || null;

// One update at a time per shipment, so two quick status changes reach Salla in order
const sallaQueue = new Map();
function sallaSend(integ, row, to, opts = {}) {
  const key = row.id;
  const prev = sallaQueue.get(key) || Promise.resolve();
  const next = prev.catch(() => {}).then(() => sallaSendNow(integ, row, to, opts));
  sallaQueue.set(key, next);
  next.finally(() => { if (sallaQueue.get(key) === next) sallaQueue.delete(key); });
  return next;
}

async function sallaSendNow(integ, row, to, { retry = false } = {}) {
  const [fresh] = await query('SELECT back_state FROM store_integration_orders WHERE id = ?', [row.id]);
  const back = jsonOf(fresh?.back_state ?? row.back_state, {}) || {};
  if (to !== 'created' && !back.salla_number) {
    // The shipment never got our number (that call failed): send it first, with this status
  } else if (!sallaMayFollow(back.salla_status, to)) {
    return { skipped: 'done' };
  }
  const [order] = await query('SELECT id, order_number, tracking_token, failure_reason FROM orders WHERE id = ? AND tenant_id = ?', [row.order_id, integ.tenant_id]);
  if (!order) return { skipped: 'order' };
  const company = await companyName(integ.tenant_id);
  const url = order.tracking_token ? trackingUrl(order.tracking_token) : null;
  const body = { shipment_number: order.order_number, status: to };
  if (!back.salla_number || to === 'created') {
    body.tracking_number = order.order_number;
    if (url && url.length <= 300) body.tracking_link = url;
    body.external_company_name = company.slice(0, 100);
  }
  if (to === 'unable_to_deliver' && order.failure_reason) body.status_note = String(order.failure_reason).slice(0, 250);
  try {
    await updateShipment(merchantOf(integ), row.external_id, body);
    const done = { ...back, salla_number: order.order_number, salla_status: to, ...(to === 'created' ? {} : { [to]: true }) };
    await execute('UPDATE store_integration_orders SET back_state = ? WHERE id = ?', [JSON.stringify(done), row.id]);
    await logEvent(integ, { kind: 'status_back', number: row.external_number, orderId: order.id,
      message: `Sent ${to.replace(/_/g, ' ')} for ${row.external_number} to Salla`, detail: { step: to, order_number: order.order_number, retry } });
    return { ok: true, step: to };
  } catch (e) {
    const code = e instanceof StoreError ? e.code : 'SERVER';
    const status = Object.keys(SALLA_STATUS).find((k) => SALLA_STATUS[k] === to) || to;
    await logEvent(integ, { kind: 'status_back_failed', ok: false, number: row.external_number, orderId: order.id,
      message: `Could not send ${to.replace(/_/g, ' ')} for ${row.external_number} to Salla: ${e.message}`,
      detail: { step: to, code, reason: String(e.message).slice(0, 300), order_number: order.order_number },
      retry: { type: 'back', order_id: order.id, status: to === 'created' ? 'confirmed' : status } });
    return { ok: false, code, message: e.message };
  }
}

/** The minute job for a Salla store: keeps the access fresh (renewed 2 days before it ends), asks Salla every 6 hours */
async function sallaCheck(integ, { manual = false } = {}) {
  const merchant = merchantOf(integ);
  try {
    if (!merchant) throw new StoreError('AUTH', 'No Salla store is linked yet');
    const install = await installOf(merchant);
    if (!install || install.state === 'uninstalled') throw new StoreError('UNINSTALLED', 'The store removed the Traseallo app in Salla');
    await accessToken(merchant);
    const stale = !integ.last_ok_at || Date.now() - new Date(integ.last_ok_at).getTime() > 6 * 3600 * 1000;
    let name = null;
    if (manual || stale) name = (await storeInfo(merchant)).name;
    await execute(
      `UPDATE store_integrations SET last_ok_at = IF(?, NOW(), last_ok_at), last_check_at = NOW(), fail_count = 0, last_error = NULL,
         last_error_code = NULL, alerted_at = NULL, name = COALESCE(?, name), state = IF(state = 'error', 'active', state) WHERE id = ?`,
      [manual || stale ? 1 : 0, name, integ.id]);
    if (integ.state === 'error') await logEvent(integ, { kind: 'working_again', message: 'Salla answers again' });
    return { ok: true, created: 0, waiting: 0, failed: 0, cancelled: 0 };
  } catch (e) {
    const code = e instanceof StoreError ? e.code : 'SERVER';
    const message = String(e.message || 'Check failed').slice(0, 500);
    const fails = (Number(integ.fail_count) || 0) + 1;
    const hard = ['AUTH', 'FORBIDDEN', 'UNINSTALLED'].includes(code);
    await execute(
      "UPDATE store_integrations SET last_check_at = NOW(), fail_count = ?, last_error = ?, last_error_code = ?, state = IF(? AND state = 'active', 'error', state) WHERE id = ?",
      [fails, message, code, hard ? 1 : 0, integ.id]);
    if (fails === 1 || manual || integ.last_error_code !== code) {
      await logEvent(integ, { kind: 'check_failed', ok: false, message: `Could not reach Salla: ${message}`, detail: { code, reason: message } });
    }
    if (hard || fails >= 3) {
      const claim = await execute('UPDATE store_integrations SET alerted_at = NOW() WHERE id = ? AND alerted_at IS NULL', [integ.id]);
      if (claim.affectedRows) await alertAdmins(integ, 'check', { message });
    }
    return { ok: false, code, message };
  }
}

/* ── Google Sheets (I2) ──────────────────────────────────────────────── */

export function sheetConfigOf(integ) {
  const c = jsonOf(integ.config, {}) || {};
  return { tab: c.tab || null, gid: c.gid ?? null, columns: c.columns || {}, lang: c.lang === 'ar' ? 'ar' : 'en', title: c.title || integ.name || 'Sheet' };
}

// The last read of each sheet (rows by fingerprint), so the order made from a row is written back without reading again
const sheetCache = new Map();

async function sheetRead(integ) {
  const cfg = sheetConfigOf(integ);
  const { headers, rows } = await gsheets.readTab(integ.shop, cfg.tab);
  const cols = await gsheets.ensureOurColumns(integ.shop, cfg.tab, headers);
  const seen = new Map();
  const byId = new Map();
  const list = rows.map((row) => {
    const v = gsheets.valuesOf(row, cfg.columns, cols.headers);
    const id = gsheets.fingerprint(cfg.gid, v, seen);
    byId.set(id, row.n);
    return { row, v, id };
  });
  const read = { at: Date.now(), cols, list, byId, cfg };
  sheetCache.set(integ.id, read);
  return read;
}

const NOTE_WORDS = {
  en: { waiting: 'Waiting for review', not_made: 'Not made', missing: 'Missing' },
  ar: { waiting: 'بانتظار المراجعة', not_made: 'ما تم إنشاء الطلب', missing: 'ناقص' },
};

/** A status note on a row that has no order yet (waiting, not made) */
async function sheetsNote(integ, externalId, kind, reason = null) {
  try {
    const read = sheetCache.get(integ.id) && Date.now() - sheetCache.get(integ.id).at < 5 * 60 * 1000 ? sheetCache.get(integ.id) : await sheetRead(integ);
    const n = read.byId.get(externalId);
    if (!n) return;
    const w = (NOTE_WORDS[read.cfg.lang] || NOTE_WORDS.en)[kind];
    await gsheets.writeBack(integ.shop, read.cfg.tab, read.cols, n, { status: reason ? `${w}: ${String(reason).slice(0, 150)}` : w });
  } catch (e) {
    console.error(`[Integrations] sheets #${integ.id} note:`, e.message);
  }
}

/** Order number, status words and tracking link into the row (created: found by its fingerprint; later: by the order number) */
async function sheetsBack(integ, row, step, { retry = false } = {}) {
  const [order] = await query('SELECT id, order_number, tracking_token, failure_reason FROM orders WHERE id = ? AND tenant_id = ?', [row.order_id, integ.tenant_id]);
  if (!order) return { skipped: 'order' };
  try {
    let read = sheetCache.get(integ.id);
    let n = null;
    if (step === 'created' && read && Date.now() - read.at < 5 * 60 * 1000) n = read.byId.get(row.external_id) || null;
    if (!n) {
      read = await sheetRead(integ);
      n = read.byId.get(row.external_id) || null;
      if (!n) {
        const hit = read.list.find((x) => x.row.cells[read.cols.order] === order.order_number);
        n = hit ? hit.row.n : null;
      }
    }
    if (!n) return { skipped: 'row_gone' };
    const url = order.tracking_token ? trackingUrl(order.tracking_token) : undefined;
    await gsheets.writeBack(integ.shop, read.cfg.tab, read.cols, n, {
      order: step === 'created' ? order.order_number : undefined,
      status: gsheets.statusWords(read.cfg.lang, step, order.failure_reason),
      link: step === 'created' ? url : undefined,
    });
    if (step !== 'created') {
      await logEvent(integ, { kind: 'status_back', number: row.external_number, orderId: order.id,
        message: `Wrote ${step.replace(/_/g, ' ')} for ${order.order_number} in the sheet`, detail: { step, order_number: order.order_number, retry } });
    }
    return { ok: true, step };
  } catch (e) {
    const code = e instanceof StoreError ? e.code : 'SERVER';
    await logEvent(integ, { kind: 'status_back_failed', ok: false, number: row.external_number, orderId: order.id,
      message: `Could not write ${step.replace(/_/g, ' ')} for ${order.order_number} in the sheet: ${e.message}`,
      detail: { step, code, reason: String(e.message).slice(0, 300), order_number: order.order_number },
      retry: { type: 'back', order_id: order.id, status: step === 'created' ? 'confirmed' : step } });
    return { ok: false, code, message: e.message };
  }
}

/** One check of a sheet: new complete rows become orders; a row still missing a required value gets a note */
async function sheetsCheck(integ, { manual = false } = {}) {
  const counts = { created: 0, waiting: 0, failed: 0, cancelled: 0 };
  try {
    const read = await sheetRead(integ);
    const words = NOTE_WORDS[read.cfg.lang] || NOTE_WORDS.en;
    for (const { row, v, id } of read.list) {
      if (row.cells[read.cols.order]) continue;
      const missing = gsheets.REQUIRED_FIELDS.filter((f) => !String(v[f] || '').trim());
      if (missing.length) {
        // Only rows with something in them, and only once per state (no writing every 2 minutes)
        const note = `${words.missing}: ${missing.map((f) => read.cfg.columns[f] || f).join(', ')}`;
        if (Object.values(v).some(Boolean) && row.cells[read.cols.status] !== note) {
          await gsheets.writeBack(integ.shop, read.cfg.tab, read.cols, row.n, { status: note });
        }
        continue;
      }
      const so = gsheets.toStoreOrder(row, v, { externalId: id, title: read.cfg.title });
      so.reference = String(v.reference || '').trim() || null;
      try {
        const r = await handleStoreOrder(integ, so);
        if (counts[r] !== undefined) counts[r] += 1;
        if (r === 'known') {
          // Made before but the sheet lost the number (a failed write, or the cells were cleared): write it again
          const [io] = await query("SELECT * FROM store_integration_orders WHERE integration_id = ? AND external_id = ? AND state = 'created'", [integ.id, id]);
          if (io?.order_id) await sheetsBack(integ, io, 'created');
        }
      } catch (e) {
        console.error(`[Integrations] sheets #${integ.id} row ${row.n}:`, e.message);
      }
    }
    await execute(
      `UPDATE store_integrations SET last_ok_at = NOW(), last_check_at = NOW(), fail_count = 0, last_error = NULL, last_error_code = NULL,
         alerted_at = NULL, state = IF(state = 'error', 'active', state) WHERE id = ?`, [integ.id]);
    if (integ.state === 'error') await logEvent(integ, { kind: 'working_again', message: 'The sheet answers again' });
    return { ok: true, ...counts };
  } catch (e) {
    const code = e instanceof StoreError ? e.code : 'SERVER';
    const message = String(e.message || 'Check failed').slice(0, 500);
    const fails = (Number(integ.fail_count) || 0) + 1;
    const hard = ['AUTH', 'NOT_SHARED', 'NOT_FOUND', 'NOT_AVAILABLE'].includes(code);
    await execute(
      "UPDATE store_integrations SET last_check_at = NOW(), fail_count = ?, last_error = ?, last_error_code = ?, state = IF(? AND state = 'active', 'error', state) WHERE id = ?",
      [fails, message, code, hard ? 1 : 0, integ.id]);
    if (fails === 1 || manual || integ.last_error_code !== code) {
      await logEvent(integ, { kind: 'check_failed', ok: false, message: `Could not read the sheet: ${message}`, detail: { code, reason: message } });
    }
    if (hard || fails >= 3) {
      const claim = await execute('UPDATE store_integrations SET alerted_at = NOW() WHERE id = ? AND alerted_at IS NULL', [integ.id]);
      if (claim.affectedRows) await alertAdmins(integ, 'check', { message });
    }
    return { ok: false, code, message };
  }
}

/** At connect without "the rows already there": their fingerprints are kept as skipped, so only later rows make orders */
export async function sheetsSkipExisting(integ) {
  const read = await sheetRead(integ);
  const ids = read.list.filter((x) => !x.row.cells[read.cols.order]).map((x) => x.id);
  for (let i = 0; i < ids.length; i += 500) {
    const part = ids.slice(i, i + 500);
    await execute(
      `INSERT IGNORE INTO store_integration_orders (integration_id, tenant_id, external_id, external_number, state) VALUES ${part.map(() => "(?, ?, ?, NULL, 'skipped')").join(', ')}`,
      part.flatMap((id) => [integ.id, integ.tenant_id, id]));
  }
  return ids.length;
}

/* ── Zoho Books (ZB1) and QuickBooks (QB1) ────────────────────────────── */

async function booksCheck(integ, { manual = false } = {}) {
  const app = PROVIDER_NAMES[integ.provider] || 'Zoho Books';
  try {
    const counts = await booksSync(integ, { manual });
    await execute(
      `UPDATE store_integrations SET last_ok_at = NOW(), last_check_at = NOW(), fail_count = 0, last_error = NULL, last_error_code = NULL,
         alerted_at = NULL, state = IF(state = 'error', 'active', state) WHERE id = ?`, [integ.id]);
    if (integ.state === 'error') await logEvent(integ, { kind: 'working_again', message: `${app} answers again` });
    return { ok: true, created: counts.invoices, waiting: 0, failed: counts.failed, ...counts };
  } catch (e) {
    const code = e instanceof StoreError ? e.code : 'SERVER';
    const message = String(e.message || 'Check failed').slice(0, 500);
    const fails = (Number(integ.fail_count) || 0) + 1;
    const hard = ['AUTH', 'FORBIDDEN', 'SETUP'].includes(code);
    await execute(
      "UPDATE store_integrations SET last_check_at = NOW(), fail_count = ?, last_error = ?, last_error_code = ?, state = IF(? AND state = 'active', 'error', state) WHERE id = ?",
      [fails, message, code, hard ? 1 : 0, integ.id]);
    if (fails === 1 || manual || integ.last_error_code !== code) {
      await logEvent(integ, { kind: 'check_failed', ok: false, message: `Could not reach ${app}: ${message}`, detail: { code, reason: message } });
    }
    if (hard || fails >= 3) {
      const claim = await execute('UPDATE store_integrations SET alerted_at = NOW() WHERE id = ? AND alerted_at IS NULL', [integ.id]);
      if (claim.affectedRows) await alertAdmins(integ, 'check', { message });
    }
    return { ok: false, code, message };
  }
}
