/**
 * ═══════════════════════════════════════════════════════════════════
 *  Webhook Dispatcher  —  fire outbound webhooks for order events
 * ═══════════════════════════════════════════════════════════════════
 *  Every route that creates an order or changes its status, driver,
 *  return or COD settlement calls one of these after its write:
 *
 *    dispatchOrderWebhooks({ tenantId, orderId, status })   — order.* / driver.assigned
 *    dispatchReturnWebhook(tenantId, returnId, event)       — return.*
 *    dispatchCodSettled(tenantId, settlementId)             — cod.settled
 *    dispatchWebhook({ tenantId, event, data })             — any event, payload as given
 *
 *  Non-blocking — all failures are logged, never thrown.
 * ═══════════════════════════════════════════════════════════════════
 */
import { query } from './database.js';
import { deliverWebhook } from '../routes/webhooks.js';
import { proofOf } from './proof-of-delivery.js';

/**
 * dispatchWebhook
 * Finds all active webhook endpoints subscribed to `event` for the
 * given tenant, then fires them all concurrently (non-blocking).
 * Failed deliveries are automatically retried up to 2 more times
 * with exponential back-off (5 s → 60 s).
 *
 * @param {object} opts
 * @param {number} opts.tenantId
 * @param {string} opts.event    — e.g. 'order.delivered'
 * @param {object} opts.data     — payload data (order, driver, etc.)
 */

/** Delays (ms) before retry attempt 2, then attempt 3 */
const RETRY_DELAYS = [5_000, 60_000];

export async function dispatchWebhook({ tenantId, event, data }) {
  if (!tenantId || !event) return;

  try {
    const endpoints = await query(
      `SELECT *
       FROM webhook_endpoints
       WHERE tenant_id = ? AND is_active = 1
         AND JSON_CONTAINS(events, JSON_QUOTE(?))`,
      [tenantId, event]
    );

    // Returns and cash settlements go to the company's own endpoints only, never to one shipper's
    // (docs/shipper-api-2026-11-23; client_id is read from * so a database without the column still works)
    await sendToEndpoints(endpoints.filter(ep => !ep.client_id), { tenantId, event, data });
  } catch (err) {
    // Never throw — webhook failures must never affect the main request
    console.error('[Webhook] Dispatcher error:', err.message);
  }
}

/**
 * sendToEndpoints
 * Fires one event at each endpoint; each manages its own retries. Resolves once every
 * first attempt is done (retries carry on in the background), so a caller that waits on
 * it sends one order's events in the order they happened.
 */
async function sendToEndpoints(endpoints, { tenantId, event, data, timestamp }) {
  if (!endpoints?.length) return;

  const payload = {
    event,
    timestamp: timestamp || new Date().toISOString(),
    tenant_id: tenantId,
    data,
  };

  await Promise.all(endpoints.map(ep =>
    _deliverWithRetry({ endpoint: ep, event, payload, tenantId, attempt: 1 })
      .catch(e => console.error(`[Webhook] unhandled error for ${ep.url}:`, e.message))
  ));
}

/**
 * _deliverWithRetry
 * Attempts delivery and, on failure, schedules the next retry up to
 * RETRY_DELAYS.length additional attempts.
 */
async function _deliverWithRetry({ endpoint, event, payload, tenantId, attempt }) {
  try {
    const result = await deliverWebhook({ endpoint, event, payload, tenantId });

    if (result?.status === 'failed') {
      const retryIndex = attempt - 1; // 0-based index into RETRY_DELAYS
      if (retryIndex < RETRY_DELAYS.length) {
        const delayMs = RETRY_DELAYS[retryIndex];
        console.warn(
          `[Webhook] ${event} → ${endpoint.url} failed (attempt ${attempt}/${attempt + RETRY_DELAYS.length - retryIndex}),` +
          ` retrying in ${delayMs / 1000}s`
        );
        setTimeout(() => {
          _deliverWithRetry({ endpoint, event, payload, tenantId, attempt: attempt + 1 })
            .catch(e => console.error(`[Webhook] retry error ${endpoint.url}:`, e.message));
        }, delayMs);
      } else {
        console.error(`[Webhook] ${event} → ${endpoint.url} permanently failed after ${attempt} attempt(s).`);
      }
    }
  } catch (err) {
    console.error(`[Webhook] ${event} → ${endpoint.url} attempt ${attempt} threw:`, err.message);
  }
}

