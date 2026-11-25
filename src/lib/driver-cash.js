/**
 * Cashflow › Driver cash (release 2.1b, Figma C2 184:300; CASHFLOW.md F5, F6, decisions D16 and D21).
 *
 *   driversCash      every driver holding cash: the cash held (the cash taken at the door, lib/cod-cash.js) and its
 *                    orders, the oldest cash in days (company calendar), the share of the company's cash limit
 *                    (lib/cash-limit.js), the last hand in; and the numbers on top: with drivers, over the limit,
 *                    oldest cash, handed in today
 *   collectPreview   one driver's cash, order by order: planned (cod_amount) and taken, each short at the door with
 *                    the driver's note from the delivery
 *   collectCash      Collect cash (F5): the orders handed in through the one settle path (lib/cod-settlement.js, so
 *                    the cash box, the wallet and Reports agree), the cash counted at the desk, the hub and who received
 *                    it; a short at the door, or at the handover, comes off the driver's pay at the next closing as a
 *                    deduction (D16) unless it is waived; the driver gets the receipt in the app
 *
 * Merchant cases (release 1.8f-f, R23, M4, M5): an order whose short a missing cash case credit decided is listed in
 * case_decided and its short is never charged here (the case charged the driver, or chose not to); an order a case paid
 * as a lost parcel is left out of the hand in (left_out). A door short is written under the order's row lock, after the
 * case checks, in one transaction, and names its order.
 *
 * How the customer paid at the door (Velora, Nov 19 2026: "Driver Cash to add Payment method next to taken, and total per
 * payment method"): orders.cod_paid_by = cash (empty), card, payment_link or bank_transfer, set in Collect cash. Only the
 * cash is counted at the desk and goes into the hub's cash (the hand in's amount); the other orders are settled with it.
 * A short at the handover is the cash taken less the cash counted.
 */
import pool, { query } from './database.js';
import { codCashSql } from './cod-cash.js';
import { cashLimitOf, HELD_SQL, CASH_PAID_SQL } from './cash-limit.js';
import { ensureCodSettlementsTable, settleDriverCod, CodSettleError, caseCreditPaidError } from './cod-settlement.js';
import { addAdjustment, ensureDriverSettlementSchema, openItems, closeDriver } from './driver-settlements.js';
import { payCycleOf } from './driver-pay.js';
import { caseLinksReady } from './merchant-case-schema.js';
import { liveCaseCredits, lostCreditOrders, chargedForOrder } from './case-money.js';
import { createInAppNotification } from './notify.js';
import { setMoveHub } from './cash-box.js';
import { localDate, localMidnight, dayKey, zoneOr } from './report-period.js';

const round2 = (v) => Math.round((parseFloat(v) || 0) * 100) / 100;
const num = (v) => Number(v) || 0;
export const DOOR_METHODS = ['cash', 'card', 'payment_link', 'bank_transfer'];
let paidByReady = null;
/** orders.cod_paid_by, made on first use */
export function ensurePaidByColumn() {
  if (!paidByReady) {
    paidByReady = (async () => {
      const [c] = await query("SELECT 1 AS ok FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'orders' AND COLUMN_NAME = 'cod_paid_by'");
      if (!c) await query('ALTER TABLE orders ADD COLUMN cod_paid_by VARCHAR(16) NULL DEFAULT NULL');
    })().catch((err) => { paidByReady = null; throw err; });
  }
  return paidByReady;
}
let proofReady = null;
/**
 * orders.cod_paid_proof_url: the photo the driver took of a bank transfer (or a card receipt) at the door, from the
 * driver app's delivery (2.0.3). The file itself is a delivery_photos row of type 'payment_proof'. Made at start, and on
 * first use if that failed
 */
