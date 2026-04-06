/**
 * Scheduled Email Reports (#58)
 * ─────────────────────────────
 * Uses node-cron to send daily / weekly summary report emails
 * to configured admin users.
 *
 * Schedules are stored in the `report_schedules` table.
 * Each tenant can have its own schedule.
 */
import cron from 'node-cron';
import { query } from './database.js';
import { sendEmail, buildEmailTemplate, getTenantBranding } from './email.js';

const jobs = new Map(); // tenantId → cron.ScheduledTask

/* ── Helper: run report SQL for a tenant ─────────────────────── */
async function generateReportData(tenantId, days = 1) {
  const [totals] = await query(
    `SELECT
       COUNT(*) as total_orders,
       SUM(CASE WHEN status = 'delivered' THEN 1 ELSE 0 END) as delivered,
       SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) as failed,
       COALESCE(SUM(CASE WHEN status = 'delivered' THEN delivery_fee - discount ELSE 0 END), 0) as revenue,
       COALESCE(SUM(CASE WHEN payment_method = 'cod' AND status = 'delivered' THEN cod_amount ELSE 0 END), 0) as cod_collected,
       COALESCE(SUM(CASE WHEN payment_method = 'cod' AND (cod_settled = 0 OR cod_settled IS NULL) AND status = 'delivered' THEN cod_amount ELSE 0 END), 0) as cod_pending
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

/* ── Build HTML email body ───────────────────────────────────── */
function buildReportHTML(data, periodLabel, branding, currency = 'AED') {
  const fmtAED = v => `${currency} ${parseFloat(v || 0).toFixed(2)}`;

  const zoneRows = data.topZones.map(z =>
    `<tr><td style="padding:8px 12px;border-bottom:1px solid #f1f5f9">${z.zone}</td>
         <td style="padding:8px 12px;border-bottom:1px solid #f1f5f9;text-align:center">${z.orders}</td>
         <td style="padding:8px 12px;border-bottom:1px solid #f1f5f9;text-align:center">${z.delivered}</td></tr>`
  ).join('');

  const driverRows = data.topDrivers.map(d =>
    `<tr><td style="padding:8px 12px;border-bottom:1px solid #f1f5f9">${d.full_name}</td>
         <td style="padding:8px 12px;border-bottom:1px solid #f1f5f9;text-align:center">${d.deliveries}</td>
         <td style="padding:8px 12px;border-bottom:1px solid #f1f5f9;text-align:center">${d.delivered}</td></tr>`
  ).join('');

  const content = `
    <h2 style="color:#244066;margin:0 0 8px">${periodLabel} Delivery Report</h2>
    <p style="color:#64748b;font-size:14px;margin:0 0 24px">
      ${branding.name} — Generated ${new Date().toLocaleDateString('en-AE', { dateStyle: 'long' })}
    </p>

    <table style="width:100%;border-collapse:collapse;margin-bottom:24px">
      <tr>
        <td style="padding:16px;background:#244066;color:#fff;border-radius:8px 0 0 0;text-align:center;width:33%">
          <div style="font-size:28px;font-weight:800">${data.total_orders}</div>
          <div style="font-size:12px;opacity:.8;margin-top:4px">Total Orders</div>
        </td>
        <td style="padding:16px;background:#16a34a;color:#fff;text-align:center;width:34%">
          <div style="font-size:28px;font-weight:800">${data.delivered}</div>
          <div style="font-size:12px;opacity:.8;margin-top:4px">Delivered (${data.successRate}%)</div>
        </td>
        <td style="padding:16px;background:#ef4444;color:#fff;border-radius:0 8px 0 0;text-align:center;width:33%">
          <div style="font-size:28px;font-weight:800">${data.failed}</div>
          <div style="font-size:12px;opacity:.8;margin-top:4px">Failed</div>
        </td>
      </tr>
      <tr>
        <td style="padding:16px;background:#f8fafc;border:1px solid #e2e8f0;text-align:center">
          <div style="font-size:20px;font-weight:700;color:#244066">${fmtAED(data.revenue)}</div>
          <div style="font-size:12px;color:#64748b;margin-top:4px">Revenue</div>
        </td>
        <td style="padding:16px;background:#f8fafc;border:1px solid #e2e8f0;text-align:center">
          <div style="font-size:20px;font-weight:700;color:#f97316">${fmtAED(data.cod_collected)}</div>
          <div style="font-size:12px;color:#64748b;margin-top:4px">COD Collected</div>
        </td>
        <td style="padding:16px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:0 0 8px 0;text-align:center">
          <div style="font-size:20px;font-weight:700;color:#dc2626">${fmtAED(data.cod_pending)}</div>
          <div style="font-size:12px;color:#64748b;margin-top:4px">COD Pending</div>
        </td>
      </tr>
    </table>

    ${data.topZones.length > 0 ? `
    <h3 style="color:#244066;margin:0 0 12px;font-size:16px">Top Zones</h3>
    <table style="width:100%;border-collapse:collapse;margin-bottom:24px;font-size:14px">
      <thead>
        <tr style="background:#f1f5f9">
          <th style="padding:8px 12px;text-align:left">Zone</th>
          <th style="padding:8px 12px;text-align:center">Orders</th>
          <th style="padding:8px 12px;text-align:center">Delivered</th>
        </tr>
      </thead>
      <tbody>${zoneRows}</tbody>
    </table>` : ''}

    ${data.topDrivers.length > 0 ? `
    <h3 style="color:#244066;margin:0 0 12px;font-size:16px">Top Drivers</h3>
    <table style="width:100%;border-collapse:collapse;margin-bottom:24px;font-size:14px">
      <thead>
        <tr style="background:#f1f5f9">
          <th style="padding:8px 12px;text-align:left">Driver</th>
          <th style="padding:8px 12px;text-align:center">Assigned</th>
          <th style="padding:8px 12px;text-align:center">Delivered</th>
        </tr>
      </thead>
      <tbody>${driverRows}</tbody>
    </table>` : ''}
  `;

  return buildEmailTemplate({
    title: `${periodLabel} Delivery Report`,
    body: content,
    branding,
  });
}

/* ── Send report for a single schedule ───────────────────────── */
async function executeSchedule(schedule) {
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
        subject: `${periodLabel} Delivery Report — ${branding.name}`,
        html,
        tenantId: schedule.tenant_id,
      });
    }

    // Update last_sent
    await query('UPDATE report_schedules SET last_sent = NOW() WHERE id = ?', [schedule.id]);
    console.log(`✅ Sent ${periodLabel} report for tenant ${schedule.tenant_id} to ${recipients.length} recipients`);
  } catch (err) {
    console.error(`❌ Failed to send scheduled report (id=${schedule.id}):`, err.message);
  }
}

/* ── Start all active schedules ──────────────────────────────── */
export async function startScheduledReports() {
  try {
    // Ensure table exists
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

    const schedules = await query('SELECT * FROM report_schedules WHERE is_active = TRUE');

    for (const s of schedules) {
      if (jobs.has(s.id)) {
        jobs.get(s.id).stop();
      }

      const cronExpr = s.cron_expression || (s.frequency === 'weekly' ? '0 7 * * 1' : '0 7 * * *');

      if (cron.validate(cronExpr)) {
        const task = cron.schedule(cronExpr, () => executeSchedule(s), { timezone: 'Asia/Dubai' });
        jobs.set(s.id, task);
        console.log(`📧 Scheduled ${s.frequency} report #${s.id} — cron: ${cronExpr}`);
      } else {
        console.warn(`⚠️  Invalid cron for schedule #${s.id}: ${cronExpr}`);
      }
    }

    console.log(`📧 Report scheduler started — ${jobs.size} active schedule(s)`);
  } catch (err) {
    console.error('Report scheduler init error:', err.message);
  }
}

/* ── Refresh a single schedule (after create/update) ─────────── */
export function refreshSchedule(schedule) {
  if (jobs.has(schedule.id)) {
    jobs.get(schedule.id).stop();
    jobs.delete(schedule.id);
  }

  if (!schedule.is_active) return;

  const cronExpr = schedule.cron_expression || (schedule.frequency === 'weekly' ? '0 7 * * 1' : '0 7 * * *');
  if (cron.validate(cronExpr)) {
    const task = cron.schedule(cronExpr, () => executeSchedule(schedule), { timezone: 'Asia/Dubai' });
    jobs.set(schedule.id, task);
  }
}

/* ── Stop a schedule ─────────────────────────────────────────── */
export function stopSchedule(id) {
  if (jobs.has(id)) {
    jobs.get(id).stop();
    jobs.delete(id);
  }
}

/* ── Send a test/preview report now ──────────────────────────── */
export { generateReportData, buildReportHTML, executeSchedule };
