/**
 * company-reset.js: a company starts fresh (owner, Nov 23 2026, for Velora Delivery Services LLC: "remove drivers and shippers
 * and orders and anything related to finance; keep the integration as is, the zones and the users"). Super admin only
 * (routes/super-admin-console.js), typed confirmation, one company at a time.
 *
 * Goes: orders and everything on them (packages, stops, logs, photos, scans, returns, pickups, tries, holds, corrections,
 * extra charges, notifications about them), drivers and everything on them (documents, zones, locations, pay, closings,
 * expenses, adjustments, advances, run sheets, join requests), shippers (clients, senders, their saved addresses, their own
 * price rules, cases, invoice cycles) and every money record (invoices, credit notes, payments, payment links, refunds,
 * disputes, period invoices, shipper payouts and their holds and requests, sender paybacks, driver cash hand ins, hub cash,
 * wallet movements, withdrawal requests), and the logins of drivers and shippers (users with role driver or client).
 * Stays: the company, its staff users, settings, zones, hubs, general price rules, extra charge types, commission rules,
 * branding, plan and billing, integrations (Zoho Books, QuickBooks, stores, webhooks) with their activity, audit logs,
 * support tickets, WhatsApp chats, AI chats, report schedules, unused pre printed labels.
 *
 * Safety (a restore is for right after a reset made by mistake: what was added since stays, the old rows come back):
 *  - a backup first: every row that goes or changes, as SQL (INSERT; ON DUPLICATE KEY UPDATE for a row that stays) in a gzip file, written and
 *    closed before anything is deleted; restoring it puts everything back (zcat file | mysql);
 *  - one transaction: all of it goes, or nothing does (a table the plan missed that still points at an order stops it);
 *  - the company's invoice numbers go on after the old ones (lib/number-floors.js), so an accounting app that already has
 *    INV-0001 never gets a second one;
 *  - the accounting connections start again from now, in the same transaction: their links are set aside (kept, kind x_…,
 *    state 'gone'), so no sync takes the missing records for undone ones, and the cash start is taken again (empty).
 *    Nothing is deleted in Zoho Books or QuickBooks: what went there stays for the company's accountant.
 *
 * What goes is chosen (owner, Nov 23 2026: "in admin i want to be able to choose which data i should remove and which i should
 * keep"): remove = ['orders', 'drivers', 'shippers'], where 'orders' (the orders and every money record) is always in it, since
 * every money line and every order points at the drivers and shippers. Drivers kept: their logins, papers, zones, join link and
 * accounting cash accounts stay; their pay history goes with the money. Shippers kept: their logins, senders, saved addresses,
 * own prices, invoice cycle, payout holds, price notices, store connections and accounting contacts stay; their payouts and
 * invoices go with the money. Left out, remove is all three (the first version).
 *
 *   resetPreview(tenantId, remove)                       what would go and stay, with counts
 *   resetCompany({ tenantId, confirm, admin, remove })  does it; returns the counts and the backup file
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import mysql from 'mysql2';
import pool, { query } from './database.js';
import { numberFloorsNow, NUMBER_FLOORS_KEY } from './number-floors.js';
import { companyNameKey } from './company-name.js';

export class ResetError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

const BOOKS = ['zoho_books', 'quickbooks'];
const backupDir = () => process.env.COMPANY_RESET_DIR || '/root/backups/company-reset';

/* ── The plan: [table, label, where] in the order the rows go (children first). where(k) gives { sql, args } or null (skip) ── */
const ids = (col, list) => (list.length ? { sql: `${col} IN (?)`, args: [list] } : null);
const any = (...parts) => {
  const p = parts.filter(Boolean);
  return p.length ? { sql: p.map((x) => `(${x.sql})`).join(' OR '), args: p.flatMap((x) => x.args) } : null;
};
// The company's rows of a table: by its tenant_id, else (a table without one) by the order, driver or shipper it is on
const TENANT = Symbol('tenant');
const tenant = TENANT;
function byTenant(cols, k) {
  if (cols.has('tenant_id')) return { sql: 'tenant_id = ?', args: [k.tenantId] };
  return any(cols.has('order_id') ? ids('order_id', k.orders) : null, cols.has('driver_id') ? ids('driver_id', k.drivers) : null,
    cols.has('client_id') ? ids('client_id', k.clients) : null);
}
// What a table's rows belong to: a choice of what goes. Everything not named here is the orders and money (always goes).
const PARTS = ['orders', 'drivers', 'shippers'];
const DRIVER_TABLES = new Set(['driver_documents', 'driver_zones', 'driver_zone_moves', 'driver_refresh_tokens', 'driver_account_deletions',
  'driver_join_codes', 'driver_join_requests', 'driver_join_papers', 'drivers']);
