/**
 * merchant-credit.js: the credit limit (release 1.8d-b2; docs/simplify-2026-11/RULES-1.8D.md D131 to D135, approved Nov 12;
 * D35 approved Nov 9; Figma Merchants M5 221:727).
 *
 *  - Only merchants where the company switches on "Hold new orders over the limit" (clients.credit_hold, off for everyone
 *    on release day). A limit of 0 with the switch on means prepaid: any order that would leave them owing waits (D131).
 *  - Used = what they owe you now, after the cash you hold for them (the statement's balance: fees and charges owed, less
 *    the cash collected for them, so it can be below 0), plus the fees of their orders still on the way, plus the new
 *    order's fee (D132).
 *  - An order the merchant sends (portal, upload, API) that takes them over is made and waits: a row in order_holds, no
 *    driver gets it (every assignment refuses it, auto assign skips it). Dispatchers and admins OK it, one or all of the
 *    merchant's, or cancel it; each OK is in the audit log with who and how much over (D133, D134). Orders the team types
 *    are never held: the team sees the numbers first and saving counts as the OK (D134).
 *  - Waiting orders stay until someone OKs them, even after the merchant pays (D135).
 */
import { query, execute } from './database.js';
import { logAudit } from './audit.js';
import { merchantBalances } from './merchant-payouts.js';

export class CreditError extends Error {
  constructor(status, code, message, extra = {}) { super(message); this.status = status; this.code = code; Object.assign(this, extra); }
}

/** Orders still on the way: their fees count against the limit */
export const ON_THE_WAY = ['pending', 'confirmed', 'assigned', 'accepted', 'pickup_assigned', 'picked_up', 'in_transit', 'delivery_assigned', 'out_for_delivery'];
const LIMIT_MAX = 99999999;
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

let ready = null;
export function ensureCreditSchema() {
  ready ||= (async () => {
    const cols = new Set((await query('SHOW COLUMNS FROM clients')).map(c => c.Field));
    if (!cols.has('credit_hold')) {
      await execute('ALTER TABLE clients ADD COLUMN credit_hold TINYINT(1) NOT NULL DEFAULT 0').catch((e) => { if (e.code !== 'ER_DUP_FIELDNAME') throw e; });
    }
    await execute(`CREATE TABLE IF NOT EXISTS order_holds (
      order_id INT NOT NULL PRIMARY KEY,
      tenant_id INT NOT NULL,
      client_id INT NOT NULL,
      reason VARCHAR(30) NOT NULL DEFAULT 'credit_limit',
      owed DECIMAL(12,2) NOT NULL DEFAULT 0,
      on_the_way DECIMAL(12,2) NOT NULL DEFAULT 0,
      credit_limit DECIMAL(12,2) NOT NULL DEFAULT 0,
      over_by DECIMAL(12,2) NOT NULL DEFAULT 0,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      ok_by INT NULL DEFAULT NULL,
      ok_at DATETIME NULL DEFAULT NULL,
      KEY idx_order_holds_open (tenant_id, ok_at),
      KEY idx_order_holds_client (tenant_id, client_id)
    )`);
  })().catch((e) => { ready = null; throw e; });
  return ready;
}

/** What they owe you now, after the cash you hold for them (below 0: you hold more of theirs than they owe) */
export async function owedNow(tenantId, clientId) {
  const [b] = await merchantBalances(tenantId, clientId);
  if (!b) return 0;
  return round2((b.owes || 0) - (b.payable || 0) - (b.cod_with_drivers || 0));
}

/** The fees of their orders still on the way */
async function feesOnTheWay(tenantId, clientId) {
  const [r] = await query(
    `SELECT COALESCE(SUM(COALESCE(delivery_fee, 0)), 0) AS fees, COUNT(*) AS n FROM orders
     WHERE tenant_id = ? AND client_id = ? AND status IN (?)`, [tenantId, clientId, ON_THE_WAY]);
  return { fees: round2(r?.fees), orders: Number(r?.n) || 0 };
}

