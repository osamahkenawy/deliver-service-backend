/**
 * stripe.js — Stripe payment integration for plan upgrades
 * 
 * Endpoints:
 *   POST /api/stripe/create-checkout-session  — first-time subscription via Stripe Checkout
 *   POST /api/stripe/preview-upgrade          — preview prorated cost before upgrading
 *   POST /api/stripe/upgrade-subscription     — upgrade existing subscription with proration
 *   POST /api/stripe/webhook                  — handle Stripe webhook events
 *   POST /api/stripe/verify-session           — verify checkout session & activate plan
 *   GET  /api/stripe/subscription-status      — get current subscription status
 */
import express from 'express';
import Stripe from 'stripe';
import { query, execute, ensureBillingSchema } from '../lib/database.js';
import { authMiddleware } from '../middleware/auth.js';
import { sendEmail, buildEmailTemplate, trasealloBranding } from '../lib/email.js';
import { receiptEmail, planChangeEmail, trialEndingEmail } from '../lib/email-templates.js';
import { notifySuperAdminPaymentFailed, trialUsage } from '../lib/trial-enforcer.js';
import { TRIAL_MAX_ORDERS } from '../lib/trial-config.js';
import { config } from '../config.js';
import {
  YEARLY_MONTHS_CHARGED, yearlyFromMonthly, LOCAL_PLAN_PRICES, BILLING_CURRENCIES, billingCurrencyFor,
  INTRO_COUPON, INTRO_OFFER_PERCENT_OFF, regularFromOffer,
} from '../lib/billing-config.js';
import { tenantPriceList, introOfferStatus, introOfferEnd, offerCovers, ensureIntroCoupon } from '../lib/plan-pricing.js';
import { rememberAttribution } from '../lib/ad-attribution.js';
import { reportCheckoutStarted, reportFirstPayment } from '../lib/conversions.js';
// The accounting connector add-on (QB1, docs/quickbooks-2026-11/PLAN.md QB-D18 to QB-D24): a second line on the subscription while
// QuickBooks or Zoho Books is set up. The plan is always read from the plan's own line (planItemOf), never the first one
import { planItemOf, addonSwapOps, dueAtCheckout, addonLineItem, syncAccountingAddon, addonAmount } from '../lib/accounting-addon.js';

const router = express.Router();

const STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY;
if (!STRIPE_SECRET_KEY) {
  console.warn('[Stripe] STRIPE_SECRET_KEY not set in environment — Stripe features will fail');
}
const stripe = STRIPE_SECRET_KEY ? new Stripe(STRIPE_SECRET_KEY) : null;

// Export stripe instance for webhook handler in index.js
export { stripe };

// Guard: if Stripe isn't configured, reject all requests early
const requireStripe = (req, res, next) => {
  if (!stripe) {
    return res.status(503).json({ error: 'Stripe is not configured on this server' });
  }
  next();
};
router.use(requireStripe);

// AED plan prices come from plans.price_aed; SAR, USD, GBP and EUR from the fixed lists in
// lib/billing-config.js (LOCAL_PLAN_PRICES). A new subscription is billed in the tenant's
// currency when it's one of those, else USD; an existing one stays in its own currency.
// Amounts are always taken from the list for the currency being charged: charging the AED
// number in another currency once billed a USD tenant $125 for an AED 125 plan.
const BILLING_CURRENCY = 'aed';

const DOWNGRADE_MESSAGE = 'Downgrading your plan is not available through self-service. Please contact support@traseallo.com to request a plan change.';

// Plan prices are AED amounts. A subscription started in another currency before
// billing moved to AED can't be repriced from them (Stripe won't change a
// subscription's currency), so its plan changes go through support.
const NON_AED_MESSAGE = 'Your subscription is billed in a currency we can\'t change plans in. Please contact support@traseallo.com to change your plan.';

// Plan pricing in AED (converted to fils for Stripe — 1 AED = 100 fils)
// Hardcoded fallback — the primary source of truth is the `plans` DB table
// (same table the landing page reads from via GET /api/public/pricing)
const FALLBACK_PLAN_PRICES = {
  starter: {
    monthly: 12500,   // 125 AED
    yearly: 125000,   // 1250 AED (10 × monthly: 2 months free, lib/billing-config.js)
    max_users: 5,
    max_drivers: 10,
    max_orders: 1000,
    baseStops: 1000,
    extraRate: 0.007,
    level: 1,
  },
  // NOTE: DB slug is 'professional' (display name "Growth"). Keep this key in
  // sync with the plans table so the fallback works if the DB load fails.
  professional: {
    monthly: 22500,   // 225 AED
    yearly: 225000,   // 2250 AED (10 × monthly)
    max_users: 20,
    max_drivers: 50,
    max_orders: 3000,
    baseStops: 3000,
    extraRate: 0.01,
    level: 2,
  },
  enterprise: {
    monthly: 41500,   // 415 AED
    yearly: 415000,   // 4150 AED (10 × monthly)
    max_users: 100,
    max_drivers: 999,
    max_orders: 12000,
    baseStops: 12000,
    extraRate: 0.012,
    level: 3,
  },
};

const FALLBACK_PLAN_NAMES = {
  starter: 'Starter',
  professional: 'Growth',
  enterprise: 'Enterprise',
};

// ─── Dynamic plan loader (reads from the same DB table the landing page uses) ──
let _dbPlanCache = null;
let _dbPlanCacheTime = 0;
const DB_PLAN_CACHE_TTL = 60_000; // 1 minute

async function loadDbPlans() {
  const now = Date.now();
  if (_dbPlanCache && now - _dbPlanCacheTime < DB_PLAN_CACHE_TTL) return _dbPlanCache;
  try {
    const rows = await query(
      `SELECT slug, name, price_aed, max_drivers, max_users, max_orders_per_month,
              base_stops, extra_rate_aed, sort_order
       FROM plans WHERE is_active = 1 ORDER BY sort_order ASC`
    );
    if (rows?.length) {
      const map = {};
      rows.forEach((r, idx) => {
        const monthlyFils = Math.round(Number(r.price_aed) * 100);
        const yearlyFils = yearlyFromMonthly(monthlyFils);
        map[r.slug] = {
          monthly: monthlyFils,
          yearly: yearlyFils,
          max_users: r.max_users ?? 999999,
          max_drivers: r.max_drivers ?? 999999,
          max_orders: r.max_orders_per_month ?? 1000,
          baseStops: r.base_stops ?? 0,
          extraRate: Number(r.extra_rate_aed) || 0,
          level: idx + 1,
          name: r.name,
        };
      });
      _dbPlanCache = map;
      _dbPlanCacheTime = now;
      return map;
    }
  } catch (err) {
    console.warn('[Stripe] Failed to load plans from DB, using fallback:', err.message);
  }
  return null;
}

/**
 * Plan config with prices in `currency` (minor units: fils, halalas, cents, pence). AED comes
 * from the DB (else the hardcoded fallback); other currencies from LOCAL_PLAN_PRICES, with the
 * per-delivery extra scaled by the same ratio as the plan price. Plans without a price in that
 * currency are left out, so `prices[plan]` is falsy for them.
 */
async function getPlanPrices(currency = 'AED', priceList = 'regular') {
  const aed = (await loadDbPlans()) || FALLBACK_PLAN_PRICES;
  const cur = String(currency || 'AED').toUpperCase();
  let offer = aed;
  if (cur !== 'AED') {
    const list = LOCAL_PLAN_PRICES[cur] || {};
    offer = {};
    for (const [slug, cfg] of Object.entries(aed)) {
      if (list[slug] == null) continue;
      const monthly = Math.round(Number(list[slug]) * 100);
      const ratio = cfg.monthly ? monthly / cfg.monthly : 0;
      offer[slug] = { ...cfg, monthly, yearly: yearlyFromMonthly(monthly), extraRate: (Number(cfg.extraRate) || 0) * ratio };
    }
  }
  return withPriceList(offer, priceList);
}

/**
 * The DB and LOCAL_PLAN_PRICES hold the launch offer prices (pricing v2, lib/billing-config.js). On the
 * regular list the monthly price is double that; on the legacy list (accounts that paid before
 * 2026-11) it stays. Yearly is 10 × the offer price on both. `offerMonthly` is the offer price.
 */
function withPriceList(offerPrices, priceList) {
  const out = {};
  for (const [slug, cfg] of Object.entries(offerPrices)) {
    out[slug] = { ...cfg, offerMonthly: cfg.monthly, monthly: priceList === 'legacy' ? cfg.monthly : regularFromOffer(cfg.monthly) };
  }
  return out;
}

/** What a first checkout for `plan` would charge this tenant (the preview when there's no subscription) */
async function checkoutQuote(tenantId, plan, billingCycle, estimatedDeliveries) {
  const { currency, prices, offer } = await newSubscriptionPricing(tenantId, plan);
  const full = computeDynamicPrice(prices[plan], billingCycle, estimatedDeliveries) / 100;
  const withOffer = offer.eligible && billingCycle === 'monthly';
  return {
    full_amount: full,
    currency,
    ...(withOffer ? { intro_offer: { first_amount: offerAmount(full), months: offer.months, percent_off: offer.percentOff } } : {}),
  };
}

/** An amount with the launch offer discount (50% off), rounded to the minor unit */
const offerAmount = (amount) => Math.round(Number(amount) * (100 - INTRO_OFFER_PERCENT_OFF)) / 100;

/**
 * The currency a tenant's first subscription to `plan` is charged in, the plan prices in it (the
 * tenant's price list) and its launch offer (lib/plan-pricing.js introOfferStatus)
 */
async function newSubscriptionPricing(tenantId, plan) {
  const [tenant] = await query('SELECT currency FROM tenants WHERE id = ?', [tenantId]);
  const currency = billingCurrencyFor(tenant?.currency);
  const offer = await introOfferStatus(tenantId);
  const prices = await getPlanPrices(currency, offer.priceList);
  // A plan with no price in that currency is charged in AED
  if (prices[plan]) return { currency, prices, offer };
  return { currency: 'AED', prices: await getPlanPrices('AED', offer.priceList), offer };
}

function getPlanName(planConfig, slug) {
  if (planConfig?.[slug]?.name) return planConfig[slug].name;
  return FALLBACK_PLAN_NAMES[slug] || slug;
}

/**
 * Stripe API 2025+ moved `current_period_end` off the subscription object and
 * onto each subscription item. Read it from either location so we stay correct
 * regardless of the account's pinned API version.
 * @returns {number|null} Unix timestamp (seconds) or null.
 */
function getSubPeriodEnd(sub) {
  if (!sub) return null;
  return sub.current_period_end || sub.items?.data?.[0]?.current_period_end || null;
}

