/**
 * Cashflow · Overview (release 2.1a, Figma C1 182:137): where the company's money is now, what it earned, its
 * invoices, driver pay, what needs it now and the cash in and out of the last 7 days. Read only, from records that
 * exist (nothing new is stored):
 *   with drivers      delivered COD cash the drivers took and haven't handed in (what Collect cash settles)
 *   in your hubs      the cash box balance: cash handed in, not in the bank yet (release 1.6d)
 *   owed to merchants what Merchant payouts owes now, the same figure as Dispatch's card and the Merchants list,
 *     and senders  plus the cash collected for people who sent a parcel, not paid back yet (release 2.1s-b, D89)
 *   paid to merchants payouts of the last 30 days
 *   earnings          fee invoices made in the last 30 days, split by how they were paid: taken from COD at a
 *                     payout, paid on the invoice, still unpaid (the three add up to the total)
 *   invoices          fee invoices not paid yet, overdue ones, and what falls due in the next 7 days
 *   driver pay        pay earned and not paid yet, expenses and deductions not closed yet
 *   needs you now     drivers over the cash limit (release 2.1b), hubs with a day not closed (release 2.1c, D95), cash
 *                     taken short at the door (last 7 days), customer refunds waiting and senders to pay back
 *   last 7 days       cash collected at the door and paid to merchants, per day on the company's calendar
 * The cash limit, closing a hub's day, a driver pay day, invoice reminders and early payout requests come with
 * their own Cashflow tabs (C2, C3, C6, C7), so nothing here stands in for them.
 */
import { query } from './database.js';
import { codCashSql, codCashReady, CASH_PAID_SQL } from './cod-cash.js';
import { payoutsSummary } from './merchant-payouts.js';
import { cashBox, hubContext } from './cash-box.js';
import { hubsNotClosed } from './hub-cash.js';
import { sendersOwed } from './sender-paybacks.js';
import { driversCash } from './driver-cash.js';
import { localDate, localMidnight, dayKey } from './report-period.js';
import { invoicesToChase } from './period-invoices.js';
import { weekView, driversToPay } from './driver-pay.js';

const round2 = (v) => Math.round((parseFloat(v) || 0) * 100) / 100;
const num = (v) => Number(v) || 0;
const companyTz = (tz) => {
  if (!tz) return 'UTC';
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return tz; } catch { return 'UTC'; }
};
// Fee invoices (what the company bills merchants): not credit notes, not drafts or cancelled ones
const FEE_INVOICE = `COALESCE(i.invoice_type, 'invoice') IN ('invoice', 'failed_charge') AND i.status NOT IN ('draft', 'void', 'cancelled')`;
const OPEN_INVOICE = `${FEE_INVOICE} AND i.status IN ('sent', 'partially_paid', 'overdue') AND i.total_amount - COALESCE(i.amount_paid, 0) > 0.004`;
// Cash with drivers: paid in cash (card or bank transfer at the door is no cash held, cod-cash.js CASH_PAID_SQL).
// Built when a query runs, not when this file loads
const HELD = () => `o.status = 'delivered' AND o.payment_method = 'cod' AND o.cod_collected = 1 AND o.cod_amount > 0 AND o.driver_id IS NOT NULL AND ${CASH_PAID_SQL('o')}`;

