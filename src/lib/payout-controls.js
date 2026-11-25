/**
 * Merchant payouts' controls (release 2.1d, Figma C4 186:639 and C5 187:827; CASHFLOW.md F9 and decision D18, approved
 * Nov 9 2026).
 *
 *   Second admin (D18): a payout above an amount set in Settings (settings key payout_second_admin_above; 10,000 in the
 *     company's currency until it is set; 0 turns it off) waits for another admin to confirm it. The first admin's Pay
 *     records a request (merchant_payout_requests, 'waiting'); a different admin confirms it, which makes the payout
 *     (lib/merchant-payouts.js payMerchant, with the cash's hub, release 2.1c), or either cancels it. A company with one
 *     active admin can't have a second one: its payouts go through, each in the audit log.
 *   On hold (F9): an admin holds a merchant's payouts with a reason (a claim open, a dispute); they can't be paid, nor
 *     asked for, until released (merchant_payout_holds). Holding never changes what the merchant is owed.
 *   Part payments (Nov 22 2026): the rule looks at the amount paid; a waiting part payment (merchant_payout_requests.part)
 *     pays that amount when confirmed.
 * Both tables are added on first use.
 */
import pool, { query, execute } from './database.js';
import { merchantBalances, payMerchant, PayoutError, amountOf, merchantDayRow, payByDay, validDay } from './merchant-payouts.js';
import { setMoveHub } from './cash-box.js';

const round2 = (v) => Math.round((parseFloat(v) || 0) * 100) / 100;
export const SECOND_ADMIN_DEFAULT = 10000;

