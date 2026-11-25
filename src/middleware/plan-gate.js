/**
 * plan-gate.js — Subscription Plan Enforcement & Feature Gating Middleware
 * 
 * Module D.1 — Reads tenant's active subscription and plan,
 * enforces limits, and gates premium features.
 * 
 * Exports:
 *   loadSubscription  — populates req.subscription (auto-runs once per request)
 *   requirePlan(slug)    — 403 if tenant plan is below required level
 *   requireFeature(name) — 403 if tenant plan doesn't include feature
 *   checkLimit(type)     — 403 if limit exceeded (max_drivers, max_users, max_orders_per_month)
 *   checkTenantActive()  — 403 if tenant is suspended / cancelled
 *   getUsageStats        — helper that returns current usage numbers
 */

import { query } from '../lib/database.js';
import { seatUsersSql } from '../lib/driver-access.js';
import { TRIAL_MAX_ORDERS } from '../lib/trial-config.js';
import { billingCurrencyFor } from '../lib/billing-config.js';
import { introOfferStatus } from '../lib/plan-pricing.js';
import { ensureOrderSourceColumns } from '../lib/order-source.js';
import { addonStatus } from '../lib/accounting-addon.js';

/* ── Plan hierarchy & feature matrix ──────────────────────────── */
const PLAN_LEVEL = {
  trial:        0,
  starter:      1,
  growth:       2,
  professional: 2,
  enterprise:   3,
  self_hosted:  4,
};

const PLAN_FEATURES = {
  trial: {
    route_optimization: true,
    multi_stop: true,
    max_stops_per_order: 50,
    photo_capture_limit: 10,
    data_retention_days: 365,
    proof_of_custody: true,
    personalized_onboarding: false,
    api_access: true,
    bulk_import: true,
    advanced_reporting: true,
    driver_app: true,
    live_tracking: true,
  },
  starter: {
    route_optimization: true,
    multi_stop: false,
    max_stops_per_order: 1,
    photo_capture_limit: 5,
    data_retention_days: 30,
    proof_of_custody: false,
    personalized_onboarding: false,
    api_access: true,
    bulk_import: true,
    advanced_reporting: true,
    driver_app: true,
    live_tracking: true,
  },
  growth: {
    route_optimization: true,
    multi_stop: true,
    max_stops_per_order: 50,
    photo_capture_limit: 10,
    data_retention_days: 365,
    proof_of_custody: true,
    personalized_onboarding: false,
    api_access: true,
    bulk_import: true,
    advanced_reporting: true,
    driver_app: true,
    live_tracking: true,
  },
  enterprise: {
    route_optimization: true,
    multi_stop: true,
    max_stops_per_order: 200,
    photo_capture_limit: 10,
    data_retention_days: 1825,
    proof_of_custody: true,
    personalized_onboarding: true,
    api_access: true,
    bulk_import: true,
    advanced_reporting: true,
    driver_app: true,
    live_tracking: true,
  },
  self_hosted: {
    route_optimization: true,
    multi_stop: true,
    max_stops_per_order: 999,
    photo_capture_limit: 999,
    data_retention_days: 99999,
    proof_of_custody: true,
    personalized_onboarding: true,
    api_access: true,
    bulk_import: true,
    advanced_reporting: true,
    driver_app: true,
    live_tracking: true,
  },
};

// Backward compatibility: 'professional' is the old slug for 'growth'
PLAN_FEATURES.professional = PLAN_FEATURES.growth;

/* ── Plan-specific limits (used when DB plans table has no row) ── */
const PLAN_LIMITS = {
  trial:        { max_orders_per_month: TRIAL_MAX_ORDERS, max_users: 20, max_drivers: 50 },
  starter:      { max_orders_per_month: 1000,  max_users: 5,   max_drivers: 10  },
  growth:       { max_orders_per_month: 3000,  max_users: 20,  max_drivers: 50  },
  professional: { max_orders_per_month: 3000,  max_users: 20,  max_drivers: 50  },
  enterprise:   { max_orders_per_month: 12000, max_users: 100, max_drivers: 999 },
  self_hosted:  { max_orders_per_month: 999999, max_users: 999999, max_drivers: 999999 },
};

