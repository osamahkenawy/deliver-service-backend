/**
 * Delivery fee from the tenant's pricing rules.
 *
 * quoteDeliveryFee is the rule engine (POST /api/pricing/calculate uses it as is). priceDelivery
 * wraps it with what an order knows (zone or drop-off pin, client, pickup point) and is what every
 * order path prices with: the admin wizard's quotes, merchant orders and imports, and admin / API
 * orders sent without a fee.
 *
 * Rule precedence (mirrored in the Pricing page): zone-specific beats "All Zones", then an exact
 * client type beats "all", then the higher priority wins, then the newest rule.
 */
import { query } from './database.js';
import { getRoadDistance } from './routing.js';
import { distanceMeters } from './geo.js';
import { detectZone } from './zone-detect.js';

// Straight-line distance x this ~ road distance. Only used when the routing service can't answer.
const ROAD_FACTOR = 1.3;
// A straight line longer than this is a misplaced pin, not a delivery: no estimate
const MAX_ESTIMATE_KM = 300;
// Pricing waits this long for the routing service, and after it fails skips it for a while so
// every quote (or import row) doesn't wait out the timeout too.
const ROUTING_TIMEOUT_MS = 3000;
const ROUTING_COOLDOWN_MS = 30000;
let routingDownUntil = 0;

// Road distance for per-km pricing: the routing service's answer, else the straight line x
// ROAD_FACTOR (estimated). A point the routing map can't place (another country, the sea) gets
// no distance rather than a guess. Returns null when there is no distance.
export async function roadDistance(aLat, aLng, bLat, bLng) {
  if (![aLat, aLng, bLat, bLng].every(Number.isFinite)) return null;
  if (Math.abs(aLat) > 90 || Math.abs(bLat) > 90 || Math.abs(aLng) > 180 || Math.abs(bLng) > 180) return null; // not a real point
  if (Date.now() >= routingDownUntil) {
    try {
      const rd = await getRoadDistance(aLat, aLng, bLat, bLng, { timeoutMs: ROUTING_TIMEOUT_MS });
      return { km: rd.distance_km, eta: rd.duration_min, estimated: false };
    } catch (err) {
      if (err.unroutable) return null;
      routingDownUntil = Date.now() + ROUTING_COOLDOWN_MS;
      console.warn(`[Pricing] Routing service unavailable (${err.message}); straight-line estimates for ${ROUTING_COOLDOWN_MS / 1000}s`);
    }
  }
  const km = distanceMeters(aLat, aLng, bLat, bLng) / 1000 * ROAD_FACTOR;
  if (!(km > 0) || km > MAX_ESTIMATE_KM) return null;
  return { km: Math.round(km * 100) / 100, eta: null, estimated: true };
}

// Order types that pay the rule's express surcharge
export const EXPRESS_ORDER_TYPES = ['express', 'same_day'];

// Client types a pricing rule can target (besides 'all'). clients.type 'other' has no rule type,
// so those clients only match 'all' rules.
export const PRICING_CLIENT_TYPES = ['individual', 'business', 'vip', 'ecommerce', 'restaurant', 'corporate'];

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

// Day of week (0 = Sunday) and hour in the tenant's timezone: surge windows are local times, and the
// server runs on UTC. Falls back to the server clock when the tenant has no valid timezone.
async function tenantClock(tenantId) {
  const now = new Date();
  try {
    const [tenant] = await query('SELECT timezone FROM tenants WHERE id = ?', [tenantId]);
    if (tenant?.timezone) {
      const parts = Object.fromEntries(
        new Intl.DateTimeFormat('en-US', { timeZone: tenant.timezone, weekday: 'short', hour: 'numeric', hourCycle: 'h23' })
          .formatToParts(now).map(p => [p.type, p.value])
      );
      const dayOfWeek = WEEKDAYS.indexOf(parts.weekday);
      const hour = parseInt(parts.hour, 10);
      if (dayOfWeek >= 0 && hour >= 0 && hour <= 23) return { dayOfWeek, hour };
    }
  } catch { /* unknown timezone name or no tenants row — use the server clock */ }
  return { dayOfWeek: now.getDay(), hour: now.getHours() };
}

/**
 * @param {number} tenantId
 * @param {Object} input - { zone_id, client_id, order_type, weight_kg, cod_amount, client_type, distance_km,
 *                           order_subtotal, pickup_lat, pickup_lng, delivery_lat, delivery_lng }
 * @returns {Promise<null|{fee:number, breakdown:Object, free_delivery:boolean, rule:Object, eta_min:number|null,
 *          distance_missing:boolean, distance_estimated:boolean}>} null when no active rule matches.
 *          distance_missing: the rule charges per km but there is no distance (no pins, or a pin the
 *          routing map can't place), so the fee lacks that part. distance_estimated: the routing service
 *          was unreachable, so the distance is the straight line x ROAD_FACTOR.
 */