export function ensurePaidProofColumn() {
  if (!proofReady) {
    proofReady = (async () => {
      const [c] = await query("SELECT 1 AS ok FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'orders' AND COLUMN_NAME = 'cod_paid_proof_url'");
      if (!c) await query('ALTER TABLE orders ADD COLUMN cod_paid_proof_url VARCHAR(255) NULL DEFAULT NULL');
    })().catch((err) => { proofReady = null; throw err; });
  }
  return proofReady;
}
const methodOf = (v) => (DOOR_METHODS.includes(v) ? v : 'cash');
/** Totals of what was taken, per way of paying (the methods with an amount) */
const byMethod = (orders) => {
  const out = {};
  for (const o of orders) out[o.paid_by] = round2((out[o.paid_by] || 0) + o.taken);
  return out;
};
export { CodSettleError as DriverCashError };

async function companyOf(tenantId) {
  const [t] = await query('SELECT currency, timezone FROM tenants WHERE id = ?', [tenantId]);
  return { currency: t?.currency || '', tz: zoneOr(t?.timezone) };
}

/** Whole days between two instants on the company's calendar (0 = the same day) */
function daysBetween(tz, fromMs, toMs) {
  const a = localDate(tz, fromMs), b = localDate(tz, toMs);
  return Math.max(0, Math.round((Date.UTC(b.y, b.m, b.d) - Date.UTC(a.y, a.m, a.d)) / 86400000));
}

/** Every driver holding cash, the most first, and the numbers on top of the tab */
export async function driversCash(tenantId, { nowMs = Date.now() } = {}) {
  await ensureCodSettlementsTable();
  await ensurePaidByColumn();
  const { currency, tz } = await companyOf(tenantId);
  const today = localDate(tz, nowMs);
  const todayStart = Math.floor(localMidnight(tz, today.y, today.m, today.d) / 1000);
  const [held, last, [handed], limit] = await Promise.all([
    // amount: the cash held (an order paid by card or bank transfer at the door is no cash, cash-limit.js CASH_PAID_SQL);
    // other_way: those orders, still waiting for the hand in where the office confirms them
    query(
      `SELECT o.driver_id, COUNT(*) AS orders,
              COALESCE(SUM(CASE WHEN ${CASH_PAID_SQL('o')} THEN ${codCashSql('o')} ELSE 0 END), 0) AS amount,
              COALESCE(SUM(CASE WHEN ${CASH_PAID_SQL('o')} THEN 0 ELSE ${codCashSql('o')} END), 0) AS other_way,
              UNIX_TIMESTAMP(MIN(o.delivered_at)) AS oldest,
              d.full_name, d.phone, z.name AS zone
       FROM orders o JOIN drivers d ON d.id = o.driver_id AND d.tenant_id = o.tenant_id LEFT JOIN zones z ON z.id = d.zone_id
       WHERE o.tenant_id = ? AND ${HELD_SQL('o')} AND o.driver_id IS NOT NULL
       GROUP BY o.driver_id, d.full_name, d.phone, z.name`, [tenantId]),
    query(`SELECT driver_id, MAX(settled_at) AS at FROM cod_settlements WHERE tenant_id = ? AND status IN ('completed', 'approved') GROUP BY driver_id`, [tenantId]),
    query(`SELECT COALESCE(SUM(amount), 0) AS amount, COUNT(*) AS n FROM cod_settlements
           WHERE tenant_id = ? AND status IN ('completed', 'approved') AND UNIX_TIMESTAMP(settled_at) >= ?`, [tenantId, todayStart]),
    cashLimitOf(tenantId),
  ]);
  const lastBy = new Map(last.map(l => [l.driver_id, l.at]));
  const rows = held.map((h) => {
    const amount = round2(h.amount);
    return {
      driver_id: h.driver_id, name: h.full_name || null, phone: h.phone || null, zone: h.zone || null,
      held: amount, other_way: round2(h.other_way), orders: num(h.orders),
      oldest_days: h.oldest ? daysBetween(tz, num(h.oldest) * 1000, nowMs) : null,
      limit, pct: limit ? Math.round((amount / limit) * 100) : null, over: !!limit && amount > limit,
      last_handed_in_at: lastBy.get(h.driver_id) || null,
    };
  }).sort((a, b) => b.held - a.held);
  return {
    currency, timezone: tz, limit,
    summary: {
      with_drivers: round2(rows.reduce((s, r) => s + r.held, 0)), drivers: rows.length,
      paid_other_way: round2(rows.reduce((s, r) => s + r.other_way, 0)),
      over_limit: rows.filter(r => r.over).length,
      oldest_days: rows.reduce((m, r) => (r.oldest_days != null && (m == null || r.oldest_days > m) ? r.oldest_days : m), null),
      handed_in_today: round2(handed?.amount), handed_in_today_count: num(handed?.n),
    },
    rows,
  };
}

