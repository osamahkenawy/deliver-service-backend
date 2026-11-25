/**
 * Super admin console (Figma RMbNWDCmzpG8aAZkVjf0zA, page "Super admin"; docs/super-admin-2026-11).
 * Mounted at /api/super-admin, every path under /console:
 *
 *   GET  /console/home                    Home: what needs you today, numbers, signup funnel, Stripe revenue,
 *                                         newest signups, system strip
 *   GET  /console/alerts                  the bell (same events as "What needs you today", newest first)
 *   GET  /console/companies               Companies list with one status per company and counts per tab
 *   GET  /console/companies/:id           one company's profile (Overview tab)
 *   GET  /console/companies/:id/notes     notes only the platform team sees
 *   POST /console/companies/:id/notes
 *   DELETE /console/companies/:id/notes/:noteId
 *   GET  /console/inbox                   support tickets, website messages and driver applications
 *   PATCH /console/inbox/:kind/:id        mark a website message read, done (replied) or archived
 *   GET  /console/billing                 Billing overview for one month
 *   GET  /console/system                  services, backups, sign in safety
 *
 * Money: platform revenue is what Stripe was paid (platform_invoices rows logged by the invoice.paid webhook keep
 * the amount in their notes JSON, the amount column is 0), never the companies' own order values. Totals are in
 * AED at the fixed report rates of lib/billing-config.js (AED_PER_UNIT), each currency is also shown on its own.
 *
 * Status (SA-D4): one status per company, worked out when read, so ended trials and companies blocked by the
 * platform team no longer look the same. Nothing in the companies' own data or behaviour changes.
 */
import express from 'express';
import fs from 'fs';
import path from 'path';
import { query, execute, ensureBillingSchema } from '../lib/database.js';
import { verifySuperAdmin, logAudit } from './super-admin-enhanced.js';
import { AED_PER_UNIT } from '../lib/billing-config.js';
import { TRIAL_MAX_ORDERS } from '../lib/trial-config.js';
import { saLoginAudit } from './super-admin.js';
import { resetPreview, resetCompany, ResetError } from '../lib/company-reset.js';
import { scopeSql } from '../lib/super-admin-scope.js';
import {
  sendCode, checkCode, readChallenge, superAdminToken, publicUser, emailHint, ensureTwoStepSchema,
} from '../lib/super-admin-two-step.js';

const router = express.Router();

// ─── Sign in, second step (SA-D9). No token yet: the challenge from POST /login proves the password ──────────

router.post('/login/verify', async (req, res) => {
  try {
    const ch = readChallenge(req.body?.challenge);
    if (!ch) return res.status(401).json({ error: 'The sign in took too long. Enter your password again.', restart: true });
    const [admin] = await query('SELECT * FROM super_admins WHERE id = ? AND is_active = 1', [ch.id]);
    if (!admin) return res.status(401).json({ error: 'Account not found', restart: true });
    const r = await checkCode(admin.id, 'login', req.body?.code);
    if (!r.ok) {
      saLoginAudit(req, admin, 'super_admin_login_failed');
      return res.status(401).json(r.reason === 'expired'
        ? { error: 'This code no longer works. Ask for a new one.', expired: true }
        : { error: `That code is not right. ${r.left} ${r.left === 1 ? 'try' : 'tries'} left.` });
    }
    saLoginAudit(req, admin, 'super_admin_login');
    await execute('UPDATE super_admins SET last_login = NOW() WHERE id = ?', [admin.id]);
    res.json({ token: superAdminToken(admin), user: publicUser(admin) });
  } catch (err) {
    console.error('[SA console] login verify:', err.message);
    res.status(500).json({ error: 'Sign in failed' });
  }
});

router.post('/login/resend', async (req, res) => {
  try {
    const ch = readChallenge(req.body?.challenge);
    if (!ch) return res.status(401).json({ error: 'The sign in took too long. Enter your password again.', restart: true });
    const [admin] = await query('SELECT id, email FROM super_admins WHERE id = ? AND is_active = 1', [ch.id]);
    if (!admin) return res.status(401).json({ error: 'Account not found', restart: true });
    await sendCode(admin, 'login');
    res.json({ success: true, email_hint: emailHint(admin.email) });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.status ? err.message : 'Could not send the code' });
  }
});

router.use('/console', verifySuperAdmin);

// Turn the second step on or off: always with a code from the account's own email
router.post('/console/security/two-step/send', async (req, res) => {
  try {
    const purpose = req.body?.on ? 'enable' : 'disable';
    await ensureTwoStepSchema();
    const [admin] = await query('SELECT id, email FROM super_admins WHERE id = ?', [req.superAdmin.id]);
    await sendCode(admin, purpose);
    res.json({ success: true, email_hint: emailHint(admin.email) });
  } catch (err) {
    res.status(err.status || 500).json({ success: false, error: err.status ? err.message : 'Could not send the code' });
  }
});

router.post('/console/security/two-step/confirm', async (req, res) => {
  try {
    const on = !!req.body?.on;
    const r = await checkCode(req.superAdmin.id, on ? 'enable' : 'disable', req.body?.code);
    if (!r.ok) {
      return res.status(400).json({ success: false, error: r.reason === 'expired' ? 'This code no longer works. Send a new one.' : `That code is not right. ${r.left} ${r.left === 1 ? 'try' : 'tries'} left.` });
    }
    await execute('UPDATE super_admins SET two_step = ? WHERE id = ?', [on ? 1 : 0, req.superAdmin.id]);
    await logAudit(req, on ? 'two_step_on' : 'two_step_off', 'super_admin', req.superAdmin.id, {});
    res.json({ success: true, two_step: on });
  } catch (err) {
    console.error('[SA console] two step:', err.message);
    res.status(500).json({ success: false, error: 'Could not change the second step' });
  }
});

const PLAN_NAMES = { trial: 'Trial', starter: 'Starter', professional: 'Growth', growth: 'Growth', enterprise: 'Enterprise', self_hosted: 'Self hosted' };
const planName = (p) => PLAN_NAMES[p] || (p ? String(p).charAt(0).toUpperCase() + String(p).slice(1) : 'No plan');
const BACKUP_DIR = process.env.SA_BACKUP_DIR || '/var/backups/traseallo-db';
const PAST_DUE_LOCK_DAYS = Number(process.env.PAST_DUE_SUSPEND_AFTER_DAYS || 14);

const num = (v) => Number(v) || 0;
const round2 = (v) => Math.round(num(v) * 100) / 100;
const toAed = (amount, currency) => num(amount) * (AED_PER_UNIT[String(currency || 'AED').toUpperCase()] ?? 1);

/** The amount a platform_invoices row was paid: the column, or the notes JSON of Stripe rows (column 0) */
const PAID_AMOUNT = `(CASE WHEN pi.amount > 0 THEN pi.amount
  WHEN pi.notes IS NOT NULL AND JSON_VALID(pi.notes) THEN COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(pi.notes, '$.amount')) AS DECIMAL(12,2)), 0)
  ELSE 0 END)`;

/** plans.slug and subscriptions.plan can have different collations: compare them in one */
const PLAN_JOIN = 'CONVERT(p.slug USING utf8mb4) COLLATE utf8mb4_unicode_ci = CONVERT(s.plan USING utf8mb4) COLLATE utf8mb4_unicode_ci';

/** Latest subscription per tenant */
const LATEST_SUB = `LEFT JOIN (
    SELECT s1.* FROM subscriptions s1
    JOIN (SELECT tenant_id, MAX(id) AS mid FROM subscriptions GROUP BY tenant_id) m ON m.mid = s1.id
  ) s ON s.tenant_id = t.id`;

/**
 * One status per company (priority from top). Ended trials: tenants.status trial_expired, or suspended by the trial
 * check (its subscription is trial_expired / trialing, or it never had one). Blocked: suspended from the super admin
 * (toggle-status sets the subscription to suspended) or cancelled by us.
 */
const BUCKET = `(CASE
  WHEN t.status = 'pending_verification' THEN 'unverified'
  WHEN s.status = 'past_due' OR (t.status = 'suspended' AND s.past_due_since IS NOT NULL) THEN 'payment_issue'
  WHEN t.status = 'cancelled' OR s.status = 'cancelled' THEN 'cancelled'
  WHEN t.status = 'suspended' AND (s.id IS NULL OR s.status IN ('trial_expired', 'trialing') OR (s.plan = 'trial' AND s.status <> 'suspended')) THEN 'trial_ended'
  WHEN t.status = 'suspended' THEN 'blocked'
  WHEN t.status = 'trial_expired' OR s.status = 'trial_expired' THEN 'trial_ended'
  WHEN t.status = 'trial' OR s.status = 'trialing' THEN 'trial'
  WHEN s.status = 'active' AND s.plan <> 'trial' THEN 'paying'
  ELSE 'active'
END)`;

