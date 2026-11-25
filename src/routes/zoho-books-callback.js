/**
 * Zoho's redirect back to Traseallo after a company approves Zoho Books (release ZB1, docs/zoho-books-2026-11/PLAN.md ZB-D1).
 * Public (the browser arrives from Zoho; the signed state says which company and person asked, 15 minutes):
 *   GET /api/zoho-books/callback?code&state&accounts-server   → keeps the tokens, then back to the dashboard's setup screen
 * Errors go back to Settings › Integrations with a code the page words (zoho_error=…).
 */
import crypto from 'node:crypto';
import express from 'express';
import rateLimit from 'express-rate-limit';
import { query, execute } from '../lib/database.js';
import { encryptSecret } from '../lib/secrets.js';
import { config } from '../config.js';
import { readState, exchangeCode, booksEnabledFor } from '../lib/integrations/zoho-books.js';
import { ensureIntegrationSchema, logEvent } from '../lib/integrations/schema.js';

const limiter = rateLimit({ windowMs: 10 * 60 * 1000, max: 60, standardHeaders: true, legacyHeaders: false, validate: false });

function dashboard() {
  let base = config.frontendUrl || 'http://localhost:5173';
  if (process.env.NODE_ENV === 'production' && base.includes('localhost')) base = 'https://dispatch.traseallo.com';
  return base.replace(/\/+$/, '');
}

export function mountZohoBooksCallback(app) {
  app.get('/api/zoho-books/callback', limiter, async (req, res) => {
    const back = (path) => res.redirect(302, `${dashboard()}${path}`);
    try {
      const st = readState(req.query.state);
      if (!st) return back('/integrations?zoho_error=STATE');
      // Only the browser that pressed Connect (its cookie holds the state's nonce; cookie-parser is mounted after this route)
      const cookie = String(req.headers.cookie || '').split(';').map((c) => c.trim()).find((c) => c.startsWith('zb_nonce='));
      const nonce = cookie ? decodeURIComponent(cookie.slice('zb_nonce='.length)) : '';
      if (!nonce || nonce.length !== String(st.n).length || !crypto.timingSafeEqual(Buffer.from(nonce), Buffer.from(String(st.n)))) {
        return back('/integrations?zoho_error=STATE');
      }
      res.clearCookie('zb_nonce', { path: '/api/zoho-books' });
      if (req.query.error) return back(`/integrations?zoho_error=${encodeURIComponent(String(req.query.error).slice(0, 40))}`);
      if (!booksEnabledFor(st.t)) return back('/integrations?zoho_error=NOT_AVAILABLE');
      const code = String(req.query.code || '');
      if (!code) return back('/integrations?zoho_error=NO_CODE');
      const accounts = String(req.query['accounts-server'] || 'https://accounts.zoho.com');
      const creds = await exchangeCode(code, accounts);
      await ensureIntegrationSchema();
      // One Zoho Books connection per company: connecting again renews it (its settings stay)
      const [old] = await query("SELECT id, config FROM store_integrations WHERE tenant_id = ? AND provider = 'zoho_books' AND state <> 'disconnected' ORDER BY id DESC LIMIT 1", [st.t]);
      let id;
      if (old) {
        await execute(
          "UPDATE store_integrations SET credentials = ?, shop = ?, state = IF(config IS NULL OR JSON_EXTRACT(config, '$.org_id') IS NULL, 'setup', 'active'), fail_count = 0, last_error = NULL, last_error_code = NULL, alerted_at = NULL WHERE id = ?",
          [encryptSecret(JSON.stringify(creds)), creds.api_domain, old.id]);
        id = old.id;
        // What waited for a permission this approval gives (driver expenses, transfers: SCOPE) goes on the next run by itself
        await execute("UPDATE books_links SET state = 'retry' WHERE integration_id = ? AND state = 'failed' AND error LIKE '%needs one more permission%'", [old.id]).catch(() => {});
      } else {
        const r = await execute(
          `INSERT INTO store_integrations (tenant_id, provider, shop, name, credentials, mode, state, since, created_by)
           VALUES (?, 'zoho_books', ?, 'Zoho Books', ?, 'auto', 'setup', NOW(), ?)`,
          [st.t, creds.api_domain, encryptSecret(JSON.stringify(creds)), st.u]);
        id = r.insertId;
      }
      const [integ] = await query('SELECT * FROM store_integrations WHERE id = ?', [id]);
      await logEvent(integ, { kind: 'books_authorized', message: 'Zoho Books approved Traseallo', detail: { by_user: st.u, data_center: creds.accounts_server } });
      return back(`/integrations/${id}?setup=1`);
    } catch (e) {
      console.error('[ZohoBooks] callback:', e.message);
      return back(`/integrations?zoho_error=${encodeURIComponent(e.code || 'SERVER')}`);
    }
  });
}
