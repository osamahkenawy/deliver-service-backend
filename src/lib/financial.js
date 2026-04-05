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
import { query, execute } from './database.js';

/**
 * Load financial config for a tenant from the settings table.
 * Returns an object with defaults for any missing keys.
 */
export async function getFinancialConfig(tenantId) {
  const rows = await query(
    "SELECT `key`, `value`, `type` FROM settings WHERE tenant_id = ? AND `key` IN ('platform_commission_percent','vat_enabled','vat_rate','vat_number','apply_vat_on_delivery_fee','apply_vat_on_cod','driver_commission_percent','payment_gateway_fee_pct','free_delivery_min_order','late_settlement_fee_pct','driver_earning_type','driver_earning_rate','driver_earning_cod_pct')",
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
    // Commission: use platform_commission_percent first, fall back to driver_commission_percent
    commissionPercent: parsed.platform_commission_percent ?? parsed.driver_commission_percent ?? 0,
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
       ORDER BY id DESC LIMIT 1`,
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
  } else {
    // No earning rate configured — driver earns the full delivery fee
    baseAmount = deliveryFee;
  }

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
export async function recordDriverEarning({ tenantId, driverId, orderId, deliveryFee = 0, codAmount = 0 }) {
  try {
    // Check if earning already recorded for this order
    const [existing] = await query(
      'SELECT id FROM driver_earnings WHERE order_id = ? AND driver_id = ? AND tenant_id = ?',
      [orderId, driverId, tenantId]
    );
    if (existing) return null; // already recorded

    const config = await getFinancialConfig(tenantId);
    const { baseAmount, codBonus, netEarning } = computeDriverEarning({ deliveryFee, codAmount, config });

    if (netEarning <= 0) return null; // no earning configured

    const result = await execute(
      `INSERT INTO driver_earnings (tenant_id, driver_id, order_id, earning_type, base_amount, bonus, deductions, net_amount, status)
       VALUES (?, ?, ?, 'delivery', ?, ?, 0, ?, 'pending')`,
      [tenantId, driverId, orderId, baseAmount, codBonus, netEarning]
    );

    return { id: result.insertId, net_amount: netEarning };
  } catch (e) {
    console.error('[recordDriverEarning] Error:', e.message);
    return null;
  }
}