const BUCKETS = ['unverified', 'trial', 'paying', 'payment_issue', 'trial_ended', 'blocked', 'cancelled', 'active'];

/*
 * A limited super admin (lib/super-admin-scope.js) sees no billing: paying and payment issue read as active, and the
 * money of a company (prices, Stripe, card, payment dates) is left out. Their activity lists leave out orders and money.
 */
const limitedBucket = (b) => (b === 'paying' || b === 'payment_issue' ? 'active' : b);
const MONEY_FIELDS = ['price_monthly', 'price_yearly', 'current_period_end', 'past_due_since', 'cancel_at_period_end', 'billing_cycle',
  'sub_currency', 'sub_status', 'stripe_customer_id', 'stripe_subscription_id', 'offer_ends_at', 'lock_at', 'has_card', 'sub_id',
  'tenant_status']; // tenant_status: a company locked for not paying is 'suspended' there
const withoutMoney = (row) => {
  const out = { ...row, bucket: limitedBucket(row.bucket) };
  for (const k of MONEY_FIELDS) delete out[k];
  return out;
};
const ORDER_OR_MONEY = /order|parcel|package|shipment|deliver|pickup|return|cod|cash|invoice|payment|payout|wallet|settle|refund|charge|price|pricing|plan|billing|stripe|subscription|earning|expense|advance|fee/i;

/** Monthly value of a subscription in its own currency */
const MONTHLY = `(CASE WHEN s.billing_cycle = 'yearly' THEN COALESCE(s.price_yearly, 0) / 12 ELSE COALESCE(s.price_monthly, 0) END)`;

const monthKey = (d) => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
const firstOfMonthUtc = (d = new Date()) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
const sqlDate = (d) => d.toISOString().slice(0, 19).replace('T', ' ');

async function safe(fn, fallback) {
  try { return await fn(); } catch (err) { console.error('[SA console]', err.message); return fallback; }
}

/** Paid platform invoices (Stripe and manual) from a date, with the tenant's first ever payment date */
async function paidInvoicesSince(since) {
  const rows = await query(
    `SELECT pi.id, pi.tenant_id, pi.currency, pi.paid_at, ${PAID_AMOUNT} AS paid
       FROM platform_invoices pi
      WHERE pi.status = 'paid' AND pi.paid_at >= ?
      HAVING paid > 0
      ORDER BY pi.paid_at ASC`, [sqlDate(since)]);
  const firsts = await query(
    `SELECT pi.tenant_id, MIN(pi.paid_at) AS first_paid
       FROM platform_invoices pi
      WHERE pi.status = 'paid' AND ${PAID_AMOUNT} > 0
      GROUP BY pi.tenant_id`);
  const firstBy = new Map(firsts.map(r => [r.tenant_id, r.first_paid ? new Date(r.first_paid) : null]));
  return rows.map(r => {
    const paidAt = new Date(r.paid_at);
    const first = firstBy.get(r.tenant_id);
    return {
      tenant_id: r.tenant_id, currency: String(r.currency || 'AED').toUpperCase(), amount: num(r.paid), paid_at: paidAt,
      aed: toAed(r.paid, r.currency),
      is_first: !!first && monthKey(first) === monthKey(paidAt),
    };
  });
}

async function mrrAed() {
  const rows = await query(
    `SELECT s.currency, SUM(${MONTHLY}) AS monthly, COUNT(DISTINCT s.tenant_id) AS companies
       FROM tenants t ${LATEST_SUB}
      WHERE ${BUCKET} = 'paying'
      GROUP BY s.currency`);
  const aed = rows.reduce((sum, r) => sum + toAed(r.monthly, r.currency), 0);
  const companies = rows.reduce((sum, r) => sum + num(r.companies), 0);
  return { aed: round2(aed), companies };
}

function latestBackup() {
  try {
    const files = fs.readdirSync(BACKUP_DIR)
      .filter(f => /\.sql(\.gz)?$/.test(f))
      .map(f => { const st = fs.statSync(path.join(BACKUP_DIR, f)); return { name: f, at: st.mtime, size: st.size }; })
      .sort((a, b) => b.at - a.at);
    return files;
  } catch { return null; }
}

function diskUse() {
  try {
    if (typeof fs.statfsSync !== 'function') return null;
    const s = fs.statfsSync('/');
    const total = s.blocks * s.bsize;
    const free = s.bavail * s.bsize;
    return { used_pct: total ? Math.round(((total - free) / total) * 100) : null, free_gb: Math.round(free / 1e9) };
  } catch { return null; }
}

async function systemStrip() {
  const t0 = Date.now();
  const dbOk = await safe(async () => { await query('SELECT 1'); return true; }, false);
  const backups = latestBackup();
  const last = backups && backups[0];
  const lastOk = last ? (Date.now() - last.at.getTime()) < 30 * 3600 * 1000 : null;
  return {
    api: { ok: true, uptime_s: Math.floor(process.uptime()) },
    database: { ok: dbOk, ping_ms: Date.now() - t0 },
    backup: last ? { ok: lastOk, at: last.at, size_mb: Math.round(last.size / 1e6) } : { ok: null },
    disk: diskUse(),
  };
}

// ─── Home ──────────────────────────────────────────────────────────────────