/** The driver's note from the delivery, without the words the app adds ("Delivered by driver.", "Cash collected x of y.") */
const reasonOf = (note) => String(note || '').replace(/Delivered by driver\.?/i, '').replace(/Cash collected [\d.,]+ of [\d.,]+\.?/i, '')
  .replace(/Paid (by|with) (card|payment link|bank transfer)( at the door)?\.?/i, '').replace(/\s+/g, ' ').trim() || null;

/** One driver's cash, order by order, planned and taken, with each short at the door */
export async function collectPreview(tenantId, driverId) {
  const [d] = await query(
    `SELECT d.id, d.full_name, d.phone, d.user_id, z.name AS zone FROM drivers d LEFT JOIN zones z ON z.id = d.zone_id
     WHERE d.id = ? AND d.tenant_id = ?`, [driverId, tenantId]);
  if (!d) throw new CodSettleError(404, 'NOT_FOUND', 'Driver not found');
  await ensurePaidByColumn();
  // proof_url: the photo of the transfer or card receipt the driver took at the door (driver app 2.0.3), for the desk to check
  const proof = await ensurePaidProofColumn().then(() => true).catch(() => false);
  let orders = await query(
    `SELECT o.id, o.order_number, o.recipient_area AS area, o.cod_amount AS planned, ${codCashSql('o')} AS taken, o.delivered_at, o.cod_paid_by,
            ${proof ? 'o.cod_paid_proof_url' : 'NULL'} AS proof_url
     FROM orders o WHERE o.tenant_id = ? AND o.driver_id = ? AND ${HELD_SQL('o')} ORDER BY o.delivered_at DESC, o.id DESC`, [tenantId, driverId]);
  // Merchant cases (release 1.8f-f, R23): a live lost parcel credit leaves the order out (left_out); a live missing cash
  // credit decides its short (case_decided). Nothing is read from the case tables until they are ready
  const leftOut = [];
  const caseDecided = [];
  if (orders.length && (await caseLinksReady())) {
    const ids = orders.map(o => o.id);
    const [lost, credits] = await Promise.all([lostCreditOrders(tenantId, ids), liveCaseCredits(tenantId, ids)]);
    for (const o of orders) {
      const l = lost.get(Number(o.id));
      if (l) { leftOut.push({ order_id: o.id, order_number: o.order_number, case_id: l.case_id, case_number: l.case_number }); continue; }
      const c = (credits.get(Number(o.id)) || []).find(x => x.case_kind === 'missing_cash');
      if (c) caseDecided.push({ order_id: o.id, order_number: o.order_number, case_id: c.case_id, case_number: c.case_number, charged: false });
    }
    if (leftOut.length) {
      const out = new Set(leftOut.map(x => x.order_id));
      orders = orders.filter(o => !out.has(o.id));
    }
    await Promise.all(caseDecided.map(async (x) => {
      x.charged = !!(await chargedForOrder(tenantId, { orderId: x.order_id, orderNumber: x.order_number, driverId: d.id }));
    }));
  }
  const decided = new Set(caseDecided.map(x => x.order_id));
  // What the driver earns on these orders (owner, Nov 21 2026: "the driver's commission isn't deducted"). The cash
  // handed in is the customers' money in full: the commission is paid in Cashflow › Driver pay, so it is shown here
  // with where it is paid, never taken off the count.
  const commission = await openCommission(tenantId, driverId, orders.map(o => o.id));
  const shortIds = orders.filter(o => round2(o.taken) < round2(o.planned) - 0.004).map(o => o.id);
  const notes = shortIds.length ? await query(
    `SELECT l.order_id, l.note FROM order_status_logs l
     JOIN (SELECT order_id, MAX(id) AS id FROM order_status_logs WHERE order_id IN (?) AND status = 'delivered' GROUP BY order_id) m ON m.id = l.id`, [shortIds]) : [];
  const noteBy = new Map(notes.map(n => [n.order_id, reasonOf(n.note)]));
  const list = orders.map((o) => {
    const planned = round2(o.planned), taken = round2(o.taken);
    const short = Math.max(0, round2(planned - taken));
    return { id: o.id, order_number: o.order_number, area: o.area || null, planned, taken, delivered_at: o.delivered_at,
      short, reason: short > 0 ? (noteBy.get(o.id) || null) : null, paid_by: methodOf(o.cod_paid_by), proof_url: o.proof_url || null };
  });
  // What the driver keeps now, when the company settles pay at the hand in (owner, Nov 21 2026)
  const cashTaken = round2(list.filter(o => o.paid_by === 'cash').reduce((s, o) => s + o.taken, 0));
  const settle = await handoverPay(tenantId, driverId, cashTaken);
  return {
    driver: { id: d.id, name: d.full_name, phone: d.phone || null, zone: d.zone || null },
    orders: list,
    planned_total: round2(list.reduce((s, o) => s + o.planned, 0)),
    taken_total: round2(list.reduce((s, o) => s + o.taken, 0)),
    by_method: byMethod(list),
    settle,
    // a short a case decided is not offered (it is handled in the case)
    shorts: list.filter(o => o.short > 0 && !decided.has(o.id)).map(o => ({ order_id: o.id, order_number: o.order_number, amount: o.short, reason: o.reason })),
    case_decided: caseDecided,
    left_out: leftOut,
    commission,
  };
}