const SHIPPER_TABLES = new Set(['merchant_invoice_cycles', 'merchant_payout_holds', 'merchant_price_notices', 'client_subscriptions',
  'client_saved_addresses', 'pricing_rules', 'clients', 'senders']);
const LOGIN_TABLES = new Set(['device_tokens', 'push_subscriptions', 'auth_sessions', 'user_warehouses', 'signup_codes', 'users']);
const partOf = (table) => (DRIVER_TABLES.has(table) ? 'drivers' : SHIPPER_TABLES.has(table) ? 'shippers' : LOGIN_TABLES.has(table) ? 'logins' : 'orders');

/** The parts to remove, from the request: a list (or 'a,b' text) of orders, drivers, shippers; none given = all three */
export function partsOf(remove) {
  if (remove == null || remove === '') return { orders: true, drivers: true, shippers: true };
  const list = (Array.isArray(remove) ? remove : String(remove).split(',')).map((x) => String(x).trim().toLowerCase()).filter(Boolean);
  const bad = list.filter((x) => !PARTS.includes(x));
  if (bad.length) throw new ResetError(400, 'BAD_PART', `Unknown part to remove: ${bad.join(', ')}`);
  const p = { orders: list.includes('orders'), drivers: list.includes('drivers'), shippers: list.includes('shippers') };
  if (!p.orders) throw new ResetError(400, 'NEEDS_ORDERS', 'The orders and money always go: every order and money line points at the drivers and shippers');
  return p;
}
const partsList = (p) => PARTS.filter((x) => p[x]);

