/**
 * trial-enforcer.js — Module D.4 Trial Expiry Enforcement
 * 
 * Runs a daily cron job that:
 *  1. Checks all subscriptions with status='trialing' and trial_end in the past
 *  2. If trial expired → set subscription status to 'trial_expired', tenant status to 'trial_expired'
 *  3. If trial expired > 7 days → suspend tenant entirely
 *  4. If trial expiring in 1 day → urgent final reminder
 *  5. Sends reminder emails at: day 3 (4 days left), day 6 (1 day left), and day 7 (last day)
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
    try {
      await checkSubscriptionRenewals();
    } catch (err) {
      console.error('[RenewalReminder] Error:', err.message);
    }
    try {
      await enforceCancelledSubscriptions();
    } catch (err) {
      console.error('[CancellationEnforcer] Error:', err.message);
    }
  });

  console.log('[TrialEnforcer] Cron scheduled — daily at 02:00 AM');
}

/**
 * Core enforcement logic — can be called manually or by cron
 */
export async function enforceTrialExpiry() {
  const results = { expired: 0, suspended: 0, warned: 0, reminders: 0, errors: 0 };

  try {
    // ─── Phase 1: Check subscription-based trials (primary source of truth) ───
    const subTrials = await query(`
      SELECT 
        s.id AS sub_id, s.tenant_id, s.status AS sub_status, s.trial_end, s.trial_start, s.trial_days,
        DATEDIFF(NOW(), s.trial_end) AS days_overdue,
        DATEDIFF(s.trial_end, NOW()) AS days_remaining,
        t.id AS tid, t.name, t.email, t.slug, t.status AS tenant_status
      FROM subscriptions s
      JOIN tenants t ON t.id = s.tenant_id
      WHERE s.status IN ('trialing', 'trial_expired')
        AND s.trial_end IS NOT NULL
      ORDER BY s.trial_end ASC
    `);

    for (const row of subTrials) {
      try {
        const daysOverdue = row.days_overdue || 0;
        const daysRemaining = row.days_remaining || 0;

        // ── Case A: Trial expired > 7 days → SUSPEND tenant ──
        if (daysOverdue > 7 && row.tenant_status !== 'suspended') {
          // Check if they upgraded to a paid subscription meanwhile
          const [paidSub] = await query(
            "SELECT id FROM subscriptions WHERE tenant_id = ? AND status = 'active' AND plan != 'trial'",
            [row.tenant_id]
          );
          if (!paidSub) {
            await execute("UPDATE subscriptions SET status = 'trial_expired' WHERE id = ?", [row.sub_id]);
            await execute("UPDATE tenants SET status = 'suspended' WHERE id = ?", [row.tenant_id]);
            console.log(`[TrialEnforcer] Suspended tenant ${row.tenant_id} (${row.name}) — trial expired ${daysOverdue} days ago`);
            results.suspended++;

            if (row.email) {
              try {
                const branding = await getTenantBranding(row.tenant_id);
                const html = buildEmailTemplate(branding, `
                  <h2 style="color:#dc2626;">Account Suspended</h2>
                  <p>Hi <strong>${row.name}</strong>,</p>
                  <p>Your trial period expired ${daysOverdue} days ago, and your account has been suspended.</p>
                  <p>All API access has been disabled. <strong>Your data is safe and will be preserved</strong> — we never delete tenant data.</p>
                  <p>To restore access, please subscribe to a plan:</p>
                  <a href="https://traseallo.com/pricing" style="display:inline-block;padding:12px 24px;background:#2563eb;color:#fff;border-radius:8px;text-decoration:none;font-weight:600;">View Plans & Subscribe</a>
                  <p style="margin-top:20px;color:#6b7280;">If you have any questions, contact our support team at info@traseallo.com</p>
                `);
                await sendEmail({ to: row.email, subject: `⚠️ Account Suspended — ${row.name}`, html });
              } catch (e) { console.error(`[TrialEnforcer] Suspension email error:`, e.message); }
            }
          }
        }

        // ── Case B: Trial just expired (0-7 days overdue) → mark trial_expired, send grace warning ──
        else if (daysOverdue >= 0 && daysOverdue <= 7 && row.sub_status === 'trialing') {
          // Mark subscription as trial_expired
          await execute("UPDATE subscriptions SET status = 'trial_expired' WHERE id = ?", [row.sub_id]);
          // Also update tenant status if still 'trial'
          if (row.tenant_status === 'trial') {
            await execute("UPDATE tenants SET status = 'trial_expired' WHERE id = ?", [row.tenant_id]);
          }
          console.log(`[TrialEnforcer] Trial expired for tenant ${row.tenant_id} (${row.name}) — ${daysOverdue} days ago`);
          results.expired++;

          if (row.email) {
            try {
              const graceDaysLeft = 7 - daysOverdue;
              const branding = await getTenantBranding(row.tenant_id);
              const html = buildEmailTemplate(branding, `
                <h2 style="color:#f59e0b;">Your Free Trial Has Ended</h2>
                <p>Hi <strong>${row.name}</strong>,</p>
                <p>Your 7-day free trial has ended. Your account access has been restricted.</p>
                ${graceDaysLeft > 0 ? `<p>You have <strong>${graceDaysLeft} day(s)</strong> before your account is fully suspended.</p>` : ''}
                <p><strong>Your data is safe</strong> — we'll never delete your tenant data.</p>
                <p>Subscribe now to restore full access:</p>
                <a href="https://traseallo.com/pricing" style="display:inline-block;padding:12px 24px;background:#2563eb;color:#fff;border-radius:8px;text-decoration:none;font-weight:600;">Upgrade Now</a>
              `);
              await sendEmail({ to: row.email, subject: `🚫 Trial Ended — Upgrade to Continue`, html });
            } catch (e) { console.error(`[TrialEnforcer] Expiry email error:`, e.message); }
          }
        }

        // ── Case C: Already trial_expired, send periodic grace warnings (day 3, 5, 7) ──
        else if (row.sub_status === 'trial_expired' && daysOverdue >= 1 && daysOverdue <= 7) {
          if ([3, 5, 7].includes(daysOverdue) && row.email) {
            const graceDaysLeft = 7 - daysOverdue;
            results.warned++;
            try {
              const branding = await getTenantBranding(row.tenant_id);
              const html = buildEmailTemplate(branding, `
                <h2 style="color:#dc2626;">Account Suspension Warning</h2>
                <p>Hi <strong>${row.name}</strong>,</p>
                <p>Your trial expired ${daysOverdue} days ago. ${graceDaysLeft > 0 ? `Your account will be fully suspended in <strong>${graceDaysLeft} day(s)</strong>.` : 'Your account will be suspended today.'}</p>
                <p>Subscribe to keep your data accessible:</p>
                <a href="https://traseallo.com/pricing" style="display:inline-block;padding:12px 24px;background:#dc2626;color:#fff;border-radius:8px;text-decoration:none;font-weight:600;">Subscribe Now — Urgent</a>
              `);
              await sendEmail({ to: row.email, subject: `🔴 ${graceDaysLeft > 0 ? `${graceDaysLeft} day(s) left` : 'Last chance'} — Subscribe to avoid suspension`, html });
            } catch (e) { console.error(`[TrialEnforcer] Grace email error:`, e.message); }
          }
        }

        // ── Case D: Trial still active, expiring soon → REMINDERS (day 3, 6, 7 of trial) ──
        else if (daysRemaining > 0 && daysRemaining <= 4 && row.sub_status === 'trialing') {
          // Send reminders: 4 days left (day 3), 1 day left (day 6), last day (day 7)
          if ([1, 2, 4].includes(daysRemaining) && row.email) {
            results.reminders++;
            const dayOfTrial = (row.trial_days || 7) - daysRemaining;
            try {
              const branding = await getTenantBranding(row.tenant_id);
              const urgency = daysRemaining <= 1 ? '#dc2626' : '#f59e0b';
              const html = buildEmailTemplate(branding, `
                <h2 style="color:${urgency};">Trial Expiring ${daysRemaining === 1 ? 'Tomorrow' : `in ${daysRemaining} Days`}</h2>
                <p>Hi <strong>${row.name}</strong>,</p>
                <p>Your free trial ${daysRemaining === 1 ? 'expires <strong>tomorrow</strong>' : `expires in <strong>${daysRemaining} day(s)</strong>`}.</p>
                <p>Don't lose access — upgrade now to keep all your data and settings:</p>
                <a href="https://traseallo.com/pricing" style="display:inline-block;padding:12px 24px;background:#2563eb;color:#fff;border-radius:8px;text-decoration:none;font-weight:600;">Choose a Plan</a>
                <p style="margin-top:20px;color:#6b7280;">If you have any questions, we're here to help.</p>
              `);
              await sendEmail({ to: row.email, subject: `🔔 Trial expires in ${daysRemaining} day(s) — ${row.name}`, html });
            } catch (e) { console.error(`[TrialEnforcer] Reminder email error:`, e.message); }
          }
        }

      } catch (tenantErr) {
        console.error(`[TrialEnforcer] Error processing tenant ${row.tenant_id}:`, tenantErr.message);
        results.errors++;
      }
    }

    // ─── Phase 2: Legacy fallback — check tenants.trial_ends_at for any missed ───
    const legacyTrials = await query(`
      SELECT t.id, t.name, t.email, t.slug, t.status, t.trial_ends_at,
             DATEDIFF(NOW(), t.trial_ends_at) AS days_overdue
      FROM tenants t
      WHERE t.status = 'trial'
        AND t.trial_ends_at IS NOT NULL
        AND t.trial_ends_at < NOW()
        AND t.id NOT IN (
          SELECT tenant_id FROM subscriptions WHERE status IN ('trialing', 'trial_expired', 'active')
        )
    `);

    for (const tenant of legacyTrials) {
      try {
        if (tenant.days_overdue > 7) {
          await execute("UPDATE tenants SET status = 'suspended' WHERE id = ?", [tenant.id]);
          results.suspended++;
          console.log(`[TrialEnforcer] Legacy suspend: tenant ${tenant.id} (${tenant.name})`);
        } else {
          await execute("UPDATE tenants SET status = 'trial_expired' WHERE id = ?", [tenant.id]);
          results.expired++;
          console.log(`[TrialEnforcer] Legacy expire: tenant ${tenant.id} (${tenant.name})`);
        }
      } catch (e) {
        console.error(`[TrialEnforcer] Legacy error:`, e.message);
        results.errors++;
      }
    }

    console.log(`[TrialEnforcer] Complete — expired: ${results.expired}, suspended: ${results.suspended}, warned: ${results.warned}, reminders: ${results.reminders}, errors: ${results.errors}`);
    return results;
  } catch (err) {
    console.error('[TrialEnforcer] Fatal error:', err.message);
    throw err;
  }
}