router.get('/console/home', async (_req, res) => {
  try {
    await ensureBillingSchema();
    const now = new Date();
    const monthStart = firstOfMonthUtc(now);
    const prevMonthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
    const sixMonthsStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 5, 1));

    const [bucketRows, trialsToday, paymentIssues, unverified, tickets, oldestTicket, messages, driverApps,
      signupsWeek, ordersToday, funnelRow, firstOrderDays, newest, cancelledMonth] = await Promise.all([
      query(`SELECT ${BUCKET} AS bucket, COUNT(*) AS n FROM tenants t ${LATEST_SUB} GROUP BY bucket`),
      query(`SELECT t.id, t.name, t.city, t.country, COALESCE(s.trial_end, t.trial_ends_at) AS ends_at
               FROM tenants t ${LATEST_SUB}
              WHERE ${BUCKET} = 'trial' AND COALESCE(s.trial_end, t.trial_ends_at) BETWEEN NOW() AND DATE_ADD(NOW(), INTERVAL 24 HOUR)
              ORDER BY ends_at ASC LIMIT 10`),
      query(`SELECT t.id, t.name, s.plan, s.billing_cycle, s.currency, ${MONTHLY} AS monthly, s.past_due_since
               FROM tenants t ${LATEST_SUB}
              WHERE ${BUCKET} = 'payment_issue' ORDER BY s.past_due_since ASC LIMIT 10`),
      query(`SELECT t.id, t.name, t.created_at FROM tenants t
              WHERE t.status = 'pending_verification' AND t.created_at >= DATE_SUB(NOW(), INTERVAL 48 HOUR)
              ORDER BY t.created_at DESC LIMIT 10`),
      safe(() => query(`SELECT COUNT(*) AS n FROM support_tickets WHERE status = 'open'`), [{ n: 0 }]),
      safe(() => query(`SELECT tenant_name, created_at FROM support_tickets WHERE status = 'open' ORDER BY created_at ASC LIMIT 1`), []),
      safe(() => query(`SELECT id, first_name, last_name, subject, created_at FROM landing_contacts WHERE status = 'new' ORDER BY created_at DESC LIMIT 5`), []),
      safe(() => query(`SELECT COUNT(*) AS n FROM driver_applications WHERE status = 'pending'`), [{ n: 0 }]),
      query(`SELECT COUNT(*) AS n, SUM(status <> 'pending_verification') AS verified FROM tenants WHERE created_at >= DATE_SUB(NOW(), INTERVAL 7 DAY)`),
      query(`SELECT COUNT(*) AS n, COUNT(DISTINCT tenant_id) AS companies FROM orders WHERE created_at >= CURDATE()`),
      query(`SELECT COUNT(*) AS signed_up,
                    SUM(t.status <> 'pending_verification') AS verified,
                    SUM(EXISTS (SELECT 1 FROM orders o WHERE o.tenant_id = t.id)) AS first_order,
                    SUM(${BUCKET} = 'paying') AS paying
               FROM tenants t ${LATEST_SUB}
              WHERE t.created_at >= DATE_SUB(NOW(), INTERVAL 30 DAY)`),
      query(`SELECT TIMESTAMPDIFF(HOUR, t.created_at, MIN(o.created_at)) / 24 AS days
               FROM tenants t JOIN orders o ON o.tenant_id = t.id
              WHERE t.created_at >= DATE_SUB(NOW(), INTERVAL 90 DAY)
              GROUP BY t.id`),
      query(`SELECT t.id, t.name, t.city, t.country, t.created_at, t.status AS tenant_status, ${BUCKET} AS bucket,
                    (SELECT MIN(o.created_at) FROM orders o WHERE o.tenant_id = t.id) AS first_order_at,
                    COALESCE(s.trial_end, t.trial_ends_at) AS trial_ends_at,
                    (SELECT u.phone FROM users u WHERE u.tenant_id = t.id AND u.is_owner = 1 ORDER BY u.id LIMIT 1) AS owner_phone,
                    COALESCE(t.phone, '') AS company_phone,
                    (SELECT u.email FROM users u WHERE u.tenant_id = t.id AND u.is_owner = 1 ORDER BY u.id LIMIT 1) AS owner_email
               FROM tenants t ${LATEST_SUB}
              ORDER BY t.created_at DESC LIMIT 5`),
      query(`SELECT s.currency, ${MONTHLY} AS monthly FROM subscriptions s
              WHERE s.cancelled_at >= ? AND s.plan <> 'trial'`, [sqlDate(monthStart)]),
    ]);

    const counts = Object.fromEntries(BUCKETS.map(b => [b, 0]));
    for (const r of bucketRows) counts[r.bucket] = num(r.n);

    const invoices = await paidInvoicesSince(sixMonthsStart);
    const months = [];
    for (let i = 5; i >= 0; i -= 1) {
      const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
      months.push({ month: monthKey(d), new_aed: 0, renewals_aed: 0, total_aed: 0 });
    }
    const byMonth = new Map(months.map(m => [m.month, m]));
    const newThisMonth = new Set();
    let newThisMonthAed = 0;
    for (const inv of invoices) {
      const m = byMonth.get(monthKey(inv.paid_at));
      if (!m) continue;
      if (inv.is_first) m.new_aed += inv.aed; else m.renewals_aed += inv.aed;
      m.total_aed += inv.aed;
      if (inv.is_first && inv.paid_at >= monthStart) { newThisMonth.add(inv.tenant_id); newThisMonthAed += inv.aed; }
    }
    for (const m of months) { m.new_aed = round2(m.new_aed); m.renewals_aed = round2(m.renewals_aed); m.total_aed = round2(m.total_aed); }
    const thisMonth = months[months.length - 1];
    const prevMonth = months[months.length - 2];

    const mrr = await mrrAed();
    const lostAed = cancelledMonth.reduce((sum, r) => sum + toAed(r.monthly, r.currency), 0);

    const days = firstOrderDays.map(r => num(r.days)).sort((a, b) => a - b);
    const median = days.length ? days[Math.floor((days.length - 1) / 2)] : null;

    const needs = [];
    if (trialsToday.length) needs.push({ kind: 'trials_ending', count: trialsToday.length, items: trialsToday });
    if (paymentIssues.length) needs.push({ kind: 'payment_failed', count: counts.payment_issue, items: paymentIssues.map(p => ({ ...p, plan_name: planName(p.plan), monthly: round2(p.monthly), currency: p.currency || 'AED' })) });
    if (unverified.length) needs.push({ kind: 'unverified', count: unverified.length, items: unverified });
    if (num(tickets[0]?.n)) needs.push({ kind: 'tickets', count: num(tickets[0].n), oldest: oldestTicket[0] || null });
    if (messages.length) needs.push({ kind: 'messages', count: messages.length, items: messages });
    if (num(driverApps[0]?.n)) needs.push({ kind: 'driver_applications', count: num(driverApps[0].n) });

    res.set('Cache-Control', 'private, no-cache');
    res.json({
      success: true,
      data: {
        now,
        counts,
        numbers: {
          paying: counts.paying,
          paying_new_month: newThisMonth.size,
          revenue_month_aed: thisMonth.total_aed,
          revenue_prev_month_aed: prevMonth.total_aed,
          on_trial: counts.trial,
          trials_end_today: trialsToday.length,
          signups_week: num(signupsWeek[0]?.n),
          signups_week_verified: num(signupsWeek[0]?.verified),
          orders_today: num(ordersToday[0]?.n),
          orders_today_companies: num(ordersToday[0]?.companies),
        },
        needs,
        funnel: {
          signed_up: num(funnelRow[0]?.signed_up),
          verified: num(funnelRow[0]?.verified),
          first_order: num(funnelRow[0]?.first_order),
          paying: num(funnelRow[0]?.paying),
          median_days_to_first_order: median == null ? null : Math.round(median * 10) / 10,
        },
        revenue: {
          months,
          new_month_aed: round2(newThisMonthAed),
          new_month_companies: newThisMonth.size,
          lost_month_aed: round2(lostAed),
          lost_month_companies: cancelledMonth.length,
          mrr_aed: mrr.aed,
          avg_per_company_aed: mrr.companies ? round2(mrr.aed / mrr.companies) : 0,
        },
        signups: newest,
        system: await systemStrip(),
      },
    });
  } catch (err) {
    console.error('[SA console] home:', err);
    res.status(500).json({ success: false, error: 'Failed to load the home page' });
  }
});

// ─── Sidebar numbers and the top bar's status chip (polled every minute) ──

router.get('/console/nav-counts', async (req, res) => {
  try {
    await ensureBillingSchema();
    // A limited super admin: only their companies' trials ending today; no inbox, payments or system
    if (req.saScope?.limited) {
      const own = scopeSql(req.saScope);
      const [co] = await query(`SELECT SUM(${BUCKET} = 'trial' AND COALESCE(s.trial_end, t.trial_ends_at) BETWEEN NOW() AND DATE_ADD(NOW(), INTERVAL 24 HOUR)) AS trials
                                  FROM tenants t ${LATEST_SUB} WHERE ${own.sql}`, own.params);
      res.set('Cache-Control', 'private, no-cache');
      return res.json({ success: true, data: { companies: num(co?.trials), inbox: 0, system_ok: true, system: {} } });
    }
    const [co, s, w, d] = await Promise.all([
      query(`SELECT SUM(${BUCKET} = 'trial' AND COALESCE(s.trial_end, t.trial_ends_at) BETWEEN NOW() AND DATE_ADD(NOW(), INTERVAL 24 HOUR)) AS trials,
                    SUM(${BUCKET} = 'payment_issue') AS issues
               FROM tenants t ${LATEST_SUB}`),
      safe(() => query("SELECT COUNT(*) AS n FROM support_tickets WHERE status = 'open'"), [{ n: 0 }]),
      safe(() => query("SELECT COUNT(*) AS n FROM landing_contacts WHERE status = 'new'"), [{ n: 0 }]),
      safe(() => query("SELECT COUNT(*) AS n FROM driver_applications WHERE status = 'pending'"), [{ n: 0 }]),
    ]);
    const sys = await systemStrip();
    res.set('Cache-Control', 'private, no-cache');
    res.json({
      success: true,
      data: {
        companies: num(co[0]?.trials) + num(co[0]?.issues),
        inbox: num(s[0]?.n) + num(w[0]?.n) + num(d[0]?.n),
        system_ok: sys.database.ok && sys.backup.ok !== false,
        system: { database: sys.database.ok, backup: sys.backup.ok },
      },
    });
  } catch (err) {
    console.error('[SA console] nav counts:', err.message);
    res.status(500).json({ success: false, error: 'Failed to load counts' });
  }
});

// ─── Bell ──────────────────────────────────────────────────────────────────