// ─── Stripe Price Cache ──────────────────────────────────────
// Cache Stripe Price IDs with TTL and max size to prevent memory leaks.
const stripePriceCache = {};
const stripePriceCacheTimestamps = {};
const STRIPE_PRICE_CACHE_TTL = 3600_000; // 1 hour
const STRIPE_PRICE_CACHE_MAX_SIZE = 100;

function getFromPriceCache(key) {
  const ts = stripePriceCacheTimestamps[key];
  if (!ts || Date.now() - ts > STRIPE_PRICE_CACHE_TTL) {
    delete stripePriceCache[key];
    delete stripePriceCacheTimestamps[key];
    return undefined;
  }
  return stripePriceCache[key];
}

function setInPriceCache(key, value) {
  // Evict oldest entries if cache is full
  const keys = Object.keys(stripePriceCache);
  if (keys.length >= STRIPE_PRICE_CACHE_MAX_SIZE) {
    const oldest = keys.sort((a, b) => (stripePriceCacheTimestamps[a] || 0) - (stripePriceCacheTimestamps[b] || 0))[0];
    delete stripePriceCache[oldest];
    delete stripePriceCacheTimestamps[oldest];
  }
  stripePriceCache[key] = value;
  stripePriceCacheTimestamps[key] = Date.now();
}

/** Invalidate all caches (call after plan price changes) */
export function invalidatePlanCaches() {
  _dbPlanCache = null;
  _dbPlanCacheTime = 0;
  Object.keys(stripePriceCache).forEach(k => { delete stripePriceCache[k]; delete stripePriceCacheTimestamps[k]; });
  console.log('[Stripe] All plan caches invalidated');
}

/**
 * Compute dynamic price in minor units based on estimated deliveries.
 * Formula: base + max(0, estimatedDeliveries - baseStops) * extraRate
 * Returns price in the minor unit of the currency planConfig came from (getPlanPrices).
 */
function computeDynamicPrice(planConfig, billingCycle, estimatedDeliveries) {
  const baseFils = planConfig[billingCycle];
  if (!estimatedDeliveries || estimatedDeliveries <= 0) return baseFils;

  const baseStops = planConfig.baseStops || 0;
  const extraRate = planConfig.extraRate || 0;
  const extra = Math.max(0, estimatedDeliveries - baseStops);
  const extraCostAed = extra * extraRate;
  // Yearly bills the extra for the same 10 months as the base price (matching frontend computePrice)
  const multiplier = billingCycle === 'yearly' ? YEARLY_MONTHS_CHARGED : 1;
  const extraCostFils = Math.round(extraCostAed * multiplier * 100);
  return baseFils + extraCostFils;
}

/**
 * Get or create a Stripe recurring Price for a given plan + billing cycle.
 * If estimatedDeliveries is provided, creates a custom price for the dynamic amount.
 * Stripe requires a persistent Price object for subscription updates / proration.
 */
async function getOrCreateStripePrice(plan, billingCycle, estimatedDeliveries = 0, currency = BILLING_CURRENCY, priceList = 'regular') {
  currency = String(currency).toLowerCase();
  const PLAN_PRICES = await getPlanPrices(currency, priceList);
  const planConfig = PLAN_PRICES[plan];
  if (!planConfig) throw new Error(`No ${currency.toUpperCase()} price for plan: ${plan}`);

  const unitAmount = estimatedDeliveries > 0
    ? computeDynamicPrice(planConfig, billingCycle, estimatedDeliveries)
    : planConfig[billingCycle];

  // Use amount in cache key so different delivery volumes get different prices
  const cacheKey = `${plan}_${billingCycle}_${unitAmount}_${currency}`;
  // Both price lists stay on sale (legacy accounts keep theirs, pricing v2), so neither archives the other
  const otherList = (await getPlanPrices(currency, priceList === 'legacy' ? 'regular' : 'legacy'))[plan];
  const keepAmounts = new Set([unitAmount, planConfig[billingCycle], otherList?.[billingCycle]].filter(Boolean));
  const cached = getFromPriceCache(cacheKey);
  if (cached) return cached;

  const interval = billingCycle === 'yearly' ? 'year' : 'month';
  const planName = getPlanName(PLAN_PRICES, plan);

  // Search for an existing active price with matching metadata
  const existingPrices = await stripe.prices.search({
    query: `active:'true' AND currency:'${currency}' AND metadata['traseallo_plan']:'${plan}' AND metadata['traseallo_cycle']:'${billingCycle}'`,
    limit: 10,
  });

  // Find one whose unit_amount still matches the DB price
  const match = existingPrices.data.find(p =>
    p.unit_amount === unitAmount && p.currency === currency && p.recurring?.interval === interval);
  if (match) {
    setInPriceCache(cacheKey, match.id);
    console.log(`[Stripe] Found existing price ${match.id} for ${cacheKey}`);
    return match.id;
  }

  // If there are stale prices with old amounts, archive them (subscriptions on them keep billing)
  for (const old of existingPrices.data) {
    if (!keepAmounts.has(old.unit_amount)) {
      try { await stripe.prices.update(old.id, { active: false }); } catch { /* ignore */ }
      console.log(`[Stripe] Archived stale price ${old.id} (was ${old.unit_amount}, now ${unitAmount})`);
    }
  }

  // Find or create a reusable Product for this plan (avoid duplicates)
  let product;
  const existingProducts = await stripe.products.search({
    query: `active:'true' AND metadata['traseallo_plan']:'${plan}'`,
    limit: 1,
  });
  if (existingProducts.data.length > 0) {
    product = existingProducts.data[0];
  } else {
    product = await stripe.products.create({
      name: `Traseallo ${planName}`,
      description: `${planName} subscription`,
      metadata: { traseallo_plan: plan },
    });
  }

  const price = await stripe.prices.create({
    product: product.id,
    unit_amount: unitAmount,
    currency,
    recurring: { interval },
    metadata: { traseallo_plan: plan, traseallo_cycle: billingCycle, traseallo_list: priceList },
  });

  setInPriceCache(cacheKey, price.id);
  console.log(`[Stripe] Created new price ${price.id} for ${cacheKey}`);
  return price.id;
}

/** Retrieve a subscription, or null if Stripe no longer has it. */
async function retrieveSubscription(id) {
  try {
    // Discounts expanded: the launch offer's end date is on the discount (lib/plan-pricing.js introOfferEnd)
    return await stripe.subscriptions.retrieve(id, { expand: ['discounts'] });
  } catch (err) {
    if (err.code === 'resource_missing') return null;
    throw err;
  }
}

const stripeId = (ref) => (ref && typeof ref === 'object' ? ref.id : ref) || null;

/** Subscription an invoice bills (API 2025+ moved it under parent.subscription_details). */
function invoiceSubscriptionId(invoice) {
  return stripeId(invoice.parent?.subscription_details?.subscription) || stripeId(invoice.subscription);
}

function isProrationLine(line) {
  return !!(line.parent?.subscription_item_details?.proration
    ?? line.parent?.invoice_item_details?.proration
    ?? line.proration);
}

/**
 * What a plan change costs today, from a preview invoice. Proration lines are
 * billed now, and so is a full-period line that starts now: switching monthly <->
 * yearly restarts the billing cycle and charges the new period immediately. A line
 * that starts at the next renewal is not due now.
 */
function summarizeChangePreview(invoice, prorationDate, periodEndTs) {
  const all = invoice.lines?.data || [];
  const billedNow = all.filter(l => isProrationLine(l) || (l.period?.start ?? Infinity) <= prorationDate + 300);
  const lines = billedNow.map(l => ({ description: l.description, amount: l.amount / 100, proration: isProrationLine(l) }));
  const credit = lines.filter(l => l.amount < 0).reduce((s, l) => s + l.amount, 0);
  const charge = lines.filter(l => l.amount > 0).reduce((s, l) => s + l.amount, 0);
  // Line amounts are before discounts. The launch offer (pricing v2) takes its 50% off the invoice:
  // shown as its own line so the lines add up to what is due.
  const sumDiscounts = (arr) => (arr || []).reduce((s, d) => s + (Number(d?.amount) || 0), 0);
  const discountMinor = billedNow.length === all.length
    ? sumDiscounts(invoice.total_discount_amounts)
    : billedNow.reduce((s, l) => s + sumDiscounts(l.discount_amounts), 0);
  const discount = discountMinor / 100;
  if (discount > 0) lines.push({ description: INTRO_COUPON.name, amount: -discount, proration: false, discount: true });
  // When every line is due now the preview is the immediate invoice, and amount_due
  // already accounts for discounts, account credit and tax.
  const dueNow = billedNow.length === all.length && invoice.amount_due != null
    ? invoice.amount_due / 100
    : Math.max(0, credit + charge - discount);
  // A full-period line billed now means the cycle restarted today (monthly <->
  // yearly); the next renewal is the end of that new period, not the old one.
  const newPeriod = billedNow.find(l => !isProrationLine(l) && l.amount > 0);
  const nextBillingTs = newPeriod?.period?.end || periodEndTs || 0;
  return { lines, credit, charge, discount, net: credit + charge - discount, dueNow, nextBillingTs };
}

/** The PaymentIntent collecting an invoice (API 2025+ lists it under invoice payments). */
async function getInvoicePaymentIntent(invoiceId) {
  try {
    const payments = await stripe.invoicePayments.list({
      invoice: invoiceId, limit: 5, expand: ['data.payment.payment_intent'],
    });
    const pi = payments.data.map(p => p.payment?.payment_intent).find(Boolean);
    if (!pi) return null;
    return typeof pi === 'string' ? await stripe.paymentIntents.retrieve(pi) : pi;
  } catch (err) {
    console.error(`[Stripe] Could not load payment for invoice ${invoiceId}:`, err.message);
    return null;
  }
}

const toSqlDateTime = (unixSeconds) => new Date(unixSeconds * 1000).toISOString().slice(0, 19).replace('T', ' ');

/** The launch offer is still running (its end is in the future) */
const offerRunning = (endSeconds) => !!endSeconds && endSeconds > Date.now() / 1000;

/** 409 body: no switch to yearly while the launch offer runs (it would take 50% off a whole year) */
function offerYearlyBlocked(endSeconds) {
  const ends = new Date(endSeconds * 1000);
  const when = ends.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' });
  return {
    success: false,
    offer_yearly_blocked: true,
    offer_ends_at: ends.toISOString(),
    message: `Your launch offer price runs until ${when}. You can switch to yearly after that, or write to support@traseallo.com and we will switch it for you.`,
  };
}

