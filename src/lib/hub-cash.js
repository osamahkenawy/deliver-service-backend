/**
 * Cashflow › Hub cash and close the day (release 2.1c, Figma C3 185:452; HUBCASH.md D91 to D98, approved Nov 11 2026).
 *
 * Each place that holds cash (lib/cash-box.js hubContext: the active hubs, or "Main office") has its own moves and
 * balance. Days are on the company's calendar.
 *   hubCash      the hub cards (cash in the safe, the last closing or the day not closed, today's hand ins), the
 *                numbers on top (in your hubs, hubs not closed, banked this week, differences this week) and the
 *                closings of the last 14 days with the days not closed
 *   dayPreview   one hub's day: expected = its cash at the start of the day + cash in − cash out that day (moves a
 *                closing made are not the day's activity), the hand ins by driver, whether it can be closed now
 *   closeDay     Close the day (D94): the count; a difference needs a reason and becomes a 'difference' entry that sets
 *                the hub's cash to the count; then a bank deposit to one of the company's accounts (D97) with the slip
 *                photo, or Keep in safe. Days close oldest first; a closed day is final. Both entries are dated at the
 *                end of the day closed (now when it is today), so every later day still adds up.
 * A day with no cash moves needs no closing (D95). Admins close (D96).
 *
 * Cash after a closing (Velora, Nov 25 2026: a hand in and expenses came after today was closed): a closed day stays as
 * counted (D94). Whatever comes in or goes out after its closing, that same day, is in the safe from then on and goes
 * into the next closing, as the start of that day. The day shows it apart ("after the closing"), the next day says it
 * carries it, and the expense form keeps today open for it (lib/cash-box.js openDayOf).
 */
import pool, { query, execute } from './database.js';
import { ensureCashBoxSchema, hubMoves, hubContext, pinMovesToMainHub, CashBoxError } from './cash-box.js';
import { localDate, localMidnight, dayKey, zoneOr } from './report-period.js';

const round2 = (v) => Math.round((parseFloat(v) || 0) * 100) / 100;
const MAX_AMOUNT = 10000000;
const TABLE_DAYS = 14;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

