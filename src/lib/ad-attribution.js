/**
 * Ad attribution — which ad click a company came from, kept per company because its first payment
 * can come days later, from a webhook with no browser attached.
 *
 * The dashboard's API is on the same site as the tags, so their cookies (_ga, _gcl_aw, _fbp, _fbc)
 * arrive with every API call and the pages send nothing extra. They are read on an admin's first
 * signed in call, which follows signup at once, and again at checkout. That covers every way an
 * account is made and the companies that already exist. A value is kept the first time it is seen:
 * paying later from another device must not replace it. The GA session is the exception: the same
 * browser's newest one is kept, because GA4 wants an event within 48 hours of the visit it joins
 * and a payment can come days after signup.
 *
 * All of this follows the admin's cookie choice (tr_consent, lib/meta-capi.js readConsent): nothing
 * is kept before they make one, GA IDs need analytics, ad IDs and the IP need advertising, and a
 * category switched off clears what was kept for it. The choice is saved here too, for the events
 * that come later with no browser attached (lib/conversions.js).
 *
 * Companies in the EEA, the UK and Switzerland also stay out altogether, as a second guard from
 * before the signup pages had a banner. Lifting it is a decision for the owner and the lawyer.
 */
import { query, execute } from './database.js';
import { countryDefaults } from './country-defaults.js';
import { browserRequestInfo, readConsent, readMetaFields } from './meta-capi.js';
import { GA4_MEASUREMENT_ID } from './ga4-mp.js';

const GA_SESSION_COOKIE = `_ga_${GA4_MEASUREMENT_ID.slice(2)}`;

const CONSENT_REQUIRED = new Set(
  ['AT', 'BE', 'BG', 'HR', 'CY', 'CZ', 'DK', 'EE', 'FI', 'FR', 'DE', 'GR', 'HU', 'IS', 'IE', 'IT', 'LV', 'LI', 'LT', 'LU',
    'MT', 'NL', 'NO', 'PL', 'PT', 'RO', 'SK', 'SI', 'ES', 'SE', 'GB', 'CH']
    .map(iso => countryDefaults(iso)?.name).filter(Boolean)
);

/** False for a company in the EEA, the UK or Switzerland. tenants.country is the English name. */
export const adEventsAllowed = (country) => !CONSENT_REQUIRED.has(country);

let ready = null;

/** Tables made before the banner have no consent columns. Everything in them starts as not allowed. */
async function addConsentColumns() {
  const columns = await query(`SHOW COLUMNS FROM tenant_ad_attribution LIKE 'consent_ads'`);
  if (columns.length) return;
  await execute(`
    ALTER TABLE tenant_ad_attribution
      ADD COLUMN consent_analytics TINYINT(1) NOT NULL DEFAULT 0,
      ADD COLUMN consent_ads TINYINT(1) NOT NULL DEFAULT 0`);
}

/** Creates the table; never throws, and the next use tries again after a failure. */
export function ensureAdAttributionTable() {
  if (!ready) {
    ready = execute(`
      CREATE TABLE IF NOT EXISTS tenant_ad_attribution (
        tenant_id                  INT NOT NULL,
        ga_client_id               VARCHAR(64) DEFAULT NULL,
        ga_session_id              VARCHAR(32) DEFAULT NULL,
        gclid                      VARCHAR(255) DEFAULT NULL,
        fbp                        VARCHAR(200) DEFAULT NULL,
        fbc                        VARCHAR(500) DEFAULT NULL,
        client_ip                  VARCHAR(45) DEFAULT NULL,
        client_ua                  VARCHAR(512) DEFAULT NULL,
        consent_analytics          TINYINT(1) NOT NULL DEFAULT 0,
        consent_ads                TINYINT(1) NOT NULL DEFAULT 0,
        first_payment_reported_at  DATETIME DEFAULT NULL,
        created_at                 DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at                 DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (tenant_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`)
      .then(addConsentColumns)
      .then(() => true)
      .catch((err) => {
        console.error('[Attribution] Table not created:', err.message);
        ready = null;
        return false;
      });
  }
  return ready;
}

const cookie = (value, max) => (typeof value === 'string' && value.length <= max ? value : '');

