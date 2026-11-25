/**
 * delivered-change.js: an admin corrects a delivered order (owner, Nov 23 2026: "how can i let the admin change the driver of
 * order already delivered?", then "also to change the status to status earlier").
 *
 * Two corrections, admins only, each with a reason that goes on the timeline and in the audit log:
 *  - changeDeliveredDriver: the delivery was another driver's. The old driver's pay for it is cancelled and the new driver's
 *    is worked out by their own rate (lib/financial.js recordDriverEarning); the cash taken, not handed in yet, moves with
 *    the order (Driver cash reads orders.driver_id); delivery counts and the assignment history follow.
 *  - undoDelivery: the order was not delivered (marked by mistake). It goes back to Out for delivery or Picked up with its
 *    driver; the cash recorded is taken off (the order's 'cod_collected' ledger row voided, the wallet's COD pending less),
 *    the driver's pay for it is cancelled, its packages step back, and the next delivery records everything again.
 *    The customer gets no message; the merchant's webhook hears the status (routes/orders.js).
 *
 * Refused, with the reason (lockOf), when the money has moved on: the cash handed in or taken in a closing (cod_collected 2),
 * the driver's pay for it in a closing, the order Closed, a multi stop or a return's pickup order, and for an undo also a
 * shipper payout, a fee paid at the door with the cash, or "paid to the shipper".
 * Every correction is kept in order_corrections with what the accounting app (Zoho Books, QuickBooks) had of the order's cash
 * then (books: its COD payment and driver journal links); lib/integrations/books-fix.js takes those out of the app and the order
 * goes again as it is now. Only an undo of an order whose cash the app's start counted is refused (BOOKS_START): the start can't
 * be split by order.
 *
 *   afterDeliveryView(tenantId, orderId)                         what the panel shows: the money and each correction's lock
 *   changeDeliveredDriver({ tenantId, orderId, driverId, reason, userId })
 *   undoDelivery({ tenantId, orderId, status, reason, userId })
 */
import pool, { query } from './database.js';
import { logAudit } from './audit.js';
import { recordDriverEarning } from './financial.js';
import { syncOrderPackageCounts } from './order-lifecycle.js';

export const DELIVERED = ['delivered', 'completed'];
// The earlier steps a delivered order can go back to (the driver keeps it)
export const BACK_STEPS = ['out_for_delivery', 'picked_up'];
const PKG_BACK = { out_for_delivery: 'out_for_delivery', picked_up: 'picked_up' };
const DOOR_METHODS = ['card', 'payment_link', 'bank_transfer'];
const r2 = (v) => Math.round((parseFloat(v) || 0) * 100) / 100;
const jsonOf = (v, d = null) => { if (v == null) return d; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch { return d; } };

/** order_corrections: one row per correction, with the accounting snapshot books-fix.js reads (made on first use) */
let ready = null;
export function ensureCorrectionsTable() {
  if (!ready) {
    ready = pool.query(`
      CREATE TABLE IF NOT EXISTS order_corrections (
        id             INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id      INT NOT NULL,
        order_id       INT NOT NULL,
        kind           VARCHAR(10) NOT NULL,
        from_driver_id INT NULL,
        to_driver_id   INT NULL,
        from_status    VARCHAR(30) NULL,
        to_status      VARCHAR(30) NULL,
        cash           DECIMAL(12,2) NOT NULL DEFAULT 0,
        taken_ts       INT NULL,
        reason         VARCHAR(300) NULL,
        books          JSON NULL,
        created_by     INT NULL,
        created_at     TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        KEY idx_oc_tenant (tenant_id, created_at),
        KEY idx_oc_order (order_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`).catch((e) => { ready = null; throw e; });
  }
  return ready;
}

export class DeliveredChangeError extends Error {
  constructor(status, code, message, data = null) { super(message); this.status = status; this.code = code; this.data = data; }
}