router.get('/console/alerts', async (req, res) => {
  try {
    await ensureBillingSchema();
    // A limited super admin: their companies' sign ups and trials that ended, nothing else
    if (req.saScope?.limited) {
      const own = scopeSql(req.saScope);
      const ownT = scopeSql(req.saScope, 'id');
      const [signups, ended] = await Promise.all([
        query(`SELECT id, name, city, created_at AS at, status FROM tenants WHERE created_at >= DATE_SUB(NOW(), INTERVAL 14 DAY) AND ${ownT.sql} ORDER BY created_at DESC LIMIT 20`, ownT.params),
        query(`SELECT t.id, t.name, COALESCE(s.trial_end, t.trial_ends_at) AS at FROM tenants t ${LATEST_SUB}
                WHERE COALESCE(s.trial_end, t.trial_ends_at) BETWEEN DATE_SUB(NOW(), INTERVAL 14 DAY) AND NOW()
                  AND ${BUCKET} IN ('trial', 'trial_ended') AND ${own.sql} LIMIT 20`, own.params),
      ]);
      const items = [
        ...signups.map(r => ({ id: `signup-${r.id}`, kind: 'signup', title: `${r.name} signed up`, sub: [r.city, r.status === 'pending_verification' ? 'not verified yet' : 'verified'].filter(Boolean).join(' · '), at: r.at, link: `/super-admin/companies/${r.id}` })),
        ...ended.map(r => ({ id: `ended-${r.id}-${new Date(r.at).getTime()}`, kind: 'trial_ended', title: `Trial ended: ${r.name}`, sub: 'No plan chosen yet', at: r.at, link: `/super-admin/companies/${r.id}` })),
      ].filter(i => i.at).sort((a, b) => new Date(b.at) - new Date(a.at)).slice(0, 40);
      res.set('Cache-Control', 'private, no-cache');
      return res.json({ success: true, data: items });
    }
    const [signups, issues, ended, tickets, messages, drivers] = await Promise.all([
      query(`SELECT id, name, city, created_at AS at, status FROM tenants WHERE created_at >= DATE_SUB(NOW(), INTERVAL 14 DAY) ORDER BY created_at DESC LIMIT 20`),
      query(`SELECT t.id, t.name, s.past_due_since AS at, s.currency, ${MONTHLY} AS monthly, s.plan
               FROM tenants t ${LATEST_SUB} WHERE ${BUCKET} = 'payment_issue' AND s.past_due_since >= DATE_SUB(NOW(), INTERVAL 14 DAY)`),
      query(`SELECT t.id, t.name, COALESCE(s.trial_end, t.trial_ends_at) AS at FROM tenants t ${LATEST_SUB}
              WHERE COALESCE(s.trial_end, t.trial_ends_at) BETWEEN DATE_SUB(NOW(), INTERVAL 14 DAY) AND NOW()
                AND ${BUCKET} IN ('trial', 'trial_ended') LIMIT 20`),
      safe(() => query(`SELECT id, subject, tenant_name, created_at AS at FROM support_tickets WHERE created_at >= DATE_SUB(NOW(), INTERVAL 14 DAY) ORDER BY created_at DESC LIMIT 20`), []),
      safe(() => query(`SELECT id, first_name, last_name, subject, created_at AS at FROM landing_contacts WHERE created_at >= DATE_SUB(NOW(), INTERVAL 14 DAY) ORDER BY created_at DESC LIMIT 20`), []),
      safe(() => query(`SELECT id, full_name, created_at AS at FROM driver_applications WHERE created_at >= DATE_SUB(NOW(), INTERVAL 14 DAY) ORDER BY created_at DESC LIMIT 20`), []),
    ]);
    const items = [
      ...signups.map(r => ({ id: `signup-${r.id}`, kind: 'signup', title: `${r.name} signed up`, sub: [r.city, r.status === 'pending_verification' ? 'not verified yet' : 'verified'].filter(Boolean).join(' · '), at: r.at, link: `/super-admin/companies/${r.id}` })),
      ...issues.map(r => ({ id: `pay-${r.id}-${new Date(r.at).getTime()}`, kind: 'payment_failed', title: `Payment failed: ${r.name}`, sub: `${planName(r.plan)}, ${r.currency || 'AED'} ${round2(r.monthly)}`, at: r.at, link: `/super-admin/companies/${r.id}` })),
      ...ended.map(r => ({ id: `ended-${r.id}-${new Date(r.at).getTime()}`, kind: 'trial_ended', title: `Trial ended: ${r.name}`, sub: 'No plan chosen yet', at: r.at, link: `/super-admin/companies/${r.id}` })),
      ...tickets.map(r => ({ id: `ticket-${r.id}`, kind: 'ticket', title: `New ticket: ${r.subject}`, sub: r.tenant_name || '', at: r.at, link: `/super-admin/tickets/${r.id}` })),
      ...messages.map(r => ({ id: `msg-${r.id}`, kind: 'message', title: `Website message from ${[r.first_name, r.last_name].filter(Boolean).join(' ') || 'a visitor'}`, sub: r.subject || '', at: r.at, link: `/super-admin/inbox?item=website-${r.id}` })),
      ...drivers.map(r => ({ id: `driver-${r.id}`, kind: 'driver_application', title: `Driver application: ${r.full_name}`, sub: '', at: r.at, link: `/super-admin/inbox?item=driver-${r.id}` })),
    ].filter(i => i.at).sort((a, b) => new Date(b.at) - new Date(a.at)).slice(0, 40);
    res.set('Cache-Control', 'private, no-cache');
    res.json({ success: true, data: items });
  } catch (err) {
    console.error('[SA console] alerts:', err);
    res.status(500).json({ success: false, error: 'Failed to load alerts' });
  }
});

// ─── Companies ─────────────────────────────────────────────────────────────

const COMPANY_TABS = {
  all: null, unverified: ['unverified'], trial: ['trial'], paying: ['paying'], payment_issue: ['payment_issue'],
  trial_ended: ['trial_ended'], blocked: ['blocked'], cancelled: ['cancelled'], active: ['active'],
};

// A limited super admin's tabs: paying and payment issue are part of active (no billing for them)
const ON_PLAN = ['active', 'paying', 'payment_issue'];
const LIMITED_TABS = { ...COMPANY_TABS, active: ON_PLAN, paying: ON_PLAN, payment_issue: ON_PLAN };

router.get('/console/companies', async (req, res) => {
  try {
    await ensureBillingSchema();
    const limited = !!req.saScope?.limited;
    const TABS = limited ? LIMITED_TABS : COMPANY_TABS;
    const own = scopeSql(req.saScope);
    const ownT = scopeSql(req.saScope, 'id');
    const tab = TABS[req.query.tab] !== undefined ? req.query.tab : 'all';
    const q = String(req.query.q || '').trim().slice(0, 100);
    const country = String(req.query.country || '').trim().slice(0, 100);
    const plan = String(req.query.plan || '').trim().slice(0, 40);
    const signed = String(req.query.signed || '');
    const sort = ['created', 'name', 'last_active', 'orders'].includes(req.query.sort) ? req.query.sort : 'created';
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 25, 1), 100);
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const monthStart = sqlDate(firstOfMonthUtc());

    const where = ['1=1'];
    const params = [];
    if (TABS[tab]) { where.push(`${BUCKET} IN (${TABS[tab].map(() => '?').join(',')})`); params.push(...TABS[tab]); }
    if (q) {
      where.push(`(t.name LIKE ? OR t.email LIKE ? OR t.phone LIKE ? OR t.slug LIKE ? OR EXISTS (SELECT 1 FROM users u2 WHERE u2.tenant_id = t.id AND (u2.email LIKE ? OR u2.full_name LIKE ? OR u2.phone LIKE ?)))`);
      const like = `%${q}%`;
      params.push(like, like, like, like, like, like, like);
    }
    if (country) { where.push('t.country = ?'); params.push(country); }
    if (plan) { where.push(plan === 'none' ? '(s.id IS NULL OR s.plan = \'trial\')' : 's.plan = ?'); if (plan !== 'none') params.push(plan); }
    if (signed === '7d') where.push('t.created_at >= DATE_SUB(NOW(), INTERVAL 7 DAY)');
    else if (signed === '30d') where.push('t.created_at >= DATE_SUB(NOW(), INTERVAL 30 DAY)');
    else if (signed === '90d') where.push('t.created_at >= DATE_SUB(NOW(), INTERVAL 90 DAY)');
    if (limited) { where.push(own.sql); params.push(...own.params); } // last: the tab stays at [1] with its params first

    // Counts per tab, with the same search and filters (not the tab)
    const filterWhere = where.filter((_, i) => !(TABS[tab] && i === 1));
    const filterParams = TABS[tab] ? params.slice(TABS[tab].length) : params;

    const ORDER = {
      created: 't.created_at DESC',
      name: 't.name ASC',
      last_active: 'last_active IS NULL, last_active DESC',
      orders: 'orders_month DESC',
    }[sort];

    const [rows, total, tabCounts, countries, numbers] = await Promise.all([
      query(
        `SELECT t.id, t.name, t.email, t.phone, t.city, t.country, t.created_at, t.status AS tenant_status,
                ${BUCKET} AS bucket,
                s.plan, s.status AS sub_status, s.billing_cycle, s.currency AS sub_currency,
                s.price_monthly, s.price_yearly, s.current_period_end, s.past_due_since, s.cancel_at_period_end,
                COALESCE(s.trial_end, t.trial_ends_at) AS trial_ends_at,
                p.max_orders_per_month AS plan_limit,
                (SELECT COUNT(*) FROM orders o WHERE o.tenant_id = t.id AND o.created_at >= ?) AS orders_month,
                (SELECT MAX(u.last_login_at) FROM users u WHERE u.tenant_id = t.id) AS last_login_at,
                GREATEST(COALESCE((SELECT MAX(u.last_login_at) FROM users u WHERE u.tenant_id = t.id), '1970-01-01'),
                         COALESCE((SELECT MAX(o.created_at) FROM orders o WHERE o.tenant_id = t.id), '1970-01-01')) AS last_active,
                (SELECT u.full_name FROM users u WHERE u.tenant_id = t.id AND u.is_owner = 1 ORDER BY u.id LIMIT 1) AS owner_name,
                (SELECT u.email FROM users u WHERE u.tenant_id = t.id AND u.is_owner = 1 ORDER BY u.id LIMIT 1) AS owner_email,
                (SELECT u.phone FROM users u WHERE u.tenant_id = t.id AND u.is_owner = 1 ORDER BY u.id LIMIT 1) AS owner_phone
           FROM tenants t ${LATEST_SUB}
           LEFT JOIN plans p ON ${PLAN_JOIN}
          WHERE ${where.join(' AND ')}
          ORDER BY ${ORDER}
          LIMIT ${limit} OFFSET ${(page - 1) * limit}`,
        [monthStart, ...params]),
      query(`SELECT COUNT(*) AS n FROM tenants t ${LATEST_SUB} WHERE ${where.join(' AND ')}`, params),
      query(`SELECT ${BUCKET} AS bucket, COUNT(*) AS n FROM tenants t ${LATEST_SUB} WHERE ${filterWhere.join(' AND ')} GROUP BY bucket`, filterParams),
      query(`SELECT country, COUNT(*) AS n FROM tenants WHERE country IS NOT NULL AND country <> '' AND ${ownT.sql} GROUP BY country ORDER BY n DESC`, ownT.params),
      query(`SELECT
               SUM(${BUCKET} = 'trial' AND COALESCE(s.trial_end, t.trial_ends_at) BETWEEN NOW() AND DATE_ADD(NOW(), INTERVAL 24 HOUR)) AS trials_today,
               SUM(${BUCKET} = 'payment_issue') AS payment_issue,
               SUM(t.created_at >= DATE_SUB(NOW(), INTERVAL 7 DAY)) AS signed_week,
               SUM(t.created_at >= DATE_SUB(NOW(), INTERVAL 7 DAY) AND t.status <> 'pending_verification') AS signed_week_verified,
               (SELECT COUNT(DISTINCT o.tenant_id) FROM orders o WHERE o.created_at >= CURDATE() AND ${scopeSql(req.saScope, 'o.tenant_id').sql}) AS active_today
             FROM tenants t ${LATEST_SUB} WHERE ${own.sql}`, [...scopeSql(req.saScope, 'o.tenant_id').params, ...own.params]),
    ]);

    const atRisk = limited ? [] : await query(
      `SELECT s.currency, ${MONTHLY} AS monthly FROM tenants t ${LATEST_SUB} WHERE ${BUCKET} = 'payment_issue'`);

    const counts = Object.fromEntries(Object.keys(COMPANY_TABS).map(k => [k, 0]));
    for (const r of tabCounts) {
      const b = limited ? limitedBucket(r.bucket) : r.bucket;
      counts[b] = (counts[b] || 0) + num(r.n); counts.all += num(r.n);
    }

    res.set('Cache-Control', 'private, no-cache');
    res.json({
      success: true,
      data: rows.map(r => ({
        ...r,
        plan_name: r.bucket === 'trial' || r.plan === 'trial' ? 'Trial' : (r.plan ? planName(r.plan) : 'No plan'),
        plan_limit: r.plan === 'trial' || !r.plan || r.bucket === 'trial' ? TRIAL_MAX_ORDERS : (num(r.plan_limit) || null),
        orders_month: num(r.orders_month),
        last_active: r.last_active && new Date(r.last_active).getUTCFullYear() > 1970 ? r.last_active : null,
        lock_at: r.past_due_since ? new Date(new Date(r.past_due_since).getTime() + PAST_DUE_LOCK_DAYS * 86400000) : null,
      })).map(r => (limited ? withoutMoney(r) : r)),
      total: num(total[0]?.n),
      page, limit,
      counts,
      countries: countries.map(c => ({ country: c.country, count: num(c.n) })),
      numbers: {
        trials_end_today: num(numbers[0]?.trials_today),
        payment_issue: limited ? 0 : num(numbers[0]?.payment_issue),
        at_risk_aed: round2(atRisk.reduce((sum, r) => sum + toAed(r.monthly, r.currency), 0)),
        signed_week: num(numbers[0]?.signed_week),
        signed_week_verified: num(numbers[0]?.signed_week_verified),
        active_today: num(numbers[0]?.active_today),
      },
    });
  } catch (err) {
    console.error('[SA console] companies:', err);
    res.status(500).json({ success: false, error: 'Failed to load companies' });
  }
});