// ── Order events ──────────────────────────────────────────────

/**
 * dispatchOrderWebhooks
 * The one way order events go out, so every path sends the same payload as the
 * dashboard's status route (see loadOrderPayload). Call it right after a write that
 * changed the order:
 *   status         — the status the order just moved into. Statuses without an event
 *                    (pending, accepted) count too, so a later return to a status is sent.
 *   created        — a new order → order.created
 *   driverAssigned — the order got a different driver → driver.assigned
 * The order is read when its event goes out, with `status` set to the one announced and
 * `timestamp` the time of the change. Never throws, never waits: callers don't await it.
 */
export function dispatchOrderWebhooks({ tenantId, orderId, status, created = false, driverAssigned = false }) {
  try {
    if (!tenantId || !orderId) return;
    const events = created ? ['order.created'] : [];
    if (status && !isRepeatStatus(`${tenantId}:${orderId}`, status)) {
      const event = orderStatusToEvent(status);
      if (event) events.push(event);
    }
    if (driverAssigned) events.push('driver.assigned');
    // Store integrations (docs/integrations-2026-11): a status that changed goes back to the store the order came from
    // (tracking on pick up, delivered). Loaded lazily, never awaited, never throws into this path.
    if (status && events.some((e) => e !== 'order.created' && e !== 'driver.assigned')) {
      import('./integrations/engine.js')
        .then((m) => m.storeStatusBack({ tenantId, orderId, status }))
        .catch((e) => console.error('[Webhook] store status back:', e.message));
    }
    if (!events.length) return;

    const timestamp = new Date().toISOString();
    queueOrderEvents(tenantId, orderId, () => sendOrderEvents({ tenantId, orderId, status, events, timestamp }));
  } catch (err) {
    console.error('[Webhook] order event error:', err.message);
  }
}

/* One change can be reported by two write paths (a package roll-up and the driver app's own
   order update, or two requests racing), so the same status for the same order again within
   30 s is skipped unless another status came in between. One backend process, so memory is
   enough (as in whatsapp.js). */
const LAST_STATUS = new Map(); // `${tenantId}:${orderId}` → { status, at }
const REPEAT_MS = 30_000;
function isRepeatStatus(key, status) {
  const now = Date.now();
  for (const [k, last] of LAST_STATUS) if (now - last.at > REPEAT_MS) LAST_STATUS.delete(k);
  const repeat = LAST_STATUS.get(key)?.status === status;
  LAST_STATUS.set(key, { status, at: now });
  return repeat;
}

/* Order events go out from one queue per tenant, a few orders at a time, and each order's
   events in the order they happened (picked up before delivered), so a bulk import or a
   batch assignment doesn't flood the database pool or the receiving endpoint. */
const ORDERS_AT_ONCE = 4;
const TENANT_QUEUES = new Map(); // tenantId → { running, waiting: [start, …] }
const ORDER_TAILS = new Map();   // `${tenantId}:${orderId}` → that order's last queued send

function queueOrderEvents(tenantId, orderId, send) {
  const key = `${tenantId}:${orderId}`;
  const tail = (ORDER_TAILS.get(key) || Promise.resolve()).then(() => runInTenantQueue(tenantId, send));
  ORDER_TAILS.set(key, tail);
  tail.then(() => { if (ORDER_TAILS.get(key) === tail) ORDER_TAILS.delete(key); });
}

