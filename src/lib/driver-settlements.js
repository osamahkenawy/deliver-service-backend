/**
 * driver-settlements.js — closing a driver's account: the cash on delivery they hold, the commissions
 * they earned, the expenses they paid and any advances or adjustments, netted into one amount the
 * driver pays the company (or the company pays the driver), with a statement.
 * (Driver Earnings › Closing; routes/driver-settlements.js)
 *
 * Signs: + = the driver owes the company.
 *   net = carried from their last closing + COD held − earnings − expenses they paid + adjustments
 *   (advance and deduction +, credit −). Received (+ the driver paid, − the company paid) defaults to
 *   net; what is left is carried to the next closing.
 * The wallet moves by exactly what was received: the COD goes into the balance the way COD
 * Reconciliation does it (cod_settled from COD pending), one driver_settlement_in/out entry for the
 * rest. An advance leaves the wallet when it is given (driver_advance).
 * Earnings written before closings started stay out (they may have been paid outside Traseallo).
 */
import crypto from 'node:crypto';
import pool, { query, execute } from './database.js';
import { runOnce } from './order-lifecycle.js';
import { ensureCodSettlementsTable } from './cod-settlement.js';
import { codCashSql, CASH_PAID_SQL } from './cod-cash.js';
import { dispatchCodSettled } from './webhook-dispatcher.js';
import { ensureEarningRule } from './financial.js';
import { caseLinksReady } from './merchant-case-schema.js';
import { lostCreditOrders } from './case-money.js';
import { validTimeZone, localMidnight } from './report-period.js';

const round2 = (v) => Math.round((parseFloat(v) || 0) * 100) / 100;
const CUTOVER = '2026-11-02-driver-closings';
// Cash advances count in a hub's cash from here on (release 2.1f-b, D114); older ones are already in closed days
export const ADVANCE_CASH_CUTOVER = '2026-11-12-advance-cash';
export const CLAIM_STATUSES = ['pending', 'approved', 'rejected'];
export const EXPENSE_CATEGORIES = ['fuel', 'toll', 'parking', 'maintenance', 'other'];
export const ADJUSTMENT_KINDS = ['advance', 'deduction', 'credit'];
export const METHODS = ['cash', 'bank_transfer', 'other'];
const MAX_AMOUNT = 10000000;

export class SettlementError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