// A column once there stays (startup adds them); only a "yes" is kept, so a column added later is still seen
const seen = new Set();
async function hasColumn(table, column) {
  const key = `${table}.${column}`;
  if (seen.has(key)) return true;
  const rows = await query(`SHOW COLUMNS FROM ${table} LIKE ?`, [column]).catch(() => []);
  if (rows.length > 0) seen.add(key);
  return rows.length > 0;
}
const col = async (table, column, alias = column) => ((await hasColumn(table, column)) ? `o.${column}` : `NULL AS ${alias}`);

/** The order and the money tied to its driver: the cash recorded, the driver's pay for it, its Zoho Books cash journal */
async function factsOf(tenantId, orderId) {
  const cols = await Promise.all([col('orders', 'cod_collected_amount'), col('orders', 'cod_paid_by'), col('orders', 'merchant_payout_id'),
    col('orders', 'closed_at'), col('orders', 'fee_paid_via'), col('orders', 'is_multi_stop'), col('orders', 'order_type')]);
  const [o] = await query(
    `SELECT o.id, o.order_number, o.status, o.driver_id, d.full_name AS driver_name, o.payment_method, o.cod_amount,
            COALESCE(o.cod_collected, 0) AS cod_collected, o.delivery_fee, ${cols.join(', ')}
     FROM orders o LEFT JOIN drivers d ON d.id = o.driver_id AND d.tenant_id = o.tenant_id
     WHERE o.id = ? AND o.tenant_id = ?`, [orderId, tenantId]);
  if (!o) return null;
  const [earnings, cash, apps, taken] = await Promise.all([
    query(`SELECT id, driver_id, net_amount, status, settlement_id FROM driver_earnings
           WHERE tenant_id = ? AND order_id = ? AND COALESCE(earning_type, 'delivery') = 'delivery' AND status <> 'cancelled'`, [tenantId, orderId]).catch(() => []),
    query("SELECT id, amount FROM wallet_transactions WHERE tenant_id = ? AND order_id = ? AND type = 'cod_collected'", [tenantId, orderId]).catch(() => []),
    // The accounting apps that take the drivers' cash (COD on, with their start): Zoho Books, QuickBooks
    query("SELECT id, provider, config FROM store_integrations WHERE tenant_id = ? AND provider IN ('zoho_books', 'quickbooks') AND state <> 'removed'", [tenantId]).catch(() => []),
    query(`SELECT UNIX_TIMESTAMP(COALESCE((SELECT MAX(w.created_at) FROM wallet_transactions w WHERE w.tenant_id = o.tenant_id AND w.order_id = o.id AND w.type = 'cod_collected'), o.delivered_at)) AS ts
           FROM orders o WHERE o.id = ? AND o.tenant_id = ?`, [orderId, tenantId]).catch(() => []),
  ]);
  const takenTs = taken[0]?.ts != null ? Number(taken[0].ts) : null;
  const books = [];
  for (const i of apps) {
    const cfg = jsonOf(i.config, {}) || {};
    const at = Number(cfg.cod_opening?.at) || 0;
    if (!cfg.cod_on || !at) continue;
    const links = await query(
      "SELECT kind, remote_id, number, state, hash FROM books_links WHERE integration_id = ? AND kind IN ('cod_pay', 'cod_door') AND local_id = ?",
      [i.id, String(orderId)]).catch(() => []);
    const of = (k) => { const l = links.find(x => x.kind === k); return l ? { remote_id: l.remote_id, number: l.number, state: l.state, hash: l.hash } : null; };
    books.push({ integration_id: Number(i.id), provider: i.provider, start: at, in_start: takenTs != null && takenTs <= at, cod_pay: of('cod_pay'), cod_door: of('cod_door') });
  }
  const held = Number(o.cod_collected) === 1 && o.payment_method === 'cod';
  return {
    o, earnings, cashRows: cash,
    cash: held ? r2(cash.length ? cash.reduce((a, x) => a + r2(x.amount), 0) : (o.cod_collected_amount != null ? o.cod_collected_amount : o.cod_amount)) : 0,
    held, books, takenTs,
  };
}

