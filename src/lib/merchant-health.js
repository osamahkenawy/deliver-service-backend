/**
 * The Merchants list with health (release 1.8a, Figma M1 217:166, decision D34).
 *
 * One row per merchant of the company: orders in the last 30 days against the 30 days before, how many of the
 * finished ones were delivered, how many came back, the money (what you owe them, what they owe you, overdue), the
 * price list, the portal and the health:
 *   dropping  orders down 30% or more against the 30 days before (from at least 10 orders, so 3 to 2 isn't news)
 *   returns   more than 10% of the last 30 days' orders came back (from at least 10 orders)
 *   quiet     no new order for 14 days (a merchant who never sent one isn't quiet, just new)
 *   overdue   they owe you and an invoice is past its due date
 *   claim     an open money case (missing cash, a damaged or lost parcel, a wrong price; release 1.8f-f, D34, R24),
 *             only for people who work on cases (canWorkCases); the row then carries claim { open, oldest }
 * Only active merchants get health (an approved one for claim too, S13).
 * Money only for people who can open Cashflow (canSeeCashflow); the rest get null there. With it, money.hold is the
 * merchant's open payout hold { reason, since } (release 1.8f-f), null on any failure.
 * Sign ups through the company link (release 1.8e, R4 and R10, lib/merchant-signup.js): one waiting for the OK has the
 * health 'signup' and is new this month; a declined one is only in All and Not active; one that hasn't confirmed its
 * email is in no tab, count, alert or number (merchantRow still finds it for its profile). An OK'd one is new this
 * month from its OK day.
 */
import { query } from './database.js';
import { merchantBalances, payoutDays } from './merchant-payouts.js';
import { localDate, localMidnight, dayKey } from './report-period.js';
import { ensurePauseColumns } from './merchant-pause.js';
import { creditRows } from './merchant-credit.js';
import { ensureSignupColumns, signupsSummary } from './merchant-signup.js';
import { controlsOf } from './payout-controls.js';
import { claimRows } from './merchant-cases.js';
import { discountsByClient } from './merchant-discount.js';

export const HEALTH_RULES = { dropPct: 30, dropMin: 10, returnsPct: 10, returnsMin: 10, quietDays: 14 };
// A sign up waiting for the OK first (release 1.8e): only the team can unblock it. Then over the credit limit (release
// 1.8d-b2): it only happens where the company switched the hold on. Then an open claim (release 1.8f-f, R24): ranked by
// how old the oldest open money case is
const KINDS = ['signup', 'over_limit', 'claim', 'dropping', 'returns', 'quiet', 'overdue'];
const TABS = ['all', 'attention', 'new', 'inactive'];
const round2 = (v) => Math.round((parseFloat(v) || 0) * 100) / 100;
const pct = (a, b) => (b > 0 ? Math.round((a / b) * 1000) / 10 : null);
const companyTz = (tz) => {
  if (!tz) return 'UTC';
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return tz; } catch { return 'UTC'; }
};