let schemaReady = null;
export function ensureDriverSettlementSchema() {
  if (!schemaReady) {
    schemaReady = (async () => {
      await ensureCodSettlementsTable();
      await execute(`
        CREATE TABLE IF NOT EXISTS driver_settlements (
          id                INT AUTO_INCREMENT PRIMARY KEY,
          tenant_id         INT NOT NULL,
          driver_id         INT NOT NULL,
          previous_id       INT NULL,
          opening_balance   DECIMAL(12,2) NOT NULL DEFAULT 0,
          cod_total         DECIMAL(12,2) NOT NULL DEFAULT 0,
          earnings_total    DECIMAL(12,2) NOT NULL DEFAULT 0,
          expenses_total    DECIMAL(12,2) NOT NULL DEFAULT 0,
          adjustments_total DECIMAL(12,2) NOT NULL DEFAULT 0,
          net_due           DECIMAL(12,2) NOT NULL DEFAULT 0,
          amount_received   DECIMAL(12,2) NOT NULL DEFAULT 0,
          carried_forward   DECIMAL(12,2) NOT NULL DEFAULT 0,
          wallet_moved      DECIMAL(12,2) NOT NULL DEFAULT 0,
          method            VARCHAR(30) NULL,
          reference         VARCHAR(100) NULL,
          notes             TEXT NULL,
          status            VARCHAR(12) NOT NULL DEFAULT 'closed',
          cod_settlement_id INT NULL,
          created_by        INT NULL,
          created_at        TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          voided_at         DATETIME NULL,
          voided_by         INT NULL,
          void_reason       VARCHAR(255) NULL,
          INDEX idx_ds_driver (tenant_id, driver_id, status),
          INDEX idx_ds_created (tenant_id, created_at)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
      await execute(`
        CREATE TABLE IF NOT EXISTS driver_settlement_lines (
          id            INT AUTO_INCREMENT PRIMARY KEY,
          settlement_id INT NOT NULL,
          tenant_id     INT NOT NULL,
          kind          VARCHAR(20) NOT NULL,
          ref_id        INT NULL,
          order_id      INT NULL,
          order_number  VARCHAR(100) NULL,
          description   VARCHAR(255) NULL,
          happened_at   DATETIME NULL,
          amount        DECIMAL(12,2) NOT NULL,
          INDEX idx_dsl_settlement (settlement_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
      await execute(`
        CREATE TABLE IF NOT EXISTS driver_expenses (
          id            INT AUTO_INCREMENT PRIMARY KEY,
          tenant_id     INT NOT NULL,
          driver_id     INT NOT NULL,
          category      VARCHAR(20) NOT NULL DEFAULT 'other',
          amount        DECIMAL(12,2) NOT NULL,
          spent_on      DATE NOT NULL,
          paid_by       VARCHAR(10) NOT NULL DEFAULT 'driver',
          notes         VARCHAR(500) NULL,
          reference     VARCHAR(100) NULL,
          settlement_id INT NULL,
          created_by    INT NULL,
          created_at    TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          voided_at     DATETIME NULL,
          voided_by     INT NULL,
          void_reason   VARCHAR(255) NULL,
          INDEX idx_dex_open (tenant_id, driver_id, settlement_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
      await execute(`
        CREATE TABLE IF NOT EXISTS driver_adjustments (
          id            INT AUTO_INCREMENT PRIMARY KEY,
          tenant_id     INT NOT NULL,
          driver_id     INT NOT NULL,
          kind          VARCHAR(20) NOT NULL,
          amount        DECIMAL(12,2) NOT NULL,
          happened_on   DATE NOT NULL,
          method        VARCHAR(30) NULL,
          notes         VARCHAR(500) NULL,
          settlement_id INT NULL,
          created_by    INT NULL,
          created_at    TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          voided_at     DATETIME NULL,
          voided_by     INT NULL,
          void_reason   VARCHAR(255) NULL,
          INDEX idx_dad_open (tenant_id, driver_id, settlement_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
      const earningCols = new Set((await query('SHOW COLUMNS FROM driver_earnings')).map(c => c.Field));
      if (!earningCols.has('settlement_id')) {
        await execute('ALTER TABLE driver_earnings ADD COLUMN settlement_id INT NULL');
        await execute('ALTER TABLE driver_earnings ADD INDEX idx_de_settlement (tenant_id, driver_id, status, settlement_id)').catch(() => {});
      }
      // Per driver commission (empty = the company's rates in Settings › Delivery)
      const driverCols = new Set((await query('SHOW COLUMNS FROM drivers')).map(c => c.Field));
      if (!driverCols.has('pay_type')) await execute("ALTER TABLE drivers ADD COLUMN pay_type VARCHAR(12) NULL");
      if (!driverCols.has('pay_rate')) await execute('ALTER TABLE drivers ADD COLUMN pay_rate DECIMAL(10,2) NULL');
      if (!driverCols.has('pay_pickup')) await execute('ALTER TABLE drivers ADD COLUMN pay_pickup DECIMAL(10,2) NULL');
      // The week a closing pays (release 2.1f-a, DRIVERPAY.md D108, D109): its days, and whether it took the cash held
      const closingCols = new Set((await query('SHOW COLUMNS FROM driver_settlements')).map(c => c.Field));
      if (!closingCols.has('period_from')) await execute('ALTER TABLE driver_settlements ADD COLUMN period_from DATE NULL, ADD COLUMN period_to DATE NULL, ADD COLUMN cash_taken TINYINT(1) NULL');
      // Release 2.1f-b (DRIVERPAY.md D111 to D114): the rule on each earning and closing line, expense claims with a
      // receipt photo and an admin's approval (status NULL = approved, the claims from before), advance repay plans
      await ensureEarningRule();
      const lineCols = new Set((await query('SHOW COLUMNS FROM driver_settlement_lines')).map(c => c.Field));
      if (!lineCols.has('rule')) await execute('ALTER TABLE driver_settlement_lines ADD COLUMN rule VARCHAR(160) NULL');
      const expenseCols = new Set((await query('SHOW COLUMNS FROM driver_expenses')).map(c => c.Field));
      if (!expenseCols.has('status')) {
        await execute('ALTER TABLE driver_expenses ADD COLUMN status VARCHAR(10) NULL, ADD COLUMN photo_url VARCHAR(500) NULL, ADD COLUMN decided_by INT NULL, ADD COLUMN decided_at DATETIME NULL, ADD COLUMN reject_reason VARCHAR(255) NULL');
      }
      const adjustmentCols = new Set((await query('SHOW COLUMNS FROM driver_adjustments')).map(c => c.Field));
      if (!adjustmentCols.has('repay_per_week')) await execute('ALTER TABLE driver_adjustments ADD COLUMN repay_per_week DECIMAL(12,2) NULL');
      if (!adjustmentCols.has('warehouse_id')) await execute('ALTER TABLE driver_adjustments ADD COLUMN warehouse_id INT NULL DEFAULT NULL').catch((e) => { if (e.code !== 'ER_DUP_FIELDNAME') throw e; });
      await execute(`
        CREATE TABLE IF NOT EXISTS driver_advance_repayments (
          id            INT AUTO_INCREMENT PRIMARY KEY,
          tenant_id     INT NOT NULL,
          advance_id    INT NOT NULL,
          settlement_id INT NOT NULL,
          amount        DECIMAL(12,2) NOT NULL,
          created_at    TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          INDEX idx_dar_advance (advance_id),
          INDEX idx_dar_settlement (tenant_id, settlement_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
      // Closings start now: earnings written before stay out of them
      await runOnce(CUTOVER, async () => {});
      await runOnce(ADVANCE_CASH_CUTOVER, async () => {});
    })().catch((err) => { schemaReady = null; throw err; });
  }
  return schemaReady;
}

// Run SQL on a transaction's connection, or the pool
const runner = (conn) => (conn ? async (sql, p = []) => (await conn.query(sql, p))[0] : query);

// The rule an earning was paid by (D111), parsed; null when none was kept
export const ruleOf = (v) => { if (!v) return null; try { const r = JSON.parse(v); return r && typeof r === 'object' ? r : null; } catch { return null; } };

// + = the driver owes the company
const earningLine = (type, net) => (type === 'penalty' ? Math.abs(round2(net)) : -round2(net));
const adjustmentLine = (kind, amount) => (kind === 'credit' ? -round2(amount) : round2(amount));

/**
 * What a closing for this driver would settle now. With a connection, the rows are locked (the
 * closing's transaction). `token` changes whenever any of it changes.
 * A week's closing (release 2.1f-a, D108 to D117): until (epoch seconds, exclusive) and untilDay (its last day) leave
 * out what came after the week; withCash = false leaves the COD the driver holds to Driver cash (D109); withEarlier
 * takes the earnings from before closings started too (D117).
 */
export async function openItems(conn, tenantId, driverId, { lock = false, until = null, untilDay = null, withCash = true, withEarlier = false } = {}) {
  const q = runner(conn);
  const forUpdate = lock ? ' FOR UPDATE' : '';
  const [last] = await q(
    `SELECT id, carried_forward, created_at FROM driver_settlements
     WHERE tenant_id = ? AND driver_id = ? AND status = 'closed' ORDER BY id DESC LIMIT 1`,
    [tenantId, driverId]
  );
  // Cash only (cod-cash.js CASH_PAID_SQL): an order paid by card or bank transfer at the door is no cash the driver owes;
  // it waits for Collect cash, where the office confirms it
  let cod = !withCash ? [] : await q(
    `SELECT o.id, o.order_number, o.recipient_name, o.delivered_at,
            COALESCE((SELECT SUM(w.amount) FROM wallet_transactions w
                      WHERE w.tenant_id = o.tenant_id AND w.order_id = o.id AND w.type = 'cod_collected'), ${codCashSql('o')}) AS amount
     FROM orders o
     WHERE o.tenant_id = ? AND o.driver_id = ? AND o.status = 'delivered' AND o.payment_method = 'cod'
       AND o.cod_collected = 1 AND o.cod_amount > 0 AND ${CASH_PAID_SQL('o')}
     ORDER BY o.delivered_at, o.id${forUpdate}`,
    [tenantId, driverId]
  );
  // A lost parcel a case paid the merchant for keeps its cash out of the closing (release 1.8f-f, R23, M5). In closeDriver's
  // transaction this runs after plain reads, so it reads the newest rows (lock: true)
  if (cod.length && (await caseLinksReady())) {
    const lost = await lostCreditOrders(tenantId, cod.map(o => o.id), conn ? { conn, lock: true } : {});
    if (lost.size) cod = cod.filter(o => !lost.has(Number(o.id)));
  }
  const earnings = await q(
    `SELECT de.id, de.order_id, o.order_number, COALESCE(de.earning_type, 'delivery') AS earning_type,
            de.net_amount, de.notes, de.created_at, de.rule
     FROM driver_earnings de LEFT JOIN orders o ON o.id = de.order_id
     WHERE de.tenant_id = ? AND de.driver_id = ? AND de.status = 'pending' AND de.settlement_id IS NULL
       AND (? OR de.created_at >= COALESCE((SELECT ran_at FROM app_migrations WHERE name = ?), '1970-01-01'))
       ${until ? 'AND de.created_at < FROM_UNIXTIME(?)' : ''}
     ORDER BY de.created_at, de.id${forUpdate}`,
    until ? [tenantId, driverId, withEarlier ? 1 : 0, CUTOVER, until] : [tenantId, driverId, withEarlier ? 1 : 0, CUTOVER]
  );
  const expenses = await q(
    `SELECT id, category, amount, spent_on, notes, reference, photo_url FROM driver_expenses
     WHERE tenant_id = ? AND driver_id = ? AND paid_by = 'driver' AND settlement_id IS NULL AND voided_at IS NULL
       AND (status IS NULL OR status = 'approved')
       ${untilDay ? 'AND spent_on <= ?' : ''}
     ORDER BY spent_on, id${forUpdate}`,
    untilDay ? [tenantId, driverId, untilDay] : [tenantId, driverId]
  );
  const adjustmentRows = await q(
    `SELECT a.id, a.kind, a.amount, a.happened_on, a.method, a.notes, a.repay_per_week,
            (SELECT COALESCE(SUM(r.amount), 0) FROM driver_advance_repayments r WHERE r.advance_id = a.id) AS repaid
     FROM driver_adjustments a
     WHERE a.tenant_id = ? AND a.driver_id = ? AND a.settlement_id IS NULL AND a.voided_at IS NULL
       ${untilDay ? 'AND a.happened_on <= ?' : ''}
     ORDER BY a.happened_on, a.id${forUpdate}`,
    untilDay ? [tenantId, driverId, untilDay] : [tenantId, driverId]
  );
  // An advance with a repay plan (D114): this closing takes the week's part of what is left
  const adjustments = [];
  for (const a of adjustmentRows) {
    const full = round2(a.amount);
    const plan = a.kind === 'advance' && Number(a.repay_per_week) > 0 ? round2(a.repay_per_week) : null;
    if (!plan) { adjustments.push({ ...a, amount: full, full_amount: full, repay: null }); continue; }
    const repaid = round2(a.repaid);
    const left = round2(full - repaid);
    if (left <= 0) continue;
    const now = round2(Math.min(left, plan));
    adjustments.push({ ...a, amount: now, full_amount: full, repay: { per_week: plan, total: full, repaid, now, left_after: round2(left - now) } });
  }
  const [older] = withEarlier ? [{ n: 0, total: 0 }] : await q(
    `SELECT COUNT(*) AS n, COALESCE(SUM(net_amount), 0) AS total FROM driver_earnings
     WHERE tenant_id = ? AND driver_id = ? AND status = 'pending' AND settlement_id IS NULL
       AND created_at < COALESCE((SELECT ran_at FROM app_migrations WHERE name = ?), '1970-01-01')`,
    [tenantId, driverId, CUTOVER]
  );

  const carried = round2(last?.carried_forward);
  const lines = [];
  if (carried) lines.push({ kind: 'carried', ref_id: last.id, description: `DS-${last.id}`, happened_at: last.created_at, amount: carried });
  for (const o of cod) lines.push({ kind: 'cod', ref_id: o.id, order_id: o.id, order_number: o.order_number, description: o.recipient_name, happened_at: o.delivered_at, amount: round2(o.amount) });
  for (const e of earnings) lines.push({ kind: e.earning_type, ref_id: e.id, order_id: e.order_id, order_number: e.order_number, description: e.notes, happened_at: e.created_at, amount: earningLine(e.earning_type, e.net_amount), rule: ruleOf(e.rule) });
  for (const x of expenses) lines.push({ kind: 'expense', ref_id: x.id, description: [x.category, x.notes].filter(Boolean).join(': '), happened_at: x.spent_on, amount: -round2(x.amount), category: x.category, photo_url: x.photo_url || null });
  for (const a of adjustments) lines.push({ kind: a.kind, ref_id: a.id, description: a.notes, happened_at: a.happened_on, amount: adjustmentLine(a.kind, a.amount), ...(a.repay ? { rule: { t: 'repay', ...a.repay } } : {}) });

  const codTotal = round2(cod.reduce((s, o) => s + round2(o.amount), 0));
  const earningsTotal = round2(earnings.reduce((s, e) => s - earningLine(e.earning_type, e.net_amount), 0)); // owed to the driver
  const expensesTotal = round2(expenses.reduce((s, x) => s + round2(x.amount), 0));
  const adjustmentsTotal = round2(adjustments.reduce((s, a) => s + adjustmentLine(a.kind, a.amount), 0));
  const net = round2(carried + codTotal - earningsTotal - expensesTotal + adjustmentsTotal);
  const byType = {};
  for (const e of earnings) byType[e.earning_type] = round2((byType[e.earning_type] || 0) - earningLine(e.earning_type, e.net_amount));
  const token = crypto.createHash('sha1').update(JSON.stringify([
    last?.id || 0, cod.map(o => [o.id, round2(o.amount)]), earnings.map(e => [e.id, round2(e.net_amount)]),
    expenses.map(x => [x.id, round2(x.amount)]), adjustments.map(a => [a.id, a.kind, round2(a.amount), a.repay ? a.repay.repaid : null]),
  ])).digest('hex').slice(0, 20);

  return {
    last_closing: last ? { id: last.id, created_at: last.created_at, carried_forward: carried } : null,
    carried,
    cod: { orders: cod.map(o => ({ ...o, amount: round2(o.amount) })), total: codTotal },
    earnings: { rows: earnings.map(e => ({ ...e, net_amount: round2(e.net_amount) })), total: earningsTotal, by_type: byType },
    expenses: { rows: expenses.map(x => ({ ...x, amount: round2(x.amount) })), total: expensesTotal },
    adjustments: { rows: adjustments.map(a => ({ ...a, amount: round2(a.amount) })), total: adjustmentsTotal },
    lines,
    net,
    earlier_earnings: { count: Number(older?.n) || 0, total: round2(older?.total) },
    empty: !carried && !cod.length && !earnings.length && !expenses.length && !adjustments.length,
    token,
  };
}

/** Every driver's open balance (drivers with nothing open and no balance are listed too, active ones) */
export async function overview(tenantId) {
  await ensureDriverSettlementSchema();
  const [drivers, last, cod, earnings, expenses, adjustments] = await Promise.all([
    query('SELECT id, full_name, phone, vehicle_type, vehicle_plate, status, is_active FROM drivers WHERE tenant_id = ? ORDER BY full_name', [tenantId]),
    query(
      `SELECT s.driver_id, s.id, s.carried_forward, s.created_at FROM driver_settlements s
       JOIN (SELECT driver_id, MAX(id) AS mid FROM driver_settlements WHERE tenant_id = ? AND status = 'closed' GROUP BY driver_id) m ON m.mid = s.id`,
      [tenantId]
    ),
    query(
      `SELECT o.driver_id, COUNT(*) AS n,
              SUM(COALESCE((SELECT SUM(w.amount) FROM wallet_transactions w
                            WHERE w.tenant_id = o.tenant_id AND w.order_id = o.id AND w.type = 'cod_collected'), ${codCashSql('o')})) AS total
       FROM orders o
       WHERE o.tenant_id = ? AND o.status = 'delivered' AND o.payment_method = 'cod' AND o.cod_collected = 1 AND o.cod_amount > 0 AND o.driver_id IS NOT NULL
         AND ${CASH_PAID_SQL('o')}
       GROUP BY o.driver_id`,
      [tenantId]
    ),
    query(
      `SELECT driver_id, COUNT(*) AS n,
              SUM(CASE WHEN COALESCE(earning_type, 'delivery') = 'penalty' THEN -ABS(net_amount) ELSE net_amount END) AS total
       FROM driver_earnings WHERE tenant_id = ? AND status = 'pending' AND settlement_id IS NULL
         AND created_at >= COALESCE((SELECT ran_at FROM app_migrations WHERE name = ?), '1970-01-01')
       GROUP BY driver_id`,
      [tenantId, CUTOVER]
    ),
    query(
      `SELECT driver_id, COUNT(*) AS n, SUM(amount) AS total FROM driver_expenses
       WHERE tenant_id = ? AND paid_by = 'driver' AND settlement_id IS NULL AND voided_at IS NULL AND (status IS NULL OR status = 'approved')
       GROUP BY driver_id`,
      [tenantId]
    ),
    query(
      `SELECT a.driver_id, COUNT(*) AS n,
              SUM(CASE WHEN a.kind = 'credit' THEN -a.amount
                       WHEN a.kind = 'advance' AND a.repay_per_week > 0
                         THEN LEAST(a.repay_per_week, a.amount - (SELECT COALESCE(SUM(r.amount), 0) FROM driver_advance_repayments r WHERE r.advance_id = a.id))
                       ELSE a.amount END) AS total
       FROM driver_adjustments a
       WHERE a.tenant_id = ? AND a.settlement_id IS NULL AND a.voided_at IS NULL GROUP BY a.driver_id`,
      [tenantId]
    ),
  ]);
  const by = (rows) => new Map(rows.map(r => [r.driver_id, r]));
  const L = by(last), C = by(cod), E = by(earnings), X = by(expenses), A = by(adjustments);
  return drivers.map((d) => {
    const carried = round2(L.get(d.id)?.carried_forward);
    const codTotal = round2(C.get(d.id)?.total);
    const earningsTotal = round2(E.get(d.id)?.total);
    const expensesTotal = round2(X.get(d.id)?.total);
    const adjustmentsTotal = round2(A.get(d.id)?.total);
    const items = (Number(C.get(d.id)?.n) || 0) + (Number(E.get(d.id)?.n) || 0) + (Number(X.get(d.id)?.n) || 0) + (Number(A.get(d.id)?.n) || 0);
    return {
      ...d,
      last_closing: L.get(d.id) ? { id: L.get(d.id).id, created_at: L.get(d.id).created_at } : null,
      carried,
      cod: { count: Number(C.get(d.id)?.n) || 0, total: codTotal },
      earnings: { count: Number(E.get(d.id)?.n) || 0, total: earningsTotal },
      expenses: { count: Number(X.get(d.id)?.n) || 0, total: expensesTotal },
      adjustments: { count: Number(A.get(d.id)?.n) || 0, total: adjustmentsTotal },
      net: round2(carried + codTotal - earningsTotal - expensesTotal + adjustmentsTotal),
      open_items: items,
    };
  }).filter(d => d.is_active || d.open_items || d.carried);
}

/** One driver's preview (the Close dialog) */
export async function preview(tenantId, driverId) {
  await ensureDriverSettlementSchema();
  const [driver] = await query('SELECT id, full_name, phone, vehicle_type, vehicle_plate, status, is_active FROM drivers WHERE id = ? AND tenant_id = ?', [driverId, tenantId]);
  if (!driver) throw new SettlementError(404, 'NOT_FOUND', 'Driver not found');
  return { driver, ...(await openItems(null, tenantId, driver.id)) };
}

const asAmount = (v, field) => {
  const n = Number(v);
  if (v === '' || v === null || v === undefined || !Number.isFinite(n) || Math.abs(n) > MAX_AMOUNT) {
    throw new SettlementError(400, 'BAD_AMOUNT', `${field} must be a number`);
  }
  return round2(n);
};

/**
 * Close a driver: everything open is settled at once, in one transaction. `token` is the preview's:
 * when anything changed since (an order delivered, an expense added), nothing is closed (409).
 */
export async function closeDriver({ tenantId, driverId, userId = null, amountReceived, method = null, reference = null, notes = null, token = null, week = null }) {
  await ensureDriverSettlementSchema();
  if (method && !METHODS.includes(method)) throw new SettlementError(400, 'BAD_METHOD', 'Unknown payment method');
  const conn = await pool.getConnection();
  let codSettlementId = null;
  let id;
  try {
    await conn.beginTransaction();
    const [[driver]] = await conn.query('SELECT id, full_name FROM drivers WHERE id = ? AND tenant_id = ? FOR UPDATE', [driverId, tenantId]);
    if (!driver) throw new SettlementError(404, 'NOT_FOUND', 'Driver not found');
    // A week's closing (release 2.1f-a): only what is dated in or before the week, the cash held only when chosen
    const scope = week ? { until: week.until, untilDay: week.to, withCash: !!week.takeCash, withEarlier: !!week.withEarlier } : {};
    const items = await openItems(conn, tenantId, driver.id, { lock: true, ...scope });
    if (token && token !== items.token) {
      throw new SettlementError(409, 'CHANGED', 'Something changed since this closing was opened. Check the lines again before closing.');
    }
    const received = amountReceived === undefined || amountReceived === null || amountReceived === '' ? items.net : asAmount(amountReceived, 'The amount received');
    if (items.empty && received === 0) throw new SettlementError(400, 'NOTHING_TO_CLOSE', 'This driver has nothing to close');
    const carriedForward = round2(items.net - received);

    const [ins] = await conn.query(
      `INSERT INTO driver_settlements (tenant_id, driver_id, previous_id, opening_balance, cod_total, earnings_total, expenses_total,
         adjustments_total, net_due, amount_received, carried_forward, wallet_moved, method, reference, notes, status, created_by,
         period_from, period_to, cash_taken)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'closed', ?, ?, ?, ?)`,
      [tenantId, driver.id, items.last_closing?.id || null, items.carried, items.cod.total, items.earnings.total, items.expenses.total,
        items.adjustments.total, items.net, received, carriedForward, received, method || null,
        reference ? String(reference).slice(0, 100) : null, notes ? String(notes).slice(0, 2000) : null, userId,
        week ? week.from : null, week ? week.to : null, week ? (week.takeCash ? 1 : 0) : null]
    );
    id = ins.insertId;
    if (items.lines.length) {
      await conn.query(
        `INSERT INTO driver_settlement_lines (settlement_id, tenant_id, kind, ref_id, order_id, order_number, description, happened_at, amount, rule) VALUES ?`,
        [items.lines.map(l => [id, tenantId, l.kind, l.ref_id || null, l.order_id || null, l.order_number || null,
          l.description ? String(l.description).slice(0, 255) : null, l.happened_at || null, l.amount, l.rule ? JSON.stringify(l.rule).slice(0, 160) : null])]
      );
    }

    // COD: the orders are handed in (as COD Reconciliation records it)
    const codIds = items.cod.orders.map(o => o.id);
    if (codIds.length) {
      const [cs] = await conn.query(
        `INSERT INTO cod_settlements (tenant_id, driver_id, amount, order_ids, notes, status, settled_by) VALUES (?, ?, ?, ?, ?, 'completed', ?)`,
        [tenantId, driver.id, items.cod.total, JSON.stringify(codIds), `Driver closing DS-${id}`, userId]
      );
      codSettlementId = cs.insertId;
      const [u] = await conn.query('UPDATE orders SET cod_collected = 2 WHERE tenant_id = ? AND id IN (?) AND cod_collected = 1', [tenantId, codIds]);
      if (u.affectedRows !== codIds.length) throw new SettlementError(409, 'CHANGED', 'Some of this driver’s COD was just settled elsewhere. Check the lines again.');
      await conn.query('UPDATE driver_settlements SET cod_settlement_id = ? WHERE id = ?', [codSettlementId, id]);
    }
    const link = async (table, ids, extra = '') => {
      if (!ids.length) return;
      const [u] = await conn.query(
        `UPDATE ${table} SET settlement_id = ?${extra} WHERE tenant_id = ? AND id IN (?) AND settlement_id IS NULL`,
        [id, tenantId, ids]
      );
      if (u.affectedRows !== ids.length) throw new SettlementError(409, 'CHANGED', 'Something changed while closing. Check the lines again.');
    };
    await link('driver_earnings', items.earnings.rows.map(e => e.id), ", status = 'paid', paid_at = NOW()");
    await link('driver_expenses', items.expenses.rows.map(x => x.id));
    // An advance on a repay plan (D114): this week's part is written down; it is settled with its last part
    const planned = items.adjustments.rows.filter(a => a.repay);
    if (planned.length) {
      await conn.query('INSERT INTO driver_advance_repayments (tenant_id, advance_id, settlement_id, amount) VALUES ?',
        [planned.map(a => [tenantId, a.id, id, a.repay.now])]);
    }
    await link('driver_adjustments', items.adjustments.rows.filter(a => !a.repay || a.repay.left_after <= 0).map(a => a.id));

    // Wallet (locked last): it moves by exactly what was received
    await conn.query('INSERT IGNORE INTO wallets (tenant_id) VALUES (?)', [tenantId]);
    const [[wallet]] = await conn.query('SELECT id, balance, cod_pending FROM wallets WHERE tenant_id = ? FOR UPDATE', [tenantId]);
    let balance = round2(wallet.balance);
    let pending = round2(wallet.cod_pending);
    let moved = 0;
    if (codIds.length) {
      // Each order's collected COD moves from COD pending into the balance, as postCodSettled does
      const [rows] = await conn.query(
        `SELECT c.order_id, c.amount, o.order_number
         FROM wallet_transactions c JOIN orders o ON o.id = c.order_id
         WHERE c.tenant_id = ? AND c.type = 'cod_collected' AND c.order_id IN (?)
           AND (SELECT COUNT(*) FROM wallet_transactions s WHERE s.tenant_id = c.tenant_id AND s.order_id = c.order_id AND s.type = 'cod_settled')
            <= (SELECT COUNT(*) FROM wallet_transactions u WHERE u.tenant_id = c.tenant_id AND u.order_id = c.order_id AND u.type = 'cod_unsettled')`,
        [tenantId, codIds]
      );
      for (const r of rows) {
        const amount = Math.max(0, Math.min(round2(r.amount), pending));
        await conn.query(
          `INSERT INTO wallet_transactions (wallet_id, tenant_id, type, amount, balance_before, balance_after, order_id, reference, description, created_by)
           VALUES (?, ?, 'cod_settled', ?, ?, ?, ?, ?, ?, ?)`,
          [wallet.id, tenantId, amount, balance, round2(balance + amount), r.order_id, `CODSET-${codSettlementId}`,
            `COD handed in for ${r.order_number} (closing DS-${id})`, userId]
        );
        pending = round2(pending - amount);
        balance = round2(balance + amount);
        moved = round2(moved + amount);
      }
    }
    const rest = round2(received - moved);
    if (rest !== 0) {
      await conn.query(
        `INSERT INTO wallet_transactions (wallet_id, tenant_id, type, amount, balance_before, balance_after, reference, description, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [wallet.id, tenantId, rest > 0 ? 'driver_settlement_in' : 'driver_settlement_out', Math.abs(rest), balance, round2(balance + rest),
          `DS-${id}`, rest > 0 ? `Received from ${driver.full_name} at closing DS-${id}` : `Paid to ${driver.full_name} at closing DS-${id}`, userId]
      );
      balance = round2(balance + rest);
    }
    await conn.query('UPDATE wallets SET balance = ?, cod_pending = ? WHERE id = ?', [balance, Math.max(0, pending), wallet.id]);
    await conn.commit();
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
  if (codSettlementId) dispatchCodSettled(tenantId, codSettlementId);
  const closing = await getClosing(tenantId, id);
  if (week) await tellDriverClosed(tenantId, driverId, closing).catch(err => console.error('[DriverSettlements] notice:', err.message));
  return closing;
}

/** The driver's notice in the app when their week is closed (D116; their statement screen comes with the app, release 1.9) */
async function tellDriverClosed(tenantId, driverId, c) {
  const [d] = await query('SELECT user_id FROM drivers WHERE id = ? AND tenant_id = ?', [driverId, tenantId]);
  if (!d?.user_id) return;
  const { createInAppNotification } = await import('./notify.js');
  const amt = (v) => `${c.currency} ${Math.abs(v).toFixed(2)}`;
  const span = c.period_from && c.period_to ? `${c.period_from} to ${c.period_to}` : 'your week';
  const body = c.amount_received < 0 ? `${amt(c.amount_received)} paid to you${c.method === 'bank_transfer' ? ' by bank transfer' : c.method === 'cash' ? ' in cash' : ''}.`
    : c.amount_received > 0 ? `You paid ${amt(c.amount_received)}.` : 'Nothing to pay this time.';
  await createInAppNotification({ tenantId, userId: d.user_id, type: 'success', icon: '🧾', title: `Pay for ${span} closed`,
    body: `${body}${c.carried_forward ? ` ${amt(c.carried_forward)} carried to next week.` : ''} Statement ${c.number}.` });
}

/**
 * Undo a closing: the driver's latest one only, and not once its COD has gone out to a merchant.
 * Everything it settled is open again and the wallet goes back.
 */
export async function voidClosing({ tenantId, id, userId = null, reason = null }) {
  await ensureDriverSettlementSchema();
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [[s]] = await conn.query('SELECT * FROM driver_settlements WHERE id = ? AND tenant_id = ? FOR UPDATE', [id, tenantId]);
    if (!s) throw new SettlementError(404, 'NOT_FOUND', 'Closing not found');
    if (s.status !== 'closed') throw new SettlementError(409, 'ALREADY_VOIDED', 'This closing was already undone');
    await conn.query('SELECT id FROM drivers WHERE id = ? AND tenant_id = ? FOR UPDATE', [s.driver_id, tenantId]);
    const [[later]] = await conn.query(
      "SELECT id FROM driver_settlements WHERE tenant_id = ? AND driver_id = ? AND status = 'closed' AND id > ? LIMIT 1",
      [tenantId, s.driver_id, s.id]
    );
    if (later) throw new SettlementError(409, 'NOT_LATEST', `Undo the driver’s later closing DS-${later.id} first`);

    let codIds = [];
    if (s.cod_settlement_id) {
      const [[cs]] = await conn.query('SELECT order_ids FROM cod_settlements WHERE id = ? AND tenant_id = ? FOR UPDATE', [s.cod_settlement_id, tenantId]);
      const raw = cs?.order_ids;
      codIds = (Array.isArray(raw) ? raw : JSON.parse(raw || '[]')).map(Number).filter(Number.isInteger);
      if (codIds.length) {
        const [[paid]] = await conn.query('SELECT COUNT(*) AS n FROM orders WHERE tenant_id = ? AND id IN (?) AND merchant_payout_id > 0', [tenantId, codIds]);
        if (Number(paid.n)) throw new SettlementError(409, 'PAID_OUT', 'Some of this closing’s COD was already paid out to a merchant, so it can’t be undone');
        await conn.query('UPDATE orders SET cod_collected = 1 WHERE tenant_id = ? AND id IN (?) AND cod_collected = 2', [tenantId, codIds]);
      }
      await conn.query(
        "UPDATE cod_settlements SET status = 'voided', notes = CONCAT(COALESCE(notes, ''), ?) WHERE id = ?",
        [`\n[undone] closing DS-${s.id} undone`, s.cod_settlement_id]
      );
    }
    await conn.query("UPDATE driver_earnings SET status = 'pending', paid_at = NULL, settlement_id = NULL WHERE tenant_id = ? AND settlement_id = ?", [tenantId, s.id]);
    await conn.query('UPDATE driver_expenses SET settlement_id = NULL WHERE tenant_id = ? AND settlement_id = ?', [tenantId, s.id]);
    await conn.query('UPDATE driver_adjustments SET settlement_id = NULL WHERE tenant_id = ? AND settlement_id = ?', [tenantId, s.id]);
    await conn.query('DELETE FROM driver_advance_repayments WHERE tenant_id = ? AND settlement_id = ?', [tenantId, s.id]);

    // Wallet back (locked last)
    const [[wallet]] = await conn.query('SELECT id, balance, cod_pending FROM wallets WHERE tenant_id = ? FOR UPDATE', [tenantId]);
    if (wallet) {
      let balance = round2(wallet.balance);
      let pending = round2(wallet.cod_pending);
      if (s.cod_settlement_id) {
        const [settled] = await conn.query(
          `SELECT s2.order_id, s2.amount, o.order_number FROM wallet_transactions s2 LEFT JOIN orders o ON o.id = s2.order_id
           WHERE s2.tenant_id = ? AND s2.type = 'cod_settled' AND s2.reference = ?
             AND NOT EXISTS (SELECT 1 FROM wallet_transactions u WHERE u.tenant_id = s2.tenant_id AND u.type = 'cod_unsettled' AND u.reference = s2.reference AND u.order_id <=> s2.order_id)`,
          [tenantId, `CODSET-${s.cod_settlement_id}`]
        );
        for (const r of settled) {
          const amount = round2(r.amount);
          await conn.query(
            `INSERT INTO wallet_transactions (wallet_id, tenant_id, type, amount, balance_before, balance_after, order_id, reference, description, created_by)
             VALUES (?, ?, 'cod_unsettled', ?, ?, ?, ?, ?, ?, ?)`,
            [wallet.id, tenantId, amount, balance, round2(balance - amount), r.order_id, `CODSET-${s.cod_settlement_id}`,
              `Closing DS-${s.id} undone: COD for ${r.order_number || 'order'} back to pending`, userId]
          );
          balance = round2(balance - amount);
          pending = round2(pending + amount);
        }
      }
      const [rest] = await conn.query(
        "SELECT type, amount FROM wallet_transactions WHERE tenant_id = ? AND reference = ? AND type IN ('driver_settlement_in','driver_settlement_out')",
        [tenantId, `DS-${s.id}`]
      );
      for (const r of rest) {
        const back = r.type === 'driver_settlement_in' ? -round2(r.amount) : round2(r.amount);
        await conn.query(
          `INSERT INTO wallet_transactions (wallet_id, tenant_id, type, amount, balance_before, balance_after, reference, description, created_by)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [wallet.id, tenantId, back < 0 ? 'driver_settlement_out' : 'driver_settlement_in', Math.abs(back), balance, round2(balance + back),
            `DS-${s.id}`, `Closing DS-${s.id} undone`, userId]
        );
        balance = round2(balance + back);
      }
      await conn.query('UPDATE wallets SET balance = ?, cod_pending = ? WHERE id = ?', [balance, Math.max(0, pending), wallet.id]);
    }
    await conn.query(
      "UPDATE driver_settlements SET status = 'voided', voided_at = NOW(), voided_by = ?, void_reason = ? WHERE id = ?",
      [userId, reason ? String(reason).slice(0, 255) : null, s.id]
    );
    await conn.commit();
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
  return getClosing(tenantId, id);
}

/** A closing with its lines (the statement) */
export async function getClosing(tenantId, id) {
  await ensureDriverSettlementSchema();
  const [s] = await query(
    `SELECT s.*, d.full_name AS driver_name, d.phone AS driver_phone, d.vehicle_type, d.vehicle_plate,
            u.full_name AS created_by_name, v.full_name AS voided_by_name,
            p.created_at AS previous_at
     FROM driver_settlements s
     JOIN drivers d ON d.id = s.driver_id
     LEFT JOIN users u ON u.id = s.created_by
     LEFT JOIN users v ON v.id = s.voided_by
     LEFT JOIN driver_settlements p ON p.id = s.previous_id
     WHERE s.id = ? AND s.tenant_id = ?`,
    [id, tenantId]
  );
  if (!s) throw new SettlementError(404, 'NOT_FOUND', 'Closing not found');
  const lines = await query(
    'SELECT kind, ref_id, order_id, order_number, description, happened_at, amount, rule FROM driver_settlement_lines WHERE settlement_id = ? ORDER BY id',
    [s.id]
  );
  const [t] = await query('SELECT name, currency, timezone FROM tenants WHERE id = ?', [tenantId]);
  const [latest] = await query("SELECT MAX(id) AS id FROM driver_settlements WHERE tenant_id = ? AND driver_id = ? AND status = 'closed'", [tenantId, s.driver_id]);
  const num = (k) => round2(s[k]);
  const work = await periodWork(tenantId, s, validTimeZone(t?.timezone) ? t.timezone : 'Asia/Dubai');
  return {
    id: s.id, number: `DS-${s.id}`, status: s.status, created_at: s.created_at, previous_at: s.previous_at,
    driver: { id: s.driver_id, full_name: s.driver_name, phone: s.driver_phone, vehicle_type: s.vehicle_type, vehicle_plate: s.vehicle_plate },
    opening_balance: num('opening_balance'), cod_total: num('cod_total'), earnings_total: num('earnings_total'), expenses_total: num('expenses_total'),
    adjustments_total: num('adjustments_total'), net_due: num('net_due'), amount_received: num('amount_received'),
    carried_forward: num('carried_forward'), wallet_moved: num('wallet_moved'),
    method: s.method, reference: s.reference, notes: s.notes, created_by_name: s.created_by_name,
    period_from: s.period_from || null, period_to: s.period_to || null, cash_taken: s.cash_taken == null ? null : !!Number(s.cash_taken),
    voided_at: s.voided_at, voided_by_name: s.voided_by_name, void_reason: s.void_reason,
    can_void: s.status === 'closed' && Number(latest?.id) === s.id,
    lines: lines.map(l => ({ ...l, amount: round2(l.amount), rule: ruleOf(l.rule) })),
    period: work.period, company_expenses: work.companyExpenses,
    company: t?.name || '', currency: t?.currency || 'AED', timezone: t?.timezone || 'Asia/Dubai',
  };
}

/**
 * What the driver did in the closing's period, for the statement (Velora, Nov 16 2026: "how many pickups and deliveries he
 * did, what COD he collected, who paid the fuel"): the week of a weekly closing (period_from to period_to, company days),
 * else since the previous closing. Counts of deliveries, pickups, failed attempts and returns; COD taken (orders, amount);
 * cash handed in during the period outside this closing; expenses the company paid (recorded, never in the balance).
 */
async function periodWork(tenantId, s, tz) {
  // mysql2 gives Date objects (a DATE at the process's local midnight) or strings
  const pad = (x) => String(x).padStart(2, '0');
  const day = (v) => (v instanceof Date ? `${v.getFullYear()}-${pad(v.getMonth() + 1)}-${pad(v.getDate())}` : String(v).slice(0, 10));
  const midnight = (d) => { const [y, m, dd] = day(d).split('-').map(Number); return Math.floor(localMidnight(tz, y, m - 1, dd) / 1000); };
  const ts = (v) => Math.floor((v instanceof Date ? v.getTime() : Date.parse(String(v).includes('T') ? v : `${String(v).replace(' ', 'T')}Z`)) / 1000);
  const from = s.period_from ? midnight(s.period_from) : (s.previous_at ? ts(s.previous_at) : 0);
  const to = s.period_to ? midnight(s.period_to) + 86400 : ts(s.created_at);
  const safe = async (sql, args, empty) => (await query(sql, args).catch(() => [empty]))[0] || empty;
  const inWin = (col) => `UNIX_TIMESTAMP(${col}) > ? AND UNIX_TIMESTAMP(${col}) <= ?`;
  const counts = await safe(
    `SELECT SUM(o.status = 'delivered' AND ${inWin('o.delivered_at')}) AS deliveries,
            SUM(o.picked_up_at IS NOT NULL AND ${inWin('o.picked_up_at')}) AS pickups,
            SUM(o.failed_at IS NOT NULL AND ${inWin('o.failed_at')}) AS failed,
            SUM(o.returned_at IS NOT NULL AND ${inWin('o.returned_at')}) AS returned,
            SUM(o.status = 'delivered' AND o.payment_method = 'cod' AND o.cod_amount > 0 AND o.cod_collected >= 1 AND ${inWin('o.delivered_at')}) AS cod_orders,
            COALESCE(SUM(CASE WHEN o.status = 'delivered' AND o.payment_method = 'cod' AND o.cod_amount > 0 AND o.cod_collected >= 1 AND ${inWin('o.delivered_at')} THEN ${codCashSql('o')} END), 0) AS cod_total
     FROM orders o WHERE o.tenant_id = ? AND o.driver_id = ?`,
    [from, to, from, to, from, to, from, to, from, to, from, to, tenantId, s.driver_id], {});
  const handed = await safe(
    `SELECT COUNT(*) AS n, COALESCE(SUM(amount), 0) AS total FROM cod_settlements
     WHERE tenant_id = ? AND driver_id = ? AND status IN ('completed', 'approved') AND ${inWin('settled_at')} AND NOT (id <=> ?)`,
    [tenantId, s.driver_id, from, to, s.cod_settlement_id || null], {});
  const companyExpenses = await query(
    `SELECT id, category, amount, DATE_FORMAT(spent_on, '%Y-%m-%d') AS spent_on, notes, photo_url FROM driver_expenses
     WHERE tenant_id = ? AND driver_id = ? AND paid_by = 'company' AND voided_at IS NULL AND (status IS NULL OR status = 'approved')
       AND spent_on >= ? AND spent_on <= ? ORDER BY spent_on, id`,
    [tenantId, s.driver_id, s.period_from ? day(s.period_from) : (s.previous_at ? new Date(from * 1000).toISOString().slice(0, 10) : '1970-01-01'),
      s.period_to ? day(s.period_to) : new Date(to * 1000).toISOString().slice(0, 10)]).catch(() => []);
  const n = (v) => Number(v) || 0;
  return {
    period: { from: new Date(from * 1000).toISOString(), to: new Date(to * 1000).toISOString(),
      deliveries: n(counts.deliveries), pickups: n(counts.pickups), failed: n(counts.failed), returned: n(counts.returned),
      cod: { orders: n(counts.cod_orders), total: round2(counts.cod_total) }, handed_in: { count: n(handed.n), total: round2(handed.total) } },
    companyExpenses: companyExpenses.map(x => ({ ...x, amount: round2(x.amount) })),
  };
}

/** Closings, newest first (one driver or all) */
export async function listClosings(tenantId, { driverId = null, limit = 50 } = {}) {
  await ensureDriverSettlementSchema();
  const lim = Math.min(200, Math.max(1, parseInt(limit, 10) || 50));
  const rows = await query(
    `SELECT s.id, s.driver_id, d.full_name AS driver_name, s.created_at, s.status, s.net_due, s.amount_received, s.carried_forward,
            s.cod_total, s.earnings_total, s.expenses_total, s.adjustments_total, s.opening_balance, s.method, s.reference,
            u.full_name AS created_by_name, s.voided_at
     FROM driver_settlements s JOIN drivers d ON d.id = s.driver_id LEFT JOIN users u ON u.id = s.created_by
     WHERE s.tenant_id = ?${driverId ? ' AND s.driver_id = ?' : ''}
     ORDER BY s.id DESC LIMIT ${lim}`,
    driverId ? [tenantId, driverId] : [tenantId]
  );
  // The latest closed one per driver is the one that can be undone
  const latest = new Map();
  for (const r of rows) if (r.status === 'closed' && !latest.has(r.driver_id)) latest.set(r.driver_id, r.id);
  return rows.map(r => ({ ...r, number: `DS-${r.id}`, can_void: latest.get(r.driver_id) === r.id }));
}

/* ── Expenses and adjustments (staff enter them; void, never delete) ── */
const dayOrToday = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? v : new Date().toISOString().slice(0, 10));

async function driverOf(tenantId, driverId) {
  const [d] = await query('SELECT id, full_name FROM drivers WHERE id = ? AND tenant_id = ?', [driverId, tenantId]);
  if (!d) throw new SettlementError(404, 'NOT_FOUND', 'Driver not found');
  return d;
}

const receiptPhoto = (v) => {
  const s = String(v ?? '').trim();
  return /^\/uploads\/receipts\/[A-Za-z0-9._-]+$/.test(s) ? s : null; // only our own uploads
};

/**
 * An expense the driver paid is a claim (D113): with its receipt photo, approved or rejected by an admin before it is
 * added to the driver's pay. An admin's own entry is approved as it is made; staff's waits (status 'pending').
 * Expenses the company paid need no approval.
 */
export async function addExpense({ tenantId, userId = null, driverId, category, amount, spentOn, paidBy = 'driver', notes = null, reference = null, photoUrl = null, approved = true }) {
  await ensureDriverSettlementSchema();
  const d = await driverOf(tenantId, driverId);
  if (!EXPENSE_CATEGORIES.includes(category)) throw new SettlementError(400, 'BAD_CATEGORY', 'Unknown expense type');
  if (!['driver', 'company'].includes(paidBy)) throw new SettlementError(400, 'BAD_PAID_BY', 'Paid by must be driver or company');
  const amt = asAmount(amount, 'The amount');
  if (amt <= 0) throw new SettlementError(400, 'BAD_AMOUNT', 'The amount must be more than 0');
  const pending = paidBy === 'driver' && !approved;
  const r = await execute(
    `INSERT INTO driver_expenses (tenant_id, driver_id, category, amount, spent_on, paid_by, notes, reference, created_by, photo_url, status, decided_by, decided_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${pending ? 'NULL' : 'NOW()'})`,
    [tenantId, d.id, category, amt, dayOrToday(spentOn), paidBy, notes ? String(notes).slice(0, 500) : null, reference ? String(reference).slice(0, 100) : null, userId,
      receiptPhoto(photoUrl), pending ? 'pending' : 'approved', pending ? null : userId]
  );
  const [row] = await query('SELECT * FROM driver_expenses WHERE id = ?', [r.insertId]);
  return row;
}

/**
 * An admin approves a claim (it joins the driver's pay for its week) or rejects it with a reason (D113). A rejected
 * claim is also marked removed (voided_at), so it never counts anywhere, the older code included.
 */
export async function decideExpense({ tenantId, id, userId = null, approve, reason = null }) {
  await ensureDriverSettlementSchema();
  const [x] = await query('SELECT id, status, voided_at FROM driver_expenses WHERE id = ? AND tenant_id = ?', [id, tenantId]);
  if (!x) throw new SettlementError(404, 'NOT_FOUND', 'Claim not found');
  if (x.status !== 'pending') throw new SettlementError(409, 'DECIDED', 'This claim was already decided');
  if (x.voided_at) throw new SettlementError(409, 'ALREADY_VOIDED', 'This claim was removed');
  const why = approve ? null : (reason ? String(reason).slice(0, 255) : null);
  const r = await execute(
    `UPDATE driver_expenses SET status = ?, decided_by = ?, decided_at = NOW(), reject_reason = ?${approve ? '' : ', voided_at = NOW(), voided_by = ?, void_reason = ?'}
     WHERE id = ? AND tenant_id = ? AND status = 'pending' AND voided_at IS NULL`,
    approve ? ['approved', userId, null, x.id, tenantId] : ['rejected', userId, why, userId, why ? `Claim rejected: ${why}`.slice(0, 255) : 'Claim rejected', x.id, tenantId]);
  if (!r.affectedRows) throw new SettlementError(409, 'DECIDED', 'This claim was already decided');
  const [row] = await query('SELECT * FROM driver_expenses WHERE id = ?', [x.id]);
  return row;
}

/** Claims waiting for an admin (the Expense claims card), oldest first */
export async function pendingClaims(tenantId, { driverId = null, limit = 100 } = {}) {
  await ensureDriverSettlementSchema();
  const lim = Math.min(500, Math.max(1, parseInt(limit, 10) || 100));
  const rows = await query(
    `SELECT x.id, x.driver_id, d.full_name AS driver_name, x.category, x.amount, x.spent_on, x.notes, x.reference, x.photo_url, x.created_at,
            u.full_name AS created_by_name
     FROM driver_expenses x JOIN drivers d ON d.id = x.driver_id LEFT JOIN users u ON u.id = x.created_by
     WHERE x.tenant_id = ? AND x.status = 'pending' AND x.voided_at IS NULL AND x.settlement_id IS NULL${driverId ? ' AND x.driver_id = ?' : ''}
     ORDER BY x.spent_on, x.id LIMIT ${lim}`,
    driverId ? [tenantId, driverId] : [tenantId]);
  return rows.map(r => ({ ...r, amount: round2(r.amount) }));
}

export async function voidExpense({ tenantId, id, userId = null, reason = null }) {
  await ensureDriverSettlementSchema();
  const [x] = await query('SELECT * FROM driver_expenses WHERE id = ? AND tenant_id = ?', [id, tenantId]);
  if (!x) throw new SettlementError(404, 'NOT_FOUND', 'Expense not found');
  if (x.voided_at) throw new SettlementError(409, 'ALREADY_VOIDED', 'This expense was already removed');
  if (x.settlement_id) throw new SettlementError(409, 'SETTLED', `This expense is in closing DS-${x.settlement_id}: undo the closing first`);
  await execute('UPDATE driver_expenses SET voided_at = NOW(), voided_by = ?, void_reason = ? WHERE id = ? AND settlement_id IS NULL AND voided_at IS NULL',
    [userId, reason ? String(reason).slice(0, 255) : null, x.id]);
  return { id: x.id, voided: true };
}

/**
 * Expenses, newest first. from and to (company days, both or neither): only those spent on these days, up to 5000 (Driver
 * pay's Export lists them with their notes; Velora, Nov 19 2026). Each has its driver's name.
 */
export async function listExpenses(tenantId, { driverId = null, open = false, limit = 100, from = null, to = null } = {}) {
  await ensureDriverSettlementSchema();
  const DAY = /^\d{4}-\d{2}-\d{2}$/;
  const range = DAY.test(String(from || '')) && DAY.test(String(to || '')) && from <= to ? [String(from), String(to)] : null;
  const lim = Math.min(range ? 5000 : 500, Math.max(1, parseInt(limit, 10) || 100));
  return query(
    `SELECT x.*, u.full_name AS created_by_name, d.full_name AS driver_name
     FROM driver_expenses x LEFT JOIN users u ON u.id = x.created_by LEFT JOIN drivers d ON d.id = x.driver_id
     WHERE x.tenant_id = ?${driverId ? ' AND x.driver_id = ?' : ''}${open ? ' AND x.settlement_id IS NULL AND x.voided_at IS NULL' : ''}${range ? ' AND x.spent_on BETWEEN ? AND ?' : ''}
     ORDER BY x.spent_on DESC, x.id DESC LIMIT ${lim}`,
    [tenantId, ...(driverId ? [driverId] : []), ...(range || [])]
  );
}

/**
 * An advance is cash out of the wallet now; it comes back through the driver's next closing.
 * Release 1.8f-f (R23, M4): orderId and caseId name the order (and case) a deduction is for; they are written once the
 * case links exist (lib/merchant-case-schema.js caseLinksReady), else left out as before. conn: run on the caller's
 * connection inside its open transaction (no begin, commit, rollback or release here; the caller awaited
 * ensureDriverSettlementSchema() before it began, M11).
 */
export async function addAdjustment({ tenantId, userId = null, driverId, kind, amount, happenedOn, method = null, notes = null, repayPerWeek = null,
  orderId = null, caseId = null, conn: outer = null }) {
  if (!outer) await ensureDriverSettlementSchema();
  const d = await driverOf(tenantId, driverId);
  if (!ADJUSTMENT_KINDS.includes(kind)) throw new SettlementError(400, 'BAD_KIND', 'Unknown adjustment type');
  if (method && !METHODS.includes(method)) throw new SettlementError(400, 'BAD_METHOD', 'Unknown payment method');
  const amt = asAmount(amount, 'The amount');
  if (amt <= 0) throw new SettlementError(400, 'BAD_AMOUNT', 'The amount must be more than 0');
  // An advance's repay plan (D114): how much comes off each week; empty or the whole amount = all at once
  let plan = null;
  if (kind === 'advance' && repayPerWeek !== null && repayPerWeek !== undefined && repayPerWeek !== '') {
    plan = asAmount(repayPerWeek, 'The amount each week');
    if (plan <= 0) throw new SettlementError(400, 'BAD_PLAN', 'The amount each week must be more than 0');
    if (plan >= amt) plan = null;
  }
  // The order and case it is for, only once those columns exist (else today's insert)
  const links = (orderId || caseId) ? await caseLinksReady() : false;
  const conn = outer || await pool.getConnection();
  let id;
  try {
    if (!outer) await conn.beginTransaction();
    const [ins] = await conn.query(
      `INSERT INTO driver_adjustments (tenant_id, driver_id, kind, amount, happened_on, method, notes, created_by, repay_per_week${links ? ', order_id, case_id' : ''})
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?${links ? ', ?, ?' : ''})`,
      [tenantId, d.id, kind, amt, dayOrToday(happenedOn), method || null, notes ? String(notes).slice(0, 500) : null, userId, plan,
        ...(links ? [parseInt(orderId, 10) || null, parseInt(caseId, 10) || null] : [])]
    );
    id = ins.insertId;
    if (kind === 'advance') {
      await conn.query('INSERT IGNORE INTO wallets (tenant_id) VALUES (?)', [tenantId]);
      const [[wallet]] = await conn.query('SELECT id, balance FROM wallets WHERE tenant_id = ? FOR UPDATE', [tenantId]);
      const before = round2(wallet.balance);
      await conn.query(
        `INSERT INTO wallet_transactions (wallet_id, tenant_id, type, amount, balance_before, balance_after, reference, description, created_by)
         VALUES (?, ?, 'driver_advance', ?, ?, ?, ?, ?, ?)`,
        [wallet.id, tenantId, amt, before, round2(before - amt), `DADV-${id}`, `Advance to ${d.full_name}`, userId]
      );
      await conn.query('UPDATE wallets SET balance = ? WHERE id = ?', [round2(before - amt), wallet.id]);
    }
    if (!outer) await conn.commit();
  } catch (err) {
    if (!outer) await conn.rollback().catch(() => {});
    throw err;
  } finally {
    if (!outer) conn.release();
  }
  // On the caller's connection the row isn't committed yet: read it there
  const [row] = outer ? (await outer.query('SELECT * FROM driver_adjustments WHERE id = ?', [id]))[0] : await query('SELECT * FROM driver_adjustments WHERE id = ?', [id]);
  return row;
}

export async function voidAdjustment({ tenantId, id, userId = null, reason = null }) {
  await ensureDriverSettlementSchema();
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [[a]] = await conn.query('SELECT a.*, d.full_name FROM driver_adjustments a JOIN drivers d ON d.id = a.driver_id WHERE a.id = ? AND a.tenant_id = ? FOR UPDATE', [id, tenantId]);
    if (!a) throw new SettlementError(404, 'NOT_FOUND', 'Adjustment not found');
    if (a.voided_at) throw new SettlementError(409, 'ALREADY_VOIDED', 'This adjustment was already removed');
    if (a.settlement_id) throw new SettlementError(409, 'SETTLED', `This adjustment is in closing DS-${a.settlement_id}: undo the closing first`);
    const [[paidBack]] = await conn.query('SELECT MAX(settlement_id) AS sid FROM driver_advance_repayments WHERE advance_id = ?', [a.id]);
    if (paidBack?.sid) throw new SettlementError(409, 'REPAYING', `Part of this advance was paid back in closing DS-${paidBack.sid}: undo that closing first`);
    await conn.query('UPDATE driver_adjustments SET voided_at = NOW(), voided_by = ?, void_reason = ? WHERE id = ?', [userId, reason ? String(reason).slice(0, 255) : null, a.id]);
    if (a.kind === 'advance') {
      const [[wallet]] = await conn.query('SELECT id, balance FROM wallets WHERE tenant_id = ? FOR UPDATE', [tenantId]);
      if (wallet) {
        const before = round2(wallet.balance);
        const amt = round2(a.amount);
        await conn.query(
          `INSERT INTO wallet_transactions (wallet_id, tenant_id, type, amount, balance_before, balance_after, reference, description, created_by)
           VALUES (?, ?, 'driver_advance_void', ?, ?, ?, ?, ?, ?)`,
          [wallet.id, tenantId, amt, before, round2(before + amt), `DADV-${a.id}`, `Advance to ${a.full_name} removed`, userId]
        );
        await conn.query('UPDATE wallets SET balance = ? WHERE id = ?', [round2(before + amt), wallet.id]);
      }
    }
    await conn.commit();
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
  return { id: Number(id), voided: true };
}

export async function listAdjustments(tenantId, { driverId = null, open = false, limit = 100 } = {}) {
  await ensureDriverSettlementSchema();
  const lim = Math.min(500, Math.max(1, parseInt(limit, 10) || 100));
  return query(
    `SELECT a.*, u.full_name AS created_by_name,
            (SELECT COALESCE(SUM(r.amount), 0) FROM driver_advance_repayments r WHERE r.advance_id = a.id) AS repaid
     FROM driver_adjustments a LEFT JOIN users u ON u.id = a.created_by
     WHERE a.tenant_id = ?${driverId ? ' AND a.driver_id = ?' : ''}${open ? ' AND a.settlement_id IS NULL AND a.voided_at IS NULL' : ''}
     ORDER BY a.happened_on DESC, a.id DESC LIMIT ${lim}`,
    driverId ? [tenantId, driverId] : [tenantId]
  );
}

/* ── CSV of a closing's statement ── */
const BOM = String.fromCharCode(0xfeff); // Excel reads the file as UTF-8 only with it
const csvCell = (v) => {
  if (v == null) return '';
  let s = String(v);
  if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`; // never let a spreadsheet run a cell as a formula (numbers stay numbers)
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
export function closingCsv(c) {
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: c.timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const at = (v) => (v ? fmt.format(new Date(v)).replace(', ', ' ') : '');
  const lines = [['closing', 'driver', 'line', 'order_number', 'description', 'date', 'amount_driver_owes'].join(',')];
  for (const l of c.lines) lines.push([c.number, c.driver.full_name, l.kind, l.order_number, l.description, at(l.happened_at), l.amount.toFixed(2)].map(csvCell).join(','));
  for (const [k, v] of [['net_due', c.net_due], ['amount_received', c.amount_received], ['carried_forward', c.carried_forward]]) {
    lines.push([c.number, c.driver.full_name, k, '', '', at(c.created_at), v.toFixed(2)].map(csvCell).join(','));
  }
  const name = String(c.driver.full_name || '').replace(/[^A-Za-z0-9 _-]+/g, '').trim().replace(/\s+/g, '-') || `driver-${c.driver.id}`;
  return { name: `closing-${c.number}-${name}.csv`, content: BOM + lines.join('\r\n') + '\r\n' };
}
