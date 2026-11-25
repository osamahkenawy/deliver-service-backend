/**
 * One merchant's prices, the profile's Prices tab (release 1.8c-a, Figma Merchants M3 219:500, decision D29).
 *
 * - The price list: every area with your standard fee, what this merchant pays (their own fee for that area, else
 *   their own fee for every area, else your standard), the difference, and their orders there in 30 days. An area
 *   with no standard fee where they have their own is "added, only for them".
 * - Their own charges (D29): a failed delivery charge (a share of the fee, as Settings › Delivery › Billing, which
 *   is the company's) and a return trip fee (the fee of a return order bringing a parcel back to them; blank = priced
 *   by your rules). Blank = the company's. routes/invoices.js and lib/return-orders.js use them.
 * - The extras that come with their price (COD fee, express, per kg, per km): their own rule's, else your standard's.
 * - Is this merchant profitable, this month on the company's calendar: the fees earned (delivered orders and failed
 *   delivery charges), the driver pay recorded for their orders, what is kept; the area that costs more than it
 *   earns. Only for people who can open Cashflow.
 * - Copy another merchant's prices (admins).
 * Price change notices 14 days ahead (the rest of D29, release 1.8c-b, lib/merchant-price-notices.js) are listed here too.
 */
import { query, execute } from './database.js';
import { logAudit } from './audit.js';
import { merchantFeeTable, saveMerchantFees } from '../routes/pricing.js';
import { localDate, localMidnight, dayKey, DAY_MS, zoneOr } from './report-period.js';
import { listNotices, NOTICE_DAYS } from './merchant-price-notices.js';
import { merchantDiscount } from './merchant-discount.js';

const round2 = (v) => Math.round((parseFloat(v) || 0) * 100) / 100;
export const RETURN_FEE_MAX = 99999;

export class MerchantPriceError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

let ready = null;
/** clients.failed_charge_pct and clients.return_fee (NULL = the company's), once per process */
export function ensureMerchantChargeColumns() {
  ready ||= (async () => {
    const cols = new Set((await query('SHOW COLUMNS FROM clients')).map(c => c.Field));
    if (!cols.has('failed_charge_pct')) {
      await execute('ALTER TABLE clients ADD COLUMN failed_charge_pct DECIMAL(5,2) NULL DEFAULT NULL').catch((e) => { if (e.code !== 'ER_DUP_FIELDNAME') throw e; });
    }
    if (!cols.has('return_fee')) {
      await execute('ALTER TABLE clients ADD COLUMN return_fee DECIMAL(10,2) NULL DEFAULT NULL').catch((e) => { if (e.code !== 'ER_DUP_FIELDNAME') throw e; });
    }
  })().catch((e) => { ready = null; throw e; });
  return ready;
}

async function chargesOf(tenantId, clientId) {
  await ensureMerchantChargeColumns();
  const [c] = await query('SELECT failed_charge_pct, return_fee FROM clients WHERE id = ? AND tenant_id = ?', [clientId, tenantId]);
  return c || null;
}

/** The merchant's own failed delivery charge (% of the fee), or null for the company's */
export async function merchantFailedChargePct(tenantId, clientId) {
  const c = await chargesOf(tenantId, clientId);
  if (c?.failed_charge_pct == null) return null;
  const n = parseFloat(c.failed_charge_pct);
  return Number.isFinite(n) ? Math.min(Math.max(n, 0), 100) : null;
}

/** The merchant's own return trip fee, or null for the priced fee */
export async function merchantReturnFee(tenantId, clientId) {
  const c = await chargesOf(tenantId, clientId);
  if (c?.return_fee == null) return null;
  const n = parseFloat(c.return_fee);
  return Number.isFinite(n) && n >= 0 ? round2(n) : null;
}

async function companyFailedPct(tenantId) {
  const [row] = await query("SELECT `value` FROM settings WHERE tenant_id = ? AND `key` = 'failed_delivery_charge_pct'", [tenantId]).catch(() => []);
  const n = parseFloat(row?.value);
  return Number.isFinite(n) && n > 0 ? Math.min(n, 100) : 0;
}