/* Human-readable plan names */
const PLAN_DISPLAY = {
  trial: 'Trial',
  starter: 'Starter',
  growth: 'Growth',
  professional: 'Growth',
  enterprise: 'Enterprise',
  self_hosted: 'Self-Hosted',
};

/* ── Load subscription (once per request) ─────────────────────── */

/**
 * Middleware that loads the tenant's active subscription + plan limits.
 * Populates req.subscription with plan info, limits, and features.
 * Skips gracefully for super_admin / platform_owner requests.
 */
export async function loadSubscription(req, _res, next) {
  try {
    // Already loaded this request
    if (req.subscription) return next();

    const tenantId = req.tenantId || req.user?.tenant_id;
    if (!tenantId) return next(); // No tenant context (e.g., public routes)

    // Super admins / platform owners bypass plan checks
    if (req.user?.role === 'super_admin' || req.user?.permissions?.platform_owner) {
      req.subscription = {
        plan: 'self_hosted',
        plan_level: 4,
        status: 'active',
        features: PLAN_FEATURES.self_hosted,
        limits: { max_drivers: 999999, max_users: 999999, max_orders_per_month: 999999 },
        display_name: 'Platform Admin',
        is_trial: false,
        trial_days_remaining: null,
        bypass: true,
      };
      return next();
    }

    // Load tenant + subscription + plan in one query
    const rows = await query(`
      SELECT
        t.status AS tenant_status,
        t.trial_ends_at,
        t.currency AS tenant_currency,
        s.id AS subscription_id,
        s.plan AS subscription_plan,
        s.status AS subscription_status,
        s.max_users AS sub_max_users,
        s.current_users,
        s.features AS sub_features,
        s.current_period_end,
        s.billing_cycle,
        s.trial_end AS sub_trial_end,
        s.trial_start AS sub_trial_start,
        s.trial_days AS sub_trial_days,
        s.stripe_subscription_id,
        s.cancel_at_period_end,
        s.cancel_at,
        p.id AS plan_id,
        p.name AS plan_name,
        p.slug AS plan_slug,
        p.max_drivers AS plan_max_drivers,
        p.max_users AS plan_max_users,
        p.max_orders_per_month AS plan_max_orders
      FROM tenants t
      LEFT JOIN subscriptions s ON s.tenant_id = t.id AND s.status IN ('active','trialing','trial_expired','past_due','suspended')
      LEFT JOIN plans p ON (p.slug = s.plan OR (s.plan = 'professional' AND p.slug = 'growth')) AND p.is_active = 1
      WHERE t.id = ?
      LIMIT 1
    `, [tenantId]);

    const row = rows[0];
    if (!row) {
      req.subscription = _defaultSubscription('trial');
      return next();
    }

    const planSlug = row.subscription_plan || 'trial';
    const planLevel = PLAN_LEVEL[planSlug] ?? 0;
    const features = PLAN_FEATURES[planSlug] || PLAN_FEATURES.trial;

    // Check if sub_features has an "all" override
    let subFeatures = null;
    try {
      subFeatures = typeof row.sub_features === 'string' ? JSON.parse(row.sub_features) : row.sub_features;
    } catch { subFeatures = null; }
    const hasAllOverride = subFeatures?.all === true;

    // Calculate trial days remaining — prefer subscription.trial_end, fallback to tenant.trial_ends_at
    let trialDaysRemaining = null;
    let isTrialExpired = false;
    const isTrialSub = row.subscription_status === 'trialing' || row.subscription_status === 'trial_expired' || row.tenant_status === 'trial' || row.tenant_status === 'trial_expired';
    const trialEndDate = row.sub_trial_end || row.trial_ends_at;
    if (isTrialSub && trialEndDate) {
      const now = new Date();
      const trialEnd = new Date(trialEndDate);
      trialDaysRemaining = Math.ceil((trialEnd - now) / (1000 * 60 * 60 * 24));
      // Over at the exact end time (the rounded day count stays 0 for a day after it)
      isTrialExpired = trialEnd.getTime() <= now.getTime();
    }

    // Resolve limits — prefer DB plan table → PLAN_LIMITS fallback
    // (subscription.max_users may have stale 999999 from old defaults, so plan table wins)
    const planDefaults = PLAN_LIMITS[planSlug] || PLAN_LIMITS.starter;
    const maxDrivers = row.plan_max_drivers ?? planDefaults.max_drivers;
    const maxUsers = row.plan_max_users ?? planDefaults.max_users;
    // The trial's order cap is set in code (lib/trial-config.js), like its length
    const maxOrdersPerMonth = planSlug === 'trial'
      ? TRIAL_MAX_ORDERS
      : (row.plan_max_orders ?? planDefaults.max_orders_per_month);

    req.subscription = {
      subscription_id: row.subscription_id,
      plan: planSlug,
      plan_level: planLevel,
      plan_id: row.plan_id,
      plan_name: row.plan_name || PLAN_DISPLAY[planSlug] || planSlug,
      display_name: PLAN_DISPLAY[planSlug] || planSlug,
      status: row.subscription_status || 'none',
      tenant_status: row.tenant_status,
      currency: row.tenant_currency || 'AED',
      is_trial: isTrialSub,
      trial_days: row.sub_trial_days ?? null,
      trial_days_remaining: trialDaysRemaining,
      trial_expired: isTrialExpired,
      trial_end: trialEndDate || null,
      current_period_end: row.current_period_end,
      billing_cycle: row.billing_cycle || null,
      cancel_at_period_end: !!row.cancel_at_period_end,
      cancel_at: row.cancel_at || null,
      features: hasAllOverride ? PLAN_FEATURES.self_hosted : features,
      has_all_features: hasAllOverride,
      limits: {
        max_drivers: maxDrivers,
        max_users: maxUsers,
        max_orders_per_month: maxOrdersPerMonth,
      },
      has_stripe: !!row.stripe_subscription_id,
      bypass: false,
    };

    next();
  } catch (err) {
    console.error('loadSubscription error:', err.message);
    // Non-blocking — set defaults so the app keeps working
    req.subscription = _defaultSubscription('trial');
    next();
  }
}

