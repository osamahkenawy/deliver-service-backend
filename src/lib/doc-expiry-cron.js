/**
 * M15 — Driver document expiry reminders.
 * Runs daily at 08:00 (CRON_TZ, default UTC). For each tenant, finds documents
 * expiring within 60 days (or already expired) and emails admins.
 *
 * Idempotent: a '[reminder:<stage>]' note is appended so we don't spam more than
 * once per stage (60d/30d/14d/7d/expires today/expired).
 */
import cron from 'node-cron';
import { query } from './database.js';
import { sendNotificationEmail } from './email.js';

let job = null;

const STAGES = [0, 7, 14, 30, 60]; // days before expiry (0 = expires today), nearest first

// The nearest stage not yet passed: 10 days left → the 14-day reminder. (Walking the largest stage
// first matched 60 every time, so the 30/14/7-day and "today" reminders never went out.)
export function stageFor(daysLeft) {
  if (daysLeft < 0)  return -1;          // expired
  for (const s of STAGES) if (daysLeft <= s) return s;
  return null;
}

// Whole calendar days from today to the expiry date (0 = expires today, -1 = expired yesterday).
// Comparing midnight with the 08:00 run time made every count one day short.
export function daysUntil(expiryDate, now = new Date()) {
  const ymd = expiryDate instanceof Date ? expiryDate.toISOString().slice(0, 10) : String(expiryDate).slice(0, 10);
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return Math.round((Date.parse(`${ymd}T00:00:00Z`) - today) / 86400000);
}

async function runOnce() {
  try {
    const docs = await query(`
      SELECT dd.id, dd.tenant_id, dd.driver_id, dd.doc_type, dd.expiry_date, dd.notes,
             d.full_name AS driver_name, d.phone AS driver_phone, t.name AS tenant_name
        FROM driver_documents dd
        JOIN drivers d  ON d.id = dd.driver_id
        JOIN tenants t  ON t.id = dd.tenant_id
       WHERE dd.expiry_date IS NOT NULL
         AND dd.status != 'rejected'
         AND dd.expiry_date <= DATE_ADD(CURDATE(), INTERVAL 60 DAY)
       LIMIT 5000
    `);
    if (!docs.length) return;

    // Group by tenant
    const byTenant = new Map();
    for (const d of docs) {
      const days = daysUntil(d.expiry_date);
      const stage = stageFor(days);
      if (stage === null) continue;
      const tag = `[reminder:${stage}]`;
      if (d.notes && d.notes.includes(tag)) continue; // already reminded for this stage
      d._stage = stage; d._daysLeft = days; d._tag = tag;
      const list = byTenant.get(d.tenant_id) || [];
      list.push(d);
      byTenant.set(d.tenant_id, list);
    }

    for (const [tenantId, tenantDocs] of byTenant) {
      // Find tenant admins
      const admins = await query(
        `SELECT email, full_name FROM users
          WHERE tenant_id = ? AND role IN ('admin','super_admin','manager')
            AND is_active = 1 AND email IS NOT NULL LIMIT 20`,
        [tenantId]
      );
      if (!admins.length) continue;

      const rows = tenantDocs.map(d => `
        <tr>
          <td style="padding:8px 12px;border:1px solid #e5e7eb;">${d.driver_name}</td>
          <td style="padding:8px 12px;border:1px solid #e5e7eb;">${d.doc_type}</td>
          <td style="padding:8px 12px;border:1px solid #e5e7eb;">${d.expiry_date}</td>
          <td style="padding:8px 12px;border:1px solid #e5e7eb;color:${d._daysLeft < 0 ? '#dc2626' : '#d97706'};font-weight:600;">
            ${d._daysLeft < 0 ? `Expired ${-d._daysLeft}d ago` : d._daysLeft === 0 ? 'Expires today' : `${d._daysLeft}d left`}
          </td>
        </tr>`).join('');

      const html = `
        <p>${tenantDocs.length} driver document(s) need attention:</p>
        <table style="width:100%;border-collapse:collapse;margin:12px 0;font-size:14px;">
          <thead><tr style="background:#f8fafc;">
            <th style="padding:8px 12px;border:1px solid #e5e7eb;text-align:left;">Driver</th>
            <th style="padding:8px 12px;border:1px solid #e5e7eb;text-align:left;">Type</th>
            <th style="padding:8px 12px;border:1px solid #e5e7eb;text-align:left;">Expires</th>
            <th style="padding:8px 12px;border:1px solid #e5e7eb;text-align:left;">Status</th>
          </tr></thead>
          <tbody>${rows}</tbody>
        </table>`;

      await Promise.all(admins.map(a =>
        sendNotificationEmail({
          to: a.email,
          tenantId,
          subject: `Driver documents expiring soon (${tenantDocs.length})`,
          title: 'Document expiry reminder',
          body: html,
        }).catch(err => console.warn('[DocExpiry] email error:', err.message))
      ));

      // Mark each doc as reminded for this stage
      for (const d of tenantDocs) {
        const newNotes = `${d.notes || ''}\n${d._tag} ${new Date().toISOString().slice(0,10)}`.trim();
        await query('UPDATE driver_documents SET notes = ? WHERE id = ?', [newNotes, d.id]);
      }
    }
  } catch (err) {
    console.error('[DocExpiry] run error:', err);
  }
}

export function startDocExpiryCron() {
  if (job) return;
  // Daily at 08:00
  job = cron.schedule('0 8 * * *', runOnce, { timezone: process.env.CRON_TZ || 'UTC' });
  console.log('[DocExpiry] Cron started (daily 08:00)');
}

export function stopDocExpiryCron() {
  if (job) { job.stop(); job = null; }
}

// Allow manual trigger via CLI: node src/lib/doc-expiry-cron.js --run-now
if (process.argv.includes('--run-now')) {
  runOnce().then(() => process.exit(0)).catch(() => process.exit(1));
}