let ready = null;
export function ensurePayoutControlsSchema() {
  ready ||= (async () => {
    await execute(`CREATE TABLE IF NOT EXISTS merchant_payout_holds (
      id          INT AUTO_INCREMENT PRIMARY KEY,
      tenant_id   INT NOT NULL,
      client_id   INT NOT NULL,
      reason      VARCHAR(255) NOT NULL,
      created_by  INT NULL,
      created_at  TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      released_at TIMESTAMP NULL DEFAULT NULL,
      released_by INT NULL,
      INDEX idx_mph_client (tenant_id, client_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
    await execute(`CREATE TABLE IF NOT EXISTS merchant_payout_requests (
      id            INT AUTO_INCREMENT PRIMARY KEY,
      tenant_id     INT NOT NULL,
      client_id     INT NOT NULL,
      amount        DECIMAL(12,2) NOT NULL DEFAULT 0,
      method        VARCHAR(50) NULL,
      reference     VARCHAR(100) NULL,
      warehouse_id  INT NULL,
      status        VARCHAR(12) NOT NULL DEFAULT 'waiting',
      requested_by  INT NULL,
      requested_at  TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      decided_by    INT NULL,
      decided_at    TIMESTAMP NULL DEFAULT NULL,
      payout_id     INT NULL,
      INDEX idx_mpr_client (tenant_id, client_id, status)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
    // A part payment waiting for a second admin pays its own amount when confirmed (Nov 22 2026)
    if (!(await query("SHOW COLUMNS FROM merchant_payout_requests LIKE 'part'")).length) {
      await execute('ALTER TABLE merchant_payout_requests ADD COLUMN part TINYINT(1) NOT NULL DEFAULT 0 AFTER amount');
    }
    // The day a waiting payout pays (pay shippers by day, Nov 24 2026); NULL = the whole balance
    if (!(await query("SHOW COLUMNS FROM merchant_payout_requests LIKE 'pay_day'")).length) {
      await execute('ALTER TABLE merchant_payout_requests ADD COLUMN pay_day DATE NULL');
    }
  })().catch((e) => { ready = null; throw e; });
  return ready;
}

/** The amount above which a second admin confirms (D18), or null when it is off */
export async function secondAdminAbove(tenantId) {
  const [row] = await query("SELECT `value` FROM settings WHERE tenant_id = ? AND `key` = 'payout_second_admin_above'", [tenantId]);
  const raw = row?.value;
  if (raw == null || String(raw).trim() === '') return SECOND_ADMIN_DEFAULT;
  const n = Number(String(raw).replace(',', '.').trim());
  return Number.isFinite(n) && n > 0 ? round2(n) : null;
}
const activeAdmins = async (tenantId) => Number((await query("SELECT COUNT(*) AS n FROM users WHERE tenant_id = ? AND role = 'admin' AND is_active = 1", [tenantId]))[0]?.n) || 0;

/** The rule as it applies now: { above, admins, applies } */
export async function secondAdminRule(tenantId) {
  const [above, admins] = await Promise.all([secondAdminAbove(tenantId), activeAdmins(tenantId)]);
  return { above, admins, applies: !!above && admins >= 2 };
}

/** Open holds and waiting requests by merchant */
export async function controlsOf(tenantId) {
  await ensurePayoutControlsSchema();
  const [holds, waits] = await Promise.all([
    query(`SELECT h.id, h.client_id, h.reason, h.created_at, u.full_name AS by_name FROM merchant_payout_holds h LEFT JOIN users u ON u.id = h.created_by
           WHERE h.tenant_id = ? AND h.released_at IS NULL ORDER BY h.id`, [tenantId]),
    query(`SELECT r.id, r.client_id, r.amount, r.part, r.method, r.requested_by, r.requested_at, DATE_FORMAT(r.pay_day, '%Y-%m-%d') AS pay_day, u.full_name AS by_name FROM merchant_payout_requests r
           LEFT JOIN users u ON u.id = r.requested_by WHERE r.tenant_id = ? AND r.status = 'waiting' ORDER BY r.id`, [tenantId]),
  ]);
  const hold = new Map(holds.map(h => [h.client_id, { id: h.id, reason: h.reason, at: h.created_at, by: h.by_name || null }]));
  const wait = new Map(waits.map(w => [w.client_id, { id: w.id, amount: round2(w.amount), part: !!Number(w.part), method: w.method || null, at: w.requested_at, by: w.by_name || null, by_id: w.requested_by,
    day: w.pay_day || null }]));
  return { hold, wait };
}

/** Merchant balances with their hold and waiting request; and the numbers on top (ready leaves holds and payouts waiting out) */
export async function balancesWithControls(tenantId) {
  const [rows, c, rule] = await Promise.all([merchantBalances(tenantId), controlsOf(tenantId), secondAdminRule(tenantId)]);
  const out = rows.map(r => ({ ...r, hold: c.hold.get(r.client_id) || null, waiting: c.wait.get(r.client_id) || null }));
  const sum = (xs) => round2(xs.reduce((s, r) => s + round2(r.payable), 0));
  const held = out.filter(r => r.hold && r.payable > 0.004);
  const ready = out.filter(r => !r.hold && !r.waiting && r.payable > 0.004);
  return {
    rows: out,
    controls: {
      on_hold: { amount: sum(held), merchants: held.length },
      ready: { amount: sum(ready), merchants: ready.length },
      waiting: out.filter(r => r.waiting).length,
      second_admin: rule,
    },
  };
}

async function holdOf(tenantId, clientId) {
  await ensurePayoutControlsSchema();
  const [h] = await query('SELECT id, reason FROM merchant_payout_holds WHERE tenant_id = ? AND client_id = ? AND released_at IS NULL ORDER BY id DESC LIMIT 1', [tenantId, clientId]);
  return h || null;
}
async function waitingOf(tenantId, clientId) {
  await ensurePayoutControlsSchema();
  const [w] = await query("SELECT *, DATE_FORMAT(pay_day, '%Y-%m-%d') AS pay_day_s FROM merchant_payout_requests WHERE tenant_id = ? AND client_id = ? AND status = 'waiting' ORDER BY id DESC LIMIT 1", [tenantId, clientId]);
  return w || null;
}

/* ── Holds on the caller's connection (release 1.8f-f, R21; CONTRACT 1.2): a merchant case holds and releases payouts in
   its own transaction. The caller awaited ensurePayoutControlsSchema() before it began (C9) and locked the merchant's
   clients row FOR UPDATE first (M3: clients, holds, requests). None of these begins, commits, rolls back or releases. ── */
const holdReason = (reason) => String(reason ?? '').trim().replace(/\s+/g, ' ').slice(0, 255);
const isoOf = (ts) => (ts != null && Number.isFinite(Number(ts)) ? new Date(Number(ts) * 1000).toISOString() : null);

/** The merchant's newest open hold: null | { id, reason, created_at (ISO, Z), created_by } */
export async function openHoldOf(conn, { tenantId, clientId, lock = true }) {
  const [[h]] = await conn.query(
    `SELECT id, reason, created_at, created_by, UNIX_TIMESTAMP(created_at) AS created_ts FROM merchant_payout_holds
     WHERE tenant_id = ? AND client_id = ? AND released_at IS NULL ORDER BY id DESC LIMIT 1${lock ? ' FOR UPDATE' : ''}`,
    [tenantId, clientId]
  );
  return h ? { id: h.id, reason: h.reason, created_at: isoOf(h.created_ts), created_by: h.created_by ?? null } : null;
}

/**
 * A new hold (the caller checked with openHoldOf, under the clients lock, that none is open). A payout waiting for a second
 * admin can't go out while on hold: it is cancelled, as holdMerchant always did.
 * -> { id, reason, cancelled_waiting: null | { id, amount } }
 */
export async function insertHold(conn, { tenantId, clientId, reason, userId = null }) {
  const why = holdReason(reason);
  if (!why) throw new PayoutError(400, 'REASON_NEEDED', 'Say why the payouts are on hold');
  const [ins] = await conn.query('INSERT INTO merchant_payout_holds (tenant_id, client_id, reason, created_by) VALUES (?, ?, ?, ?)', [tenantId, clientId, why, userId]);
  const [waits] = await conn.query(
    "SELECT id, amount FROM merchant_payout_requests WHERE tenant_id = ? AND client_id = ? AND status = 'waiting' ORDER BY id FOR UPDATE",
    [tenantId, clientId]
  );
  let cancelled = null;
  if (waits.length) {
    await conn.query(
      "UPDATE merchant_payout_requests SET status = 'cancelled', decided_by = ?, decided_at = NOW() WHERE tenant_id = ? AND id IN (?) AND status = 'waiting'",
      [userId, tenantId, waits.map(w => w.id)]
    );
    const last = waits[waits.length - 1];
    cancelled = { id: last.id, amount: round2(last.amount) };
  }
  return { id: ins.insertId, reason: why, cancelled_waiting: cancelled };
}

/** Releases one hold by its id: { released (true when this call released it), reason } */
export async function releaseHoldById(conn, { tenantId, holdId, userId = null }) {
  const [[h]] = await conn.query('SELECT id, reason FROM merchant_payout_holds WHERE id = ? AND tenant_id = ? FOR UPDATE', [holdId, tenantId]);
  const [u] = await conn.query(
    'UPDATE merchant_payout_holds SET released_at = NOW(), released_by = ? WHERE id = ? AND tenant_id = ? AND released_at IS NULL',
    [userId, holdId, tenantId]
  );
  return { released: u.affectedRows === 1, reason: h ? h.reason : null };
}

/**
 * Holds a merchant's payouts with a reason (F9). One transaction with the merchant's row locked around the check and the
 * insert (release 1.8f-f, R21), so a hold by hand and a hold from a case can't both appear.
 */
export async function holdMerchant({ tenantId, clientId, reason, userId = null }) {
  await ensurePayoutControlsSchema(); // before the transaction (no DDL inside it)
  const why = holdReason(reason);
  if (!why) throw new PayoutError(400, 'REASON_NEEDED', 'Say why the payouts are on hold');
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [[c]] = await conn.query('SELECT id FROM clients WHERE id = ? AND tenant_id = ? FOR UPDATE', [clientId, tenantId]);
    if (!c) throw new PayoutError(404, 'NOT_FOUND', 'Merchant not found');
    if (await openHoldOf(conn, { tenantId, clientId, lock: true })) throw new PayoutError(409, 'ALREADY_ON_HOLD', 'This merchant’s payouts are on hold already');
    const h = await insertHold(conn, { tenantId, clientId, reason: why, userId });
    await conn.commit();
    return h;
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}

/** Releases a merchant's hold */
export async function releaseHold({ tenantId, clientId, userId = null }) {
  const h = await holdOf(tenantId, clientId);
  if (!h) throw new PayoutError(409, 'NOT_ON_HOLD', 'This merchant’s payouts aren’t on hold');
  await execute('UPDATE merchant_payout_holds SET released_at = NOW(), released_by = ? WHERE id = ? AND tenant_id = ?', [userId, h.id, tenantId]);
  return { id: h.id, reason: h.reason };
}

/**
 * Pay a merchant (admins). On hold: refused. Above the amount with two admins or more: a request waits for a second
 * admin ({ waiting: request }). Else the payout is made ({ payout }).
 * amount (Nov 22 2026): a part payment when below the balance; the second admin rule looks at the amount paid.
 */
export async function payOrAsk({ tenantId, clientId, method = null, reference = null, notes = null, warehouseId = null, userId = null, amount: wanted = null, day = null, expect = null }) {
  if (await holdOf(tenantId, clientId)) throw new PayoutError(409, 'ON_HOLD', 'This merchant’s payouts are on hold');
  const waiting = await waitingOf(tenantId, clientId);
  if (waiting) throw new PayoutError(409, 'WAITING_SECOND_ADMIN', 'This payout already waits for a second admin');
  const want = amountOf(wanted);
  if (want != null && !(want > 0)) throw new PayoutError(400, 'BAD_AMOUNT', 'Type an amount above 0');
  const rule = await secondAdminRule(tenantId);
  // One day (pay shippers by day, Nov 24 2026): the rule looks at that day's amount; payMerchant checks the day itself
  const payDay = day == null || String(day).trim() === '' ? null : String(day).trim();
  if (payDay != null && !validDay(payDay)) throw new PayoutError(400, 'BAD_DAY', 'The day must be YYYY-MM-DD');
  if (payDay && !(await payByDay(tenantId))) throw new PayoutError(409, 'NOT_BY_DAY', 'This company pays shippers everything open at once');
  if (rule.applies) {
    const row = payDay ? await merchantDayRow(tenantId, clientId, payDay) : (await merchantBalances(tenantId, clientId))[0];
    const payable = round2(payDay ? Math.max(0, row?.pay || 0) : row?.payable);
    if (want != null && want > payable + 0.004) {
      throw new PayoutError(400, 'TOO_MUCH', payable > 0.004 ? `Only ${payable.toFixed(2)} is ready to pay` : 'Nothing is ready to pay', { ready: payable });
    }
    const part = want != null && want < payable - 0.004;
    const amount = part ? want : payable;
    if (amount > rule.above + 0.004) {
      const r = await execute(
        `INSERT INTO merchant_payout_requests (tenant_id, client_id, amount, part, method, reference, warehouse_id, requested_by${payDay ? ', pay_day' : ''}) VALUES (?, ?, ?, ?, ?, ?, ?, ?${payDay ? ', ?' : ''})`,
        [tenantId, clientId, amount, part ? 1 : 0, method ? String(method).slice(0, 50) : null, reference ? String(reference).trim().slice(0, 100) || null : null,
         parseInt(warehouseId, 10) || null, userId, ...(payDay ? [payDay] : [])]);
      return { waiting: { id: r.insertId, client_id: clientId, amount, part, above: rule.above, day: payDay } };
    }
  }
  const payout = await payMerchant({ tenantId, clientId, userId, method, reference, notes, checkHold: true, amount: want, day: payDay, expect: payDay ? expect : null });
  if (method === 'cash') payout.hub_id = await setMoveHub(tenantId, 'merchant_payouts', payout.id, warehouseId);
  return { payout, single_admin: !!rule.above && rule.admins < 2 && payout.amount > rule.above + 0.004 };
}

/** A second admin confirms a waiting payout: it is made now, with what the merchant is owed now */
export async function confirmRequest({ tenantId, requestId, userId }) {
  await ensurePayoutControlsSchema();
  const [w] = await query("SELECT *, DATE_FORMAT(pay_day, '%Y-%m-%d') AS pay_day_s FROM merchant_payout_requests WHERE id = ? AND tenant_id = ?", [requestId, tenantId]);
  if (!w || w.status !== 'waiting') throw new PayoutError(409, 'NOT_WAITING', 'This payout doesn’t wait for a confirmation');
  // A day's payout asked while the company paid by day, confirmed after it stopped (review, Nov 24 2026): cancelled, so it
  // doesn't block the shipper's payouts; pay again the way the company pays now
  if (w.pay_day_s && !(await payByDay(tenantId))) {
    await execute("UPDATE merchant_payout_requests SET status = 'cancelled', decided_by = ?, decided_at = NOW() WHERE id = ? AND tenant_id = ? AND status = 'waiting'", [userId, w.id, tenantId]);
    throw new PayoutError(409, 'NOT_BY_DAY', 'The company pays shippers everything open now: this day’s payout was cancelled, pay again');
  }
  if (Number(w.requested_by) === Number(userId)) throw new PayoutError(403, 'SAME_ADMIN', 'Another admin confirms this payout');
  if (await holdOf(tenantId, w.client_id)) throw new PayoutError(409, 'ON_HOLD', 'This merchant’s payouts are on hold');
  // Claim it first, so two admins can't both confirm it
  const claim = await execute("UPDATE merchant_payout_requests SET status = 'confirming', decided_by = ?, decided_at = NOW() WHERE id = ? AND tenant_id = ? AND status = 'waiting'", [userId, w.id, tenantId]);
  if (!claim.affectedRows) throw new PayoutError(409, 'NOT_WAITING', 'This payout doesn’t wait for a confirmation');
  try {
    // A part payment pays the amount asked for (refused when the balance is smaller by now); else what is owed now
    const payout = await payMerchant({ tenantId, clientId: w.client_id, userId, method: w.method, reference: w.reference, notes: null, checkHold: true,
      amount: Number(w.part) ? w.amount : null, day: w.pay_day_s || null });
    if (w.method === 'cash') payout.hub_id = await setMoveHub(tenantId, 'merchant_payouts', payout.id, w.warehouse_id);
    await execute("UPDATE merchant_payout_requests SET status = 'confirmed', payout_id = ? WHERE id = ?", [payout.id, w.id]);
    return { request: { id: w.id, amount: round2(w.amount), part: !!Number(w.part), requested_by: w.requested_by }, payout };
  } catch (err) {
    await execute("UPDATE merchant_payout_requests SET status = 'waiting', decided_by = NULL, decided_at = NULL WHERE id = ? AND status = 'confirming'", [w.id]).catch(() => {});
    throw err;
  }
}

/** Cancels a waiting payout (any admin, the one who asked too) */
export async function cancelRequest({ tenantId, requestId, userId }) {
  await ensurePayoutControlsSchema();
  const r = await execute("UPDATE merchant_payout_requests SET status = 'cancelled', decided_by = ?, decided_at = NOW() WHERE id = ? AND tenant_id = ? AND status = 'waiting'", [userId, requestId, tenantId]);
  if (!r.affectedRows) throw new PayoutError(409, 'NOT_WAITING', 'This payout doesn’t wait for a confirmation');
  return { id: Number(requestId) };
}

/** One merchant's hold and waiting request, for the statement sheet */
export async function controlsForMerchant(tenantId, clientId) {
  const [h, w, rule] = await Promise.all([holdOf(tenantId, clientId), waitingOf(tenantId, clientId), secondAdminRule(tenantId)]);
  let by = null;
  if (w?.requested_by) by = (await query('SELECT full_name FROM users WHERE id = ?', [w.requested_by]))[0]?.full_name || null;
  return {
    hold: h ? { id: h.id, reason: h.reason } : null,
    waiting: w ? { id: w.id, amount: round2(w.amount), part: !!Number(w.part), method: w.method || null, at: w.requested_at, by, by_id: w.requested_by,
      day: w.pay_day_s || null } : null,
    second_admin: rule,
  };
}
