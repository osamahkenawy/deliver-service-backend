/**
 * Financial Calculation Engine
 * 
 * Computes commission, VAT, and net merchant payout per order.
 * Used by order creation (POST/PUT), invoice creation, and reports.
 * 
 * Features:
 *   #60 — Commission Engine (per-order platform commission)
 *   #61 — VAT Auto-Application
 *   #62 — Net Merchant Payout Calculation
 */
import pool, { query, execute } from './database.js';
import { roadDistance } from './pricing.js';
import { validTimeZone, localDate, localMidnight, dayKey } from './report-period.js';

const round2 = (v) => Math.round((parseFloat(v) || 0) * 100) / 100;
/** Vehicle types a per km rate can be set for (release 2.1f-b, DRIVERPAY.md D111) */
export const DRIVER_VEHICLES = ['motorcycle', 'bicycle', 'car', 'van', 'truck'];
const jsonOf = (v) => { if (v && typeof v === 'object') return v; try { return JSON.parse(String(v ?? '')); } catch { return null; } };
/** settings driver_km_rates: { vehicle: rate per km } (only known vehicles, more than 0) */
export function kmRatesOf(v) {
  const o = jsonOf(v) || {};
  const out = {};
  for (const k of DRIVER_VEHICLES) { const n = Number(o[k]); if (Number.isFinite(n) && n > 0 && n <= 10000) out[k] = round2(n); }
  return out;
}
/** settings driver_weekly_bonus: { amount, deliveries } (null when not set) */
export function weeklyBonusOf(v) {
  const o = jsonOf(v);
  const amount = Number(o?.amount); const deliveries = Number(o?.deliveries);
  if (!(Number.isFinite(amount) && amount > 0 && amount <= 10000000) || !(Number.isInteger(deliveries) && deliveries >= 1 && deliveries <= 100000)) return null;
  return { amount: round2(amount), deliveries };
}

// Every earning keeps the rule it was paid by (D111): driver_earnings.rule, JSON such as {"t":"km","r":1.2,"km":12.4,"v":"motorcycle"}
let ruleColumn = null;
export function ensureEarningRule() {
  if (!ruleColumn) {
    ruleColumn = (async () => {
      const [c] = await query("SHOW COLUMNS FROM driver_earnings LIKE 'rule'");
      if (!c) await execute('ALTER TABLE driver_earnings ADD COLUMN rule VARCHAR(160) NULL').catch((e) => { if (e.code !== 'ER_DUP_FIELDNAME') throw e; });
    })().catch((e) => { ruleColumn = null; throw e; });
  }
  return ruleColumn;
}

/**
 * Load financial config for a tenant from the settings table.
 * Returns an object with defaults for any missing keys.
 */
export async function getFinancialConfig(tenantId) {
  const rows = await query(
    "SELECT `key`, `value`, `type` FROM settings WHERE tenant_id = ? AND `key` IN ('platform_commission_percent','vat_enabled','vat_rate','vat_number','apply_vat_on_delivery_fee','apply_vat_on_cod','payment_gateway_fee_pct','free_delivery_min_order','late_settlement_fee_pct','driver_earning_type','driver_earning_rate','driver_earning_cod_pct','driver_pickup_earning','driver_km_rates','driver_weekly_bonus')",
    [tenantId]
  );

  const parsed = {};
  for (const row of rows) {
    try {
      if (row.type === 'boolean') parsed[row.key] = row.value === 'true';
      else if (row.type === 'number') parsed[row.key] = Number(row.value);
      else parsed[row.key] = row.value;
    } catch {
      parsed[row.key] = row.value;
    }
  }

  return {
    // Commission (Settings › Delivery). The old "Driver Commission %" it fell back to was moved here
    // at startup (lib/order-lifecycle.js oneCommissionField); driver pay is driver_earning_*.
    commissionPercent: parsed.platform_commission_percent ?? 0,
    vatEnabled: parsed.vat_enabled ?? false,
    vatRate: parsed.vat_rate ?? 5,           // UAE default 5%
    vatNumber: parsed.vat_number ?? '',
    applyVatOnDeliveryFee: parsed.apply_vat_on_delivery_fee ?? true,
    applyVatOnCod: parsed.apply_vat_on_cod ?? false,
    // #75 — payment gateway fee percentage
    paymentGatewayFeePct: parsed.payment_gateway_fee_pct ?? 0,
    // #65 — free delivery threshold
    freeDeliveryMinOrder: parsed.free_delivery_min_order ?? 0,
    // #109 — late settlement fee
    lateSettlementFeePct: parsed.late_settlement_fee_pct ?? 0,
    // #201 — driver earning config
    driverEarningType: parsed.driver_earning_type ?? 'fixed',        // 'fixed' | 'percentage'
    driverEarningRate: parsed.driver_earning_rate ?? 0,              // fixed AED amount or % of delivery fee
    driverEarningCodPct: parsed.driver_earning_cod_pct ?? 0,        // % of COD amount driver earns (usually 0)
    // Pickup commission: a fixed amount for each pickup (blank = none); paid on top of the delivery pay
    // when the same driver does both
    driverPickupEarning: Number(parsed.driver_pickup_earning) > 0 ? Number(parsed.driver_pickup_earning) : 0,
    // Release 2.1f-b (D111): a rate per km for each vehicle type, and a weekly bonus at a number of deliveries
    driverKmRates: kmRatesOf(parsed.driver_km_rates),
    driverWeeklyBonus: weeklyBonusOf(parsed.driver_weekly_bonus),
  };
}