const PLAN = [
  // On the orders and the drivers
  ['driver_locations', 'driver locations', (k) => any(ids('driver_id', k.drivers), ids('order_id', k.orders))],
  ['notifications', 'notifications about orders and drivers', (k) => any(ids('order_id', k.orders), ids('driver_id', k.drivers), ids('user_id', k.users))],
  ['user_notifications', 'bell items about orders, and of removed logins', (k) => any(ids('order_id', k.orders), ids('user_id', k.users))],
  ['order_assignments', 'assignment history', (k) => any(ids('order_id', k.orders), ids('driver_id', k.drivers))],
  ['order_items', 'order items', (k) => ids('order_id', k.orders)],
  ['order_scan_logs', 'scans', (k) => ids('order_id', k.orders)],
  ['order_status_logs', 'order timelines', (k) => ids('order_id', k.orders)],
  ['package_status_logs', 'package timelines', (k) => ids('order_id', k.orders)],
  ['order_stops', 'stops', (k) => ids('order_id', k.orders)],
  ['delivery_photos', 'delivery photos', (k) => any(ids('order_id', k.orders), ids('driver_id', k.drivers))],
  ['pickup_requests', 'pickup requests', tenant],
  ['pregenerated_tokens', 'pre printed labels used on orders', (k) => ids('order_id', k.orders)],
  ['returns_requests', 'returns', tenant],
  ['order_extra_charges', 'extra charges on orders', tenant],
  ['order_tries', 'delivery tries', tenant],
  ['order_holds', 'orders on hold', tenant],
  ['order_corrections', 'delivery corrections', tenant],
  ['shipper_order_links', 'shared shipper order links', tenant],
  ['statement_links', 'shared statement links', tenant],
  ['driver_run_sheets', 'run sheets', tenant],
  // Money
  ['disputes', 'disputes', tenant],
  ['refunds', 'refunds', tenant],
  ['wallet_transactions', 'wallet movements', tenant],
  ['driver_settlement_lines', 'driver closing lines', tenant],
  ['driver_advance_repayments', 'advance repayments', tenant],
  ['driver_earnings', 'driver pay lines', tenant],
  ['driver_expenses', 'driver expenses', tenant],
  ['driver_adjustments', 'driver bonuses, fines and advances', tenant],
  ['driver_settlements', 'driver closings', tenant],
  ['cod_settlements', 'driver cash hand ins', tenant],
  ['invoice_payments', 'invoice payments', tenant],
  ['payment_links', 'payment links', tenant],
  ['invoice_items', 'invoice lines', (k) => ids('invoice_id', k.invoices)],
  ['period_invoice_reminders', 'invoice reminders', tenant],
  ['invoices', 'invoices and credit notes', tenant],
  ['period_invoices', 'weekly and monthly invoices', tenant],
  ['recurring_invoices', 'recurring invoices', tenant],
  ['merchant_case_messages', 'shipper case messages', tenant],
  ['merchant_case_files', 'shipper case files', tenant],
  ['merchant_case_events', 'shipper case events', tenant],
  ['merchant_cases', 'shipper cases', tenant],
  ['merchant_adjustments', 'shipper adjustments', tenant],
  ['merchant_payout_requests', 'payouts waiting for a second admin', tenant],
  ['merchant_payout_holds', 'payout holds', tenant],
  ['merchant_payouts', 'shipper payouts', tenant],
  ['merchant_invoice_cycles', 'shipper invoice cycles', tenant],
  ['merchant_price_notices', 'shipper price notices', tenant],
  ['sender_paybacks', 'sender paybacks', tenant],
  ['cash_box_entries', 'hub cash entries', tenant],
  ['cash_box_closings', 'hub cash closings', tenant],
  ['withdrawal_requests', 'withdrawal requests', tenant],
  ['loyalty_transactions', 'loyalty movements', tenant],
  ['loyalty_points', 'loyalty points', tenant],
  // The orders, then the drivers and shippers
  ['packages', 'packages', tenant],
  ['orders', 'orders', tenant],
  ['driver_documents', 'driver documents', tenant],
  ['driver_zones', 'driver zones', tenant],
  ['driver_zone_moves', 'driver zone moves', tenant],
  ['driver_refresh_tokens', 'driver app sign ins', (k) => any(ids('driver_id', k.drivers), ids('user_id', k.users))],
  ['driver_account_deletions', 'driver account deletion requests', (k) => any({ sql: 'tenant_id = ?', args: [k.tenantId] }, ids('driver_id', k.drivers))],
  ['driver_join_codes', 'driver join codes', tenant],
  ['driver_join_requests', 'driver join requests', tenant],
  ['driver_join_papers', 'driver join papers', tenant],
  ['drivers', 'drivers', tenant],
  ['client_subscriptions', 'shipper subscriptions', tenant],
  ['client_saved_addresses', 'shipper saved addresses', (k) => ids('client_id', k.clients)],
  ['pricing_rules', 'price rules of one shipper', (k) => (k.clients.length ? { sql: 'tenant_id = ? AND client_id IN (?)', args: [k.tenantId, k.clients] } : null)],
  ['clients', 'shippers', tenant],
  ['senders', 'senders (people who send)', tenant],
  // The logins of drivers and shippers
  ['device_tokens', 'devices of removed logins', (k) => ids('user_id', k.users)],
  ['push_subscriptions', 'browser alerts of removed logins', (k) => ids('user_id', k.users)],
  ['auth_sessions', 'sessions of removed logins', (k) => ids('user_id', k.users)],
  ['user_warehouses', 'hubs of removed logins', (k) => ids('user_id', k.users)],
  ['signup_codes', 'sign up codes of removed logins', (k) => ids('user_id', k.users)],
  ['users', 'driver and shipper logins', (k) => ids('id', k.users)],
];

// Tables and columns as they are on this server (a table made on first use may be missing; a column may be newer)
async function shapeOf(run) {
  const rows = await run('SELECT TABLE_NAME AS t, COLUMN_NAME AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()');
  const m = new Map();
  for (const r of rows) { if (!m.has(r.t)) m.set(r.t, new Set()); m.get(r.t).add(r.c); }
  return m;
}
// A plan step only runs on a table that exists and has the columns its where names
function usable(shape, table, where) {
  const cols = shape.get(table);
  if (!cols || !where) return false;
  const named = where.sql.match(/[a-z_]+(?= (IN|=))/g) || [];
  return named.every((c) => cols.has(c));
}
/** The plan's steps that can run here: { table, label, w } */
function stepsOf(shape, k) {
  const out = [];
  for (const [table, label, whereOf] of PLAN) {
    const cols = shape.get(table);
    if (!cols) continue;
    const part = partOf(table);
    if ((part === 'drivers' || part === 'shippers') && !k.parts[part]) continue; // kept (logins follow k.users)
    const w = whereOf === TENANT ? byTenant(cols, k) : whereOf(k);
    if (usable(shape, table, w)) out.push({ table, label, w, paged: cols.has('id') });
  }
  return out;
}

