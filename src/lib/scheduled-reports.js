/**
 * Scheduled Email Reports (#58)
 * ─────────────────────────────
 * Uses node-cron to send daily / weekly summary report emails
 * to configured admin users.
 *
 * Schedules are stored in the `report_schedules` table.
 * Each tenant can have its own schedule.
 *
 * Schedules made on the redesigned Reports page (they have `sections`) send the chosen reports
 * at a day and time on the company's clock, as a PDF and/or CSV, worded in the language of whoever
 * set them up (`labels`), and every run is logged in report_schedule_sends. Older schedules keep
 * sending the classic summary at their cron time.
 */
import cron from 'node-cron';
import { query } from './database.js';
import { sendEmail, getTenantBranding } from './email.js';
import { reportEmail, money as moneyText } from './email-templates.js';
import { loadSubscription } from '../middleware/plan-gate.js';
import { buildReportPdf, rangeLabel, moneyFmt } from './report-pdf.js';
import { validTimeZone, localDate, localMidnight, dayKey, weekdayOf } from './report-period.js';
import { codCashSql } from './cod-cash.js';

const jobs = new Map(); // tenantId → cron.ScheduledTask

/* ── Helper: run report SQL for a tenant ─────────────────────── */
async function generateReportData(tenantId, days = 1) {
  // cod_pending = delivered COD not settled yet. orders.cod_collected is 0 = not collected,
  // 1 = collected, 2 = settled, as on the COD page (there is no cod_settled column; the report
  // failed every day on it)
  const [totals] = await query(
    `SELECT
       COUNT(*) as total_orders,
       SUM(CASE WHEN status = 'delivered' THEN 1 ELSE 0 END) as delivered,
       SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) as failed,
       COALESCE(SUM(CASE WHEN status = 'delivered' THEN delivery_fee - COALESCE(discount, 0) ELSE 0 END), 0) as revenue,
       COALESCE(SUM(CASE WHEN payment_method = 'cod' AND status = 'delivered' THEN ${codCashSql('orders')} ELSE 0 END), 0) as cod_collected,
       COALESCE(SUM(CASE WHEN payment_method = 'cod' AND status = 'delivered' AND COALESCE(cod_collected, 0) < 2 THEN ${codCashSql('orders')} ELSE 0 END), 0) as cod_pending
     FROM orders
     WHERE tenant_id = ? AND created_at >= DATE_SUB(NOW(), INTERVAL ? DAY)`,
    [tenantId, days]
  );

  const topZones = await query(
    `SELECT z.name as zone, COUNT(o.id) as orders,
            SUM(CASE WHEN o.status = 'delivered' THEN 1 ELSE 0 END) as delivered
     FROM orders o JOIN zones z ON o.zone_id = z.id
     WHERE o.tenant_id = ? AND o.created_at >= DATE_SUB(NOW(), INTERVAL ? DAY)
     GROUP BY z.id ORDER BY orders DESC LIMIT 5`,
    [tenantId, days]
  );

  const topDrivers = await query(
    `SELECT d.full_name, COUNT(o.id) as deliveries,
            SUM(CASE WHEN o.status = 'delivered' THEN 1 ELSE 0 END) as delivered
     FROM orders o JOIN drivers d ON o.driver_id = d.id
     WHERE o.tenant_id = ? AND o.created_at >= DATE_SUB(NOW(), INTERVAL ? DAY)
     GROUP BY d.id ORDER BY deliveries DESC LIMIT 5`,
    [tenantId, days]
  );

  return {
    total_orders: totals.total_orders || 0,
    delivered: parseInt(totals.delivered) || 0,
    failed: parseInt(totals.failed) || 0,
    revenue: parseFloat(totals.revenue) || 0,
    cod_collected: parseFloat(totals.cod_collected) || 0,
    cod_pending: parseFloat(totals.cod_pending) || 0,
    successRate: totals.total_orders > 0
      ? ((parseInt(totals.delivered) / totals.total_orders) * 100).toFixed(1)
      : '0.0',
    topZones,
    topDrivers,
  };
}

