/**
 * One shipper's standing discount: a share of their delivery fee, or a fixed amount off it, on every
 * order they send, until an end day when one is set.
 *
 * It is a line of its own, not a lower price. The order keeps its full delivery_fee and the amount off
 * goes to orders.discount, so the invoice prints a "Discount" line (routes/invoices.js), VAT and
 * commission are worked out on what is left (lib/financial.js), the driver collects the fee after it
 * when the customer pays (lib/fee-payer.js), and Reports count the fee less the discount as they always
 * did. Take the discount off and the prices snap back on their own.
 *
 * What it covers: the delivery fee of a new order, before any extra charge picked on that order. Extra
 * charges, return trips (their own return fee, the Prices tab) and failed delivery charges keep their
 * price. A discount typed on the order itself wins over the standing one.
 *
 * Data: clients.discount_type ('percent' | 'amount'), discount_value, discount_until, discount_note.
 * Used by: routes/orders.js (the order wizard and open order uploads), routes/client-portal.js (their
 * own portal, one order and uploads) and lib/api-order.js (the public API).
 */
import { query, execute } from './database.js';
import { logAudit } from './audit.js';
import { tenantTimeZone, localDateParts } from './tenant-time.js';

export const DISCOUNT_TYPES = ['percent', 'amount'];
export const DISCOUNT_AMOUNT_MAX = 99999;

const round2 = (v) => Math.round((parseFloat(v) || 0) * 100) / 100;
const blank = (v) => v === '' || v === null || v === undefined;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

export class MerchantDiscountError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

let ready = null;
/** clients.discount_type / discount_value / discount_until / discount_note, once per process */
export function ensureDiscountColumns() {
  ready ||= (async () => {
    const cols = new Set((await query('SHOW COLUMNS FROM clients')).map(c => c.Field));
    const add = async (name, type) => {
      if (cols.has(name)) return;
      await execute(`ALTER TABLE clients ADD COLUMN ${name} ${type}`).catch((e) => { if (e.code !== 'ER_DUP_FIELDNAME') throw e; });
    };
    await add('discount_type', "VARCHAR(10) NULL DEFAULT NULL");
    await add('discount_value', 'DECIMAL(10,2) NULL DEFAULT NULL');
    await add('discount_until', 'DATE NULL DEFAULT NULL');
    await add('discount_note', 'VARCHAR(255) NULL DEFAULT NULL');
  })().catch((e) => { ready = null; throw e; });
  return ready;
}

/** Today on the company's clock, as 2026-11-20 */
export async function tenantToday(tenantId) {
  const { year, month, day } = localDateParts(new Date(), await tenantTimeZone(tenantId));
  return `${year}-${month}-${day}`;
}

/**
 * The shipper's standing discount, or null when they have none.
 * @returns {Promise<null|{type:'percent'|'amount', value:number, until:string|null, note:string|null,
 *          active:boolean, expired:boolean, days_left:number|null}>}
 */
