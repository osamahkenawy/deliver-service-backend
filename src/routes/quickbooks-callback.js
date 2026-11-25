/**
 * Intuit's redirect back to Traseallo after a company approves QuickBooks (release QB1, docs/quickbooks-2026-11/PLAN.md QB-D2).
 * Public (the browser arrives from Intuit; the signed state says which company and person asked, 15 minutes):
 *   GET /api/quickbooks/callback?code&state&realmId   → keeps the tokens, then back to the dashboard's setup screen
 * Errors go back to Integrations with a code the page words (qb_error=…).
 * One QuickBooks company per connection: approving another company than the one connected starts a new connection (the old
 * one's links belong to the old company's books), the old one is disconnected; the same company renews the tokens.
 */
import crypto from 'node:crypto';
import rateLimit from 'express-rate-limit';
import { query, execute } from '../lib/database.js';
import { encryptSecret } from '../lib/secrets.js';
import { config } from '../config.js';
import { readState, exchangeCode, qbEnabledFor, credsOfQb } from '../lib/integrations/quickbooks.js';
import { ensureIntegrationSchema, logEvent } from '../lib/integrations/schema.js';

const limiter = rateLimit({ windowMs: 10 * 60 * 1000, max: 60, standardHeaders: true, legacyHeaders: false, validate: false });

function dashboard() {
  let base = config.frontendUrl || 'http://localhost:5173';
  if (process.env.NODE_ENV === 'production' && base.includes('localhost')) base = 'https://dispatch.traseallo.com';
  return base.replace(/\/+$/, '');
}

export function mountQuickBooksCallback(app) {
  app.get('/api/quickbooks/callback', limiter, async (req, res) => {
    const back = (path) => res.redirect(302, `${dashboard()}${path}`);
    try {
      const st = readState(req.query.state);
      if (!st) return back('/integrations?qb_error=STATE');
      // Only the browser that pressed Connect (its cookie holds the state's nonce; cookie-parser is mounted after this route)
      const cookie = String(req.headers.cookie || '').split(';').map((c) => c.trim()).find((c) => c.startsWith('qb_nonce='));
      const nonce = cookie ? decodeURIComponent(cookie.slice('qb_nonce='.length)) : '';
      if (!nonce || nonce.length !== String(st.n).length || !crypto.timingSafeEqual(Buffer.from(nonce), Buffer.from(String(st.n)))) {
        return back('/integrations?qb_error=STATE');
      }
      res.clearCookie('qb_nonce', { path: '/api/quickbooks' });
      if (req.query.error) return back(`/integrations?qb_error=${encodeURIComponent(String(req.query.error).slice(0, 40))}`);
      if (!qbEnabledFor(st.t)) return back('/integrations?qb_error=NOT_AVAILABLE');
      const code = String(req.query.code || '');
      if (!code) return back('/integrations?qb_error=NO_CODE');
      await ensureIntegrationSchema();
      // One accounting app per company (QB-D2)
      const [other] = await query("SELECT id FROM store_integrations WHERE tenant_id = ? AND provider = 'zoho_books' AND state <> 'disconnected' LIMIT 1", [st.t]);
      if (other) return back('/integrations?qb_error=OTHER_BOOKS');
      const creds = await exchangeCode(code, String(req.query.realmId || ''));
      const [old] = await query("SELECT * FROM store_integrations WHERE tenant_id = ? AND provider = 'quickbooks' AND state <> 'disconnected' ORDER BY id DESC LIMIT 1", [st.t]);
      const oldRealm = old ? String(credsOfQb(old)?.realm_id || old.shop || '') : null;
      let id;
      if (old && oldRealm === creds.realm_id) {
        await execute(
          "UPDATE store_integrations SET credentials = ?, shop = ?, state = IF(config IS NULL OR JSON_EXTRACT(config, '$.org_id') IS NULL, 'setup', 'active'), fail_count = 0, last_error = NULL, last_error_code = NULL, alerted_at = NULL WHERE id = ?",
          [encryptSecret(JSON.stringify(creds)), creds.realm_id, old.id]);
        id = old.id;
      } else {
        if (old) {
          // Another QuickBooks company: the old connection ends (what it sent stays in the old company's books and in its links)
          await execute("UPDATE store_integrations SET state = 'disconnected', credentials = NULL, key_hint = NULL WHERE id = ?", [old.id]);
          await logEvent(old, { kind: 'disconnected', message: 'Disconnected: another QuickBooks company was connected', detail: { by_user: st.u } });
        }
        const r = await execute(
          `INSERT INTO store_integrations (tenant_id, provider, shop, name, credentials, mode, state, since, created_by)
           VALUES (?, 'quickbooks', ?, 'QuickBooks', ?, 'auto', 'setup', NOW(), ?)`,
          [st.t, creds.realm_id, encryptSecret(JSON.stringify(creds)), st.u]);
        id = r.insertId;
      }
      const [integ] = await query('SELECT * FROM store_integrations WHERE id = ?', [id]);
      await logEvent(integ, { kind: 'books_authorized', message: 'QuickBooks approved Traseallo', detail: { by_user: st.u, environment: creds.env } });
      return back(`/integrations/${id}?setup=1`);
    } catch (e) {
      console.error('[QuickBooks] callback:', e.message);
      return back(`/integrations?qb_error=${encodeURIComponent(e.code || 'SERVER')}`);
    }
  });
}