/**
 * Pay settled at the hand in (Settings › Cashflow rules, driver_pay_cycle = on_handover; owner, Nov 21 2026:
 * "weekly or daily or deducted at the hand in"). The driver keeps what the company owes him out of the cash he is
 * handing in, so the desk counts `expected` = the cash taken less his pay, and the books still show the cash in
 * whole and the pay out: the closing is a normal one paid in cash from the same hub, no second money path.
 *
 * `pay_now` is everything open for him right now (earnings, bonuses, expenses he paid, credits, less fines, shorts
 * and advances), not only the commission on these orders. Nothing is settled when the balance runs the other way
 * (he owes the company): that stays for an admin in Driver pay.
 * On every other cycle this returns the cycle alone and the hand in is untouched.
 */
async function handoverPay(tenantId, driverId, cashTaken) {
  let cycle = 'weekly';
  try { cycle = await payCycleOf(tenantId); } catch (e) { console.error('[DriverCash] pay cycle:', e.message); }
  if (cycle !== 'on_handover') return { cycle, pay_now: 0, expected: round2(cashTaken) };
  try {
    const items = await openItems(null, tenantId, driverId, HANDOVER_SCOPE);
    const pay = round2(Math.max(0, -items.net));
    return { cycle, pay_now: pay, expected: round2(Math.max(0, cashTaken - pay)), carries: round2(Math.max(0, pay - cashTaken)) };
  } catch (e) {
    console.error('[DriverCash] pay at the hand in:', e.message); // never stops the hand in
    return { cycle, pay_now: 0, expected: round2(cashTaken), failed: true };
  }
}
/** Everything open now, with no date bound and without the cash he still holds (that is this hand in's own job) */
const HANDOVER_SCOPE = { until: null, untilDay: null, withCash: false, withEarlier: false };

/**
 * The pay the driver has earned on these orders and not been paid yet (earnings not in a closing): the total, how many
 * orders it covers, and whether anything is still open at all. The hand in never touches it; Driver pay settles it.
 */
