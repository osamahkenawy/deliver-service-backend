/**
 * GA4 Measurement Protocol — events sent from the server, for what happens with no browser open:
 * a Stripe webhook can be the only sign that a company paid.
 *
 * Stream G-1HMHRTCNZP is the one on traseallo.com and the signup pages, the property Google Ads
 * imports its conversions from. An event only joins a visitor's history through their client ID,
 * so nothing is sent without one (lib/ad-attribution.js keeps it, with analytics consent only).
 * `adsConsent` is the visitor's advertising choice, passed on as Google's consent signals.
 *
 * Off until GA4_API_SECRET is set in the backend .env (GA4 › Admin › Data streams › the web stream
 * › Measurement Protocol API secrets). Sending never blocks or fails the request that triggered it.
 */
export const GA4_MEASUREMENT_ID = 'G-1HMHRTCNZP';

/** Send one event. Resolves to true when GA4 took the request (it doesn't check the event); never throws. */
export async function sendGa4Event({ clientId, sessionId, name, params = {}, adsConsent = false }) {
  const secret = process.env.GA4_API_SECRET;
  if (!secret || !clientId) return false;

  const adSignal = adsConsent ? 'GRANTED' : 'DENIED';
  const body = {
    client_id: clientId,
    consent: { ad_user_data: adSignal, ad_personalization: adSignal },
    events: [{ name, params: { ...params, engagement_time_msec: 1, ...(sessionId && { session_id: sessionId }) } }],
  };

  try {
    const res = await fetch(`https://www.google-analytics.com/mp/collect?measurement_id=${GA4_MEASUREMENT_ID}&api_secret=${encodeURIComponent(secret)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(8000),
    });
    if (res.ok) return true;
    console.error(`[GA4 MP] ${name} rejected (${res.status})`);
  } catch (err) {
    console.error(`[GA4 MP] ${name} not sent:`, err.message);
  }
  return false;
}
