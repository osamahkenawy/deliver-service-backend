/**
 * statement-links.js: shippers' statements of account sent on WhatsApp (Velora, Nov 19 2026: "Select several merchants
 * and send their statements on WhatsApp").
 *
 * Staff choose shippers and a period (Shippers › Send statements). Each shipper gets a link to their statement PDF for
 * that period, in the language chosen (the page sends the PDF's words, as the PDF button does). The link is a random
 * token (32 hex characters) that works for 30 days; the PDF is built when it is opened, from the lines as they are then.
 * The page opens the company's own WhatsApp with the message and the link for each shipper: a number on the WhatsApp
 * Business app can't send from Traseallo (WhatsApp Coexistence needs Meta's Embedded Signup).
 * statement_links keeps each link: who made it, when it was opened and how often.
 */
import crypto from 'crypto';
import { query, execute } from './database.js';
import { config } from '../config.js';
import { merchantStatement, statementCsv, StatementError } from './merchant-statement.js';
import { buildMerchantStatementPdf } from './merchant-statement-pdf.js';

const LINK_DAYS = 30;
const MAX_SHIPPERS = 200;

let ready = null;
export function ensureStatementLinks() {
  if (!ready) {
    ready = execute(`
      CREATE TABLE IF NOT EXISTS statement_links (
        id           INT AUTO_INCREMENT PRIMARY KEY,
        token        CHAR(32) NOT NULL,
        tenant_id    INT NOT NULL,
        client_id    INT NOT NULL,
        period_from  DATE NOT NULL,
        period_to    DATE NOT NULL,
        lang         VARCHAR(8) NOT NULL DEFAULT 'en',
        labels       MEDIUMTEXT NULL,
        created_by   INT NULL,
        created_at   TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        expires_at   DATETIME NOT NULL,
        opened_at    DATETIME NULL,
        opens        INT NOT NULL DEFAULT 0,
        UNIQUE KEY uq_statement_token (token),
        INDEX idx_statement_links_client (tenant_id, client_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `).catch((err) => { ready = null; throw err; });
  }
  return ready;
}

/** The address people open: the dashboard's host, whose /api/ goes to this server (as the tracking links) */
function publicBase() {
  let base = config.frontendUrl || 'http://localhost:5173';
  if (process.env.NODE_ENV === 'production' && base.includes('localhost')) base = 'https://delivery.traseallo.com';
  return base.replace(/\/+$/, '');
}
export const statementLink = (token) => `${publicBase()}/api/statements/public/${token}`;

/**
 * A link per shipper for the period (from / to: YYYY-MM-DD, as the statement takes them). Returns, per shipper: their
 * name and phone, the closing balance (+ = owed to them), the currency and the link; shippers not found are left out.
 */
export async function makeStatementLinks(tenantId, { clientIds, from, to, lang = 'en', labels = {}, userId = null }) {
  await ensureStatementLinks();
  const ids = [...new Set((Array.isArray(clientIds) ? clientIds : []).map(Number).filter(n => Number.isInteger(n) && n > 0))];
  if (!ids.length) throw new StatementError(400, 'NO_SHIPPERS', 'Choose the shippers');
  if (ids.length > MAX_SHIPPERS) throw new StatementError(400, 'TOO_MANY', `Choose at most ${MAX_SHIPPERS} shippers at a time`);
  const words = labels && typeof labels === 'object' ? JSON.stringify(labels).slice(0, 200000) : null;
  const out = [];
  for (const clientId of ids) {
    let st;
    try {
      st = await merchantStatement({ tenantId, clientId, from, to });
    } catch (err) {
      if (err instanceof StatementError && err.code === 'NOT_FOUND') continue;
      throw err; // a bad period stops it all
    }
    const token = crypto.randomBytes(16).toString('hex');
    await execute(
      `INSERT INTO statement_links (token, tenant_id, client_id, period_from, period_to, lang, labels, created_by, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NOW() + INTERVAL ${LINK_DAYS} DAY)`,
      [token, tenantId, clientId, st.period.from, st.period.to, String(lang || 'en').slice(0, 8), words, userId]);
    out.push({
      client_id: clientId, name: st.client.name || null, company_name: st.client.company_name || null, phone: st.client.phone || null,
      period: st.period, closing_balance: st.closing_balance, currency: st.currency || '', company: st.company?.name || '',
      url: statementLink(token), expires_in_days: LINK_DAYS,
    });
  }
  return out;
}

/** The PDF of a link (null when the token is unknown or the link ended) */
export async function statementPdfByToken(token) {
  if (!/^[a-f0-9]{32}$/.test(String(token || ''))) return null;
  await ensureStatementLinks();
  const [l] = await query(
    `SELECT id, tenant_id, client_id, DATE_FORMAT(period_from, '%Y-%m-%d') AS f, DATE_FORMAT(period_to, '%Y-%m-%d') AS t, lang, labels
     FROM statement_links WHERE token = ? AND expires_at > NOW()`, [token]);
  if (!l) return null;
  let labels = {};
  try { labels = l.labels ? JSON.parse(l.labels) : {}; } catch { labels = {}; }
  // The period as it was chosen; a statement whose end is today or later carries "what makes up the balance now"
  const st = await merchantStatement({ tenantId: l.tenant_id, clientId: l.client_id, from: l.f, to: l.t });
  const pdf = await buildMerchantStatementPdf({ statement: st, labels, lang: l.lang || 'en' });
  await execute('UPDATE statement_links SET opened_at = COALESCE(opened_at, NOW()), opens = opens + 1 WHERE id = ?', [l.id]).catch(() => {});
  return { pdf, name: statementCsv(st).name.replace(/\.csv$/, '.pdf') };
}