/* ── Build HTML email body (classic schedules; email kit, Figma weekly report 291:148) ── */
function buildReportHTML(data, periodLabel, branding, currency = 'AED') {
  const n = (v) => Number(v || 0).toLocaleString('en-US');
  return reportEmail({
    lang: 'en',
    branding,
    title: `${periodLabel} delivery report`,
    range: `${branding.name}, ${new Date().toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' })}`,
    tiles: [
      ['Orders', n(data.total_orders)],
      ['Delivered', `${n(data.delivered)} (${data.successRate}%)`],
      ['Failed', n(data.failed)],
      ['Revenue', moneyText(currency, data.revenue)],
      ['COD collected', moneyText(currency, data.cod_collected)],
      ['COD not settled', moneyText(currency, data.cod_pending)],
    ],
    sections: data.topZones.length ? [{ title: 'Top zones', rows: data.topZones.map(z => [z.zone, `${n(z.orders)} orders, ${n(z.delivered)} delivered`]) }] : [],
    drivers: { title: 'Top drivers', rows: data.topDrivers.map(d => [d.full_name, `${n(d.delivered)} of ${n(d.deliveries)} delivered`]) },
  });
}

/* ── Tables ──────────────────────────────────────────────────── */
let tablesReady = null;
/** Creates the schedule tables and the columns the Reports page uses (once per process) */
export function ensureScheduleTables() {
  if (!tablesReady) {
    tablesReady = (async () => {
      await query(`
        CREATE TABLE IF NOT EXISTS report_schedules (
          id INT AUTO_INCREMENT PRIMARY KEY,
          tenant_id INT NOT NULL,
          frequency ENUM('daily','weekly') NOT NULL DEFAULT 'daily',
          cron_expression VARCHAR(50) DEFAULT '0 7 * * *',
          recipients JSON,
          is_active BOOLEAN DEFAULT TRUE,
          last_sent DATETIME,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE
        )
      `);
      const alters = [
        "ALTER TABLE report_schedules MODIFY COLUMN frequency ENUM('daily','weekly','monthly') NOT NULL DEFAULT 'daily'",
        'ALTER TABLE report_schedules ADD COLUMN name VARCHAR(120) NULL',
        'ALTER TABLE report_schedules ADD COLUMN sections VARCHAR(120) NULL',
        "ALTER TABLE report_schedules ADD COLUMN format VARCHAR(8) NOT NULL DEFAULT 'pdf'",
        'ALTER TABLE report_schedules ADD COLUMN send_time CHAR(5) NULL',
        'ALTER TABLE report_schedules ADD COLUMN send_day TINYINT NULL',
        'ALTER TABLE report_schedules ADD COLUMN filters TEXT NULL',
        'ALTER TABLE report_schedules ADD COLUMN lang VARCHAR(8) NULL',
        'ALTER TABLE report_schedules ADD COLUMN labels MEDIUMTEXT NULL',
        'ALTER TABLE report_schedules ADD COLUMN last_status VARCHAR(16) NULL',
        'ALTER TABLE report_schedules ADD COLUMN created_by INT NULL',
      ];
      for (const sql of alters) { try { await query(sql); } catch { /* already there */ } }
      await query(`
        CREATE TABLE IF NOT EXISTS report_schedule_sends (
          id INT AUTO_INCREMENT PRIMARY KEY,
          tenant_id INT NOT NULL,
          schedule_id INT NOT NULL,
          sent_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          status VARCHAR(16) NOT NULL,
          recipients INT NOT NULL DEFAULT 0,
          failed TEXT NULL,
          error VARCHAR(255) NULL,
          INDEX idx_tenant_sent (tenant_id, sent_at),
          INDEX idx_schedule_sent (schedule_id, sent_at)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
      `);
    })().catch((err) => { tablesReady = null; throw err; });
  }
  return tablesReady;
}

/* ── When a schedule runs ────────────────────────────────────── */
export const SECTION_KEYS = ['overview', 'deliveries', 'drivers', 'merchants', 'zones', 'finance'];
const CRON_DOW = [1, 2, 3, 4, 5, 6, 0]; // Monday-first index → cron day of week
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

export const parseJson = (v, fallback) => {
  if (v == null || v === '') return fallback;
  if (typeof v === 'object') return v;
  try { return JSON.parse(v); } catch { return fallback; }
};
export const parseList = (v) => String(v || '').split(',').map(x => x.trim()).filter(Boolean);

function cronFor(s) {
  const m = TIME_RE.exec(s.send_time || '');
  if (!m) return s.cron_expression || (s.frequency === 'weekly' ? '0 7 * * 1' : '0 7 * * *');
  const hh = Number(m[1]); const mm = Number(m[2]);
  if (s.frequency === 'weekly') return `${mm} ${hh} * * ${CRON_DOW[Math.min(6, Math.max(0, Number(s.send_day) || 0))]}`;
  if (s.frequency === 'monthly') return `${mm} ${hh} ${Math.min(28, Math.max(1, Number(s.send_day) || 1))} * *`;
  return `${mm} ${hh} * * *`;
}