/** Why this correction can't be made, or null. kind: 'driver' | 'back' */
function lockOf(f, kind) {
  const { o } = f;
  const L = (status, code, message, data = null) => ({ status, code, message, data });
  if (!DELIVERED.includes(o.status)) return L(409, 'NOT_DELIVERED', 'Only a delivered order can be corrected here');
  if (o.closed_at) return L(409, 'CLOSED', 'The order is Closed, so its delivery can’t change');
  if (Number(o.is_multi_stop) === 1) return L(409, 'MULTI_STOP', 'A multi stop order can’t be corrected here');
  if (o.order_type === 'return') return L(409, 'RETURN_ORDER', 'A return’s pickup order can’t be corrected here');
  if (Number(o.cod_collected) >= 2) return L(409, 'CASH_HANDED_IN', 'The driver handed this order’s cash in already, so its delivery can’t change');
  const closed = f.earnings.find(e => e.settlement_id != null || e.status === 'paid');
  if (closed) {
    const number = closed.settlement_id ? `DS-${closed.settlement_id}` : null;
    return L(409, 'PAY_CLOSED', number ? `The driver’s pay for this order is in closing ${number}. Undo that closing first` : 'The driver’s pay for this order is paid already', { number });
  }
  if (kind === 'back') {
    // Its cash is in the accounting app's start (counted on the driver then): an undo can't take one order out of it
    const start = f.held && f.books.find(b => b.in_start);
    if (start) return L(409, 'BOOKS_START', `Its cash is in the ${start.provider === 'quickbooks' ? 'QuickBooks' : 'Zoho Books'} start, so its delivery can’t be undone here`, { app: start.provider });
    if (o.merchant_payout_id) return L(409, 'PAID_OUT', 'This order is in a shipper payout, so its delivery can’t be undone', { payout: `MPAY-${o.merchant_payout_id}` });
    if (o.fee_paid_via === 'door') return L(409, 'FEE_AT_DOOR', 'Its delivery fee was paid at the door with the cash, so its delivery can’t be undone');
    if (o.cod_paid_by === 'merchant') return L(409, 'PAID_TO_SHIPPER', 'It is marked paid to the shipper, so its delivery can’t be undone');
  }
  return null;
}

const lockBody = (l) => ({ code: l.code, message: l.message, ...(l.data ? { data: l.data } : {}) });