/**
 * POST /api/stripe/create-checkout-session
 * Creates a Stripe checkout session for FIRST-TIME subscription (no existing Stripe sub).
 * If tenant already has a Stripe subscription, returns has_subscription=true so the
 * frontend can use the upgrade-subscription endpoint instead.
 */
router.post('/create-checkout-session', authMiddleware, async (req, res) => {
  try {
    const { plan, billing_cycle = 'monthly' } = req.body;
    const estimated_deliveries = Math.min(500000, Math.max(0, parseInt(req.body.estimated_deliveries) || 0));
    const tenantId = req.tenantId;

    const PLAN_PRICES = await getPlanPrices();

    if (!plan || !PLAN_PRICES[plan]) {
      return res.status(400).json({ success: false, message: 'Invalid plan. Choose starter, growth, or enterprise.' });
    }

    if (!['monthly', 'yearly'].includes(billing_cycle)) {
      return res.status(400).json({ success: false, message: 'Invalid billing cycle.' });
    }

    // Check if tenant already has a Stripe subscription → route to upgrade instead
    const [existingSub] = await query(
      "SELECT stripe_subscription_id, stripe_customer_id, plan, billing_cycle AS sub_billing_cycle FROM subscriptions WHERE tenant_id = ? AND status = 'active' ORDER BY id DESC LIMIT 1",
      [tenantId]
    );

    if (existingSub?.stripe_subscription_id) {
      return res.json({
        success: true,
        has_subscription: true,
        current_plan: existingSub.plan,
        message: 'You already have an active subscription. Use the upgrade endpoint for proration.',
      });
    }

    // A subscription on hold for a failed payment is still live in Stripe, which
    // keeps retrying it. A second checkout would bill the tenant twice.
    const [heldSub] = await query(
      `SELECT stripe_subscription_id FROM subscriptions
       WHERE tenant_id = ? AND status IN ('past_due', 'suspended') AND stripe_subscription_id IS NOT NULL
       ORDER BY id DESC LIMIT 1`,
      [tenantId]
    );
    if (heldSub) {
      const live = await retrieveSubscription(heldSub.stripe_subscription_id);
      if (live && ['past_due', 'unpaid', 'incomplete'].includes(live.status)) {
        return res.status(409).json({
          success: false,
          needs_billing_update: true,
          message: 'Your subscription has an unpaid invoice. Open Manage Billing to update your card and pay it. Your plan reactivates automatically once it is paid.',
        });
      }
      if (live && !['canceled', 'incomplete_expired'].includes(live.status)) {
        return res.status(409).json({
          success: false,
          message: 'Your account is on hold. Please contact support@traseallo.com to restore it.',
        });
      }
    }

    // Prevent creating checkout for the same plan user is already on
    if (existingSub && existingSub.plan === plan && (existingSub.sub_billing_cycle || 'monthly') === billing_cycle) {
      return res.status(400).json({
        success: false,
        message: `You are already on the ${getPlanName(PLAN_PRICES, plan)} plan (${billing_cycle}). No payment needed.`,
      });
    }

    const planName = getPlanName(PLAN_PRICES, plan);

    // Get tenant info for metadata
    const [tenant] = await query('SELECT name, email, slug, currency FROM tenants WHERE id = ?', [tenantId]);
    if (!tenant) {
      return res.status(404).json({ success: false, message: 'Tenant not found' });
    }

    // Get or create a persistent Stripe Price (dynamic if estimated_deliveries > 0),
    // in the currency this tenant is billed in, from its price list (pricing v2)
    let { currency: billingCurrency, offer } = await newSubscriptionPricing(tenantId, plan);
    // Launch offer: a new account's first monthly plan is 50% off for 3 months (lib/plan-pricing.js).
    // Stripe won't take promotion codes together with a coupon, so codes stay for everyone else.
    const useOffer = offer.eligible && billing_cycle === 'monthly';
    if (useOffer) await ensureIntroCoupon(stripe);

    const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:5173';
    // An accounting app set up during the trial: its add-on joins the first paid month (QB-D20)
    const withAddon = await dueAtCheckout(tenantId, plan).catch(() => false);

    const createSession = async () => stripe.checkout.sessions.create({
      payment_method_types: ['card'],
      mode: 'subscription',
      line_items: [{ price: await getOrCreateStripePrice(plan, billing_cycle, estimated_deliveries, billingCurrency, offer.priceList), quantity: 1 },
        ...(withAddon ? [await addonLineItem(stripe, billingCurrency, billing_cycle)] : [])],
      metadata: {
        tenant_id: String(tenantId),
        plan: plan,
        billing_cycle: billing_cycle,
        tenant_name: tenant.name,
        estimated_deliveries: String(estimated_deliveries || 0),
        billing_currency: billingCurrency,
        price_list: offer.priceList,
        intro_offer: useOffer ? '1' : '0',
        accounting_addon: withAddon ? '1' : '0',
      },
      // Checkout metadata stays on the session; copy it to the subscription so
      // renewals and changes can be traced back to the tenant in Stripe.
      subscription_data: {
        metadata: { tenant_id: String(tenantId), plan, billing_cycle, price_list: offer.priceList, ...(useOffer ? { intro_offer: '1' } : {}) },
      },
      customer_email: tenant.email || req.user?.email,
      success_url: `${frontendUrl}/settings?tab=subscription&payment=success&plan=${plan}&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${frontendUrl}/settings?tab=subscription&payment=cancelled`,
      ...(useOffer ? { discounts: [{ coupon: INTRO_COUPON.id }] } : { allow_promotion_codes: true }),
    });
    let session;
    try {
      session = await createSession();
    } catch (err) {
      // Stripe refused the local currency (e.g. not enabled on the account): sell in AED
      // rather than lose the checkout
      if (billingCurrency === 'AED') throw err;
      console.error(`[Stripe] ${billingCurrency} checkout failed for tenant ${tenantId}, retrying in AED:`, err.message);
      billingCurrency = 'AED';
      session = await createSession();
    }

    // Keep the ad click for the payment that may follow, and report the visit (never holds up
    // checkout). A super admin signed in as the company isn't a customer on the payment page.
    if (!req.impersonatedBy) {
      rememberAttribution(tenantId, req)
        .then(() => reportCheckoutStarted({
          tenantId, checkoutId: session.id, plan, planName, billingCycle: billing_cycle,
          amount: session.amount_total, currency: session.currency,
        }))
        .catch(err => console.error('[Conversions] Checkout not reported:', err.message));
    }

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

// ─── Proration: Preview ──────────────────────────────────────

/**
 * POST /api/stripe/preview-upgrade
 * Preview the prorated cost of switching to a new plan.
 * Returns the exact amounts Stripe will charge (credit + charge = net).
 */
router.post('/preview-upgrade', authMiddleware, async (req, res) => {
  try {
    const { plan, billing_cycle = 'monthly' } = req.body;
    const estimated_deliveries = Math.min(500000, Math.max(0, parseInt(req.body.estimated_deliveries) || 0));
    const tenantId = req.tenantId;

    const priceList = await tenantPriceList(tenantId);
    const PLAN_PRICES = await getPlanPrices('AED', priceList);

    if (!plan || !PLAN_PRICES[plan]) {
      return res.status(400).json({ success: false, message: 'Invalid plan.' });
    }

    if (!['monthly', 'yearly'].includes(billing_cycle)) {
      return res.status(400).json({ success: false, message: 'Invalid billing cycle.' });
    }

    // Get current subscription
    const [sub] = await query(
      "SELECT id, plan, billing_cycle, stripe_subscription_id, stripe_customer_id FROM subscriptions WHERE tenant_id = ? AND status = 'active' ORDER BY id DESC LIMIT 1",
      [tenantId]
    );

    if (!sub?.stripe_subscription_id) {
      return res.json({
        success: true,
        has_subscription: false,
        message: 'No active Stripe subscription. A full checkout is required.',
        ...(await checkoutQuote(tenantId, plan, billing_cycle, estimated_deliveries)),
      });
    }

    // Plan level validation
    const currentLevel = PLAN_PRICES[sub.plan]?.level || 0;
    const newLevel = PLAN_PRICES[plan]?.level || 0;
    const isUpgrade = newLevel > currentLevel;
    const isDowngrade = newLevel < currentLevel;
    const isSamePlan = plan === sub.plan && billing_cycle === (sub.billing_cycle || 'monthly');

    if (isSamePlan) {
      return res.status(400).json({ success: false, message: 'You are already on this plan and billing cycle.' });
    }

    if (isDowngrade) {
      return res.status(400).json({ success: false, message: DOWNGRADE_MESSAGE, downgrade_blocked: true });
    }

    // Retrieve the Stripe subscription to get the current item
    const stripeSub = await retrieveSubscription(sub.stripe_subscription_id);
    if (!stripeSub || stripeSub.status === 'canceled') {
      return res.json({
        success: true,
        has_subscription: false,
        message: 'Stripe subscription is no longer active. A full checkout is required.',
        ...(await checkoutQuote(tenantId, plan, billing_cycle, estimated_deliveries)),
      });
    }

    const currentItem = planItemOf(stripeSub);
    if (!currentItem) {
      return res.status(500).json({ success: false, message: 'Subscription has no items.' });
    }

    // Launch offer still running: the coupon would take 50% off a whole year, so yearly waits until it ends
    const offerEnd = introOfferEnd(stripeSub);
    if (billing_cycle === 'yearly' && offerRunning(offerEnd)) return res.status(409).json(offerYearlyBlocked(offerEnd));

    // The change is billed in the subscription's own currency (Stripe can't change it)
    const displayCurrency = (stripeSub.currency || BILLING_CURRENCY).toUpperCase();
    const SUB_PRICES = await getPlanPrices(displayCurrency, priceList);
    if (!BILLING_CURRENCIES.includes(displayCurrency) || !SUB_PRICES[plan]) {
      return res.status(409).json({ success: false, currency_change_required: true, message: NON_AED_MESSAGE });
    }
    const newPriceId = await getOrCreateStripePrice(plan, billing_cycle, estimated_deliveries, displayCurrency, priceList);
    // An accounting add-on line moves to the new cycle with the plan (QB-D23); dropping it on a free plan comes after
    const addonChange = await addonSwapOps(stripe, stripeSub, billing_cycle);

    // Preview exactly the change upgrade-subscription makes, so the amount the
    // customer confirms is the amount they are charged.
    const prorationDate = Math.floor(Date.now() / 1000);
    const upcomingInvoice = await stripe.invoices.createPreview({
      customer: sub.stripe_customer_id,
      subscription: sub.stripe_subscription_id,
      subscription_details: {
        items: [{ id: currentItem.id, price: newPriceId }, ...addonChange],
        proration_date: prorationDate,
        proration_behavior: 'always_invoice',
      },
    });

    const summary = summarizeChangePreview(upcomingInvoice, prorationDate, getSubPeriodEnd(stripeSub));
    const nextBilling = summary.nextBillingTs ? new Date(summary.nextBillingTs * 1000) : null;
    const nextBillingValid = nextBilling && !isNaN(nextBilling.getTime());
    const round2 = (n) => parseFloat(n.toFixed(2));
    // The next renewal is still at the offer price when it comes before the offer ends
    // With an accounting app set up the renewal carries the add-on too, at the new cycle's price (none on Enterprise, QB-D19)
    const addonNext = (await dueAtCheckout(tenantId, plan).catch(() => false)) ? (addonAmount(displayCurrency, billing_cycle) || 0) / 100 : 0;
    const regularNext = round2(computeDynamicPrice(SUB_PRICES[plan], billing_cycle, estimated_deliveries) / 100 + addonNext);
    const nextOnOffer = offerCovers(offerEnd, summary.nextBillingTs);

    return res.json({
      success: true,
      has_subscription: true,
      is_upgrade: isUpgrade,
      is_downgrade: isDowngrade,
      cycle_change: billing_cycle !== (sub.billing_cycle || 'monthly'),
      current_plan: sub.plan,
      current_plan_name: getPlanName(PLAN_PRICES, sub.plan),
      new_plan: plan,
      new_plan_name: getPlanName(PLAN_PRICES, plan),
      billing_cycle,
      proration: {
        credit: round2(summary.credit),         // negative number (unused current plan)
        charge: round2(summary.charge),         // positive number (new plan, billed now)
        discount: round2(summary.discount),     // positive number (launch offer, 50% off)
        net: round2(summary.net),
        amount_due_now: round2(summary.dueNow),
      },
      intro_offer: offerRunning(offerEnd)
        ? { ends_at: new Date(offerEnd * 1000).toISOString(), percent_off: INTRO_OFFER_PERCENT_OFF }
        : null,
      next_cycle: {
        amount: nextOnOffer ? offerAmount(regularNext) : regularNext,
        regular_amount: regularNext,
        accounting_addon: addonNext || null,
        on_offer: nextOnOffer,
        date: nextBillingValid ? nextBilling.toISOString() : null,
        date_formatted: nextBillingValid
          ? nextBilling.toLocaleDateString('en-AE', { year: 'numeric', month: 'long', day: 'numeric' })
          : 'Next billing cycle',
      },
      line_items: summary.lines.map(l => ({ ...l, currency: displayCurrency })),
      proration_date: prorationDate,
      currency: displayCurrency,
    });
  } catch (err) {
    console.error('[Stripe] Preview upgrade error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to preview upgrade: ' + err.message });
  }
});

// ─── Proration: Execute Upgrade ──────────────────────────────

/**
 * POST /api/stripe/upgrade-subscription
 * Upgrade an existing Stripe subscription in place, or switch it between monthly
 * and yearly. Stripe invoices the prorated difference immediately, and the change
 * only takes effect once that invoice is paid.
 */
router.post('/upgrade-subscription', authMiddleware, async (req, res) => {
  try {
    const { plan, billing_cycle = 'monthly', proration_date } = req.body;
    const estimated_deliveries = Math.min(500000, Math.max(0, parseInt(req.body.estimated_deliveries) || 0));
    const tenantId = req.tenantId;

    const priceList = await tenantPriceList(tenantId);
    const PLAN_PRICES = await getPlanPrices('AED', priceList);

    if (!plan || !PLAN_PRICES[plan]) {
      return res.status(400).json({ success: false, message: 'Invalid plan.' });
    }

    if (!['monthly', 'yearly'].includes(billing_cycle)) {
      return res.status(400).json({ success: false, message: 'Invalid billing cycle.' });
    }

    // Get current subscription
    const [sub] = await query(
      "SELECT id, plan, billing_cycle, stripe_subscription_id, stripe_customer_id FROM subscriptions WHERE tenant_id = ? AND status = 'active' ORDER BY id DESC LIMIT 1",
      [tenantId]
    );

    if (!sub?.stripe_subscription_id) {
      return res.status(400).json({
        success: false,
        message: 'No active Stripe subscription found. Please use checkout for first-time subscription.',
        needs_checkout: true,
      });
    }

    const currentLevel = PLAN_PRICES[sub.plan]?.level || 0;
    const newLevel = PLAN_PRICES[plan]?.level || 0;
    const isUpgrade = newLevel > currentLevel;
    const isDowngrade = newLevel < currentLevel;
    const isSamePlan = plan === sub.plan && billing_cycle === (sub.billing_cycle || 'monthly');

    if (isSamePlan) {
      return res.status(400).json({ success: false, message: 'You are already on this plan and billing cycle.' });
    }

    // BUG 4 FIX: Block downgrades — require contacting support
    if (isDowngrade) {
      return res.status(400).json({
        success: false,
        message: DOWNGRADE_MESSAGE,
        downgrade_blocked: true,
        current_plan: sub.plan,
        requested_plan: plan,
      });
    }

    // Retrieve the Stripe subscription
    let stripeSub = await retrieveSubscription(sub.stripe_subscription_id);
    if (!stripeSub || stripeSub.status === 'canceled') {
      return res.status(400).json({
        success: false,
        message: 'Stripe subscription is no longer active. Please use checkout.',
        needs_checkout: true,
      });
    }

    if (!planItemOf(stripeSub)) {
      return res.status(500).json({ success: false, message: 'Subscription has no items.' });
    }

    // Same rule as the preview: no yearly while the launch offer runs. The coupon stays on the
    // subscription through a monthly upgrade, so the new plan is 50% off until the offer ends.
    const offerEnd = introOfferEnd(stripeSub);
    if (billing_cycle === 'yearly' && offerRunning(offerEnd)) return res.status(409).json(offerYearlyBlocked(offerEnd));

    // Billed in the subscription's own currency (Stripe can't change it)
    const subCurrency = (stripeSub.currency || BILLING_CURRENCY).toUpperCase();
    const SUB_PRICES = await getPlanPrices(subCurrency, priceList);
    if (!BILLING_CURRENCIES.includes(subCurrency) || !SUB_PRICES[plan]) {
      return res.status(409).json({ success: false, currency_change_required: true, message: NON_AED_MESSAGE });
    }

    const newPriceId = await getOrCreateStripePrice(plan, billing_cycle, estimated_deliveries, subCurrency, priceList);
    const metadata = {
      ...stripeSub.metadata,
      plan: plan,
      billing_cycle: billing_cycle,
      previous_plan: sub.plan,
      upgraded_at: new Date().toISOString(),
      estimated_deliveries: String(estimated_deliveries || 0),
    };

    // A change is already waiting on payment: the customer just finished 3-D
    // Secure, abandoned it, or clicked twice. Never start a second change on top
    // of it, or two proration invoices could both end up paid.
    if (stripeSub.pending_update) {
      const pendingInvoiceId = stripeId(stripeSub.latest_invoice);
      const pendingInvoice = pendingInvoiceId ? await stripe.invoices.retrieve(pendingInvoiceId) : null;
      const intent = pendingInvoice?.status === 'open' ? await getInvoicePaymentIntent(pendingInvoiceId) : null;
      // The waiting change's prices (the plan's and, with an accounting app, the add-on's)
      const pendingPriceIds = (stripeSub.pending_update.subscription_items || []).map(i => stripeId(i.price));

      if (pendingInvoice?.status === 'paid' || ['succeeded', 'processing'].includes(intent?.status)) {
        // Paid. Stripe applies the change itself, sometimes a moment after the
        // browser gets back here.
        for (let i = 0; i < 5 && stripeSub.pending_update; i++) {
          await new Promise(r => setTimeout(r, 1000));
          stripeSub = await stripe.subscriptions.retrieve(sub.stripe_subscription_id);
        }
        if (stripeSub.pending_update) {
          // The customer.subscription.updated webhook records the new plan.
          return res.json({
            success: true,
            pending: true,
            plan,
            billing_cycle,
            message: 'Payment received. Your new plan will be active in a few moments.',
          });
        }
      } else if (pendingPriceIds.includes(newPriceId) && intent?.client_secret
        && ['requires_action', 'requires_confirmation'].includes(intent.status)) {
        // The same change is still waiting for 3-D Secure: finish that one.
        return res.status(402).json({
          success: false,
          message: 'Payment requires additional authentication. Please complete the verification.',
          requires_action: true,
          payment_intent_client_secret: intent.client_secret,
          invoice_id: pendingInvoiceId,
        });
      } else if (pendingInvoice?.status === 'open') {
        // Abandoned, declined, or a different plan now. Voiding the invoice
        // cancels the waiting change before a new one starts.
        try {
          await stripe.invoices.voidInvoice(pendingInvoiceId);
        } catch (voidErr) {
          console.error(`[Stripe] Could not void pending upgrade invoice ${pendingInvoiceId}:`, voidErr.message);
          return res.status(409).json({ success: false, message: 'A previous plan change is still being processed. Please try again in a minute.' });
        }
        stripeSub = await stripe.subscriptions.retrieve(sub.stripe_subscription_id);
      }
    }

    const currentItem = planItemOf(stripeSub);
    let updatedSub = stripeSub;
    if (currentItem.price?.id !== newPriceId) {
      // An accounting add-on line moves to the new cycle in the same change (QB-D23)
      const addonChange = await addonSwapOps(stripe, stripeSub, billing_cycle);
      // pending_if_incomplete: Stripe switches the plan only once the prorated
      // invoice is paid. A declined card or an unfinished 3-D Secure check leaves
      // the current plan in place, with nothing to roll back.
      updatedSub = await stripe.subscriptions.update(sub.stripe_subscription_id, {
        items: [{ id: currentItem.id, price: newPriceId }, ...addonChange],
        payment_behavior: 'pending_if_incomplete',
        proration_behavior: 'always_invoice',
        ...(Number.isFinite(Number(proration_date)) && proration_date ? { proration_date: Number(proration_date) } : {}),
      });
    }

    if (updatedSub.pending_update) {
      const invoiceId = stripeId(updatedSub.latest_invoice);
      const intent = invoiceId ? await getInvoicePaymentIntent(invoiceId) : null;

      if (intent?.client_secret && ['requires_action', 'requires_confirmation'].includes(intent.status)) {
        return res.status(402).json({
          success: false,
          message: 'Payment requires additional authentication. Please complete the verification.',
          requires_action: true,
          payment_intent_client_secret: intent.client_secret,
          invoice_id: invoiceId,
        });
      }

      // Declined. Voiding the invoice drops the pending change, so Stripe never
      // retries this charge and the customer stays on the plan they paid for.
      if (invoiceId) {
        try {
          await stripe.invoices.voidInvoice(invoiceId);
        } catch (voidErr) {
          console.error(`[Stripe] Could not void declined upgrade invoice ${invoiceId}:`, voidErr.message);
        }
      }

      console.error(`[Stripe] Upgrade payment failed for tenant ${tenantId}: pi=${intent?.status || 'unknown'}`);
      return res.status(402).json({
        success: false,
        message: 'Payment failed. Your card was declined or could not be charged. Please update your payment method and try again.',
        payment_failed: true,
      });
    }

    // Paid and applied. Note the change on the subscription in Stripe too; the
    // plan itself is read from the price, so a failure here changes nothing.
    try {
      updatedSub = await stripe.subscriptions.update(sub.stripe_subscription_id, { metadata });
    } catch (metaErr) {
      console.error('[Stripe] Could not update subscription metadata:', metaErr.message);
    }

    // Payment confirmed — activate new plan in our database (prices in the subscription's currency)
    const planConfig = SUB_PRICES[plan];
    const periodEndTs = getSubPeriodEnd(updatedSub);
    const periodEnd = periodEndTs ? new Date(periodEndTs * 1000) : null;
    const periodEndValid = periodEnd && !isNaN(periodEnd.getTime());
    const periodEndSql = periodEndValid ? toSqlDateTime(periodEndTs) : null;

    if (periodEndSql) {
      await execute(
        `UPDATE subscriptions SET
          plan = ?, status = 'active', max_users = ?, billing_cycle = ?,
          price_monthly = ?, price_yearly = ?, currency = ?,
          current_period_end = ?
        WHERE id = ?`,
        [plan, planConfig.max_users, billing_cycle,
         planConfig.monthly / 100, planConfig.yearly / 100, subCurrency,
         periodEndSql,
         sub.id]
      );
    } else {
      await execute(
        `UPDATE subscriptions SET
          plan = ?, status = 'active', max_users = ?, billing_cycle = ?,
          price_monthly = ?, price_yearly = ?, currency = ?,
          current_period_end = DATE_ADD(NOW(), INTERVAL ? DAY)
        WHERE id = ?`,
        [plan, planConfig.max_users, billing_cycle,
         planConfig.monthly / 100, planConfig.yearly / 100, subCurrency,
         billing_cycle === 'yearly' ? 365 : 30,
         sub.id]
      );
    }

    console.log(`[Stripe] Tenant ${tenantId} ${isUpgrade ? 'upgraded' : 'changed'} from ${sub.plan} (${sub.billing_cycle || 'monthly'}) to ${plan} (${billing_cycle}) with proration`);
    // The accounting add-on on the new plan: dropped on Enterprise, added if it was missing (never throws, QB-D23)
    syncAccountingAddon(tenantId, 'plan changed');

    // Log to platform_invoices (billing audit)
    try {
      await logBillingAudit(tenantId, sub.id, {
        type: isUpgrade ? 'proration_upgrade' : 'proration_change',
        previous_plan: sub.plan,
        new_plan: plan,
        billing_cycle,
        stripe_subscription_id: sub.stripe_subscription_id,
      });
    } catch (auditErr) {
      console.error('[Stripe] Billing audit log failed:', auditErr.message);
    }

    // Send invoice email (non-blocking)
    const cycleAmount = computeDynamicPrice(planConfig, billing_cycle, estimated_deliveries);
    const offerInfo = offerCovers(offerEnd, periodEndTs) ? { endsAt: new Date(offerEnd * 1000) } : null;
    sendProrationInvoiceEmail(tenantId, sub.plan, plan, billing_cycle, planConfig, isUpgrade, cycleAmount, subCurrency, offerInfo).catch(err => {
      console.error('[Stripe] Failed to send proration invoice email:', err.message);
    });

    return res.json({
      success: true,
      message: isUpgrade
        ? `Upgraded to ${getPlanName(PLAN_PRICES, plan)}! Prorated charge applied for the remaining billing period.`
        : `Plan changed to ${getPlanName(PLAN_PRICES, plan)} (${billing_cycle}). Prorated adjustment applied.`,
      plan,
      billing_cycle,
      is_upgrade: isUpgrade,
      current_period_end: periodEndValid ? periodEnd.toISOString() : new Date(Date.now() + (billing_cycle === 'yearly' ? 365 : 30) * 86400000).toISOString(),
    });
  } catch (err) {
    console.error('[Stripe] Upgrade subscription error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to upgrade subscription: ' + err.message });
  }
});

// ─── Billing Audit Log ───────────────────────────────────────

/**
 * Store a billing event in platform_invoices for audit trail.
 */
async function logBillingAudit(tenantId, subscriptionId, details) {
  const invoiceNumber = `PRO-${tenantId}-${Date.now().toString(36).toUpperCase()}`;
  const notes = JSON.stringify(details);
  const auditCurrency = details.currency || BILLING_CURRENCY.toUpperCase();

  await execute(
    `INSERT INTO platform_invoices (tenant_id, subscription_id, invoice_number, amount, currency, status, billing_period_start, billing_period_end, paid_at, payment_method, notes)
     VALUES (?, ?, ?, 0, ?, 'paid', CURDATE(), CURDATE(), NOW(), 'stripe_proration', ?)`,
    [tenantId, subscriptionId, invoiceNumber, auditCurrency, notes]
  );

  console.log(`[Billing Audit] ${invoiceNumber} — ${details.type}: ${details.previous_plan} → ${details.new_plan}`);
}

/**
 * Shared: activate a plan for a tenant after confirmed payment
 * Called by both webhook and verify-session endpoints (for first-time checkout)
 */
async function activatePlan(tenantId, plan, billingCycle, stripeSubscriptionId = null, stripeCustomerId = null, stripePeriodEnd = null, amountPaid = null) {
  await ensureBillingSchema();

  // Already activated: verify-session and the checkout webhook both land here,
  // and Stripe redelivers events. Replaying the original checkout would undo a
  // later upgrade or lift a payment hold, so take the current state from Stripe.
  if (stripeSubscriptionId) {
    const [known] = await query(
      'SELECT id FROM subscriptions WHERE tenant_id = ? AND stripe_subscription_id = ? LIMIT 1',
      [tenantId, stripeSubscriptionId]
    );
    if (known) {
      await refreshSubscriptionFromStripe(stripeSubscriptionId);
      return true;
    }
  }

  // Prices in the currency the checkout was paid in, from the tenant's price list (pricing v2)
  const priceList = await tenantPriceList(tenantId);
  let currency = String(amountPaid?.currency || BILLING_CURRENCY).toUpperCase();
  let planConfig = (await getPlanPrices(currency, priceList))[plan];
  if (!planConfig) {
    planConfig = (await getPlanPrices('AED', priceList))[plan];
    if (planConfig && currency !== 'AED') console.warn(`[Stripe] activatePlan: no ${currency} price for "${plan}", recording AED until the next sync`);
    currency = 'AED';
  }
  if (!planConfig) {
    console.error(`[Stripe] activatePlan: unknown plan "${plan}"`);
    return false;
  }

  // Use Stripe's actual period end if available, otherwise estimate
  const periodEndSql = stripePeriodEnd
    ? `'${new Date(stripePeriodEnd * 1000).toISOString().slice(0, 19).replace('T', ' ')}'`
    : `DATE_ADD(NOW(), INTERVAL ${billingCycle === 'yearly' ? 365 : 30} DAY)`;

  const [existingSub] = await query(
    'SELECT id, plan, status, stripe_subscription_id FROM subscriptions WHERE tenant_id = ? ORDER BY id DESC LIMIT 1',
    [tenantId]
  );

  if (existingSub) {
    await execute(
      `UPDATE subscriptions SET 
        plan = ?, status = 'active', max_users = ?, billing_cycle = ?,
        price_monthly = ?, price_yearly = ?, currency = ?,
        current_period_start = NOW(), current_period_end = ${periodEndSql}, past_due_since = NULL,
        stripe_subscription_id = COALESCE(?, stripe_subscription_id),
        stripe_customer_id = COALESCE(?, stripe_customer_id)
      WHERE id = ?`,
      [plan, planConfig.max_users, billingCycle,
       planConfig.monthly / 100, planConfig.yearly / 100, currency,
       stripeSubscriptionId, stripeCustomerId,
       existingSub.id]
    );
  } else {
    await execute(
      `INSERT INTO subscriptions (tenant_id, plan, status, max_users, billing_cycle, price_monthly, price_yearly, currency, started_at, current_period_start, current_period_end, stripe_subscription_id, stripe_customer_id)
       VALUES (?, ?, 'active', ?, ?, ?, ?, ?, NOW(), NOW(), ${periodEndSql}, ?, ?)`,
      [tenantId, plan, planConfig.max_users, billingCycle,
       planConfig.monthly / 100, planConfig.yearly / 100, currency,
       stripeSubscriptionId, stripeCustomerId]
    );
  }

  // Users are only switched off in bulk when a tenant is cancelled or suspended, so only then
  // turn them back on. A normal trial → paid upgrade keeps users the admin deactivated.
  const [prevTenant] = await query('SELECT status FROM tenants WHERE id = ?', [tenantId]);

  // Update tenant status to active
  await execute('UPDATE tenants SET status = "active" WHERE id = ?', [tenantId]);

  if (['cancelled', 'suspended'].includes(prevTenant?.status)) {
    await execute('UPDATE users SET is_active = 1 WHERE tenant_id = ?', [tenantId]);
  }

  console.log(`[Stripe] Tenant ${tenantId} activated ${plan} (${billingCycle})`);

  // Log billing audit for new subscription
  try {
    const [subRow] = await query('SELECT id FROM subscriptions WHERE tenant_id = ? ORDER BY id DESC LIMIT 1', [tenantId]);
    await logBillingAudit(tenantId, subRow?.id, {
      type: 'new_subscription',
      previous_plan: null,
      new_plan: plan,
      billing_cycle: billingCycle,
      stripe_subscription_id: stripeSubscriptionId,
    });
  } catch (auditErr) {
    console.error('[Stripe] Billing audit log failed:', auditErr.message);
  }

  // Billing period and launch offer end straight from Stripe (the offer's end is on its discount)
  if (stripeSubscriptionId) {
    try { await refreshSubscriptionFromStripe(stripeSubscriptionId); } catch (err) {
      console.error(`[Stripe] activatePlan: sync of ${stripeSubscriptionId} failed:`, err.message);
    }
  }

  // Send invoice emails (non-blocking — don't fail the activation)
  sendInvoiceEmails(tenantId, plan, billingCycle, planConfig, amountPaid).catch(err => {
    console.error('[Stripe] Failed to send invoice emails:', err.message);
  });

  // The first real payment, for the ad platforms (a 100% promotion code pays nothing)
  if (stripeSubscriptionId && amountPaid?.amount > 0) {
    reportFirstPayment({
      tenantId, subscriptionId: stripeSubscriptionId, plan, planName: getPlanName(null, plan), billingCycle,
      amount: amountPaid.amount, currency: amountPaid.currency,
    }).catch(err => console.error('[Conversions] First payment not reported:', err.message));
  }

  return true;
}

// Export activatePlan for use in standalone webhook handler
export { activatePlan };

/**
 * Send invoice email to both company email and all tenant admins after payment.
 */
async function sendInvoiceEmails(tenantId, plan, billingCycle, planConfig, amountPaid = null) {
  const recipients = await getInvoiceRecipients(tenantId);
  if (recipients.size === 0) return;

  const [tenant] = await query('SELECT id, name, slug, email, currency FROM tenants WHERE id = ?', [tenantId]);
  if (!tenant) return;

  // What Stripe actually charged (it includes extra deliveries and promo codes); the
  // plan's list price only when the caller doesn't know it.
  const tenantCurrency = (amountPaid?.currency || BILLING_CURRENCY).toUpperCase();
  const planName = getPlanName(null, plan);
  const priceAED = amountPaid?.amount != null
    ? (amountPaid.amount / 100).toFixed(2)
    : ((billingCycle === 'yearly' ? planConfig.yearly : planConfig.monthly) / 100).toFixed(2);
  const invoiceNumber = `INV-${tenantId}-${Date.now().toString(36).toUpperCase()}`;
  const periodEnd = new Date();
  periodEnd.setDate(periodEnd.getDate() + (billingCycle === 'yearly' ? 365 : 30));

  // Launch offer (pricing v2): say how long the offer price runs and what comes after
  let offerNote = '';
  try {
    const [row] = await query(
      "SELECT offer_ends_at FROM subscriptions WHERE tenant_id = ? AND offer_ends_at > NOW() ORDER BY id DESC LIMIT 1", [tenantId]);
    if (row?.offer_ends_at && billingCycle === 'monthly') {
      const until = new Date(row.offer_ends_at).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' });
      offerNote = ` Launch offer: you pay the offer price until ${until}, then ${tenantCurrency} ${(planConfig.monthly / 100).toLocaleString('en-US')} a month.`;
    }
  } catch { /* the note is optional */ }

  // Receipt (email kit, Figma 291:51): Traseallo's own billing email
  const { subject, html } = receiptEmail({
    amount: priceAED, currency: tenantCurrency, invoiceNumber, paidAt: new Date(),
    planName, billingCycle, nextPayment: periodEnd,
    planNote: `${planName} is active: up to ${planConfig.max_users} users and ${planConfig.max_orders ? `${Number(planConfig.max_orders).toLocaleString('en-US')} orders a month` : 'unlimited orders'}.${offerNote}`,
  });

  return broadcastEmail(recipients, subject, html, tenantId);
}

/**
 * Send proration invoice email after an in-place upgrade.
 */
async function sendProrationInvoiceEmail(tenantId, previousPlan, newPlan, billingCycle, planConfig, isUpgrade, cycleAmount = null, currency = 'AED', offerInfo = null) {
  const recipients = await getInvoiceRecipients(tenantId);
  if (recipients.size === 0) return;

  const [tenant] = await query('SELECT id, name, slug, email, currency FROM tenants WHERE id = ?', [tenantId]);
  if (!tenant) return;

  const tenantCurrency = currency;
  const prevName = getPlanName(null, previousPlan);
  const newName = getPlanName(null, newPlan);
  const regular = (cycleAmount ?? planConfig[billingCycle]) / 100;
  // While the launch offer runs, the next renewal is 50% off; the note says when the regular price starts
  const newPriceAED = (offerInfo ? offerAmount(regular) : regular).toFixed(2);
  const invoiceNumber = `PRO-${tenantId}-${Date.now().toString(36).toUpperCase()}`;
  const offerNote = offerInfo
    ? ` Launch offer: 50% off until ${offerInfo.endsAt.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' })}, then ${tenantCurrency} ${regular.toLocaleString('en-US')} a month.`
    : '';

  const { subject, html } = planChangeEmail({
    fromPlan: prevName, toPlan: newName, billingCycle, newPrice: newPriceAED, currency: tenantCurrency,
    invoiceNumber, changedAt: new Date(), isUpgrade,
    planNote: `${newName} is active: up to ${planConfig.max_users} users and ${planConfig.max_orders ? `${Number(planConfig.max_orders).toLocaleString('en-US')} orders a month` : 'unlimited orders'}.${offerNote}`,
  });

  return broadcastEmail(recipients, subject, html, tenantId);
}

/**
 * Send payment receipt email for recurring invoice payments (renewals, prorations).
 * Triggered by invoice.paid webhook for non-initial invoices.
 */
async function sendPaymentReceiptEmail(tenantId, plan, billingCycle, stripeInvoice) {
  const recipients = await getInvoiceRecipients(tenantId);
  if (recipients.size === 0) return;

  const [tenant] = await query('SELECT id, name, email FROM tenants WHERE id = ?', [tenantId]);
  if (!tenant) return;

  const planName = getPlanName(null, plan);
  const amountAED = (stripeInvoice.amount_paid / 100).toFixed(2);
  const currency = stripeInvoice.currency?.toUpperCase() || 'AED';
  const invoiceNumber = stripeInvoice.number || `REC-${tenantId}-${Date.now().toString(36).toUpperCase()}`;
  const { subject, html } = receiptEmail({
    amount: amountAED, currency, invoiceNumber, paidAt: stripeInvoice.status_transitions?.paid_at ? new Date(stripeInvoice.status_transitions.paid_at * 1000) : new Date(),
    planName, billingCycle, invoiceUrl: stripeInvoice.invoice_pdf || stripeInvoice.hosted_invoice_url || null,
  });

  return broadcastEmail(recipients, subject, html, tenantId);
}

// ─── Email Helpers ───────────────────────────────────────────

/**
 * Get deduplicated recipient set: company email + tenant email + admin emails
 */
async function getInvoiceRecipients(tenantId) {
  const [tenant] = await query('SELECT email FROM tenants WHERE id = ?', [tenantId]);
  const admins = await query("SELECT email FROM users WHERE tenant_id = ? AND role = 'admin' AND is_active = 1", [tenantId]);
  // BUG 13 FIX: Only include tenant email + admin emails — do NOT include the
  // company/platform SMTP email, as that is the sender not a recipient.
  const recipients = new Set();
  if (tenant?.email) recipients.add(tenant.email);
  for (const a of admins) { if (a.email) recipients.add(a.email); }
  return recipients;
}

/**
 * Send an email to all recipients in a set.
 */
async function broadcastEmail(recipients, subject, html, tenantId) {
  // Billing emails are Traseallo's own: from the support mailbox as "Traseallo", replies to
  // support (tenantId is only for the log line)
  const results = [];
  for (const to of recipients) {
    const result = await sendEmail({ to, subject, html, sender: 'support', fromName: 'Traseallo' });
    results.push({ to, ...result });
    console.log(`[Invoice Email] ${result.success ? '✅' : '❌'} Sent to ${to}`);
  }
  return results;
}


/**
 * POST /api/stripe/verify-session
 * Called by frontend after returning from Stripe Checkout redirect.
 * Retrieves the session from Stripe, verifies payment, and activates the plan.
 * This is the RELIABLE path — webhooks are a backup.
 */
router.post('/verify-session', authMiddleware, async (req, res) => {
  try {
    const { session_id } = req.body;
    const tenantId = req.tenantId;

    if (!session_id) {
      return res.status(400).json({ success: false, message: 'Missing session_id' });
    }

    // Retrieve the full checkout session from Stripe
    const session = await stripe.checkout.sessions.retrieve(session_id, {
      expand: ['subscription'],
    });

    if (!session) {
      return res.status(404).json({ success: false, message: 'Session not found' });
    }

    // Verify this session belongs to this tenant
    const sessionTenantId = session.metadata?.tenant_id;
    if (String(sessionTenantId) !== String(tenantId)) {
      return res.status(403).json({ success: false, message: 'Session does not belong to this tenant' });
    }

    // Check payment status ('no_payment_required' is a 100% promotion code)
    if (!['paid', 'no_payment_required'].includes(session.payment_status)) {
      return res.status(400).json({
        success: false,
        message: `Payment not completed. Status: ${session.payment_status}`,
        payment_status: session.payment_status,
      });
    }

    const { plan, billing_cycle } = session.metadata || {};
    if (!plan) {
      return res.status(400).json({ success: false, message: 'No plan info in session metadata' });
    }

    // Activate the plan — pass Stripe's actual period end if available
    const stripePeriodEnd = getSubPeriodEnd(session.subscription);
    const activated = await activatePlan(
      tenantId,
      plan,
      billing_cycle || 'monthly',
      session.subscription?.id || session.subscription || null,
      session.customer || null,
      stripePeriodEnd,
      { amount: session.amount_total, currency: session.currency },
    );

    if (!activated) {
      return res.status(500).json({ success: false, message: 'Failed to activate plan' });
    }

    return res.json({
      success: true,
      message: `Plan upgraded to ${plan} successfully!`,
      plan,
      billing_cycle: billing_cycle || 'monthly',
    });
  } catch (err) {
    console.error('[Stripe] Verify session error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to verify session: ' + err.message });
  }
});

