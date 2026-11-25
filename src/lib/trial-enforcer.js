/**
 * trial-enforcer.js — Module D.4 Trial Expiry Enforcement
 * 
 * Runs a daily cron job that:
 *  1. Checks all subscriptions with status='trialing' and trial_end in the past
 *     (tenants still waiting for email verification are skipped: their trial
 *     starts when they verify)
 *  2. If trial expired → set subscription status to 'trial_expired', tenant status to 'trial_expired'
 *     (also done every hour by expireEndedTrials, so a trial ends on time rather
 *     than at the next 02:00 run)
 *  3. If trial expired > 7 days → suspend tenant entirely
 *  4. Sends reminder emails before the end: 1 day left for trials of 3 days or
 *     less (the length new signups get, lib/trial-config.js); 4, 2 and 1 days
 *     left for longer (older or extended) trials
 * 
 * Also exports a manual trigger for testing.
 */

import cron from 'node-cron';
import { query, execute, ensureBillingSchema } from './database.js';
import { sendEmail, buildEmailTemplate, trasealloBranding } from './email.js';
import { trialEndingEmail, paymentFailedEmail, offerEndingEmail } from './email-templates.js';
import { offerCovers } from './plan-pricing.js';
import { INTRO_OFFER_PERCENT_OFF, yearlyFromMonthly } from './billing-config.js';
import { TRIAL_DAYS, TRIAL_MAX_ORDERS } from './trial-config.js';
import { PLAN_DISPLAY } from '../middleware/plan-gate.js';
import { config } from '../config.js';

let cronJob = null;
let expiryJob = null;

// Super-admin contact for billing-issue digests & alerts.
// Override via env: SUPER_ADMIN_EMAIL=ops@traseallo.com
const SUPER_ADMIN_EMAIL = config.superAdminEmail;
// Hard cut-off: after this many days past_due, suspend the tenant.
const PAST_DUE_SUSPEND_AFTER_DAYS = Number(process.env.PAST_DUE_SUSPEND_AFTER_DAYS || 14);

// The dashboard, for links in the emails (Settings › Subscription has the plan picker)
const DASHBOARD_URL = (/^https?:\/\//.test(config.frontendUrl || '') && !/localhost/.test(config.frontendUrl)
  ? config.frontendUrl
  : 'https://dispatch.traseallo.com').replace(/\/$/, '');

