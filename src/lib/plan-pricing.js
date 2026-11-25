/**
 * Which prices a tenant pays for Traseallo's own plans, and its launch offer (pricing v2, 2026-11-10;
 * docs/pricing-v2-2026-11/PLAN.md). The numbers live in lib/billing-config.js.
 *
 *  - price list 'legacy': the account paid before pricing v2 and keeps those prices (owner decision D2):
 *    monthly = the offer price, no coupon.
 *  - price list 'regular': everyone else. Monthly = 2 × the offer price; the first monthly subscription
 *    of an account that never had a paid Stripe subscription gets the launch offer coupon
 *    (50% off for 3 months). An account that cancels and comes back pays the regular price.
 *  - yearly = 10 × the offer price on both lists, never with the coupon.
 */
import { query, ensureBillingSchema } from './database.js';
import { INTRO_COUPON, INTRO_OFFER_MONTHS, INTRO_OFFER_PERCENT_OFF } from './billing-config.js';

/** 'legacy' or 'regular' */
export async function tenantPriceList(tenantId) {
  await ensureBillingSchema();
  const [t] = await query('SELECT price_list FROM tenants WHERE id = ?', [tenantId]);
  return t?.price_list === 'legacy' ? 'legacy' : 'regular';
}

/**
 * The tenant's price list and launch offer:
 *   eligible — a first monthly checkout now would get the offer
 *   endsAt   — the offer on its current subscription ends then (null when none is running)
 */
export async function introOfferStatus(tenantId) {
  const priceList = await tenantPriceList(tenantId);
  const [paid] = await query(
    'SELECT id FROM subscriptions WHERE tenant_id = ? AND stripe_subscription_id IS NOT NULL LIMIT 1',
    [tenantId]
  );
  const [running] = await query(
    `SELECT offer_ends_at FROM subscriptions
     WHERE tenant_id = ? AND offer_ends_at > NOW() AND status IN ('active', 'past_due')
     ORDER BY id DESC LIMIT 1`,
    [tenantId]
  );
  return {
    priceList,
    eligible: priceList === 'regular' && !paid,
    endsAt: running?.offer_ends_at ? new Date(running.offer_ends_at) : null,
    months: INTRO_OFFER_MONTHS,
    percentOff: INTRO_OFFER_PERCENT_OFF,
  };
}

/** The coupon id a Stripe discount object uses (API 2025+ moved it to discount.source.coupon) */
function discountCouponId(d) {
  if (!d || typeof d !== 'object') return null;
  const c = d.source?.coupon ?? d.coupon;
  return (c && typeof c === 'object' ? c.id : c) || null;
}

/**
 * When the launch offer on a Stripe subscription ends (unix seconds), null when it has none, or
 * undefined when its discounts weren't expanded (then we can't tell: leave what we stored).
 */
export function introOfferEnd(stripeSub) {
  if (!stripeSub) return undefined;
  const list = Array.isArray(stripeSub.discounts) ? [...stripeSub.discounts] : [];
  if (stripeSub.discount && typeof stripeSub.discount === 'object') list.push(stripeSub.discount);
  if (list.some((d) => typeof d === 'string')) return undefined;
  const d = list.find((x) => discountCouponId(x) === INTRO_COUPON.id);
  return d ? (d.end || null) : null;
}

/** True while the offer is still running at `atSeconds` (a renewal 12 hours before the end or later is full price) */
export const offerCovers = (endSeconds, atSeconds) => !!endSeconds && atSeconds < endSeconds - 12 * 3600;

let couponReady = null;
/** Create the launch offer coupon in Stripe the first time it is needed (it is never changed afterwards) */
export function ensureIntroCoupon(stripe) {
  couponReady ||= (async () => {
    try {
      const c = await stripe.coupons.retrieve(INTRO_COUPON.id);
      if (c.percent_off !== INTRO_COUPON.percent_off || c.duration !== INTRO_COUPON.duration
        || c.duration_in_months !== INTRO_COUPON.duration_in_months || c.valid === false) {
        throw new Error(`Stripe coupon ${INTRO_COUPON.id} is not 50% off for 3 months (or no longer valid): fix it in Stripe`);
      }
      return c.id;
    } catch (err) {
      if (err.code !== 'resource_missing' && err.statusCode !== 404) throw err;
      const { id, ...params } = INTRO_COUPON;
      const c = await stripe.coupons.create({ id, ...params, metadata: { traseallo: 'intro_offer' } });
      console.log(`[Stripe] Created launch offer coupon ${c.id}`);
      return c.id;
    }
  })().catch((err) => { couponReady = null; throw err; });
  return couponReady;
}