let ready = null;
export function ensureClosingsSchema() {
  ready ||= (async () => {
    await ensureCashBoxSchema();
    await execute(`CREATE TABLE IF NOT EXISTS cash_box_closings (
      id              INT AUTO_INCREMENT PRIMARY KEY,
      tenant_id       INT NOT NULL,
      hub_key         INT NOT NULL DEFAULT 0,
      day             DATE NOT NULL,
      expected        DECIMAL(12,2) NOT NULL DEFAULT 0,
      counted         DECIMAL(12,2) NOT NULL DEFAULT 0,
      difference      DECIMAL(12,2) NOT NULL DEFAULT 0,
      reason          VARCHAR(255) NULL,
      outcome         VARCHAR(10) NOT NULL,
      deposit_amount  DECIMAL(12,2) NOT NULL DEFAULT 0,
      bank_account_id INT NULL,
      bank            VARCHAR(120) NULL,
      reference       VARCHAR(100) NULL,
      slip_photo_url  VARCHAR(500) NULL,
      created_by      INT NULL,
      created_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uq_closing_day (tenant_id, hub_key, day),
      INDEX idx_closing_tenant (tenant_id, day)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  })().catch((e) => { ready = null; throw e; });
  return ready;
}

async function companyOf(tenantId) {
  const [t] = await query('SELECT currency, timezone FROM tenants WHERE id = ?', [tenantId]);
  return { currency: t?.currency || '', tz: zoneOr(t?.timezone) };
}
const dayOfTs = (tz, ts) => dayKey(localDate(tz, ts * 1000));
const startOf = (tz, day) => { const [y, m, d] = day.split('-').map(Number); return Math.floor(localMidnight(tz, y, m - 1, d) / 1000); };
const nextDay = (day) => { const [y, m, d] = day.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10); };
const addDays = (day, n) => { const [y, m, d] = day.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10); };
/** Monday of the day's week */
const weekStart = (day) => { const [y, m, d] = day.split('-').map(Number); const wd = new Date(Date.UTC(y, m - 1, d)).getUTCDay(); return addDays(day, -((wd + 6) % 7)); };
const last4 = (v) => String(v || '').replace(/\s+/g, '').slice(-4);
export const bankLabel = (b) => (b ? [b.bank_name, last4(b.iban)].filter(Boolean).join(' · ') : null);
const photoUrl = (v) => { const s = String(v ?? '').trim(); return /^\/uploads\/receipts\/[A-Za-z0-9._-]+$/.test(s) ? s : null; };

/**
 * One hub's days: the activity of each day (moves a closing made aside), its cash at the start of each day, its balance
 * now. rows: the hub's moves oldest first (from hubMoves).
 */
function hubDays(tz, rows) {
  const days = new Map(); // day → { ins, outs, n, drivers: Map(name → amount), handovers }
  let balance = 0;
  for (const r of rows) {
    const day = dayOfTs(tz, r.ts);
    if (!days.has(day)) days.set(day, { ins: 0, outs: 0, n: 0, drivers: new Map(), handovers: 0 });
    const d = days.get(day);
    if (!r.closing_id) {
      d.ins = round2(d.ins + r.in); d.outs = round2(d.outs + r.out); d.n += 1;
      if (r.kind === 'driver') { d.handovers += 1; d.drivers.set(r.driver || '', round2((d.drivers.get(r.driver || '') || 0) + r.in)); }
    }
    balance = round2(balance + r.in - r.out);
  }
  /** The hub's cash at the start of a day */
  const before = (day) => {
    let b = 0;
    for (const r of rows) { if (dayOfTs(tz, r.ts) >= day) break; b = round2(b + r.in - r.out); }
    return b;
  };
  return { days, balance, before };
}

/** A list of moves added up: in, out, how many, the hand ins by driver (moves a closing made are left out) */
function sumMoves(list) {
  let ins = 0, outs = 0, n = 0, handovers = 0;
  const drivers = new Map();
  for (const r of list) {
    if (r.closing_id) continue;
    ins = round2(ins + r.in); outs = round2(outs + r.out); n += 1;
    if (r.kind === 'driver') { handovers += 1; drivers.set(r.driver || '', round2((drivers.get(r.driver || '') || 0) + r.in)); }
  }
  return {
    ins, outs, moves: n, handover_count: handovers,
    handovers: [...drivers.entries()].map(([driver, amount]) => ({ driver: driver || null, amount })).sort((a, b) => b.amount - a.amount),
  };
}

/**
 * What a hub's day adds up to: expected, the hand ins by driver, the other moves. until (epoch seconds): only the moves
 * up to that moment (a closed day: what its closing counted), the rest are after the closing.
 */
function dayFigures(tz, rows, day, { until = null } = {}) {
  const { before } = hubDays(tz, rows);
  const start = before(day);
  const s = sumMoves(rows.filter(r => dayOfTs(tz, r.ts) === day && (until == null || r.ts <= until)));
  return { day, opening: start, ins: s.ins, outs: s.outs, expected: round2(start + s.ins - s.outs), moves: s.moves, handovers: s.handovers, handover_count: s.handover_count };
}

/** The moves of a closed day that came after its closing: in the safe from then on, counted by the next closing */
function afterClosing(tz, rows, closing) {
  if (!closing || closing.at_ts == null) return null;
  const s = sumMoves(rows.filter(r => dayOfTs(tz, r.ts) === closing.day && r.ts > Number(closing.at_ts)));
  return s.moves ? { day: closing.day, ins: s.ins, outs: s.outs, net: round2(s.ins - s.outs), moves: s.moves, handovers: s.handovers, handover_count: s.handover_count } : null;
}

async function closingsOf(tenantId) {
  await ensureClosingsSchema();
  return query(
    `SELECT c.id, c.hub_key, DATE_FORMAT(c.day, '%Y-%m-%d') AS day, c.expected, c.counted, c.difference, c.reason, c.outcome, c.deposit_amount,
            c.bank, c.reference, c.slip_photo_url, c.created_at, UNIX_TIMESTAMP(c.created_at) AS at_ts, u.full_name AS by_name
     FROM cash_box_closings c LEFT JOIN users u ON u.id = c.created_by WHERE c.tenant_id = ? ORDER BY c.day, c.id`, [tenantId]);
}

/** The days a hub has to close, oldest first: past days with cash moves and no closing */
function openDays(tz, rows, closedDays, today) {
  const { days } = hubDays(tz, rows);
  return [...days.entries()].filter(([day, d]) => d.n > 0 && day < today && !closedDays.has(day)).map(([day]) => day).sort();
}

/** The Hub cash tab (C3): hub cards, the numbers on top and the closings table */
export async function hubCash(tenantId, { nowMs = Date.now() } = {}) {
  await ensureClosingsSchema();
  const { currency, tz } = await companyOf(tenantId);
  const { opening, rows, ctx } = await hubMoves(tenantId);
  const base = { currency, timezone: tz, several_hubs: ctx.several, main_hub_id: ctx.mainId };
  if (!opening) return { ...base, started: false, hubs: ctx.hubs.map(h => ({ id: h.id, name: h.name, main: h.main })) };
  const today = dayKey(localDate(tz, nowMs));
  const yesterday = addDays(today, -1);
  const week = weekStart(today);
  const closings = await closingsOf(tenantId);
  const hubs = [];
  const table = [];
  for (const h of ctx.hubs) {
    const hr = rows.filter(r => r.hub === h.id);
    const mine = closings.filter(c => Number(c.hub_key) === h.id);
    const closedDays = new Set(mine.map(c => c.day));
    const { days, balance } = hubDays(tz, hr);
    const open = openDays(tz, hr, closedDays, today);
    const last = mine[mine.length - 1] || null;
    let kept = 0;
    for (let i = mine.length - 1; i >= 0 && mine[i].outcome === 'safe'; i -= 1) kept += 1;
    const t = days.get(today);
    const lastBy = [...hr].reverse().find(r => r.kind === 'driver' && dayOfTs(tz, r.ts) === today)?.by || null;
    const firstOpen = open[0] || null;
    const openFig = firstOpen ? dayFigures(tz, hr, firstOpen) : null;
    const todayClosing = mine.find(c => c.day === today) || null;
    hubs.push({
      id: h.id, name: h.name, main: h.main, balance,
      today: { handovers: t ? t.handovers : 0, drivers: t ? t.drivers.size : 0, by: lastBy, closed: closedDays.has(today), moves: t ? t.n : 0,
        // Today closed already: when, and what came in or went out after it (it goes into the next closing)
        closed_at: todayClosing ? todayClosing.created_at : null,
        after: todayClosing ? afterClosing(tz, hr, todayClosing) : null },
      yesterday: { moves: days.get(yesterday)?.n || 0, closed: closedDays.has(yesterday),
        closed_at: closedDays.has(yesterday) ? mine.find(c => c.day === yesterday)?.created_at || null : null },
      open_days: open,
      open: openFig ? { day: firstOpen, expected: openFig.expected, handovers: openFig.handover_count, by: [...hr].reverse().find(r => r.kind === 'driver' && dayOfTs(tz, r.ts) === firstOpen)?.by || null } : null,
      next_day: firstOpen || today,
      last_closing: last ? { day: last.day, outcome: last.outcome, at: last.created_at, by: last.by_name || null, reason: last.reason || null } : null,
      kept_days: kept,
    });
    const from = addDays(today, -(TABLE_DAYS - 1));
    for (const c of mine) {
      if (c.day < from) continue;
      const after = afterClosing(tz, hr, c);
      table.push({ day: c.day, hub_id: h.id, hub: h.name, closed: true, expected: round2(c.expected), counted: round2(c.counted), difference: round2(c.difference),
        reason: c.reason || null, outcome: c.outcome, deposit: round2(c.deposit_amount), bank: c.bank || null, by: c.by_name || null, at: c.created_at,
        after_in: after ? after.ins : 0, after_out: after ? after.outs : 0 });
    }
    for (const day of open) {
      if (day < from) continue;
      table.push({ day, hub_id: h.id, hub: h.name, closed: false, expected: dayFigures(tz, hr, day).expected });
    }
  }
  const order = new Map(ctx.hubs.map((h, i) => [h.id, i]));
  table.sort((a, b) => (a.day === b.day ? order.get(a.hub_id) - order.get(b.hub_id) : a.day < b.day ? 1 : -1));
  const weekRows = rows.filter(r => dayOfTs(tz, r.ts) >= week);
  return {
    ...base, started: true, today,
    hubs,
    summary: {
      in_hubs: round2(hubs.reduce((s, h) => s + h.balance, 0)),
      not_closed: hubs.filter(h => h.open_days.length).length,
      banked_week: round2(weekRows.filter(r => r.kind === 'deposit').reduce((s, r) => s + r.out, 0)),
      differences_week: round2(weekRows.filter(r => r.kind === 'difference').reduce((s, r) => s + r.in - r.out, 0)),
    },
    rows: table,
  };
}

/** One hub's day before closing it: expected and where it comes from, whether it can be closed now */
export async function dayPreview(tenantId, hubId, day, { nowMs = Date.now() } = {}) {
  await ensureClosingsSchema();
  const { tz } = await companyOf(tenantId);
  const { opening, rows, ctx } = await hubMoves(tenantId);
  if (!opening) throw new CashBoxError(409, 'NOT_STARTED', 'Start the cash box first: count the cash in the office');
  const hub = ctx.hubs.find(h => h.id === Number(hubId));
  if (!hub) throw new CashBoxError(404, 'NO_HUB', 'That hub holds no cash');
  const today = dayKey(localDate(tz, nowMs));
  if (!DAY_RE.test(String(day || ''))) throw new CashBoxError(400, 'BAD_DAY', 'Pick the day to close');
  if (day > today) throw new CashBoxError(400, 'FUTURE_DAY', 'A day can’t be closed before it starts');
  const startDay = dayOfTs(tz, Number(opening.ts));
  if (day < startDay) throw new CashBoxError(400, 'BEFORE_START', 'That day is before the cash box started');
  const hr = rows.filter(r => r.hub === hub.id);
  const closings = (await closingsOf(tenantId)).filter(c => Number(c.hub_key) === hub.id);
  const closed = closings.find(c => c.day === day) || null;
  const earlier = openDays(tz, hr, new Set(closings.map(c => c.day)), today).filter(d => d < day);
  // A closed day shows what its closing counted; what came after the closing is apart (it goes into the next closing)
  const fig = dayFigures(tz, hr, day, closed && closed.at_ts != null ? { until: Number(closed.at_ts) } : {});
  // A day still open: the cash that came after the hub's last closing is part of its start
  const prev = closed ? null : [...closings].reverse().find(c => c.day < day) || null;
  return {
    hub: { id: hub.id, name: hub.name }, ...fig, today, next_day: nextDay(day),
    closed: closed ? {
      counted: round2(closed.counted), difference: round2(closed.difference), reason: closed.reason || null, outcome: closed.outcome, by: closed.by_name || null,
      at: closed.created_at, expected: round2(closed.expected), deposit: round2(closed.deposit_amount), bank: closed.bank || null,
      kept: round2(round2(closed.counted) - round2(closed.deposit_amount)),
    } : null,
    after: closed ? afterClosing(tz, hr, closed) : null,
    carried: prev ? afterClosing(tz, hr, prev) : null,
    // Nothing came in or went out and the safe is empty: no closing needed (D95)
    nothing_to_close: !closed && fig.moves === 0 && Math.abs(fig.expected) < 0.005,
    blocked_by: earlier[0] || null,
    can_close: !closed && !earlier.length,
  };
}

/**
 * Close the day (D94): { counted, reason, deposit: { bank_account_id, amount, photo_url, reference } | null }.
 * Returns the closing. Admins only (the route checks).
 */
export async function closeDay({ tenantId, hubId, day, counted, reason = null, deposit = null, userId = null, nowMs = Date.now() }) {
  await ensureClosingsSchema();
  await pinMovesToMainHub(tenantId); // moves from before hub cash stay with today's main hub from now on (D92)
  const pv = await dayPreview(tenantId, hubId, day, { nowMs });
  if (pv.closed) throw new CashBoxError(409, 'ALREADY_CLOSED', 'This day is closed already');
  if (pv.blocked_by) throw new CashBoxError(409, 'EARLIER_OPEN', `Close ${pv.blocked_by} first: days close oldest first`);
  const n = Number(String(counted ?? '').replace(',', '.').trim());
  if (String(counted ?? '').trim() === '' || !Number.isFinite(n) || n < 0 || n > MAX_AMOUNT) throw new CashBoxError(400, 'COUNT_NEEDED', 'Type the cash counted');
  const count = round2(n);
  const diff = round2(count - pv.expected);
  const why = String(reason ?? '').trim().replace(/\s+/g, ' ').slice(0, 255) || null;
  if (Math.abs(diff) > 0.004 && !why) throw new CashBoxError(400, 'REASON_NEEDED', 'Say why the count is different');
  let bank = null, depositAmount = 0, slip = null;
  if (deposit) {
    const a = Number(String(deposit.amount ?? '').replace(',', '.').trim());
    if (!Number.isFinite(a) || a <= 0) throw new CashBoxError(400, 'BAD_AMOUNT', 'Type the amount taken to the bank');
    depositAmount = round2(a);
    if (depositAmount > count + 0.004) throw new CashBoxError(400, 'MORE_THAN_COUNTED', 'The deposit can’t be more than the cash counted');
    const [b] = await query('SELECT id, bank_name, iban FROM bank_accounts WHERE id = ? AND tenant_id = ?', [parseInt(deposit.bank_account_id, 10) || 0, tenantId]).catch(() => []);
    if (!b) throw new CashBoxError(400, 'BANK_NEEDED', 'Pick the bank account');
    bank = { id: b.id, label: bankLabel(b) };
    slip = photoUrl(deposit.photo_url);
  }
  const { tz } = await companyOf(tenantId);
  const today = dayKey(localDate(tz, nowMs));
  // The entries belong to the day closed: its last second, or now when it is today
  const stamp = day < today ? startOf(tz, nextDay(day)) - 1 : Math.floor(nowMs / 1000);
  const hubCol = Number(hubId) || null;
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    let closingId;
    try {
      const [ins] = await conn.query(
        `INSERT INTO cash_box_closings (tenant_id, hub_key, day, expected, counted, difference, reason, outcome, deposit_amount, bank_account_id, bank, reference, slip_photo_url, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [tenantId, Number(hubId) || 0, day, pv.expected, count, diff, why, deposit ? 'deposit' : 'safe', depositAmount, bank?.id || null, bank?.label || null,
         deposit ? String(deposit.reference ?? '').trim().slice(0, 100) || null : null, slip, userId]);
      closingId = ins.insertId;
    } catch (e) {
      if (e.code === 'ER_DUP_ENTRY') throw new CashBoxError(409, 'ALREADY_CLOSED', 'This day is closed already');
      throw e;
    }
    if (Math.abs(diff) > 0.004) {
      await conn.query(
        `INSERT INTO cash_box_entries (tenant_id, kind, amount, note, created_by, created_at, warehouse_id, closing_id) VALUES (?, 'difference', ?, ?, ?, FROM_UNIXTIME(?), ?, ?)`,
        [tenantId, diff, why, userId, stamp, hubCol, closingId]);
    }
    if (deposit) {
      await conn.query(
        `INSERT INTO cash_box_entries (tenant_id, kind, amount, bank, reference, photo_url, created_by, created_at, warehouse_id, closing_id) VALUES (?, 'deposit', ?, ?, ?, ?, ?, FROM_UNIXTIME(?), ?, ?)`,
        [tenantId, depositAmount, bank.label, String(deposit.reference ?? '').trim().slice(0, 100) || null, slip, userId, stamp, hubCol, closingId]);
    }
    await conn.commit();
    return { id: closingId, hub: pv.hub, day, expected: pv.expected, counted: count, difference: diff, reason: why, outcome: deposit ? 'deposit' : 'safe',
      deposit: deposit ? { amount: depositAmount, bank: bank.label } : null, kept: round2(count - depositAmount) };
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}

/** For the Overview's Needs you now (D95): hubs with a past day not closed, the oldest day first */
export async function hubsNotClosed(tenantId, { nowMs = Date.now() } = {}) {
  const hc = await hubCash(tenantId, { nowMs });
  if (!hc.started) return [];
  return hc.hubs.filter(h => h.open).map(h => ({ hub_id: h.id, hub: h.name, day: h.open.day, amount: h.open.expected, yesterday: h.open.day === addDays(hc.today, -1) }));
}

export { hubContext };