/** The ids the plan works on, read with run (a query function or a connection) */
async function keysOf(run, tenantId, parts = { orders: true, drivers: true, shippers: true }) {
  const col = async (sql, args) => (await run(sql, args).catch((e) => { if (e.code === 'ER_NO_SUCH_TABLE') return []; throw e; })).map((r) => Number(r.id));
  const drivers = parts.drivers ? await run('SELECT id FROM drivers WHERE tenant_id = ?', [tenantId]) : [];
  const clients = parts.shippers ? await run('SELECT id FROM clients WHERE tenant_id = ?', [tenantId]) : [];
  // Logins by their role only: a driver row may point at a staff login (lib/driver-access.js), which stays; never the owner
  const owner = (await run("SHOW COLUMNS FROM users LIKE 'is_owner'")).length ? ' AND COALESCE(is_owner, 0) = 0' : '';
  const roles = [parts.drivers && 'driver', parts.shippers && 'client'].filter(Boolean);
  const users = roles.length ? await run(`SELECT id FROM users WHERE tenant_id = ? AND role IN (?)${owner}`, [tenantId, roles]) : [];
  return {
    tenantId,
    parts,
    orders: await col('SELECT id FROM orders WHERE tenant_id = ?', [tenantId]),
    invoices: await col('SELECT id FROM invoices WHERE tenant_id = ?', [tenantId]),
    drivers: drivers.map((r) => Number(r.id)),
    clients: clients.map((r) => Number(r.id)),
    users: users.map((r) => Number(r.id)),
  };
}

const runOf = (conn) => async (sql, args) => (await conn.query(sql, args))[0];

/** What would go and stay, with counts (read only) */
export async function resetPreview(tenantId, remove) {
  const parts = partsOf(remove);
  const [t] = await query('SELECT id, name FROM tenants WHERE id = ?', [tenantId]);
  if (!t) throw new ResetError(404, 'NOT_FOUND', 'Company not found');
  const shape = await shapeOf(query);
  const k = await keysOf(query, tenantId, parts);
  const goes = [];
  for (const { table, label, w } of stepsOf(shape, k)) {
    const [r] = await query(`SELECT COUNT(*) AS n FROM \`${table}\` WHERE ${w.sql}`, w.args);
    if (Number(r?.n) > 0) goes.push({ table, label, rows: Number(r.n) });
  }
  const count = async (sql, args = [tenantId]) => Number((await query(sql, args).catch(() => [{ n: 0 }]))[0]?.n) || 0;
  // What each choice holds, whatever is chosen (the dialog shows it beside the box)
  const options = {
    drivers: { drivers: await count('SELECT COUNT(*) AS n FROM drivers WHERE tenant_id = ?'),
      logins: await count("SELECT COUNT(*) AS n FROM users WHERE tenant_id = ? AND role = 'driver'") },
    shippers: { shippers: await count('SELECT COUNT(*) AS n FROM clients WHERE tenant_id = ?'),
      logins: await count("SELECT COUNT(*) AS n FROM users WHERE tenant_id = ? AND role = 'client'") },
  };
  const stays = {
    drivers: parts.drivers ? 0 : options.drivers.drivers,
    shippers: parts.shippers ? 0 : options.shippers.shippers,
    staff_users: await count("SELECT COUNT(*) AS n FROM users WHERE tenant_id = ? AND role NOT IN ('driver', 'client')"),
    zones: await count('SELECT COUNT(*) AS n FROM zones WHERE tenant_id = ?'),
    hubs: await count('SELECT COUNT(*) AS n FROM warehouses WHERE tenant_id = ?'),
    price_rules: await count(`SELECT COUNT(*) AS n FROM pricing_rules WHERE tenant_id = ?${parts.shippers ? ' AND client_id IS NULL' : ''}`),
    integrations: await count('SELECT COUNT(*) AS n FROM store_integrations WHERE tenant_id = ?'),
  };
  return {
    company: { id: Number(t.id), name: t.name },
    remove: partsList(parts),
    counts: { orders: k.orders.length, drivers: k.drivers.length, shippers: k.clients.length, logins: k.users.length, invoices: k.invoices.length },
    options, goes, stays, rows: goes.reduce((a, g) => a + g.rows, 0),
  };
}