/** Runs `send` when the tenant has a free slot; resolves when it is done. Never rejects. */
function runInTenantQueue(tenantId, send) {
  return new Promise((resolve) => {
    let q = TENANT_QUEUES.get(tenantId);
    if (!q) TENANT_QUEUES.set(tenantId, q = { running: 0, waiting: [] });
    const start = () => {
      q.running++;
      Promise.resolve().then(send)
        .catch(e => console.error('[Webhook] order event error:', e.message))
        .finally(() => {
          q.running--;
          const next = q.waiting.shift();
          if (next) next();
          else if (!q.running) TENANT_QUEUES.delete(tenantId);
          resolve();
        });
    };
    if (q.running < ORDERS_AT_ONCE) start();
    else q.waiting.push(start);
  });
}

async function sendOrderEvents({ tenantId, orderId, status, events, timestamp }) {
  const all = await query(
    'SELECT * FROM webhook_endpoints WHERE tenant_id = ? AND is_active = 1',
    [tenantId]
  );
  if (!all.some(ep => events.some(event => parseJsonArray(ep.events).includes(event)))) return; // most tenants: one query and done

  const data = await loadOrderPayload(tenantId, orderId);
  if (!data) return;
  if (status) data.status = status;
  // An endpoint for one shipper (docs/shipper-api-2026-11-23) hears that shipper's orders only
  const endpoints = all.filter(ep => !ep.client_id || Number(ep.client_id) === Number(data.client_id));
  const subscribers = (event) => endpoints.filter(ep => parseJsonArray(ep.events).includes(event));
  const wanted = events.filter(event => subscribers(event).length);
  if (!wanted.length) return;
  for (const event of wanted) {
    await sendToEndpoints(subscribers(event), { tenantId, event, data, timestamp });
  }
}