function _defaultSubscription(plan = 'trial') {
  const defaults = PLAN_LIMITS[plan] || PLAN_LIMITS.trial;
  return {
    plan,
    plan_level: PLAN_LEVEL[plan] ?? 0,
    status: 'none',
    features: PLAN_FEATURES[plan] || PLAN_FEATURES.trial,
    limits: {
      max_drivers: defaults.max_drivers,
      max_users: defaults.max_users,
      max_orders_per_month: defaults.max_orders_per_month,
    },
    display_name: PLAN_DISPLAY[plan] || plan,
    is_trial: true,
    trial_end: null,
    trial_days_remaining: null,
    bypass: false,
  };
}

/* ── checkTenantActive — block suspended/cancelled/trial_expired tenants ── */

// Routes that must always pass through (billing, plan info, auth)
const ALWAYS_ALLOW_PATHS = [
  '/api/stripe',
  '/api/plan-usage',
  '/api/auth/logout',
  '/api/auth/me',
  '/api/auth/profile',
];

export function checkTenantActive() {
  return async (req, res, next) => {
    // Ensure subscription is loaded
    if (!req.subscription) await _ensureLoaded(req, res);
    if (res.headersSent) return;

    const sub = req.subscription;
    if (sub?.bypass) return next();

    // Always allow billing/auth routes so users can upgrade or logout
    const path = req.originalUrl || req.url || '';
    if (ALWAYS_ALLOW_PATHS.some(p => path.startsWith(p))) return next();

    // ─── Check subscription-level status first ───
    const subStatus = sub?.status;

    // BUG 8 FIX: Check grace period BEFORE hard-blocking trial_expired.
    // If the trial is expired but still within the 7-day grace window, allow
    // access with a warning header instead of blocking outright.
    if (subStatus === 'trial_expired' || (sub?.trial_expired && sub?.is_trial)) {
      // Trial expired — allow access with warning header.
      // Actual resource limits (order counts, etc.) are enforced by route-level checks.
      const daysOverdue = sub?.trial_days_remaining !== null ? Math.abs(sub.trial_days_remaining) : null;
      if (daysOverdue !== null) {
        res.set('X-Trial-Warning', `Trial expired ${daysOverdue} day(s) ago. Please subscribe to a plan.`);
      }
      // Fall through to next() — don't hard-block
    }

    // Past due — warn but allow limited access (grace period)
    if (subStatus === 'past_due') {
      res.set('X-Subscription-Warning', 'Your payment is past due. Please update your billing information.');
    }

    // Suspended subscription — hard block
    if (subStatus === 'suspended') {
      return res.status(403).json({
        success: false,
        upgrade_required: true,
        suspended: true,
        message: 'Your subscription has been suspended due to non-payment. Please update your billing to restore access.',
        current_plan: sub.plan,
      });
    }

    // ─── Check tenant-level status ───
    if (sub?.tenant_status === 'suspended') {
      return res.status(403).json({
        success: false,
        upgrade_required: true,
        suspended: true,
        message: 'Your account has been suspended. Please subscribe to a plan to continue.',
        current_plan: sub.plan,
      });
    }
    if (sub?.tenant_status === 'cancelled') {
      return res.status(403).json({
        success: false,
        upgrade_required: true,
        cancelled: true,
        message: 'Your account has been cancelled. Please contact support.',
        current_plan: sub.plan,
      });
    }

    next();
  };
}