export async function quoteDeliveryFee(tenantId, input = {}) {
  const { zone_id, order_type, weight_kg, cod_amount, client_type, distance_km,
          order_subtotal, pickup_lat, pickup_lng, delivery_lat, delivery_lng } = input;
  // A merchant's own rule comes first (their zone's, then their every-zone one), then the general
  // rules: zone before every zone, client type before all, then priority, then the newest
  const rules = await query(
    `SELECT * FROM pricing_rules WHERE tenant_id = ? AND is_active = TRUE
     AND (client_id = ? OR client_id IS NULL)
     AND (zone_id = ? OR zone_id IS NULL)
     AND (client_type = ? OR client_type = 'all')
     ORDER BY (client_id IS NULL) ASC, (zone_id IS NULL) ASC, (client_type = 'all') ASC, priority DESC, id DESC LIMIT 1`,
    [tenantId, parseInt(input.client_id) || null, zone_id || null, client_type || 'all']
  );
  if (!rules.length) return null;
  const rule = rules[0];
  let fee = parseFloat(rule.base_price) || 0;
  const breakdown = { base: fee };

  // Distance-based pricing: use provided distance_km, or compute via OSRM (only when the rule
  // charges per km, so quotes for flat-rate rules never wait on the routing service)
  const pkm = parseFloat(rule.price_per_km) || 0;
  let dist = parseFloat(distance_km) || 0;
  let etaMin = null;
  let distanceEstimated = false;
  if (dist === 0 && pkm > 0 && pickup_lat && pickup_lng && delivery_lat && delivery_lng) {
    const rd = await roadDistance(...[pickup_lat, pickup_lng, delivery_lat, delivery_lng].map(parseFloat));
    if (rd) {
      dist = rd.km;
      etaMin = rd.eta;
      distanceEstimated = rd.estimated;
    }
  }
  if (dist > 0 && pkm > 0) {
    const distFee = Math.round(dist * pkm * 100) / 100;
    fee += distFee;
    breakdown.distance = distFee;
    breakdown.distance_km = dist;
  }

  // Weight-based pricing
  const wkg = parseFloat(weight_kg) || 0;
  const ppkg = parseFloat(rule.price_per_kg) || 0;
  if (wkg > 0 && ppkg > 0) {
    const wFee = Math.round(wkg * ppkg * 100) / 100;
    fee += wFee;
    breakdown.weight = wFee;
    breakdown.weight_kg = wkg;
  }

  // Express surcharge
  if (EXPRESS_ORDER_TYPES.includes(order_type)) {
    const surcharge = parseFloat(rule.express_surcharge) || 0;
    if (surcharge > 0) {
      fee += surcharge;
      breakdown.express_surcharge = surcharge;
    }
  }

  // COD fee
  const cod = parseFloat(cod_amount) || 0;
  const codPct = parseFloat(rule.cod_fee_pct) || 0;
  if (cod > 0 && codPct > 0) {
    const codFee = Math.round(cod * codPct / 100 * 100) / 100;
    fee += codFee;
    breakdown.cod_fee = codFee;
  }

  // Surge pricing multiplier
  try {
    const { dayOfWeek, hour } = await tenantClock(tenantId);
    const surgeRules = await query(
      `SELECT multiplier FROM surge_rules
       WHERE tenant_id = ? AND is_active = TRUE
         AND (day_of_week IS NULL OR day_of_week = ?)
         AND start_hour <= ? AND end_hour >= ?
         AND (zone_id IS NULL OR zone_id = ?)
       ORDER BY multiplier DESC LIMIT 1`,
      [tenantId, dayOfWeek, hour, hour, zone_id || 0]
    );
    if (surgeRules.length) {
      const surgeMultiplier = parseFloat(surgeRules[0].multiplier) || 1;
      if (surgeMultiplier > 1) {
        breakdown.surge_multiplier = surgeMultiplier;
        const preSurge = fee;
        fee *= surgeMultiplier;
        breakdown.surge_addition = Math.round((fee - preSurge) * 100) / 100;
      }
    }
  } catch (e) { /* surge table may not exist yet */ }

  // Apply min/max bounds
  const minP = parseFloat(rule.min_price) || 0;
  const maxP = parseFloat(rule.max_price) || 999999;
  fee = Math.max(minP, Math.min(fee, maxP));
  if (fee === minP && fee !== parseFloat(rule.base_price)) breakdown.min_applied = true;
  if (fee === maxP) breakdown.max_applied = true;

  // Free delivery rules (if order subtotal >= threshold)
  let freeDelivery = false;
  try {
    const [setting] = await query(
      "SELECT `value` FROM settings WHERE tenant_id = ? AND `key` = 'free_delivery_min_order'",
      [tenantId]
    );
    if (setting && order_subtotal) {
      const threshold = parseFloat(setting.value) || 0;
      if (threshold > 0 && parseFloat(order_subtotal) >= threshold) {
        freeDelivery = true;
        breakdown.free_delivery = true;
        breakdown.free_delivery_threshold = threshold;
        breakdown.original_fee = fee;
        fee = 0;
      }
    }
  } catch (e) { /* ignore */ }

  return { fee: Math.round(fee * 100) / 100, breakdown, free_delivery: freeDelivery, rule, eta_min: etaMin,
           distance_missing: pkm > 0 && !(dist > 0), distance_estimated: distanceEstimated };
}