/** Epoch ms of the next run on the company's clock (null for classic cron schedules) */
export function nextRunAt(s, tz, now = Date.now()) {
  const m = TIME_RE.exec(s.send_time || '');
  if (!m || !s.is_active) return null;
  const t = localDate(tz, now);
  for (let i = 0; i < 64; i++) {
    const dayStart = localMidnight(tz, t.y, t.m, t.d + i);
    const at = dayStart + (Number(m[1]) * 60 + Number(m[2])) * 60000;
    if (at <= now) continue;
    if (s.frequency === 'weekly' && weekdayOf(tz, dayStart) !== Number(s.send_day)) continue;
    if (s.frequency === 'monthly' && localDate(tz, dayStart + 3600000).d !== Number(s.send_day)) continue;
    return at;
  }
  return null;
}

/** Days a run covers: yesterday, the last full Monday to Sunday, or last month */
export function periodFor(frequency, tz, now = Date.now()) {
  const t = localDate(tz, now);
  const day = (y, m, d) => dayKey(localDate(tz, localMidnight(tz, y, m, d) + 3600000));
  if (frequency === 'monthly') return { from: day(t.y, t.m - 1, 1), to: day(t.y, t.m, 0) };
  if (frequency === 'weekly') {
    const wd = weekdayOf(tz, localMidnight(tz, t.y, t.m, t.d));
    return { from: day(t.y, t.m, t.d - wd - 7), to: day(t.y, t.m, t.d - wd - 1) };
  }
  return { from: day(t.y, t.m, t.d - 1), to: day(t.y, t.m, t.d - 1) };
}

async function subscriptionFor(tenantId) {
  const req = { tenantId, user: { role: 'admin' } };
  try { await loadSubscription(req, null, () => {}); } catch { /* defaults below */ }
  return req.subscription;
}

const slug = (v) => String(v || 'report').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'report';

function makeL(labels = {}) {
  return (key, fallback, vars) => {
    let s = key.split('.').reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), labels);
    if (typeof s !== 'string' || !s) s = fallback;
    if (vars) s = s.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, k) => (vars[k] == null ? '' : String(vars[k])));
    return s;
  };
}

/** The email body (email kit, Figma weekly report 291:148): the period's headline numbers, each
 *  chosen report's figures and the top drivers, in the schedule's language; the full report is attached */
function summaryHtml({ s, results, L, branding, currency, tz, lang }) {
  const money = moneyFmt(currency);
  const n = (v) => Number(v || 0).toLocaleString('en-US');
  // No figure yet (no timed deliveries): the row is left out rather than shown as a dash
  const p = (v) => (v == null ? null : `${Number(v).toFixed(1)}%`);
  const m = (v) => (v == null ? null : `${Math.round(v)}m`);
  const meta = results[0].data.meta;
  const c0 = results[0].data.kpis.cur;
  const sections = results.map(({ tab, data }) => {
    const c = data.kpis.cur;
    const rows = tab === 'finance'
      ? [[L('kpi.revenue', 'Revenue'), money(c.revenue)], [L('kpi.driver_earnings', 'Driver earnings'), money(data.earnings.cur.amount)], [L('kpi.margin', 'Margin'), money(data.margin.cur)], [L('kpi.cod_collected', 'COD collected'), money(c.cod.collected)], [L('kpi.cod_open', 'COD not settled'), money(c.cod.with_drivers)]]
      : [[L('kpi.orders', 'Orders'), n(c.orders)], [L('kpi.on_time', 'On time'), p(c.on_time_rate)], [L('kpi.avg_delivery', 'Avg delivery'), m(c.avg_delivery_min)], [L('kpi.revenue', 'Revenue'), money(c.revenue)]];
    return { title: L(`tabs.${tab}`, tab), rows };
  });
  const board = results.map(r => r.data.drivers?.rows || r.data.leaderboard?.rows).find(rows => rows?.length) || [];
  const deliveredWord = String(lang).startsWith('en') ? 'delivered' : L('col.delivered', 'Delivered');
  const base = (process.env.FRONTEND_URL || '').replace(/\/$/, '');
  const link = base ? `${base}/reports${results[0].tab === 'overview' ? '' : `?tab=${results[0].tab}`}` : null;
  const attached = s.format === 'both' ? L('email.attached_both', 'The full report is attached as a PDF, with the orders as a CSV file.')
    : s.format === 'csv' ? L('email.attached_csv', 'The orders are attached as a CSV file.')
      : L('email.attached_pdf', 'The full report is attached as a PDF.');
  return reportEmail({
    lang,
    branding,
    title: s.name || L('title', 'Reports'),
    range: rangeLabel(L, meta.from, meta.to - 1, tz, lang),
    tiles: [
      [L('kpi.delivered', 'Delivered'), `${n(c0.delivered)}${c0.success_rate != null ? ` (${p(c0.success_rate)})` : ''}`],
      [L('outcome.failed', 'Failed'), n(c0.failed)],
      [L('outcome.returned', 'Returned'), n(c0.returned)],
      [L('kpi.cod_open', 'COD not settled'), money(c0.cod.with_drivers)],
    ],
    sections,
    drivers: { title: L('drivers.top', 'Top drivers'), rows: board.slice(0, 3).map(d => [d.name || '', `${n(d.delivered)} ${deliveredWord}`]) },
    note: attached,
    openLabel: L('email.open', 'Open Reports'),
    openUrl: link,
  });
}