router.get('/console/companies/:id', async (req, res) => {
  try {
    await ensureBillingSchema();
    const id = parseInt(req.params.id, 10);
    if (!id) return res.status(400).json({ success: false, error: 'Bad company id' });
    const monthStart = sqlDate(firstOfMonthUtc());
    const [company] = await query(
      `SELECT t.id, t.name, t.slug, t.email, t.phone, t.city, t.country, t.currency, t.timezone, t.logo_url,
              t.created_at, t.status AS tenant_status, ${BUCKET} AS bucket,
              s.id AS sub_id, s.plan, s.status AS sub_status, s.billing_cycle, s.currency AS sub_currency,
              s.price_monthly, s.price_yearly, s.current_period_end, s.past_due_since, s.cancel_at_period_end,
              s.stripe_customer_id, s.stripe_subscription_id, s.offer_ends_at,
              COALESCE(s.trial_end, t.trial_ends_at) AS trial_ends_at, p.max_orders_per_month AS plan_limit
         FROM tenants t ${LATEST_SUB} LEFT JOIN plans p ON ${PLAN_JOIN}
        WHERE t.id = ?`, [id]);
    if (!company) return res.status(404).json({ success: false, error: 'Company not found' });

    const count = async (sql, params = [id]) => num((await safe(() => query(sql, params), [{ n: 0 }]))[0]?.n);
    const [ordersMonth, deliveredMonth, failedMonth, inProgress, ordersTotal, drivers, driversOnline, merchants,
      merchantsWeek, zones, pricing, team, activity, saActivity] = await Promise.all([
      count('SELECT COUNT(*) AS n FROM orders WHERE tenant_id = ? AND created_at >= ?', [id, monthStart]),
      count("SELECT COUNT(*) AS n FROM orders WHERE tenant_id = ? AND status = 'delivered' AND created_at >= ?", [id, monthStart]),
      count("SELECT COUNT(*) AS n FROM orders WHERE tenant_id = ? AND status IN ('failed', 'returned', 'cancelled') AND created_at >= ?", [id, monthStart]),
      count("SELECT COUNT(*) AS n FROM orders WHERE tenant_id = ? AND status NOT IN ('delivered', 'failed', 'returned', 'cancelled', 'pending', 'confirmed')"),
      count('SELECT COUNT(*) AS n FROM orders WHERE tenant_id = ?'),
      count('SELECT COUNT(*) AS n FROM drivers WHERE tenant_id = ? AND is_active = 1'),
      count("SELECT COUNT(*) AS n FROM drivers WHERE tenant_id = ? AND is_active = 1 AND status IN ('available', 'busy', 'on_delivery')"),
      count('SELECT COUNT(*) AS n FROM clients WHERE tenant_id = ? AND is_active = 1'),
      count('SELECT COUNT(*) AS n FROM clients WHERE tenant_id = ? AND is_active = 1 AND created_at >= DATE_SUB(NOW(), INTERVAL 7 DAY)'),
      count('SELECT COUNT(*) AS n FROM zones WHERE tenant_id = ?'),
      count('SELECT COUNT(*) AS n FROM pricing_rules WHERE tenant_id = ?'),
      query(`SELECT id, full_name, username, email, phone, role, is_owner, is_active, last_login_at, created_at
               FROM users WHERE tenant_id = ? ORDER BY is_owner DESC, is_active DESC, last_login_at DESC LIMIT 50`, [id]),
      safe(() => query(`SELECT al.id, al.action, al.entity_type, al.created_at, u.full_name AS user_name
                          FROM audit_logs al LEFT JOIN users u ON u.id = al.user_id
                         WHERE al.tenant_id = ? ORDER BY al.created_at DESC LIMIT 12`, [id]), []),
      safe(() => query(`SELECT id, admin_name, action, details, created_at FROM sa_audit_logs
                         WHERE entity_type = 'tenant' AND entity_id = ? ORDER BY created_at DESC LIMIT 12`, [id]), []),
    ]);
    const owner = team.find(u => u.is_owner) || team.find(u => u.role === 'admin') || null;
    const isTrial = company.bucket === 'trial' || company.plan === 'trial' || !company.plan;
    const limited = !!req.saScope?.limited;

    const data = {
      company: {
        ...company,
        plan_name: isTrial && company.bucket !== 'paying' ? 'Trial' : planName(company.plan),
        plan_limit: isTrial && company.bucket !== 'paying' ? TRIAL_MAX_ORDERS : (num(company.plan_limit) || null),
        lock_at: company.past_due_since ? new Date(new Date(company.past_due_since).getTime() + PAST_DUE_LOCK_DAYS * 86400000) : null,
        has_card: !!company.stripe_subscription_id,
      },
      owner,
      usage: {
        orders_month: ordersMonth, delivered_month: deliveredMonth, failed_month: failedMonth, in_progress: inProgress,
        orders_total: ordersTotal, drivers, drivers_online: driversOnline, merchants, merchants_week: merchantsWeek,
      },
      // The same six steps as the company's own checklist (GET /api/dashboard/setup-status)
      setup: [
        { key: 'phone', label: 'Company phone', done: !!String(company.phone || '').trim(), detail: company.phone || 'Not added yet' },
        { key: 'zone', label: 'Delivery areas', done: zones > 0, detail: zones ? `${zones} area${zones === 1 ? '' : 's'}` : 'No areas yet' },
        { key: 'pricing', label: 'Prices', done: pricing > 0, detail: pricing ? `${pricing} price rule${pricing === 1 ? '' : 's'}` : 'No prices yet' },
        { key: 'driver', label: 'Drivers', done: drivers > 0, detail: drivers ? `${drivers} driver${drivers === 1 ? '' : 's'}` : 'No drivers yet' },
        { key: 'merchant', label: 'Merchants', done: merchants > 0, detail: merchants ? `${merchants} merchant${merchants === 1 ? '' : 's'}` : 'No merchants yet' },
        { key: 'order', label: 'First order', done: ordersTotal > 0, detail: ordersTotal ? `${ordersTotal.toLocaleString('en-US')} orders so far` : 'No orders yet' },
      ],
      team: team.map(u => ({ ...u, is_owner: !!u.is_owner, is_active: !!u.is_active })),
      activity: [
        ...activity.map(a => ({ id: `t-${a.id}`, by: a.user_name || 'Someone in the company', what: a.action, entity: a.entity_type, at: a.created_at, platform: false })),
        ...saActivity.map(a => ({ id: `p-${a.id}`, by: a.admin_name || 'Platform team', what: a.action, details: a.details, at: a.created_at, platform: true })),
      ].sort((x, y) => new Date(y.at) - new Date(x.at)).slice(0, 15),
    };
    if (limited) {
      // No money and no orders for a limited super admin: the counts stay, the activity about orders or money goes
      data.company = withoutMoney(data.company);
      data.activity = data.activity
        .filter(a => !ORDER_OR_MONEY.test(String(a.what || '')) && !ORDER_OR_MONEY.test(String(a.entity || '')))
        .map(({ details, ...a }) => a);
    }

    res.set('Cache-Control', 'private, no-cache');
    res.json({ success: true, data });
  } catch (err) {
    console.error('[SA console] company:', err);
    res.status(500).json({ success: false, error: 'Failed to load the company' });
  }
});