/** What a company did in its trial, for the trial ending email. */
export async function trialUsage(tenantId) {
  try {
    const [o] = await query("SELECT COUNT(*) AS orders, SUM(status = 'delivered') AS delivered FROM orders WHERE tenant_id = ?", [tenantId]);
    const [d] = await query('SELECT COUNT(*) AS n FROM drivers WHERE tenant_id = ? AND is_active = 1', [tenantId]);
    return { orders: Number(o?.orders) || 0, delivered: Number(o?.delivered) || 0, drivers: Number(d?.n) || 0 };
  } catch {
    return { orders: 0, delivered: 0, drivers: null };
  }
}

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
    let pastDueSummary = { reminders: 0, suspended: 0, errors: 0 };
    try {
      pastDueSummary = await enforcePastDueSubscriptions();
    } catch (err) {
      console.error('[PastDueEnforcer] Error:', err.message);
    }
    try {
      await notifySuperAdminDailyDigest({ pastDueSummary });
    } catch (err) {
      console.error('[SuperAdminDigest] Error:', err.message);
    }
  });

  // Hourly (at :17): end trials on time; everything else stays in the daily run
  expiryJob = cron.schedule('17 * * * *', async () => {
    try {
      await expireEndedTrials();
    } catch (err) {
      console.error('[TrialEnforcer] Hourly expiry error:', err.message);
    }
  });

  console.log('[TrialEnforcer] Cron scheduled — daily at 02:00 AM, trial expiry hourly (super-admin: ' + SUPER_ADMIN_EMAIL + ')');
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
        (s.trial_end <= NOW()) AS has_ended,
        t.id AS tid, t.name, t.email, t.slug, t.status AS tenant_status, t.timezone
      FROM subscriptions s
      JOIN tenants t ON t.id = s.tenant_id
      WHERE s.status IN ('trialing', 'trial_expired')
        AND s.trial_end IS NOT NULL
        AND t.status <> 'pending_verification'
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
                const branding = trasealloBranding();
                const html = buildEmailTemplate(branding, `
                  <h2>Your account is suspended</h2>
                  <p>Hi <strong>${row.name}</strong>,</p>
                  <p>Your trial ended ${daysOverdue} days ago, so your account is now suspended and API access is off.</p>
                  <p><strong>Your data is safe.</strong> We never delete it.</p>
                  <p>Pick a plan to switch everything back on:</p>
                  <a href="https://traseallo.com/pricing" style="display:inline-block;padding:12px 24px;background:#2563eb;color:#fff;border-radius:8px;text-decoration:none;font-weight:600;">See plans</a>
                  <p>Questions? Reply to this email or write to support@traseallo.com.</p>
                `);
                await sendEmail({ to: row.email, subject: `Your Traseallo account is suspended: ${row.name}`, html, sender: 'support' });
              } catch (e) { console.error(`[TrialEnforcer] Suspension email error:`, e.message); }
            }
          }
        }

        // ── Case B: Trial just expired (0-7 days overdue) → mark trial_expired, send grace warning ──
        // has_ended compares the exact time: DATEDIFF alone is 0 all through the last
        // day, which used to end the trial (and send this email) hours early
        else if (Number(row.has_ended) === 1 && daysOverdue <= 7 && row.sub_status === 'trialing') {
          await expireTrial(row, results);
        }

        // ── Case C: Already trial_expired, send DAILY grace warnings (every day 1-7) ──
        else if (row.sub_status === 'trial_expired' && daysOverdue >= 1 && daysOverdue <= 7) {
          if (row.email) {
            const graceDaysLeft = 7 - daysOverdue;
            results.warned++;
            try {
              const branding = trasealloBranding();
              const html = buildEmailTemplate(branding, `
                <h2>Your account will be suspended ${graceDaysLeft > 0 ? `in ${graceDaysLeft} day${graceDaysLeft === 1 ? '' : 's'}` : 'today'}</h2>
                <p>Hi <strong>${row.name}</strong>,</p>
                <p>Your trial ended ${daysOverdue} day${daysOverdue === 1 ? '' : 's'} ago. ${graceDaysLeft > 0 ? `Your account will be suspended in <strong>${graceDaysLeft} day${graceDaysLeft === 1 ? '' : 's'}</strong>.` : 'Your account will be suspended today.'}</p>
                <p>Pick a plan to keep your account and data open:</p>
                <a href="https://traseallo.com/pricing" style="display:inline-block;padding:12px 24px;background:#dc2626;color:#fff;border-radius:8px;text-decoration:none;font-weight:600;">Choose a plan</a>
              `);
              await sendEmail({ to: row.email, subject: graceDaysLeft > 0 ? `${graceDaysLeft} day${graceDaysLeft === 1 ? '' : 's'} left: pick a Traseallo plan to avoid suspension` : 'Last chance: pick a Traseallo plan to avoid suspension', html, sender: 'support' });
            } catch (e) { console.error(`[TrialEnforcer] Grace email error:`, e.message); }
          }
        }

        // ── Case D: Trial still active, expiring soon → REMINDERS ──
        // By each trial's own length, so trials started before the switch to 3 days
        // (or extended by an admin) keep the longer schedule
        else if (daysRemaining > 0 && row.sub_status === 'trialing') {
          const trialLength = Number(row.trial_days) || TRIAL_DAYS;
          const reminderDays = trialLength <= 3 ? [1] : [1, 2, 4];
          if (reminderDays.includes(daysRemaining) && row.email) {
            results.reminders++;
            try {
              const usage = await trialUsage(row.tenant_id);
              const { subject, html } = trialEndingEmail({
                companyName: row.name, trialEnd: row.trial_end, daysLeft: daysRemaining,
                orders: usage.orders, delivered: usage.delivered, ordersLimit: TRIAL_MAX_ORDERS, drivers: usage.drivers,
                plansUrl: `${DASHBOARD_URL}/settings?tab=subscription`, timeZone: row.timezone || undefined,
              });
              await sendEmail({ to: row.email, subject, html, sender: 'support' });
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
 * End one trial whose time is up: subscription (and tenant) → trial_expired, plus
 * the "trial has ended" email. The UPDATE re-checks the row, so a trial restarted in
 * the meantime (email verification) or already ended by another run is left alone.
 */
async function expireTrial(row, results) {
  const daysOverdue = row.days_overdue || 0;
  const ended = await execute(
    "UPDATE subscriptions SET status = 'trial_expired' WHERE id = ? AND status = 'trialing' AND trial_end <= NOW()",
    [row.sub_id]
  );
  if (!ended?.affectedRows) return;
  await execute("UPDATE tenants SET status = 'trial_expired' WHERE id = ? AND status = 'trial'", [row.tenant_id]);
  console.log(`[TrialEnforcer] Trial expired for tenant ${row.tenant_id} (${row.name}) — ${daysOverdue} days ago`);
  results.expired++;

  if (row.email) {
    try {
      const graceDaysLeft = 7 - daysOverdue;
      const branding = trasealloBranding();
      const html = buildEmailTemplate(branding, `
        <h2>Your free trial has ended</h2>
        <p>Hi <strong>${row.name}</strong>,</p>
        <p>Your free trial has ended, so your account is now limited.</p>
        ${graceDaysLeft > 0 ? `<p>You have <strong>${graceDaysLeft} day${graceDaysLeft === 1 ? '' : 's'}</strong> before your account is suspended.</p>` : ''}
        <p><strong>Your data is safe.</strong> We never delete it.</p>
        <p>Pick a plan to switch everything back on:</p>
        <a href="https://traseallo.com/pricing" style="display:inline-block;padding:12px 24px;background:#2563eb;color:#fff;border-radius:8px;text-decoration:none;font-weight:600;">Choose a plan</a>
      `);
      await sendEmail({ to: row.email, subject: 'Your Traseallo trial has ended', html, sender: 'support' });
    } catch (e) { console.error(`[TrialEnforcer] Expiry email error:`, e.message); }
  }
}

/**
 * Hourly: end the trials whose time is up. The daily run alone left a 3-day trial
 * usable for up to a day after it ended. Reminders, grace warnings and suspension
 * stay in the daily run, since they send one email per run.
 */
export async function expireEndedTrials() {
  const results = { expired: 0, errors: 0 };
  const rows = await query(`
    SELECT s.id AS sub_id, s.tenant_id, DATEDIFF(NOW(), s.trial_end) AS days_overdue,
           t.name, t.email, t.status AS tenant_status
    FROM subscriptions s
    JOIN tenants t ON t.id = s.tenant_id
    WHERE s.status = 'trialing'
      AND s.trial_end IS NOT NULL
      AND s.trial_end <= NOW()
      AND DATEDIFF(NOW(), s.trial_end) <= 7
      AND t.status <> 'pending_verification'
  `);
  for (const row of rows) {
    try {
      await expireTrial(row, results);
    } catch (err) {
      console.error(`[TrialEnforcer] Hourly expiry error for tenant ${row.tenant_id}:`, err.message);
      results.errors++;
    }
  }
  if (results.expired || results.errors) {
    console.log(`[TrialEnforcer] Hourly expiry — expired: ${results.expired}, errors: ${results.errors}`);
  }
  return results;
}

/**
 * Check paid subscriptions approaching renewal and send reminder emails.
 * Sends reminders at: 7 days before, 3 days before, and 1 day before renewal.
 * Runs daily alongside trial enforcement.
 */
export async function checkSubscriptionRenewals() {
  const results = { reminders: 0, errors: 0 };
  try {
    await ensureBillingSchema(); // subscriptions.currency
    const subs = await query(`
      SELECT s.id, s.tenant_id, s.plan, s.billing_cycle, s.price_monthly, s.price_yearly,
             s.current_period_end, s.offer_ends_at,
             DATEDIFF(s.current_period_end, NOW()) AS days_until_renewal,
             t.name AS tenant_name, t.email AS tenant_email, s.currency
      FROM subscriptions s
      JOIN tenants t ON t.id = s.tenant_id
      WHERE s.status = 'active'
        AND s.plan != 'trial'
        AND COALESCE(s.cancel_at_period_end, 0) = 0
        AND s.current_period_end IS NOT NULL
        AND DATEDIFF(s.current_period_end, NOW()) IN (1, 3, 7)
    `);

    for (const sub of subs) {
      if (!sub.tenant_email) continue;
      try {
        let amount = sub.billing_cycle === 'yearly' ? sub.price_yearly : sub.price_monthly;
        let offerLine = '';
        // Launch offer (pricing v2): price_monthly is the regular price. A renewal before the offer
        // ends is 50% off; the first renewal after it gets the offer ending email instead.
        const offerEndS = sub.offer_ends_at ? new Date(sub.offer_ends_at).getTime() / 1000 : null;
        const renewS = new Date(sub.current_period_end).getTime() / 1000;
        if (sub.billing_cycle !== 'yearly' && offerEndS) {
          const until = new Date(offerEndS * 1000).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' });
          if (offerCovers(offerEndS, renewS)) {
            const regular = Number(amount);
            amount = Math.round(regular * (100 - INTRO_OFFER_PERCENT_OFF)) / 100;
            offerLine = `<p>This renewal is at your launch offer price (${INTRO_OFFER_PERCENT_OFF}% off until ${until}). After that the plan is ${sub.currency || 'AED'} ${regular.toFixed(2)} a month.</p>`;
          } else if (renewS <= offerEndS + 3 * 86400) {
            const planName = PLAN_DISPLAY[sub.plan] || PLAN_DISPLAY[sub.plan === 'professional' ? 'growth' : sub.plan] || sub.plan;
            const regular = Number(amount);
            const { subject, html } = offerEndingEmail({
              companyName: sub.tenant_name, planName,
              offerPrice: Math.round(regular * (100 - INTRO_OFFER_PERCENT_OFF)) / 100, regularPrice: regular,
              yearlyPrice: yearlyFromMonthly(Math.round(regular * (100 - INTRO_OFFER_PERCENT_OFF)) / 100),
              currency: sub.currency || 'AED', renewsOn: new Date(sub.current_period_end),
              daysLeft: sub.days_until_renewal, manageUrl: `${DASHBOARD_URL}/settings?tab=subscription`,
            });
            await sendEmail({ sender: 'support', to: sub.tenant_email, subject, html });
            results.reminders++;
            console.log(`[RenewalReminder] Sent ${sub.days_until_renewal}-day launch offer ending reminder to tenant ${sub.tenant_id} (${sub.tenant_name})`);
            continue;
          }
        }
        const periodLabel = sub.billing_cycle === 'yearly' ? 'annual' : 'monthly';
        const renewDate = new Date(sub.current_period_end).toLocaleDateString('en-US', {
          year: 'numeric', month: 'long', day: 'numeric'
        });
        const branding = trasealloBranding();
        const html = buildEmailTemplate(branding, `
          <h2>Your plan renews ${sub.days_until_renewal === 1 ? 'tomorrow' : `in ${sub.days_until_renewal} days`}</h2>
          <p>Hi <strong>${sub.tenant_name}</strong>,</p>
          <p>Your <strong>${periodLabel}</strong> subscription will renew on <strong>${renewDate}</strong>.</p>
          <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;padding:16px;margin:16px 0;">
            <div style="margin-bottom:8px;"><span style="color:#6b7280;">Plan:</span> <strong>${sub.plan.charAt(0).toUpperCase() + sub.plan.slice(1)}</strong></div>
            <div style="margin-bottom:8px;"><span style="color:#6b7280;">Cycle:</span> <strong>${sub.billing_cycle === 'yearly' ? 'Yearly' : 'Monthly'}</strong></div>
            <div><span style="color:#6b7280;">Amount:</span> <strong style="color:#f97316;">${sub.currency || 'AED'} ${Number(amount).toFixed(2)}</strong></div>
          </div>
          ${offerLine}
          <p>Your payment method will be charged automatically. To update payment or change plans:</p>
          <a href="https://dispatch.traseallo.com/settings?tab=subscription" style="display:inline-block;padding:12px 24px;background:#2563eb;color:#fff;border-radius:8px;text-decoration:none;font-weight:600;">Manage your plan</a>
          <p>Questions? Reply to this email or write to support@traseallo.com.</p>
        `);
        await sendEmail({
          sender: 'support',
          to: sub.tenant_email,
          subject: `Your Traseallo plan renews ${sub.days_until_renewal === 1 ? 'tomorrow' : `in ${sub.days_until_renewal} days`}: ${sub.tenant_name}`,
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

/**
 * Daily dunning for paid subscriptions in `past_due` (failed payment).
 *
 * Logic per tenant:
 *  - Compute days_past_due = days since current_period_end (or updated_at if no period_end).
 *  - Day 1..PAST_DUE_SUSPEND_AFTER_DAYS: send a DAILY reminder email to the tenant
 *    asking them to update their payment method / retry payment.
 *  - After PAST_DUE_SUSPEND_AFTER_DAYS days: mark subscription `suspended`,
 *    update tenant status to `suspended`, and send a final notice.
 */
export async function enforcePastDueSubscriptions() {
  const results = { reminders: 0, suspended: 0, recovered: 0, errors: 0, tenants: [] };
  try {
    await ensureBillingSchema();

    // Safety net for a missed invoice.paid webhook: ask Stripe before chasing or
    // suspending anyone. A customer who already paid gets restored, not suspended.
    const { refreshSubscriptionFromStripe } = await import('../routes/stripe.js');
    const linked = await query(
      `SELECT stripe_subscription_id FROM subscriptions
       WHERE stripe_subscription_id IS NOT NULL
         AND (status = 'past_due' OR (status = 'suspended' AND past_due_since IS NOT NULL))`
    );
    for (const { stripe_subscription_id } of linked) {
      try {
        const synced = await refreshSubscriptionFromStripe(stripe_subscription_id);
        if (synced && synced.status === 'active') {
          results.recovered++;
          console.log(`[PastDueEnforcer] Tenant ${synced.tenantId} is paid up in Stripe — restored to ${synced.status}`);
        }
      } catch (e) {
        console.error(`[PastDueEnforcer] Stripe check failed for ${stripe_subscription_id}:`, e.message);
      }
    }

    // Days count from the first missed payment. current_period_end is only a
    // fallback for rows that went past_due before past_due_since existed.
    const rows = await query(`
      SELECT s.id AS sub_id, s.tenant_id, s.plan, s.billing_cycle,
             s.price_monthly, s.price_yearly,
             s.current_period_end, s.updated_at, s.past_due_since,
             GREATEST(
               DATEDIFF(NOW(), COALESCE(s.past_due_since, s.current_period_end, s.updated_at)),
               1
             ) AS days_past_due,
             t.name AS tenant_name, t.email AS tenant_email,
             t.status AS tenant_status, s.currency
      FROM subscriptions s
      JOIN tenants t ON t.id = s.tenant_id
      WHERE s.status = 'past_due'
      ORDER BY s.updated_at ASC
    `);

    for (const row of rows) {
      try {
        const daysPastDue = Number(row.days_past_due) || 1;
        const amount = row.billing_cycle === 'yearly' ? row.price_yearly : row.price_monthly;
        const periodLabel = row.billing_cycle === 'yearly' ? 'annual' : 'monthly';
        const planLabel = (row.plan || '').charAt(0).toUpperCase() + (row.plan || '').slice(1);

        // ── Suspend after grace window ──
        if (daysPastDue > PAST_DUE_SUSPEND_AFTER_DAYS) {
          // past_due_since stays set so a later payment can lift this suspension.
          await execute(
            "UPDATE subscriptions SET status = 'suspended', past_due_since = COALESCE(past_due_since, NOW()) WHERE id = ?",
            [row.sub_id]
          );
          if (row.tenant_status !== 'suspended') {
            await execute("UPDATE tenants SET status = 'suspended' WHERE id = ?", [row.tenant_id]);
          }
          results.suspended++;
          console.log(`[PastDueEnforcer] Suspended tenant ${row.tenant_id} (${row.tenant_name}) — ${daysPastDue} days past due`);

          if (row.tenant_email) {
            try {
              const branding = trasealloBranding();
              const html = buildEmailTemplate(branding, `
                <h2>Your account is suspended</h2>
                <p>Hi <strong>${row.tenant_name}</strong>,</p>
                <p>We could not take your payment for <strong>${daysPastDue} days</strong> in a row, so your account is now suspended.</p>
                <p><strong>Your data is safe.</strong> Update your card to switch everything back on:</p>
                <a href="https://dispatch.traseallo.com/settings?tab=subscription" style="display:inline-block;padding:12px 24px;background:#dc2626;color:#fff;border-radius:8px;text-decoration:none;font-weight:600;">Update payment</a>
                <p>Need help? Reply to this email or write to support@traseallo.com.</p>
              `);
              await sendEmail({ to: row.tenant_email, subject: `Your Traseallo account is suspended after a failed payment: ${row.tenant_name}`, html, sender: 'support' });
            } catch (e) { console.error('[PastDueEnforcer] Suspend email error:', e.message); }
          }
          results.tenants.push({ ...row, days_past_due: daysPastDue, action: 'suspended' });
          continue;
        }

        // ── Daily reminder ──
        if (row.tenant_email) {
          try {
            const daysLeft = Math.max(0, PAST_DUE_SUSPEND_AFTER_DAYS - daysPastDue);
            const { subject, html } = paymentFailedEmail({
              companyName: row.tenant_name, planName: PLAN_DISPLAY[row.plan] || planLabel, billingCycle: row.billing_cycle,
              amount, currency: row.currency || 'AED', triedOn: row.past_due_since || null,
              deadline: new Date(Date.now() + daysLeft * 86400000),
              updateUrl: `${DASHBOARD_URL}/settings?tab=subscription`,
            });
            await sendEmail({ sender: 'support', to: row.tenant_email, subject, html });
            results.reminders++;
          } catch (e) {
            console.error(`[PastDueEnforcer] Reminder email error for tenant ${row.tenant_id}:`, e.message);
            results.errors++;
          }
        }
        results.tenants.push({ ...row, days_past_due: daysPastDue, action: 'reminder' });
      } catch (e) {
        console.error(`[PastDueEnforcer] Error for tenant ${row.tenant_id}:`, e.message);
        results.errors++;
      }
    }

    if (results.reminders > 0 || results.suspended > 0) {
      console.log(`[PastDueEnforcer] Complete — reminders: ${results.reminders}, suspended: ${results.suspended}, errors: ${results.errors}`);
    }
  } catch (err) {
    console.error('[PastDueEnforcer] Fatal error:', err.message);
  }
  return results;
}

/**
 * Daily digest email to the super admin (config.superAdminEmail).
 * Lists every tenant currently in a billing-issue state:
 *  - past_due (payment failed)
 *  - trial_expired
 *  - suspended
 *
 * Sent every day, even if list is empty (so the admin knows the cron is alive).
 * Set SUPER_ADMIN_DIGEST_SKIP_EMPTY=1 to skip empty digests.
 */
export async function notifySuperAdminDailyDigest({ pastDueSummary } = {}) {
  try {
    const pastDue = await query(`
      SELECT s.id AS sub_id, s.tenant_id, s.plan, s.billing_cycle, s.current_period_end,
             GREATEST(DATEDIFF(NOW(), COALESCE(s.past_due_since, s.current_period_end, s.updated_at)), 1) AS days_overdue,
             t.name AS tenant_name, t.email AS tenant_email
      FROM subscriptions s JOIN tenants t ON t.id = s.tenant_id
      WHERE s.status = 'past_due'
      ORDER BY days_overdue DESC
    `);
    const trialExpired = await query(`
      SELECT s.tenant_id, s.trial_end,
             DATEDIFF(NOW(), s.trial_end) AS days_overdue,
             t.name AS tenant_name, t.email AS tenant_email
      FROM subscriptions s JOIN tenants t ON t.id = s.tenant_id
      WHERE s.status = 'trial_expired'
      ORDER BY days_overdue DESC
    `);
    const suspended = await query(`
      SELECT t.id AS tenant_id, t.name AS tenant_name, t.email AS tenant_email,
             s.plan, s.status AS sub_status, s.updated_at,
             DATEDIFF(NOW(), s.updated_at) AS days_suspended
      FROM tenants t
      LEFT JOIN subscriptions s ON s.tenant_id = t.id
      WHERE t.status = 'suspended'
      ORDER BY days_suspended DESC
    `);

    const total = pastDue.length + trialExpired.length + suspended.length;
    if (total === 0 && process.env.SUPER_ADMIN_DIGEST_SKIP_EMPTY === '1') {
      console.log('[SuperAdminDigest] No issues to report — skipping empty digest');
      return { sent: false, total: 0 };
    }

    const renderTable = (title, rows, columns) => {
      if (!rows.length) return `<h3 style="margin-top:24px;color:#16a34a;">${title}: none</h3>`;
      const head = columns.map(c => `<th style="text-align:left;padding:8px;border-bottom:1px solid #e5e7eb;font-size:12px;color:#6b7280;text-transform:uppercase;">${c.label}</th>`).join('');
      const body = rows.map(r => `<tr>${columns.map(c => `<td style="padding:8px;border-bottom:1px solid #f3f4f6;font-size:13px;">${c.value(r) ?? '—'}</td>`).join('')}</tr>`).join('');
      return `
        <h3 style="margin-top:24px;color:#dc2626;">${title} (${rows.length})</h3>
        <table style="width:100%;border-collapse:collapse;margin-top:8px;">
          <thead><tr>${head}</tr></thead>
          <tbody>${body}</tbody>
        </table>`;
    };

    const html = buildEmailTemplate(null, `
      <h2 style="color:#111827;">Daily Billing Issues Digest</h2>
      <p style="color:#6b7280;">${new Date().toUTCString()}</p>
      <p>Total tenants requiring attention: <strong>${total}</strong></p>
      ${renderTable('Past Due (payment failed)', pastDue, [
        { label: 'Tenant', value: r => `<strong>${r.tenant_name}</strong><br><span style="color:#6b7280;font-size:11px;">${r.tenant_email || ''}</span>` },
        { label: 'Plan', value: r => `${r.plan} / ${r.billing_cycle}` },
        { label: 'Days overdue', value: r => `<span style="color:#dc2626;font-weight:600;">${r.days_overdue}</span>` },
        { label: 'Period end', value: r => r.current_period_end ? new Date(r.current_period_end).toISOString().slice(0, 10) : '—' },
      ])}
      ${renderTable('Trial Expired', trialExpired, [
        { label: 'Tenant', value: r => `<strong>${r.tenant_name}</strong><br><span style="color:#6b7280;font-size:11px;">${r.tenant_email || ''}</span>` },
        { label: 'Trial end', value: r => r.trial_end ? new Date(r.trial_end).toISOString().slice(0, 10) : '—' },
        { label: 'Days overdue', value: r => `<span style="color:#dc2626;font-weight:600;">${r.days_overdue}</span>` },
      ])}
      ${renderTable('Suspended', suspended, [
        { label: 'Tenant', value: r => `<strong>${r.tenant_name}</strong><br><span style="color:#6b7280;font-size:11px;">${r.tenant_email || ''}</span>` },
        { label: 'Plan', value: r => r.plan || '—' },
        { label: 'Days suspended', value: r => r.days_suspended ?? '—' },
      ])}
      ${pastDueSummary ? `
        <hr style="margin:24px 0;border:none;border-top:1px solid #e5e7eb;">
        <p style="color:#6b7280;font-size:12px;">Today's dunning run: sent <strong>${pastDueSummary.reminders}</strong> reminder email(s), suspended <strong>${pastDueSummary.suspended}</strong> tenant(s), restored <strong>${pastDueSummary.recovered || 0}</strong> already paid in Stripe, errors: <strong>${pastDueSummary.errors}</strong>.</p>` : ''}
    `);

    await sendEmail({
      sender: 'support',
      to: SUPER_ADMIN_EMAIL,
      subject: `[Traseallo Billing] Daily digest: ${total} tenant(s) need attention`,
      html
    });
    console.log(`[SuperAdminDigest] Sent daily digest to ${SUPER_ADMIN_EMAIL} — ${total} tenants flagged`);
    return { sent: true, total, pastDue: pastDue.length, trialExpired: trialExpired.length, suspended: suspended.length };
  } catch (err) {
    console.error('[SuperAdminDigest] Error:', err.message);
    return { sent: false, error: err.message };
  }
}

/**
 * Real-time alert to super admin when a payment fails (called from Stripe webhook).
 * Keeps the admin in the loop the moment Stripe reports the failure.
 */
export async function notifySuperAdminPaymentFailed({ tenantId, tenantName, tenantEmail, plan, billingCycle, amount, currency, attemptCount, nextPaymentAttempt, hostedInvoiceUrl }) {
  try {
    const html = buildEmailTemplate(null, `
      <h2 style="color:#dc2626;">Payment Failed</h2>
      <p>A subscription payment just failed and the tenant has been moved to <strong>past_due</strong>.</p>
      <table style="border-collapse:collapse;margin-top:8px;">
        <tr><td style="padding:6px 12px;color:#6b7280;">Tenant:</td><td style="padding:6px 12px;"><strong>${tenantName || tenantId}</strong></td></tr>
        <tr><td style="padding:6px 12px;color:#6b7280;">Email:</td><td style="padding:6px 12px;">${tenantEmail || '—'}</td></tr>
        <tr><td style="padding:6px 12px;color:#6b7280;">Plan:</td><td style="padding:6px 12px;">${plan || '—'} / ${billingCycle || '—'}</td></tr>
        <tr><td style="padding:6px 12px;color:#6b7280;">Amount:</td><td style="padding:6px 12px;">${amount ? `${currency || 'AED'} ${Number(amount).toFixed(2)}` : '—'}</td></tr>
        <tr><td style="padding:6px 12px;color:#6b7280;">Attempt #:</td><td style="padding:6px 12px;">${attemptCount ?? '—'}</td></tr>
        <tr><td style="padding:6px 12px;color:#6b7280;">Next retry:</td><td style="padding:6px 12px;">${nextPaymentAttempt ? new Date(nextPaymentAttempt * 1000).toUTCString() : '—'}</td></tr>
      </table>
      ${hostedInvoiceUrl ? `<p style="margin-top:16px;"><a href="${hostedInvoiceUrl}" style="color:#2563eb;">View invoice in Stripe →</a></p>` : ''}
      <p style="color:#6b7280;font-size:12px;margin-top:16px;">Daily reminder emails to the customer will continue automatically. The tenant will be auto-suspended after ${PAST_DUE_SUSPEND_AFTER_DAYS} days past due.</p>
    `);
    await sendEmail({
      sender: 'support',
      to: SUPER_ADMIN_EMAIL,
      subject: `[Traseallo Billing] Payment failed: ${tenantName || tenantId}`,
      html
    });
    console.log(`[SuperAdminAlert] Sent payment-failed alert to ${SUPER_ADMIN_EMAIL} for tenant ${tenantId}`);
  } catch (err) {
    console.error('[SuperAdminAlert] Error:', err.message);
  }
}

export function stopTrialEnforcer() {
  if (expiryJob) {
    expiryJob.stop();
    expiryJob = null;
  }
  if (cronJob) {
    cronJob.stop();
    cronJob = null;
    console.log('[TrialEnforcer] Cron stopped');
  }
}
