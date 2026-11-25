/**
 * One merchant's profile, its Overview tab (release 1.8b, Figma Merchants M2 218:354).
 *
 * The numbers on top come from the Merchants list (lib/merchant-health.js) so the two always agree: orders in the last
 * 30 days and the trend, delivered, came back, and the money. On top of that, for the last 30 days on the company's
 * calendar: delivered first try (no failed attempt), the average delivery time (pickup to drop off, as Reports),
 * orders per day, where the orders go, why orders didn't arrive first time; the last orders; contact and saved pickup
 * addresses. Money (what you owe them, the next payout and its day, paid this month, fees this month) only for people
 * who can open Cashflow (canSeeCashflow); the rest get null there.
 * Release 1.8e: the sign up through the company link and the company's OK (approval: state, when, by whom, the decline
 * reason the team wrote, the email confirmed, the day they signed up) and the M6 fields (what they sell, pickup days and
 * window, Paid by, their language).
 * Release 1.8f-a (Figma M7, D159, D157): can_merchants (the Customers tab shows only with it) and numbers.customers (their
 * customers, lib/merchant-customers.js; null without Merchants, on a time out, with the gate full or on any error). A NULL,
 * empty or bad company zone now gives UTC days (it threw before).
 * Release 1.8f-d (Figma M8, D171, DESIGN-d R12): "Delivered first try" comes from firstTryNumbers
 * (lib/merchant-performance.js), the one helper the Performance tab uses too, so customer return trips and imported
 * history are left out here as well.
 * Release 1.8f-f (Figma M9, D157, R25): can_cases (the Cases tab shows only with it: Merchants or Cashflow) and
 * numbers.cases_open (open cases of every kind; null without can_cases, 0 when the table is missing); the header's health
 * may hold 'claim' for case roles.
 */
import { query } from './database.js';
import { merchantRow } from './merchant-health.js';
import { payoutPreview } from './merchant-payouts.js';
import { merchantPause } from './merchant-pause.js';
import { ensureSignupColumns, parsePickupPlan } from './merchant-signup.js';
import { companyClock, merchantCustomerCount } from './merchant-customers.js';
import { localDate, localMidnight, dayKey, DAY_MS } from './report-period.js';
import { FAILED_BEFORE, firstTryNumbers } from './merchant-performance.js';
import { dayStart, addDays } from './promise-rules.js';
import { openCaseCount } from './merchant-cases.js';

const round2 = (v) => Math.round((parseFloat(v) || 0) * 100) / 100;

/** The next payout day on or after today (company calendar), from the payout weekdays (0 = Sunday) */
function nextPayoutDay(tz, days) {
  const now = Date.now();
  for (let i = 0; i < 8; i++) {
    const d = localDate(tz, now + i * DAY_MS);
    const wd = new Date(Date.UTC(d.y, d.m, d.d)).getUTCDay();
    if (days.includes(wd)) return dayKey(d);
  }
  return null;
}

