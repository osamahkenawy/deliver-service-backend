/**
 * driver-account.js: a driver's statement of account for any dates (Velora, Nov 19 2026: "Financial statement for driver,
 * similar to the merchant statement"). As lib/merchant-statement.js: the opening balance, every dated line with the running
 * balance, the closing balance and what makes up the balance now. + = the company owes the driver.
 *
 * Lines, from the same records as the pay closings (lib/driver-settlements.js), so the numbers agree:
 *   cod        cash collected at the door on a COD order, on the delivery day                                   −
 *   handed_in  cash handed in (Driver cash › Collect, COD reconciliation), one line per hand in                 +
 *   delivery, pickup                  earned on a job                                                           +
 *   bonus, incentive, extra, tip      added to the pay                                                          +
 *   penalty    a fine                                                                                           −
 *   expense    an expense the driver paid (approved)                                                            +
 *   advance    an advance given to the driver, all of it on the day given (a repay plan only spreads it over closings) −
 *   deduction  a deduction or a short at the door                                                               −
 *   credit     a credit to the driver                                                                           +
 *   closing    a pay closing: paid to the driver (−) or received from the driver (+). A closing that took the cash the
 *              driver held settled it too, so its own hand in is not a line.
 * Left out: undone closings, hand ins, expenses and adjustments; cancelled earnings; expense claims waiting or rejected;
 * expenses the company paid; earnings paid the old way or marked paid outside the system (D117); a COD order settled
 * with no hand in on record (its two lines would cancel out).
 * Ledger amounts use the closings' own sign rules (lib/driver-settlements.js: + = the driver owes), turned around here.
 */
import { query } from './database.js';
import { ensureDriverSettlementSchema } from './driver-settlements.js';
import { statementPeriod, BOM, csvCell, csvTime } from './driver-statement.js';
import { fileStem } from './download-name.js';
import { codCashSql } from './cod-cash.js';
import { localMidnight, validTimeZone } from './report-period.js';

const round2 = (v) => Math.round((parseFloat(v) || 0) * 100) / 100;
const CUTOVER = '2026-11-02-driver-closings';
const EARNING_KINDS = ['delivery', 'pickup', 'bonus', 'incentive', 'extra', 'tip', 'penalty'];
export const KINDS = ['cod', 'handed_in', ...EARNING_KINDS, 'expense', 'advance', 'deduction', 'credit', 'closing'];
const ORDER = Object.fromEntries(KINDS.map((k, i) => [k, i]));
// The closings' sign rules (+ = the driver owes the company), as lib/driver-settlements.js
const earningOwes = (type, net) => (type === 'penalty' ? Math.abs(round2(net)) : -round2(net));
const adjustmentOwes = (kind, amount) => (kind === 'credit' ? -round2(amount) : round2(amount));

export class DriverAccountError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

async function companyOf(tenantId) {
  const [t] = await query('SELECT name, currency, timezone FROM tenants WHERE id = ?', [tenantId]);
  const tz = t?.timezone && validTimeZone(t.timezone) === t.timezone ? t.timezone : 'UTC';
  return { name: t?.name || '', currency: t?.currency || '', tz };
}

/** A company day (YYYY-MM-DD) as the epoch second of its noon there: lines dated by day sit inside it */
const noonOf = (tz, day) => {
  const [y, m, d] = String(day).slice(0, 10).split('-').map(Number);
  return Number.isFinite(y) ? Math.floor(localMidnight(tz, y, m - 1, d) / 1000) + 12 * 3600 : null;
};

