/**
 * trial-enforcer.js — Module D.4 Trial Expiry Enforcement
 * 
 * Runs a daily cron job that:
 *  1. Checks all tenants with status='trial' and trial_ends_at in the past
 *  2. If trial expired > 7 days ago → set tenant status to 'suspended'
 *  3. If trial expired 1-7 days → send warning (grace period)
 *  4. If trial expiring in 1-3 days → send approaching-expiry notice
 * 
 * Also exports a manual trigger for testing.
 */

import cron from 'node-cron';
import { query, execute } from './database.js';
import { sendEmail, buildEmailTemplate, getTenantBranding } from './email.js';

let cronJob = null;

/**
 * Start the daily trial enforcement cron (runs at 2:00 AM server time)
 */
export function startTrialEnforcer() {
  if (cronJob) return; // already running

  // Run daily at 02:00 AM
  cronJob = cron.schedule('0 2 * * *', async () => {
    console.log('[TrialEnforcer] Running daily trial expiry check…');
    try {
      await enforceTrialExpiry();
    } catch (err) {
      console.error('[TrialEnforcer] Error:', err.message);
    }
  });

  console.log('[TrialEnforcer] Cron scheduled — daily at 02:00 AM');
}

/**
 * Core enforcement logic — can be called manually or by cron
 */
export async function enforceTrialExpiry() {
  const results = { suspended: 0, warned: 0, expiring_soon: 0, errors: 0 };

  try {
    // 1. Find all trial tenants
    const trialTenants = await query(`
      SELECT t.id, t.name, t.email, t.slug, t.status, t.trial_ends_at,
             DATEDIFF(NOW(), t.trial_ends_at) AS days_overdue,
             DATEDIFF(t.trial_ends_at, NOW()) AS days_remaining
      FROM tenants t
      WHERE t.status IN ('trial', 'active')
        AND t.trial_ends_at IS NOT NULL
      ORDER BY t.trial_ends_at ASC
    `);

    for (const tenant of trialTenants) {
      try {
        const daysOverdue = tenant.days_overdue || 0;
        const daysRemaining = tenant.days_remaining || 0;

        // Case 1: Trial expired > 7 days ago → SUSPEND
        if (daysOverdue > 7 && tenant.status !== 'suspended') {
          // Check if they now have a paid subscription
          const [activeSub] = await query(
            "SELECT id FROM subscriptions WHERE tenant_id = ? AND status = 'active' AND plan != 'trial'",
            [tenant.id]
          );

          if (!activeSub) {
            await execute(
              "UPDATE tenants SET status = 'suspended' WHERE id = ?",
              [tenant.id]
            );
            console.log(`[TrialEnforcer] Suspended tenant ${tenant.id} (${tenant.name}) — trial expired ${daysOverdue} days ago`);
            results.suspended++;

            // Send suspension email
            if (tenant.email) {
              try {
                const branding = await getTenantBranding(tenant.id);
                const html = buildEmailTemplate(branding, `
                  <h2 style="color:#dc2626;">Account Suspended</h2>
                  <p>Hi <strong>${tenant.name}</strong>,</p>
                  <p>Your trial period expired ${daysOverdue} days ago, and your account has been suspended.</p>
                  <p>All API access has been disabled. Your data is safe and will be retained for 30 days.</p>
                  <p>To restore access, please subscribe to a plan:</p>
                  <a href="https://traseallo.com/pricing" style="display:inline-block;padding:12px 24px;background:#2563eb;color:#fff;border-radius:8px;text-decoration:none;font-weight:600;">View Plans & Subscribe</a>
                  <p style="margin-top:20px;color:#6b7280;">If you have any questions, contact our support team.</p>
                `);
                await sendEmail({
                  to: tenant.email,
                  subject: `⚠️ Account Suspended — ${tenant.name}`,
                  html,
                });
              } catch (emailErr) {
                console.error(`[TrialEnforcer] Failed to send suspension email to ${tenant.email}:`, emailErr.message);
              }
            }
          }
        }

        // Case 2: Trial expired 1-7 days ago → WARNING (grace period)
        else if (daysOverdue > 0 && daysOverdue <= 7 && tenant.status === 'trial') {
          const graceDaysLeft = 7 - daysOverdue;
          results.warned++;

          // Send grace period warning (only on day 1, 3, 5, 7)
          if ([1, 3, 5, 7].includes(daysOverdue) && tenant.email) {
            try {
              const branding = await getTenantBranding(tenant.id);
              const html = buildEmailTemplate(branding, `
                <h2 style="color:#f59e0b;">Trial Expired — Grace Period</h2>
                <p>Hi <strong>${tenant.name}</strong>,</p>
                <p>Your trial period has ended. You have <strong>${graceDaysLeft} day(s)</strong> remaining in your grace period before your account is suspended.</p>
                <p>Subscribe now to avoid any interruption:</p>
                <a href="https://traseallo.com/pricing" style="display:inline-block;padding:12px 24px;background:#2563eb;color:#fff;border-radius:8px;text-decoration:none;font-weight:600;">Subscribe Now</a>
                <p style="margin-top:20px;color:#6b7280;">Your data and settings will be preserved.</p>
              `);
              await sendEmail({
                to: tenant.email,
                subject: `⏰ Trial Grace Period — ${graceDaysLeft} day(s) remaining`,
                html,
              });
            } catch (emailErr) {
              console.error(`[TrialEnforcer] Grace period email error:`, emailErr.message);
            }
          }
        }

        // Case 3: Trial expiring soon (1-3 days remaining) → REMINDER
        else if (daysRemaining > 0 && daysRemaining <= 3 && tenant.status === 'trial') {
          results.expiring_soon++;

          // Send expiry reminder on each of last 3 days
          if (tenant.email) {
            try {
              const branding = await getTenantBranding(tenant.id);
              const html = buildEmailTemplate(branding, `
                <h2 style="color:#f59e0b;">Trial Expiring Soon</h2>
                <p>Hi <strong>${tenant.name}</strong>,</p>
                <p>Your trial expires in <strong>${daysRemaining} day(s)</strong>.</p>
                <p>Subscribe before your trial ends to keep uninterrupted access:</p>
                <a href="https://traseallo.com/pricing" style="display:inline-block;padding:12px 24px;background:#2563eb;color:#fff;border-radius:8px;text-decoration:none;font-weight:600;">Choose a Plan</a>
              `);
              await sendEmail({
                to: tenant.email,
                subject: `🔔 Trial expires in ${daysRemaining} day(s) — ${tenant.name}`,
                html,
              });
            } catch (emailErr) {
              console.error(`[TrialEnforcer] Reminder email error:`, emailErr.message);
            }
          }
        }
      } catch (tenantErr) {
        console.error(`[TrialEnforcer] Error processing tenant ${tenant.id}:`, tenantErr.message);
        results.errors++;
      }
    }

    console.log(`[TrialEnforcer] Complete — suspended: ${results.suspended}, warned: ${results.warned}, expiring_soon: ${results.expiring_soon}, errors: ${results.errors}`);
    return results;
  } catch (err) {
    console.error('[TrialEnforcer] Fatal error:', err.message);
    throw err;
  }
}

export function stopTrialEnforcer() {
  if (cronJob) {
    cronJob.stop();
    cronJob = null;
    console.log('[TrialEnforcer] Cron stopped');
  }
}
