/**
 * case-money.js: the reads money code shares with merchant Cases (release 1.8f-f, DESIGN-f R3, CONTRACT 1.1).
 *
 *   caseNames          a case's number, kind, order and day, to name a case credit "Case 12: Missing cash on TRS-4688"
 *   liveCaseCredits    the case credits (merchant_adjustments kind 'case', not voided) on some orders, paid out or not
 *   lostCreditOrders   the orders a lost parcel credit paid for: their cash stays out of every hand in (R23, S12)
 *   chargedForOrder    a live driver deduction that already charges an order (a case charge, or an older door short
 *                      matched by its note), so a driver is never charged twice (M4)
 *
 * Every read keys on tenant_id. opts = { conn = null, lock = false }: with conn the query runs inside the caller's open
 * transaction (nothing here begins, commits, rolls back or releases). lock true ends the one read of
 * merchant_adjustments or driver_adjustments with LOCK IN SHARE MODE and never joins another table: use it where the
 * transaction may already hold an older read view. merchant_cases is read plainly (a case's number, kind and order
 * never change); a case the transaction's read view can't see yet is read again through the pool.
 * While caseLinksReady() is false every function answers empty, runs no query and never throws. Once it is true a
 * database error goes to the caller as it is: money code must not guess.
 * Imports database.js and merchant-case-schema.js only, so no money file makes a cycle through here.
 */
import { query } from './database.js';
import { caseLinksReady } from './merchant-case-schema.js';

const round2 = (v) => Math.round((parseFloat(v) || 0) * 100) / 100;
const runner = (conn) => (conn ? async (sql, params = []) => (await conn.query(sql, params))[0] : query);
const idList = (list) => [...new Set(Array.from(list || []).map(Number).filter(n => Number.isInteger(n) && n > 0))];
const dayOf = (v) => (v ? String(v).slice(0, 10) : null);
const BACKSLASH = String.fromCharCode(92);
// A value inside a LIKE pattern: \ % and _ match themselves only
const likeSafe = (v) => Array.from(String(v ?? '')).map(ch => (ch === BACKSLASH || ch === '%' || ch === '_' ? BACKSLASH + ch : ch)).join('');

const optsOf = (opts) => ({ conn: opts?.conn || null, lock: !!opts?.lock });

/**
 * Map<case id, { id, number, kind, order_id, order_number, about, happened_on 'YYYY-MM-DD' | null }>. Ids of another
 * company are left out.
 */
export async function caseNames(tenantId, caseIds, opts = {}) {
  const out = new Map();
  if (!(await caseLinksReady())) return out;
  const ids = idList(caseIds);
  if (!ids.length) return out;
  const { conn } = optsOf(opts);
  const sql = `SELECT id, number, kind, order_id, order_number, about, happened_on FROM merchant_cases
               WHERE tenant_id = ? AND id IN (?)`;
  const put = (rows) => {
    for (const r of rows) {
      out.set(Number(r.id), {
        id: Number(r.id), number: Number(r.number), kind: r.kind,
        order_id: r.order_id == null ? null : Number(r.order_id), order_number: r.order_number || null,
        about: r.about || null, happened_on: dayOf(r.happened_on),
      });
    }
  };
  put(await runner(conn)(sql, [tenantId, ids]));
  // A transaction's read view may be older than the case (closings read before their locks): the case row is
  // committed, never changed, so the pool reads it
  const missing = ids.filter(id => !out.has(id));
  if (conn && missing.length) put(await query(sql, [tenantId, missing]));
  return out;
}

/**
 * The live case credits on these orders, paid out or not, oldest first:
 * Map<order id, Array<{ adjustment_id, case_id, case_number, case_kind, amount (> 0), payout_id (number | null) }>>.
 * Orders with none are absent.
 */
export async function liveCaseCredits(tenantId, orderIds, opts = {}) {
  const out = new Map();
  if (!(await caseLinksReady())) return out;
  const ids = idList(orderIds);
  if (!ids.length) return out;
  const { conn, lock } = optsOf(opts);
  const rows = await runner(conn)(
    `SELECT id, order_id, case_id, amount, payout_id FROM merchant_adjustments
     WHERE tenant_id = ? AND kind = 'case' AND voided_at IS NULL AND order_id IN (?)
     ORDER BY happened_at, id${conn && lock ? ' LOCK IN SHARE MODE' : ''}`,
    [tenantId, ids]
  );
  if (!rows.length) return out;
  const names = await caseNames(tenantId, rows.map(r => r.case_id), { conn });
  for (const r of rows) {
    const orderId = Number(r.order_id);
    const name = r.case_id != null ? names.get(Number(r.case_id)) : null;
    if (!out.has(orderId)) out.set(orderId, []);
    out.get(orderId).push({
      adjustment_id: Number(r.id),
      case_id: r.case_id == null ? null : Number(r.case_id),
      case_number: name ? name.number : null,
      case_kind: name ? name.kind : null,
      amount: round2(r.amount),
      payout_id: r.payout_id == null ? null : Number(r.payout_id),
    });
  }
  return out;
}

