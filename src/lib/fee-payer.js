/**
 * Who pays the delivery fee on a merchant's order (owner, Nov 14 2026; docs/fee-payer-2026-11/SPEC.md).
 *   'receiver' (the default since Nov 14 2026, owner: "by default it will be the customer at the door", every company):
 *              the customer at the door. The driver collects the goods price, the fee after its discount and the VAT,
 *              all as the order's cash: cod_amount = item_price + fee + VAT, item_price = the goods price the merchant asked.
 * Nothing downstream changes: the driver's cash, collections, hub cash and the released driver app read cod_amount, and
 * a merchant payout (the cash collected less the fee invoices) leaves them the goods price.
 *   'sender'   (stored as NULL on orders): the merchant, taken from their cash when they are paid.
 * The company's default (settings delivery_fee_payer, 'receiver' when there is none; owner, Nov 14: "for everything") applies
 * to every merchant who has no setting of their own (clients.fee_payer NULL) and to orders with no merchant; a merchant's own
 * setting wins; an order can be set either way. Once per database, after the default became the customer, the open orders
 * not picked up yet of every company that never chose are moved to it (applyCustomerDefaultOnce).
 * Orders with more than one drop off stop keep the merchant paying (each stop has its own cash). A person sender's order
 * keeps its own rule (lib/senders.js, D86). An order whose cash is collected, or that is closed, is never changed.
 */
import { query, execute } from './database.js';
import { ensureSenderSchema, FEE_PAYERS } from './senders.js';

export { FEE_PAYERS };
const r2 = (v) => Math.round((parseFloat(v) || 0) * 100) / 100;
const CLOSED = ['delivered', 'returned', 'cancelled', 'failed'];
// Not picked up yet: what a merchant's switch changes (owner: new orders and those not picked up)
const NOT_PICKED = ['pending', 'confirmed', 'assigned', 'accepted', 'pickup_assigned'];

let ready = null;
export function ensureFeePayerSchema() {
  ready ||= (async () => {
    await ensureSenderSchema(); // orders.fee_payer, orders.item_price
    await execute('ALTER TABLE clients ADD COLUMN fee_payer VARCHAR(10) NULL DEFAULT NULL')
      .catch((err) => { if (err.code !== 'ER_DUP_FIELDNAME') throw err; });
  })().catch((err) => { ready = null; throw err; });
  // The one time move to the new default runs in the background once the columns are there
  ready.then(() => { applyCustomerDefaultOnce(); }).catch(() => {});
  return ready;
}

export const isPayer = (v) => FEE_PAYERS.includes(v);

/** The company's default: 'sender' (the merchant) only when it chose so, else 'receiver' (the customer at the door) */
export async function companyFeePayer(tenantId) {
  const [r] = await query("SELECT `value` FROM settings WHERE tenant_id = ? AND `key` = 'delivery_fee_payer' LIMIT 1", [tenantId]);
  return r?.value === 'sender' ? 'sender' : 'receiver';
}

/** The merchant's own setting when they have one ('sender' or 'receiver'), else the company's */
export async function merchantFeePayer(tenantId, clientId) {
  await ensureFeePayerSchema();
  if (clientId) {
    const [c] = await query('SELECT fee_payer FROM clients WHERE id = ? AND tenant_id = ?', [clientId, tenantId]);
    if (isPayer(c?.fee_payer)) return c.fee_payer;
  }
  return companyFeePayer(tenantId);
}

/** The payer for a new order (not a person's): the one sent when valid, else the merchant's, else the company's */
export async function payerForNewOrder(tenantId, clientId, sent) {
  return isPayer(sent) ? sent : merchantFeePayer(tenantId, clientId);
}

/**
 * The goods price an edit means, for an order where the customer pays the fee: item_price when sent; the stored goods
 * when the cash sent is the stored cash (a screen sending back what it read); else the cash sent is the goods price.
 */
export function goodsFromEdit(order, body = {}) {
  if (order?.fee_payer !== 'receiver' || order?.sender_type === 'person') return null;
  const sentItem = body.item_price === '' || body.item_price == null ? NaN : Number(body.item_price);
  if (Number.isFinite(sentItem) && sentItem >= 0) return r2(sentItem);
  const sentCod = body.cod_amount === '' || body.cod_amount == null ? NaN : Number(body.cod_amount);
  if (!Number.isFinite(sentCod)) return order.item_price != null ? r2(order.item_price) : null;
  if (Math.abs(sentCod - (parseFloat(order.cod_amount) || 0)) < 0.005 && order.item_price != null) return r2(order.item_price);
  return r2(sentCod);
}