/** Sends one run of a Reports page schedule. opts.to = a single test address (nothing logged). */
async function executeV2(s, opts = {}) {
  const [tenant] = await query('SELECT name, timezone FROM tenants WHERE id = ?', [s.tenant_id]);
  const tz = validTimeZone(s.timezone || tenant?.timezone || 'Asia/Dubai');
  const L = makeL(parseJson(s.labels, {}));
  const lang = s.lang || 'en';
  const sections = parseList(s.sections).filter(k => SECTION_KEYS.includes(k));
  if (!sections.length) sections.push('overview');
  const filters = parseJson(s.filters, {});
  const period = periodFor(s.frequency, tz);
  const q = { range: 'custom', from: period.from, to: period.to };
  for (const [k, v] of Object.entries(filters || {})) if (Array.isArray(v) && v.length) q[k] = v.join(',');
  const sub = await subscriptionFor(s.tenant_id);
  const recipients = opts.to ? [opts.to] : parseJson(s.recipients, []).filter(Boolean);
  let status = 'failed';
  let failed = [];
  let error = null;
  try {
    const { reportData, reportCsv } = await import('../routes/reports-v2.js');
    const results = [];
    for (const tab of sections) { const r = await reportData(s.tenant_id, tab, q, sub); results.push({ tab, data: r.data, ctx: r.ctx }); }
    const { currency } = results[0].ctx;
    const base = `${slug(s.name)}-${period.from}${period.from === period.to ? '' : `-to-${period.to}`}`;
    const attachments = [];
    if (s.format !== 'csv') {
      const pdf = await buildReportPdf({ company: tenant?.name, sections: results.map(r => ({ tab: r.tab, data: r.data })), labels: parseJson(s.labels, {}), lang, currency, timeZone: tz });
      attachments.push({ filename: `${base}.pdf`, content: pdf, contentType: 'application/pdf' });
    }
    if (s.format === 'csv' || s.format === 'both') {
      const csv = await reportCsv(s.tenant_id, q, sub);
      attachments.push({ filename: `${base}.csv`, content: csv.content, contentType: 'text/csv; charset=utf-8' });
    }
    const branding = await getTenantBranding(s.tenant_id);
    const html = summaryHtml({ s, results, L, branding, currency, tz, lang });
    const meta = results[0].data.meta;
    const subject = `${opts.to ? `[${L('email.test', 'Test')}] ` : ''}${s.name || L('title', 'Reports')}: ${rangeLabel(L, meta.from, meta.to - 1, tz, lang)}`;
    for (const email of recipients) {
      let r;
      try { r = await sendEmail({ to: email, subject, html, tenantId: s.tenant_id, attachments }); } catch (e) { r = { success: false, error: e.message }; }
      if (!r || r.success === false) { failed.push(email); error = error || r?.error || null; }
    }
    status = !recipients.length ? 'failed' : !failed.length ? 'sent' : failed.length < recipients.length ? 'partial' : 'failed';
    if (!recipients.length) error = 'No recipients';
  } catch (err) {
    error = err.message;
    failed = recipients;
    console.error(`❌ Scheduled report #${s.id} failed:`, err.message);
  }
  if (!opts.to && s.id) {
    await query('UPDATE report_schedules SET last_sent = NOW(), last_status = ? WHERE id = ?', [status, s.id]);
    await query(
      'INSERT INTO report_schedule_sends (tenant_id, schedule_id, status, recipients, failed, error) VALUES (?, ?, ?, ?, ?, ?)',
      [s.tenant_id, s.id, status, recipients.length, failed.length ? JSON.stringify(failed) : null, error ? String(error).slice(0, 250) : null]
    );
  }
  return { status, sent: recipients.length - failed.length, failed, error };
}