/** Every line of a driver's account (oldest first) and what is open now (+ = owed to the driver) */
async function ledger(tenantId, driverId, tz) {
  await ensureDriverSettlementSchema();
  const [cod, handIns, earnings, expenses, adjustments, closings] = await Promise.all([
    query(
      `SELECT o.id, o.order_number, o.recipient_name, o.cod_collected,
              COALESCE((SELECT SUM(w.amount) FROM wallet_transactions w
                        WHERE w.tenant_id = o.tenant_id AND w.order_id = o.id AND w.type = 'cod_collected'), ${codCashSql('o')}) AS amount,
              UNIX_TIMESTAMP(COALESCE(o.delivered_at, o.updated_at)) AS ts
       FROM orders o
       WHERE o.tenant_id = ? AND o.driver_id = ? AND o.status = 'delivered' AND o.payment_method = 'cod'
         AND o.cod_amount > 0 AND o.cod_collected >= 1`,
      [tenantId, driverId]),
    query(
      `SELECT id, order_ids, notes, UNIX_TIMESTAMP(settled_at) AS ts FROM cod_settlements
       WHERE tenant_id = ? AND driver_id = ? AND COALESCE(status, 'completed') IN ('completed', 'approved')
       ORDER BY id DESC`,
      [tenantId, driverId]),
    query(
      `SELECT de.id, de.order_id, o.order_number, COALESCE(de.earning_type, 'delivery') AS earning_type, de.net_amount, de.notes,
              COALESCE(de.status, 'pending') AS status, de.settlement_id, UNIX_TIMESTAMP(de.created_at) AS ts
       FROM driver_earnings de LEFT JOIN orders o ON o.id = de.order_id
       WHERE de.tenant_id = ? AND de.driver_id = ? AND COALESCE(de.status, 'pending') <> 'cancelled'
         AND (de.settlement_id IS NOT NULL OR COALESCE(de.status, 'pending') = 'pending')`,
      [tenantId, driverId]),
    query(
      `SELECT id, category, amount, notes, settlement_id, DATE_FORMAT(spent_on, '%Y-%m-%d') AS day
       FROM driver_expenses
       WHERE tenant_id = ? AND driver_id = ? AND paid_by = 'driver' AND voided_at IS NULL AND (status IS NULL OR status = 'approved')`,
      [tenantId, driverId]),
    query(
      `SELECT a.id, a.kind, a.amount, a.method, a.notes, a.settlement_id, DATE_FORMAT(a.happened_on, '%Y-%m-%d') AS day,
              (SELECT COALESCE(SUM(r.amount), 0) FROM driver_advance_repayments r WHERE r.advance_id = a.id) AS repaid
       FROM driver_adjustments a WHERE a.tenant_id = ? AND a.driver_id = ? AND a.voided_at IS NULL`,
      [tenantId, driverId]),
    query(
      `SELECT id, amount_received, method, reference, carried_forward, cod_settlement_id,
              DATE_FORMAT(period_from, '%Y-%m-%d') AS period_from, DATE_FORMAT(period_to, '%Y-%m-%d') AS period_to, UNIX_TIMESTAMP(created_at) AS ts
       FROM driver_settlements WHERE tenant_id = ? AND driver_id = ? AND status = 'closed' ORDER BY id`,
      [tenantId, driverId]),
  ]);

  // Which hand in settled each settled COD order (the newest that names it); a closing's own hand in is the closing's
  const closingCash = new Set(closings.map(c => Number(c.cod_settlement_id)).filter(Boolean));
  const settledBy = new Map();
  const mine = new Set(cod.filter(o => Number(o.cod_collected) === 2).map(o => Number(o.id)));
  for (const h of handIns) {
    let ids = [];
    try { ids = Array.isArray(h.order_ids) ? h.order_ids : JSON.parse(h.order_ids || '[]'); } catch { ids = []; }
    for (const id of ids.map(Number)) if (mine.has(id) && !settledBy.has(id)) settledBy.set(id, h);
  }

  const lines = [];
  const add = (l) => { if (l.ts != null && Number.isFinite(Number(l.ts)) && Math.abs(l.amount) > 0.004) lines.push({ ...l, ts: Number(l.ts), amount: round2(l.amount) }); };
  const handInLines = new Map();
  let cashHeld = 0;
  for (const o of cod) {
    const amount = round2(o.amount);
    const settled = Number(o.cod_collected) === 2;
    const h = settled ? settledBy.get(Number(o.id)) : null;
    if (settled && !h) continue; // settled with no hand in on record: the two lines would cancel out
    add({ ts: o.ts, kind: 'cod', id: o.id, order_id: o.id, order_number: o.order_number, recipient_name: o.recipient_name || null, amount: -amount });
    if (!settled) { cashHeld = round2(cashHeld + amount); continue; }
    if (closingCash.has(Number(h.id))) continue; // the closing that took the cash is its line
    const g = handInLines.get(h.id) || { ts: h.ts, kind: 'handed_in', id: h.id, reference_number: `CODSET-${h.id}`, orders: 0, amount: 0 };
    g.orders += 1;
    g.amount = round2(g.amount + amount);
    handInLines.set(h.id, g);
  }
  for (const g of handInLines.values()) add(g);

  let payOpen = 0;
  for (const e of earnings) {
    const type = EARNING_KINDS.includes(e.earning_type) ? e.earning_type : 'extra';
    const amount = -earningOwes(type, e.net_amount);
    add({ ts: e.ts, kind: type, id: e.id, order_id: e.order_id || null, order_number: e.order_number || null, notes: e.notes || null, amount });
    if (!e.settlement_id && e.status === 'pending') payOpen = round2(payOpen + amount);
  }
  for (const x of expenses) {
    add({ ts: noonOf(tz, x.day), kind: 'expense', id: x.id, category: x.category || null, notes: x.notes || null, amount: round2(x.amount) });
    if (!x.settlement_id) payOpen = round2(payOpen + round2(x.amount));
  }
  let advancesLeft = 0;
  for (const a of adjustments) {
    const kind = ['advance', 'deduction', 'credit'].includes(a.kind) ? a.kind : 'deduction';
    const amount = -adjustmentOwes(kind, a.amount);
    add({ ts: noonOf(tz, a.day), kind, id: a.id, method: a.method || null, notes: a.notes || null, amount,
      short: kind === 'deduction' && /^Short at/i.test(a.notes || '') });
    if (a.settlement_id) continue;
    if (kind === 'advance') advancesLeft = round2(advancesLeft + round2(a.amount) - round2(a.repaid));
    else payOpen = round2(payOpen + amount);
  }
  for (const c of closings) {
    add({ ts: c.ts, kind: 'closing', id: c.id, reference_number: `DS-${c.id}`, method: c.method || null, reference: c.reference || null,
      period_from: c.period_from || null, period_to: c.period_to || null, amount: round2(c.amount_received) });
  }
  lines.sort((a, b) => (a.ts - b.ts) || (ORDER[a.kind] - ORDER[b.kind]) || (a.id - b.id));

  // What makes up the balance now (+ = owed to the driver): the last closing's carry, the cash still with the driver, the pay
  // not closed yet, and what is left of advances
  const last = closings[closings.length - 1];
  const carried = last ? -round2(last.carried_forward) : 0;
  const now = { carried, cash_held: -cashHeld, pay_open: payOpen, advances_left: -advancesLeft };
  now.balance = round2(now.carried + now.cash_held + now.pay_open + now.advances_left);
  return { lines, now };
}