/** The ad IDs in a request's cookies. Anything missing or malformed comes back null. */
export function readAdCookies(req) {
  const c = req.cookies || {};
  const { fbp, fbc } = readMetaFields({ fbp: c._fbp, fbc: c._fbc });
  return {
    gaClientId: cookie(c._ga, 64).match(/^GA\d\.\d+\.(\d+\.\d+)$/)?.[1] || null, // GA1.1.<client id>
    gaSessionId: cookie(c[GA_SESSION_COOKIE], 200).match(/^GS\d\.\d+\.s?(\d+)/)?.[1] || null, // GS2.1.s<session id>$o1…
    gclid: cookie(c._gcl_aw, 255).match(/^GCL\.\d+\.(.+)$/)?.[1] || null, // GCL.<time>.<gclid>
    fbp: fbp || null,
    fbc: fbc || null,
  };
}

/**
 * Saves the admin's cookie choice and what this request knows about the company's ad click, keeping
 * any value already saved apart from the same browser's GA session, and clearing what a category
 * no longer allowed had kept. Does nothing until they have made a choice.
 * Not for super admins signed in as the company: those cookies are ours.
 */
export async function rememberAttribution(tenantId, req) {
  const consent = readConsent(req);
  if (req.impersonatedBy || !consent || !(await ensureAdAttributionTable())) return;
  const [tenant] = await query('SELECT country FROM tenants WHERE id = ?', [tenantId]);
  if (!tenant || !adEventsAllowed(tenant.country)) return;

  const ids = readAdCookies(req);
  const { ip, ua } = browserRequestInfo(req);
  const ifAnalytics = value => (consent.analytics ? value ?? null : null);
  const ifAds = value => (consent.ads ? value ?? null : null);
  await execute(
    `INSERT INTO tenant_ad_attribution
       (tenant_id, consent_analytics, consent_ads, ga_client_id, ga_session_id, gclid, fbp, fbc, client_ip, client_ua)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
       ga_session_id = IF(VALUES(consent_analytics) = 0, NULL,
                          IF(COALESCE(ga_client_id, VALUES(ga_client_id)) = VALUES(ga_client_id),
                             COALESCE(VALUES(ga_session_id), ga_session_id), ga_session_id)),
       ga_client_id = IF(VALUES(consent_analytics) = 0, NULL, COALESCE(ga_client_id, VALUES(ga_client_id))),
       gclid = IF(VALUES(consent_ads) = 0, NULL, COALESCE(gclid, VALUES(gclid))),
       fbp = IF(VALUES(consent_ads) = 0, NULL, COALESCE(fbp, VALUES(fbp))),
       fbc = IF(VALUES(consent_ads) = 0, NULL, COALESCE(fbc, VALUES(fbc))),
       client_ip = IF(VALUES(consent_ads) = 0, NULL, COALESCE(client_ip, VALUES(client_ip))),
       client_ua = IF(VALUES(consent_ads) = 0, NULL, COALESCE(client_ua, VALUES(client_ua))),
       consent_analytics = VALUES(consent_analytics),
       consent_ads = VALUES(consent_ads)`,
    [tenantId, consent.analytics ? 1 : 0, consent.ads ? 1 : 0, ifAnalytics(ids.gaClientId), ifAnalytics(ids.gaSessionId),
      ifAds(ids.gclid), ifAds(ids.fbp), ifAds(ids.fbc), ifAds(ip), ifAds(ua)]
  );
}

const remembered = new Set(); // companies already saved since this server started

/** Middleware: an admin's first call with ad cookies, or with everything refused, saves it. Never holds up the request. */
export function rememberAdClick(req, _res, next) {
  const tenantId = req.user?.role === 'admin' ? req.user.tenant_id : null;
  const consent = tenantId && !remembered.has(tenantId) ? readConsent(req) : null;
  if (consent && (Object.values(readAdCookies(req)).some(Boolean) || (!consent.analytics && !consent.ads))) {
    remembered.add(tenantId);
    rememberAttribution(tenantId, req).catch(err => console.error('[Attribution] Not saved:', err.message));
  }
  next();
}

/** What is saved for a company, or undefined. */
export async function getAttribution(tenantId) {
  if (!(await ensureAdAttributionTable())) return undefined;
  const [row] = await query('SELECT * FROM tenant_ad_attribution WHERE tenant_id = ?', [tenantId]);
  return row;
}

/**
 * True for the first caller only, ever, per company. A payment reaches us twice, from the customer's
 * return to the dashboard and from the webhook, sometimes at the same moment.
 */
export async function claimFirstPayment(tenantId) {
  if (!(await ensureAdAttributionTable())) return false;
  await execute('INSERT IGNORE INTO tenant_ad_attribution (tenant_id) VALUES (?)', [tenantId]);
  const result = await execute(
    'UPDATE tenant_ad_attribution SET first_payment_reported_at = NOW() WHERE tenant_id = ? AND first_payment_reported_at IS NULL',
    [tenantId]
  );
  return result.affectedRows === 1;
}