/** The Prices tab: the price list, their charges, the extras, since when, and (money) is it profitable */
export async function merchantPrices(tenantId, clientId, { money = false } = {}) {
  const table = await merchantFeeTable(tenantId, clientId);
  if (!table) return null;
  const id = table.client.id;
  const [own, company, orders, [cl], [t]] = await Promise.all([
    chargesOf(tenantId, id),
    companyFailedPct(tenantId),
    query(
      `SELECT zone_id, COUNT(*) AS n FROM orders WHERE tenant_id = ? AND client_id = ? AND status <> 'cancelled'
         AND created_at >= NOW() - INTERVAL 30 DAY GROUP BY zone_id`, [tenantId, id]),
    query('SELECT UNIX_TIMESTAMP(created_at) AS ts, phone, email FROM clients WHERE id = ?', [id]),
    query('SELECT timezone, currency FROM tenants WHERE id = ?', [tenantId]),
  ]);
  const ordersBy = new Map(orders.map(o => [o.zone_id, Number(o.n)]));

  const all = table.all_zones;
  const rows = [];
  for (const z of table.zones) {
    const std = z.standard.fee == null ? null : round2(z.standard.fee);
    const mine = z.merchant ? round2(z.merchant.fee) : all ? round2(all.fee) : null;
    const n = ordersBy.get(z.zone_id) || 0;
    if (!z.zone_active && mine == null && !n) continue; // a switched off area they never used
    const pays = mine ?? std;
    rows.push({
      zone_id: z.zone_id,
      zone: z.zone_name,
      active: z.zone_active,
      standard: std,
      pays,
      own: z.merchant ? 'area' : all ? 'all' : null,
      difference: mine != null && std != null ? round2(mine - std) : null,
      added: mine != null && std == null,
      orders_30d: n,
    });
  }
  const changes = rows.filter(r => r.own && (r.added || (r.difference != null && Math.abs(r.difference) > 0.004))).length;
  const outside = ordersBy.get(null) || 0;

  // Since when: the newest of their own rules, or a change to them or to their charges in the audit log
  const ids = table.own_rule_ids || [];
  const [audit] = await query(
    `SELECT UNIX_TIMESTAMP(MAX(created_at)) AS ts FROM audit_logs
     WHERE tenant_id = ? AND ((entity_type = 'pricing_rule' AND entity_id IN (${ids.length ? ids.map(() => '?').join(',') : 'NULL'}))
       OR (entity_type = 'client' AND entity_id = ? AND action = 'client.charges'))`,
    [tenantId, ...ids, id]).catch(() => [{}]);
  const ownTs = table.own_changed_at ? Date.parse(table.own_changed_at) / 1000 : 0;
  const sinceTs = Math.max(ownTs, Number(audit?.ts) || 0);
  const hasOwn = !!(ids.length || own?.failed_charge_pct != null || own?.return_fee != null);

  // The rule their every area fee is (its extras apply with it, even none), else your standard for every area
  const extraRule = all ? { from: 'own', ...all.extras } : table.standard_all?.extras ? { from: 'standard', ...table.standard_all.extras } : null;

  return {
    merchant: { id, name: table.client.company_name || table.client.full_name, phone: cl?.phone || null, email: cl?.email || null },
    since: hasOwn ? new Date((sinceTs || Number(cl?.ts) || 0) * 1000).toISOString() : null,
    changes,
    rows,
    orders_outside_30d: outside,
    all_zones: all ? round2(all.fee) : null,
    charges: {
      failed_pct: own?.failed_charge_pct == null ? null : round2(own.failed_charge_pct),
      company_failed_pct: company,
      return_fee: own?.return_fee == null ? null : round2(own.return_fee),
    },
    extras: extraRule,
    // Their standing discount (lib/merchant-discount.js): a share of the fee or a fixed amount off every order
    discount: await merchantDiscount(tenantId, id).catch(() => null),
    profit: money ? await profitOf(tenantId, id, t?.timezone) : null,
    notices: await listNotices(tenantId, id),
    notice_rule: (() => {
      const tz = zoneOr(t?.timezone);
      return { days: NOTICE_DAYS, today: dayKey(localDate(tz, Date.now())), earliest: dayKey(localDate(tz, Date.now() + NOTICE_DAYS * DAY_MS)) };
    })(),
    currency: t?.currency || '',
    can_money: !!money,
  };
}

/** This month on the company's calendar: fees earned, driver pay for their orders, kept, the area that loses */
async function profitOf(tenantId, clientId, timezone) {
  const tz = zoneOr(timezone);
  const today = localDate(tz, Date.now());
  const from = Math.floor(localMidnight(tz, today.y, today.m, 1) / 1000);
  const [fees, [failed], pay] = await Promise.all([
    query(
      `SELECT o.zone_id, z.name AS zone, COUNT(*) AS n, COALESCE(SUM(o.delivery_fee - COALESCE(o.discount, 0)), 0) AS fees
       FROM orders o LEFT JOIN zones z ON z.id = o.zone_id
       WHERE o.tenant_id = ? AND o.client_id = ? AND o.status = 'delivered' AND o.delivered_at >= FROM_UNIXTIME(?)
       GROUP BY o.zone_id, z.name`, [tenantId, clientId, from]),
    query(
      `SELECT COALESCE(SUM(subtotal), 0) AS amount FROM invoices
       WHERE tenant_id = ? AND client_id = ? AND invoice_type = 'failed_charge' AND status NOT IN ('void', 'cancelled')
         AND created_at >= FROM_UNIXTIME(?)`, [tenantId, clientId, from]),
    query(
      `SELECT o.zone_id, COALESCE(SUM(de.net_amount), 0) AS pay FROM driver_earnings de
       JOIN orders o ON o.id = de.order_id AND o.tenant_id = de.tenant_id
       WHERE de.tenant_id = ? AND o.client_id = ? AND de.status <> 'cancelled'
         AND COALESCE(de.earning_type, 'delivery') IN ('delivery', 'pickup')
         AND de.created_at >= FROM_UNIXTIME(?)
       GROUP BY o.zone_id`, [tenantId, clientId, from]),
  ]);
  const payBy = new Map(pay.map(p => [p.zone_id, round2(p.pay)]));
  const earned = round2(fees.reduce((s, f) => s + round2(f.fees), 0) + round2(failed?.amount));
  const driverPay = round2(pay.reduce((s, p) => s + round2(p.pay), 0));
  const kept = round2(earned - driverPay);
  // The area that costs the most more than it earns, from 3 delivered orders up
  let losing = null;
  for (const f of fees) {
    const n = Number(f.n);
    const p = payBy.get(f.zone_id) || 0;
    const loss = round2(p - round2(f.fees));
    if (n >= 3 && loss > 0.004 && (!losing || loss > losing.loss)) {
      losing = { zone_id: f.zone_id, zone: f.zone || null, orders: n, loss, pay_per_order: round2(p / n), fee_per_order: round2(round2(f.fees) / n) };
    }
  }
  return {
    month: `${today.y}-${String(today.m + 1).padStart(2, '0')}`,
    earned,
    failed_charges: round2(failed?.amount),
    driver_pay: driverPay,
    kept,
    kept_pct: earned > 0 ? Math.round((kept / earned) * 1000) / 10 : null,
    losing,
  };
}