/**
 * Compute all financial fields for an order.
 * 
 * @param {object} params
 * @param {number} params.deliveryFee   — gross delivery fee
 * @param {number} params.discount      — discount amount
 * @param {number} params.codAmount     — COD amount (if method is cod)
 * @param {object} params.config        — from getFinancialConfig()
 * 
 * @returns {{ commissionRate, commissionAmount, vatRate, vatAmount, platformFee, totalAmount, netPayable }}
 */
export function computeOrderFinancials({ deliveryFee = 0, discount = 0, codAmount = 0, config }) {
  const fee = Math.max(0, deliveryFee);
  const disc = Math.max(0, discount);

  // ── Commission ──────────────────────────────────────────
  const commissionRate = config.commissionPercent || 0;
  // Commission is % of the delivery fee (after discount)
  const taxableBase = Math.max(0, fee - disc);
  const commissionAmount = commissionRate > 0
    ? Math.round(taxableBase * (commissionRate / 100) * 100) / 100
    : 0;

  // ── VAT ──────────────────────────────────────────────────
  let vatRate = 0;
  let vatAmount = 0;
  if (config.vatEnabled) {
    vatRate = config.vatRate || 0;
    // VAT applies on the delivery fee (after discount) by default
    let vatBase = 0;
    if (config.applyVatOnDeliveryFee) {
      vatBase += taxableBase;
    }
    // Optionally apply VAT on COD amount too (less common)
    if (config.applyVatOnCod) {
      vatBase += codAmount;
    }
    vatAmount = vatRate > 0
      ? Math.round(vatBase * (vatRate / 100) * 100) / 100
      : 0;
  }

  // ── Platform fee (fixed, if configured in future) ────────
  const platformFee = 0; // Reserved for future use

  // ── #75 Payment gateway fee ──────────────────────────────
  const gatewayFeePct = config.paymentGatewayFeePct || 0;
  const paymentGatewayFee = gatewayFeePct > 0
    ? Math.round(taxableBase * (gatewayFeePct / 100) * 100) / 100
    : 0;

  // ── Total amount — what the customer/merchant sees ──────
  const totalAmount = Math.round((taxableBase + vatAmount) * 100) / 100;

  // ── Net payable to merchant ──────────────────────────────
  // Net = delivery fee - discount - commission - platform fee - gateway fee
  // (VAT is collected and remitted, not part of merchant net)
  const netPayable = Math.round((taxableBase - commissionAmount - platformFee - paymentGatewayFee) * 100) / 100;

  return {
    commissionRate,
    commissionAmount,
    vatRate,
    vatAmount,
    platformFee,
    totalAmount,
    netPayable,
  };
}

/**
 * #65 — Check if order qualifies for free delivery.
 * @param {number} tenantId
 * @param {number} orderSubtotal — the merchandise value of the order (not delivery fee)
 * @returns {Promise<{ freeDelivery: boolean, threshold: number }>}
 */