/**
 * POST /api/stripe/webhook
 * Handle Stripe webhook events (plan activation, cancellation, etc.)
 * NOTE: The main webhook handler is registered in index.js BEFORE express.json()
 *       to preserve the raw body for signature verification.
 *       This router-level handler is a fallback for dev mode.
 */
router.post('/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  const sig = req.headers['stripe-signature'];
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;

  let event;
  try {
    if (webhookSecret && sig) {
      event = stripe.webhooks.constructEvent(req.body, sig, webhookSecret);
    } else if (!webhookSecret) {
      console.warn('[Stripe Webhook] STRIPE_WEBHOOK_SECRET not set — rejecting unsigned webhook');
      return res.status(400).json({ error: 'Webhook secret not configured' });
    } else {
      return res.status(400).json({ error: 'Missing stripe-signature header' });
    }
  } catch (err) {
    console.error('[Stripe Webhook] Signature verification failed:', err.message);
    return res.status(400).json({ error: 'Webhook signature verification failed' });
  }

  try {
    await handleStripeEvent(event);
  } catch (err) {
    console.error(`[Stripe Webhook] Processing error (${event.type} ${event.id}):`, err.message);
    // A non-2xx makes Stripe retry the event with backoff for up to 3 days.
    return res.status(500).json({ error: 'Webhook processing failed' });
  }

  res.json({ received: true });
});