/**
 * Check paid subscriptions approaching renewal and send reminder emails.
 * Sends reminders at: 7 days before, 3 days before, and 1 day before renewal.
 * Runs daily alongside trial enforcement.
 */
async function checkSubscriptionRenewals() {
  const results = { reminders: 0, errors: 0 };
  try {
    const subs = await query(`
      SELECT s.id, s.tenant_id, s.plan, s.billing_cycle, s.price_monthly, s.price_yearly,
             s.current_period_end,
             DATEDIFF(s.current_period_end, NOW()) AS days_until_renewal,
             t.name AS tenant_name, t.email AS tenant_email, t.currency
      FROM subscriptions s
      JOIN tenants t ON t.id = s.tenant_id
      WHERE s.status = 'active'
        AND s.plan != 'trial'
        AND s.current_period_end IS NOT NULL
        AND DATEDIFF(s.current_period_end, NOW()) IN (1, 3, 7)
    `);

    for (const sub of subs) {
      if (!sub.tenant_email) continue;
      try {
        const amount = sub.billing_cycle === 'yearly' ? sub.price_yearly : sub.price_monthly;
        const periodLabel = sub.billing_cycle === 'yearly' ? 'annual' : 'monthly';
        const renewDate = new Date(sub.current_period_end).toLocaleDateString('en-US', {
          year: 'numeric', month: 'long', day: 'numeric'
        });
        const branding = await getTenantBranding(sub.tenant_id);
        const urgency = sub.days_until_renewal <= 1 ? '#f59e0b' : '#2563eb';
        const html = buildEmailTemplate(branding, `
          <h2 style="color:${urgency};">Subscription Renewing ${sub.days_until_renewal === 1 ? 'Tomorrow' : `in ${sub.days_until_renewal} Days`}</h2>
          <p>Hi <strong>${sub.tenant_name}</strong>,</p>
          <p>Your <strong>${periodLabel}</strong> subscription will renew on <strong>${renewDate}</strong>.</p>
          <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;padding:16px;margin:16px 0;">
            <div style="margin-bottom:8px;"><span style="color:#6b7280;">Plan:</span> <strong>${sub.plan.charAt(0).toUpperCase() + sub.plan.slice(1)}</strong></div>
            <div style="margin-bottom:8px;"><span style="color:#6b7280;">Cycle:</span> <strong>${sub.billing_cycle === 'yearly' ? 'Annual (15% off)' : 'Monthly'}</strong></div>
            <div><span style="color:#6b7280;">Amount:</span> <strong style="color:#f97316;">${sub.currency || 'AED'} ${Number(amount).toFixed(2)}</strong></div>
          </div>
          <p>Your payment method will be charged automatically. To update payment or change plans:</p>
          <a href="https://dispatch.traseallo.com/settings?tab=subscription" style="display:inline-block;padding:12px 24px;background:#2563eb;color:#fff;border-radius:8px;text-decoration:none;font-weight:600;">Manage Subscription</a>
          <p style="margin-top:20px;color:#6b7280;">Questions? Contact support@traseallo.com</p>
        `);
        await sendEmail({
          to: sub.tenant_email,
          subject: `Subscription renews ${sub.days_until_renewal === 1 ? 'tomorrow' : `in ${sub.days_until_renewal} days`} — ${sub.tenant_name}`,
          html
        });
        results.reminders++;
        console.log(`[RenewalReminder] Sent ${sub.days_until_renewal}-day reminder to tenant ${sub.tenant_id} (${sub.tenant_name})`);
      } catch (e) {
        console.error(`[RenewalReminder] Error for tenant ${sub.tenant_id}:`, e.message);
        results.errors++;
      }
    }

    if (results.reminders > 0) {
      console.log(`[RenewalReminder] Sent ${results.reminders} renewal reminders, ${results.errors} errors`);
    }
  } catch (err) {
    console.error('[RenewalReminder] Fatal error:', err.message);
  }
  return results;
}

