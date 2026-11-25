/**
 * Conversions after signup, sent from the server to Meta (Conversions API) and GA4 (Measurement
 * Protocol; Google Ads imports from it):
 *   InitiateCheckout / begin_checkout — a company reached Stripe's payment page
 *   Purchase / purchase               — a company's first real payment
 *
 * Renewals and plan changes are not reported: the first payment is what says an ad paid off.
 * Amounts are what Stripe charged, in the currency it charged. Each sender is off until its secret
 * is set (lib/meta-capi.js, lib/ga4-mp.js) and never throws. Each one also needs the admin's cookie
 * choice, saved by lib/ad-attribution.js: Meta with advertising, GA4 with analytics.
 *
 * CONVERSION_TEST_TENANTS (comma separated tenant IDs) leaves your own test companies out, so their
 * checkouts don't train the ad platforms.
 */
import { query } from './database.js';
import { sendMetaEvent } from './meta-capi.js';
import { sendGa4Event } from './ga4-mp.js';
import { adEventsAllowed, claimFirstPayment, getAttribution } from './ad-attribution.js';

// Stripe's page and the webhook have no page of ours; this is where the customer pays from
const SOURCE_URL = 'https://dispatch.traseallo.com/settings';

const isTestCompany = (tenantId) =>
  String(process.env.CONVERSION_TEST_TENANTS || '').split(',').map(id => id.trim()).includes(String(tenantId));

/** The company and its owner, or null when it is never reported (a test company, or the EEA, UK or Switzerland). */
async function loadBuyer(tenantId) {
  if (isTestCompany(tenantId)) return null;
  const [tenant] = await query('SELECT email, phone, country FROM tenants WHERE id = ?', [tenantId]);
  if (!tenant || !adEventsAllowed(tenant.country)) return null;
  const [owner] = await query(
    'SELECT email, phone, full_name FROM users WHERE tenant_id = ? AND is_owner = 1 ORDER BY id LIMIT 1',
    [tenantId]
  );
  return { tenant, owner, ads: await getAttribution(tenantId) };
}

const metaUser = ({ tenant, owner, ads }) => ({
  email: [owner?.email, tenant.email],
  phone: [owner?.phone, tenant.phone],
  fullName: owner?.full_name,
  fbp: ads?.fbp, fbc: ads?.fbc, ip: ads?.client_ip, ua: ads?.client_ua,
});

/** One event on each platform the admin allowed. `amount` is in minor units (fils, cents), as Stripe gives it. */
function send(buyer, { metaEvent, gaEvent, eventId, gaParams = {}, plan, planName, billingCycle, amount, currency }) {
  const value = amount / 100;
  const code = String(currency).toUpperCase();
  const adsConsent = !!buyer.ads?.consent_ads;
  return Promise.all([
    adsConsent && sendMetaEvent({
      eventName: metaEvent,
      eventId,
      sourceUrl: SOURCE_URL,
      user: metaUser(buyer),
      customData: { value, currency: code, content_name: planName, content_ids: [plan], content_type: 'product', num_items: 1 },
    }),
    !!buyer.ads?.consent_analytics && sendGa4Event({
      clientId: buyer.ads?.ga_client_id,
      sessionId: buyer.ads?.ga_session_id,
      name: gaEvent,
      adsConsent,
      params: {
        ...gaParams,
        value,
        currency: code,
        billing_cycle: billingCycle,
        items: [{ item_id: plan, item_name: planName, price: value, quantity: 1 }],
      },
    }),
  ]);
}

/** A checkout session was opened. `checkoutId` is Stripe's session ID. */
export async function reportCheckoutStarted({ tenantId, checkoutId, ...details }) {
  const buyer = await loadBuyer(tenantId);
  if (buyer) await send(buyer, { ...details, metaEvent: 'InitiateCheckout', gaEvent: 'begin_checkout', eventId: checkoutId });
}

/** A paid subscription started. Reported once per company, whoever gets here first. */
export async function reportFirstPayment({ tenantId, subscriptionId, ...details }) {
  const buyer = await loadBuyer(tenantId);
  if (!buyer || !(await claimFirstPayment(tenantId))) return;
  await send(buyer, {
    ...details,
    metaEvent: 'Purchase',
    gaEvent: 'purchase',
    eventId: subscriptionId,
    gaParams: { transaction_id: subscriptionId },
  });
}
