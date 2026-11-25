/**
 * integrations/schema.js: the tables of store integrations (docs/integrations-2026-11/PLAN.md, release I1).
 *
 *   integrations        one connected store: provider (shopify, woocommerce), the store address, its keys (encrypted,
 *                       lib/secrets.js), who the orders belong to (the company or one merchant), the pickup place, how new
 *                       orders come in (auto or review), status back switches, state and the last check
 *   store_integration_orders  every store order seen once: the Traseallo order it became, or waiting, skipped, failed, cancelled
 *   store_integration_events  the activity log (kind + details; the dashboard writes the words in the reader's language)
 *   salla_installs      each Salla store that installed the Traseallo app: its tokens (encrypted), name, installed or not (I5)
 *
 * Created on first use, like the other newer tables. Nothing here ever deletes a company's data: disconnecting wipes the
 * keys and keeps the history.
 */
import { query, execute } from '../database.js';

let ready = null;

export function ensureIntegrationSchema() {
  if (!ready) {
    ready = (async () => {
      await execute(`
        CREATE TABLE IF NOT EXISTS store_integrations (
          id INT AUTO_INCREMENT PRIMARY KEY,
          tenant_id INT NOT NULL,
          provider VARCHAR(30) NOT NULL,
          shop VARCHAR(255) NOT NULL,
          name VARCHAR(190) NULL,
          currency VARCHAR(8) NULL,
          credentials TEXT NULL,
          key_hint VARCHAR(16) NULL,
          client_id INT NULL,
          pickup_warehouse_id INT NULL,
          mode VARCHAR(10) NOT NULL DEFAULT 'auto',
          statuses JSON NULL,
          status_back JSON NULL,
          state VARCHAR(16) NOT NULL DEFAULT 'active',
          since DATETIME NOT NULL,
          cursor_at DATETIME NULL,
          last_check_at DATETIME NULL,
          last_ok_at DATETIME NULL,
          fail_count INT NOT NULL DEFAULT 0,
          last_error VARCHAR(500) NULL,
          last_error_code VARCHAR(40) NULL,
          alerted_at DATETIME NULL,
          created_by INT NULL,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          KEY idx_integ_tenant (tenant_id, state),
          KEY idx_integ_shop (tenant_id, provider, shop)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
      await execute(`
        CREATE TABLE IF NOT EXISTS store_integration_orders (
          id INT AUTO_INCREMENT PRIMARY KEY,
          integration_id INT NOT NULL,
          tenant_id INT NOT NULL,
          external_id VARCHAR(64) NOT NULL,
          external_number VARCHAR(64) NULL,
          order_id INT NULL,
          state VARCHAR(16) NOT NULL,
          payload JSON NULL,
          summary JSON NULL,
          error VARCHAR(500) NULL,
          error_code VARCHAR(40) NULL,
          back_state JSON NULL,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          UNIQUE KEY uq_integ_order (integration_id, external_id),
          KEY idx_io_order (order_id),
          KEY idx_io_state (tenant_id, integration_id, state)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
      await execute(`
        CREATE TABLE IF NOT EXISTS store_integration_events (
          id BIGINT AUTO_INCREMENT PRIMARY KEY,
          integration_id INT NOT NULL,
          tenant_id INT NOT NULL,
          kind VARCHAR(30) NOT NULL,
          ok TINYINT(1) NOT NULL DEFAULT 1,
          external_number VARCHAR(64) NULL,
          order_id INT NULL,
          message VARCHAR(500) NOT NULL,
          detail JSON NULL,
          retry JSON NULL,
          retried_at DATETIME NULL,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          KEY idx_ie_integ (integration_id, id),
          KEY idx_ie_tenant (tenant_id, created_at)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
      // Salla (release I5): the link code a company gives its merchant, and each Salla store's tokens
      const [col] = await query(
        "SELECT COUNT(*) AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'store_integrations' AND COLUMN_NAME = 'link_code'");
      if (!Number(col?.n)) {
        await execute('ALTER TABLE store_integrations ADD COLUMN link_code VARCHAR(20) NULL AFTER key_hint, ADD KEY idx_integ_link (link_code)');
      }
      // Google Sheets (I2): the tab, the matched columns and the status language
      const [cfgCol] = await query(
        "SELECT COUNT(*) AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'store_integrations' AND COLUMN_NAME = 'config'");
      if (!Number(cfgCol?.n)) await execute('ALTER TABLE store_integrations ADD COLUMN config JSON NULL AFTER status_back');
      await execute(`
        CREATE TABLE IF NOT EXISTS salla_installs (
          merchant_id BIGINT NOT NULL PRIMARY KEY,
          credentials TEXT NULL,
          store_name VARCHAR(190) NULL,
          store_domain VARCHAR(255) NULL,
          state VARCHAR(16) NOT NULL DEFAULT 'installed',
          installed_at DATETIME NULL,
          uninstalled_at DATETIME NULL,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
      return true;
    })().catch((e) => { ready = null; throw e; });
  }
  return ready;
}

/** True when the tables exist already (no CREATE): the status change hook asks this on every change */
let known = false;
export async function integrationTablesExist() {
  if (known) return true;
  const rows = await query(
    "SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'store_integration_orders'");
  known = Number(rows?.[0]?.n) > 0;
  return known;
}

/** Store orders: how many integrations a plan may have (D12: Starter 1, Growth 3, Enterprise unlimited; trial as Growth) */
const PLAN_STORES = { trial: 3, starter: 1, growth: 3, professional: 3, enterprise: null, self_hosted: null };
export function storeLimitFor(plan) {
  const p = String(plan || 'trial').toLowerCase();
  return Object.prototype.hasOwnProperty.call(PLAN_STORES, p) ? PLAN_STORES[p] : 3;
}

export const PROVIDERS = ['shopify', 'woocommerce'];
export const PROVIDER_NAMES = { shopify: 'Shopify', woocommerce: 'WooCommerce', salla: 'Salla', sheets: 'Google Sheets', zoho_books: 'Zoho Books', quickbooks: 'QuickBooks' };

/** One event in the activity log. message is English (logs and the API); the dashboard words it from kind + detail. */
export async function logEvent(integ, { kind, ok = true, number = null, orderId = null, message, detail = null, retry = null }) {
  try {
    await execute(
      `INSERT INTO store_integration_events (integration_id, tenant_id, kind, ok, external_number, order_id, message, detail, retry)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [integ.id, integ.tenant_id, kind, ok ? 1 : 0, number ? String(number).slice(0, 64) : null, orderId || null,
        String(message || kind).slice(0, 500), detail ? JSON.stringify(detail) : null, retry ? JSON.stringify(retry) : null]);
  } catch (e) {
    console.error('[Integrations] event log:', e.message);
  }
}

export const jsonOf = (v, fallback = null) => {
  if (v == null) return fallback;
  if (typeof v === 'object') return v;
  try { return JSON.parse(v); } catch { return fallback; }
};

/** The status back switches with their defaults (I-D11) */
export function statusBackOf(integ) {
  const s = jsonOf(integ?.status_back, {}) || {};
  return {
    picked_up: s.picked_up !== false,
    delivered: s.delivered !== false,
    problems: s.problems !== false,
    notify_customer: s.notify_customer === true,
  };
}