/** The correction's row (inside the change's transaction), with what the accounting apps had of the order's cash */
async function keepCorrection(conn, { tenantId, f, kind, toDriverId = null, toStatus = null, why, userId }) {
  await conn.query(
    `INSERT INTO order_corrections (tenant_id, order_id, kind, from_driver_id, to_driver_id, from_status, to_status, cash, taken_ts, reason, books, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [tenantId, f.o.id, kind, f.o.driver_id || null, toDriverId, f.o.status, toStatus || f.o.status, f.held ? f.cash : 0, f.takenTs,
      why, f.books.length ? JSON.stringify(f.books) : null, userId]);
}

/** What the order panel shows a delivered order's admin: the cash and pay tied to its driver, and each correction's lock */
export async function afterDeliveryView(tenantId, orderId) {
  const f = await factsOf(tenantId, orderId);
  if (!f) return null;
  const pay = f.earnings.filter(e => Number(e.driver_id) === Number(f.o.driver_id));
  const driverLock = lockOf(f, 'driver'), backLock = lockOf(f, 'back');
  return {
    order_number: f.o.order_number, status: f.o.status,
    driver: f.o.driver_id ? { id: Number(f.o.driver_id), name: f.o.driver_name || '' } : null,
    cash: f.cash, pay: r2(pay.reduce((a, e) => a + r2(e.net_amount), 0)),
    change_driver: driverLock ? { can: false, lock: lockBody(driverLock) } : { can: true },
    go_back: backLock ? { can: false, lock: lockBody(backLock), steps: BACK_STEPS } : { can: true, steps: BACK_STEPS },
  };
}

function reasonOf(v) {
  const s = String(v ?? '').trim().replace(/\s+/g, ' ').slice(0, 300);
  if (s.length < 3) throw new DeliveredChangeError(400, 'REASON_REQUIRED', 'Write why, for the timeline');
  return s;
}

/** The delivery was another driver's: the order, its pay, its cash and the counts move to driverId */
export async function changeDeliveredDriver({ tenantId, orderId, driverId, reason, userId = null }) {
  const why = reasonOf(reason);
  const f = await factsOf(tenantId, orderId);
  if (!f) throw new DeliveredChangeError(404, 'NOT_FOUND', 'Order not found');
  const lock = lockOf(f, 'driver');
  if (lock) throw new DeliveredChangeError(lock.status, lock.code, lock.message, lock.data);
  const [driver] = await query('SELECT id, full_name FROM drivers WHERE id = ? AND tenant_id = ?', [parseInt(driverId, 10) || 0, tenantId]);
  if (!driver) throw new DeliveredChangeError(404, 'DRIVER_NOT_FOUND', 'Driver not found');
  const { o } = f;
  if (Number(o.driver_id) === Number(driver.id)) throw new DeliveredChangeError(409, 'SAME_DRIVER', `It is with ${driver.full_name} already`);
  const oldPay = f.earnings.filter(e => e.status === 'pending' && e.settlement_id == null);
  await ensureCorrectionsTable();

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    // Only from what was checked: a hand in, a closing or another change meanwhile leaves the order as it is
    const [u] = await conn.query(
      `UPDATE orders SET driver_id = ? WHERE id = ? AND tenant_id = ? AND status IN ('delivered', 'completed') AND driver_id <=> ?
         AND COALESCE(cod_collected, 0) = ?`, [driver.id, o.id, tenantId, o.driver_id, Number(o.cod_collected)]);
    if (!u.affectedRows) throw new DeliveredChangeError(409, 'ORDER_CHANGED', 'The order changed meanwhile. Reload and try again.');
    await keepCorrection(conn, { tenantId, f, kind: 'driver', toDriverId: driver.id, why, userId });
    if (oldPay.length) {
      const [c] = await conn.query(
        `UPDATE driver_earnings SET status = 'cancelled', notes = CONCAT(COALESCE(notes, ''), ?)
         WHERE id IN (?) AND tenant_id = ? AND status = 'pending' AND settlement_id IS NULL`,
        [` · moved to ${driver.full_name}: driver changed after delivery`, oldPay.map(e => e.id), tenantId]);
      if (c.affectedRows !== oldPay.length) throw new DeliveredChangeError(409, 'ORDER_CHANGED', 'The driver’s pay changed meanwhile. Reload and try again.');
    }
    if (o.driver_id) await conn.query('UPDATE drivers SET total_deliveries = GREATEST(COALESCE(total_deliveries, 0) - 1, 0) WHERE id = ? AND tenant_id = ?', [o.driver_id, tenantId]);
    await conn.query('UPDATE drivers SET total_deliveries = COALESCE(total_deliveries, 0) + 1 WHERE id = ? AND tenant_id = ?', [driver.id, tenantId]);
    await conn.query('UPDATE order_assignments SET is_current = FALSE WHERE order_id = ?', [o.id]);
    await conn.query('INSERT INTO order_assignments (order_id, driver_id, assigned_by, assigned_at, is_current) VALUES (?, ?, ?, NOW(), TRUE)', [o.id, driver.id, userId]);
    await conn.query('INSERT INTO order_status_logs (order_id, status, changed_by, note) VALUES (?, ?, ?, ?)',
      [o.id, o.status, userId, `Driver changed after delivery: ${o.driver_name || 'none'} to ${driver.full_name} · ${why}`.slice(0, 500)]);
    await conn.commit();
  } catch (e) {
    await conn.rollback().catch(() => {});
    throw e;
  } finally {
    conn.release();
  }
  // The new driver's pay for it, by their own rate (the old one is cancelled, so it is recorded again)
  const earning = await recordDriverEarning({ tenantId, driverId: driver.id, orderId: o.id,
    deliveryFee: parseFloat(o.delivery_fee) || 0, codAmount: parseFloat(o.cod_amount) || 0, weeklyBonus: false })
    .catch((e) => { console.error('[DeliveredChange] new earning:', e.message); return null; });
  const [now] = await query(`SELECT COALESCE(SUM(net_amount), 0) AS n FROM driver_earnings WHERE tenant_id = ? AND order_id = ? AND driver_id = ?
    AND COALESCE(earning_type, 'delivery') = 'delivery' AND status <> 'cancelled'`, [tenantId, o.id, driver.id]).catch(() => [{ n: 0 }]);
  const out = {
    order_number: o.order_number,
    from: o.driver_id ? { id: Number(o.driver_id), name: o.driver_name || '' } : null,
    to: { id: Number(driver.id), name: driver.full_name },
    pay: { was: r2(oldPay.reduce((a, e) => a + r2(e.net_amount), 0)), now: r2(now?.n) },
    cash_moved: f.cash,
    ...(earning === null && !(r2(now?.n) > 0) ? { pay_note: 'no pay rule for this driver' } : {}),
  };
  await logAudit({ tenantId, userId, action: 'order.driver_after_delivery', entityType: 'order', entityId: o.id,
    oldValue: { driver_id: o.driver_id, driver: o.driver_name, pay: out.pay.was }, newValue: { driver_id: driver.id, driver: driver.full_name, pay: out.pay.now, cash_moved: f.cash, reason: why } });
  return out;
}

/** The order was not delivered: back to an earlier step, with the cash and pay of the delivery taken off */
export async function undoDelivery({ tenantId, orderId, status, reason, userId = null }) {
  if (!BACK_STEPS.includes(status)) throw new DeliveredChangeError(400, 'BAD_STEP', 'Choose Out for delivery or Picked up');
  const why = reasonOf(reason);
  const f = await factsOf(tenantId, orderId);
  if (!f) throw new DeliveredChangeError(404, 'NOT_FOUND', 'Order not found');
  const lock = lockOf(f, 'back');
  if (lock) throw new DeliveredChangeError(lock.status, lock.code, lock.message, lock.data);
  const { o } = f;
  const pay = f.earnings.filter(e => e.status === 'pending' && e.settlement_id == null);
  const [hasTaken, hasPaidBy, ledgerReady] = await Promise.all([hasColumn('orders', 'cod_collected_amount'), hasColumn('orders', 'cod_paid_by'), hasColumn('wallets', 'cod_pending')]);
  const sets = ['status = ?', 'delivered_at = NULL', 'cod_collected = 0', 'cod_collected_at = NULL'];
  const vals = [status];
  if (hasTaken) sets.push('cod_collected_amount = NULL');
  // Paid by card, link or transfer at the door (Nov 22 2026): that payment goes with the delivery
  if (hasPaidBy && DOOR_METHODS.includes(o.cod_paid_by)) sets.push('cod_paid_by = NULL');
  if (status === 'out_for_delivery') sets.push('out_for_delivery_at = COALESCE(out_for_delivery_at, NOW())');
  await ensureCorrectionsTable();

  const conn = await pool.getConnection();
  let packagesBack = [];
  try {
    await conn.beginTransaction();
    const [u] = await conn.query(
      `UPDATE orders SET ${sets.join(', ')} WHERE id = ? AND tenant_id = ? AND status = ? AND driver_id <=> ? AND COALESCE(cod_collected, 0) = ?`,
      [...vals, o.id, tenantId, o.status, o.driver_id, Number(o.cod_collected)]);
    if (!u.affectedRows) throw new DeliveredChangeError(409, 'ORDER_CHANGED', 'The order changed meanwhile. Reload and try again.');
    await keepCorrection(conn, { tenantId, f, kind: 'back', toStatus: status, why, userId });
    // The cash recorded for the driver (taken, not handed in): its ledger row is voided as the money edit does
    if (f.held && f.cashRows.length) {
      await conn.query(
        `UPDATE wallet_transactions SET type = 'cod_collected_void', amount = 0, description = CONCAT(COALESCE(description, ''), ?)
         WHERE id IN (?) AND tenant_id = ? AND type = 'cod_collected'`,
        [` · delivery undone: ${f.cash.toFixed(2)} was recorded`, f.cashRows.map(x => x.id), tenantId]);
      if (ledgerReady && f.cash > 0) {
        await conn.query('UPDATE wallets SET cod_pending = GREATEST(COALESCE(cod_pending, 0) - ?, 0) WHERE tenant_id = ?', [f.cash, tenantId]);
      }
    }
    if (pay.length) {
      const [c] = await conn.query(
        `UPDATE driver_earnings SET status = 'cancelled', notes = CONCAT(COALESCE(notes, ''), ' · delivery undone')
         WHERE id IN (?) AND tenant_id = ? AND status = 'pending' AND settlement_id IS NULL`, [pay.map(e => e.id), tenantId]);
      if (c.affectedRows !== pay.length) throw new DeliveredChangeError(409, 'ORDER_CHANGED', 'The driver’s pay changed meanwhile. Reload and try again.');
    }
    if (o.driver_id) await conn.query('UPDATE drivers SET total_deliveries = GREATEST(COALESCE(total_deliveries, 0) - 1, 0) WHERE id = ? AND tenant_id = ?', [o.driver_id, tenantId]);
    // Its packages step back with it
    const [pk] = await conn.query("SELECT id FROM packages WHERE order_id = ? AND tenant_id = ? AND status = 'delivered'", [o.id, tenantId]);
    packagesBack = pk.map(p => p.id);
    if (packagesBack.length) {
      await conn.query("UPDATE packages SET status = ?, delivered_at = NULL WHERE id IN (?) AND tenant_id = ? AND status = 'delivered'", [PKG_BACK[status], packagesBack, tenantId]);
      for (const id of packagesBack) {
        await conn.query('INSERT INTO package_status_logs (package_id, order_id, tenant_id, status, changed_by, note) VALUES (?, ?, ?, ?, ?, ?)',
          [id, o.id, tenantId, PKG_BACK[status], userId, `Delivery undone · ${why}`.slice(0, 255)]);
      }
    }
    await conn.query('INSERT INTO order_status_logs (order_id, status, changed_by, note) VALUES (?, ?, ?, ?)',
      [o.id, status, userId, `Back from Delivered · ${why}`.slice(0, 500)]);
    await conn.commit();
  } catch (e) {
    await conn.rollback().catch(() => {});
    throw e;
  } finally {
    conn.release();
  }
  await syncOrderPackageCounts(o.id);
  // Out for delivery again: the driver has it now
  if (status === 'out_for_delivery' && o.driver_id) {
    await query("UPDATE drivers SET status = 'busy' WHERE id = ? AND tenant_id = ? AND status = 'available'", [o.driver_id, tenantId]).catch(() => {});
  }
  const out = {
    order_number: o.order_number, status,
    driver: o.driver_id ? { id: Number(o.driver_id), name: o.driver_name || '' } : null,
    cash_removed: f.held ? f.cash : 0, pay_cancelled: r2(pay.reduce((a, e) => a + r2(e.net_amount), 0)),
  };
  await logAudit({ tenantId, userId, action: 'order.delivery_undone', entityType: 'order', entityId: o.id,
    oldValue: { status: o.status, cash: out.cash_removed, pay: out.pay_cancelled }, newValue: { status, reason: why, packages: packagesBack.length } });
  return out;
}