/* ── requirePlan — minimum plan level ─────────────────────────── */

export function requirePlan(minPlan) {
  const minLevel = PLAN_LEVEL[minPlan] ?? 0;

  return async (req, res, next) => {
    if (!req.subscription) await _ensureLoaded(req, res);
    if (res.headersSent) return;

    const sub = req.subscription;
    if (sub?.bypass || sub?.has_all_features) return next();

    if ((sub?.plan_level ?? 0) < minLevel) {
      return res.status(403).json({
        success: false,
        upgrade_required: true,
        current_plan: sub?.plan,
        current_plan_name: sub?.display_name,
        required_plan: minPlan,
        required_plan_name: PLAN_DISPLAY[minPlan],
        message: `This feature requires the ${PLAN_DISPLAY[minPlan]} plan or higher. You are currently on the ${sub?.display_name} plan.`,
      });
    }
    next();
  };
}

/* ── requireFeature — specific feature check ──────────────────── */

export function requireFeature(featureName) {
  return async (req, res, next) => {
    if (!req.subscription) await _ensureLoaded(req, res);
    if (res.headersSent) return;

    const sub = req.subscription;
    if (sub?.bypass || sub?.has_all_features) return next();

    const featureValue = sub?.features?.[featureName];

    // Boolean features
    if (featureValue === false || featureValue === undefined) {
      // Find which plan first enables this feature
      const requiredPlan = _findRequiredPlan(featureName);
      return res.status(403).json({
        success: false,
        upgrade_required: true,
        feature: featureName,
        current_plan: sub?.plan,
        current_plan_name: sub?.display_name,
        required_plan: requiredPlan,
        required_plan_name: PLAN_DISPLAY[requiredPlan],
        message: `"${_humanize(featureName)}" requires the ${PLAN_DISPLAY[requiredPlan]} plan. Upgrade to unlock this feature.`,
      });
    }

    // Numeric features (e.g., photo_capture_limit: 10)
    // Store the allowed value on req so route handlers can use it
    if (typeof featureValue === 'number') {
      req.featureLimit = req.featureLimit || {};
      req.featureLimit[featureName] = featureValue;
    }

    next();
  };
}