/** The merchant's credit now: the limit, the switch, owed, on the way, used, left, over, and the orders waiting */
export async function creditState(tenantId, clientId, { extraFee = 0 } = {}) {
  await ensureCreditSchema();
  const [c] = await query('SELECT id, credit_limit, credit_hold FROM clients WHERE id = ? AND tenant_id = ?', [clientId, tenantId]);
  if (!c) throw new CreditError(404, 'NOT_FOUND', 'Merchant not found');
  const [owed, way, [w]] = await Promise.all([
    owedNow(tenantId, c.id),
    feesOnTheWay(tenantId, c.id),
    query(`SELECT COUNT(*) AS n FROM order_holds h JOIN orders o ON o.id = h.order_id
           WHERE h.tenant_id = ? AND h.client_id = ? AND h.ok_at IS NULL AND o.status <> 'cancelled'`, [tenantId, c.id]),
  ]);
  const limit = round2(c.credit_limit);
  const fee = round2(extraFee);
  const used = round2(owed + way.fees + fee);
  const holdOn = Number(c.credit_hold) === 1;
  return {
    hold_on: holdOn, limit, owed, on_the_way: way.fees, orders_on_the_way: way.orders, new_fee: fee || undefined,
    used, left: round2(limit - used), over: holdOn && used > limit + 0.004, waiting: Number(w?.n) || 0,
  };
}

/** Staff: the limit and the switch (anyone who can edit merchants, as the merchant form) */
export async function setCredit({ tenantId, clientId, userId = null, limit, hold }) {
  await ensureCreditSchema();
  const [c] = await query('SELECT id, credit_limit, credit_hold FROM clients WHERE id = ? AND tenant_id = ?', [clientId, tenantId]);
  if (!c) throw new CreditError(404, 'NOT_FOUND', 'Merchant not found');
  const next = {
    limit: limit === undefined ? round2(c.credit_limit) : Number(limit),
    hold: hold === undefined ? Number(c.credit_hold) === 1 : hold === true || hold === 1 || hold === '1' || hold === 'true',
  };
  if (!Number.isFinite(next.limit) || next.limit < 0 || next.limit > LIMIT_MAX) throw new CreditError(400, 'BAD_LIMIT', 'The credit limit is a number of 0 or more');
  next.limit = round2(next.limit);
  const before = { limit: round2(c.credit_limit), hold: Number(c.credit_hold) === 1 };
  if (before.limit !== next.limit || before.hold !== next.hold) {
    await execute('UPDATE clients SET credit_limit = ?, credit_hold = ? WHERE id = ? AND tenant_id = ?', [next.limit, next.hold ? 1 : 0, c.id, tenantId]);
    await logAudit({ tenantId, userId, action: 'client.credit', entityType: 'client', entityId: c.id, oldValue: before, newValue: next });
  }
  return creditState(tenantId, c.id);
}

/**
 * After an order the merchant sent is made (portal, upload, API): when the switch is on and it takes them over the limit,
 * it waits for an OK. The order is already counted on the way. Returns the hold, or null.
 */
export async function holdIfOver(tenantId, clientId, orderId) {
  if (!clientId || !orderId) return null;
  await ensureCreditSchema();
  const [c] = await query('SELECT credit_hold FROM clients WHERE id = ? AND tenant_id = ?', [clientId, tenantId]);
  if (!c || Number(c.credit_hold) !== 1) return null;
  const s = await creditState(tenantId, clientId);
  if (!s.over) return null;
  const overBy = round2(s.used - s.limit);
  await execute(
    `INSERT INTO order_holds (order_id, tenant_id, client_id, reason, owed, on_the_way, credit_limit, over_by)
     VALUES (?, ?, ?, 'credit_limit', ?, ?, ?, ?) ON DUPLICATE KEY UPDATE order_id = order_id`,
    [orderId, tenantId, clientId, s.owed, s.on_the_way, s.limit, overBy]);
  await logAudit({ tenantId, userId: null, action: 'order.hold', entityType: 'order', entityId: orderId,
    newValue: { reason: 'credit_limit', client_id: clientId, owed: s.owed, on_the_way: s.on_the_way, limit: s.limit, over_by: overBy } });
  return { waiting: true, reason: 'credit_limit', owed: s.owed, on_the_way: s.on_the_way, limit: s.limit, over_by: overBy };
}

