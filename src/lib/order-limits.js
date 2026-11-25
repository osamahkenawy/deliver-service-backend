/**
 * Settings › Delivery limits: the most COD one stop may carry and the heaviest package. Both
 * were saved and shown but never checked, so a 50,000 COD order went through a 5,000 limit.
 * Blank or 0 = no limit. Checked when an order is created or edited from the dashboard, the
 * merchant portal (one by one and in bulk) and the API.
 */
import { query } from './database.js';

const num = (v) => { const n = parseFloat(v); return Number.isFinite(n) ? n : 0; };
const round2 = (n) => Math.round(n * 100) / 100;
const money = (n) => n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export async function orderLimits(tenantId) {
  const rows = await query(
    "SELECT `key`, `value` FROM settings WHERE tenant_id = ? AND `key` IN ('max_cod_amount', 'max_weight_kg')",
    [tenantId]
  );
  const get = (k) => num(rows.find(r => r.key === k)?.value);
  return { maxCod: get('max_cod_amount'), maxWeight: get('max_weight_kg') };
}

// A stop: the packages sharing a stop number, else a recipient (as POST /orders groups them)
const stopKey = (p, order) => (p.stop_seq ? `#${p.stop_seq}` : [
  p.recipient_name || order.recipient_name, p.recipient_phone || order.recipient_phone,
  p.recipient_address || p.address || order.recipient_address,
].map(v => String(v ?? '').trim().toLowerCase()).join('|'));

/**
 * null when the order is within the limits, else { status: 400, code, message, limit, value }.
 * @param order     { payment_method, cod_amount, weight_kg, recipient_name, recipient_phone, recipient_address }
 * @param packages  the packages sent with it (each may have its own payment_method, cod_amount, weight_kg, stop_seq)
 * @param opts.limits  orderLimits() already read (bulk imports read it once)
 */
export async function orderLimitError(tenantId, order, packages = [], { limits = null, currency = null } = {}) {
  const { maxCod, maxWeight } = limits || await orderLimits(tenantId);
  if (!(maxCod > 0) && !(maxWeight > 0)) return null;
  const tenantCurrency = async () => currency
    || (await query('SELECT currency FROM tenants WHERE id = ?', [tenantId]).catch(() => []))[0]?.currency || 'AED';
  const pkgs = Array.isArray(packages) ? packages.filter(Boolean) : [];
  const orderPay = order.payment_method || 'cod';

  if (maxCod > 0) {
    let most = 0;
    if (pkgs.length) {
      const byStop = new Map();
      for (const p of pkgs) {
        if ((p.payment_method || orderPay) !== 'cod') continue;
        const k = stopKey(p, order);
        byStop.set(k, (byStop.get(k) || 0) + num(p.cod_amount));
      }
      most = byStop.size ? Math.max(...byStop.values()) : 0;
    }
    // Packages carrying no amounts of their own: the order's
    if (most === 0 && orderPay === 'cod') most = num(order.cod_amount);
    if (round2(most) > round2(maxCod)) {
      const cur = await tenantCurrency();
      return {
        status: 400, code: 'COD_LIMIT', limit: maxCod, value: round2(most),
        message: `COD of ${cur} ${money(most)} is above the ${cur} ${money(maxCod)} limit for one stop`,
      };
    }
  }

  if (maxWeight > 0) {
    const weights = pkgs.length ? pkgs.map(p => num(p.weight_kg)) : [num(order.weight_kg)];
    if (pkgs.length === 1 && !(weights[0] > 0)) weights[0] = num(order.weight_kg);
    const heaviest = Math.max(0, ...weights);
    if (heaviest > maxWeight) {
      return {
        status: 400, code: 'WEIGHT_LIMIT', limit: maxWeight, value: heaviest,
        message: `A package of ${heaviest} kg is above the ${maxWeight} kg limit per package`,
      };
    }
  }
  return null;
}

/** The JSON a route answers with when orderLimitError() refused the order */
export const limitResponse = (err) => ({ success: false, code: err.code, message: err.message, limit: err.limit, value: err.value });