export async function merchantOverview(tenantId, clientId, { money = false, merchants = false, cases = false } = {}) {
  const id = parseInt(clientId, 10) || 0;
  await ensureSignupColumns();
  const [c] = await query(
    `SELECT c.id, c.full_name, c.company_name, c.phone, c.phone_alt, c.email, c.type, c.area, c.city, c.address_line1,
            c.notes, c.is_active, c.credit_limit, z.name AS zone_name, UNIX_TIMESTAMP(c.created_at) AS created_ts,
            c.approval, c.approval_at, c.decline_reason, c.is_verified, c.business_kind, c.pickup_plan, c.payout_method,
            c.signup_lang, COALESCE(NULLIF(TRIM(u.full_name), ''), u.username) AS approval_by_name
     FROM clients c LEFT JOIN zones z ON z.id = c.zone_id LEFT JOIN users u ON u.id = c.approval_by
     WHERE c.id = ? AND c.tenant_id = ?`, [id, tenantId]);
  if (!c) return null;
  const [t] = await query('SELECT timezone, currency FROM tenants WHERE id = ?', [tenantId]);
  // The zone when Intl accepts it, else UTC (release 1.8f-a, R16): validTimeZone answers 'Asia/Dubai' for a NULL, empty or
  // bad zone, which kept the bad value here and made Intl throw later
  const { tz } = companyClock(t);
  const now = Date.now();
  const today = localDate(tz, now);
  const first = localDate(tz, now - 29 * DAY_MS);
  const since = Math.floor(localMidnight(tz, first.y, first.m, first.d) / 1000); // 30 days with today
  const monthStart = Math.floor(localMidnight(tz, today.y, today.m, 1) / 1000);

  const base = 'o.tenant_id = ? AND o.client_id = ? AND o.status <> \'cancelled\' AND o.created_at >= FROM_UNIXTIME(?)';
  const [list, [nums], firstTry, stamps, areas, recent, reasons, total, saved, [fees]] = await Promise.all([
    merchantRow(tenantId, id, { money, cases }),
    query(
      `SELECT COALESCE(SUM(o.status = 'delivered'), 0) AS delivered,
              AVG(CASE WHEN o.status = 'delivered' AND o.delivered_at IS NOT NULL
                       THEN TIMESTAMPDIFF(MINUTE, COALESCE(o.picked_up_at, o.created_at), o.delivered_at) END) AS avg_min
       FROM orders o WHERE ${base}`, [tenantId, id, since]),
    // Delivered first try, the Performance tab's own helper (release 1.8f-d, R12): one label, one number, from the tab's own
    // start (the company midnight 29 calendar days before today), so the two agree on days the clocks change too
    firstTryNumbers(tenantId, id, { sinceSec: Math.floor(dayStart(tz, addDays(dayKey(today), -29)) / 1000) }),
    query(`SELECT UNIX_TIMESTAMP(o.created_at) AS ts FROM orders o WHERE ${base}`, [tenantId, id, since]),
    query(
      `SELECT x.name, x.outside, COUNT(*) AS n FROM (
         SELECT COALESCE(NULLIF(TRIM(o.recipient_area), ''), z.name, NULLIF(TRIM(o.recipient_emirate), '')) AS name,
                (o.zone_id IS NULL) AS outside
         FROM orders o LEFT JOIN zones z ON z.id = o.zone_id
         WHERE ${base}) x
       GROUP BY x.name, x.outside ORDER BY n DESC LIMIT 6`, [tenantId, id, since]),
    query(
      `SELECT o.id, o.order_number, o.status, o.order_type, o.recipient_name, o.recipient_area, o.failure_reason,
              o.created_at, o.delivered_at, z.name AS zone_name
       FROM orders o LEFT JOIN zones z ON z.id = o.zone_id
       WHERE o.tenant_id = ? AND o.client_id = ? ORDER BY o.created_at DESC, o.id DESC LIMIT 5`, [tenantId, id]),
    query(
      `SELECT x.reason, COUNT(*) AS n FROM (
         SELECT COALESCE(NULLIF(TRIM(o.failure_reason), ''), '') AS reason
         FROM orders o
         WHERE ${base} AND (o.status IN ('failed', 'returned') OR ${FAILED_BEFORE})) x
       GROUP BY x.reason ORDER BY n DESC`, [tenantId, id, since]),
    // The all time order count, then their customers in the same slot (release 1.8f-a, R19), so the overview opens no
    // extra parallel query. merchantCustomerCount never throws: null without Merchants, on a time out or a full gate
    query("SELECT COUNT(*) AS n FROM orders WHERE tenant_id = ? AND client_id = ? AND status <> 'cancelled'", [tenantId, id])
      .then(async ([r]) => ({
        n: Number(r?.n) || 0,
        customers: merchants ? await merchantCustomerCount(tenantId, id).catch(() => null) : null,
      })),
    query('SELECT label, address_line1, area, city, is_default FROM client_saved_addresses WHERE client_id = ? AND tenant_id = ? ORDER BY is_default DESC, label ASC',
      [id, tenantId]).catch((e) => { if (e.code === 'ER_NO_SUCH_TABLE') return []; throw e; }),
    money ? query(
      `SELECT COALESCE(SUM(o.delivery_fee - COALESCE(o.discount, 0)), 0) AS fees FROM orders o
       WHERE o.tenant_id = ? AND o.client_id = ? AND o.status = 'delivered' AND o.delivered_at >= FROM_UNIXTIME(?)`,
      [tenantId, id, monthStart]) : [{}],
  ]);

  // Orders per day, the last 30 days on the company's calendar (oldest first), and the busiest weekday
  const perDay = [];
  const index = new Map();
  for (let i = 29; i >= 0; i--) {
    const k = dayKey(localDate(tz, now - i * DAY_MS));
    index.set(k, perDay.length);
    perDay.push({ day: k, n: 0 });
  }
  const byWeekday = [0, 0, 0, 0, 0, 0, 0];
  for (const s of stamps) {
    const d = localDate(tz, Number(s.ts) * 1000);
    const i = index.get(dayKey(d));
    if (i != null) perDay[i].n++;
    byWeekday[new Date(Date.UTC(d.y, d.m, d.d)).getUTCDay()]++;
  }
  const most = Math.max(...byWeekday);
  const busiest = most > 0 ? byWeekday.indexOf(most) : null;

  const row = list?.row || null;
  // Open cases of every kind (release 1.8f-f, R25): one indexed count; null without Cases or on an error
  const casesOpen = cases ? await openCaseCount(tenantId, id) : null;
  const failedTotal = reasons.reduce((s, r) => s + Number(r.n), 0);
  let moneyOut = null;
  if (money) {
    let toPay = 0;
    let lastPayout = null;
    try {
      const p = await payoutPreview(tenantId, id);
      toPay = round2(p.summary?.to_pay);
      lastPayout = p.last_payout;
    } catch (e) { console.error('[MerchantProfile] payout preview:', e.message); }
    const [paid] = await query(
      `SELECT COALESCE(SUM(amount), 0) AS paid FROM merchant_payouts
       WHERE tenant_id = ? AND client_id = ? AND created_at >= FROM_UNIXTIME(?) AND voided_at IS NULL`, [tenantId, id, monthStart])
      .catch((e) => { if (e.code === 'ER_NO_SUCH_TABLE') return [{ paid: 0 }]; throw e; });
    moneyOut = {
      you_owe: row?.money?.you_owe ?? 0,
      they_owe: row?.money?.they_owe ?? 0,
      overdue: row?.money?.overdue ?? null,
      next_payout: { amount: toPay, day: nextPayoutDay(tz, list?.payoutDays || [2, 4]) },
      last_payout: lastPayout,
      paid_this_month: round2(paid?.paid),
      fees_this_month: round2(fees?.fees),
    };
  }

  return {
    merchant: {
      id: c.id,
      name: c.company_name || c.full_name,
      contact: c.company_name ? c.full_name : null,
      company_name: c.company_name || null,
      full_name: c.full_name || null,
      phone: c.phone || null,
      phone_alt: c.phone_alt || null,
      email: c.email || null,
      type: c.type || null,
      area: c.area || null,
      city: c.city || null,
      address: [c.address_line1, c.area, c.city].filter(Boolean).join(', ') || null,
      zone: c.zone_name || null,
      notes: c.notes || null,
      is_active: c.is_active !== 0 && c.is_active !== false,
      since: c.created_ts ? new Date(Number(c.created_ts) * 1000).toISOString() : null,
      credit_limit: round2(c.credit_limit) || null,
      portal: row?.portal || 'none',
      price_list: row?.price_list || { custom: false, name: null },
      health: row?.health || [],
      // Pause new orders (release 1.8d-b1): since, by, why, the day it ends
      pause: await merchantPause(tenantId, c.id),
      // The sign up and the company's OK (release 1.8e, R15): approval_at is UTC; the reason is the team's own
      approval: {
        state: c.approval || 'approved',
        at: c.approval_at ? `${String(c.approval_at).replace(' ', 'T').slice(0, 19)}Z` : null,
        by_name: c.approval_by_name || null,
        reason: c.decline_reason || null,
        email_confirmed: Number(c.is_verified) === 1,
        signed_up_at: c.created_ts ? new Date(Number(c.created_ts) * 1000).toISOString() : null,
      },
      // The M6 fields (R19 to R21): what they sell, pickup days and window (an object), Paid by; their sign up language
      business_kind: c.business_kind || null,
      pickup_plan: parsePickupPlan(c.pickup_plan),
      payout_method: c.payout_method || null,
      signup_lang: c.signup_lang || null,
    },
    numbers: {
      orders_30d: row?.orders_30d ?? stamps.length,
      trend: row?.trend ?? null,
      first_try_pct: firstTry.pct,
      delivered_pct: row?.delivered_pct ?? null,
      returns_pct: row?.returns_pct ?? null,
      avg_delivery_min: nums?.avg_min == null ? null : Math.round(Number(nums.avg_min)),
      orders_total: total.n,
      // Their customers (release 1.8f-a, R10, R19): the Customers tab's pill; null without Merchants or when it can't be counted
      customers: total.customers,
      // Open cases (release 1.8f-f, D157): the Cases tab's pill until the tab counts its own
      cases_open: casesOpen,
    },
    per_day: perDay,
    busiest_weekday: busiest,
    areas: areas.map(a => ({ name: a.name || null, outside: !!Number(a.outside), n: Number(a.n) })),
    recent: recent.map(o => ({
      id: o.id, order_number: o.order_number, status: o.status, order_type: o.order_type,
      recipient_name: o.recipient_name || null, area: o.recipient_area || o.zone_name || null,
      failure_reason: o.failure_reason || null, created_at: o.created_at, delivered_at: o.delivered_at,
    })),
    not_first_time: { total: failedTotal, reasons: reasons.map(r => ({ reason: r.reason || null, n: Number(r.n) })) },
    saved_pickups: saved.map(a => ({ label: a.label || null, address: [a.address_line1, a.area, a.city].filter(Boolean).join(', '), is_default: !!a.is_default })),
    money: moneyOut,
    currency: t?.currency || '',
    can_money: !!money,
    // Merchants (release 1.8f-a, D159): the Customers tab shows only with it
    can_merchants: !!merchants,
    // Cases (release 1.8f-f, R25): Merchants or Cashflow
    can_cases: !!cases,
  };
}