/** The holds still waiting for an OK, by order id (cancelled orders don't wait) */
export async function waitingHolds(tenantId, orderIds) {
  const ids = [...new Set((orderIds || []).map(Number).filter(Boolean))];
  if (!ids.length) return new Map();
  await ensureCreditSchema();
  const rows = await query(
    `SELECT h.order_id, h.client_id, h.reason, h.owed, h.on_the_way, h.credit_limit, h.over_by, h.created_at
     FROM order_holds h JOIN orders o ON o.id = h.order_id
     WHERE h.tenant_id = ? AND h.order_id IN (?) AND h.ok_at IS NULL AND o.status <> 'cancelled'`, [tenantId, ids]);
  return new Map(rows.map(h => [Number(h.order_id), {
    waiting: true, reason: h.reason, client_id: h.client_id, owed: round2(h.owed), on_the_way: round2(h.on_the_way),
    limit: round2(h.credit_limit), over_by: round2(h.over_by), since: h.created_at ? `${String(h.created_at).replace(' ', 'T').slice(0, 19)}Z` : null,
  }]));
}

/** The hold of one order for an answer: the numbers only for people who see money */
export function holdOut(h, { money = false } = {}) {
  if (!h) return null;
  return money ? h : { waiting: true, reason: h.reason, client_id: h.client_id, since: h.since };
}

/** Assignment: an order waiting for an OK gets no driver */
export async function assertNotHeld(tenantId, orderId) {
  const held = await waitingHolds(tenantId, [orderId]);
  if (held.size) {
    throw new CreditError(409, 'ORDER_ON_HOLD', 'This order waits for your OK: it takes the merchant over their credit limit. OK it first.');
  }
}

/** Dispatchers and admins: OK one waiting order */
export async function okHold({ tenantId, orderId, userId = null }) {
  const held = await waitingHolds(tenantId, [orderId]);
  const h = held.get(Number(orderId));
  if (!h) throw new CreditError(404, 'NO_HOLD', 'This order isn’t waiting for an OK');
  await execute('UPDATE order_holds SET ok_by = ?, ok_at = UTC_TIMESTAMP() WHERE order_id = ? AND tenant_id = ? AND ok_at IS NULL', [userId, orderId, tenantId]);
  await logAudit({ tenantId, userId, action: 'order.hold_ok', entityType: 'order', entityId: Number(orderId),
    newValue: { reason: h.reason, client_id: h.client_id, over_by: h.over_by, limit: h.limit } });
  return { order_id: Number(orderId), ok: true };
}

/** Dispatchers and admins: OK every order of a merchant that waits */
export async function okAllHolds({ tenantId, clientId, userId = null }) {
  await ensureCreditSchema();
  const [c] = await query('SELECT id FROM clients WHERE id = ? AND tenant_id = ?', [clientId, tenantId]);
  if (!c) throw new CreditError(404, 'NOT_FOUND', 'Merchant not found');
  const rows = await query(
    `SELECT h.order_id FROM order_holds h JOIN orders o ON o.id = h.order_id
     WHERE h.tenant_id = ? AND h.client_id = ? AND h.ok_at IS NULL AND o.status <> 'cancelled' ORDER BY h.order_id`, [tenantId, c.id]);
  let n = 0;
  for (const r of rows) {
    try { await okHold({ tenantId, orderId: r.order_id, userId }); n++; } catch (e) { if (e.code !== 'NO_HOLD') throw e; }
  }
  return { client_id: c.id, ok: n };
}

/** For the Merchants list: per merchant, the switch, the limit, the fees on the way and the orders waiting */
export async function creditRows(tenantId) {
  await ensureCreditSchema();
  const [clients, way, waiting] = await Promise.all([
    query('SELECT id, credit_limit, credit_hold FROM clients WHERE tenant_id = ?', [tenantId]),
    query(`SELECT client_id, COALESCE(SUM(COALESCE(delivery_fee, 0)), 0) AS fees FROM orders
           WHERE tenant_id = ? AND client_id IS NOT NULL AND status IN (?) GROUP BY client_id`, [tenantId, ON_THE_WAY]),
    query(`SELECT h.client_id, COUNT(*) AS n FROM order_holds h JOIN orders o ON o.id = h.order_id
           WHERE h.tenant_id = ? AND h.ok_at IS NULL AND o.status <> 'cancelled' GROUP BY h.client_id`, [tenantId]),
  ]);
  const wayBy = new Map(way.map(r => [r.client_id, round2(r.fees)]));
  const waitBy = new Map(waiting.map(r => [r.client_id, Number(r.n) || 0]));
  return new Map(clients.map(c => [c.id, { hold_on: Number(c.credit_hold) === 1, limit: round2(c.credit_limit), on_the_way: wayBy.get(c.id) || 0, waiting: waitBy.get(c.id) || 0 }]));
}