/* ── Send report for a single schedule ───────────────────────── */
export async function executeSchedule(schedule, opts = {}) {
  let s = schedule;
  if (typeof s !== 'object' || opts.reload) {
    const id = typeof s === 'object' ? s.id : s;
    [s] = await query('SELECT * FROM report_schedules WHERE id = ?', [id]);
    if (!s) return { status: 'failed', error: 'Schedule not found' };
  }
  if (s.sections) return executeV2(s, opts);
  return executeClassic(s);
}

/* Classic summary (schedules made before the Reports redesign) */
async function executeClassic(schedule) {
  try {
    const days = schedule.frequency === 'weekly' ? 7 : 1;
    const periodLabel = schedule.frequency === 'weekly' ? 'Weekly' : 'Daily';
    const data = await generateReportData(schedule.tenant_id, days);
    const branding = await getTenantBranding(schedule.tenant_id);
    const [_t] = await query('SELECT currency FROM tenants WHERE id = ?', [schedule.tenant_id]);
    const currency = _t?.currency || 'AED';
    const html = buildReportHTML(data, periodLabel, branding, currency);

    const recipients = schedule.recipients
      ? (typeof schedule.recipients === 'string' ? JSON.parse(schedule.recipients) : schedule.recipients)
      : [];

    for (const email of recipients) {
      await sendEmail({
        to: email,
        subject: `${periodLabel} delivery report: ${branding.name}`,
        html,
        tenantId: schedule.tenant_id,
      });
    }

    // Update last_sent
    await query('UPDATE report_schedules SET last_sent = NOW() WHERE id = ?', [schedule.id]);
    console.log(`✅ Sent ${periodLabel} report for tenant ${schedule.tenant_id} to ${recipients.length} recipients`);
    return { status: 'sent', sent: recipients.length, failed: [] };
  } catch (err) {
    console.error(`❌ Failed to send scheduled report (id=${schedule.id}):`, err.message);
    return { status: 'failed', error: err.message };
  }
}

/* ── Start / refresh / stop ──────────────────────────────────── */
function scheduleJob(s, tz) {
  stopSchedule(s.id);
  if (!s.is_active) return;
  const cronExpr = cronFor(s);
  if (!cron.validate(cronExpr)) { console.warn(`⚠️  Invalid cron for schedule #${s.id}: ${cronExpr}`); return; }
  // Reports-page schedules follow the company's clock; classic ones always ran on Dubai time
  const timezone = s.send_time ? validTimeZone(tz || 'Asia/Dubai') : 'Asia/Dubai';
  const task = cron.schedule(cronExpr, () => executeSchedule(s.id, { reload: true }), { timezone });
  jobs.set(s.id, task);
}

export async function startScheduledReports() {
  try {
    await ensureScheduleTables();
    const schedules = await query(
      'SELECT s.*, t.timezone FROM report_schedules s JOIN tenants t ON t.id = s.tenant_id WHERE s.is_active = TRUE'
    );
    for (const s of schedules) scheduleJob(s, s.timezone);
    console.log(`📧 Report scheduler started — ${jobs.size} active schedule(s)`);
  } catch (err) {
    console.error('Report scheduler init error:', err.message);
  }
}

/* ── Refresh a single schedule (after create/update) ─────────── */
export function refreshSchedule(schedule) {
  if (!schedule) return;
  if (schedule.timezone || !schedule.send_time) { scheduleJob(schedule, schedule.timezone); return; }
  query('SELECT timezone FROM tenants WHERE id = ?', [schedule.tenant_id])
    .then(([t]) => scheduleJob(schedule, t?.timezone))
    .catch(() => scheduleJob(schedule, null));
}

/* ── Stop a schedule ─────────────────────────────────────────── */
export function stopSchedule(id) {
  if (jobs.has(id)) {
    jobs.get(id).stop();
    jobs.delete(id);
  }
}

export { generateReportData, buildReportHTML };
