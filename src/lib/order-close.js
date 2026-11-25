/**
 * order-close.js: "Closed" after Delivered (Velora, Nov 19 2026: "Order to add closed option after delivered.
 * Invoices/financial to be issued after closed only").
 *
 * Closed is a step the team takes after a delivery (or a return) is checked: orders.closed_at and closed_by. The order
 * keeps its status (delivered, returned), so the driver app, reports, cash, driver pay, webhooks and the tracking page
 * don't change. The dashboard shows it as Closed and filters on it.
 *
 * The company setting finance_after_close (Settings › Finance rules, off unless chosen): when on, an order's fee invoice
 * (or a failed delivery charge, for a return) is made when the order is closed, not when it is confirmed or assigned
 * (routes/invoices.js createInvoiceFromOrder asks financeAfterClose), so Zoho Books gets it then; and shipper payouts take
 * the COD of closed orders only (lib/merchant-payouts.js). Turning it on never touches invoices already made.
 */
import { query, execute } from './database.js';

export const CLOSABLE = ['delivered', 'returned'];
const SETTING = 'finance_after_close';

let ready = null;
let usable = false;
/** Whether orders.closed_at can be read now (made at startup and on first use) */
export const closeReady = () => usable;

export function ensureCloseSchema() {
  if (!ready) {
    ready = (async () => {
      const cols = await query(
        `SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'orders' AND COLUMN_NAME IN ('closed_at', 'closed_by')`);
      const have = new Set(cols.map(r => r.c));
      if (!have.has('closed_at')) await execute('ALTER TABLE orders ADD COLUMN closed_at DATETIME NULL DEFAULT NULL');
      if (!have.has('closed_by')) await execute('ALTER TABLE orders ADD COLUMN closed_by INT NULL DEFAULT NULL');
      await execute('ALTER TABLE orders ADD INDEX idx_orders_closed (tenant_id, closed_at)').catch(() => {});
      usable = true;
    })().catch((err) => { ready = null; throw err; });
  }
  return ready;
}

/** The company's setting: invoices and shipper payouts wait for Closed */
export async function financeAfterClose(tenantId) {
  const [row] = await query('SELECT `value` FROM settings WHERE tenant_id = ? AND `key` = ? LIMIT 1', [tenantId, SETTING]).catch(() => []);
  const v = String(row?.value ?? '').toLowerCase();
  return v === 'true' || v === '1';
}

export class CloseError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

/**
 * Closes orders (ids of the company's orders). Only delivered or returned orders that are not closed yet; the rest are
 * named in `skipped` with why. With finance_after_close on, each closed order gets its invoice now (makeInvoice: routes/
 * invoices.js createInvoiceFromOrder, passed in so this file never imports a route). Returns { closed: [ids], skipped }.
 */
export async function closeOrders(tenantId, ids, { userId = null, makeInvoice = null } = {}) {
  await ensureCloseSchema();
  const list = [...new Set((Array.isArray(ids) ? ids : [ids]).map(Number).filter(n => Number.isInteger(n) && n > 0))].slice(0, 500);
  if (!list.length) throw new CloseError(400, 'NO_ORDERS', 'Choose the orders to close');
  const rows = await query(
    `SELECT id, order_number, status, closed_at FROM orders WHERE tenant_id = ? AND id IN (${list.map(() => '?').join(',')})`,
    [tenantId, ...list]);
  const byId = new Map(rows.map(r => [Number(r.id), r]));
  const skipped = [];
  const toClose = [];
  for (const id of list) {
    const o = byId.get(id);
    if (!o) skipped.push({ id, reason: 'not_found' });
    else if (o.closed_at) skipped.push({ id, order_number: o.order_number, reason: 'already_closed' });
    else if (!CLOSABLE.includes(o.status)) skipped.push({ id, order_number: o.order_number, reason: 'not_finished', status: o.status });
    else toClose.push(o);
  }
  const closed = [];
  for (const o of toClose) {
    // Only an order nobody closed in the meantime. updated_at stays: an order without delivered_at counts its day from it
    // (COALESCE(delivered_at, updated_at) in payouts and invoice lines), so closing must not move it
    const r = await execute('UPDATE orders SET closed_at = NOW(), closed_by = ?, updated_at = updated_at WHERE id = ? AND tenant_id = ? AND closed_at IS NULL',
      [userId, o.id, tenantId]);
    if (r.affectedRows) closed.push(o.id);
  }
  // Invoices wait for Closed: made now, one by one (an error leaves the order closed; Invoices › Generate missing finds it)
  const invoiced = [];
  if (closed.length && typeof makeInvoice === 'function' && await financeAfterClose(tenantId)) {
    for (const id of closed) {
      const inv = await makeInvoice(id, tenantId, userId).catch(() => null);
      if (inv?.id) invoiced.push({ order_id: id, invoice_id: inv.id, invoice_number: inv.invoice_number || null });
    }
  }
  return { closed, skipped, invoiced };
}

/** SQL for the Orders list's close filter: open = finished and not closed yet, closed = closed */
export function closeFilterSql(value, alias = 'o') {
  if (!usable) return '';
  if (value === 'closed') return ` AND ${alias}.closed_at IS NOT NULL`;
  if (value === 'open') return ` AND ${alias}.status IN ('delivered', 'returned') AND ${alias}.closed_at IS NULL`;
  return '';
}