/**
 * Safety net for cancelled paid subscriptions.
 * Catches cases where Stripe webhook (customer.subscription.deleted) was missed.
 * 1. Subscriptions with cancel_at_period_end=1 and cancel_at in the past → mark cancelled
 * 2. Cancelled subscriptions where tenant is still active → fix tenant status
 */
async function enforceCancelledSubscriptions() {
  const results = { cancelled: 0, tenantFixed: 0, deactivated: 0, errors: 0 };

  try {
    // Phase 1: Subscriptions past their cancel_at date that weren't processed
    const pastCancel = await query(`
      SELECT s.id, s.tenant_id, s.stripe_subscription_id, t.name, t.email
      FROM subscriptions s
      JOIN tenants t ON t.id = s.tenant_id
      WHERE (s.cancel_at_period_end = 1 OR s.cancel_at IS NOT NULL)
        AND s.cancel_at IS NOT NULL
        AND s.cancel_at < NOW()
        AND s.status = 'active'
    `);

    for (const row of pastCancel) {
      try {
        await execute(
          "UPDATE subscriptions SET status = 'cancelled', cancelled_at = NOW(), cancel_at_period_end = 0 WHERE id = ?",
          [row.id]
        );
        results.cancelled++;
        console.log(`[CancellationEnforcer] Force-cancelled subscription ${row.id} for tenant ${row.tenant_id} (missed webhook)`);
      } catch (e) {
        console.error(`[CancellationEnforcer] Error cancelling sub ${row.id}:`, e.message);
        results.errors++;
      }
    }

    // Phase 2: Tenants still 'active' but all subscriptions are cancelled
    const orphanedTenants = await query(`
      SELECT t.id, t.name, t.email
      FROM tenants t
      WHERE t.status = 'active'
        AND t.id IN (SELECT tenant_id FROM subscriptions WHERE status = 'cancelled')
        AND t.id NOT IN (SELECT tenant_id FROM subscriptions WHERE status IN ('active', 'trialing', 'past_due'))
    `);

    for (const tenant of orphanedTenants) {
      try {
        await execute("UPDATE tenants SET status = 'cancelled' WHERE id = ?", [tenant.id]);
        await execute("UPDATE users SET is_active = 0 WHERE tenant_id = ? AND role != 'admin'", [tenant.id]);
        results.tenantFixed++;
        results.deactivated++;
        console.log(`[CancellationEnforcer] Fixed orphaned tenant ${tenant.id} (${tenant.name}) — set to cancelled`);
      } catch (e) {
        console.error(`[CancellationEnforcer] Error fixing tenant ${tenant.id}:`, e.message);
        results.errors++;
      }
    }

    if (results.cancelled > 0 || results.tenantFixed > 0) {
      console.log(`[CancellationEnforcer] Complete — cancelled: ${results.cancelled}, tenants fixed: ${results.tenantFixed}, errors: ${results.errors}`);
    }
  } catch (err) {
    console.error('[CancellationEnforcer] Fatal error:', err.message);
  }
  return results;
}

export function stopTrialEnforcer() {
  if (cronJob) {
    cronJob.stop();
    cronJob = null;
    console.log('[TrialEnforcer] Cron stopped');
  }
}
