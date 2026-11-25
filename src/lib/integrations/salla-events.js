/**
 * integrations/salla-events.js: what Salla sends us (release I5, docs/integrations-2026-11/SALLA.md).
 *
 * How a company links a merchant's Salla store:
 *   1. Settings › Integrations › Salla: the company makes a link code (TRS-XXXX-XXXX) for one merchant (or itself)
 *   2. The merchant installs Traseallo from the Salla App Store and types the code in the install step. Salla's step
 *      function posts it here (claimCode); we answer with the company's name, or why the code is refused
 *   3. Salla sends the store's tokens (app.store.authorize, signed). With both, the store is linked (activate)
 * The claim alone links nothing: only a store that Salla says installed the app (signed tokens) is linked, so a code
 * typed with a made up store id goes nowhere.
 *
 * Then every shipment the merchant makes with us (shipment.creating) becomes an order through the engine (the API's own
 * rules), cancels in Salla cancel ours while not picked up, and a removed app marks the link as needing attention.
 * Salla sends each event up to 4 times: everything here can run twice with the same result.
 */
import { query, execute } from '../database.js';
import { encryptSecret } from '../secrets.js';
import { ensureIntegrationSchema, logEvent } from './schema.js';
import { saveTokens, installOf, storeInfo, toStoreOrder, normalizeLinkCode, sallaConfig } from './salla.js';
import { handleStoreOrder, storeCancelledRow, alertAdmins } from './engine.js';

const LIVE_STATES = "('active', 'error', 'paused')";

async function linkedIntegration(merchantId) {
  const [integ] = await query(
    `SELECT * FROM store_integrations WHERE provider = 'salla' AND shop = ? AND state IN ${LIVE_STATES} ORDER BY id DESC LIMIT 1`,
    [String(merchantId)]);
  return integ || null;
}

async function companyName(tenantId) {
  const [t] = await query('SELECT name FROM tenants WHERE id = ?', [tenantId]);
  return t?.name || 'Traseallo';
}

/** The install step: the code the merchant typed, for the Salla store `merchantId`. Answers what the step shows. */
export async function claimCode(merchantId, input) {
  await ensureIntegrationSchema();
  const code = normalizeLinkCode(input);
  if (!merchantId || !code) return { ok: false, reason: 'FORMAT' };
  const [integ] = await query(
    "SELECT * FROM store_integrations WHERE provider = 'salla' AND link_code = ? AND state IN ('pending', 'active', 'error', 'paused') ORDER BY id DESC LIMIT 1",
    [code]);
  if (!integ) return { ok: false, reason: 'UNKNOWN' };
  const company = await companyName(integ.tenant_id);
  if (integ.state !== 'pending') {
    // The same store saving the step again: fine. Another store: the code is used
    return String(integ.shop) === String(merchantId) ? { ok: true, company, linked: true } : { ok: false, reason: 'USED' };
  }
  // Unlinked, or claimed before by a store that never sent its tokens: this store takes it
  await execute("UPDATE store_integrations SET shop = ? WHERE id = ? AND state = 'pending'", [String(merchantId), integ.id]);
  if (String(integ.shop) !== String(merchantId)) {
    await logEvent(integ, { kind: 'salla_claimed', message: `Salla store ${merchantId} entered the link code`, detail: { store: String(merchantId) } });
  }
  const linked = await activate(merchantId);
  return { ok: true, company, linked };
}