export async function checkFreeDelivery(tenantId, orderSubtotal) {
  try {
    const [row] = await query(
      "SELECT `value` FROM settings WHERE tenant_id = ? AND `key` = 'free_delivery_min_order'",
      [tenantId]
    );
    const threshold = row ? parseFloat(row.value) || 0 : 0;
    if (threshold > 0 && orderSubtotal >= threshold) {
      return { freeDelivery: true, threshold };
    }
    return { freeDelivery: false, threshold };
  } catch {
    return { freeDelivery: false, threshold: 0 };
  }
}

/**
 * #77 — Get custom delivery fee for a specific client/merchant.
 * Returns null if no custom fee is configured, meaning use default.
 * @param {number} tenantId
 * @param {number} clientId
 * @returns {Promise<number|null>}
 */
export async function getClientCustomDeliveryFee(tenantId, clientId) {
  try {
    const [row] = await query(
      "SELECT custom_delivery_fee FROM clients WHERE id = ? AND tenant_id = ? AND custom_delivery_fee IS NOT NULL",
      [clientId, tenantId]
    );
    if (row && row.custom_delivery_fee !== null) {
      return parseFloat(row.custom_delivery_fee);
    }
  } catch { /* column may not exist */ }
  return null;
}

/**
 * #78 — Get city-specific pricing rule.
 * Checks if a pricing rule exists for the given city/emirate.
 * @param {number} tenantId
 * @param {string} city — recipient city or emirate
 * @returns {Promise<{ base_price: number, price_per_km: number }|null>}
 */
export async function getCityPricing(tenantId, city) {
  if (!city) return null;
  try {
    const [rule] = await query(
      `SELECT base_price, price_per_km, min_price, max_price FROM pricing_rules
       WHERE tenant_id = ? AND is_active = TRUE AND client_type = ?
       ORDER BY priority DESC, id DESC LIMIT 1`,
      [tenantId, city.toLowerCase()]
    );
    if (rule) return rule;
  } catch { /* ignore */ }
  return null;
}

/**
 * #84 — Get category-specific commission rate if configured.
 * Falls back to the tenant default rate.
 * @param {number} tenantId
 * @param {string|null} category
 * @param {string|null} orderType
 * @returns {Promise<number>} commission rate percentage
 */
export async function getCategoryCommissionRate(tenantId, category, orderType) {
  try {
    const rules = await query(
      `SELECT rate FROM commission_rules
       WHERE tenant_id = ? AND is_active = TRUE
         AND (category = ? OR category IS NULL)
         AND (order_type = ? OR order_type IS NULL)
       ORDER BY category DESC, order_type DESC
       LIMIT 1`,
      [tenantId, category || null, orderType || null]
    );
    if (rules.length) return parseFloat(rules[0].rate);
  } catch { /* table may not exist */ }
  return null; // caller should fall back to default
}

/**
 * #100 — Get tiered commission rate based on merchant order volume.
 * @param {number} tenantId
 * @param {number} clientId
 * @returns {Promise<number|null>} commission rate or null if no tiers
 */
export async function getTieredCommissionRate(tenantId, clientId) {
  try {
    // Count orders this month for the client
    const [{ count }] = await query(
      `SELECT COUNT(*) as count FROM orders
       WHERE tenant_id = ? AND client_id = ?
       AND MONTH(created_at) = MONTH(CURDATE()) AND YEAR(created_at) = YEAR(CURDATE())`,
      [tenantId, clientId]
    );
    const tiers = await query(
      `SELECT rate FROM commission_tiers
       WHERE tenant_id = ? AND is_active = TRUE
       AND min_orders <= ? AND (max_orders IS NULL OR max_orders >= ?)
       ORDER BY min_orders DESC LIMIT 1`,
      [tenantId, count, count]
    );
    if (tiers.length) return parseFloat(tiers[0].rate);
  } catch { /* table may not exist */ }
  return null;
}

