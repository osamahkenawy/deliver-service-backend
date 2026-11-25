/**
 * The company cash box (release 1.6d, COURIER-CLIENT-GAP C7, decisions D82 to D84; Figma K1 319:2092).
 *
 * What should be in the office's cash right now, and every move in and out since the box was started.
 * - One box per company (D82); a box per warehouse comes with hub cash (C3, release 2.1).
 * - Started once by counting the cash in the office (the opening count). Moves before that aren't in it.
 * - Cash only (D83). Read from where it is already recorded, from the start on:
 *     in:  drivers' hand ins (COD reconciliation's settle, cod_settlements, not the ones made by a driver closing);
 *          driver closings paid in cash (driver_settlements.amount_received: + the driver paid, − the company paid);
 *     out: merchants paid in cash (merchant_payouts.method = 'cash');
 *          senders paid back in cash at a hub (sender_paybacks.method = 'cash', release 2.1s-b);
 *          advances given to drivers in cash (driver_adjustments kind 'advance', method 'cash', release 2.1f-b, D114),
 *          from the day that release went live (app_migrations '2026-11-12-advance-cash'; older ones are in closed days).
 *   Kept here (cash_box_entries): the opening count, expenses (D84: fuel, rent, salaries, repairs, other, with an
 *   amount, a note and a receipt photo) and bank deposits (with the bank, slip number and slip photo).
 * - Bank transfers never touch the box. Admins record expenses and deposits; a wrong one is undone (kept, marked).
 *
 * Hub cash (release 2.1c, HUBCASH.md D91 to D98, approved Nov 11 2026): each active hub holds its own cash; a company
 * with no hub has one place, "Main office" (hub 0). Every move knows its hub: warehouse_id on cash_box_entries,
 * cod_settlements, driver_settlements, merchant_payouts and sender_paybacks; a fee paid at the counter belongs to the
 * hub the sender brings the parcel to (orders.pickup_warehouse_id). A move with no hub, or a hub no longer active,
 * belongs to the main hub (settings cash_main_hub_id, else the oldest active hub): so the box that was live before
 * stays whole as the main hub's cash (D92). Closing a day (lib/hub-cash.js) adds a 'difference' entry (signed) and a
 * deposit, both tied to the closing (closing_id).
 */
import { query, execute } from './database.js';
import { localDate, localMidnight, dayKey, zoneOr } from './report-period.js';

const round2 = (v) => Math.round((parseFloat(v) || 0) * 100) / 100;
export const EXPENSE_CATEGORIES = ['fuel', 'rent', 'salaries', 'repairs', 'other'];
export const PERIODS = ['today', '7d', '30d', 'all', 'range'];
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_AMOUNT = 10000000;
const MAX_ROWS = 500;

export class CashBoxError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