// An order field left out (or blank in a CSV) rather than set, e.g. to 0
export const isFeeOmitted = (v) => v === undefined || v === null || (typeof v === 'string' && v.trim() === '');

/**
 * Delivery fee for one order (or one stop of it) from the tenant's pricing rules, as every order
 * path prices. Works out what the rules need:
 * - zone: zone_id if it is this tenant's, else detected from the drop-off pin (as POST /orders does);
 * - client type: client_type if it is a rule type, else the client record's (client_id), else 'all';
 * - pickup point: pickup_lat/lng, else the client's location, else the company's;
 * - COD: ignored when payment_method is set to something other than 'cod'.
 * With no matching rule the zone's base fee applies (source 'zone'); with neither, fee is null
 * (source 'none') and the caller decides.
 *
 * @param {number} tenantId
 * @param {Object} input - { zone_id, client_id, client_type, order_type, weight_kg, cod_amount, payment_method,
 *                           pickup_lat, pickup_lng, delivery_lat, delivery_lng }
 * @returns {Promise<{source:'rule'|'zone'|'none', fee:number|null, breakdown?:Object, rule_id?:number,
 *          rule_name?:string, zone_id:number|null, zone_name:string|null, zone_detected:boolean,
 *          client_type:string, distance_missing:boolean, distance_estimated:boolean}>}
 */
export async function priceDelivery(tenantId, input = {}) {
  const { order_type, weight_kg, payment_method, delivery_lat, delivery_lng } = input;

  const zoneSql = 'SELECT id, name, base_delivery_fee FROM zones WHERE id = ? AND tenant_id = ?';
  let zone = null;
  let zoneDetected = false;
  const zoneId = parseInt(input.zone_id) || null;
  if (zoneId) [zone] = await query(zoneSql, [zoneId, tenantId]);
  if (!zone && delivery_lat && delivery_lng) {
    try {
      const detected = await detectZone(tenantId, parseFloat(delivery_lat), parseFloat(delivery_lng));
      if (detected) {
        [zone] = await query(zoneSql, [detected, tenantId]);
        zoneDetected = !!zone;
      }
    } catch (e) { console.error('Zone auto-detect error:', e); }
  }

  let pickupLat = input.pickup_lat;
  let pickupLng = input.pickup_lng;
  const hasPickup = !!(pickupLat && pickupLng);
  let clientType = PRICING_CLIENT_TYPES.includes(input.client_type) ? input.client_type : null;
  const clientId = parseInt(input.client_id) || null;
  let client = null;
  if (clientId && (!clientType || !hasPickup)) {
    [client] = await query('SELECT type, latitude, longitude FROM clients WHERE id = ? AND tenant_id = ?', [clientId, tenantId]);
  }
  if (!clientType) clientType = PRICING_CLIENT_TYPES.includes(client?.type) ? client.type : 'all';
  if (!hasPickup) {
    if (client?.latitude && client?.longitude) {
      pickupLat = client.latitude; pickupLng = client.longitude;
    } else {
      const [tenant] = await query('SELECT company_lat, company_lng FROM tenants WHERE id = ?', [tenantId]);
      if (tenant?.company_lat && tenant?.company_lng) { pickupLat = tenant.company_lat; pickupLng = tenant.company_lng; }
    }
  }

  const common = { zone_id: zone?.id || null, zone_name: zone?.name || null, zone_detected: zoneDetected, client_type: clientType };
  const quote = await quoteDeliveryFee(tenantId, {
    zone_id: common.zone_id, client_id: clientId, order_type, client_type: clientType, weight_kg,
    cod_amount: payment_method && payment_method !== 'cod' ? 0 : input.cod_amount,
    pickup_lat: pickupLat, pickup_lng: pickupLng, delivery_lat, delivery_lng,
  });
  if (quote) {
    return { ...common, source: 'rule', fee: quote.fee, breakdown: quote.breakdown, rule_id: quote.rule.id,
             rule_name: quote.rule.name, distance_missing: quote.distance_missing, distance_estimated: quote.distance_estimated };
  }
  const zoneFee = parseFloat(zone?.base_delivery_fee) > 0 ? Math.round(parseFloat(zone.base_delivery_fee) * 100) / 100 : null;
  return { ...common, source: zoneFee != null ? 'zone' : 'none', fee: zoneFee, distance_missing: false, distance_estimated: false };
}

// priceDelivery for many rows (imports): identical inputs share one lookup within the batch
export function batchPriceDelivery(tenantId) {
  const seen = new Map();
  return (input) => {
    const key = JSON.stringify(input);
    if (!seen.has(key)) seen.set(key, priceDelivery(tenantId, input));
    return seen.get(key);
  };
}