/** driverPay: false leaves driver pay out (the Driver pay page is for admins) */
export async function cashflowOverview(tenantId, { nowMs = Date.now(), driverPay = true } = {}) {
  const [t] = await query('SELECT timezone, currency FROM tenants WHERE id = ?', [tenantId]);
  const tz = companyTz(t?.timezone);
  const today = localDate(tz, nowMs);
  const todayKey = dayKey(today);
  const in7 = localDate(tz, localMidnight(tz, today.y, today.m, today.d + 7));
  const weekStart = Math.floor(localMidnight(tz, today.y, today.m, today.d - 6) / 1000);
  const cash = codCashSql('o');

  const [[held], hubs, box, payouts, senders, drivers, notClosed, [earn], [earnPaid], [inv], [pay], [exp], [adj], shorts, refunds, collected, paidOut] = await Promise.all([
    query(`SELECT COUNT(DISTINCT o.driver_id) AS drivers, COALESCE(SUM(${cash}), 0) AS amount, UNIX_TIMESTAMP(MIN(o.delivered_at)) AS oldest
           FROM orders o WHERE o.tenant_id = ? AND ${HELD()}`, [tenantId]),
    query('SELECT COUNT(*) AS n FROM warehouses WHERE tenant_id = ? AND is_active = 1 AND is_hub = 1', [tenantId]).catch(() => [{ n: 0 }]),
    cashBox(tenantId, { period: 'today', nowMs }).catch(() => ({ started: false })),
    payoutsSummary(tenantId),
    sendersOwed(tenantId).catch((err) => { console.error('[Cashflow] senders owed:', err.message); return null; }),
    driversCash(tenantId, { nowMs }).catch((err) => { console.error('[Cashflow] drivers cash:', err.message); return null; }),
    hubsNotClosed(tenantId, { nowMs }).catch((err) => { console.error('[Cashflow] hubs not closed:', err.message); return []; }),
    query(`SELECT COALESCE(SUM(CASE WHEN i.created_at >= NOW() - INTERVAL 30 DAY THEN i.total_amount END), 0) AS now_total,
                  COALESCE(SUM(CASE WHEN i.created_at < NOW() - INTERVAL 30 DAY THEN i.total_amount END), 0) AS prev_total,
                  COALESCE(SUM(CASE WHEN i.created_at >= NOW() - INTERVAL 30 DAY THEN i.total_amount - COALESCE(i.amount_paid, 0) END), 0) AS unpaid
           FROM invoices i WHERE i.tenant_id = ? AND ${FEE_INVOICE} AND i.created_at >= NOW() - INTERVAL 60 DAY`, [tenantId]),
    query(`SELECT COALESCE(SUM(p.amount), 0) AS netted FROM invoice_payments p
           JOIN invoices i ON i.id = p.invoice_id AND i.tenant_id = p.tenant_id
           WHERE p.tenant_id = ? AND p.source IN ('payout', 'balance') AND ${FEE_INVOICE} AND i.created_at >= NOW() - INTERVAL 30 DAY`, [tenantId]).catch(() => [{ netted: 0 }]),
    query(`SELECT COALESCE(SUM(i.total_amount - COALESCE(i.amount_paid, 0)), 0) AS unpaid, COUNT(*) AS n,
                  COALESCE(SUM(CASE WHEN i.due_date < ? THEN i.total_amount - COALESCE(i.amount_paid, 0) END), 0) AS overdue,
                  COALESCE(SUM(i.due_date < ?), 0) AS overdue_n,
                  COALESCE(SUM(CASE WHEN i.due_date >= ? AND i.due_date < ? THEN i.total_amount - COALESCE(i.amount_paid, 0) END), 0) AS due_soon
           FROM invoices i WHERE i.tenant_id = ? AND ${OPEN_INVOICE}`, [todayKey, todayKey, todayKey, dayKey(in7), tenantId]),
    query(`SELECT COALESCE(SUM(net_amount), 0) AS amount, COUNT(DISTINCT driver_id) AS drivers FROM driver_earnings
           WHERE tenant_id = ? AND status = 'pending'`, [tenantId]),
    query(`SELECT COUNT(*) AS n, COALESCE(SUM(amount), 0) AS amount FROM driver_expenses
           WHERE tenant_id = ? AND settlement_id IS NULL AND voided_at IS NULL`, [tenantId]).catch(() => [{ n: 0, amount: 0 }]),
    query(`SELECT COALESCE(SUM(amount), 0) AS amount FROM driver_adjustments
           WHERE tenant_id = ? AND settlement_id IS NULL AND voided_at IS NULL AND kind <> 'credit'`, [tenantId]).catch(() => [{ amount: 0 }]),
    codCashReady() ? query(
      `SELECT o.id, o.order_number, o.cod_amount - o.cod_collected_amount AS short FROM orders o
       WHERE o.tenant_id = ? AND o.status = 'delivered' AND o.payment_method = 'cod' AND o.cod_collected >= 1
         AND o.cod_collected_amount IS NOT NULL AND o.cod_collected_amount < o.cod_amount - 0.004 AND o.delivered_at >= NOW() - INTERVAL 7 DAY
       ORDER BY o.delivered_at DESC LIMIT 3`, [tenantId]) : [],
    query(
      `SELECT r.id, r.amount, o.id AS order_id, o.order_number FROM refunds r LEFT JOIN orders o ON o.id = r.order_id AND o.tenant_id = r.tenant_id
       WHERE r.tenant_id = ? AND r.status IN ('pending', 'approved') ORDER BY r.created_at LIMIT 3`, [tenantId]).catch(() => []),
    query(`SELECT UNIX_TIMESTAMP(o.delivered_at) AS ts, ${cash} AS amount FROM orders o
           WHERE o.tenant_id = ? AND o.status = 'delivered' AND o.payment_method = 'cod' AND o.cod_collected >= 1 AND o.cod_amount > 0
             AND UNIX_TIMESTAMP(o.delivered_at) >= ?`, [tenantId, weekStart]),
    query(`SELECT UNIX_TIMESTAMP(created_at) AS ts, amount FROM merchant_payouts WHERE tenant_id = ? AND UNIX_TIMESTAMP(created_at) >= ? AND voided_at IS NULL`, [tenantId, weekStart]).catch(() => []),
  ]);

  // The last 7 days on the company's calendar, oldest first
  const days = [];
  for (let i = 6; i >= 0; i -= 1) {
    const start = localMidnight(tz, today.y, today.m, today.d - i);
    days.push({ day: dayKey(localDate(tz, start)), collected: 0, paid: 0 });
  }
  const byDay = new Map(days.map(d => [d.day, d]));
  for (const r of collected) { const d = byDay.get(dayKey(localDate(tz, num(r.ts) * 1000))); if (d) d.collected = round2(d.collected + num(r.amount)); }
  for (const r of paidOut) { const d = byDay.get(dayKey(localDate(tz, num(r.ts) * 1000))); if (d) d.paid = round2(d.paid + num(r.amount)); }

  const earnTotal = round2(earn?.now_total), unpaid = Math.max(0, round2(earn?.unpaid));
  const netted = Math.min(round2(earnPaid?.netted), Math.max(0, round2(earnTotal - unpaid)));
  const prev = round2(earn?.prev_total);
  // Senders to pay back (cash handed in), the largest first; at least one keeps its place in the list
  const payBack = (senders?.rows || []).filter(r => r.status === 'ready' && r.to_pay_back > 0)
    .sort((a, b) => b.to_pay_back - a.to_pay_back).slice(0, 2)
    .map(r => ({ kind: 'sender', order_id: r.order_id, order_number: r.order_number, name: r.sender.name || r.sender.phone || null, amount: r.to_pay_back }));
  // Drivers over the cash limit come first, the furthest over first
  const overLimit = (drivers?.rows || []).filter(r => r.over).sort((a, b) => (b.held - b.limit) - (a.held - a.limit)).slice(0, 2)
    .map(r => ({ kind: 'limit', driver_id: r.driver_id, name: r.name, amount: r.held, limit: r.limit }));
  // A hub with a past day not closed (D95), the oldest first
  const closeNeeds = notClosed.slice(0, 2).map(h => ({ kind: 'not_closed', hub_id: h.hub_id, hub: h.hub, day: h.day, yesterday: h.yesterday, amount: h.amount }));
  const needs = [
    ...overLimit,
    ...closeNeeds,
    ...[
      ...shorts.map(s => ({ kind: 'short', order_id: s.id, order_number: s.order_number, amount: round2(s.short) })),
      ...refunds.map(r => ({ kind: 'refund', id: r.id, order_id: r.order_id || null, order_number: r.order_number || null, amount: round2(r.amount) })),
    ].slice(0, Math.max(0, 5 - overLimit.length - closeNeeds.length - Math.min(payBack.length, 1))),
    ...payBack,
  ].slice(0, 5);
  const sendersOwedNow = { amount: round2(senders?.summary?.total), count: num(senders?.summary?.senders) };

  return {
    currency: t?.currency || '',
    timezone: tz,
    where: {
      with_drivers: { amount: round2(held?.amount), drivers: num(held?.drivers),
        oldest_days: held?.oldest ? Math.max(0, Math.floor((nowMs / 1000 - num(held.oldest)) / 86400)) : null },
      in_hubs: { started: !!box?.started, amount: box?.started ? round2(box.balance) : 0, hubs: num(hubs?.[0]?.n) },
      owed: { amount: round2(round2(payouts.owed) + sendersOwedNow.amount), merchants_amount: round2(payouts.owed), merchants: num(payouts.merchants),
        payout_days: payouts.payout_days, senders: sendersOwedNow },
      paid: { amount: round2(payouts.paid_30d?.amount), payouts: num(payouts.paid_30d?.count) },
    },
    earnings: {
      total: earnTotal,
      trend: prev > 0 ? Math.round(((earnTotal - prev) / prev) * 100) : null,
      taken_from_cod: netted,
      paid_on_invoices: round2(Math.max(0, earnTotal - netted - unpaid)),
      unpaid,
    },
    invoices: { unpaid: round2(inv?.unpaid), count: num(inv?.n), overdue: round2(inv?.overdue), overdue_count: num(inv?.overdue_n), due_7d: round2(inv?.due_soon) },
    driver_pay: driverPay ? await driverPayFigures(tenantId, { pay, exp, adj }) : null,
    needs,
    last_7_days: days,
  };
}

