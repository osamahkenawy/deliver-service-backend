/**
 * merchant-case-schema.js: the tables of merchant Cases (release 1.8f-f, DESIGN-f R2 and R3, CONTRACT 2).
 *
 * Four tables made on first use (and once after listen, index.js): merchant_cases, merchant_case_messages,
 * merchant_case_files, merchant_case_events. Then the links money code reads: case_id and order_id on
 * merchant_adjustments, order_id and case_id on driver_adjustments, with their indexes. VARCHAR, never ENUM; no foreign
 * key, no ON DELETE; never DROP, never MODIFY; no ALTER on orders, clients, invoices or any other table.
 *
 * Fail closed for cases: every case route waits for ensureMerchantCaseSchema() and answers 503 until it resolves true.
 * Fail safe for money: payouts, statements, Collect cash, settle and closings ask caseLinksReady() and run their SQL of
 * before when it is false, so a failed ALTER never stops money moving.
 *
 * This file imports database.js only. The payout and driver closing schemas (the tables it alters) are loaded by dynamic
 * import() inside ensureMerchantCaseSchema, so nothing here makes an import cycle with money code.
 */
import { query, execute } from './database.js';

export const CASE_KINDS = ['missing_cash', 'late_pickup', 'damaged', 'lost', 'wrong_price', 'other'];
export const MONEY_KINDS = ['missing_cash', 'damaged', 'lost', 'wrong_price'];
export const ORDER_REQUIRED = ['missing_cash', 'damaged', 'lost'];
export const ABOUT_KINDS = ['wrong_price', 'other'];

