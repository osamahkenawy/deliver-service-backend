/**
 * api-order.js: makes one order the way POST /api/v1/orders always has (moved here unchanged, Nov 14 2026, so store
 * integrations make their orders through the very same rules: price rules, zones, limits, merchant pause and approval,
 * pickup places, fee payer, credit hold, WhatsApp, webhooks). docs/integrations-2026-11/PLAN.md.
 *
 * createApiOrder({ tenantId, body, ip, apiKeyName, via, statusNote, auditAction, source }) answers { status, json }:
 * exactly what the API route sends. via is orders.created_via ('api' for the API; 'shopify', 'woocommerce' for stores),
 * statusNote the first status log line, source extra audit details (the integration and the store order).
 */
import { query, execute } from './database.js';
import { getFinancialConfig, computeOrderFinancials } from './financial.js';
import { priceDelivery, isFeeOmitted } from './pricing.js';
import { merchantDiscount, discountAmount } from './merchant-discount.js';
import { logAudit } from './audit.js';
import { ORDER_TYPES } from './order-types.js';
import { detectZone, refusedOutsideZones, OUTSIDE_ZONES_MESSAGE } from './zone-detect.js';
import { notifyWhatsAppForOrder } from './whatsapp.js';
import { dispatchOrderWebhooks } from './webhook-dispatcher.js';
import { phoneProblem } from './validation.js';
import { orderLimitError, limitResponse } from './order-limits.js';
import { pickupColumnsReady, pickupPlace, pickupPlaceByCode, placeSender } from './warehouses.js';
import { assertTakingOrders, PauseError } from './merchant-pause.js';
import { holdIfOver } from './merchant-credit.js';
import { ensureWhatsAppSchema } from './whatsapp-messages.js';
import { toMetaLang } from './whatsapp-langs.js';
import { payerForNewOrder, setOrderFeePayer, isPayer, FEE_PAYERS } from './fee-payer.js';
import { uniqueOrderNumber } from './tenant-time.js';
import { ORDER_PAY_METHODS } from './payment-methods.js';

// Same values POST /api/orders accepts
export const VALID_CATEGORIES  = ['parcel', 'document', 'food', 'grocery', 'medicine', 'electronics', 'fragile', 'other'];
export const VALID_PAY_METHODS = ORDER_PAY_METHODS;

// Optional numeric order fields and their allowed range
const NUMERIC_FIELDS = {
  delivery_fee: [0, 99999999], discount: [0, 99999999], cod_amount: [0, 99999999], weight_kg: [0, 99999],
  recipient_lat: [-90, 90], recipient_lng: [-180, 180], sender_lat: [-90, 90], sender_lng: [-180, 180],
};

// Optional body value: undefined when left out or blank, NaN when not a number
const toNumber = (v) => isFeeOmitted(v) ? undefined
  : typeof v === 'number' ? v : typeof v === 'string' ? Number(v.trim()) : NaN;

const out = (status, json) => ({ status, json });
// A field the order can't take: 400 with the field named, never a database error (500)
const bad = (field, message, code = 'INVALID_FIELD') => out(400, { success: false, code, field, message });

// Text fields and the most each takes. The VARCHAR ones are the columns' sizes on production (Nov 24 2026); production's
// MySQL is in strict mode, so a longer value was a database error (500) instead of a clear answer
const TEXT_MAX = {
  recipient_name: 255, recipient_phone: 50, recipient_address: 1000, recipient_area: 100, recipient_emirate: 100,
  sender_name: 255, sender_phone: 50, sender_address: 1000,
  description: 2000, special_instructions: 2000, notes: 2000, reference_id: 255,
};
// Text as sent, trimmed ('' when left out or null); a number is taken as its digits; anything else (a list, an object,
// true) is null: not text
const textOf = (v) => (v === undefined || v === null ? '' : typeof v === 'string' ? v.trim()
  : typeof v === 'number' && Number.isFinite(v) ? String(v) : null);

// An order has 1 to 100 packages (boxes), like every other way of making one
const MAX_PACKAGES = 100;
const MAX_ITEMS = 100;

/**
 * scheduled_at: 'YYYY-MM-DD HH:MM[:SS]' (the guide's form, the company's own clock, as the dashboard stores it) or ISO 8601
 * ('2026-11-25T14:00:00', with Z or +04:00: that moment on the company's clock). { value } (null when left out) or { error }.
 */