/** The statement of one driver for a period (from / to: YYYY-MM-DD in the company's time zone, both included; default this month) */
export async function driverAccount({ tenantId, driverId, from, to, now: nowMs = Date.now() }) {
  const company = await companyOf(tenantId);
  const period = statementPeriod({ from, to }, company.tz, nowMs);
  if (period.error) throw new DriverAccountError(400, 'BAD_PERIOD', period.error);
  const [driver] = await query('SELECT id, full_name, phone, email, vehicle_type FROM drivers WHERE id = ? AND tenant_id = ?', [driverId, tenantId]);
  if (!driver) throw new DriverAccountError(404, 'NOT_FOUND', 'Driver not found');

  const { lines, now } = await ledger(tenantId, driver.id, company.tz);
  const start = period.start / 1000;
  const end = period.end / 1000;
  let balance = 0;
  for (const l of lines) if (l.ts < start) balance = round2(balance + l.amount);
  const opening = balance;
  const totals = { credit: 0, debit: 0, by_kind: Object.fromEntries(KINDS.map(k => [k, 0])) };
  const inPeriod = [];
  for (const l of lines) {
    if (l.ts < start || l.ts >= end) continue;
    balance = round2(balance + l.amount);
    if (l.amount >= 0) totals.credit = round2(totals.credit + l.amount); else totals.debit = round2(totals.debit - l.amount);
    totals.by_kind[l.kind] = round2((totals.by_kind[l.kind] || 0) + l.amount);
    const { ts, ...rest } = l;
    inPeriod.push({ ...rest, date: new Date(ts * 1000).toISOString(), balance });
  }
  return {
    company: { name: company.name },
    currency: company.currency,
    timezone: company.tz,
    driver: { id: driver.id, name: driver.full_name, phone: driver.phone || null, email: driver.email || null, vehicle_type: driver.vehicle_type || null },
    period: { from: period.from, to: period.to },
    opening_balance: opening,
    closing_balance: balance,
    totals,
    lines: inPeriod,
    // What makes up the balance now: only for a statement that runs to today or later
    balance_now: period.end > nowMs ? now : null,
    generated_at: new Date(nowMs).toISOString(),
  };
}

