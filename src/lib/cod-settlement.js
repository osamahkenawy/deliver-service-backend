/**
 * Settling a driver's COD: the cash they handed in for delivered orders. One path for COD
 * Reconciliation and Wallet › Settle COD, so the orders, the settlement record, the wallet ledger
 * and Reports all agree. Wallet's own settle used to move a typed amount from COD pending to the
 * balance and leave every order "with the driver", so Reports kept saying the cash wasn't settled,
 * and an amount above COD pending was refused with nothing shown.
 */
import { query, execute } from './database.js';
import { dispatchCodSettled } from './webhook-dispatcher.js';
import { postCodSettled } from './order-lifecycle.js';
import { codCashSql, CASH_PAID_SQL } from './cod-cash.js';
import { caseLinksReady } from './merchant-case-schema.js';
import { lostCreditOrders } from './case-money.js';

/** extra (release 1.8f-f): fields merged into the JSON answer, e.g. CASE_CREDIT_PAID { orders } */
export class CodSettleError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

/** The orders a case paid the merchant for as lost parcels (release 1.8f-f, R23, M5): their cash stays out of every
    hand in. [{ order_id, order_number, case_number }], [] while the case tables aren't ready. Exported for the routes */
export async function lostBlocked(tenantId, orderIds, opts = {}) {
  const ids = (orderIds || []).map(Number).filter(n => Number.isInteger(n) && n > 0);
  if (!ids.length || !(await caseLinksReady())) return [];
  const lost = await lostCreditOrders(tenantId, ids, opts);
  return [...lost.values()].map(x => ({ order_id: Number(x.order_id), order_number: x.order_number, case_number: x.case_number }));
}

export const caseCreditPaidError = (orders) => new CodSettleError(409, 'CASE_CREDIT_PAID',
  `${orders.map(o => o.order_number).join(', ')}: a case paid the merchant for ${orders.length === 1 ? 'this parcel' : 'these parcels'}. Ask an admin.`,
  { orders });