/** Every merchant of the company with its numbers and health (unfiltered). cases: the person works on cases (claim) */
async function allMerchants(tenantId, { money, cases = false }) {
  const [t] = await query('SELECT timezone, currency FROM tenants WHERE id = ?', [tenantId]);
  const tz = companyTz(t?.timezone);
  const now = Date.now();
  const today = localDate(tz, now);
  const monthStart = Math.floor(localMidnight(tz, today.y, today.m, 1) / 1000);
  const todayKey = dayKey(today);
  await ensurePauseColumns();
  await ensureSignupColumns();

  const [clients, orders, last, reasons, rules, overdue, balances, days] = await Promise.all([
    query(
      `SELECT c.id, c.full_name, c.company_name, c.phone, c.email, c.type, c.area, c.city, c.is_active, c.custom_delivery_fee,
              c.orders_paused, c.resume_on, c.approval, c.approval_at, c.is_verified, c.business_kind, c.signup_lang,
              UNIX_TIMESTAMP(c.created_at) AS created_ts,
              CASE WHEN c.password_hash IS NOT NULL AND c.user_id IS NOT NULL THEN 'active'
                   WHEN c.user_id IS NOT NULL THEN 'invited' ELSE 'none' END AS portal
       FROM clients c WHERE c.tenant_id = ?`, [tenantId]),
    query(
      `SELECT client_id,
              SUM(created_at >= NOW() - INTERVAL 30 DAY) AS n30,
              SUM(created_at < NOW() - INTERVAL 30 DAY) AS prev,
              SUM(created_at >= NOW() - INTERVAL 30 DAY AND status = 'delivered') AS delivered,
              SUM(created_at >= NOW() - INTERVAL 30 DAY AND status IN ('delivered', 'failed', 'returned')) AS finished,
              SUM(created_at >= NOW() - INTERVAL 30 DAY AND status = 'returned') AS returned
       FROM orders WHERE tenant_id = ? AND client_id IS NOT NULL AND status <> 'cancelled' AND created_at >= NOW() - INTERVAL 60 DAY
       GROUP BY client_id`, [tenantId]),
    query(
      `SELECT client_id, UNIX_TIMESTAMP(MAX(created_at)) AS ts FROM orders
       WHERE tenant_id = ? AND client_id IS NOT NULL AND status <> 'cancelled' GROUP BY client_id`, [tenantId]),
    query(
      `SELECT client_id, failure_reason AS reason, COUNT(*) AS n FROM orders
       WHERE tenant_id = ? AND client_id IS NOT NULL AND status = 'returned' AND created_at >= NOW() - INTERVAL 30 DAY
         AND failure_reason IS NOT NULL AND failure_reason <> ''
       GROUP BY client_id, failure_reason`, [tenantId]),
    query(
      `SELECT client_id, name FROM pricing_rules
       WHERE tenant_id = ? AND client_id IS NOT NULL AND is_active = 1 ORDER BY priority DESC, id`, [tenantId]),
    money ? query(
      `SELECT client_id, SUM(total_amount - COALESCE(amount_paid, 0)) AS amount, MIN(due_date) AS since FROM invoices
       WHERE tenant_id = ? AND client_id IS NOT NULL AND COALESCE(invoice_type, 'invoice') <> 'credit_note'
         AND status IN ('issued', 'sent', 'partially_paid', 'overdue') AND due_date IS NOT NULL AND due_date < ?
       GROUP BY client_id HAVING amount > 0.004`, [tenantId, todayKey]) : [],
    money ? merchantBalances(tenantId).catch(() => []) : [],
    money ? payoutDays(tenantId).catch(() => [2, 4]) : [],
  ]);
  // The credit limit (release 1.8d-b2): the switch, the limit, the fees on the way and the orders waiting for an OK
  const credit = await creditRows(tenantId).catch(() => new Map());
  // Open claims (release 1.8f-f, R24): one grouped query, never fails the list; payout holds for Cashflow, null on a failure
  const [claims, holds] = await Promise.all([
    cases ? claimRows(tenantId, { tz, nowMs: now }) : new Map(),
    money ? controlsOf(tenantId).then(ctl => ctl.hold).catch(() => null) : null,
  ]);
  const holdIso = (v) => (v ? `${String(v).replace(' ', 'T').slice(0, 19)}Z` : null);

  const by = (rows) => new Map(rows.map(r => [r.client_id, r]));
  const ord = by(orders), lastBy = by(last), overdueBy = by(overdue), balBy = by(balances);
  // Standing discounts, one query for the whole list (lib/merchant-discount.js)
  const discountBy = await discountsByClient(tenantId, clients.map(c => c.id)).catch(() => new Map());
  const ruleBy = new Map();
  for (const r of rules) if (!ruleBy.has(r.client_id)) ruleBy.set(r.client_id, r.name);
  const reasonBy = new Map();
  for (const r of reasons) {
    const cur = reasonBy.get(r.client_id);
    if (!cur || Number(r.n) > cur.n) reasonBy.set(r.client_id, { reason: r.reason, n: Number(r.n) });
  }

  const rows = clients.map((c) => {
    const o = ord.get(c.id) || {};
    const n30 = Number(o.n30) || 0, prev = Number(o.prev) || 0;
    const delivered = Number(o.delivered) || 0, finished = Number(o.finished) || 0, returned = Number(o.returned) || 0;
    const lastTs = Number(lastBy.get(c.id)?.ts) || null;
    const quietDays = lastTs ? Math.floor((now / 1000 - lastTs) / 86400) : null;
    const b = balBy.get(c.id);
    const theyOwe = b ? round2(b.owes) : 0;
    const od = overdueBy.get(c.id);
    const overdueAmount = od ? Math.min(theyOwe, round2(od.amount)) : 0; // fees a payout will net aren't overdue
    const active = c.is_active !== 0 && c.is_active !== false;
    // A sign up waiting for the OK has that as its only health; the rest is for approved merchants (release 1.8e)
    const approval = c.approval || 'approved';
    const health = approval === 'pending' ? ['signup'] : [];
    // An open money case, for active approved merchants only (S13)
    const claim = cases && active && approval === 'approved' ? claims.get(c.id) || null : null;
    if (claim) health.push('claim');
    if (active && approval === 'approved') {
      if (prev >= HEALTH_RULES.dropMin && n30 <= prev * (1 - HEALTH_RULES.dropPct / 100)) health.push('dropping');
      if (n30 >= HEALTH_RULES.returnsMin && returned / n30 > HEALTH_RULES.returnsPct / 100) health.push('returns');
      if (quietDays != null && quietDays >= HEALTH_RULES.quietDays) health.push('quiet');
      if (money && overdueAmount > 0.004) health.push('overdue');
    }
    // Over the credit limit (release 1.8d-b2, D135): what they owe now (after the cash you hold) plus the fees on the way
    const cr = credit.get(c.id);
    const creditUsed = cr?.hold_on ? round2((b ? (b.owes || 0) - (b.payable || 0) - (b.cod_with_drivers || 0) : 0) + cr.on_the_way) : null;
    const overLimit = !!cr?.hold_on && creditUsed > cr.limit + 0.004;
    if (active && approval === 'approved' && money && overLimit) health.push('over_limit');
    const custom = ruleBy.has(c.id) || c.custom_delivery_fee != null;
    // New this month: a sign up still waiting, and an OK'd one from its OK day (approval_at is UTC), else the day it
    // was added. A declined sign up never is
    const okTs = c.approval_at ? Date.parse(`${String(c.approval_at).replace(' ', 'T').slice(0, 19)}Z`) / 1000 : NaN;
    const newSince = Number.isFinite(okTs) ? okTs : Number(c.created_ts);
    return {
      id: c.id,
      name: c.company_name || c.full_name,
      contact: c.company_name ? c.full_name : null,
      phone: c.phone || null,
      email: c.email || null,
      type: c.type || null,
      area: c.area || null,
      city: c.city || null,
      is_active: active,
      // Pause new orders (release 1.8d-b1)
      paused: Number(c.orders_paused) === 1,
      resume_on: Number(c.orders_paused) === 1 && c.resume_on ? String(c.resume_on).slice(0, 10) : null,
      created_at: c.created_ts ? new Date(Number(c.created_ts) * 1000).toISOString() : null,
      new_this_month: approval === 'pending' || (approval === 'approved' && newSince >= monthStart),
      // The sign up through the company link (release 1.8e): approval, the email confirmed, what they sell, its language
      approval,
      email_confirmed: Number(c.is_verified) === 1,
      business_kind: c.business_kind || null,
      signup_lang: c.signup_lang || null,
      orders_30d: n30,
      orders_prev: prev,
      trend: prev > 0 ? Math.round(((n30 - prev) / prev) * 100) : null,
      delivered_pct: pct(delivered, finished),
      returns_pct: pct(returned, n30),
      return_reason: reasonBy.get(c.id)?.reason || null,
      last_order_at: lastTs ? new Date(lastTs * 1000).toISOString() : null,
      quiet_days: quietDays,
      money: money ? {
        you_owe: b ? round2((b.payable || 0) + (b.cod_with_drivers || 0)) : 0,
        they_owe: theyOwe,
        overdue: overdueAmount > 0.004 ? { amount: overdueAmount, since: od.since ? String(od.since).slice(0, 10) : null } : null,
        // Payouts on hold (release 1.8f-f): "on hold · claim open" in the list
        hold: holds?.get(c.id) ? { reason: holds.get(c.id).reason || null, since: holdIso(holds.get(c.id).at) } : null,
      } : null,
      // Open money cases (release 1.8f-f, R24): only for people who work on cases; absent for everyone else
      ...(cases ? { claim } : {}),
      credit: money && cr?.hold_on ? { limit: cr.limit, used: creditUsed, over: overLimit } : null,
      waiting_ok: cr?.waiting || 0,
      // Their price list, and the standing discount that comes off it ({ type, value, until } or null)
      price_list: { custom, name: ruleBy.get(c.id) || null, discount: discountBy.get(c.id) || null },
      portal: c.portal,
      health,
    };
  });
  return { rows, currency: t?.currency || '', payoutDays: days };
}