/**
 * The staff screens send cod_is_total: the cash typed is the total the customer pays at the door (owner, Nov 21 2026:
 * "type the total, the merchant's amount is worked out"). The merchant portal and the API keep sending the goods price.
 */
export const isCashTotal = (v) => v === true || v === 1 || v === 'true' || v === '1';

/**
 * What the customer must pay at least when they pay the fee: the fee after its discount plus the VAT. Returns that amount
 * when the total typed is below it, else null (the total covers it).
 */
export function totalShort({ total, fee, discount, vat }) {
  const owed = r2(Math.max(0, r2(fee) - (r2(discount) || 0)) + Math.max(0, r2(vat)));
  return r2(total) + 0.004 < owed ? owed : null;
}
export const totalShortError = (owed) => {
  const e = new Error(`The total is less than the delivery fee with its VAT (${owed.toFixed(2)})`);
  e.status = 400; e.code = 'TOTAL_BELOW_FEE'; e.owed = owed; return e;
};

/** The order's fee payer state (merchant orders), for edits */
export async function feePayerOf(tenantId, orderId) {
  await ensureFeePayerSchema();
  const [o] = await query(
    'SELECT id, client_id, sender_type, fee_payer, item_price, cod_amount, status, cod_collected FROM orders WHERE id = ? AND tenant_id = ?',
    [orderId, tenantId]);
  return o || null;
}

/**
 * Set who pays the fee on one merchant order and make its cash match: the customer pays → cash = goods + fee after
 * discount + VAT (payment method COD when there is cash); the merchant pays → cash = goods. goods: the goods price when
 * the caller knows it (an edit, a new order), else the stored one (item_price, or the cash when the merchant paid).
 * The package that carries the cash takes the order's cash less the other packages', so packages and order agree.
 * total (owner, Nov 21 2026, docs/cash-total-2026-11-21): the staff screens type what the customer pays at the door. When
 * the customer pays the fee, the goods are that total less the fee after its discount and the VAT; when the merchant pays
 * it, the total is the goods. Callers check first that the total covers the fee and VAT (totalShort).
 * Returns { fee_payer, cod_amount, item_price } when it changed something, null when it left the order alone.
 */
export async function setOrderFeePayer(tenantId, orderId, payer, { goods = null, total = null } = {}) {
  await ensureFeePayerSchema();
  const [o] = await query(
    `SELECT id, client_id, sender_type, fee_payer, item_price, cod_amount, delivery_fee, discount, vat_amount, payment_method,
            status, cod_collected
     FROM orders WHERE id = ? AND tenant_id = ?`, [orderId, tenantId]);
  if (!o || o.sender_type === 'person') return null;
  if (CLOSED.includes(o.status) || Number(o.cod_collected) > 0) return null;
  const [{ n: stopsN } = { n: 1 }] = await query(
    'SELECT COUNT(DISTINCT COALESCE(stop_seq, 1)) AS n FROM packages WHERE order_id = ? AND tenant_id = ?', [orderId, tenantId]);
  const want = payer === 'receiver' && Number(stopsN) <= 1 ? 'receiver' : 'sender';
  const wasReceiver = o.fee_payer === 'receiver';
  if (want === 'sender' && !wasReceiver && goods == null && total == null) return null; // the merchant pays, as it was
  const fee = Math.max(0, r2(parseFloat(o.delivery_fee) - (parseFloat(o.discount) || 0)));
  const vat = Math.max(0, r2(o.vat_amount));
  const g = total != null
    ? Math.max(0, want === 'receiver' ? r2(r2(total) - fee - vat) : r2(total))
    : Math.max(0, goods != null ? r2(goods) : wasReceiver && o.item_price != null ? r2(o.item_price) : r2(o.cod_amount));
  const cod = want === 'receiver' ? r2(g + fee + vat) : g;
  const method = want === 'receiver' && cod > 0 ? 'cod' : o.payment_method;
  if (want === 'sender' && !wasReceiver && Math.abs(cod - r2(o.cod_amount)) < 0.005) return null;
  await execute('UPDATE orders SET fee_payer = ?, item_price = ?, cod_amount = ?, payment_method = ? WHERE id = ? AND tenant_id = ?',
    [want === 'receiver' ? 'receiver' : null, want === 'receiver' ? g : null, cod, method, orderId, tenantId]);
  // The package with the cash (else the first) carries the order's cash less the other packages'
  const pkgs = await query(
    'SELECT id, cod_amount FROM packages WHERE order_id = ? AND tenant_id = ? ORDER BY (COALESCE(cod_amount, 0) > 0) DESC, sequence ASC, id ASC',
    [orderId, tenantId]);
  if (pkgs.length) {
    const others = r2(pkgs.slice(1).reduce((a, p) => a + (parseFloat(p.cod_amount) || 0), 0));
    const cash = Math.max(0, r2(cod - others));
    await execute(`UPDATE packages SET cod_amount = ?${method === 'cod' && cash > 0 ? ", payment_method = 'cod'" : ''} WHERE id = ?`, [cash, pkgs[0].id])
      .catch(() => execute('UPDATE packages SET cod_amount = ? WHERE id = ?', [cash, pkgs[0].id])); // an old packages table without payment_method
  }
  return { fee_payer: want, cod_amount: cod, item_price: want === 'receiver' ? g : null };
}