// ─── Notes (only the platform team sees them) ──────────────────────────────

let notesReady = null;
const ensureNotes = () => (notesReady ||= execute(`CREATE TABLE IF NOT EXISTS sa_company_notes (
    id INT AUTO_INCREMENT PRIMARY KEY,
    tenant_id INT NOT NULL,
    admin_id INT,
    admin_name VARCHAR(200),
    body TEXT NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_tenant (tenant_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`).catch((e) => { notesReady = null; throw e; }));

router.get('/console/companies/:id/notes', async (req, res) => {
  try {
    await ensureNotes();
    const rows = await query('SELECT id, admin_id, admin_name, body, created_at FROM sa_company_notes WHERE tenant_id = ? ORDER BY created_at DESC LIMIT 100', [parseInt(req.params.id, 10) || 0]);
    res.json({ success: true, data: rows });
  } catch (err) {
    console.error('[SA console] notes:', err.message);
    res.status(500).json({ success: false, error: 'Failed to load notes' });
  }
});

router.post('/console/companies/:id/notes', async (req, res) => {
  try {
    await ensureNotes();
    const id = parseInt(req.params.id, 10) || 0;
    const body = String(req.body?.body || '').trim().slice(0, 4000);
    if (!body) return res.status(400).json({ success: false, error: 'Write the note first' });
    const [t] = await query('SELECT id FROM tenants WHERE id = ?', [id]);
    if (!t) return res.status(404).json({ success: false, error: 'Company not found' });
    const r = await execute('INSERT INTO sa_company_notes (tenant_id, admin_id, admin_name, body) VALUES (?, ?, ?, ?)',
      [id, req.superAdmin.id, req.superAdmin.full_name || req.superAdmin.username, body]);
    await logAudit(req, 'company_note_added', 'tenant', id, {});
    const [row] = await query('SELECT id, admin_name, body, created_at FROM sa_company_notes WHERE id = ?', [r.insertId]);
    res.json({ success: true, data: row });
  } catch (err) {
    console.error('[SA console] add note:', err.message);
    res.status(500).json({ success: false, error: 'Failed to save the note' });
  }
});

/* ── Start fresh (owner, Nov 23 2026): a company's orders, drivers, shippers and money records removed, a full backup first;
   its staff, zones, hubs, settings and integrations stay (lib/company-reset.js) ── */
router.get('/console/companies/:id/start-fresh', async (req, res) => {
  try {
    res.json({ success: true, data: await resetPreview(parseInt(req.params.id, 10) || 0, req.query.remove) });
  } catch (err) {
    if (err instanceof ResetError) return res.status(err.status).json({ success: false, code: err.code, error: err.message });
    console.error('[SA console] start fresh preview:', err.message);
    res.status(500).json({ success: false, error: 'Could not read the company' });
  }
});
router.post('/console/companies/:id/start-fresh', async (req, res) => {
  const id = parseInt(req.params.id, 10) || 0;
  try {
    const admin = { id: req.superAdmin.id, name: req.superAdmin.full_name || req.superAdmin.username };
    const out = await resetCompany({ tenantId: id, confirm: req.body?.confirm, admin, remove: req.body?.remove });
    await logAudit(req, 'company_start_fresh', 'tenant', id, { remove: out.remove.join(','), rows: out.rows, backup: out.backup, removed: out.removed.map((r) => `${r.table}:${r.rows}`).join(' ') });
    const what = { orders: 'orders and money records', drivers: 'drivers and their logins', shippers: 'shippers and their logins' };
    const kept = ['drivers', 'shippers'].filter((x) => !out.remove.includes(x));
    await ensureNotes().then(() => execute('INSERT INTO sa_company_notes (tenant_id, admin_id, admin_name, body) VALUES (?, ?, ?, ?)',
      [id, admin.id, admin.name, `Started fresh: ${out.rows} rows removed (${out.remove.map((x) => what[x]).join(', ')})${kept.length ? `; kept the ${kept.join(' and ')}` : ''}. Backup on the server: ${out.backup}`])).catch(() => {});
    console.log(`[SA console] company ${id} started fresh by ${admin.name}: ${out.rows} rows, backup ${out.backup}`);
    res.json({ success: true, data: out });
  } catch (err) {
    if (err instanceof ResetError) return res.status(err.status).json({ success: false, code: err.code, error: err.message });
    console.error('[SA console] start fresh:', err.message);
    res.status(500).json({ success: false, error: 'Nothing was removed: the reset stopped. Try again, or ask for help.' });
  }
});

router.delete('/console/companies/:id/notes/:noteId', async (req, res) => {
  try {
    await ensureNotes();
    // A limited super admin deletes only their own notes (lib/super-admin-scope.js)
    const own = req.saScope?.limited ? ' AND admin_id = ?' : '';
    const r = await execute(`DELETE FROM sa_company_notes WHERE id = ? AND tenant_id = ?${own}`,
      [parseInt(req.params.noteId, 10) || 0, parseInt(req.params.id, 10) || 0, ...(own ? [req.saScope.adminId] : [])]);
    if (!r.affectedRows) return res.status(404).json({ success: false, error: 'Note not found' });
    await logAudit(req, 'company_note_deleted', 'tenant', parseInt(req.params.id, 10) || 0, {});
    res.json({ success: true });
  } catch (err) {
    console.error('[SA console] delete note:', err.message);
    res.status(500).json({ success: false, error: 'Failed to delete the note' });
  }
});

// ─── Inbox ─────────────────────────────────────────────────────────────────

// Trial requests are not in the Inbox: the old start-trial form is gone (public-api.js answers 410), so trial_requests
// only logs signups ('pending_verification' then 'activated'), which Companies shows as Not verified or On trial.