const TABLES = [
  `CREATE TABLE IF NOT EXISTS merchant_cases (
    id               INT AUTO_INCREMENT PRIMARY KEY,
    tenant_id        INT NOT NULL,
    client_id        INT NOT NULL,
    number           INT NOT NULL,
    kind             VARCHAR(20) NOT NULL,
    status           VARCHAR(10) NOT NULL DEFAULT 'open',
    outcome          VARCHAR(10) NULL,
    outcome_note     VARCHAR(300) NULL,
    order_id         INT NULL,
    order_number     VARCHAR(100) NULL,
    happened_on      DATE NULL,
    parcels          SMALLINT NULL,
    about            VARCHAR(60) NULL,
    amount_asked     DECIMAL(12,2) NULL,
    paid_action      VARCHAR(12) NULL,
    paid_amount      DECIMAL(12,2) NULL,
    credit_note_id   INT NULL,
    hold_id          INT NULL,
    hold_made        TINYINT(1) NOT NULL DEFAULT 0,
    opened_by_side   VARCHAR(10) NOT NULL DEFAULT 'staff',
    opened_by        INT NULL,
    opened_by_name   VARCHAR(200) NULL,
    client_key       VARCHAR(40) NULL,
    last_message_at  DATETIME(3) NULL,
    last_message_by  VARCHAR(10) NULL,
    team_seen_at     DATETIME(3) NULL,
    merchant_seen_at DATETIME(3) NULL,
    closed_at        DATETIME NULL,
    closed_by        INT NULL,
    closed_by_name   VARCHAR(200) NULL,
    created_at       TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at       TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY uq_mc_number (tenant_id, number),
    UNIQUE KEY uq_mc_key (tenant_id, client_key),
    KEY idx_mc_client (tenant_id, client_id, status),
    KEY idx_mc_open (tenant_id, status, kind),
    KEY idx_mc_order (tenant_id, order_id),
    KEY idx_mc_hold (tenant_id, hold_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS merchant_case_messages (
    id            INT AUTO_INCREMENT PRIMARY KEY,
    tenant_id     INT NOT NULL,
    case_id       INT NOT NULL,
    side          VARCHAR(10) NOT NULL,
    kind          VARCHAR(10) NOT NULL DEFAULT 'message',
    is_internal   TINYINT(1) NOT NULL DEFAULT 0,
    user_id       INT NULL,
    author_name   VARCHAR(200) NULL,
    author_role   VARCHAR(100) NULL,
    author_level  VARCHAR(12) NULL,
    body          TEXT NOT NULL,
    client_key    VARCHAR(40) NULL,
    email_status  VARCHAR(10) NULL,
    email_error   VARCHAR(255) NULL,
    email_at      DATETIME NULL,
    created_at    DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    UNIQUE KEY uq_mcm_key (case_id, client_key),
    KEY idx_mcm_case (tenant_id, case_id, created_at)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS merchant_case_files (
    id                 INT AUTO_INCREMENT PRIMARY KEY,
    tenant_id          INT NOT NULL,
    case_id            INT NOT NULL,
    message_id         INT NULL,
    source             VARCHAR(10) NOT NULL DEFAULT 'upload',
    delivery_photo_id  INT NULL,
    photo_type         VARCHAR(30) NULL,
    caption            VARCHAR(255) NULL,
    taken_at           DATETIME NULL,
    is_internal        TINYINT(1) NOT NULL DEFAULT 0,
    uploaded_by_side   VARCHAR(10) NOT NULL DEFAULT 'staff',
    uploaded_by        INT NULL,
    original_name      VARCHAR(255) NOT NULL,
    stored_name        VARCHAR(120) NOT NULL,
    mime_type          VARCHAR(120) NOT NULL,
    size_bytes         INT NOT NULL,
    created_at         TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY uq_mcf_photo (case_id, delivery_photo_id),
    KEY idx_mcf_case (tenant_id, case_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS merchant_case_events (
    id          INT AUTO_INCREMENT PRIMARY KEY,
    tenant_id   INT NOT NULL,
    case_id     INT NOT NULL,
    client_id   INT NOT NULL,
    actor_side  VARCHAR(10) NOT NULL,
    actor_id    INT NULL,
    actor_name  VARCHAR(200) NULL,
    event       VARCHAR(24) NOT NULL,
    amount      DECIMAL(12,2) NULL,
    ref_type    VARCHAR(24) NULL,
    ref_id      INT NULL,
    detail      VARCHAR(300) NULL,
    created_at  DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    KEY idx_mce_case (tenant_id, case_id, created_at),
    KEY idx_mce_client (tenant_id, client_id, created_at)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
];

// The links on the money tables (CONTRACT 2.3), each added only when missing
const LINK_COLUMNS = [
  ['merchant_adjustments', 'case_id', 'ALTER TABLE merchant_adjustments ADD COLUMN case_id INT NULL'],
  ['merchant_adjustments', 'order_id', 'ALTER TABLE merchant_adjustments ADD COLUMN order_id INT NULL'],
  ['driver_adjustments', 'order_id', 'ALTER TABLE driver_adjustments ADD COLUMN order_id INT NULL'],
  ['driver_adjustments', 'case_id', 'ALTER TABLE driver_adjustments ADD COLUMN case_id INT NULL'],
];
const LINK_INDEXES = [
  ['merchant_adjustments', 'idx_ma_case', 'ALTER TABLE merchant_adjustments ADD INDEX idx_ma_case (tenant_id, case_id)'],
  ['merchant_adjustments', 'idx_ma_order', 'ALTER TABLE merchant_adjustments ADD INDEX idx_ma_order (tenant_id, order_id)'],
  ['driver_adjustments', 'idx_dad_order', 'ALTER TABLE driver_adjustments ADD INDEX idx_dad_order (tenant_id, order_id)'],
];
// A column or index someone else added at the same moment counts as done (lib/merchant-pause.js pattern)
const alreadyThere = (err) => err && (err.code === 'ER_DUP_FIELDNAME' || err.code === 'ER_DUP_KEYNAME');

async function buildSchema() {
  // The tables the links go on first (their own memoised promises; a rejection fails this try)
  await (await import('./merchant-payouts.js')).ensureMerchantPayoutSchema();
  await (await import('./driver-settlements.js')).ensureDriverSettlementSchema();
  for (const sql of TABLES) await execute(sql);

  const cols = new Set((await query(
    `SELECT TABLE_NAME AS t, COLUMN_NAME AS c FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('merchant_adjustments', 'driver_adjustments')`
  )).map(r => `${r.t}.${r.c}`));
  for (const [table, column, sql] of LINK_COLUMNS) {
    if (cols.has(`${table}.${column}`)) continue;
    await execute(sql).catch((err) => { if (!alreadyThere(err)) throw err; });
    console.log(`[MerchantCases] ${table}.${column} added`);
  }
  const indexes = new Set((await query(
    `SELECT DISTINCT TABLE_NAME AS t, INDEX_NAME AS i FROM information_schema.STATISTICS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('merchant_adjustments', 'driver_adjustments')`
  )).map(r => `${r.t}.${r.i}`));
  for (const [table, index, sql] of LINK_INDEXES) {
    if (indexes.has(`${table}.${index}`)) continue;
    await execute(sql).catch((err) => { if (!alreadyThere(err)) throw err; });
  }
}

let schemaReady = null;
let linksReady = false;
let linksCheckedAt = 0;
let linksCheck = null;

/**
 * The four tables and the links (CONTRACT 2.1). Memoised; 3 tries 1.5 s apart; resolves true or false and never
 * rejects; forgets itself on false so the next case request tries again (no restart). Never call it inside a
 * transaction: DDL commits.
 */
export function ensureMerchantCaseSchema() {
  if (!schemaReady) {
    schemaReady = (async () => {
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          await buildSchema();
          linksReady = true;
          return true;
        } catch (err) {
          console.error(`[MerchantCases] schema (try ${attempt}):`, err?.message || err);
          if (attempt < 3) await new Promise(r => setTimeout(r, 1500));
        }
      }
      schemaReady = null; // the next use tries again
      return false;
    })().catch((err) => {
      console.error('[MerchantCases] schema:', err?.message || err);
      schemaReady = null;
      return false;
    });
  }
  return schemaReady;
}

const LINKS_SQL = `SELECT
    (SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'merchant_cases') AS t,
    (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()
       AND ((TABLE_NAME = 'merchant_adjustments' AND COLUMN_NAME IN ('case_id', 'order_id'))
         OR (TABLE_NAME = 'driver_adjustments' AND COLUMN_NAME IN ('order_id', 'case_id')))) AS c`;

/**
 * Whether money code may read the case links now (R3): merchant_cases and the four new columns exist. true is kept for
 * the process; false is checked again at most once a minute; any error counts as false. Never rejects.
 */
export function caseLinksReady() {
  if (linksReady) return Promise.resolve(true);
  if (linksCheck) return linksCheck;
  if (Date.now() - linksCheckedAt < 60 * 1000) return Promise.resolve(false);
  linksCheckedAt = Date.now();
  linksCheck = (async () => {
    try {
      const [row] = await query(LINKS_SQL);
      if (Number(row?.t) === 1 && Number(row?.c) === 4) linksReady = true;
    } catch {
      // false: money code runs its SQL of before
    } finally {
      linksCheck = null;
    }
    return linksReady;
  })();
  return linksCheck;
}