/**
 * Driver pay as the Driver pay page counts it (release 2.1f-a, DRIVERPAY.md D108, D109): to pay in the page's week,
 * the drivers with pay, the expenses they paid and what is taken from pay (shorts, fines, advances). The old figures
 * (every pending earning, company paid expenses) only when the week can't be read.
 */
async function driverPayFigures(tenantId, old) {
  try {
    const v = await weekView(tenantId);
    const open = v.rows.filter(r => !r.closed);
    const taken = open.reduce((s, r) => s + r.taken.items.filter(x => ['short', 'deduction', 'fine', 'advance'].includes(x.kind)).reduce((a, x) => a + x.amount, 0), 0);
    return { amount: v.cards.to_pay, drivers: v.cards.drivers, expenses: { count: v.cards.expenses.count, amount: v.cards.expenses.amount }, deductions: round2(taken),
      week: { from: v.week.from, to: v.week.to, pay_day: v.week.pay_day } };
  } catch {
    const { pay, exp, adj } = old;
    return { amount: round2(pay?.amount), drivers: num(pay?.drivers), expenses: { count: num(exp?.n), amount: round2(exp?.amount) }, deductions: round2(adj?.amount) };
  }
}

/** The counts beside Cashflow's tabs (C0): drivers holding cash, the places holding cash, merchants owed, unpaid invoices, drivers to pay */
export async function cashflowTabCounts(tenantId, { driverPay = true } = {}) {
  const [[held], payouts, [inv], [pay], ctx] = await Promise.all([
    query(`SELECT COUNT(DISTINCT o.driver_id) AS n FROM orders o WHERE o.tenant_id = ? AND ${HELD()}`, [tenantId]),
    payoutsSummary(tenantId),
    // Invoices that ask to be paid: period invoices and the per order ones from before (release 2.1e-a)
    invoicesToChase(tenantId).then(n => [{ n }])
      .catch(() => query(`SELECT COUNT(*) AS n FROM invoices i WHERE i.tenant_id = ? AND ${OPEN_INVOICE}`, [tenantId])),
    // Drivers with pay waiting in the Driver pay page's week (release 2.1f-a)
    !driverPay ? [{ n: 0 }] : driversToPay(tenantId).then(n => [{ n }])
      .catch(() => query("SELECT COUNT(DISTINCT driver_id) AS n FROM driver_earnings WHERE tenant_id = ? AND status = 'pending'", [tenantId])),
    hubContext(tenantId).catch(() => null),
  ]);
  return { driver_cash: num(held?.n), hub_cash: ctx && ctx.mainId ? ctx.hubs.length : 0, payouts: num(payouts.merchants), invoices: num(inv?.n), driver_pay: driverPay ? num(pay?.n) : null };
}