/* ── checkLimit — usage limit enforcement ─────────────────────── */

export function checkLimit(limitType) {
  return async (req, res, next) => {
    if (!req.subscription) await _ensureLoaded(req, res);
    if (res.headersSent) return;

    const sub = req.subscription;
    if (sub?.bypass || sub?.has_all_features) return next();

    const tenantId = req.tenantId || req.user?.tenant_id;
    if (!tenantId) return next();

    try {
      const usage = await getUsageStats(tenantId);
      const limits = sub?.limits || {};

      let current, max, label;

      switch (limitType) {
        case 'max_orders_per_month': {
          current = usage.orders_this_month;
          max = limits.max_orders_per_month || 1000;
          label = 'Orders this month';
          break;
        }
        case 'max_drivers':
        case 'max_users': {
          // Drivers and users are unified — both check total users count
          current = usage.active_users;
          max = limits.max_users || 5;
          label = 'Users (including drivers)';
          break;
        }
        default:
          return next();
      }

      if (current >= max) {
        // Find which plan offers more
        const upgradePlan = _suggestUpgrade(sub?.plan);
        return res.status(403).json({
          success: false,
          upgrade_required: true,
          limit_type: limitType,
          current_usage: current,
          limit: max,
          current_plan: sub?.plan,
          current_plan_name: sub?.display_name,
          suggested_plan: upgradePlan,
          suggested_plan_name: PLAN_DISPLAY[upgradePlan],
          message: `${label} limit reached (${current}/${max}). Upgrade to ${PLAN_DISPLAY[upgradePlan]} for higher limits.`,
        });
      }

      // Store usage on request for frontend badges
      req.planUsage = usage;
      next();
    } catch (err) {
      console.error(`checkLimit(${limitType}) error:`, err.message);
      next(); // Non-blocking on error
    }
  };
}

/* ── getUsageStats — compute current usage for a tenant ───────── */

export async function getUsageStats(tenantId) {
  const bySource = await ensureOrderSourceColumns();
  const now = new Date();
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1).toISOString().slice(0, 19).replace('T', ' ');

  const [[orderCount], [userCount], [driverRoleCount]] = await Promise.all([
    query(
      // Past orders brought in from a previous system (Import › Past orders) are not this month's work
      `SELECT COUNT(*) AS cnt FROM orders WHERE tenant_id = ? AND created_at >= ?${bySource ? " AND COALESCE(created_via, '') <> 'import_history'" : ''}`,
      [tenantId, monthStart]
    ),
    query(
      // Merchant portal logins (role 'client') and deactivated drivers are not team seats
      `SELECT COUNT(*) AS cnt FROM users u WHERE u.tenant_id = ? AND ${seatUsersSql('u')}`,
      [tenantId]
    ),
    query(
      `SELECT COUNT(*) AS cnt FROM users u WHERE u.tenant_id = ? AND u.role = 'driver' AND ${seatUsersSql('u')}`,
      [tenantId]
    ),
  ]);

  // Drivers and users are unified — all are "users" in the users table.
  // active_users = total active users (admins + dispatchers + drivers)
  // active_drivers = subset of users with role='driver' (for display only)
  return {
    orders_this_month: orderCount?.cnt || 0,
    active_drivers: driverRoleCount?.cnt || 0,
    active_users: userCount?.cnt || 0,
  };
}

/* ── Plan usage endpoint — frontend calls this for badges ─────── */