const blank = (v) => v === '' || v === null || v === undefined;

/** Admins: their own failed delivery charge (0 to 100 %) and return trip fee; blank = the company's */
export async function setMerchantCharges({ tenantId, clientId, userId = null, failedPct, returnFee }) {
  await ensureMerchantChargeColumns();
  const [c] = await query('SELECT id, failed_charge_pct, return_fee FROM clients WHERE id = ? AND tenant_id = ?', [clientId, tenantId]);
  if (!c) throw new MerchantPriceError(404, 'NOT_FOUND', 'Merchant not found');
  const next = { failed_charge_pct: c.failed_charge_pct == null ? null : round2(c.failed_charge_pct), return_fee: c.return_fee == null ? null : round2(c.return_fee) };
  if (failedPct !== undefined) {
    if (blank(failedPct)) next.failed_charge_pct = null;
    else {
      const n = Number(failedPct);
      if (!Number.isFinite(n) || n < 0 || n > 100) throw new MerchantPriceError(400, 'BAD_PCT', 'The failed delivery charge goes from 0 to 100%');
      next.failed_charge_pct = round2(n);
    }
  }
  if (returnFee !== undefined) {
    if (blank(returnFee)) next.return_fee = null;
    else {
      const n = Number(returnFee);
      if (!Number.isFinite(n) || n < 0 || n > RETURN_FEE_MAX) throw new MerchantPriceError(400, 'BAD_FEE', `The return trip fee goes from 0 to ${RETURN_FEE_MAX}`);
      next.return_fee = round2(n);
    }
  }
  const before = { failed_charge_pct: c.failed_charge_pct == null ? null : round2(c.failed_charge_pct), return_fee: c.return_fee == null ? null : round2(c.return_fee) };
  if (JSON.stringify(before) !== JSON.stringify(next)) {
    await execute('UPDATE clients SET failed_charge_pct = ?, return_fee = ? WHERE id = ? AND tenant_id = ?', [next.failed_charge_pct, next.return_fee, c.id, tenantId]);
    await logAudit({ tenantId, userId, action: 'client.charges', entityType: 'client', entityId: c.id, oldValue: before, newValue: next });
  }
  return { ...next, changed: JSON.stringify(before) !== JSON.stringify(next) };
}

/** Admins: make this merchant's own prices the same as another merchant's (their fees per area and for every area) */
export async function copyMerchantFees({ tenantId, fromId, toId, userId = null }) {
  if (!fromId || Number(fromId) === Number(toId)) throw new MerchantPriceError(400, 'BAD_SOURCE', 'Choose another merchant to copy from');
  const [from, to] = await Promise.all([merchantFeeTable(tenantId, fromId), merchantFeeTable(tenantId, toId)]);
  if (!to) throw new MerchantPriceError(404, 'NOT_FOUND', 'Merchant not found');
  if (!from) throw new MerchantPriceError(404, 'SOURCE_NOT_FOUND', 'The merchant to copy from was not found');
  const zones = to.zones.map(z => {
    const src = from.zones.find(x => x.zone_id === z.zone_id);
    return { zone_id: z.zone_id, fee: src?.merchant ? src.merchant.fee : '' };
  });
  const r = await saveMerchantFees({ tenantId, userId, clientId: to.client.id, zones, allZones: from.all_zones ? from.all_zones.fee : '' });
  if (r.status !== 200) throw new MerchantPriceError(r.status, r.body?.code || 'COPY_FAILED', r.body?.message || 'Couldn’t copy the prices');
  return { copied_from: from.client.company_name || from.client.full_name, ...r.body };
}