let ready = null;
export function ensureCashBoxSchema() {
  if (!ready) {
    ready = (async () => { await execute(`CREATE TABLE IF NOT EXISTS cash_box_entries (
      id          INT AUTO_INCREMENT PRIMARY KEY,
      tenant_id   INT NOT NULL,
      kind        VARCHAR(16) NOT NULL,
      amount      DECIMAL(12,2) NOT NULL DEFAULT 0,
      category    VARCHAR(20) NULL,
      bank        VARCHAR(100) NULL,
      reference   VARCHAR(100) NULL,
      note        VARCHAR(255) NULL,
      photo_url   VARCHAR(500) NULL,
      created_by  INT NULL,
      created_at  TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      voided_at   TIMESTAMP NULL DEFAULT NULL,
      voided_by   INT NULL,
      INDEX idx_cbe_tenant (tenant_id, created_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
    await ensureHubColumns();
    })().catch((e) => { ready = null; throw e; });
  }
  return ready;
}

/* ── Hub cash (release 2.1c): the hub of every cash move ── */
const HUB_TABLES = ['cash_box_entries', 'cod_settlements', 'driver_settlements', 'merchant_payouts', 'sender_paybacks', 'driver_adjustments'];
const hubReady = new Set();
/** warehouse_id on every table a cash move lives in (and closing_id on the box's own entries); tables made later get it on a later call */
export async function ensureHubColumns() {
  for (const table of HUB_TABLES) {
    if (hubReady.has(table)) continue;
    if (!(await tableExists(table))) continue;
    await execute(`ALTER TABLE ${table} ADD COLUMN warehouse_id INT NULL DEFAULT NULL`).catch((e) => { if (e.code !== 'ER_DUP_FIELDNAME') throw e; });
    if (table === 'cash_box_entries') {
      await execute('ALTER TABLE cash_box_entries ADD COLUMN closing_id INT NULL DEFAULT NULL').catch((e) => { if (e.code !== 'ER_DUP_FIELDNAME') throw e; });
    }
    hubReady.add(table);
  }
}

/**
 * The places that hold cash (D91): the active hubs, oldest first, and the main one (D92). No hub: one place, id 0
 * ("Main office"). hubOf(warehouseId) is where a move's cash is.
 */
export async function hubContext(tenantId) {
  const hubs = await query('SELECT id, name FROM warehouses WHERE tenant_id = ? AND is_active = 1 AND is_hub = 1 ORDER BY id', [tenantId]).catch(() => []);
  const ids = new Set(hubs.map(h => Number(h.id)));
  const [m] = await query("SELECT `value` FROM settings WHERE tenant_id = ? AND `key` = 'cash_main_hub_id'", [tenantId]);
  const chosen = Number(m?.value);
  const mainId = !hubs.length ? 0 : ids.has(chosen) ? chosen : Number(hubs[0].id);
  return {
    hubs: hubs.length ? hubs.map(h => ({ id: Number(h.id), name: h.name, main: Number(h.id) === mainId })) : [{ id: 0, name: null, main: true }],
    mainId, ids,
    hubOf: (wh) => (ids.has(Number(wh)) ? Number(wh) : mainId),
    several: hubs.length > 1,
  };
}

/** The hub a new move goes to: one of the company's active hubs, else the main one (null when it has no hub) */
export async function hubForNewMove(tenantId, warehouseId) {
  const ctx = await hubContext(tenantId);
  if (!ctx.mainId) return null;
  return ctx.ids.has(Number(warehouseId)) ? Number(warehouseId) : ctx.mainId;
}

/**
 * Moves that name no hub (from before hub cash, D92) are pinned to the main hub when a day is first closed, so a
 * later change of the main hub never moves cash out of days already closed. Returns how many were pinned.
 */
export async function pinMovesToMainHub(tenantId) {
  await ensureHubColumns();
  const ctx = await hubContext(tenantId);
  if (!ctx.mainId) return 0;
  let n = 0;
  for (const table of hubReady) {
    const r = await execute(`UPDATE ${table} SET warehouse_id = ? WHERE tenant_id = ? AND warehouse_id IS NULL`, [ctx.mainId, tenantId]);
    n += r.affectedRows || 0;
  }
  return n;
}

/** Puts a move recorded elsewhere (a hand in, a payout, a pay back, a driver closing) in its hub */
export async function setMoveHub(tenantId, table, id, warehouseId) {
  if (!HUB_TABLES.includes(table) || !id) return null;
  await ensureHubColumns();
  const hub = await hubForNewMove(tenantId, warehouseId);
  if (hub == null) return null;
  await execute(`UPDATE ${table} SET warehouse_id = ? WHERE id = ? AND tenant_id = ?`, [hub, id, tenantId]);
  return hub;
}

const tableExists = async (name) => (await query('SHOW TABLES LIKE ?', [name])).length > 0;

function amountOf(v, what = 'The amount') {
  const n = Number(String(v ?? '').replace(',', '.').trim());
  if (!Number.isFinite(n) || n <= 0) throw new CashBoxError(400, 'BAD_AMOUNT', `${what} must be more than 0`);
  if (n > MAX_AMOUNT) throw new CashBoxError(400, 'BAD_AMOUNT', `${what} is too large`);
  return round2(n);
}
const text = (v, max) => String(v ?? '').trim().replace(/\s+/g, ' ').slice(0, max) || null;
const photo = (v) => {
  const s = String(v ?? '').trim();
  return /^\/uploads\/receipts\/[A-Za-z0-9._-]+$/.test(s) ? s : null; // only our own uploads
};

async function companyOf(tenantId) {
  const [t] = await query('SELECT currency, timezone FROM tenants WHERE id = ?', [tenantId]);
  return { currency: t?.currency || '', tz: zoneOr(t?.timezone) };
}

async function openingOf(tenantId) {
  const [o] = await query(
    `SELECT e.id, e.amount, e.note, UNIX_TIMESTAMP(e.created_at) AS ts, u.full_name AS by_name
     FROM cash_box_entries e LEFT JOIN users u ON u.id = e.created_by
     WHERE e.tenant_id = ? AND e.kind = 'opening' AND e.voided_at IS NULL ORDER BY e.id LIMIT 1`, [tenantId]);
  return o || null;
}

/** Start of a period in epoch seconds (company calendar), or null for since the start */
function periodStart(period, tz, nowMs) {
  if (period === 'all') return null;
  const today = localDate(tz, nowMs);
  const back = period === 'today' ? 0 : period === '30d' ? 29 : 6;
  return Math.floor(localMidnight(tz, today.y, today.m, today.d - back) / 1000);
}

/** Every move since the box started, oldest first: { key, kind, ts, in, out, title parts, by, ... } */
async function moves(tenantId, startTs) {
  const rows = [];
  const own = await query(
    `SELECT e.*, UNIX_TIMESTAMP(e.created_at) AS ts, u.full_name AS by_name
     FROM cash_box_entries e LEFT JOIN users u ON u.id = e.created_by
     WHERE e.tenant_id = ? AND e.voided_at IS NULL`, [tenantId]);
  for (const e of own) {
    const amount = round2(e.amount);
    // the opening count and a closing found more cash come in; a closing's difference short (negative) goes out
    const comesIn = e.kind === 'opening' || (e.kind === 'difference' && amount > 0);
    rows.push({
      key: `e${e.id}`, id: e.id, kind: e.kind, ts: Number(e.ts), by: e.by_name || null, wh: e.warehouse_id ?? null, closing_id: e.closing_id ?? null,
      in: comesIn ? Math.abs(amount) : 0, out: comesIn ? 0 : Math.abs(amount),
      category: e.category || null, bank: e.bank || null, reference: e.reference || null, note: e.note || null, photo_url: e.photo_url || null,
      can_undo: !['opening', 'difference'].includes(e.kind) && !e.closing_id,
    });
  }
  if (await tableExists('cod_settlements')) {
    const closingIds = (await tableExists('driver_settlements')) ? 'AND NOT EXISTS (SELECT 1 FROM driver_settlements ds WHERE ds.tenant_id = s.tenant_id AND ds.cod_settlement_id = s.id)' : '';
    const hand = await query(
      `SELECT s.id, s.driver_id, s.amount, s.order_ids, s.warehouse_id, UNIX_TIMESTAMP(s.settled_at) AS ts, d.full_name AS driver, u.full_name AS by_name
       FROM cod_settlements s LEFT JOIN drivers d ON d.id = s.driver_id LEFT JOIN users u ON u.id = s.settled_by
       WHERE s.tenant_id = ? AND s.status IN ('completed', 'approved') AND UNIX_TIMESTAMP(s.settled_at) >= ? ${closingIds}`,
      [tenantId, startTs]).catch(() => []);
    for (const s of hand) {
      let n = 0;
      try { const ids = Array.isArray(s.order_ids) ? s.order_ids : JSON.parse(s.order_ids || '[]'); n = Array.isArray(ids) ? ids.length : 0; } catch { n = 0; }
      const amount = round2(s.amount);
      if (amount <= 0) continue;
      rows.push({ key: `s${s.id}`, id: s.id, kind: 'driver', ts: Number(s.ts), in: amount, out: 0, driver: s.driver || null, driver_id: s.driver_id ?? null, orders: n, wh: s.warehouse_id ?? null,
        reference: `CODSET-${s.id}`, by: s.by_name || null });
    }
  }
  if (await tableExists('driver_settlements')) {
    const closings = await query(
      `SELECT s.id, s.driver_id, s.amount_received, s.warehouse_id, UNIX_TIMESTAMP(s.created_at) AS ts, d.full_name AS driver, u.full_name AS by_name
       FROM driver_settlements s LEFT JOIN drivers d ON d.id = s.driver_id LEFT JOIN users u ON u.id = s.created_by
       WHERE s.tenant_id = ? AND s.status = 'closed' AND (s.method IS NULL OR s.method = 'cash') AND s.amount_received <> 0
         AND UNIX_TIMESTAMP(s.created_at) >= ?`, [tenantId, startTs]).catch(() => []);
    for (const s of closings) {
      const amount = round2(s.amount_received);
      rows.push({ key: `d${s.id}`, id: s.id, kind: 'closing', ts: Number(s.ts), in: amount > 0 ? amount : 0, out: amount < 0 ? -amount : 0, wh: s.warehouse_id ?? null,
        driver: s.driver || null, driver_id: s.driver_id ?? null, reference: `DS-${s.id}`, by: s.by_name || null });
    }
  }
  if (await tableExists('merchant_payouts')) {
    const paid = await query(
      `SELECT p.id, p.amount, p.warehouse_id, UNIX_TIMESTAMP(p.created_at) AS ts, COALESCE(NULLIF(c.company_name, ''), c.full_name) AS merchant, u.full_name AS by_name
       FROM merchant_payouts p LEFT JOIN clients c ON c.id = p.client_id LEFT JOIN users u ON u.id = p.created_by
       WHERE p.tenant_id = ? AND p.method = 'cash' AND p.amount > 0 AND UNIX_TIMESTAMP(p.created_at) >= ?
         AND p.voided_at IS NULL`, [tenantId, startTs]).catch(() => []); // an undone payout never left the box (Nov 22 2026)
    for (const p of paid) {
      rows.push({ key: `p${p.id}`, id: p.id, kind: 'merchant', ts: Number(p.ts), in: 0, out: round2(p.amount), merchant: p.merchant || null, wh: p.warehouse_id ?? null,
        reference: `MPAY-${p.id}`, by: p.by_name || null });
    }
  }
  // Senders paid back in cash at a hub (release 2.1s-b, D88): cash out of the box
  if (await tableExists('sender_paybacks')) {
    const back = await query(
      `SELECT p.id, p.amount, p.sender_name, p.warehouse_id, UNIX_TIMESTAMP(p.created_at) AS ts, u.full_name AS by_name
       FROM sender_paybacks p LEFT JOIN users u ON u.id = p.created_by
       WHERE p.tenant_id = ? AND p.method = 'cash' AND p.amount > 0 AND UNIX_TIMESTAMP(p.created_at) >= ?`, [tenantId, startTs]).catch(() => []);
    for (const p of back) {
      rows.push({ key: `b${p.id}`, id: p.id, kind: 'sender', ts: Number(p.ts), in: 0, out: round2(p.amount), sender: p.sender_name || null, wh: p.warehouse_id ?? null,
        reference: `SPAY-${p.id}`, by: p.by_name || null });
    }
  }
  // Cash advances to drivers (release 2.1f-b, D114): cash out of the box, from the day that release went live
  if (await tableExists('driver_adjustments')) {
    const adv = await query(
      `SELECT a.id, a.driver_id, a.amount, a.warehouse_id, UNIX_TIMESTAMP(a.created_at) AS ts, a.notes, d.full_name AS driver, u.full_name AS by_name
       FROM driver_adjustments a LEFT JOIN drivers d ON d.id = a.driver_id LEFT JOIN users u ON u.id = a.created_by
       WHERE a.tenant_id = ? AND a.kind = 'advance' AND a.method = 'cash' AND a.voided_at IS NULL AND a.amount > 0
         AND a.created_at >= (SELECT ran_at FROM app_migrations WHERE name = '2026-11-12-advance-cash')
         AND UNIX_TIMESTAMP(a.created_at) >= ?`, [tenantId, startTs]).catch(() => []); // before that release: none
    for (const a of adv) {
      rows.push({ key: `a${a.id}`, id: a.id, kind: 'advance', ts: Number(a.ts), in: 0, out: round2(a.amount), driver: a.driver || null, driver_id: a.driver_id ?? null, wh: a.warehouse_id ?? null,
        reference: `DADV-${a.id}`, note: a.notes || null, by: a.by_name || null });
    }
  }
  // Delivery fees senders paid at the counter (release 2.1s-a, D87): cash into the box when the order was made
  const fees = await query(
    `SELECT o.id, o.order_number, o.sender_name, o.fee_paid_amount, o.pickup_warehouse_id, UNIX_TIMESTAMP(o.fee_paid_at) AS ts
     FROM orders o WHERE o.tenant_id = ? AND o.fee_paid_via = 'counter' AND o.fee_paid_amount > 0 AND UNIX_TIMESTAMP(o.fee_paid_at) >= ?`,
    [tenantId, startTs]).catch(() => []); // before the senders columns exist: none
  for (const f of fees) {
    rows.push({ key: `f${f.id}`, kind: 'fee', ts: Number(f.ts), in: round2(f.fee_paid_amount), out: 0, sender: f.sender_name || null, wh: f.pickup_warehouse_id ?? null,
      reference: f.order_number, order_id: f.id, by: null });
  }
  // Oldest first; the opening count before anything at the same second
  const order = { opening: 0 };
  rows.sort((a, b) => a.ts - b.ts || (order[a.kind] ?? 1) - (order[b.kind] ?? 1) || a.key.localeCompare(b.key));
  return rows;
}

/** Every move since the box started, each with its hub (D91 to D93), oldest first */
export async function hubMoves(tenantId, ctx = null) {
  await ensureCashBoxSchema();
  const opening = await openingOf(tenantId);
  if (!opening) return { opening: null, rows: [], ctx: ctx || await hubContext(tenantId) };
  const c = ctx || await hubContext(tenantId);
  const rows = await moves(tenantId, Number(opening.ts));
  for (const r of rows) r.hub = c.hubOf(r.wh);
  return { opening, rows, ctx: c };
}
/**
 * Every move since a moment, each with its hub, whether the box was started or not (Zoho Books ZB2c,
 * lib/integrations/books-sync.js mirrors them into each hub's account). Read only.
 */
export async function hubMovesSince(tenantId, startTs) {
  await ensureCashBoxSchema();
  const ctx = await hubContext(tenantId);
  const rows = await moves(tenantId, Number(startTs) || 0);
  for (const r of rows) r.hub = ctx.hubOf(r.wh);
  return { rows, ctx };
}
const withBalances = (rows) => { let b = 0; for (const r of rows) { b = round2(b + r.in - r.out); r.balance = b; } return rows; };

/** A chosen period (range): from 00:00 of `from` to the end of `to`, company days, in epoch seconds */
const realDay = (s) => DAY_RE.test(String(s || '')) && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s; // not 2026-13-01 or 02-30
function rangeBounds(tz, from, to) {
  let ok = false;
  try { ok = realDay(from) && realDay(to) && from <= to; } catch { ok = false; }
  if (!ok) {
    throw new CashBoxError(400, 'BAD_RANGE', 'Choose a start day on or before the end day');
  }
  const [fy, fm, fd] = from.split('-').map(Number);
  const [ty, tm, td] = to.split('-').map(Number);
  return { start: Math.floor(localMidnight(tz, fy, fm - 1, fd) / 1000), end: Math.floor(localMidnight(tz, ty, tm - 1, td + 1) / 1000) };
}

/**
 * The cash box for a period (today, 7d, 30d, all, or range with from/to days): what is in it now, the period's totals
 * and its moves newest first with the balance after each. Not started: { started: false }.
 * Hub statement (Velora, Nov 18 2026): every period also says the balance at its start (opening_balance) and at its end
 * (closing_balance); a range ends at the end of its last day. maxRows null = every move (the statement PDF).
 */
export async function cashBox(tenantId, { period = '7d', nowMs = Date.now(), hub = null, from: fromDay = null, to: toDay = null, maxRows = MAX_ROWS } = {}) {
  await ensureCashBoxSchema();
  const company = await companyOf(tenantId);
  const p = PERIODS.includes(period) ? period : '7d';
  const range = p === 'range' ? rangeBounds(company.tz, fromDay, toDay) : null;
  const { opening, rows: everything, ctx } = await hubMoves(tenantId);
  // One hub's box (release 2.1c, D98): its own moves and balance; none asked = the company's whole cash
  const one = hub == null || hub === '' ? null : ctx.hubs.find(h => h.id === Number(hub)) || null;
  if (hub != null && hub !== '' && !one) throw new CashBoxError(404, 'NO_HUB', 'That hub holds no cash');
  const hubInfo = { hub: one ? { id: one.id, name: one.name, main: one.main } : null, hubs: ctx.hubs, several_hubs: ctx.several };
  if (!opening) return { started: false, currency: company.currency, timezone: company.tz, period: p, ...hubInfo };
  const all = withBalances(one ? everything.filter(r => r.hub === one.id) : everything);
  // An expense or deposit inside a closed day's count can't be undone any more (what came after a closing still can)
  const inClosed = await closedCounts(tenantId, company.tz);
  for (const r of all) if (r.can_undo && inClosed(r.hub, r.ts)) r.can_undo = false;
  const from = range ? range.start : periodStart(p, company.tz, nowMs);
  const end = range ? range.end : null;
  const inPeriod = all.filter(r => (from == null || r.ts >= from) && (end == null || r.ts < end));
  const before = from == null ? [] : all.filter(r => r.ts < from);
  const upToEnd = end == null ? all : all.filter(r => r.ts < end);
  const sum = (xs, f) => round2(xs.reduce((s, r) => s + f(r), 0));
  const totals = {
    in_from_drivers: sum(inPeriod.filter(r => r.kind === 'driver' || r.kind === 'closing'), r => r.in),
    out: sum(inPeriod, r => r.out),
    expenses: sum(inPeriod.filter(r => r.kind === 'expense'), r => r.out),
    deposits: sum(inPeriod.filter(r => r.kind === 'deposit'), r => r.out),
    to_merchants: sum(inPeriod.filter(r => r.kind === 'merchant'), r => r.out),
    to_senders: sum(inPeriod.filter(r => r.kind === 'sender'), r => r.out),
    to_drivers: sum(inPeriod.filter(r => r.kind === 'closing' || r.kind === 'advance'), r => r.out),
    differences: sum(inPeriod.filter(r => r.kind === 'difference'), r => r.in - r.out),
  };
  const hubName = (id) => ctx.hubs.find(h => h.id === id)?.name || null;
  totals.in = sum(inPeriod, r => r.in);
  const newestFirst = inPeriod.slice().reverse();
  const out = (maxRows == null ? newestFirst : newestFirst.slice(0, maxRows)).map(({ ts, wh, ...r }) => ({ ...r, hub_name: hubName(r.hub), at: new Date(ts * 1000).toISOString() }));
  return {
    ...hubInfo,
    started: true,
    started_at: new Date(Number(opening.ts) * 1000).toISOString(),
    opening: round2(opening.amount),
    currency: company.currency,
    timezone: company.tz,
    period: p,
    from: from == null ? null : new Date(from * 1000).toISOString(),
    to: end == null ? null : new Date(end * 1000).toISOString(),
    from_day: range ? fromDay : null,
    to_day: range ? toDay : null,
    balance: all.length ? all[all.length - 1].balance : 0,
    opening_balance: before.length ? before[before.length - 1].balance : 0,
    closing_balance: upToEnd.length ? upToEnd[upToEnd.length - 1].balance : 0,
    totals,
    rows: out,
    more: maxRows != null && inPeriod.length > maxRows,
    // The first day an expense can still be dated (owner, Nov 21 2026): the day after this hub's newest closing, or
    // the day the box started. Earlier days are closed and final, so the screen never offers them. Today stays open
    // after its own closing (Velora, Nov 25 2026): an expense then comes out of the safe now, for the next closing.
    ...(await openDayOf(tenantId, one ? one.id : ctx.mainId, company.tz, Number(opening.ts), nowMs)),
    today: dayKey(localDate(company.tz, nowMs)),
  };
}

/**
 * The first day still open for a hub: the day after its newest closing, else the day the box started; never later
 * than today, since cash can still move after today's closing (it goes into the next closing).
 * { open_from, today_closed_at: when today was closed, else null }
 */
async function openDayOf(tenantId, hubKey, tz, openingTs, nowMs = Date.now()) {
  const started = dayKey(localDate(tz, openingTs * 1000));
  const today = dayKey(localDate(tz, nowMs));
  const [last] = await query(
    "SELECT DATE_FORMAT(day, '%Y-%m-%d') AS day, created_at FROM cash_box_closings WHERE tenant_id = ? AND hub_key = ? ORDER BY day DESC LIMIT 1",
    [tenantId, Number(hubKey) || 0]).catch(() => []);
  if (!last) return { open_from: started, today_closed_at: null };
  const [y, m, d] = last.day.split('-').map(Number);
  const next = dayKey(localDate(tz, localMidnight(tz, y, m - 1, d + 1) + 12 * 3600 * 1000));
  const from = next > started ? next : started;
  return { open_from: from > today ? today : from, today_closed_at: last.day === today ? last.created_at : null };
}

/** Starts the box with the cash counted in the office now (once) */
export async function startBox(tenantId, { amount, note }, userId) {
  await ensureCashBoxSchema();
  const raw = String(amount ?? '').trim();
  const n = raw === '' ? 0 : Number(raw.replace(',', '.'));
  if (!Number.isFinite(n) || n < 0 || n > MAX_AMOUNT) throw new CashBoxError(400, 'BAD_AMOUNT', 'Type the cash in the office: a number, 0 or more');
  const r = await execute(
    `INSERT INTO cash_box_entries (tenant_id, kind, amount, note, created_by)
     SELECT ?, 'opening', ?, ?, ? FROM DUAL
     WHERE NOT EXISTS (SELECT 1 FROM cash_box_entries WHERE tenant_id = ? AND kind = 'opening' AND voided_at IS NULL)`,
    [tenantId, round2(n), text(note, 255), userId || null, tenantId]);
  if (!r.affectedRows) throw new CashBoxError(409, 'ALREADY_STARTED', 'The cash box is already started');
  return r.insertId;
}

async function mustBeStarted(tenantId) {
  await ensureCashBoxSchema();
  if (!(await openingOf(tenantId))) throw new CashBoxError(409, 'NOT_STARTED', 'Start the cash box first: count the cash in the office');
}

/**
 * The day an expense was paid, when the screen sends one (owner, Nov 21 2026: "the expense date was added for drivers
 * only, we need it in hub cash too"). It lands at noon of that day on the company's calendar, so it counts in that
 * day wherever days are read. A day a hub has already closed is refused: a closed day is final (D94), so an expense
 * that belongs to one is recorded on the first day still open instead. Returns null for "now".
 */
async function spentAt(tenantId, hub, day) {
  const s = String(day ?? '').trim();
  if (!s) return null;
  if (!realDay(s)) throw new CashBoxError(400, 'BAD_DAY', 'Pick a real day for the expense');
  const { tz } = await companyOf(tenantId);
  const today = localDate(tz, Date.now());
  const [y, m, d] = s.split('-').map(Number);
  const ms = localMidnight(tz, y, m - 1, d) + 12 * 3600 * 1000; // noon of that day, company time
  if (ms > localMidnight(tz, today.y, today.m, today.d + 1)) throw new CashBoxError(400, 'FUTURE_DAY', 'The expense day can’t be in the future');
  // Today keeps the time it was recorded; an earlier day sits at noon of itself
  if (s === dayKey(today)) return null;
  const opening = await openingOf(tenantId);
  if (opening && Math.floor(ms / 1000) < Number(opening.ts)) throw new CashBoxError(400, 'BEFORE_START', 'That day is before the cash box was started');
  const [shut] = await query(
    "SELECT DATE_FORMAT(day, '%Y-%m-%d') AS day FROM cash_box_closings WHERE tenant_id = ? AND hub_key = ? AND day >= ? ORDER BY day LIMIT 1",
    [tenantId, Number(hub) || 0, s]).catch(() => []);
  if (shut) throw new CashBoxError(409, 'DAY_CLOSED', `${shut.day} is closed already. Record it on a day that is still open.`);
  return Math.floor(ms / 1000);
}

/** An expense paid from the box (D84), on its own day when one is given */
export async function addExpense(tenantId, body = {}, userId) {
  await mustBeStarted(tenantId);
  const category = EXPENSE_CATEGORIES.includes(body.category) ? body.category : null;
  if (!category) throw new CashBoxError(400, 'BAD_CATEGORY', 'Pick what the expense was for');
  const amount = amountOf(body.amount);
  const hub = await hubForNewMove(tenantId, body.warehouse_id);
  const at = await spentAt(tenantId, hub, body.spent_on);
  const r = await execute(
    `INSERT INTO cash_box_entries (tenant_id, kind, amount, category, note, photo_url, created_by, warehouse_id, created_at)
     VALUES (?, 'expense', ?, ?, ?, ?, ?, ?, ${at == null ? 'NOW()' : 'FROM_UNIXTIME(?)'})`,
    [tenantId, amount, category, text(body.note, 255), photo(body.photo_url), userId || null, hub, ...(at == null ? [] : [at])]);
  return { id: r.insertId, amount, category, hub, spent_on: body.spent_on || null };
}

/** Cash taken to the bank */
export async function addDeposit(tenantId, body = {}, userId) {
  await mustBeStarted(tenantId);
  const amount = amountOf(body.amount);
  const hub = await hubForNewMove(tenantId, body.warehouse_id);
  const r = await execute(
    "INSERT INTO cash_box_entries (tenant_id, kind, amount, bank, reference, note, photo_url, created_by, warehouse_id) VALUES (?, 'deposit', ?, ?, ?, ?, ?, ?, ?)",
    [tenantId, amount, text(body.bank, 100), text(body.reference, 100), text(body.note, 255), photo(body.photo_url), userId || null, hub]);
  return { id: r.insertId, amount, hub };
}

/**
 * Closed counts (D94; Nov 25 2026): whether a hub's move at a moment is inside a closing's count, so it can't be undone
 * any more. It is when a later day of that hub is closed, or its own day was closed after it. What came after a closing
 * is not in it (it goes into the next closing), so it can still be undone.
 */
async function closedCounts(tenantId, tz) {
  const rows = await query("SELECT hub_key, DATE_FORMAT(day, '%Y-%m-%d') AS day, UNIX_TIMESTAMP(created_at) AS at_ts FROM cash_box_closings WHERE tenant_id = ?", [tenantId]).catch(() => []);
  const byHub = new Map();
  for (const c of rows) {
    const k = Number(c.hub_key) || 0;
    if (!byHub.has(k)) byHub.set(k, []);
    byHub.get(k).push({ day: c.day, at: Number(c.at_ts) });
  }
  return (hub, ts) => {
    const list = byHub.get(Number(hub) || 0);
    if (!list) return false;
    const day = dayKey(localDate(tz, Number(ts) * 1000));
    return list.some(c => c.day > day || (c.day === day && Number(ts) <= c.at));
  };
}

/** Undoes an expense or a deposit recorded by mistake: kept, marked undone, out of the box */
export async function undoEntry(tenantId, id, userId) {
  await ensureCashBoxSchema();
  const [e] = await query('SELECT id, kind, amount, category, voided_at, closing_id, warehouse_id, UNIX_TIMESTAMP(created_at) AS ts FROM cash_box_entries WHERE id = ? AND tenant_id = ?', [id, tenantId]);
  if (!e) throw new CashBoxError(404, 'NOT_FOUND', 'Not found');
  if (e.kind === 'opening') throw new CashBoxError(400, 'OPENING', 'The opening count can’t be undone');
  if (e.kind === 'difference' || e.closing_id) throw new CashBoxError(400, 'CLOSED_DAY', 'This belongs to a closed day: put it right on the next day');
  if (e.voided_at) throw new CashBoxError(409, 'ALREADY_UNDONE', 'This was already undone');
  // Inside a closed day's count: the count stays as it was (a closed day is final, D94)
  const { tz } = await companyOf(tenantId);
  const inClosed = await closedCounts(tenantId, tz);
  if (inClosed((await hubContext(tenantId)).hubOf(e.warehouse_id), e.ts)) {
    throw new CashBoxError(400, 'CLOSED_DAY', 'This is in a closed day’s count: put it right on the next day');
  }
  await execute('UPDATE cash_box_entries SET voided_at = NOW(), voided_by = ? WHERE id = ? AND tenant_id = ? AND voided_at IS NULL', [userId || null, id, tenantId]);
  return { id: e.id, kind: e.kind, amount: round2(e.amount), category: e.category || null };
}

const csvCell = (v) => {
  const s = v == null ? '' : String(v);
  // A cell a spreadsheet would run as a formula gets a leading quote (plain numbers such as -50.00 stay numbers)
  const formula = /^[=+\-@]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s);
  return /[",\n\r]/.test(s) || formula ? `"${(formula ? `'${s}` : s).replace(/"/g, '""')}"` : s;
};

/** The period's moves as CSV (labels: the words of the page, sent by the dashboard in its language) */
export function cashBoxCsv(box, labels = {}) {
  const L = (k, f) => (typeof labels[k] === 'string' && labels[k]) || f;
  const head = [L('when', 'When'), L('what', 'What'), L('in', 'In'), L('out', 'Out'), L('balance', 'Balance'), L('by', 'By'), L('reference', 'Reference'), L('note', 'Note')];
  const what = (r) => (r.kind === 'driver' ? `${L('kind.driver', 'Cash from')} ${r.driver || ''}`.trim()
    : r.kind === 'closing' ? `${L('kind.closing', 'Driver closing')} ${r.driver || ''}`.trim()
    : r.kind === 'merchant' ? `${L('kind.merchant', 'Paid in cash')} ${r.merchant || ''}`.trim()
    : r.kind === 'expense' ? `${L('kind.expense', 'Expense')} · ${L(`cat.${r.category}`, r.category || '')}`
    : r.kind === 'deposit' ? `${L('kind.deposit', 'Bank deposit')}${r.bank ? ` · ${r.bank}` : ''}`
    : r.kind === 'fee' ? `${L('kind.fee', 'Delivery fee from')} ${r.sender || ''}`.trim()
    : r.kind === 'sender' ? `${L('kind.sender', 'Paid back to')} ${r.sender || ''}`.trim()
    : r.kind === 'advance' ? `${L('kind.advance', 'Advance to')} ${r.driver || ''}`.trim()
    : r.kind === 'difference' ? `${L('kind.difference', 'Difference at closing')}${r.note ? ` · ${r.note}` : ''}`
    : L('kind.opening', 'Opening count'));
  const lines = box.rows.slice().reverse().map(r => [r.at, what(r), r.in ? r.in.toFixed(2) : '', r.out ? r.out.toFixed(2) : '', r.balance.toFixed(2), r.by || '', r.reference || '', r.note || '']);
  return '\uFEFF' + [head, ...lines].map(l => l.map(csvCell).join(',')).join('\r\n') + '\r\n';
}