async function openCommission(tenantId, driverId, orderIds) {
  const empty = { total: 0, orders: 0, open_total: 0 };
  if (!orderIds.length) return empty;
  try {
    const [onThese] = await query(
      `SELECT COUNT(DISTINCT de.order_id) AS n, COALESCE(SUM(de.net_amount), 0) AS total FROM driver_earnings de
       WHERE de.tenant_id = ? AND de.driver_id = ? AND de.status = 'pending' AND de.settlement_id IS NULL
         AND de.order_id IN (?) AND COALESCE(de.earning_type, 'delivery') <> 'penalty'`,
      [tenantId, driverId, orderIds]
    );
    const [open] = await query(
      `SELECT COALESCE(SUM(CASE WHEN COALESCE(earning_type, 'delivery') = 'penalty' THEN -ABS(net_amount) ELSE net_amount END), 0) AS total
       FROM driver_earnings WHERE tenant_id = ? AND driver_id = ? AND status = 'pending' AND settlement_id IS NULL`,
      [tenantId, driverId]
    );
    return { total: round2(onThese?.total), orders: Number(onThese?.n) || 0, open_total: round2(open?.total) };
  } catch (e) {
    console.error('[DriverCash] commission:', e.message); // never stops the hand in
    return empty;
  }
}

/**
 * The door shorts Collect cash charges (D16), in one transaction (release 1.8f-f, M4): the orders' rows are locked first,
 * then, with that lock held and no plain read before it, each is checked against the cases (a live missing cash credit
 * decided it) and against an earlier charge for the same order (never twice); the rest are written as deductions naming
 * their order. Returns the charged lines.
 */
