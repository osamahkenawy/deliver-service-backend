/**
 * stripe.js — Stripe payment integration for plan upgrades
 * 
 * Endpoints:
 *   POST /api/stripe/create-checkout-session  — create Stripe checkout session for plan upgrade
 *   POST /api/stripe/webhook                  — handle Stripe webhook events
 *   GET  /api/stripe/subscription-status      — get current subscription status
 */
import express from 'express';
import Stripe from 'stripe';
import { query, execute } from '../lib/database.js';
import { authMiddleware } from '../middleware/auth.js';

const router = express.Router();

const STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || '';
const stripe = new Stripe(STRIPE_SECRET_KEY);

// Plan pricing in AED (converted to fils for Stripe — 1 AED = 100 fils)
const PLAN_PRICES = {
  starter: {
    monthly: 75000,   // 750 AED
    yearly: 810000,   // 8100 AED (750 * 12 * 0.9 = 10% discount)
    max_users: 5,
    max_drivers: 10,
    max_orders: 1000,
  },
  professional: {
    monthly: 135000,  // 1350 AED
    yearly: 1458000,  // 14580 AED (1350 * 12 * 0.9)
    max_users: 15,
    max_drivers: 50,
    max_orders: 5000,
  },
  enterprise: {
    monthly: 250000,  // 2500 AED
    yearly: 2700000,  // 27000 AED (2500 * 12 * 0.9)
    max_users: 9999,
    max_drivers: 9999,
    max_orders: 999999,
  },
};

const PLAN_NAMES = {
  starter: 'Starter Plan',
  professional: 'Professional Plan',
  enterprise: 'Enterprise Plan',
};

/**
 * POST /api/stripe/create-checkout-session
 * Creates a Stripe checkout session for a plan upgrade
 */
router.post('/create-checkout-session', authMiddleware, async (req, res) => {
  try {
    const { plan, billing_cycle = 'monthly' } = req.body;
    const tenantId = req.tenantId;

    if (!plan || !PLAN_PRICES[plan]) {
      return res.status(400).json({ success: false, message: 'Invalid plan. Choose starter, professional, or enterprise.' });
    }

    if (!['monthly', 'yearly'].includes(billing_cycle)) {
      return res.status(400).json({ success: false, message: 'Invalid billing cycle.' });
    }

    const priceAmountFils = PLAN_PRICES[plan][billing_cycle];
    const planName = PLAN_NAMES[plan];

    // Get tenant info for metadata
    const [tenant] = await query('SELECT name, email, slug FROM tenants WHERE id = ?', [tenantId]);
    if (!tenant) {
      return res.status(404).json({ success: false, message: 'Tenant not found' });
    }

    const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:5173';

    const session = await stripe.checkout.sessions.create({
      payment_method_types: ['card'],
      mode: 'subscription',
      line_items: [{
        price_data: {
          currency: 'aed',
          product_data: {
            name: `Traseallo ${planName}`,
            description: `${planName} — ${billing_cycle === 'yearly' ? 'Annual' : 'Monthly'} subscription`,
            metadata: {
              plan_slug: plan,
            },
          },
          unit_amount: priceAmountFils,
          recurring: {
            interval: billing_cycle === 'yearly' ? 'year' : 'month',
          },
        },
        quantity: 1,
      }],
      metadata: {
        tenant_id: String(tenantId),
        plan: plan,
        billing_cycle: billing_cycle,
        tenant_name: tenant.name,
      },
      customer_email: tenant.email || req.user?.email,
      success_url: `${frontendUrl}/settings?tab=subscription&payment=success&plan=${plan}`,
      cancel_url: `${frontendUrl}/settings?tab=subscription&payment=cancelled`,
      allow_promotion_codes: true,
    });

    return res.json({
      success: true,
      sessionId: session.id,
      url: session.url,
    });
  } catch (err) {
    console.error('[Stripe] Create checkout session error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to create checkout session' });
  }
});

/**
 * POST /api/stripe/webhook
 * Handle Stripe webhook events (plan activation, cancellation, etc.)
 */