export async function ensureCodSettlementsTable() {
  await execute(`
    CREATE TABLE IF NOT EXISTS cod_settlements (
      id          INT AUTO_INCREMENT PRIMARY KEY,
      tenant_id   INT NOT NULL,
      driver_id   INT NOT NULL,
      amount      DECIMAL(12,2) NOT NULL DEFAULT 0,
      order_ids   JSON,
      notes       TEXT,
      status      VARCHAR(20) DEFAULT 'pending',
      settled_by  INT,
      settled_at  DATETIME DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_tenant (tenant_id),
      INDEX idx_driver (driver_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  // Ensure status column exists (migration for existing tables)
  try {
    const cols = await query("SHOW COLUMNS FROM cod_settlements LIKE 'status'");
    if (!cols.length) {
      await execute("ALTER TABLE cod_settlements ADD COLUMN status VARCHAR(20) DEFAULT 'pending' AFTER notes");
    }
  } catch (_) { /* ignore */ }
}

/**
 * Drivers holding COD cash: delivered COD orders the driver collected (cod_collected = 1) and has
 * not handed in. Each with the orders, the amount being what the delivery recorded in the wallet.
 */
export async function codHolders(tenantId) {
  const rows = await query(
    `SELECT o.id, o.order_number, o.recipient_name, o.delivered_at, o.driver_id,
            d.full_name AS driver_name,
            COALESCE(wt.amount, ${codCashSql('o')}) AS amount
     FROM orders o
     JOIN drivers d ON d.id = o.driver_id
     LEFT JOIN (SELECT order_id, SUM(amount) AS amount FROM wallet_transactions
                WHERE tenant_id = ? AND type = 'cod_collected' AND order_id IS NOT NULL GROUP BY order_id) wt ON wt.order_id = o.id
     WHERE o.tenant_id = ? AND o.status = 'delivered' AND o.payment_method = 'cod'
       AND o.cod_collected = 1 AND o.cod_amount > 0 AND ${CASH_PAID_SQL('o')}
     ORDER BY d.full_name, o.delivered_at`,
    [tenantId, tenantId]
  );
  const byDriver = new Map();
  for (const r of rows) {
    if (!byDriver.has(r.driver_id)) byDriver.set(r.driver_id, { driver_id: r.driver_id, driver_name: r.driver_name, total: 0, orders: [] });
    const h = byDriver.get(r.driver_id);
    const amount = Math.round(Number(r.amount || 0) * 100) / 100;
    h.total = Math.round((h.total + amount) * 100) / 100;
    h.orders.push({ id: r.id, order_number: r.order_number, recipient_name: r.recipient_name, delivered_at: r.delivered_at, amount });
  }
  return [...byDriver.values()];
}

/**
 * Record a driver's hand-in: the settlement, its orders marked settled (cod_collected = 2) and the
 * cash moved from COD pending to the wallet balance. The amount is what those orders hold, so it
 * can't be more than the driver has.
 * @param onlyCollected  only orders the driver reported collecting (Wallet); COD Reconciliation
 *                       also takes delivered orders not marked collected, as it always has
 */
export async function settleDriverCod({ tenantId, driverId, orderIds = null, amount = null, notes = null, userId = null, onlyCollected = false, amountExact = false }) {
  if (!driverId) throw new CodSettleError(400, 'DRIVER_REQUIRED', 'Choose the driver who handed in the cash');
  if (amount !== undefined && amount !== null && amount !== '' && Number(amount) < 0) {
    throw new CodSettleError(400, 'NEGATIVE_AMOUNT', 'Settlement amount cannot be negative');
  }
  await ensureCodSettlementsTable();

  const ids = Array.isArray(orderIds) ? orderIds.map(Number).filter(n => Number.isInteger(n) && n > 0) : [];
  const stage = onlyCollected ? 'cod_collected = 1' : 'cod_collected <> 2';
  let targetOrders = await query(
    `SELECT id, ${codCashSql('orders')} AS cod_amount FROM orders
     WHERE tenant_id = ? AND driver_id = ? AND payment_method = 'cod'
       AND ${stage} AND status = 'delivered'
       ${ids.length ? `AND id IN (${ids.map(() => '?').join(',')})` : ''}`,
    [tenantId, driverId, ...ids]
  );
  if (!targetOrders.length) throw new CodSettleError(400, 'NOTHING_TO_SETTLE', 'No COD orders to settle for this driver');

  // A lost parcel a case paid the merchant for (release 1.8f-f, R23): named, the hand in is refused; not named, it is left
  // out and returned. Read right before the write (unlocked, as this path always was: DESIGN-f risk 2)
  const blocked = await lostBlocked(tenantId, targetOrders.map(o => o.id));
  let leftOut = [];
  if (blocked.length) {
    if (ids.length) throw caseCreditPaidError(blocked);
    leftOut = blocked;
    const out = new Set(blocked.map(b => b.order_id));
    targetOrders = targetOrders.filter(o => !out.has(Number(o.id)));
    if (!targetOrders.length) throw new CodSettleError(400, 'NOTHING_TO_SETTLE', 'No COD orders to settle for this driver');
  }

  const settledIds = targetOrders.map(o => o.id);
  const ordersTotal = Math.round(targetOrders.reduce((sum, o) => sum + Number(o.cod_amount || 0), 0) * 100) / 100;
  // amountExact (Driver cash with card, link or bank payments at the door, Nov 19 2026): the cash counted, 0 allowed, so the
  // hub's cash never takes what was paid another way
  const settledAmount = amountExact && amount !== undefined && amount !== null && amount !== '' && Number(amount) >= 0 ? Math.round(Number(amount) * 100) / 100
    : amount !== undefined && amount !== null && amount !== '' && Number(amount) > 0 ? Number(amount) : ordersTotal;

  const settlement = await execute(
    `INSERT INTO cod_settlements (tenant_id, driver_id, amount, order_ids, notes, status, settled_by)
     VALUES (?, ?, ?, ?, ?, 'completed', ?)`,
    [tenantId, driverId, settledAmount, JSON.stringify(settledIds), notes || null, userId || null]
  );
  await execute(
    `UPDATE orders SET cod_collected = 2
     WHERE tenant_id = ? AND id IN (${settledIds.map(() => '?').join(',')})`,
    [tenantId, ...settledIds]
  );

  dispatchCodSettled(tenantId, settlement.insertId);
  // Wallet: the cash the driver handed in moves from COD pending to the available balance
  const moved = await postCodSettled({ tenantId, orderIds: settledIds, reference: `CODSET-${settlement.insertId}`, userId: userId || null });
  return { settlementId: settlement.insertId, amount: settledAmount, orderIds: settledIds, moved, leftOut };
}