async function chargeDoorShorts({ tenantId, driverId, userId, reference, orders }) {
  await ensureDriverSettlementSchema(); // before the transaction (no DDL inside it, M11)
  const conn = await pool.getConnection();
  const charged = [];
  try {
    await conn.beginTransaction();
    const ids = orders.map(o => o.id);
    await conn.query('SELECT id FROM orders WHERE tenant_id = ? AND id IN (?) ORDER BY id FOR UPDATE', [tenantId, ids]);
    const credits = await liveCaseCredits(tenantId, ids, { conn });
    for (const o of orders) {
      if ((credits.get(Number(o.id)) || []).some(c => c.case_kind === 'missing_cash')) continue; // a case decided this short
      if (await chargedForOrder(tenantId, { orderId: o.id, orderNumber: o.order_number, driverId }, { conn })) continue; // charged already
      await addAdjustment({ conn, tenantId, userId, driverId, kind: 'deduction', amount: o.short, orderId: o.id,
        notes: `Short at the door on ${o.order_number}${o.reason ? `: ${o.reason}` : ''} (${reference})` });
      charged.push({ kind: 'door', order_number: o.order_number, amount: o.short });
    }
    await conn.commit();
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
  return charged;
}

/**
 * Collect cash (F5): records the hand in of the driver's orders (all of them, or the ones given), with the cash counted.
 *   counted            the cash counted at the desk (required, more than 0)
 *   chargeShorts       the orders whose short at the door comes off the driver's pay (D16); the others are waived
 *   chargeHandover     a count below the cash taken: the difference comes off the driver's pay too
 *   warehouseId        the hub that received it (optional; one of the company's)
 */
export async function collectCash({ tenantId, driverId, orderIds = null, counted, chargeShorts = [], chargeHandover = true, warehouseId = null, userId = null, paidBy = null, settlePay = null }) {
  const preview = await collectPreview(tenantId, driverId);
  const wanted = Array.isArray(orderIds) && orderIds.length ? new Set(orderIds.map(Number)) : null;
  // An order a case paid as a lost parcel can't be handed in (release 1.8f-f, R23)
  const named = wanted ? preview.left_out.filter(x => wanted.has(Number(x.order_id))) : [];
  if (named.length) throw caseCreditPaidError(named.map(x => ({ order_id: x.order_id, order_number: x.order_number, case_number: x.case_number })));
  const orders = wanted ? preview.orders.filter(o => wanted.has(o.id)) : preview.orders;
  if (!orders.length) throw new CodSettleError(400, 'NOTHING_TO_SETTLE', 'This driver has no cash to hand in');
  if (wanted && orders.length !== wanted.size) throw new CodSettleError(409, 'CHANGED', 'Some of these orders were handed in already. Open the driver again.');
  // How each order was paid at the door (paidBy: { orderId: method }; an unknown method is refused, a missing one keeps what it was)
  const sent = paidBy && typeof paidBy === 'object' ? paidBy : {};
  for (const [id, m] of Object.entries(sent)) {
    if (!DOOR_METHODS.includes(m)) throw new CodSettleError(400, 'BAD_METHOD', `Unknown way of paying for order ${id}`);
  }
  for (const o of orders) if (sent[o.id] || sent[String(o.id)]) o.paid_by = sent[o.id] || sent[String(o.id)];
  const cashTaken = round2(orders.filter(o => o.paid_by === 'cash').reduce((s, o) => s + o.taken, 0));
  // Pay settled at the hand in: the desk counts the cash less what the company owes the driver, so `expected` is
  // what should be on the desk and the count is measured against that, not against the whole cash (owner, Nov 21 2026)
  const settle = await handoverPay(tenantId, driverId, cashTaken);
  const payNow = settlePay === false ? 0 : round2(settle.pay_now);
  const expected = round2(Math.max(0, cashTaken - payNow));
  const count = Number(String(counted ?? '').replace(',', '.').trim());
  // Only the cash is counted: nothing to count when every order was paid another way, or when his pay takes it all
  if (!Number.isFinite(count) || count < 0 || (count === 0 && expected > 0)) throw new CodSettleError(400, 'COUNT_NEEDED', 'Type the cash counted at the desk');
  if (count > 10000000) throw new CodSettleError(400, 'BAD_AMOUNT', 'The amount is too large');
  // The cash box takes the cash in whole; the closing below takes the driver's pay back out of the same hub
  const amount = round2(count + payNow);
  const taken = round2(orders.reduce((s, o) => s + o.taken, 0));
  const planned = round2(orders.reduce((s, o) => s + o.planned, 0));
  let hub = null;
  if (warehouseId) {
    const [w] = await query('SELECT id, name FROM warehouses WHERE id = ? AND tenant_id = ?', [warehouseId, tenantId]).catch(() => []);
    hub = w || null;
  }
  const [me] = userId ? await query('SELECT full_name FROM users WHERE id = ?', [userId]) : [];
  const methods = byMethod(orders);
  const others = Object.entries(methods).filter(([m]) => m !== 'cash').map(([m, v]) => `${m.replace('_', ' ')} ${v.toFixed(2)}`);
  const notes = [hub ? `Received at ${hub.name}` : 'Received', me?.full_name ? `by ${me.full_name}` : '', `counted ${amount.toFixed(2)} of ${cashTaken.toFixed(2)} cash taken`,
    others.length ? `(paid another way: ${others.join(', ')})` : ''].filter(Boolean).join(' ');

  // Saved before the hand in, so the orders say how they were paid whatever happens next
  for (const m of DOOR_METHODS) {
    const ids = orders.filter(o => o.paid_by === m).map(o => o.id);
    if (ids.length) await query(`UPDATE orders SET cod_paid_by = ? WHERE tenant_id = ? AND id IN (${ids.map(() => '?').join(',')})`, [m === 'cash' ? null : m, tenantId, ...ids]);
  }
  const done = await settleDriverCod({ tenantId, driverId, orderIds: orders.map(o => o.id), amount, notes, userId, onlyCollected: true, amountExact: true });
  const reference = `CODSET-${done.settlementId}`;
  await setMoveHub(tenantId, 'cod_settlements', done.settlementId, hub?.id || null); // its hub's cash (release 2.1c, D93)

  // D16: a short comes off the driver's pay at the next closing, unless waived. A short a case decided is never charged
  // here, even when sent (release 1.8f-f, R23)
  const charge = new Set((Array.isArray(chargeShorts) ? chargeShorts : []).map(Number));
  const decided = new Set(preview.case_decided.map(x => Number(x.order_id)));
  const toCharge = orders.filter(o => o.short > 0 && charge.has(o.id) && !decided.has(o.id));
  const charged = [];
  const notCharged = [];
  if (toCharge.length && (await caseLinksReady())) {
    // Review Nov 13: the hand in is saved already, so a lock wait here (a payout or a case holding one of these orders)
    // must not lose the shorts: up to 3 tries, then the order numbers come back in not_charged and the handover short
    // below is still written
    for (let n = 1; n <= 3; n++) {
      try { charged.push(...await chargeDoorShorts({ tenantId, driverId, userId, reference, orders: toCharge })); break; } catch (e) {
        const lock = ['ER_LOCK_DEADLOCK', 'ER_LOCK_WAIT_TIMEOUT'].includes(e?.code) || e?.code === 'LOCKED';
        if (lock && n < 3) { await new Promise(res => setTimeout(res, 300 * n)); continue; }
        console.error(`[Driver cash] door shorts not charged (${reference}):`, e?.message || e);
        notCharged.push(...toCharge.map(o => ({ order_number: o.order_number, amount: o.short })));
        break;
      }
    }
  } else {
    for (const o of toCharge) {
      await addAdjustment({ tenantId, userId, driverId, kind: 'deduction', amount: o.short, orderId: o.id,
        notes: `Short at the door on ${o.order_number}${o.reason ? `: ${o.reason}` : ''} (${reference})` });
      charged.push({ kind: 'door', order_number: o.order_number, amount: o.short });
    }
  }
  const handoverShort = Math.max(0, round2(expected - round2(count)));
  if (handoverShort > 0 && chargeHandover) {
    await addAdjustment({ tenantId, userId, driverId, kind: 'deduction', amount: handoverShort, notes: `Short at the handover (${reference})` });
    charged.push({ kind: 'handover', amount: handoverShort });
  }

  // The pay the driver kept, settled as a normal closing paid in cash from this hub (driver_pay_cycle = on_handover).
  // It runs last, so this hand in's own shorts and fines are already in it, and it never stops a hand in that is
  // saved: if it fails the pay simply stays open for Driver pay, and the receipt says so.
  let closing = null;
  if (payNow > 0.004) {
    try {
      closing = await closeDriver({ tenantId, driverId, userId, method: 'cash', reference,
        notes: `Pay settled while handing in cash (${reference})`, week: { from: null, to: null, until: null, takeCash: false, withEarlier: false } });
      await setMoveHub(tenantId, 'driver_settlements', closing.id, hub?.id || null);
    } catch (err) {
      console.error(`[Driver cash] pay not settled at the hand in (${reference}):`, err?.message || err);
      closing = { failed: true };
    }
  }

  // The driver's receipt in the app
  try {
    const [d] = await query('SELECT user_id FROM drivers WHERE id = ? AND tenant_id = ?', [driverId, tenantId]);
    const { currency } = await companyOf(tenantId);
    if (d?.user_id) {
      await createInAppNotification({ tenantId, userId: d.user_id, type: 'success', icon: '💵', title: 'Cash handed in',
        body: `${currency} ${round2(count).toFixed(2)} received for ${orders.length} order${orders.length === 1 ? '' : 's'} (${orders.map(o => o.order_number).join(', ')})`
          + (payNow > 0.004 ? ` after your pay of ${currency} ${payNow.toFixed(2)}` : '')
          + `${hub ? ` at ${hub.name}` : ''}${me?.full_name ? `, by ${me.full_name}` : ''}. Receipt ${reference}.` });
    }
  } catch (err) { console.error('[Driver cash] receipt in the app:', err.message); }

  return {
    settlement_id: done.settlementId, reference, at: new Date().toISOString(),
    driver: preview.driver, hub: hub ? { id: hub.id, name: hub.name } : null, received_by: me?.full_name || null,
    orders: orders.map(o => ({ id: o.id, order_number: o.order_number, area: o.area, planned: o.planned, taken: o.taken, paid_by: o.paid_by })),
    planned_total: planned, taken_total: taken, cash_taken: cashTaken, by_method: methods, counted: round2(count), difference: round2(round2(count) - expected), charged,
    // What the driver kept, and the closing that paid it (driver_pay_cycle = on_handover)
    ...(payNow > 0.004 ? { pay_now: payNow, expected, closing: closing?.failed ? { failed: true } : { id: closing?.id || null, number: closing?.id ? `DS-${closing.id}` : null } } : {}),
    ...(notCharged.length ? { not_charged: notCharged } : {}),
  };
}
