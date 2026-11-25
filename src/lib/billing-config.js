/**
 * How Traseallo's own plans are billed — the one place the yearly offer is set.
 *
 * Yearly = 10 × the monthly price ("2 months free"). The pricing API, Stripe checkout and the
 * dashboard's plan screen all derive the yearly price from this, so they always agree.
 * Existing yearly subscriptions keep the Stripe price they signed up at.
 */
export const YEARLY_MONTHS_CHARGED = 10;

/** Yearly price for a monthly price (same unit in, same unit out: AED or fils). */
export const yearlyFromMonthly = (monthly) => Math.round(Number(monthly) * YEARLY_MONTHS_CHARGED);

/* ── Local-currency billing (owner, 2026-10-27) ───────────────────────────────────
 * New subscriptions are charged in the tenant's currency when there's a price list for it,
 * otherwise in USD. AED prices come from the plans table; the others are these fixed monthly
 * prices in whole units (yearly = YEARLY_MONTHS_CHARGED × monthly, like AED). Keys are the
 * plans.slug values. Stripe can't change a subscription's currency, so a subscription stays in
 * the currency it started in (existing ones are AED). The landing page keeps a copy of this
 * table as its offline fallback (TrasealloLandingPage/src/components/Pricing.tsx).
 */
export const LOCAL_PLAN_PRICES = {
  SAR: { starter: 125, professional: 225, enterprise: 415 },
  USD: { starter: 35, professional: 60, enterprise: 115 },
  GBP: { starter: 25, professional: 45, enterprise: 85 },
  EUR: { starter: 30, professional: 55, enterprise: 100 },
};

/* ── Launch offer (owner, 2026-11-10; docs/pricing-v2-2026-11) ───────────────────
 * The prices above and plans.price_aed are the OFFER prices (what everyone paid before 2026-11).
 * The regular monthly price is REGULAR_PRICE_MULTIPLIER × the offer price. A new account's first
 * monthly subscription gets the Stripe coupon INTRO_COUPON (50% off, 3 months), so it pays the offer
 * price for its first 3 paid months and the regular price from month 4. Yearly stays
 * YEARLY_MONTHS_CHARGED × the offer price for everyone ("pay yearly, keep the offer price all year",
 * decision D3 b) and never gets the coupon. Accounts that paid before pricing v2 keep their prices
 * (decision D2): tenants.price_list = 'legacy' (lib/plan-pricing.js). plans.price_aed keeps the offer
 * price, so Super Admin revenue (which reads it) stays what legacy accounts pay.
 */
export const INTRO_OFFER_MONTHS = 3;
export const INTRO_OFFER_PERCENT_OFF = 50;
export const REGULAR_PRICE_MULTIPLIER = 100 / (100 - INTRO_OFFER_PERCENT_OFF);
/** The Stripe coupon (created once by lib/plan-pricing.js ensureIntroCoupon; a name is at most 40 characters) */
export const INTRO_COUPON = {
  id: 'intro-50-3m',
  percent_off: INTRO_OFFER_PERCENT_OFF,
  duration: 'repeating',
  duration_in_months: INTRO_OFFER_MONTHS,
  name: 'Launch offer: 50% off for 3 months',
};
/** Regular monthly price for an offer price (same unit in, same unit out: whole units or minor units) */
export const regularFromOffer = (offer) => Math.round(Number(offer) * REGULAR_PRICE_MULTIPLIER);
/** Monthly prices in the other billing currencies at the regular price (LOCAL_PLAN_PRICES × 2) */
export const LOCAL_REGULAR_PRICES = Object.fromEntries(Object.entries(LOCAL_PLAN_PRICES)
  .map(([cur, list]) => [cur, Object.fromEntries(Object.entries(list).map(([slug, v]) => [slug, regularFromOffer(v)]))]));

/** Currencies a subscription can be billed in */
export const BILLING_CURRENCIES = ['AED', ...Object.keys(LOCAL_PLAN_PRICES)];

/** The currency a new subscription is billed in, from the tenant's own currency (tenants.currency) */
export function billingCurrencyFor(tenantCurrency) {
  const c = String(tenantCurrency || 'AED').trim().toUpperCase();
  return BILLING_CURRENCIES.includes(c) ? c : 'USD';
}

/**
 * Approximate AED value of one unit of each billing currency, only for adding up revenue across
 * currencies in Super Admin reports (never for charging). Matches the price lists above
 * (e.g. 125 AED ≈ 25 GBP).
 */
export const AED_PER_UNIT = { AED: 1, SAR: 0.98, USD: 3.6725, GBP: 4.9, EUR: 4.1 };

/** SQL expression: `amountCol` in AED, given its currency column (unknown currencies count as AED) */
export function sqlInAed(amountCol, currencyCol) {
  const cases = Object.entries(AED_PER_UNIT)
    .filter(([c]) => c !== 'AED')
    .map(([c, r]) => `WHEN '${c}' THEN ${r}`)
    .join(' ');
  return `(${amountCol} * CASE UPPER(COALESCE(${currencyCol}, 'AED')) ${cases} ELSE 1 END)`;
}

/**
 * The "Accounting connector" add-on (QB1, docs/quickbooks-2026-11/PLAN.md QB-D18 to QB-D24; owner, Nov 20 2026: "Yes, AED 49"):
 * a monthly price per billing currency in whole units (yearly = YEARLY_MONTHS_CHARGED × monthly, like the plans), one per company
 * while QuickBooks or Zoho Books is set up (lib/accounting-addon.js). Free on the plans in freePlans, during the free trial, and for
 * connections made before ACCOUNTING_ADDON_FROM (Velora's Zoho Books of Nov 16, until the owner decides).
 */
export const ACCOUNTING_ADDON = {
  monthly: { AED: 49, SAR: 49, USD: 15, GBP: 12, EUR: 14 },
  freePlans: ['enterprise'],
  name: 'Accounting connector',
};
/** The day the add-on started (YYYY-MM-DD, UTC): connections made before it are not charged */
export const accountingAddonFrom = () => (/^\d{4}-\d{2}-\d{2}$/.test(String(process.env.ACCOUNTING_ADDON_FROM || '')) ? process.env.ACCOUNTING_ADDON_FROM : '2026-11-20');