/** Links the store when it has both a claimed code and its tokens. True when linked now or already. */
export async function activate(merchantId) {
  const install = await installOf(merchantId);
  if (!install?.credentials || install.state === 'uninstalled') return false;
  const [integ] = await query(
    "SELECT * FROM store_integrations WHERE provider = 'salla' AND shop = ? AND state = 'pending' ORDER BY updated_at DESC, id DESC LIMIT 1",
    [String(merchantId)]);
  if (!integ) return !!(await linkedIntegration(merchantId));
  // A Salla store sends to one company: an older link of the same store ends here (the store chose the new code)
  const older = await query(
    `SELECT * FROM store_integrations WHERE provider = 'salla' AND shop = ? AND id <> ? AND state IN ${LIVE_STATES}`, [String(merchantId), integ.id]);
  for (const o of older) {
    await execute("UPDATE store_integrations SET state = 'disconnected', credentials = NULL WHERE id = ?", [o.id]);
    await logEvent(o, { kind: 'disconnected', message: 'The Salla store was linked with another code', detail: { by: 'salla' } });
  }
  let name = install.store_name || null;
  if (!name) name = (await storeInfo(merchantId).catch(() => ({}))).name || null;
  const upd = await execute(
    // The code stays on the link: the same store may save the install step again (fine), another store is told it is used
    `UPDATE store_integrations SET state = 'active', credentials = ?, key_hint = NULL, name = COALESCE(?, name),
       since = NOW(), fail_count = 0, last_error = NULL, last_error_code = NULL, alerted_at = NULL, last_ok_at = NOW()
     WHERE id = ? AND state = 'pending'`,
    [encryptSecret(JSON.stringify({ merchant: String(merchantId) })), name, integ.id]);
  if (!upd.affectedRows) return !!(await linkedIntegration(merchantId));
  await logEvent(integ, { kind: 'connected', message: `Connected Salla ${name || merchantId}`, detail: { by: 'salla', store: String(merchantId) } });
  await alertAdmins({ ...integ, name }, 'salla_linked', { store: name || String(merchantId) });
  return true;
}

/** The app was removed from the store: the link needs a new code (shown on the store page), nothing is deleted */
async function uninstalled(merchantId) {
  await execute("UPDATE salla_installs SET state = 'uninstalled', credentials = NULL, uninstalled_at = NOW() WHERE merchant_id = ?", [merchantId]);
  const rows = await query(`SELECT * FROM store_integrations WHERE provider = 'salla' AND shop = ? AND state IN ${LIVE_STATES}`, [String(merchantId)]);
  for (const integ of rows) {
    await execute(
      "UPDATE store_integrations SET state = 'error', credentials = NULL, last_error = ?, last_error_code = 'UNINSTALLED', last_check_at = NOW() WHERE id = ?",
      ['The store removed the Traseallo app in Salla', integ.id]);
    await logEvent(integ, { kind: 'salla_uninstalled', ok: false, message: 'The store removed the Traseallo app in Salla', detail: { code: 'UNINSTALLED' } });
    const claim = await execute('UPDATE store_integrations SET alerted_at = NOW() WHERE id = ? AND alerted_at IS NULL', [integ.id]);
    if (claim.affectedRows) await alertAdmins(integ, 'check', { message: 'the store removed the Traseallo app in Salla' });
  }
}

/** A shipment (or a return) the merchant made with us */
async function shipmentCreating(merchantId, data) {
  const appId = sallaConfig().appId;
  if (data?.meta?.app_id && appId && String(data.meta.app_id) !== appId) return 'not_ours';
  if (!data?.id) return 'no_id';
  const integ = await linkedIntegration(merchantId);
  if (!integ) {
    console.warn(`[Salla] shipment ${data.id} from store ${merchantId}, which is not linked to a company`);
    return 'not_linked';
  }
  const so = toStoreOrder(data);
  // The first shipment of a store: which fields Salla sent (names only, no customer data), to check the mapping
  const [{ n } = {}] = await query('SELECT COUNT(*) AS n FROM store_integration_orders WHERE integration_id = ?', [integ.id]);
  if (!Number(n)) {
    await logEvent(integ, { kind: 'salla_fields', message: 'First shipment from Salla',
      detail: { data: Object.keys(data).slice(0, 60), ship_to: Object.keys(data.ship_to || {}).slice(0, 40), ship_from: Object.keys(data.ship_from || {}).slice(0, 40) } });
  }
  if (so.cancelled) return 'cancelled';
  return handleStoreOrder(integ, so);
}