/* ── The backup: SQL a restore runs as it is ── */
// Every value as MySQL wrote it (dates as text, never moved by a time zone; JSON as text); binary as bytes
const asText = (field, next) => {
  if (['BLOB', 'TINY_BLOB', 'MEDIUM_BLOB', 'LONG_BLOB', 'GEOMETRY'].includes(field.type) && field.charsetNr === 63) return field.buffer();
  if (['BLOB', 'TINY_BLOB', 'MEDIUM_BLOB', 'LONG_BLOB', 'VAR_STRING', 'STRING', 'VARCHAR', 'JSON', 'DATETIME', 'TIMESTAMP', 'DATE', 'TIME',
    'NEWDECIMAL', 'DECIMAL', 'ENUM', 'SET', 'YEAR', 'LONGLONG', 'LONG', 'INT24', 'SHORT', 'TINY', 'FLOAT', 'DOUBLE', 'BIT'].includes(field.type)) {
    if (field.type === 'BIT') return field.buffer();
    // MySQL sends JSON with the binary character set, so a plain string() reads it byte by byte and garbles Arabic or any
    // text beyond English in the backup (Nov 23 2026). JSON is always utf8mb4.
    if (field.type === 'JSON') return field.string('utf8');
    return field.string();
  }
  return next();
};
/** Writes the rows as SQL to out (a gzip stream), a page at a time when the table has an id; returns how many */
async function rowsAsSql(conn, out, table, w, { upsert = false, paged = true } = {}) {
  let n = 0;
  let last = null;
  for (;;) {
    const page = paged ? ` AND id > ? ORDER BY id LIMIT 5000` : '';
    const [rows, fields] = await conn.query({ sql: `SELECT * FROM \`${table}\` WHERE (${w.sql})${page}`, typeCast: asText },
      paged ? [...w.args, last == null ? -1 : last] : w.args);
    if (!rows.length) break;
    const cols = fields.map((f) => `\`${f.name}\``).join(', ');
    for (let i = 0; i < rows.length; i += 200) {
      const values = rows.slice(i, i + 200).map((r) => `(${fields.map((f) => mysql.escape(r[f.name])).join(', ')})`).join(',\n');
      // A row that stays (changed by the reset) is written back over itself, never deleted and made again
      const tail = upsert ? ` ON DUPLICATE KEY UPDATE ${fields.map((f) => `\`${f.name}\` = VALUES(\`${f.name}\`)`).join(', ')}` : '';
      if (!out.write(`INSERT INTO \`${table}\` (${cols}) VALUES\n${values}${tail};\n`)) await new Promise((r) => out.once('drain', r));
    }
    n += rows.length;
    if (!paged || rows.length < 5000) break;
    last = Number(rows[rows.length - 1].id);
  }
  return n;
}