/**
 * #201 — Compute how much a driver earns for a single delivery.
 *
 * Earning types:
 *   'fixed'      — flat rate per delivery (e.g. AED 17 per order)
 *   'percentage'  — % of the order's delivery fee
 *
 * @param {object} params
 * @param {number} params.deliveryFee — the order's delivery fee
 * @param {number} params.codAmount   — COD amount (driver may earn % of COD handling)
 * @param {object} params.config      — from getFinancialConfig()
 * @returns {{ baseAmount: number, codBonus: number, netEarning: number }}
 */
/**
 * A driver's own commission, when the driver form sets one (drivers.pay_type / pay_rate / pay_pickup;
 * empty = the company's Settings › Delivery rates): { delivery: config overrides, pickup: amount|null }.
 */
export async function driverRates(tenantId, driverId) {
  try {
    const [d] = await query('SELECT pay_type, pay_rate, pay_pickup, vehicle_type FROM drivers WHERE id = ? AND tenant_id = ?', [driverId, tenantId]);
    const own = !!(d && d.pay_rate != null);
    const delivery = own
      ? { driverEarningType: d.pay_type === 'percentage' ? 'percentage' : 'fixed', driverEarningRate: Number(d.pay_rate) }
      : {};
    return { delivery, own, pickup: d && d.pay_pickup != null ? Number(d.pay_pickup) : null, vehicle: d?.vehicle_type || null };
  } catch {
    return { delivery: {}, own: false, pickup: null, vehicle: null }; // columns not there yet (lib/driver-settlements.js adds them)
  }
}

/** The rule a delivery earning was paid by (fixed or % of the fee; o = the driver's own rate, c = % of the COD) */
function deliveryRule(config, deliveryFee, own) {
  const pct = config.driverEarningType === 'percentage';
  const rule = { t: pct ? 'pct' : 'fixed', r: round2(config.driverEarningRate) };
  if (pct) rule.f = round2(deliveryFee);
  if (own) rule.o = 1;
  return rule;
}

/**
 * The road distance of an order, pickup to drop off (D112): kept on the order (orders.calculated_distance_km) the
 * first time, then reused. Pickup = the order's sender pin, else the merchant's, else the company's. The same road
 * maps as pricing (lib/pricing.js roadDistance; a straight line estimate when the routing service is down).
 * Returns { km, estimated } or null when the order has no pins.
 */
export async function orderKm(tenantId, orderId) {
  const [o] = await query(
    `SELECT o.calculated_distance_km, o.sender_lat, o.sender_lng, o.recipient_lat, o.recipient_lng,
            c.latitude AS c_lat, c.longitude AS c_lng, t.company_lat, t.company_lng
     FROM orders o LEFT JOIN clients c ON c.id = o.client_id AND c.tenant_id = o.tenant_id LEFT JOIN tenants t ON t.id = o.tenant_id
     WHERE o.id = ? AND o.tenant_id = ?`, [orderId, tenantId]);
  if (!o) return null;
  if (Number(o.calculated_distance_km) > 0) return { km: round2(o.calculated_distance_km), estimated: false };
  const num = (v) => (v == null || v === '' ? NaN : Number(v));
  const point = (a, b) => { const p = [num(a), num(b)]; return p.every(Number.isFinite) && !(p[0] === 0 && p[1] === 0) ? p : null; };
  const pick = point(o.sender_lat, o.sender_lng) || point(o.c_lat, o.c_lng) || point(o.company_lat, o.company_lng);
  const drop = point(o.recipient_lat, o.recipient_lng);
  if (!pick || !drop) return null;
  const rd = await roadDistance(pick[0], pick[1], drop[0], drop[1]);
  if (!rd || !(rd.km > 0)) return null;
  const km = round2(rd.km);
  await execute('UPDATE orders SET calculated_distance_km = ? WHERE id = ? AND tenant_id = ? AND calculated_distance_km IS NULL', [km, orderId, tenantId])
    .catch(e => console.error('[orderKm] keep distance:', e.message));
  return { km, estimated: !!rd.estimated };
}