/** After the fee, discount or VAT of an order changed: when the customer pays the fee, its cash follows */
export async function followFee(tenantId, orderId) {
  const o = await feePayerOf(tenantId, orderId);
  if (o?.fee_payer !== 'receiver') return null;
  return setOrderFeePayer(tenantId, orderId, 'receiver');
}

// Open orders not picked up yet (not a person's): what a switch changes (owner: new orders and those not picked up)
const OPEN_SQL = `tenant_id = ? AND (sender_type IS NULL OR sender_type <> 'person')
  AND status IN (${NOT_PICKED.map(() => '?').join(',')}) AND COALESCE(pickup_status, '') <> 'picked_up' AND COALESCE(cod_collected, 0) = 0`;
const badPayer = () => { const e = new Error('Choose who pays the delivery fee'); e.status = 400; e.code = 'BAD_FEE_PAYER'; return e; };
async function applyTo(tenantId, rows, payer) {
  let changed = 0;
  for (const o of rows) { if (await setOrderFeePayer(tenantId, o.id, payer)) changed++; }
  return changed;
}

/**
 * A merchant's setting: 'sender', 'receiver', or 'company' (follow the company's default). Saved, then applied to their
 * open orders not picked up yet (owner, Nov 14). Orders on the way, collected or closed keep their cash.
 * Returns { setting, fee_payer (what applies), changed (orders whose cash changed) }.
 */
export async function setMerchantFeePayer(tenantId, clientId, choice) {
  await ensureFeePayerSchema();
  if (!isPayer(choice) && choice !== 'company') throw badPayer();
  const [c] = await query('SELECT id FROM clients WHERE id = ? AND tenant_id = ?', [clientId, tenantId]);
  if (!c) { const e = new Error('Merchant not found'); e.status = 404; e.code = 'NOT_FOUND'; throw e; }
  await execute('UPDATE clients SET fee_payer = ? WHERE id = ? AND tenant_id = ?', [choice === 'company' ? null : choice, clientId, tenantId]);
  const payer = choice === 'company' ? await companyFeePayer(tenantId) : choice;
  const open = await query(`SELECT id FROM orders WHERE ${OPEN_SQL} AND client_id = ? AND COALESCE(fee_payer, 'sender') <> ?`,
    [tenantId, ...NOT_PICKED, clientId, payer]);
  return { setting: choice, fee_payer: payer, changed: await applyTo(tenantId, open, payer) };
}

/** The merchant's setting, what applies and how many open orders a switch would change (the Settings tab card) */
export async function merchantFeePayerState(tenantId, clientId) {
  await ensureFeePayerSchema();
  const [c] = await query('SELECT id, fee_payer FROM clients WHERE id = ? AND tenant_id = ?', [clientId, tenantId]);
  if (!c) return null;
  const company = await companyFeePayer(tenantId);
  const [{ n } = { n: 0 }] = await query(`SELECT COUNT(*) AS n FROM orders WHERE ${OPEN_SQL} AND client_id = ?`, [tenantId, ...NOT_PICKED, clientId]);
  return { setting: isPayer(c.fee_payer) ? c.fee_payer : 'company', fee_payer: isPayer(c.fee_payer) ? c.fee_payer : company, company,
    open_not_picked: Number(n) || 0 };
}