router.get('/console/inbox', async (req, res) => {
  try {
    const tab = ['open', 'support', 'website', 'drivers', 'done'].includes(req.query.tab) ? req.query.tab : 'open';
    const done = tab === 'done';
    const want = (k) => tab === 'open' || done || tab === k;

    const [tickets, website, drivers] = await Promise.all([
      want('support') ? safe(() => query(
        `SELECT id, tenant_id, tenant_name, user_name, subject, description, priority, status, assigned_name, created_at, updated_at
           FROM support_tickets WHERE status ${done ? "IN ('resolved', 'closed')" : "IN ('open', 'in_progress', 'waiting')"}
          ORDER BY created_at DESC LIMIT 100`), []) : [],
      want('website') ? safe(() => query(
        `SELECT * FROM landing_contacts WHERE status ${done ? "IN ('replied', 'archived')" : "IN ('new', 'read')"}
          ORDER BY created_at DESC LIMIT 100`), []) : [],
      want('drivers') ? safe(() => query(
        `SELECT id, full_name, email, phone, vehicle_type, preferred_company, notes, status, created_at
           FROM driver_applications WHERE status ${done ? "IN ('approved', 'rejected')" : "= 'pending'"}
          ORDER BY created_at DESC LIMIT 100`), []) : [],
    ]);

    const name = (...p) => p.filter(Boolean).join(' ').trim();
    const items = [
      ...tickets.map(t => ({
        key: `support-${t.id}`, kind: 'support', id: t.id, from: t.user_name || t.tenant_name || 'A company', org: t.tenant_name || '',
        tenant_id: t.tenant_id, subject: t.subject, body: t.description || '', status: t.status, priority: t.priority,
        unread: t.status === 'open', at: t.created_at, assigned: t.assigned_name || null,
      })),
      ...website.map(c => {
        const company = /Company:\s*([^\n]+)/i.exec(c.message || '')?.[1]?.trim() || '';
        return {
          key: `website-${c.id}`, kind: 'website', id: c.id, from: name(c.first_name, c.last_name) || c.email || 'A visitor',
          org: company, email: c.email, phone: c.phone, subject: c.subject || 'Website message', body: c.message || '',
          status: c.status, unread: c.status === 'new', at: c.created_at, source: c.source || null,
        };
      }),
      ...drivers.map(d => ({
        key: `driver-${d.id}`, kind: 'driver', id: d.id, from: d.full_name || 'A driver', org: [d.vehicle_type, d.preferred_company].filter(Boolean).join(' · '),
        email: d.email, phone: d.phone, subject: d.preferred_company ? `Wants to drive for ${d.preferred_company}` : 'Wants to drive with a company',
        body: d.notes || '', status: d.status, unread: d.status === 'pending', at: d.created_at,
      })),
    ].sort((a, b) => new Date(b.at) - new Date(a.at));

    // Counts of open items per source, for the tabs
    const [cS, cW, cD] = await Promise.all([
      safe(() => query("SELECT COUNT(*) AS n FROM support_tickets WHERE status IN ('open', 'in_progress', 'waiting')"), [{ n: 0 }]),
      safe(() => query("SELECT COUNT(*) AS n FROM landing_contacts WHERE status IN ('new', 'read')"), [{ n: 0 }]),
      safe(() => query("SELECT COUNT(*) AS n FROM driver_applications WHERE status = 'pending'"), [{ n: 0 }]),
    ]);
    const counts = { support: num(cS[0]?.n), website: num(cW[0]?.n), drivers: num(cD[0]?.n) };
    counts.open = counts.support + counts.website + counts.drivers;

    // Is there already a company for this email or phone? ("Make it a company" or "Open company")
    const emails = [...new Set(items.map(i => String(i.email || '').toLowerCase()).filter(Boolean))].slice(0, 200);
    let known = new Map();
    if (emails.length) {
      const rows = await safe(() => query(
        `SELECT LOWER(u.email) AS email, u.tenant_id, t.name FROM users u JOIN tenants t ON t.id = u.tenant_id
          WHERE LOWER(u.email) IN (${emails.map(() => '?').join(',')})`, emails), []);
      known = new Map(rows.map(r => [r.email, { id: r.tenant_id, name: r.name }]));
    }
    for (const it of items) {
      if (it.kind === 'support' && it.tenant_id) it.company = { id: it.tenant_id, name: it.org };
      else if (it.email) it.company = known.get(String(it.email).toLowerCase()) || null;
    }

    res.set('Cache-Control', 'private, no-cache');
    res.json({ success: true, data: items, counts });
  } catch (err) {
    console.error('[SA console] inbox:', err);
    res.status(500).json({ success: false, error: 'Failed to load the inbox' });
  }
});

router.patch('/console/inbox/:kind/:id', async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10) || 0;
    const status = String(req.body?.status || '');
    if (req.params.kind === 'website') {
      if (!['new', 'read', 'replied', 'archived'].includes(status)) return res.status(400).json({ success: false, error: 'Unknown status' });
      const r = await execute('UPDATE landing_contacts SET status = ? WHERE id = ?', [status, id]);
      if (!r.affectedRows) return res.status(404).json({ success: false, error: 'Message not found' });
      await logAudit(req, 'landing_contact_updated', 'landing_contact', id, { status });
      return res.json({ success: true });
    }
    return res.status(400).json({ success: false, error: 'Tickets and driver applications are changed on their own pages' });
  } catch (err) {
    console.error('[SA console] inbox update:', err.message);
    res.status(500).json({ success: false, error: 'Failed to update' });
  }
});

// ─── Billing overview ──────────────────────────────────────────────────────

router.get('/console/billing', async (req, res) => {
  try {
    await ensureBillingSchema();
    const now = new Date();
    const m = /^(\d{4})-(\d{2})$/.exec(String(req.query.month || ''));
    const start = m ? new Date(Date.UTC(+m[1], +m[2] - 1, 1)) : firstOfMonthUtc(now);
    const end = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1));
    const prevStart = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() - 1, 1));

    const all = (await paidInvoicesSince(prevStart)).filter(i => i.paid_at < end);
    const month = all.filter(i => i.paid_at >= start);
    const prev = all.filter(i => i.paid_at < start);
    const sum = (list) => round2(list.reduce((s, i) => s + i.aed, 0));

    const byCurrency = {};
    for (const i of month) {
      const c = (byCurrency[i.currency] ||= { currency: i.currency, amount: 0, aed: 0, companies: new Set() });
      c.amount += i.amount; c.aed += i.aed; c.companies.add(i.tenant_id);
    }

    const [changes, cancelled, issues, invoices, mrr] = await Promise.all([
      safe(() => query(
        `SELECT pi.tenant_id, t.name, JSON_UNQUOTE(JSON_EXTRACT(pi.notes, '$.type')) AS type,
                JSON_UNQUOTE(JSON_EXTRACT(pi.notes, '$.previous_plan')) AS previous_plan,
                JSON_UNQUOTE(JSON_EXTRACT(pi.notes, '$.new_plan')) AS new_plan, pi.created_at
           FROM platform_invoices pi JOIN tenants t ON t.id = pi.tenant_id
          WHERE pi.notes IS NOT NULL AND JSON_VALID(pi.notes)
            AND JSON_UNQUOTE(JSON_EXTRACT(pi.notes, '$.type')) IN ('proration_upgrade', 'proration_change')
            AND pi.created_at >= ? AND pi.created_at < ?`,
        [sqlDate(start), sqlDate(end)]), []),
      query(`SELECT s.tenant_id, t.name, s.currency, ${MONTHLY} AS monthly, s.cancelled_at
               FROM subscriptions s JOIN tenants t ON t.id = s.tenant_id
              WHERE s.cancelled_at >= ? AND s.cancelled_at < ? AND s.plan <> 'trial'`, [sqlDate(start), sqlDate(end)]),
      query(`SELECT t.id, t.name, t.city, t.country, s.plan, s.billing_cycle, s.currency, ${MONTHLY} AS monthly, s.past_due_since,
                    s.stripe_customer_id
               FROM tenants t ${LATEST_SUB} WHERE ${BUCKET} = 'payment_issue' ORDER BY s.past_due_since ASC`),
      query(`SELECT pi.id, pi.invoice_number, pi.tenant_id, t.name, pi.currency, pi.status, pi.paid_at, pi.created_at, pi.due_date,
                    pi.payment_method, ${PAID_AMOUNT} AS amount
               FROM platform_invoices pi JOIN tenants t ON t.id = pi.tenant_id
              HAVING amount > 0 OR status IN ('sent', 'overdue')
              ORDER BY COALESCE(pi.paid_at, pi.created_at) DESC LIMIT 10`),
      mrrAed(),
    ]);

    const RANK = { trial: 0, starter: 1, professional: 2, growth: 2, enterprise: 3, self_hosted: 3 };
    const upgrades = changes.filter(c => (RANK[c.new_plan] ?? 0) > (RANK[c.previous_plan] ?? 0));
    const downgrades = changes.filter(c => (RANK[c.new_plan] ?? 0) < (RANK[c.previous_plan] ?? 0));
    const newCos = [...new Map(month.filter(i => i.is_first).map(i => [i.tenant_id, i])).values()];
    const newNames = newCos.length ? await query(`SELECT id, name FROM tenants WHERE id IN (${newCos.map(() => '?').join(',')})`, newCos.map(i => i.tenant_id)) : [];

    const thisTotal = sum(month);
    const prevTotal = sum(prev);
    res.set('Cache-Control', 'private, no-cache');
    res.json({
      success: true,
      data: {
        month: monthKey(start),
        numbers: {
          revenue_aed: thisTotal,
          revenue_prev_aed: prevTotal,
          change_pct: prevTotal > 0 ? Math.round(((thisTotal - prevTotal) / prevTotal) * 100) : null,
          paying: mrr.companies,
          mrr_aed: mrr.aed,
          avg_per_company_aed: mrr.companies ? round2(mrr.aed / mrr.companies) : 0,
          payment_issues: issues.length,
          at_risk_aed: round2(issues.reduce((s, r) => s + toAed(r.monthly, r.currency), 0)),
        },
        movements: {
          new: { count: newCos.length, aed: sum(month.filter(i => i.is_first)), names: newNames.map(n => n.name) },
          upgrades: { count: upgrades.length, names: upgrades.map(u => `${u.name}: ${planName(u.previous_plan)} to ${planName(u.new_plan)}`) },
          downgrades: { count: downgrades.length, names: downgrades.map(u => `${u.name}: ${planName(u.previous_plan)} to ${planName(u.new_plan)}`) },
          cancelled: { count: cancelled.length, aed: round2(cancelled.reduce((s, r) => s + toAed(r.monthly, r.currency), 0)), names: cancelled.map(c => c.name) },
          renewals: { aed: sum(month.filter(i => !i.is_first)) },
        },
        by_currency: Object.values(byCurrency).map(c => ({ currency: c.currency, amount: round2(c.amount), aed: round2(c.aed), companies: c.companies.size }))
          .sort((a, b) => b.aed - a.aed),
        rates: AED_PER_UNIT,
        payment_issues: issues.map(r => ({
          ...r, plan_name: planName(r.plan), monthly: round2(r.monthly), currency: r.currency || 'AED',
          lock_at: r.past_due_since ? new Date(new Date(r.past_due_since).getTime() + PAST_DUE_LOCK_DAYS * 86400000) : null,
        })),
        invoices: invoices.map(i => ({ ...i, amount: round2(i.amount) })),
      },
    });
  } catch (err) {
    console.error('[SA console] billing:', err);
    res.status(500).json({ success: false, error: 'Failed to load billing' });
  }
});