router.post('/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  const sig = req.headers['stripe-signature'];
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;

  let event;
  try {
    if (webhookSecret && sig) {
      event = stripe.webhooks.constructEvent(req.body, sig, webhookSecret);
    } else {
      // Dev mode — parse directly
      event = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
    }
  } catch (err) {
    console.error('[Stripe Webhook] Signature verification failed:', err.message);
    return res.status(400).json({ error: 'Webhook signature verification failed' });
  }

  try {
    switch (event.type) {
      case 'checkout.session.completed': {
        const session = event.data.object;
        const { tenant_id, plan, billing_cycle } = session.metadata || {};

        if (tenant_id && plan) {
          const planConfig = PLAN_PRICES[plan];
          if (planConfig) {
            // Update subscription
            const [existingSub] = await query(
              'SELECT id FROM subscriptions WHERE tenant_id = ? ORDER BY id DESC LIMIT 1',
              [tenant_id]
            );

            const periodDays = billing_cycle === 'yearly' ? 365 : 30;
            
            if (existingSub) {
              await execute(
                `UPDATE subscriptions SET 
                  plan = ?, status = 'active', max_users = ?, billing_cycle = ?,
                  price_monthly = ?, price_yearly = ?,
                  current_period_start = NOW(), current_period_end = DATE_ADD(NOW(), INTERVAL ? DAY),
                  stripe_subscription_id = ?, stripe_customer_id = ?
                WHERE id = ?`,
                [plan, planConfig.max_users, billing_cycle,
                 planConfig.monthly / 100, planConfig.yearly / 100,
                 periodDays,
                 session.subscription || null, session.customer || null,
                 existingSub.id]
              );
            } else {
              await execute(
                `INSERT INTO subscriptions (tenant_id, plan, status, max_users, billing_cycle, price_monthly, price_yearly, started_at, current_period_start, current_period_end, stripe_subscription_id, stripe_customer_id)
                 VALUES (?, ?, 'active', ?, ?, ?, ?, NOW(), NOW(), DATE_ADD(NOW(), INTERVAL ? DAY), ?, ?)`,
                [tenant_id, plan, planConfig.max_users, billing_cycle,
                 planConfig.monthly / 100, planConfig.yearly / 100,
                 periodDays,
                 session.subscription || null, session.customer || null]
              );
            }

            // Update tenant status to active
            await execute('UPDATE tenants SET status = "active" WHERE id = ?', [tenant_id]);

            console.log(`[Stripe] Tenant ${tenant_id} upgraded to ${plan} (${billing_cycle})`);
          }
        }
        break;
      }

      case 'customer.subscription.deleted': {
        const subscription = event.data.object;
        // Find tenant by stripe subscription ID
        const [sub] = await query(
          'SELECT tenant_id FROM subscriptions WHERE stripe_subscription_id = ?',
          [subscription.id]
        );
        if (sub) {
          await execute(
            "UPDATE subscriptions SET status = 'cancelled' WHERE stripe_subscription_id = ?",
            [subscription.id]
          );
          console.log(`[Stripe] Subscription cancelled for tenant ${sub.tenant_id}`);
        }
        break;
      }

      case 'invoice.payment_failed': {
        const invoice = event.data.object;
        const [sub] = await query(
          'SELECT tenant_id FROM subscriptions WHERE stripe_customer_id = ?',
          [invoice.customer]
        );
        if (sub) {
          console.log(`[Stripe] Payment failed for tenant ${sub.tenant_id}`);
        }
        break;
      }
    }
  } catch (err) {
    console.error('[Stripe Webhook] Processing error:', err.message);
  }

  res.json({ received: true });
});

/**
 * GET /api/stripe/subscription-status
 * Get current subscription status including Stripe info
 */
router.get('/subscription-status', authMiddleware, async (req, res) => {
  try {
    const [sub] = await query(
      `SELECT s.*, p.name as plan_name, p.slug as plan_slug
       FROM subscriptions s 
       LEFT JOIN plans p ON p.slug = s.plan AND p.is_active = 1
       WHERE s.tenant_id = ? 
       ORDER BY s.id DESC LIMIT 1`,
      [req.tenantId]
    );

    if (!sub) {
      return res.json({
        success: true,
        data: {
          plan: 'trial',
          status: 'none',
          has_stripe: false,
        }
      });
    }

    return res.json({
      success: true,
      data: {
        plan: sub.plan,
        plan_name: sub.plan_name || sub.plan,
        status: sub.status,
        max_users: sub.max_users,
        billing_cycle: sub.billing_cycle,
        current_period_end: sub.current_period_end,
        has_stripe: !!sub.stripe_subscription_id,
        stripe_subscription_id: sub.stripe_subscription_id || null,
      }
    });
  } catch (err) {
    console.error('[Stripe] Get subscription status error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to get subscription status' });
  }
});

export default router;