/** A JSON column as an array: mysql2 parses JSON columns, MariaDB's are plain text */
function parseJsonArray(value) {
  if (Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(value || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** The order as the dashboard's status route sends it: the row, the client's email, the driver's name and phone */
async function loadOrderPayload(tenantId, orderId) {
  const [order] = await query(
    `SELECT o.*, c.email AS client_email
     FROM orders o
     LEFT JOIN clients c ON o.client_id = c.id
     WHERE o.id = ? AND o.tenant_id = ?`,
    [orderId, tenantId]
  );
  if (!order) return null;
  if (order.driver_id) {
    const [driverInfo] = await query('SELECT full_name, phone FROM drivers WHERE id = ?', [order.driver_id]);
    if (driverInfo) {
      order.driver_name = driverInfo.full_name;
      order.driver_phone = driverInfo.phone;
    }
  }
  // The warehouse it is in (In transit) or last left
  if (order.warehouse_id) {
    const [w] = await query('SELECT name FROM warehouses WHERE id = ? AND tenant_id = ?', [order.warehouse_id, tenantId]).catch(() => []);
    order.warehouse_name = w?.name || null;
  }
  // Delivered: where, when, photo and signature links (lib/proof-of-delivery.js); null before
  order.proof_of_delivery = await proofOf(tenantId, order).catch((e) => { console.error('[Webhook] proof:', e.message); return null; });
  return order;
}

// ── Return and COD events ─────────────────────────────────────

/** return.* — the return request as stored (return.created and every return status event). Never throws. */
export function dispatchReturnWebhook(tenantId, returnId, event) {
  if (!tenantId || !returnId || !event) return;
  query('SELECT * FROM returns_requests WHERE id = ? AND tenant_id = ?', [returnId, tenantId])
    .then(([row]) => row && dispatchWebhook({ tenantId, event, data: row }))
    .catch(e => console.error(`[Webhook] ${event} error:`, e.message));
}

/** cod.settled — one settlement: its row, the driver's name and the orders it covers. Never throws. */
export function dispatchCodSettled(tenantId, settlementId) {
  if (!tenantId || !settlementId) return;
  codSettledData(tenantId, settlementId)
    .then(data => data && dispatchWebhook({ tenantId, event: 'cod.settled', data }))
    .catch(e => console.error('[Webhook] cod.settled error:', e.message));
}

async function codSettledData(tenantId, settlementId) {
  const [settlement] = await query(
    `SELECT s.*, d.full_name AS driver_name
     FROM cod_settlements s
     LEFT JOIN drivers d ON d.id = s.driver_id
     WHERE s.id = ? AND s.tenant_id = ?`,
    [settlementId, tenantId]
  );
  if (!settlement) return null;
  const orderIds = parseJsonArray(settlement.order_ids).map(Number).filter(Boolean);
  const orders = orderIds.length
    ? await query(
        `SELECT id, order_number, cod_amount FROM orders WHERE tenant_id = ? AND id IN (${orderIds.map(() => '?').join(',')})`,
        [tenantId, ...orderIds]
      )
    : [];
  return { ...settlement, order_ids: orderIds, orders };
}

// ── Sample payloads (Integrations page and test sends) ────────

const SAMPLE_ORDER_STATUS = {
  'order.created': 'pending', 'order.confirmed': 'confirmed', 'order.assigned': 'assigned', 'order.pickup_assigned': 'pickup_assigned',
  'order.picked_up': 'picked_up', 'order.in_transit': 'in_transit', 'order.delivery_assigned': 'delivery_assigned',
  'order.out_for_delivery': 'out_for_delivery', 'order.delivered': 'delivered',
  'order.failed': 'failed', 'order.returned': 'returned', 'order.cancelled': 'cancelled', 'driver.assigned': 'assigned',
};
const SAMPLE_RETURN_STATUS = {
  'return.created': 'requested', 'return.approved': 'approved', 'return.picked_up': 'picked_up', 'return.refunded': 'refunded',
};

/**
 * buildSamplePayload
 * What `event` looks like when it is sent, built from the tenant's latest matching order, return
 * request or COD settlement, or from made-up values when there is none yet.
 * Returns { payload, source: 'latest' | 'example' }.
 */
export async function buildSamplePayload(tenantId, event, clientId = null) {
  let data = null;
  // clientId: a shipper's endpoint (docs/shipper-api-2026-11-23) gets a sample from that shipper's own orders, or a
  // made-up one, never another shipper's order; and order events only
  const own = clientId ? ' AND client_id = ?' : '';
  const ownArgs = clientId ? [clientId] : [];
  if (clientId && !SAMPLE_ORDER_STATUS[event]) return null;
  if (SAMPLE_ORDER_STATUS[event]) {
    const status = SAMPLE_ORDER_STATUS[event];
    const [row] = event === 'driver.assigned'
      ? await query(`SELECT id FROM orders WHERE tenant_id = ? AND driver_id IS NOT NULL${own} ORDER BY id DESC LIMIT 1`, [tenantId, ...ownArgs])
      : await query(`SELECT id FROM orders WHERE tenant_id = ? AND status = ?${own} ORDER BY id DESC LIMIT 1`, [tenantId, status, ...ownArgs]);
    const [any] = row ? [row] : await query(`SELECT id FROM orders WHERE tenant_id = ?${own} ORDER BY id DESC LIMIT 1`, [tenantId, ...ownArgs]);
    data = any ? await loadOrderPayload(tenantId, any.id) : null;
    if (data) data.status = status;
    else data = { ...exampleOrder(tenantId, status), ...(clientId ? { client_id: Number(clientId) } : {}) };
  } else if (SAMPLE_RETURN_STATUS[event]) {
    const [row] = await query('SELECT * FROM returns_requests WHERE tenant_id = ? ORDER BY id DESC LIMIT 1', [tenantId]).catch(() => []);
    data = row ? { ...row, status: SAMPLE_RETURN_STATUS[event] } : exampleReturn(tenantId, SAMPLE_RETURN_STATUS[event]);
  } else if (event === 'cod.settled') {
    const [row] = await query('SELECT id FROM cod_settlements WHERE tenant_id = ? ORDER BY id DESC LIMIT 1', [tenantId]).catch(() => []);
    data = row ? await codSettledData(tenantId, row.id) : null;
    if (!data) data = exampleSettlement(tenantId);
  } else {
    return null;
  }
  const source = data._example ? 'example' : 'latest';
  delete data._example;
  return { payload: { event, timestamp: new Date().toISOString(), tenant_id: tenantId, data }, source };
}

function exampleOrder(tenantId, status) {
  return {
    _example: true,
    id: 1024, tenant_id: tenantId, order_number: 'TRS-20261031-1024', tracking_token: 'A1B2C3D4E5F6', status,
    client_id: 12, client_email: 'orders@merchant.example', driver_id: 7, driver_name: 'Ahmed Khan', driver_phone: '+971500000007',
    sender_name: 'Merchant LLC', sender_phone: '+971500000001', sender_address: 'Warehouse 4, Al Quoz 1, Dubai',
    recipient_name: 'Sara Ali', recipient_phone: '+971501234567', recipient_email: null,
    recipient_address: 'Villa 12, Street 4, Al Barsha', recipient_area: 'Al Barsha', recipient_emirate: 'Dubai',
    recipient_lat: '25.1124000', recipient_lng: '55.2003000', order_type: 'standard', category: 'parcel', weight_kg: '1.50',
    payment_method: 'cod', payment_status: 'pending', cod_amount: '150.00', delivery_fee: '20.00', total_amount: '170.00',
    failure_reason: status === 'failed' ? 'Customer not reachable' : null, notes: null,
    proof_of_delivery: status === 'delivered' ? {
      delivered_at: '2026-10-31 14:22:10', location: { lat: 25.1125431, lng: 55.2001873, recorded_at: '2026-10-31 14:22:10' },
      photo_url: 'https://dispatch.traseallo.com/api/file?path=proofs/example-door.jpg', signature_url: null,
      photos: [{ url: 'https://dispatch.traseallo.com/api/file?path=proofs/example-door.jpg', taken_at: '2026-10-31 14:21:58', lat: 25.1125431, lng: 55.2001873 }],
    } : null,
    created_at: '2026-10-31 09:12:04', updated_at: '2026-10-31 13:40:22',
  };
}

function exampleReturn(tenantId, status) {
  return {
    _example: true,
    id: 58, tenant_id: tenantId, order_id: 1024, order_number: 'TRS-20261031-1024', reason: 'Wrong item', notes: null,
    pickup_address: 'Villa 12, Street 4, Al Barsha', pickup_date: '2026-11-02', status,
    created_at: '2026-10-31 15:02:10', updated_at: '2026-10-31 15:02:10', resolved_at: null, created_by: 3,
  };
}

function exampleSettlement(tenantId) {
  return {
    _example: true,
    id: 31, tenant_id: tenantId, driver_id: 7, driver_name: 'Ahmed Khan', amount: '320.00', order_ids: [1024, 1031],
    notes: 'cash', status: 'completed', settled_by: 1, settled_at: '2026-10-31 18:30:00',
    orders: [{ id: 1024, order_number: 'TRS-20261031-1024', cod_amount: '150.00' }, { id: 1031, order_number: 'TRS-20261031-1031', cod_amount: '170.00' }],
  };
}

// ── Event name helpers ────────────────────────────────────────

/** Map an order status to its webhook event name */
export function orderStatusToEvent(status) {
  const map = {
    confirmed:  'order.confirmed',
    assigned:   'order.assigned',
    pickup_assigned: 'order.pickup_assigned',
    picked_up:  'order.picked_up',
    in_transit: 'order.in_transit',
    delivery_assigned: 'order.delivery_assigned',
    out_for_delivery: 'order.out_for_delivery',
    delivered:  'order.delivered',
    failed:     'order.failed',
    returned:   'order.returned',
    cancelled:  'order.cancelled',
  };
  return map[status] || null;
}

/** Map a return status to its webhook event name */
export function returnStatusToEvent(status) {
  const map = {
    approved:         'return.approved',
    pickup_scheduled: 'return.pickup_scheduled',
    picked_up:        'return.picked_up',
    received:         'return.received',
    refunded:         'return.refunded',
    rejected:         'return.rejected',
  };
  return map[status] || null;
}