/** An earning row with the rule it was paid by */
async function insertEarning(conn, row) {
  await ensureEarningRule();
  const sql = `INSERT INTO driver_earnings (tenant_id, driver_id, order_id, earning_type, base_amount, bonus, deductions, net_amount, status, notes, rule)
               VALUES (?, ?, ?, ?, ?, ?, 0, ?, 'pending', ?, ?)`;
  const params = [row.tenantId, row.driverId, row.orderId ?? null, row.type, row.base, row.bonus || 0, row.net, row.notes ?? null,
    row.rule ? JSON.stringify(row.rule).slice(0, 160) : null];
  if (conn) return (await conn.query(sql, params))[0];
  return execute(sql, params);
}

/**
 * The weekly bonus (D111): once a driver reaches the company's number of deliveries in a week (Monday to Sunday on the
 * company's calendar), the bonus is added to that week once (an admin can cancel it; it is not added again).
 */
export async function recordWeeklyBonus({ tenantId, driverId, config = null, nowMs = Date.now() }) {
  const cfg = config || await getFinancialConfig(tenantId);
  const wb = cfg.driverWeeklyBonus;
  if (!wb || !driverId) return null;
  const [t] = await query('SELECT timezone FROM tenants WHERE id = ?', [tenantId]);
  const tz = t?.timezone && validTimeZone(t.timezone) === t.timezone ? t.timezone : 'UTC';
  const today = localDate(tz, nowMs);
  const back = (new Date(Date.UTC(today.y, today.m, today.d)).getUTCDay() + 6) % 7; // days since Monday
  const from = localMidnight(tz, today.y, today.m, today.d - back);
  const to = localMidnight(tz, today.y, today.m, today.d - back + 7);
  const weekDay = dayKey(localDate(tz, from + 3600000));
  const [n] = await query(
    `SELECT COUNT(*) AS n FROM orders WHERE tenant_id = ? AND driver_id = ? AND status = 'delivered'
       AND delivered_at >= FROM_UNIXTIME(?) AND delivered_at < FROM_UNIXTIME(?)`, [tenantId, driverId, Math.floor(from / 1000), Math.floor(to / 1000)]);
  if ((Number(n?.n) || 0) < wb.deliveries) return null;
  await ensureEarningRule();
  const rule = JSON.stringify({ t: 'week_bonus', a: wb.amount, n: wb.deliveries, w: weekDay });
  const conn = await pool.getConnection();
  try {
    await conn.query('SELECT GET_LOCK(?, 5)', [`weekly-bonus-${tenantId}-${driverId}`]);
    const [r] = await conn.query(
      `INSERT INTO driver_earnings (tenant_id, driver_id, order_id, earning_type, base_amount, bonus, deductions, net_amount, status, notes, rule)
       SELECT ?, ?, NULL, 'bonus', ?, 0, 0, ?, 'pending', ?, ? FROM DUAL
       WHERE NOT EXISTS (SELECT 1 FROM driver_earnings WHERE tenant_id = ? AND driver_id = ? AND earning_type = 'bonus' AND rule LIKE ?)`,
      [tenantId, driverId, wb.amount, wb.amount, `Weekly bonus, ${wb.deliveries} deliveries`, rule, tenantId, driverId, `%"t":"week_bonus"%"w":"${weekDay}"%`]);
    return r.affectedRows ? { id: r.insertId, net_amount: wb.amount, week: weekDay } : null;
  } finally {
    await conn.query('SELECT RELEASE_LOCK(?)', [`weekly-bonus-${tenantId}-${driverId}`]).catch(() => {});
    conn.release();
  }
}

export function computeDriverEarning({ deliveryFee = 0, codAmount = 0, config }) {
  const type = config.driverEarningType || 'fixed';
  const rate = parseFloat(config.driverEarningRate) || 0;
  const codPct = parseFloat(config.driverEarningCodPct) || 0;

  let baseAmount = 0;
  if (rate > 0) {
    if (type === 'percentage') {
      // Driver earns a percentage of the delivery fee
      baseAmount = Math.round(deliveryFee * (rate / 100) * 100) / 100;
    } else {
      // Fixed amount per delivery
      baseAmount = rate;
    }
  }
  // No rate set: no automatic earning (it used to credit the driver the whole customer fee).
  // Companies paying the full fee set "Percentage, 100" in Settings › Delivery › Driver Earnings.

  // Optional COD handling bonus (% of COD amount)
  const codBonus = codPct > 0 && codAmount > 0
    ? Math.round(codAmount * (codPct / 100) * 100) / 100
    : 0;

  const netEarning = Math.round((baseAmount + codBonus) * 100) / 100;

  return { baseAmount, codBonus, netEarning };
}