/** One line in English (CSV; the page and the PDF use their own language) */
export function lineText(l) {
  const order = l.order_number ? ` · ${l.order_number}` : '';
  switch (l.kind) {
    case 'cod': return `Cash collected${order}${l.recipient_name ? ` · ${l.recipient_name}` : ''}`;
    case 'handed_in': return `Cash handed in · ${l.orders} order${l.orders === 1 ? '' : 's'} · ${l.reference_number}`;
    case 'delivery': return `Delivery${order}`;
    case 'pickup': return `Pickup${order}`;
    case 'penalty': return `Fine${l.notes ? ` · ${l.notes}` : ''}`;
    case 'expense': return `Expense${l.category ? ` · ${l.category}` : ''}${l.notes ? ` · ${l.notes}` : ''}`;
    case 'advance': return `Advance${l.method ? ` · ${l.method}` : ''}${l.notes ? ` · ${l.notes}` : ''}`;
    case 'deduction': return `${l.short ? 'Short at the door' : 'Deduction'}${l.notes ? ` · ${l.notes}` : ''}`;
    case 'credit': return `Credit${l.notes ? ` · ${l.notes}` : ''}`;
    case 'closing': return `Pay closing ${l.reference_number}${l.amount < 0 ? ' · paid to the driver' : ' · received from the driver'}${l.method ? ` · ${l.method}` : ''}`;
    default: return `${l.kind.charAt(0).toUpperCase()}${l.kind.slice(1)}${order}${l.notes ? ` · ${l.notes}` : ''}`;
  }
}

const referenceOf = (l) => (['handed_in', 'closing'].includes(l.kind) ? l.reference_number : l.order_number || '');

/** CSV: the opening balance, every line (credit / debit / balance), the closing balance */
/** The name a downloaded driver statement carries: his own name and the days (Nov 21 2026) */
export function driverAccountStem(st) {
  const who = String(st.driver?.name || '').trim() || `driver ${st.driver?.id || ''}`.trim();
  return fileStem([who, st.period.from, st.period.to]);
}

export function driverAccountCsv(st) {
  const at = csvTime(st.timezone);
  const money = (v) => (v ? Math.abs(v).toFixed(2) : '');
  const out = [['date', 'type', 'reference', 'description', 'credit', 'debit', 'balance'].join(',')];
  out.push(['', 'opening_balance', '', `Opening balance on ${st.period.from}`, '', '', st.opening_balance.toFixed(2)].map(csvCell).join(','));
  for (const l of st.lines) {
    out.push([at(l.date), l.kind, referenceOf(l), lineText(l), l.amount > 0 ? money(l.amount) : '', l.amount < 0 ? money(l.amount) : '', l.balance.toFixed(2)].map(csvCell).join(','));
  }
  out.push(['', 'closing_balance', '', `Closing balance on ${st.period.to}`, st.totals.credit.toFixed(2), st.totals.debit.toFixed(2), st.closing_balance.toFixed(2)].map(csvCell).join(','));
  const who = String(st.driver.name || '').replace(/[^A-Za-z0-9 _-]+/g, '').trim().replace(/\s+/g, '-') || `driver-${st.driver.id}`;
  return { name: `driver-statement-${who}-${st.period.from}-to-${st.period.to}.csv`, content: BOM + out.join('\r\n') + '\r\n' };
}