/**
 * Bring our subscriptions row in line with a Stripe subscription: plan and cycle
 * (read from the price, so changes made in the billing portal or completed after
 * 3-D Secure count too), billing period, cancellation and payment status.
 * Pass a freshly retrieved subscription so an out-of-order webhook can't roll the
 * row back. Returns null when we don't track the subscription.
 */
export async function syncSubscriptionFromStripe(stripeSub) {
  await ensureBillingSchema();
  const [row] = await query(
    `SELECT s.id, s.tenant_id, s.plan, s.billing_cycle, s.status, s.past_due_since,
            s.cancel_at_period_end, t.status AS tenant_status
     FROM subscriptions s JOIN tenants t ON t.id = s.tenant_id
     WHERE s.stripe_subscription_id = ? ORDER BY s.id DESC LIMIT 1`,
    [stripeSub.id]
  );
  // Cancelled rows are final; customer.subscription.deleted owns them.
  if (!row || row.status === 'cancelled') return null;

  const PLAN_PRICES = await getPlanPrices();
  // The plan's own line (the accounting add-on is a second line, QB1)
  const item = planItemOf(stripeSub);
  const plan = [item?.price?.metadata?.traseallo_plan, stripeSub.metadata?.plan]
    .find(p => p && PLAN_PRICES[p]) || row.plan;
  const interval = item?.price?.recurring?.interval;
  const billingCycle = interval === 'year' ? 'yearly' : interval === 'month' ? 'monthly' : (row.billing_cycle || 'monthly');
  const planConfig = PLAN_PRICES[plan];
  // Amounts in the subscription's own currency: the list price, and for the cycle it's on,
  // what Stripe actually charges (older subscriptions can be on other amounts)
  const subCurrency = String(stripeSub.currency || BILLING_CURRENCY).toUpperCase();
  const listed = (await getPlanPrices(subCurrency, await tenantPriceList(row.tenant_id)))[plan];
  let priceMonthly = listed ? listed.monthly / 100 : null;
  let priceYearly = listed ? listed.yearly / 100 : null;
  const unitAmount = item?.price?.unit_amount;
  if (Number.isFinite(unitAmount) && (item?.quantity ?? 1) === 1) {
    if (billingCycle === 'yearly') priceYearly = unitAmount / 100;
    else priceMonthly = unitAmount / 100;
  }

  let status = row.status;
  let pastDueSql = '';
  let liftHold = false;
  if (['active', 'trialing'].includes(stripeSub.status)) {
    // Paid up. Only the dunning cron suspends with past_due_since set; a suspension
    // an admin placed has it empty and stays. The tenant is only unsuspended when
    // the dunning suspension is what's being lifted, never on a past_due row.
    if (row.status === 'past_due') status = 'active';
    if (row.status === 'suspended' && row.past_due_since) {
      status = 'active';
      liftHold = true;
    }
    if (row.past_due_since) pastDueSql = ', past_due_since = NULL';
  } else if (['past_due', 'unpaid'].includes(stripeSub.status)) {
    if (['active', 'past_due'].includes(row.status)) {
      status = 'past_due';
      pastDueSql = ', past_due_since = COALESCE(past_due_since, NOW())';
    }
  }

  const periodEndTs = getSubPeriodEnd(stripeSub);
  const periodStartTs = stripeSub.current_period_start || item?.current_period_start || null;
  const cancelling = !!(stripeSub.cancel_at_period_end || stripeSub.cancel_at);
  const cancelAtTs = stripeSub.cancel_at || (stripeSub.cancel_at_period_end ? periodEndTs : null);
  // Launch offer end (pricing v2): only known when the discounts were expanded (retrieveSubscription)
  const offerEndTs = introOfferEnd(stripeSub);
  const offerSql = offerEndTs === undefined ? '' : ', offer_ends_at = ?';
  const offerParams = offerEndTs === undefined ? [] : [offerEndTs ? toSqlDateTime(offerEndTs) : null];

  await execute(
    `UPDATE subscriptions SET
       plan = ?, billing_cycle = ?, max_users = COALESCE(?, max_users),
       price_monthly = COALESCE(?, price_monthly), price_yearly = COALESCE(?, price_yearly), currency = ?,
       current_period_start = COALESCE(?, current_period_start),
       current_period_end = COALESCE(?, current_period_end),
       cancel_at_period_end = ?, cancel_at = ?,
       status = ?${pastDueSql}${offerSql}
     WHERE id = ?`,
    [plan, billingCycle, planConfig?.max_users ?? null,
     priceMonthly, priceYearly, subCurrency,
     periodStartTs ? toSqlDateTime(periodStartTs) : null,
     periodEndTs ? toSqlDateTime(periodEndTs) : null,
     cancelling ? 1 : 0, cancelAtTs ? toSqlDateTime(cancelAtTs) : null,
     status, ...offerParams, row.id]
  );

  if (liftHold && row.tenant_status === 'suspended') {
    await execute("UPDATE tenants SET status = 'active' WHERE id = ? AND status = 'suspended'", [row.tenant_id]);
  }

  if (plan !== row.plan || billingCycle !== row.billing_cycle) {
    console.log(`[Stripe] Tenant ${row.tenant_id} plan synced: ${row.plan} (${row.billing_cycle}) → ${plan} (${billingCycle})`);
  }
  if (status !== row.status) {
    console.log(`[Stripe] Tenant ${row.tenant_id} subscription ${row.status} → ${status}`);
  }

  return {
    tenantId: row.tenant_id,
    plan,
    billingCycle,
    status,
    previousStatus: row.status,
    cancelScheduled: cancelling && !row.cancel_at_period_end,
    cancelAt: cancelAtTs ? new Date(cancelAtTs * 1000) : null,
  };
}