/**
 * #201 — Auto-record a driver earning when an order is delivered.
 * Skips if earning already exists for this order+driver, or if rate is 0.
 *
 * @param {object} params
 * @param {number} params.tenantId
 * @param {number} params.driverId
 * @param {number} params.orderId
 * @param {number} params.deliveryFee
 * @param {number} params.codAmount
 * @returns {Promise<{ id: number, net_amount: number }|null>}
 */
export async function recordDriverEarning({ tenantId, driverId, orderId, deliveryFee = 0, codAmount = 0, weeklyBonus = true }) {
  try {
    // One delivery earning per order (a pickup commission on the same order is another type and
    // must not stop it)
    const [existing] = await query(
      "SELECT id FROM driver_earnings WHERE order_id = ? AND tenant_id = ? AND COALESCE(earning_type, 'delivery') = 'delivery' AND status <> 'cancelled'",
      [orderId, tenantId]
    );
    if (existing) return null; // already recorded

    const company = await getFinancialConfig(tenantId);
    const rates = await driverRates(tenantId, driverId);
    const config = { ...company, ...rates.delivery };
    let { baseAmount, codBonus, netEarning } = computeDriverEarning({ deliveryFee, codAmount, config });
    let rule = deliveryRule(config, deliveryFee, rates.own);
    // Per km for the driver's vehicle (D111, D112), unless the driver has their own rate. No distance: the company's rule.
    const kmRate = !rates.own && rates.vehicle ? company.driverKmRates?.[rates.vehicle] : null;
    if (kmRate) {
      const km = await orderKm(tenantId, orderId).catch((e) => { console.error('[recordDriverEarning] distance:', e.message); return null; });
      if (km) {
        baseAmount = round2(km.km * kmRate);
        netEarning = round2(baseAmount + codBonus);
        rule = { t: 'km', r: kmRate, km: km.km, v: rates.vehicle, ...(km.estimated ? { est: 1 } : {}) };
      } else rule.nokm = 1;
    }
    if (codBonus > 0) rule.c = round2(config.driverEarningCodPct);

    let out = null;
    if (netEarning > 0) {
      const result = await insertEarning(null, { tenantId, driverId, orderId, type: 'delivery', base: baseAmount, bonus: codBonus, net: netEarning, rule });
      out = { id: result.insertId, net_amount: netEarning, rule };
    }
    if (weeklyBonus) await recordWeeklyBonus({ tenantId, driverId, config: company }).catch(e => console.error('[recordDriverEarning] weekly bonus:', e.message));
    return out;
  } catch (e) {
    console.error('[recordDriverEarning] Error:', e.message);
    return null;
  }
}

/**
 * The pickup commission for an order, once (Settings › Delivery: a fixed amount per pickup; blank =
 * none). Written when the order is picked up, for the driver who collected it, whatever the
 * delivery pay is (a driver who picks up and delivers earns both).
 *
 * @returns {Promise<{ id: number, net_amount: number }|null>}
 */
export async function recordPickupEarning({ tenantId, driverId, orderId }) {
  try {
    if (!driverId || !orderId) return null;
    const config = await getFinancialConfig(tenantId);
    const own = (await driverRates(tenantId, driverId)).pickup;
    const amount = Math.round((Number(own ?? config.driverPickupEarning) || 0) * 100) / 100;
    if (!(amount > 0)) return null;
    const [existing] = await query(
      "SELECT id FROM driver_earnings WHERE order_id = ? AND tenant_id = ? AND earning_type = 'pickup' AND status <> 'cancelled'",
      [orderId, tenantId]
    );
    if (existing) return null;
    const result = await insertEarning(null, { tenantId, driverId, orderId, type: 'pickup', base: amount, net: amount, notes: 'Pickup commission',
      rule: { t: 'pickup', r: amount, ...(own != null ? { o: 1 } : {}) } });
    return { id: result.insertId, net_amount: amount };
  } catch (e) {
    console.error('[recordPickupEarning] Error:', e.message);
    return null;
  }
}