/** One merchant's row, as the list shows it (the profile's numbers, release 1.8b), with the currency and payout days; null when not found */
export async function merchantRow(tenantId, clientId, { money = false, cases = false } = {}) {
  const { rows, currency, payoutDays: days } = await allMerchants(tenantId, { money, cases });
  const row = rows.find(r => r.id === Number(clientId));
  return row ? { row, currency, payoutDays: days } : null;
}

const severity = (r, kind) => (kind === 'dropping' ? -(r.trend || 0) : kind === 'returns' ? r.returns_pct || 0
  : kind === 'quiet' ? r.quiet_days || 0 : kind === 'over_limit' ? (r.credit?.used || 0) - (r.credit?.limit || 0)
    : kind === 'claim' ? r.claim?.oldest?.age_days || 0 : r.money?.overdue?.amount || 0);

/**
 * GET /clients/health: the list for one tab with its filters, the tab counts, the numbers on top and the alerts.
 * q: tab (all | attention | new | inactive), type, price (custom | standard | discount), search, page, limit
 * cases (release 1.8f-f): the person works on cases, so rows carry claim and health may hold 'claim'
 */
export async function merchantsList(tenantId, q = {}, { money = false, cases = false } = {}) {
  const [{ rows: everyone, currency, payoutDays: days }, signups] = await Promise.all([allMerchants(tenantId, { money, cases }), signupsSummary(tenantId)]);
  // A sign up that hasn't confirmed its email shows nowhere here (R4): bots rarely confirm, so junk never reaches the list
  const rows = everyone.filter(r => r.approval !== 'pending' || r.email_confirmed);
  const s = String(q.search || '').trim().toLowerCase();
  const digits = s.replace(/\D/g, '').replace(/^0+/, '');
  const filtered = rows.filter((r) => {
    if (q.type && r.type !== q.type) return false;
    if (q.price === 'custom' && !r.price_list.custom) return false;
    if (q.price === 'standard' && r.price_list.custom) return false;
    if (q.price === 'discount' && !r.price_list.discount) return false;
    if (s) {
      const hay = [r.name, r.contact, r.email, r.phone, r.area, r.city].filter(Boolean).join(' ').toLowerCase();
      const phoneDigits = String(r.phone || '').replace(/\D/g, '');
      if (!hay.includes(s) && !(digits.length >= 4 && phoneDigits.includes(digits))) return false;
    }
    return true;
  });
  const inTab = {
    all: () => true,
    attention: (r) => r.health.length > 0,
    new: (r) => r.new_this_month,
    inactive: (r) => !r.is_active,
  };
  const tab = TABS.includes(q.tab) ? q.tab : 'all';
  const counts = Object.fromEntries(TABS.map(k => [k, filtered.filter(inTab[k]).length]));
  const list = filtered.filter(inTab[tab])
    .sort((a, b) => (b.is_active - a.is_active) || (b.orders_30d - a.orders_30d) || String(a.name).localeCompare(String(b.name)));
  const limit = Math.min(Math.max(parseInt(q.limit, 10) || 25, 1), 1000);
  const page = Math.max(parseInt(q.page, 10) || 1, 1);

  // The alert cards: the worst case of each kind first, three at most. The sign up card holds the one that has waited
  // longest, how many wait and the three oldest names (release 1.8e)
  const alerts = [];
  for (const kind of KINDS) {
    if (kind === 'signup') {
      const waiting = rows.filter(r => r.health.includes('signup'))
        .sort((a, b) => (Date.parse(a.created_at) || 0) - (Date.parse(b.created_at) || 0) || a.id - b.id);
      if (waiting.length) alerts.push({ kind, ...waiting[0], count: waiting.length, names: waiting.slice(0, 3).map(r => ({ id: r.id, name: r.name })) });
      continue;
    }
    const worst = rows.filter(r => r.health.includes(kind)).sort((a, b) => severity(b, kind) - severity(a, kind))[0];
    if (worst && !alerts.some(a => a.id === worst.id)) alerts.push({ kind, ...worst });
  }

  // Active merchants are approved ones: a sign up waiting for the OK isn't one yet
  const active = rows.filter(r => r.is_active && r.approval === 'approved');
  const sum = (xs) => round2(xs.reduce((a, x) => a + x, 0));
  const n30 = rows.reduce((a, r) => a + r.orders_30d, 0), prev = rows.reduce((a, r) => a + r.orders_prev, 0);
  return {
    currency,
    rules: HEALTH_RULES,
    summary: {
      total: rows.length,
      active: active.length,
      orders_30d: n30,
      trend: prev > 0 ? Math.round(((n30 - prev) / prev) * 100) : null,
      you_owe: money ? sum(rows.map(r => r.money.you_owe)) : null,
      they_owe: money ? sum(rows.map(r => r.money.they_owe)) : null,
      payout_days: money ? days : null,
    },
    counts,
    alerts: alerts.slice(0, 3),
    rows: list.slice((page - 1) * limit, page * limit),
    pagination: { total: list.length, page, limit },
    // The Add merchant sheet's box (M6): sign ups waiting for the OK, and how the team hears of new ones
    signups,
  };
}