/** Does it: backup, then everything in one transaction. admin: { id, name } of the super admin */
export async function resetCompany({ tenantId, confirm, admin = {}, remove }) {
  const parts = partsOf(remove);
  const [t] = await query('SELECT id, name FROM tenants WHERE id = ?', [tenantId]);
  if (!t) throw new ResetError(404, 'NOT_FOUND', 'Company not found');
  if (!confirm || companyNameKey(confirm) !== companyNameKey(t.name)) {
    throw new ResetError(400, 'CONFIRM_NAME', `Type the company name (${t.name}) to start it fresh`);
  }
  const dir = backupDir();
  try { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); } catch (e) { throw new ResetError(500, 'NO_BACKUP', `The backup folder can't be made (${e.code}), so nothing was removed`); }
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '').replace('T', '-');
  const file = path.join(dir, `company-${t.id}-${stamp}.sql.gz`);
  const now = Math.floor(Date.now() / 1000);

  const conn = await pool.getConnection();
  const done = [];
  try {
    await conn.query('SET SESSION group_concat_max_len = 1048576');
    await conn.beginTransaction();
    const run = runOf(conn);
    // The company's rows are read and locked by this transaction from here
    await run('SELECT id FROM tenants WHERE id = ? FOR UPDATE', [tenantId]);
    const shape = await shapeOf(run);
    const k = await keysOf(run, tenantId, parts);
    const steps = stepsOf(shape, k);

    // 1. The backup, written and closed before anything goes
    const gz = zlib.createGzip();
    const outFile = fs.createWriteStream(file, { mode: 0o600 });
    gz.pipe(outFile);
    const closed = new Promise((resolve, reject) => { outFile.on('finish', resolve); outFile.on('error', reject); gz.on('error', reject); });
    gz.write(`-- Traseallo: ${t.name} (company ${t.id}) before it started fresh, ${new Date().toISOString()} by ${admin.name || 'super admin'}; removed: ${partsList(parts).join(', ')}\n`);
    gz.write('-- Restore: zcat this file | mysql <database>   (puts back every row removed or changed)\nSET FOREIGN_KEY_CHECKS = 0;\nSET NAMES utf8mb4;\n');
    let backedUp = 0;
    for (const s of steps) {
      gz.write(`-- ${s.table}\n`);
      backedUp += await rowsAsSql(conn, gz, s.table, s.w, { paged: s.paged });
    }
    // Rows that stay but change: the wallet, the number floors, the accounting connections and their links
    const kept = [];
    if (shape.get('wallets')) kept.push(['wallets', { sql: 'tenant_id = ?', args: [tenantId] }]);
    kept.push(['settings', { sql: 'tenant_id = ? AND `key` = ?', args: [tenantId, NUMBER_FLOORS_KEY] }]);
    const books = shape.get('store_integrations')
      ? await run(`SELECT id, provider, config FROM store_integrations WHERE tenant_id = ? AND provider IN (?)`, [tenantId, BOOKS]) : [];
    if (shape.get('store_integrations')) kept.push(['store_integrations', { sql: 'tenant_id = ?', args: [tenantId] }]);
    if (books.length && shape.get('books_links')) kept.push(['books_links', { sql: 'integration_id IN (?)', args: [books.map((b) => b.id)] }]);
    // The empty cash start a sync sends after the reset has the same key as the old one: a restore takes it out first
    if (books.length && shape.get('books_links')) {
      const [mx] = await run('SELECT COALESCE(MAX(id), 0) AS m FROM books_links');
      gz.write(`DELETE FROM \`books_links\` WHERE integration_id IN (${books.map((b) => Number(b.id)).join(', ')}) AND kind = 'cash_start' AND id > ${Number(mx?.m) || 0};\n`);
    }
    for (const [table, w] of kept) {
      gz.write(`-- ${table} as it was\n`);
      await rowsAsSql(conn, gz, table, w, { upsert: true, paged: shape.get(table)?.has('id') });
    }
    if (!(await run('SELECT 1 AS x FROM settings WHERE tenant_id = ? AND `key` = ?', [tenantId, NUMBER_FLOORS_KEY])).length) {
      gz.write(`DELETE FROM \`settings\` WHERE tenant_id = ${Number(tenantId)} AND \`key\` = '${NUMBER_FLOORS_KEY}';\n`);
    }
    gz.write('SET FOREIGN_KEY_CHECKS = 1;\n-- end\n');
    gz.end();
    await closed;
    if (!(fs.statSync(file).size > 0)) throw new ResetError(500, 'NO_BACKUP', 'The backup file is empty, so nothing was removed');

    // 2. Invoice numbers go on after the old ones (kept before the invoices go)
    const floors = await numberFloorsNow(tenantId, conn);
    await run(
      'INSERT INTO settings (tenant_id, `key`, `value`) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE `value` = VALUES(`value`)',
      [tenantId, NUMBER_FLOORS_KEY, JSON.stringify(floors)]);

    // 3. Everything that goes, children first
    for (const s of steps) {
      const [r] = await conn.query(`DELETE FROM \`${s.table}\` WHERE ${s.w.sql}`, s.w.args);
      if (r.affectedRows) done.push({ table: s.table, label: s.label, rows: r.affectedRows });
    }
    // The company's wallet: nothing in it any more
    const wc = shape.get('wallets');
    if (wc) {
      const sets = ['balance', 'cod_pending', 'held_balance'].filter((c) => wc.has(c)).map((c) => `${c} = 0`);
      if (wc.has('last_transaction_at')) sets.push('last_transaction_at = NULL');
      if (sets.length) await run(`UPDATE wallets SET ${sets.join(', ')} WHERE tenant_id = ?`, [tenantId]);
    }

    // A store connected for one shipper (its orders go to that shipper): paused, since that shipper is gone; the company
    // connects it to the new shipper and turns it on again
    let storesPaused = [];
    if (shape.get('store_integrations')?.has('client_id') && k.clients.length) {
      storesPaused = await run(`SELECT id, provider, name FROM store_integrations WHERE tenant_id = ? AND client_id IN (?) AND state = 'active'`, [tenantId, k.clients]);
      if (storesPaused.length) await run("UPDATE store_integrations SET state = 'paused' WHERE id IN (?)", [storesPaused.map((x) => x.id)]);
    }

    // 4. The accounting connections start again from now: links set aside, the cash start taken again (empty)
    let linksAside = 0;
    for (const b of books) {
      if (shape.get('books_links')) {
        const [r] = await conn.query(
          `UPDATE books_links SET kind = LEFT(CONCAT('x_', kind), 20), local_id = LEFT(CONCAT(local_id, '#', ?), 40), state = 'gone',
             error = ?, updated_at = NOW()
           WHERE integration_id = ? AND ${parts.shippers ? "NOT (kind = 'contact' AND local_id = 'senders')" : "kind <> 'contact'"} AND kind NOT LIKE 'x\\_%'`,
          [String(now), `Set aside when the company started fresh (${new Date(now * 1000).toISOString().slice(0, 10)})`, b.id]);
        linksAside += r.affectedRows || 0;
      }
      let cfg = {};
      try { cfg = typeof b.config === 'string' ? JSON.parse(b.config) : (b.config || {}); } catch { cfg = {}; }
      if (cfg.cod_on || cfg.cod_opening) {
        cfg.cod_opening = { at: now, drivers: [], advances: [], hubs: [], started: false, max: { earning: 0, expense: 0, adjustment: 0 },
          received_unpaid: 0, owed: 0, zb2: { payable: 0, cash: 0, closings: 0 }, fresh_start: true };
      }
      delete cfg.pay_opening;
      if (parts.drivers) cfg.driver_accounts = {}; // kept drivers keep their cash accounts
      cfg.fresh_start_at = now;
      await run('UPDATE store_integrations SET config = ? WHERE id = ?', [JSON.stringify(cfg), b.id]);
      await run(
        `INSERT INTO store_integration_events (integration_id, tenant_id, kind, ok, message) VALUES (?, ?, 'company_reset', 1, ?)`,
        [b.id, tenantId, 'The company started fresh in Traseallo: only what happens from now on goes to the app. Nothing was deleted in the app.']).catch(() => {});
    }
    await conn.commit();
    const out = { company: { id: Number(t.id), name: t.name }, remove: partsList(parts), removed: done, rows: done.reduce((a, d) => a + d.rows, 0), backup: file, backed_up: backedUp,
      links_set_aside: linksAside, number_floors: floors, at: now,
      stores_paused: storesPaused.map((x) => ({ id: Number(x.id), provider: x.provider, name: x.name })) };
    return out;
  } catch (e) {
    await conn.rollback().catch(() => {});
    // Nothing was removed: the backup of a reset that did not happen is not kept
    try { if (fs.existsSync(file)) fs.renameSync(file, `${file}.not-used`); } catch { /* left as it is */ }
    if (e instanceof ResetError) throw e;
    if (e.code === 'ER_ROW_IS_REFERENCED_2' || e.code === 'ER_ROW_IS_REFERENCED') {
      throw new ResetError(409, 'STILL_LINKED', `Nothing was removed: a table still points at these rows (${String(e.sqlMessage || e.message).slice(0, 200)})`);
    }
    throw e;
  } finally {
    conn.release();
  }
}