export async function getPlanUsageHandler(req, res) {
  try {
    const tenantId = req.tenantId || req.user?.tenant_id;
    if (!tenantId) {
      return res.status(400).json({ success: false, message: 'No tenant context' });
    }

    // Ensure subscription is loaded
    if (!req.subscription) {
      await new Promise((resolve) => loadSubscription(req, res, resolve));
    }
    const sub = req.subscription;
    const usage = await getUsageStats(tenantId);

    // The currency plan prices are shown and charged in: an active Stripe subscription's own
    // (Stripe can't change it), else what a first checkout would use (lib/billing-config.js)
    let billingCurrency = billingCurrencyFor(sub.currency);
    if (sub.has_stripe && sub.subscription_id && ['active', 'past_due'].includes(sub.status)) {
      try {
        const [row] = await query('SELECT currency FROM subscriptions WHERE id = ?', [sub.subscription_id]);
        if (row?.currency) billingCurrency = String(row.currency).toUpperCase();
      } catch { /* column not there yet: the tenant default */ }
    }
    let offer = null;
    try { offer = await introOfferStatus(tenantId); } catch (e) { console.error('getPlanUsage offer:', e.message); }
    // The accounting connector add-on (QB1): what the company pays for QuickBooks or Zoho Books, or would on connecting
    let accountingAddon = null;
    try { accountingAddon = await addonStatus(tenantId); } catch (e) { console.error('getPlanUsage accounting add-on:', e.message); }

    return res.json({
      success: true,
      data: {
        plan: sub.plan,
        plan_name: sub.display_name,
        plan_level: sub.plan_level,
        status: sub.status,
        tenant_status: sub.tenant_status,
        currency: sub.currency || 'AED',
        billing_currency: billingCurrency,
        // Pricing v2: the account's price list and launch offer (lib/plan-pricing.js)
        price_list: offer?.priceList || 'regular',
        intro_offer: offer ? {
          eligible: offer.eligible, months: offer.months, percent_off: offer.percentOff,
          ends_at: offer.endsAt ? offer.endsAt.toISOString() : null,
        } : null,
        accounting_addon: accountingAddon,
        is_trial: sub.is_trial,
        trial_days: sub.trial_days ?? null,
        trial_end: sub.trial_end || null,
        trial_days_remaining: sub.trial_days_remaining,
        trial_expired: sub.trial_expired,
        current_period_end: sub.current_period_end,
        billing_cycle: sub.billing_cycle || null,
        cancel_at_period_end: sub.cancel_at_period_end || false,
        cancel_at: sub.cancel_at || null,
        has_stripe: sub.has_stripe || false,
        features: sub.features,
        limits: sub.limits,
        usage: {
          orders_this_month: usage.orders_this_month,
          orders_limit: sub.limits.max_orders_per_month,
          orders_pct: Math.round((usage.orders_this_month / (sub.limits.max_orders_per_month || 1)) * 100),
          // Drivers are a subset of users — unified under one "Users" limit
          active_drivers: usage.active_drivers,
          active_users: usage.active_users,
          users_limit: sub.limits.max_users,
          users_pct: Math.round((usage.active_users / (sub.limits.max_users || 1)) * 100),
        },
      },
    });
  } catch (err) {
    console.error('getPlanUsage error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to load plan usage' });
  }
}

/* ── Helpers ──────────────────────────────────────────────────── */

async function _ensureLoaded(req, res) {
  return new Promise((resolve) => loadSubscription(req, res, resolve));
}

function _findRequiredPlan(featureName) {
  const planOrder = ['starter', 'professional', 'enterprise'];
  for (const plan of planOrder) {
    const val = PLAN_FEATURES[plan]?.[featureName];
    if (val === true || (typeof val === 'number' && val > 0)) return plan;
  }
  return 'enterprise';
}

function _suggestUpgrade(currentPlan) {
  const order = ['trial', 'starter', 'growth', 'enterprise'];
  const idx = order.indexOf(currentPlan);
  return order[Math.min(idx + 1, order.length - 1)] || 'growth';
}

function _humanize(str) {
  return str.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
}

export { PLAN_LEVEL, PLAN_FEATURES, PLAN_DISPLAY, PLAN_LIMITS };