// ─── Orders on the platform (every company) ───────────────────────────────

const ORDER_GROUPS = {
  all: null,
  open: ['pending', 'confirmed', 'assigned', 'accepted', 'pickup_assigned', 'picked_up', 'at_warehouse', 'in_transit', 'delivery_assigned', 'out_for_delivery'],
  delivered: ['delivered', 'completed'],
  failed: ['failed', 'returned'],
  cancelled: ['cancelled'],
};

router.get('/console/orders', async (req, res) => {
  try {
    const group = ORDER_GROUPS[req.query.group] !== undefined ? req.query.group : 'all';
    const company = parseInt(req.query.company, 10) || null;
    const q = String(req.query.q || '').trim().slice(0, 100);
    const range = ['today', '7d', '30d', 'month', 'all'].includes(req.query.range) ? req.query.range : '30d';
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 200);
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);

    const where = ['1=1'];
    const params = [];
    if (company) { where.push('o.tenant_id = ?'); params.push(company); }
    if (range === 'today') where.push('o.created_at >= CURDATE()');
    else if (range === '7d') where.push('o.created_at >= DATE_SUB(NOW(), INTERVAL 7 DAY)');
    else if (range === '30d') where.push('o.created_at >= DATE_SUB(NOW(), INTERVAL 30 DAY)');
    else if (range === 'month') { where.push('o.created_at >= ?'); params.push(sqlDate(firstOfMonthUtc())); }
    if (q) {
      where.push('(o.order_number LIKE ? OR o.recipient_name LIKE ? OR o.recipient_phone LIKE ? OR o.tracking_token = ? OR t.name LIKE ?)');
      params.push(`%${q}%`, `%${q}%`, `%${q}%`, q, `%${q}%`);
    }
    const groupWhere = ORDER_GROUPS[group] ? `o.status IN (${ORDER_GROUPS[group].map(() => '?').join(',')})` : '1=1';
    const groupParams = ORDER_GROUPS[group] || [];
    const base = `FROM orders o JOIN tenants t ON t.id = o.tenant_id`;

    const caseGroup = `(CASE
      WHEN o.status IN (${ORDER_GROUPS.delivered.map(s => `'${s}'`).join(',')}) THEN 'delivered'
      WHEN o.status IN (${ORDER_GROUPS.failed.map(s => `'${s}'`).join(',')}) THEN 'failed'
      WHEN o.status = 'cancelled' THEN 'cancelled'
      ELSE 'open' END)`;

    const [rows, total, groups, byCompany] = await Promise.all([
      query(
        `SELECT o.id, o.order_number, o.tenant_id, t.name AS company, t.currency, t.country AS company_country,
                o.status, o.payment_method, o.cod_amount, o.delivery_fee, o.total_amount,
                o.recipient_name, o.recipient_phone, o.recipient_area, o.tracking_token,
                o.created_at, o.delivered_at,
                c.company_name AS merchant_company, c.full_name AS merchant_name, d.full_name AS driver_name
           ${base}
           LEFT JOIN clients c ON c.id = o.client_id AND c.tenant_id = o.tenant_id
           LEFT JOIN drivers d ON d.id = o.driver_id AND d.tenant_id = o.tenant_id
          WHERE ${where.join(' AND ')} AND ${groupWhere}
          ORDER BY o.created_at DESC, o.id DESC
          LIMIT ${limit} OFFSET ${(page - 1) * limit}`, [...params, ...groupParams]),
      query(`SELECT COUNT(*) AS n ${base} WHERE ${where.join(' AND ')} AND ${groupWhere}`, [...params, ...groupParams]),
      query(`SELECT ${caseGroup} AS g, COUNT(*) AS n ${base} WHERE ${where.join(' AND ')} GROUP BY g`, params),
      query(`SELECT o.tenant_id, t.name, COUNT(*) AS n ${base} WHERE ${where.join(' AND ')} AND ${groupWhere}
              GROUP BY o.tenant_id, t.name ORDER BY n DESC LIMIT 12`, [...params, ...groupParams]),
    ]);
    const counts = { all: 0, open: 0, delivered: 0, failed: 0, cancelled: 0 };
    for (const g of groups) { counts[g.g] = num(g.n); counts.all += num(g.n); }

    res.set('Cache-Control', 'private, no-cache');
    res.json({
      success: true,
      data: rows.map(r => ({
        ...r,
        merchant: r.merchant_company || r.merchant_name || null,
        cod_amount: round2(r.cod_amount), delivery_fee: round2(r.delivery_fee), total_amount: round2(r.total_amount),
      })),
      total: num(total[0]?.n), page, limit, counts,
      companies: byCompany.map(c => ({ id: c.tenant_id, name: c.name, count: num(c.n) })),
    });
  } catch (err) {
    console.error('[SA console] orders:', err);
    res.status(500).json({ success: false, error: 'Failed to load orders' });
  }
});

// ─── System ────────────────────────────────────────────────────────────────

router.get('/console/system', async (_req, res) => {
  try {
    const strip = await systemStrip();
    const backups = (latestBackup() || []).slice(0, 7).map(b => ({ name: b.name, at: b.at, size_mb: Math.round(b.size / 1e6) }));
    const [admins, lastLogins, impersonations, failed] = await Promise.all([
      query('SELECT id, full_name, username, email, last_login, two_step FROM super_admins WHERE is_active = 1').catch(() =>
        query('SELECT id, full_name, username, email, last_login FROM super_admins WHERE is_active = 1')),
      safe(() => query("SELECT admin_name, created_at, ip_address FROM sa_audit_logs WHERE action = 'super_admin_login' ORDER BY created_at DESC LIMIT 1"), []),
      safe(() => query("SELECT COUNT(*) AS n FROM sa_audit_logs WHERE action = 'impersonate_tenant' AND created_at >= DATE_SUB(NOW(), INTERVAL 7 DAY)"), [{ n: 0 }]),
      safe(() => query("SELECT COUNT(*) AS n FROM sa_audit_logs WHERE action = 'super_admin_login_failed' AND created_at >= DATE_SUB(NOW(), INTERVAL 7 DAY)"), [{ n: 0 }]),
    ]);
    res.set('Cache-Control', 'private, no-cache');
    res.json({
      success: true,
      data: {
        ...strip,
        node: process.version,
        memory_mb: Math.round(process.memoryUsage().rss / 1e6),
        backups,
        backup_dir_found: latestBackup() !== null,
        safety: {
          admins: admins.map(a => ({ id: a.id, name: a.full_name || a.username, email: a.email, last_login: a.last_login, two_step: !!a.two_step })),
          last_login: lastLogins[0] || null,
          impersonations_week: num(impersonations[0]?.n),
          failed_logins_week: num(failed[0]?.n),
        },
      },
    });
  } catch (err) {
    console.error('[SA console] system:', err);
    res.status(500).json({ success: false, error: 'Failed to load system status' });
  }
});

export default router;