async function scheduledAt(v, tenantId) {
  if (isFeeOmitted(v)) return { value: null };
  if (typeof v !== 'string') return { error: true };
  const m = v.trim().match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?)?\s*(Z|[+-]\d{2}:?\d{2})?$/i);
  if (!m) return { error: true };
  const [, y, mo, d, h = '00', mi = '00', s = '00', zone] = m;
  const t = Date.UTC(+y, +mo - 1, +d, +h, +mi, +s);
  const day = new Date(t);
  if (day.getUTCFullYear() !== +y || day.getUTCMonth() !== +mo - 1 || day.getUTCDate() !== +d || +h > 23 || +mi > 59 || +s > 59) return { error: true };
  let wall = `${y}-${mo}-${d} ${h}:${mi}:${s}`;
  if (zone) {
    const z = zone.replace(':', '');
    const off = /^z$/i.test(z) ? 0 : (z[0] === '-' ? -1 : 1) * (Number(z.slice(1, 3)) * 60 + Number(z.slice(3, 5)));
    const [tenant] = await query('SELECT timezone FROM tenants WHERE id = ?', [tenantId]).catch(() => []);
    let tz = tenant?.timezone || 'Asia/Dubai';
    try { new Intl.DateTimeFormat('en', { timeZone: tz }); } catch { tz = 'Asia/Dubai'; }
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit',
      day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(t - off * 60000)).map((x) => [x.type, x.value]));
    wall = `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
  }
  // What the TIMESTAMP column takes
  const year = Number(wall.slice(0, 4));
  if (year < 2000 || year > 2037) return { error: true };
  return { value: wall };
}

export async function createApiOrder({ tenantId, body = {}, ip = null, apiKeyName = null, via = 'api',
  statusNote = 'Order created via API', auditAction = 'order.created_via_api', source = null }) {
  try {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return out(400, { success: false, code: 'BAD_BODY', message: 'Send the order as one JSON object' });
    }
    const {
      client_id, zone_id, order_type, category, payment_method,
      pickup_warehouse_id, pickup_warehouse_code,
    } = body;

    // Text fields: text (or a number), not too long
    const text = {};
    for (const [field, max] of Object.entries(TEXT_MAX)) {
      const v = textOf(body[field]);
      if (v === null) return bad(field, `${field} must be text`);
      if (v.length > max) return bad(field, `${field} is too long: ${max} characters at most`, 'TOO_LONG');
      text[field] = v;
    }
    const {
      recipient_name, recipient_phone, recipient_address, recipient_area,
      sender_name, sender_phone, sender_address, description, special_instructions, notes, reference_id,
    } = text;
    // The region: Dubai when left out (as always); sent blank or null, none
    const recipient_emirate = body.recipient_emirate === undefined ? 'Dubai' : (text.recipient_emirate || null);

    const missing = ['recipient_name', 'recipient_phone', 'recipient_address'].filter((f) => !text[f]);
    if (missing.length) {
      return out(400, { success: false, code: 'MISSING_FIELDS', field: missing[0], missing,
        message: `Missing ${missing.join(', ')}: recipient_name, recipient_phone and recipient_address are required` });
    }
    const phoneErr = phoneProblem(recipient_phone);
    if (phoneErr) return out(400, { success: false, code: 'PHONE_INVALID', field: 'recipient_phone', message: `recipient_phone: ${phoneErr}` });
    // The customer's language for WhatsApp messages (optional): ar, en, ur, fil, pt_BR … or pt-BR
    const langRaw = String(body?.recipient_language ?? '').trim();
    const recipientLang = langRaw ? toMetaLang(langRaw) : null;
    if (langRaw && !recipientLang) return out(400, { success: false, code: 'BAD_LANGUAGE', field: 'recipient_language', message: 'recipient_language: unknown language code' });

    // Same values as POST /api/orders (case, spaces and hyphens forgiven: 'Same Day', 'COD');
    // left out or blank means the default
    const enums = [
      ['order_type', order_type, ORDER_TYPES, 'standard'],
      ['category', category, VALID_CATEGORIES, 'parcel'],
      ['payment_method', payment_method, VALID_PAY_METHODS, 'cod'],
    ];
    const picked = {};
    for (const [field, value, allowed, fallback] of enums) {
      if (isFeeOmitted(value)) { picked[field] = fallback; continue; }
      const v = typeof value === 'string' || typeof value === 'number' ? String(value).trim().toLowerCase().replace(/[\s-]+/g, '_') : '';
      if (!allowed.includes(v)) {
        return bad(field, `Invalid ${field}. Allowed values: ${allowed.join(', ')}`, 'BAD_VALUE');
      }
      picked[field] = v;
    }

    const num = {};
    for (const [field, [min, max]] of Object.entries(NUMERIC_FIELDS)) {
      num[field] = toNumber(body[field]);
      if (num[field] !== undefined && !(Number.isFinite(num[field]) && num[field] >= min && num[field] <= max)) {
        return bad(field, `${field} must be a number from ${min} to ${max}`);
      }
    }
    for (const side of ['recipient', 'sender']) {
      if ((num[`${side}_lat`] === undefined) !== (num[`${side}_lng`] === undefined)) {
        return bad(`${side}_${num[`${side}_lat`] === undefined ? 'lat' : 'lng'}`, `${side}_lat and ${side}_lng must be sent together`);
      }
    }
    // Who pays the delivery fee, when sent (a company key; a shipper key can't send it): sender (the shipper) or receiver
    if (!isFeeOmitted(body.fee_payer) && !isPayer(body.fee_payer)) {
      return bad('fee_payer', `Invalid fee_payer. Allowed values: ${FEE_PAYERS.join(', ')}, or leave it out`, 'BAD_VALUE');
    }
    // Only cash on delivery has cash for the driver to collect (the merchant portal keeps it 0 for the other methods)
    if (picked.payment_method !== 'cod' && num.cod_amount > 0) {
      return bad('cod_amount', `cod_amount is the cash the driver collects, so it goes with payment_method cod. With ${picked.payment_method}, send cod_amount 0 or leave it out`, 'COD_NOT_COD');
    }

    const when = await scheduledAt(body.scheduled_at, tenantId);
    if (when.error) return bad('scheduled_at', 'scheduled_at must be a date and time like 2026-11-25 14:00:00 (or ISO 8601), from 2000 to 2037');

    // items: what is inside, a list of { name, quantity, unit_price, weight_kg }
    const items = [];
    if (!isFeeOmitted(body.items)) {
      if (!Array.isArray(body.items)) return bad('items', 'items must be a list of { name, quantity, unit_price, weight_kg }');
      if (body.items.length > MAX_ITEMS) return bad('items', `items: ${MAX_ITEMS} at most`, 'TOO_LONG');
      for (const [i, it] of body.items.entries()) {
        if (!it || typeof it !== 'object' || Array.isArray(it)) return bad(`items[${i}]`, `items[${i}] must be an object like { "name": "T-shirt", "quantity": 2 }`);
        const name = textOf(it.name);
        if (name === null) return bad(`items[${i}].name`, `items[${i}].name must be text`);
        if (name.length > 255) return bad(`items[${i}].name`, `items[${i}].name is too long: 255 characters at most`, 'TOO_LONG');
        const qty = toNumber(it.quantity);
        if (qty !== undefined && !(Number.isInteger(qty) && qty >= 1 && qty <= 100000)) return bad(`items[${i}].quantity`, `items[${i}].quantity must be a whole number from 1 to 100000`);
        const price = toNumber(it.unit_price);
        if (price !== undefined && !(Number.isFinite(price) && price >= 0 && price <= 99999999)) return bad(`items[${i}].unit_price`, `items[${i}].unit_price must be a number from 0 to 99999999`);
        const kg = toNumber(it.weight_kg);
        if (kg !== undefined && !(Number.isFinite(kg) && kg >= 0 && kg <= 99999)) return bad(`items[${i}].weight_kg`, `items[${i}].weight_kg must be a number from 0 to 99999`);
        items.push({ name: name || 'Item', quantity: qty ?? 1, unit_price: price ?? 0, weight_kg: kg ?? 0 });
      }
    }

    // Packages (boxes): packages_count, or packages as a list of { description, weight_kg, category } (a number works as the
    // count too). One package when left out: every order has at least one, its barcode is the tracking code + "-1"
    let packages = [];
    const pkgIn = body.packages;
    let pkgCount = 1;
    if (Array.isArray(pkgIn) && pkgIn.length) {
      if (pkgIn.length > MAX_PACKAGES) return bad('packages', `An order can have 1 to ${MAX_PACKAGES} packages`, 'TOO_MANY_PACKAGES');
      for (const [i, p] of pkgIn.entries()) {
        if (!p || typeof p !== 'object' || Array.isArray(p)) return bad(`packages[${i}]`, `packages[${i}] must be an object like { "description": "Box 1", "weight_kg": 2 }`);
        const d = textOf(p.description);
        if (d === null) return bad(`packages[${i}].description`, `packages[${i}].description must be text`);
        if (d.length > 2000) return bad(`packages[${i}].description`, `packages[${i}].description is too long: 2000 characters at most`, 'TOO_LONG');
        const kg = toNumber(p.weight_kg);
        if (kg !== undefined && !(Number.isFinite(kg) && kg >= 0 && kg <= 99999)) return bad(`packages[${i}].weight_kg`, `packages[${i}].weight_kg must be a number from 0 to 99999`);
        let cat = null;
        if (!isFeeOmitted(p.category)) {
          cat = typeof p.category === 'string' ? p.category.trim().toLowerCase().replace(/[\s-]+/g, '_') : '';
          if (!VALID_CATEGORIES.includes(cat)) return bad(`packages[${i}].category`, `Invalid packages[${i}].category. Allowed values: ${VALID_CATEGORIES.join(', ')}`, 'BAD_VALUE');
        }
        packages.push({ description: d || null, weight_kg: kg ?? null, category: cat });
      }
      pkgCount = packages.length;
    } else if (!isFeeOmitted(pkgIn) || !isFeeOmitted(body.packages_count)) {
      const field = !isFeeOmitted(body.packages_count) ? 'packages_count' : 'packages';
      const n = toNumber(body[field]);
      if (Array.isArray(pkgIn) && field === 'packages') { /* [] = one package */ } else if (!(Number.isInteger(n) && n >= 1 && n <= MAX_PACKAGES)) {
        return bad(field, `${field} must be a whole number from 1 to ${MAX_PACKAGES}${field === 'packages' ? ', or a list of { description, weight_kg, category }' : ''}`, 'TOO_MANY_PACKAGES');
      } else pkgCount = n;
    }
    // The heaviest of the order's weight and its packages' together prices it, as in the merchant portal
    const pkgWeight = packages.reduce((a, p) => a + (p.weight_kg || 0), 0);
    const pricedWeight = Math.max(num.weight_kg || 0, pkgWeight) || num.weight_kg;

    // client_id and zone_id must be this tenant's (0 means none, as it always has)
    const clientId = toNumber(client_id) === 0 ? undefined : toNumber(client_id);
    if (clientId !== undefined) {
      const [client] = Number.isInteger(clientId) ? await query('SELECT id FROM clients WHERE id = ? AND tenant_id = ?', [clientId, tenantId]) : [];
      if (!client) return bad('client_id', 'client_id does not match any of your clients (GET /api/v1/clients lists them)', 'CLIENT_NOT_FOUND');
      // A sign up through the company link takes no orders until the company OKs it (release 1.8e, R8: its own
      // words, never 'paused'), then new orders from a merchant the company paused are refused (release 1.8d-b1, D126)
      try { await assertTakingOrders(tenantId, client.id, { who: 'api' }); } catch (e) {
        if (e instanceof PauseError && e.code === 'MERCHANT_NOT_APPROVED') {
          return out(e.status, { success: false, code: e.code, message: e.message, approval: e.approval ?? null, name: e.name ?? null });
        }
        if (e instanceof PauseError) return out(e.status, { success: false, code: e.code, message: 'New orders for this merchant are paused', resume_on: e.resume_on ?? null });
        throw e;
      }
    }
    const zoneIdIn = toNumber(zone_id) === 0 ? undefined : toNumber(zone_id);
    if (zoneIdIn !== undefined) {
      const [zone] = Number.isInteger(zoneIdIn) ? await query('SELECT id FROM zones WHERE id = ? AND tenant_id = ?', [zoneIdIn, tenantId]) : [];
      if (!zone) return bad('zone_id', 'zone_id does not match any of your zones', 'ZONE_NOT_FOUND');
    }

    // From one of the company's pickup places, by id or code: its address and pin (the pickup for
    // pricing), the company's name and the place's phone unless sent. The company is the sender.
    const byId = !isFeeOmitted(pickup_warehouse_id);
    let pickup = null;
    if (byId || !isFeeOmitted(pickup_warehouse_code)) {
      const field = byId ? 'pickup_warehouse_id' : 'pickup_warehouse_code';
      if (clientId !== undefined) {
        return out(400, { success: false, code: 'PICKUP_PLACE_WITH_MERCHANT', message: `A pickup place is for orders your company sends: send ${field} or client_id, not both` });
      }
      pickup = byId ? await pickupPlace(tenantId, pickup_warehouse_id) : await pickupPlaceByCode(tenantId, pickup_warehouse_code);
      if (pickup?.error === 'AMBIGUOUS') {
        return out(400, { success: false, code: 'PICKUP_PLACE_AMBIGUOUS', message: 'More than one of your pickup places has this pickup_warehouse_code: send pickup_warehouse_id instead' });
      }
      if (!pickup) {
        return out(400, { success: false, code: 'PICKUP_PLACE_NOT_FOUND', message: `${field} does not match any of your pickup places (active, marked as a place orders leave from, with a map pin)` });
      }
    }
    const sender = { name: sender_name || null, phone: sender_phone || null, address: sender_address || null };
    if (pickup) {
      const [tenant] = await query('SELECT name, phone, country FROM tenants WHERE id = ?', [tenantId]);
      const from = placeSender(tenant, pickup);
      Object.assign(sender, { name: sender.name || tenant?.name || null, phone: sender.phone || from.sender_phone_fallback, address: from.sender_address });
      num.sender_lat = from.sender_lat;
      num.sender_lng = from.sender_lng;
    }

    // Delivery fee: as sent, else from the pricing rules (zone from zone_id or the recipient pin,
    // pickup from the sender pin, else the client's or the company's location). No rule and no
    // zone fee: 0, and the status log says the fee needs setting.
    let deliveryFee = num.delivery_fee;
    let zoneId = zoneIdIn ?? null;
    if (await refusedOutsideZones(tenantId, num.recipient_lat, num.recipient_lng)) {
      return out(400, { success: false, code: 'OUTSIDE_ZONES', message: OUTSIDE_ZONES_MESSAGE });
    }
    // The company's limits (Settings › Delivery): Max COD per drop-off, max weight per package
    const overLimit = await orderLimitError(tenantId, {
      payment_method: picked.payment_method, cod_amount: num.cod_amount, weight_kg: num.weight_kg,
    }, packages);
    if (overLimit) return out(overLimit.status, limitResponse(overLimit));

    let pricing;
    if (deliveryFee === undefined) {
      const quote = await priceDelivery(tenantId, {
        zone_id: zoneId, client_id: clientId ?? null, order_type: picked.order_type,
        weight_kg: pricedWeight, cod_amount: num.cod_amount, payment_method: picked.payment_method,
        pickup_lat: num.sender_lat, pickup_lng: num.sender_lng,
        delivery_lat: num.recipient_lat, delivery_lng: num.recipient_lng,
      });
      deliveryFee = quote.fee ?? 0;
      zoneId = quote.zone_id;
      pricing = { source: quote.source, fee: quote.fee, breakdown: quote.breakdown || null,
                  distance_missing: quote.distance_missing, distance_estimated: quote.distance_estimated };
    } else {
      if (!zoneId && num.recipient_lat !== undefined) {
        try {
          zoneId = await detectZone(tenantId, num.recipient_lat, num.recipient_lng) || null;
        } catch (e) { console.error('[api/v1/orders POST] zone auto-detect error:', e.message); }
      }
      pricing = { source: 'provided', fee: deliveryFee, breakdown: null, distance_missing: false, distance_estimated: false };
    }
    // A discount sent with the order wins; without one, the shipper's standing discount (Shippers ›
    // Prices › Discount) fills it, so API orders are billed like every other order they send
    let discount = num.discount ?? 0;
    let standing = null;
    if (num.discount === undefined && clientId) {
      standing = await merchantDiscount(tenantId, clientId).catch(() => null);
      discount = discountAmount(standing, deliveryFee);
    }
    const codAmount = num.cod_amount ?? 0;
    if (discount > deliveryFee + 0.004) {
      return out(400, { success: false, code: 'DISCOUNT_ABOVE_FEE', message: `discount (${discount}) can't be more than the delivery fee (${deliveryFee})` });
    }

    // Financial engine (commission, VAT, net payout), as POST /api/orders
    let finConfig;
    try { finConfig = await getFinancialConfig(tenantId); } catch { finConfig = { commissionPercent: 0, vatEnabled: false, vatRate: 0, vatNumber: '', applyVatOnDeliveryFee: true, applyVatOnCod: false }; }
    const fin = computeOrderFinancials({ deliveryFee, discount, codAmount, config: finConfig });

    // Generate tracking token and order number
    const crypto = await import('crypto');
    const tracking_token = 'TR' + crypto.randomBytes(6).toString('hex').toUpperCase();
    // The order's scan code in the answer: its tracking code, which the driver app and labels take. orders has no barcode
    // column (each package has one, below): naming one failed every API order with a 500 (Nov 24 2026)
    const barcode = tracking_token;
    // The company's own order numbers, like the dashboard's (Nov 16 2026: VEL-20261116-4821; it was ORD-<time>-<hex> here)
    const order_number = await uniqueOrderNumber(tenantId);

    const result = await execute(
      `INSERT INTO orders (
        tenant_id, order_number, client_id, zone_id, tracking_token, order_type, category, status,
        sender_name, sender_phone, sender_address, sender_lat, sender_lng,
        recipient_name, recipient_phone, recipient_address, recipient_area, recipient_emirate,
        recipient_lat, recipient_lng,
        weight_kg, description, special_instructions,
        payment_method, cod_amount, delivery_fee, discount, total_amount,
        commission_rate, commission_amount, vat_rate, vat_amount, platform_fee, net_payable,
        scheduled_at, notes, reference_id, created_via
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending',
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?,
        ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?)`,
      [
        tenantId, order_number, clientId ?? null, zoneId, tracking_token, picked.order_type, picked.category,
        sender.name, sender.phone, sender.address, num.sender_lat ?? null, num.sender_lng ?? null,
        recipient_name, recipient_phone, recipient_address, recipient_area || null, recipient_emirate,
        num.recipient_lat ?? null, num.recipient_lng ?? null,
        pricedWeight || null, description || null, special_instructions || null,
        picked.payment_method, codAmount, deliveryFee, discount, fin.totalAmount,
        fin.commissionRate, fin.commissionAmount, fin.vatRate, fin.vatAmount, fin.platformFee, fin.netPayable,
        when.value, notes || null, reference_id || null, via,
      ]
    );
    const orderId = result.insertId;
    // The order is made: from here a step that fails is logged and the order is still answered (201), so a retry never
    // makes a second one
    const step = async (name, work) => { try { await work(); } catch (e) { console.error(`[api/v1/orders POST] order ${orderId} ${name}:`, e.message); } };
    if (pickup && pickupColumnsReady()) {
      await step('pickup place', () => execute('UPDATE orders SET pickup_warehouse_id = ? WHERE id = ? AND tenant_id = ?', [pickup.id, orderId, tenantId]));
    }
    if (recipientLang) {
      await step('language', async () => { if (await ensureWhatsAppSchema()) await execute('UPDATE orders SET recipient_language = ? WHERE id = ? AND tenant_id = ?', [recipientLang, orderId, tenantId]); });
    }

    // Status log (changed_by is a user id, so NULL). Public tracking shows its notes to recipients,
    // so the key name and what the operator has to check about the fee go to the audit log.
    await step('status log', () => execute(
      `INSERT INTO order_status_logs (order_id, status, note, changed_by)
       VALUES (?, 'pending', ?, NULL)`,
      [orderId, statusNote]
    ));
    const auditNotes = [];
    if (pricing.source === 'none') auditNotes.push('No pricing rule or zone fee matched: delivery fee set to 0, it needs setting');
    if (pricing.distance_missing) auditNotes.push('Delivery fee has no distance charge: pickup or drop-off location missing or off the map');
    if (pricing.distance_estimated) auditNotes.push('Distance charge estimated from a straight line: routing service unavailable');
    await step('audit', () => logAudit({ tenantId: tenantId, userId: null, action: auditAction, entityType: 'order', entityId: orderId,
      newValue: { api_key: apiKeyName || null, ...(source ? { source } : {}), fee_source: pricing.source, notes: auditNotes }, ip }));

    // Insert order items if provided (checked above)
    if (items.length > 0) {
      await step('items', async () => {
        for (const item of items) {
          await execute(
            `INSERT INTO order_items (order_id, name, quantity, weight_kg, unit_price)
             VALUES (?, ?, ?, ?, ?)`,
            [orderId, item.name, item.quantity, item.weight_kg, item.unit_price]
          );
        }
      });
    }

    // Its packages, as every other way of making an order does (dashboard, merchant portal, Excel): barcode and tracking
    // number <tracking code>-1, -2 …, all to the order's drop-off; the cash and the fee on the first one
    let createdPackages = [];
    await step('packages', async () => {
      for (let i = 0; i < pkgCount; i++) {
        const seq = i + 1;
        const p = packages[i] || {};
        const code = `${tracking_token}-${seq}`;
        const pk = await execute(
          `INSERT INTO packages (
            tenant_id, order_id, barcode, tracking_number, sequence,
            recipient_name, recipient_phone, recipient_email,
            address, area, emirate, lat, lng,
            weight_kg, category, description, special_instructions,
            cod_amount, delivery_fee
          ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            tenantId, orderId, code, code, seq,
            recipient_name, recipient_phone,
            recipient_address, recipient_area || null, recipient_emirate || null,
            num.recipient_lat ?? null, num.recipient_lng ?? null,
            p.weight_kg ?? (pkgCount === 1 ? pricedWeight || null : null), p.category || picked.category,
            p.description || description || null, special_instructions || null,
            i === 0 ? codAmount : 0, i === 0 ? deliveryFee : 0,
          ]
        );
        // Columns added at runtime (packages.js): best effort, as POST /api/orders does
        await execute('UPDATE packages SET payment_method = ?, order_type = ?, zone_id = ?, stop_seq = 1 WHERE id = ?',
          [picked.payment_method, picked.order_type, zoneId, pk.insertId]).catch((e) => console.error('[api/v1/orders POST] package details:', e.message));
      }
      await execute('UPDATE orders SET master_tracking = ?, total_packages = ? WHERE id = ? AND tenant_id = ?', [tracking_token, pkgCount, orderId, tenantId]);
    });

    // An order for a merchant over their credit limit (switch on) is made and waits for your OK (release 1.8d-b2, D133)
    // Who pays the delivery fee (docs/fee-payer-2026-11): fee_payer sent ('sender' or 'receiver'), else the merchant's own
    // setting, else the company's; when the customer pays it, cod_amount (the cash collected) takes the fee and VAT and
    // item_price keeps the goods (and the package with the cash follows)
    await step('fee payer', async () => {
      if (await payerForNewOrder(tenantId, clientId, body?.fee_payer) === 'receiver') await setOrderFeePayer(tenantId, orderId, 'receiver');
    });
    const hold = clientId ? await holdIfOver(tenantId, clientId, orderId).catch((e) => { console.error('[api/v1] credit hold:', e.message); return null; }) : null;
    const [created] = await query('SELECT * FROM orders WHERE id = ?', [orderId]).catch(() => [null]);
    createdPackages = await query('SELECT id, barcode, tracking_number, sequence FROM packages WHERE order_id = ? ORDER BY sequence ASC', [orderId]).catch(() => []);
    notifyWhatsAppForOrder(orderId, 'pending', tenantId); // "order received" WhatsApp
    dispatchOrderWebhooks({ tenantId: tenantId, orderId, status: 'pending', created: true });

    return out(201, {
      success: true,
      data: {
        id: orderId,
        tracking_token,
        status: 'pending',
        order_number,
        ...(created || {}),
        barcode,
        packages: createdPackages,
        pricing: standing
          ? { ...pricing, discount: { type: standing.type, value: standing.value, until: standing.until, amount: discount } }
          : pricing,
        hold: hold ? { waiting: true, reason: 'credit_limit' } : null,
      },
      message: hold ? 'Order created. It waits for the courier\'s OK: it takes the merchant over their credit limit' : 'Order created successfully',
    });
  } catch (err) {
    console.error('[api/v1/orders POST]', err.message);
    return out(500, { success: false, message: 'Failed to create order' });
  }
}