/**
 * The company's default (Settings, admins): saved, then applied to the open orders not picked up yet of every merchant who
 * follows it (no setting of their own) and of orders with no merchant. Returns { fee_payer, changed }.
 */
export async function setCompanyFeePayer(tenantId, payer) {
  await ensureFeePayerSchema();
  if (!isPayer(payer)) throw badPayer();
  await execute(
    "INSERT INTO settings (tenant_id, `key`, `value`, `type`) VALUES (?, 'delivery_fee_payer', ?, 'string') ON DUPLICATE KEY UPDATE `value` = VALUES(`value`)",
    [tenantId, payer]);
  return { fee_payer: payer, changed: await applyTo(tenantId, await followingOpen(tenantId, payer), payer) };
}

/** Open orders not picked up yet that follow the company (no merchant, or a merchant with no setting) and differ from payer */
function followingOpen(tenantId, payer) {
  return query(
    `SELECT o.id FROM orders o LEFT JOIN clients c ON c.id = o.client_id AND c.tenant_id = o.tenant_id
     WHERE o.${OPEN_SQL.replace(/\b(sender_type|status|pickup_status|cod_collected)\b/g, 'o.$1')}
       AND (c.id IS NULL OR c.fee_payer IS NULL OR c.fee_payer NOT IN ('sender','receiver')) AND COALESCE(o.fee_payer, 'sender') <> ?`,
    [tenantId, ...NOT_PICKED, payer]);
}

/**
 * Once per database (app_migrations), after the default became the customer (owner, Nov 14 2026: every company, now): the
 * open orders not picked up yet of every company that never chose, and that follow it, take the customer paying the fee.
 * Runs in the background from ensureFeePayerSchema; a failure is logged and tried again on the next start.
 */
const DEFAULT_FIX = 'fee-payer-customer-default-2026-11-14';
let defaultRun = null;
export function applyCustomerDefaultOnce() {
  defaultRun ||= (async () => {
    const [done] = await query('SELECT name FROM app_migrations WHERE name = ?', [DEFAULT_FIX]);
    if (done) return 0;
    const tenants = await query(
      "SELECT t.id FROM tenants t WHERE NOT EXISTS (SELECT 1 FROM settings s WHERE s.tenant_id = t.id AND s.`key` = 'delivery_fee_payer')");
    let changed = 0;
    for (const t of tenants) changed += await applyTo(t.id, await followingOpen(t.id, 'receiver'), 'receiver');
    await execute('INSERT IGNORE INTO app_migrations (name) VALUES (?)', [DEFAULT_FIX]);
    console.log(`[FeePayer] the customer pays by default: ${changed} open orders of ${tenants.length} companies now collect the fee and VAT`);
    return changed;
  })().catch((err) => { defaultRun = null; console.error('[FeePayer] default pass:', err.message); return 0; });
  return defaultRun;
}

/** The company's default and how many open orders follow it (the Settings card) */
export async function companyFeePayerState(tenantId) {
  await ensureFeePayerSchema();
  const fee_payer = await companyFeePayer(tenantId);
  const [{ n } = { n: 0 }] = await query(
    `SELECT COUNT(*) AS n FROM orders o LEFT JOIN clients c ON c.id = o.client_id AND c.tenant_id = o.tenant_id
     WHERE o.${OPEN_SQL.replace(/\b(sender_type|status|pickup_status|cod_collected)\b/g, 'o.$1')}
       AND (c.id IS NULL OR c.fee_payer IS NULL OR c.fee_payer NOT IN ('sender','receiver'))`,
    [tenantId, ...NOT_PICKED]);
  await applyCustomerDefaultOnce();
  const [{ m } = { m: 0 }] = await query("SELECT COUNT(*) AS m FROM clients WHERE tenant_id = ? AND fee_payer IN ('sender','receiver')", [tenantId]);
  return { fee_payer, open_not_picked: Number(n) || 0, merchants_own: Number(m) || 0 };
}