/** Retrieve the latest state of a subscription from Stripe and sync our row to it. */
export async function refreshSubscriptionFromStripe(stripeSubscriptionId) {
  if (!stripe || !stripeSubscriptionId) return null;
  const fresh = await retrieveSubscription(stripeSubscriptionId);
  return fresh ? syncSubscriptionFromStripe(fresh) : null;
}

/**
 * Shared event handler used by both the standalone webhook (index.js) and the router handler.
 * Handles: checkout completion, subscription updates, cancellation, payment failures.
 */
export async function handleStripeEvent(event) {
  switch (event.type) {
    case 'checkout.session.completed': {
      const session = event.data.object;
      const { tenant_id, plan, billing_cycle } = session.metadata || {};
      if (tenant_id && plan) {
        await activatePlan(tenant_id, plan, billing_cycle || 'monthly', session.subscription || null, session.customer || null,
          null, { amount: session.amount_total, currency: session.currency });
      }
      break;
    }

    case 'customer.subscription.updated': {
      // Renewals, plan changes (ours, the billing portal's, or one applied after
      // 3-D Secure), payment status, and cancellation scheduling.
      const synced = await refreshSubscriptionFromStripe(event.data.object.id);
      if (synced?.cancelScheduled) {
        console.log(`[Stripe Webhook] Cancellation scheduled for tenant ${synced.tenantId} at ${synced.cancelAt}`);
        try {
          const [tenant] = await query('SELECT name, email FROM tenants WHERE id = ?', [synced.tenantId]);
          if (tenant?.email) {
            const cancelDate = synced.cancelAt
              ? synced.cancelAt.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' })
              : 'the end of your billing period';
            const branding = trasealloBranding();
            const html = buildEmailTemplate(branding, `
              <h2>Your plan will end on ${cancelDate}</h2>
              <p>Hi <strong>${tenant.name}</strong>,</p>
              <p>Your subscription is set to end on <strong>${cancelDate}</strong>. Everything keeps working until then.</p>
              <p>Changed your mind? Switch it back on any time before that date:</p>
              <a href="https://dispatch.traseallo.com/settings?tab=subscription" style="display:inline-block;padding:12px 24px;background:#2563eb;color:#fff;border-radius:8px;text-decoration:none;font-weight:600;">Keep my plan</a>
              <p>Your data stays safe after it ends too. Questions? Reply to this email or write to support@traseallo.com.</p>
            `);
            await sendEmail({ to: tenant.email, subject: `Your Traseallo plan will end on ${cancelDate}: ${tenant.name}`, html, sender: 'support' });
          }
        } catch (e) { console.error('[Stripe] Cancellation pending email error:', e.message); }
      }
      break;
    }

    case 'customer.subscription.deleted': {
      await ensureBillingSchema();
      const subscription = event.data.object;
      const [sub] = await query(
        'SELECT tenant_id FROM subscriptions WHERE stripe_subscription_id = ?',
        [subscription.id]
      );
      if (sub) {
        // 1. Mark subscription as cancelled
        await execute(
          "UPDATE subscriptions SET status = 'cancelled', cancelled_at = NOW(), cancel_at_period_end = 0, cancel_at = NULL, past_due_since = NULL WHERE stripe_subscription_id = ?",
          [subscription.id]
        );
        // 2. Check if tenant has any other active subscription
        const [otherActive] = await query(
          "SELECT id FROM subscriptions WHERE tenant_id = ? AND status = 'active' AND stripe_subscription_id != ?",
          [sub.tenant_id, subscription.id]
        );
        if (!otherActive) {
          // 3. Update tenant status to cancelled
          await execute("UPDATE tenants SET status = 'cancelled' WHERE id = ?", [sub.tenant_id]);
          // 4. Deactivate all non-admin users
          await execute(
            "UPDATE users SET is_active = 0 WHERE tenant_id = ? AND role != 'admin'",
            [sub.tenant_id]
          );
          console.log(`[Stripe] Tenant ${sub.tenant_id} cancelled — users deactivated`);
        }
        // 5. Send cancellation confirmation email
        try {
          const [tenant] = await query('SELECT name, email FROM tenants WHERE id = ?', [sub.tenant_id]);
          if (tenant?.email) {
            const branding = trasealloBranding();
            const html = buildEmailTemplate(branding, `
              <h2>Your subscription has ended</h2>
              <p>Hi <strong>${tenant.name}</strong>,</p>
              <p>Your subscription is cancelled, so your account is now limited.</p>
              <p><strong>Your data is safe.</strong> We never delete it. Pick a plan any time to switch everything back on:</p>
              <a href="https://dispatch.traseallo.com/settings?tab=subscription" style="display:inline-block;padding:12px 24px;background:#2563eb;color:#fff;border-radius:8px;text-decoration:none;font-weight:600;">Choose a plan</a>
              <p>Questions? Reply to this email or write to support@traseallo.com.</p>
            `);
            await sendEmail({ to: tenant.email, subject: `Your Traseallo subscription has ended: ${tenant.name}`, html, sender: 'support' });
          }
        } catch (e) { console.error('[Stripe] Cancellation email error:', e.message); }
        console.log(`[Stripe] Subscription cancelled for tenant ${sub.tenant_id}`);
      }
      break;
    }

    case 'invoice.paid': {
      const invoice = event.data.object;
      const subscriptionId = invoiceSubscriptionId(invoice);

      // A renewal, or a retry that finally went through: move the billing period
      // forward and lift any past_due hold.
      if (subscriptionId) await refreshSubscriptionFromStripe(subscriptionId);

      const [sub] = await query(
        `SELECT id, tenant_id, plan, billing_cycle FROM subscriptions
         WHERE ${subscriptionId ? 'stripe_subscription_id' : 'stripe_customer_id'} = ?
         ORDER BY id DESC LIMIT 1`,
        [subscriptionId || invoice.customer]
      );
      if (sub && invoice.amount_paid > 0) {
        // Stripe can deliver an event more than once: log and email each invoice once.
        const [seen] = await query(
          'SELECT id FROM platform_invoices WHERE tenant_id = ? AND notes LIKE ? LIMIT 1',
          [sub.tenant_id, `%"stripe_invoice_id":"${invoice.id}"%`]
        );
        if (!seen) {
          try {
            await logBillingAudit(sub.tenant_id, sub.id, {
              type: 'stripe_invoice_paid',
              stripe_invoice_id: invoice.id,
              amount: invoice.amount_paid / 100,
              currency: invoice.currency?.toUpperCase() || 'AED',
            });
          } catch (e) { console.error('[Stripe] Billing audit log failed:', e.message); }

          // Send payment receipt email for recurring invoices (not the initial checkout — that's handled by activatePlan)
          if (invoice.billing_reason !== 'subscription_create') {
            sendPaymentReceiptEmail(sub.tenant_id, sub.plan, sub.billing_cycle, invoice).catch(err => {
              console.error('[Stripe] Failed to send payment receipt email:', err.message);
            });
          }
        }
      }
      break;
    }

    case 'invoice.payment_failed': {
      const invoice = event.data.object;
      // A declined plan change. The customer saw the error in the upgrade dialog,
      // the change was voided, and the plan they're on is still paid for.
      if (invoice.billing_reason === 'subscription_update') break;

      await ensureBillingSchema();
      const subscriptionId = invoiceSubscriptionId(invoice);
      const [sub] = await query(
        `SELECT s.id, s.tenant_id, s.plan, s.billing_cycle, s.price_monthly, s.price_yearly,
                t.name AS tenant_name, t.email AS tenant_email, t.currency
         FROM subscriptions s JOIN tenants t ON t.id = s.tenant_id
         WHERE ${subscriptionId ? 's.stripe_subscription_id' : 's.stripe_customer_id'} = ?
         ORDER BY s.id DESC LIMIT 1`,
        [subscriptionId || invoice.customer]
      );
      if (sub) {
        await execute(
          "UPDATE subscriptions SET status = 'past_due', past_due_since = COALESCE(past_due_since, NOW()) WHERE id = ? AND status IN ('active', 'trialing')",
          [sub.id]
        );
        console.log(`[Stripe] Payment failed for tenant ${sub.tenant_id} — marked as past_due`);

        // Real-time alert to super admin (config.superAdminEmail).
        // The daily cron will continue to send reminders to the customer.
        const amount = invoice.amount_due ? invoice.amount_due / 100
          : (sub.billing_cycle === 'yearly' ? sub.price_yearly : sub.price_monthly);
        notifySuperAdminPaymentFailed({
          tenantId: sub.tenant_id,
          tenantName: sub.tenant_name,
          tenantEmail: sub.tenant_email,
          plan: sub.plan,
          billingCycle: sub.billing_cycle,
          amount,
          currency: (invoice.currency || BILLING_CURRENCY).toUpperCase(),
          attemptCount: invoice.attempt_count,
          nextPaymentAttempt: invoice.next_payment_attempt,
          hostedInvoiceUrl: invoice.hosted_invoice_url,
        }).catch(e => console.error('[Stripe] super-admin alert failed:', e.message));
      }
      break;
    }

    case 'customer.subscription.trial_will_end': {
      // Stripe sends this 3 days before a trial subscription ends
      const subscription = event.data.object;
      const [sub] = await query(
        `SELECT s.tenant_id, s.plan, t.name AS tenant_name, t.email AS tenant_email, t.timezone
         FROM subscriptions s
         JOIN tenants t ON t.id = s.tenant_id
         WHERE s.stripe_subscription_id = ? AND s.status IN ('active','trialing')
         ORDER BY s.id DESC LIMIT 1`,
        [subscription.id]
      );
      if (sub && sub.tenant_email) {
        try {
          const trialEndAt = subscription.trial_end ? new Date(subscription.trial_end * 1000) : new Date(Date.now() + 3 * 86400000);
          const daysLeft = Math.max(1, Math.ceil((trialEndAt.getTime() - Date.now()) / 86400000));
          const usage = await trialUsage(sub.tenant_id);
          const { subject, html } = trialEndingEmail({
            companyName: sub.tenant_name, trialEnd: trialEndAt, daysLeft,
            orders: usage.orders, delivered: usage.delivered, ordersLimit: TRIAL_MAX_ORDERS, drivers: usage.drivers,
            plansUrl: 'https://dispatch.traseallo.com/settings?tab=subscription', timeZone: sub.timezone || undefined,
          });
          await sendEmail({ to: sub.tenant_email, subject, html, sender: 'support' });
          console.log(`[Stripe] Sent trial ending reminder to tenant ${sub.tenant_id}`);
        } catch (e) {
          console.error(`[Stripe] Trial ending reminder error:`, e.message);
        }
      }
      break;
    }

    case 'invoice.upcoming': {
      // Stripe sends this ~3 days before a subscription renews
      const invoice = event.data.object;
      const [sub] = await query(
        `SELECT s.tenant_id, s.plan, s.billing_cycle, s.price_monthly, s.price_yearly,
                s.current_period_end, t.name AS tenant_name, t.email AS tenant_email, t.currency
         FROM subscriptions s
         JOIN tenants t ON t.id = s.tenant_id
         WHERE s.stripe_customer_id = ? AND s.status = 'active'
         ORDER BY s.id DESC LIMIT 1`,
        [invoice.customer]
      );
      if (sub && sub.tenant_email) {
        try {
          // The upcoming invoice is what Stripe will charge, extra deliveries included.
          const amount = invoice.amount_due != null ? invoice.amount_due / 100
            : (sub.billing_cycle === 'yearly' ? sub.price_yearly : sub.price_monthly);
          const amountCurrency = (invoice.currency || BILLING_CURRENCY).toUpperCase();
          const periodLabel = sub.billing_cycle === 'yearly' ? 'annual' : 'monthly';
          const renewTs = invoice.next_payment_attempt || invoice.period_end;
          const renewDate = (renewTs ? new Date(renewTs * 1000) : sub.current_period_end ? new Date(sub.current_period_end) : null)
            ?.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' }) || 'soon';
          const branding = trasealloBranding();
          const html = buildEmailTemplate(branding, `
            <h2>Your plan renews on ${renewDate}</h2>
            <p>Hi <strong>${sub.tenant_name}</strong>,</p>
            <p>A quick reminder: your <strong>${periodLabel}</strong> subscription renews on <strong>${renewDate}</strong>.</p>
            <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;padding:16px;margin:16px 0;">
              <div style="display:flex;justify-content:space-between;margin-bottom:8px;">
                <span style="color:#6b7280;">Plan</span>
                <strong>${sub.plan.charAt(0).toUpperCase() + sub.plan.slice(1)}</strong>
              </div>
              <div style="display:flex;justify-content:space-between;margin-bottom:8px;">
                <span style="color:#6b7280;">Billing Cycle</span>
                <strong>${sub.billing_cycle === 'yearly' ? 'Annual' : 'Monthly'}</strong>
              </div>
              <div style="display:flex;justify-content:space-between;">
                <span style="color:#6b7280;">Amount</span>
                <strong style="color:#f97316;">${amountCurrency} ${Number(amount).toFixed(2)}</strong>
              </div>
            </div>
            <p>We charge your card on file then. To change your card or your plan, open Settings:</p>
            <a href="https://dispatch.traseallo.com/settings?tab=subscription" style="display:inline-block;padding:12px 24px;background:#2563eb;color:#fff;border-radius:8px;text-decoration:none;font-weight:600;">Manage your plan</a>
            <p>Questions? Reply to this email or write to support@traseallo.com.</p>
          `);
          await sendEmail({ to: sub.tenant_email, subject: `Your Traseallo plan renews on ${renewDate}: ${sub.tenant_name}`, html, sender: 'support' });
          console.log(`[Stripe] Sent renewal reminder to tenant ${sub.tenant_id} (${sub.tenant_name})`);
        } catch (e) {
          console.error(`[Stripe] Renewal reminder email error:`, e.message);
        }
      }
      break;
    }
  }
}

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
        cancel_at_period_end: !!sub.cancel_at_period_end,
        cancel_at: sub.cancel_at || null,
        // Launch offer (pricing v2): the offer price runs until then
        offer_ends_at: sub.offer_ends_at && new Date(sub.offer_ends_at) > new Date() ? sub.offer_ends_at : null,
        has_stripe: !!sub.stripe_subscription_id,
        stripe_subscription_id: sub.stripe_subscription_id || null,
      }
    });
  } catch (err) {
    console.error('[Stripe] Get subscription status error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to get subscription status' });
  }
});

/**
 * POST /api/stripe/create-portal-session
 * Creates a Stripe Customer Portal session so the user can manage billing,
 * update payment method, view invoices, or cancel subscription.
 */
router.post('/create-portal-session', authMiddleware, async (req, res) => {
  try {
    const tenantId = req.tenantId;

    const [sub] = await query(
      "SELECT stripe_customer_id FROM subscriptions WHERE tenant_id = ? AND stripe_customer_id IS NOT NULL ORDER BY id DESC LIMIT 1",
      [tenantId]
    );

    if (!sub?.stripe_customer_id) {
      return res.status(400).json({
        success: false,
        message: 'No billing account found. Please subscribe to a plan first.',
      });
    }

    const frontendUrl = process.env.FRONTEND_URL || 'https://dispatch.traseallo.com';

    const portalSession = await stripe.billingPortal.sessions.create({
      customer: sub.stripe_customer_id,
      return_url: `${frontendUrl}/settings?tab=subscription`,
    });

    return res.json({ success: true, url: portalSession.url });
  } catch (err) {
    console.error('[Stripe] Create portal session error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to open billing portal.' });
  }
});

export default router;