export async function merchantDiscount(tenantId, clientId) {
  const id = parseInt(clientId, 10);
  if (!id) return null;
  await ensureDiscountColumns();
  const [c] = await query(
    'SELECT discount_type, discount_value, discount_until, discount_note FROM clients WHERE id = ? AND tenant_id = ?',
    [id, tenantId]
  );
  if (!c || !DISCOUNT_TYPES.includes(c.discount_type)) return null;
  const value = round2(c.discount_value);
  if (!(value > 0)) return null;
  // DATE comes back as a Date on some drivers and a string on others
  const until = c.discount_until
    ? (c.discount_until instanceof Date
      ? `${c.discount_until.getFullYear()}-${String(c.discount_until.getMonth() + 1).padStart(2, '0')}-${String(c.discount_until.getDate()).padStart(2, '0')}`
      : String(c.discount_until).slice(0, 10))
    : null;
  const today = await tenantToday(tenantId);
  const expired = !!until && until < today;
  const days = until ? Math.round((Date.parse(`${until}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86400000) : null;
  return {
    type: c.discount_type,
    value,
    until,
    note: c.discount_note || null,
    active: !expired,
    expired,
    days_left: days != null && days >= 0 ? days : null,
  };
}

/** The amount off `fee` for this shipper: 0 when they have no live discount */
export function discountAmount(discount, fee) {
  const f = round2(fee);
  if (!discount || !discount.active || !(f > 0)) return 0;
  const off = discount.type === 'percent' ? round2(f * discount.value / 100) : round2(discount.value);
  return Math.max(0, Math.min(off, f));
}

/**
 * The amount to take off one order's delivery fee for this shipper. One lookup, 0 when there is no
 * live discount, never more than the fee.
 */
export async function discountOff(tenantId, clientId, fee) {
  if (!(round2(fee) > 0)) return 0;
  const d = await merchantDiscount(tenantId, clientId).catch(() => null);
  return discountAmount(d, fee);
}

/** How the discount reads in one line, for a log or a message: "10% off" / "AED 3 off" */
export const discountLabel = (d, currency = '') =>
  (!d ? '' : d.type === 'percent' ? `${d.value}% off` : `${currency} ${d.value}`.trim() + ' off');

/**
 * Admins: set, change or take off a shipper's standing discount.
 * type null (or a blank value) takes it off. `until` is a day on the company's calendar, or blank
 * for no end. Returns the discount as merchantDiscount reads it.
 */
export async function setMerchantDiscount({ tenantId, clientId, userId = null, type, value, until, note }) {
  await ensureDiscountColumns();
  const [c] = await query(
    'SELECT id, discount_type, discount_value, discount_until, discount_note FROM clients WHERE id = ? AND tenant_id = ?',
    [clientId, tenantId]
  );
  if (!c) throw new MerchantDiscountError(404, 'NOT_FOUND', 'Shipper not found');
  const before = await merchantDiscount(tenantId, c.id);

  const off = blank(type) || type === 'none' || blank(value) || Number(value) === 0;
  let next = { discount_type: null, discount_value: null, discount_until: null, discount_note: null };
  if (!off) {
    if (!DISCOUNT_TYPES.includes(type)) throw new MerchantDiscountError(400, 'BAD_TYPE', 'Choose a share of the fee or a fixed amount');
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) throw new MerchantDiscountError(400, 'BAD_VALUE', 'Type how much the discount is');
    if (type === 'percent' && n > 100) throw new MerchantDiscountError(400, 'BAD_PCT', 'A discount goes up to 100% of the fee');
    if (type === 'amount' && n > DISCOUNT_AMOUNT_MAX) throw new MerchantDiscountError(400, 'BAD_AMOUNT', `A discount goes up to ${DISCOUNT_AMOUNT_MAX}`);
    let end = null;
    if (!blank(until)) {
      end = String(until).slice(0, 10);
      if (!DAY.test(end)) throw new MerchantDiscountError(400, 'BAD_DATE', 'The end day is not a date');
      if (end < await tenantToday(tenantId)) throw new MerchantDiscountError(400, 'DATE_PAST', 'The end day has already gone by');
    }
    next = {
      discount_type: type,
      discount_value: round2(n),
      discount_until: end,
      discount_note: blank(note) ? null : String(note).trim().slice(0, 255) || null,
    };
  }

  const was = { discount_type: c.discount_type || null, discount_value: c.discount_value == null ? null : round2(c.discount_value),
                discount_until: before?.until || null, discount_note: c.discount_note || null };
  const changed = JSON.stringify(was) !== JSON.stringify(next);
  if (changed) {
    await execute(
      'UPDATE clients SET discount_type = ?, discount_value = ?, discount_until = ?, discount_note = ? WHERE id = ? AND tenant_id = ?',
      [next.discount_type, next.discount_value, next.discount_until, next.discount_note, c.id, tenantId]
    );
    await logAudit({ tenantId, userId, action: off ? 'client.discount_removed' : 'client.discount',
      entityType: 'client', entityId: c.id, oldValue: was, newValue: next }).catch(() => {});
  }
  return { discount: await merchantDiscount(tenantId, c.id), changed };
}

/**
 * Every shipper of this tenant that has a discount, as { client_id → discount }. One query for the
 * Shippers list, so a page of 50 rows doesn't make 50 lookups.
 */
export async function discountsByClient(tenantId, ids = []) {
  const list = [...new Set(ids.map(n => parseInt(n, 10)).filter(Boolean))];
  if (!list.length) return new Map();
  await ensureDiscountColumns();
  const rows = await query(
    `SELECT id, discount_type, discount_value, discount_until FROM clients
     WHERE tenant_id = ? AND id IN (${list.map(() => '?').join(',')}) AND discount_type IS NOT NULL AND discount_value > 0`,
    [tenantId, ...list]
  ).catch(() => []);
  if (!rows.length) return new Map();
  const today = await tenantToday(tenantId);
  const out = new Map();
  for (const r of rows) {
    const until = r.discount_until
      ? (r.discount_until instanceof Date
        ? `${r.discount_until.getFullYear()}-${String(r.discount_until.getMonth() + 1).padStart(2, '0')}-${String(r.discount_until.getDate()).padStart(2, '0')}`
        : String(r.discount_until).slice(0, 10))
      : null;
    if (until && until < today) continue; // gone by: the list shows no chip
    out.set(r.id, { type: r.discount_type, value: round2(r.discount_value), until, active: true });
  }
  return out;
}