/**
 * Orders holding a live credit whose case kind is 'lost' (R23, S12; missing cash and damaged credits never block cash):
 * Map<order id, { order_id, order_number, case_id, case_number }>.
 */
export async function lostCreditOrders(tenantId, orderIds, opts = {}) {
  const out = new Map();
  if (!(await caseLinksReady())) return out;
  const credits = await liveCaseCredits(tenantId, orderIds, opts);
  if (!credits.size) return out;
  const lostCases = [];
  for (const [orderId, list] of credits) {
    const lost = list.find(c => c.case_kind === 'lost');
    if (lost) lostCases.push([orderId, lost]);
  }
  if (!lostCases.length) return out;
  const names = await caseNames(tenantId, lostCases.map(([, c]) => c.case_id), { conn: optsOf(opts).conn });
  for (const [orderId, c] of lostCases) {
    out.set(orderId, {
      order_id: orderId,
      order_number: names.get(c.case_id)?.order_number || null,
      case_id: c.case_id,
      case_number: c.case_number,
    });
  }
  return out;
}

/**
 * A live deduction (settled or not) that already charges this order, else null:
 *   1. a driver_adjustments row with order_id = orderId (case charges, and door shorts written since 1.8f-f), newest
 *      first; else
 *   2. the driver's row with no order_id whose notes are collectCash's "Short at the door on <n>: ..." or
 *      "Short at the door on <n> (...)" (lib/driver-cash.js), so TRS-469 never matches TRS-4692.
 * opts.purpose says which charges count (review Nov 13: a goods charge must never stand for a cash charge, or the other
 * way round): 'cash' (default) = door shorts and missing cash case charges; 'goods' = damaged or lost case charges only
 * (no door short fallback).
 * -> null | { adjustment_id, amount, on 'YYYY-MM-DD', where: 'case' | 'door_short', case_id, settlement_id }
 */
export async function chargedForOrder(tenantId, { orderId, orderNumber, driverId } = {}, opts = {}) {
  if (!(await caseLinksReady())) return null;
  const { conn, lock } = optsOf(opts);
  const goods = opts?.purpose === 'goods';
  const q = runner(conn);
  const share = conn && lock ? ' LOCK IN SHARE MODE' : '';
  const shape = (r) => (r ? {
    adjustment_id: Number(r.id),
    amount: round2(r.amount),
    on: dayOf(r.happened_on),
    where: r.case_id != null ? 'case' : 'door_short',
    case_id: r.case_id == null ? null : Number(r.case_id),
    settlement_id: r.settlement_id == null ? null : Number(r.settlement_id),
  } : null);
  const id = Number(orderId);
  if (Number.isInteger(id) && id > 0) {
    const which = goods
      ? "da.case_id IS NOT NULL AND mc.kind IN ('damaged', 'lost')"
      : "(da.case_id IS NULL OR mc.kind = 'missing_cash')";
    const [row] = await q(
      `SELECT da.id, da.amount, da.happened_on, da.case_id, da.settlement_id FROM driver_adjustments da
       LEFT JOIN merchant_cases mc ON mc.id = da.case_id AND mc.tenant_id = da.tenant_id
       WHERE da.tenant_id = ? AND da.order_id = ? AND da.kind = 'deduction' AND da.voided_at IS NULL AND ${which}
       ORDER BY da.id DESC LIMIT 1${share}`,
      [tenantId, id]
    );
    if (row) return shape(row);
  }
  if (goods) return null; // door shorts are cash, never goods
  const driver = Number(driverId);
  const number = String(orderNumber ?? '').trim();
  if (!Number.isInteger(driver) || driver <= 0 || !number) return null;
  const safe = likeSafe(number);
  const [row] = await q(
    `SELECT id, amount, happened_on, case_id, settlement_id FROM driver_adjustments
     WHERE tenant_id = ? AND driver_id = ? AND order_id IS NULL AND kind = 'deduction' AND voided_at IS NULL
       AND (notes LIKE ? OR notes LIKE ?)
     ORDER BY id DESC LIMIT 1${share}`,
    [tenantId, driver, `Short at the door on ${safe}:%`, `Short at the door on ${safe} (%`]
  );
  return shape(row);
}