async function shipmentCancelled(merchantId, data) {
  if (!data?.id) return 'no_id';
  const integ = await linkedIntegration(merchantId);
  if (!integ) return 'not_linked';
  const [row] = await query('SELECT * FROM store_integration_orders WHERE integration_id = ? AND external_id = ?', [integ.id, String(data.id)]);
  if (!row) return 'unknown';
  await storeCancelledRow(integ, row);
  return 'cancelled';
}

/** The whole Salla order was cancelled: every shipment of it we hold */
async function orderCancelled(merchantId, data) {
  const orderId = data?.id || data?.order_id;
  if (!orderId) return 'no_id';
  const integ = await linkedIntegration(merchantId);
  if (!integ) return 'not_linked';
  const rows = await query(
    "SELECT * FROM store_integration_orders WHERE integration_id = ? AND JSON_UNQUOTE(JSON_EXTRACT(summary, '$.store_order_id')) = ? AND state IN ('created', 'waiting', 'failed')",
    [integ.id, String(orderId)]);
  for (const row of rows) await storeCancelledRow(integ, row);
  return rows.length ? 'cancelled' : 'unknown';
}

/** The customer's address changed in Salla: written in the activity for the dispatcher (the order is not changed) */
async function addressUpdated(merchantId, data) {
  const orderId = data?.id || data?.order_id;
  if (!orderId) return 'no_id';
  const integ = await linkedIntegration(merchantId);
  if (!integ) return 'not_linked';
  const rows = await query(
    "SELECT * FROM store_integration_orders WHERE integration_id = ? AND JSON_UNQUOTE(JSON_EXTRACT(summary, '$.store_order_id')) = ? AND state = 'created'",
    [integ.id, String(orderId)]);
  for (const row of rows) {
    const [o] = await query('SELECT order_number FROM orders WHERE id = ?', [row.order_id]);
    await logEvent(integ, { kind: 'salla_address', ok: false, number: row.external_number, orderId: row.order_id,
      message: `The customer address of ${row.external_number} changed in Salla: check ${o?.order_number || 'the order'}`,
      detail: { order_number: o?.order_number || null } });
  }
  return rows.length ? 'noted' : 'unknown';
}

/** One verified Salla webhook. Returns what was done (for the log and the tests). */
export async function handleSallaEvent(body) {
  await ensureIntegrationSchema();
  const event = String(body?.event || '');
  const merchant = Number(body?.merchant) || null;
  const data = body?.data || {};
  if (!merchant) return 'no_store';
  switch (event) {
    case 'app.store.authorize':
      await saveTokens(merchant, data);
      await storeInfo(merchant).catch((e) => console.warn('[Salla] store info:', e.message));
      return (await activate(merchant)) ? 'linked' : 'tokens';
    case 'app.installed':
      await execute(
        "INSERT INTO salla_installs (merchant_id, state, installed_at) VALUES (?, 'installed', NOW()) ON DUPLICATE KEY UPDATE state = IF(credentials IS NULL, 'installed', state)",
        [merchant]);
      return 'installed';
    case 'app.uninstalled':
      await uninstalled(merchant);
      return 'uninstalled';
    case 'app.settings.updated': {
      // If Salla also keeps the install step's answer as the app settings: the same claim, signed this time
      const code = data?.settings?.code;
      if (code) return (await claimCode(merchant, code)).ok ? 'claimed' : 'bad_code';
      return 'ignored';
    }
    case 'shipment.creating':
    case 'order.shipment.creating':
    case 'shipment.return.creating':
    case 'order.shipment.return.creating':
      return shipmentCreating(merchant, event.includes('return') ? { ...data, type: 'return' } : data);
    case 'shipment.cancelled':
    case 'order.shipment.cancelled':
    case 'shipment.return.cancelled':
    case 'order.shipment.return.cancelled':
      return shipmentCancelled(merchant, data);
    case 'order.cancelled':
      return orderCancelled(merchant, data);
    case 'order.shipping.address.updated':
    case 'shipping.address.updated':
      return addressUpdated(merchant, data);
    default:
      return 'ignored';
  }
}

