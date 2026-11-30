import express from 'express';
import xss from 'xss';
import { query, execute } from '../lib/database.js';
import { assertNotHeld, waitingHolds, holdOut, okHold, CreditError } from '../lib/merchant-credit.js';
import { assertTakingOrders, PauseError } from '../lib/merchant-pause.js';
import { assertCanRetry, tryStates, tryState, allowOneMore, TriesError } from '../lib/delivery-tries.js';
import { canSeeCashflow } from '../lib/role-areas.js';
import { authMiddleware, requireRole } from '../middleware/auth.js';
import { sendSMS, interpolate } from '../lib/sms.js';
import { notifyOrderStatus, notifyDriverAssigned, notifyStatusChange } from '../lib/notify.js';
import { dispatchOrderWebhooks } from '../lib/webhook-dispatcher.js';
import { createInvoiceFromOrder } from './invoices.js';
import { closeOrders, closeFilterSql, CloseError } from '../lib/order-close.js';
import { getFinancialConfig, computeOrderFinancials } from '../lib/financial.js';
import { onOrderDelivered, onOrderReturned, onOrderCancelled, onOrderFailed, onOrderPickedUp, cascadeOrderPackages, syncOrderPackageCounts } from '../lib/order-lifecycle.js';
import { assignPickupDriver, afterDeliveryDriverChange, afterPickupCleared, isSplitOpen, canPickupSql, canPickupParams } from '../lib/pickup-assignment.js';
import { zoneOverrideNote } from '../lib/auto-assign.js';
import { orderLimitError, limitResponse } from '../lib/order-limits.js';
import { phoneProblem } from '../lib/validation.js';
import { ensureReturnColumns } from '../lib/return-orders.js';
import { uniqueOrderNumber } from '../lib/tenant-time.js';
import { cityFilter, orderCities } from '../lib/order-city.js';
import { searchSql } from '../lib/order-search.js';
import { codHeldSql } from '../lib/cod-cash.js';
import { warehouseFilter, orderInScope, scopeOf, ScopeError } from '../lib/user-warehouses.js';
import { generateAWB } from '../lib/awb.js';
import { generateShippingLabelPDF, labelFormatFromRequest, FORMAT_KEYS } from '../lib/shipping-labels.js';
import { checkLimit as checkLimitFn, getUsageStats } from '../middleware/plan-gate.js';
import { detectZone } from '../lib/zone-detect.js';
import { priceDelivery, isFeeOmitted } from '../lib/pricing.js';
import { merchantDiscount, discountAmount } from '../lib/merchant-discount.js';
import { listCharges, pickable, saveOrderExtras, extrasOf, extrasLock, changeOrderExtra, ExtraChargeError } from '../lib/extra-charges.js';
import { logAudit } from '../lib/audit.js';
import { deliveredSnapshot, deliveredEditLock, followDeliveredEdit } from '../lib/delivered-edit.js';
import { DROP_FIELDS, followOrderDropOff } from '../lib/dropoff-follow.js';
import { afterDeliveryView, changeDeliveredDriver, undoDelivery, DeliveredChangeError } from '../lib/delivered-change.js';
import { normalizeOrderType, mostUrgentOrderType } from '../lib/order-types.js';
import { packagesSchemaReady } from './packages.js';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { ensureOrderSourceColumns } from '../lib/order-source.js';
import { atWarehouseSql } from '../lib/warehouses.js';
// The Orders page's tabs and number cards (owner, Nov 12 2026; Figma "Simplify · Orders")
import { STAGES, CARDS, companyClock, stageRange, stageSql, cardSql, stageOrder, pageCounts } from '../lib/orders-page.js';
import { ensureSenderSchema, saveSender, markFeePaid, findSender, FEE_PAYERS } from '../lib/senders.js';
// The day a driver worked a job (Driver profile › Jobs dates, Nov 21 2026)
import { JOB_AT, COLLECTED_AT, jobRange } from '../lib/driver-jobs.js';
import { shipperGroups, shipperFiles, makeShipperLinks, statusGroups, statusFiles, ShipperOrdersError } from '../lib/shipper-orders.js';
import { disposition } from '../lib/download-name.js';
import { ensureWarehouseSchema, activeWarehouse, usesWarehouses, warehouseColumnsReady, atWarehouse,
  pickupColumnsReady, pickupPlace, placeSender } from '../lib/warehouses.js';
import { ensureOutForDeliveryStatus, orderStepsReady, statusOnDeliveryAssign, planDay } from '../lib/order-status.js';
import { rateOrder, RatingError } from '../lib/driver-ratings.js';
import { assertLicenceOk, LicenceError } from '../lib/driver-licence.js';
import { payerForNewOrder, setOrderFeePayer, feePayerOf, goodsFromEdit, isPayer, merchantFeePayer, isCashTotal, totalShort } from '../lib/fee-payer.js';
import { ensureWhatsAppSchema } from '../lib/whatsapp-messages.js';
import { toMetaLang } from '../lib/whatsapp-langs.js';
import { ORDER_PAY_METHODS } from '../lib/payment-methods.js';

const router = express.Router();

// Reads a driver doesn't need and that weren't scoped to their own orders (2026-11-14): company counts, the order search
// (names and tracking codes of every order) and any order's label, barcode, items and photos. Drivers read their own
// orders through GET / (scoped), /api/tracking/my-orders and /api/driver-app.
const staffReads = requireRole('admin', 'dispatcher');
router.use(authMiddleware);

// /orders/:id and everything under it: a team member limited to some warehouses gets 404 for another warehouse's
// order (release 1.4b, decision D14). Pre printed barcodes have their own ids (not orders).
router.param('id', async (req, res, next, id) => {
  if (req.path.startsWith('/pre-generated/')) return next();
  try {
    if (/^\d+$/.test(String(id)) && !(await orderInScope(req, id))) return res.status(404).json({ success: false, message: 'Order not found' });
    return next();
  } catch (err) { return next(err); }
});

/* ── Status transition map: the team's moves, next step only (owner, Nov 13 2026) ──────────────────────
 * Single source of truth for every status change the team makes by hand: PATCH /:id/status (the order
 * panel's Next step card, the merchant panel's Try again / Return), POST /bulk-status (the bar for
 * selected orders on Orders, Dispatch and the live map), POST /receive (Scan to receive, one step at a
 * time) and DELETE /:id (archive = cancel). Served to the UI by GET /meta/status-transitions so the menus
 * only offer these. The driver app's own routes (routes/driver-app.js), the web driver pages
 * (routes/tracking.js, their own map) and the automatic jobs do not use it.
 * docs/status-next-2026-11/RULES.md has this table with the code it was worked out from.
 *
 * The real flow (driver app, lib/order-status.js, docs/out-for-delivery-2026-11):
 *   Pending → Confirmed → Assigned (→ Accepted) → Picked Up → [In Transit at a warehouse]
 *     → [Assigned Delivery] → Out for Delivery → Delivered
 *   with its own pickup driver: Confirmed → Assigned Pickup → Picked Up → …
 *   Steps in [ ] are optional: most parcels go Picked Up → Out for Delivery.
 *
 *  From               Next (forward)                         Exits               Back (corrections)
 *  pending            confirmed                              cancelled           .
 *  confirmed          assigned, pickup_assigned, picked_up   cancelled           .
 *  assigned           accepted, picked_up (pickup_assigned)  cancelled           confirmed
 *  accepted           picked_up (pickup_assigned)            cancelled           assigned
 *  pickup_assigned    picked_up                              cancelled           confirmed
 *  picked_up          in_transit, delivery_assigned,         failed, returned    .
 *                     out_for_delivery
 *  in_transit         delivery_assigned, out_for_delivery,   failed, returned    . (In Transit again = move warehouse)
 *                     delivered (only when NOT in a warehouse)
 *  delivery_assigned  out_for_delivery                       failed, returned    in_transit
 *  out_for_delivery   delivered                              failed, returned    in_transit
 *  delivered          .                                      .                   .
 *  failed             .                                      returned            confirmed (try again)
 *  returned           .                                      .                   .
 *  cancelled          .                                      .                   pending (reopen)
 *
 * Why each forward move is a real next step:
 *  - pending → confirmed only. Assigned Pickup came off: it skipped Confirmed (choosing a driver is its own
 *    action, Assign driver / Assign pickup driver, and is not limited by this map).
 *  - confirmed → assigned / pickup_assigned: a driver (or a pickup driver) is chosen; the map only routes the
 *    menu to the driver chooser (TRANSITION_REQUIREMENTS). confirmed → picked_up: the merchant brought the
 *    parcel in (drop off at the office or a hub), the same step Scan to receive records ("Brought in at …").
 *  - assigned → picked_up: Accepted is the driver's own "yes" in the app, not a step the parcel goes through;
 *    the app's pickup confirm takes Assigned straight to Picked Up too. assigned / accepted → pickup_assigned
 *    is sideways (the pickup handed to its own pickup driver, the same place in the flow), not ahead.
 *  - pickup_assigned → picked_up only. In Transit came off: it skipped Picked Up. Scan to receive on such an
 *    order now records Picked Up first, then In Transit (two steps, both in this map).
 *  - picked_up → in_transit (into a warehouse), delivery_assigned (its delivery driver chosen), or
 *    out_for_delivery (the driver sets off: In Transit is optional, the driver app's Start delivery does it).
 *  - in_transit → delivery_assigned / out_for_delivery (Assigned Delivery is optional: a driver who already
 *    has it sets off). in_transit → delivered only for a direct order: In Transit without a warehouse is the
 *    older "on the way with the driver" step (companies without warehouses, the app before Out for Delivery),
 *    so Delivered is its next step. In a warehouse (AT_WAREHOUSE_TRANSITIONS) it must go out first.
 *  - delivery_assigned → out_for_delivery only. Delivered came off: it skipped Out for Delivery (the app's
 *    Deliver also records Out for Delivery first on such an order).
 *  - out_for_delivery → delivered.
 *  Exits stay where they are allowed today: Cancelled before the parcel is collected; Failed and Returned once
 *  it is in our hands (Returned is final, so a failed order can still go back to the merchant).
 *  Back moves are the corrections the map already had, with what they undo in changeOrderStatus (drivers
 *  taken off, back to the queue, back to a warehouse); none of them jumps ahead.
 *  Its own status again is refused (SAME_STATUS: it only re-sent the customer's message and rewrote the time),
 *  except In Transit with a warehouse, which moves the parcel to that warehouse.
 */
export const VALID_TRANSITIONS = {
  pending:    ['confirmed', 'cancelled'],
  confirmed:  ['assigned', 'pickup_assigned', 'picked_up', 'cancelled'],
  assigned:   ['accepted', 'picked_up', 'pickup_assigned', 'cancelled', 'confirmed'],
  accepted:   ['picked_up', 'pickup_assigned', 'cancelled', 'assigned'],
  // Its own pickup driver collects it; back to Confirmed removes the drivers
  pickup_assigned: ['picked_up', 'confirmed', 'cancelled'],
  picked_up:  ['in_transit', 'delivery_assigned', 'out_for_delivery', 'failed', 'returned'],
  // Delivered only when it is not waiting in a warehouse (AT_WAREHOUSE_TRANSITIONS)
  in_transit: ['delivery_assigned', 'out_for_delivery', 'delivered', 'failed', 'returned'],
  // Given its delivery driver, not out yet; back to In transit (a warehouse) removes the driver
  delivery_assigned: ['out_for_delivery', 'failed', 'returned', 'in_transit'],
  // On the way to the recipient now; back to In transit when the driver brings it back to a warehouse
  out_for_delivery: ['delivered', 'failed', 'returned', 'in_transit'],
  delivered:  [],
  failed:     ['returned', 'confirmed'],
  returned:   [],
  cancelled:  ['pending'],
};
// An order waiting in a warehouse (lib/warehouses.js atWarehouse) has these instead: it goes out before it is delivered
export const AT_WAREHOUSE_TRANSITIONS = {
  in_transit: VALID_TRANSITIONS.in_transit.filter(s => s !== 'delivered'),
};
// The forward order of the steps (sideways steps share a place), to name the next step when a move skips ahead
export const STATUS_FLOW = ['pending', 'confirmed', ['assigned', 'pickup_assigned'], 'accepted', 'picked_up', 'in_transit',
  'delivery_assigned', 'out_for_delivery', 'delivered'];
const FLOW_RANK = Object.fromEntries(STATUS_FLOW.flatMap((s, i) => (Array.isArray(s) ? s : [s]).map(x => [x, i])));
const EXITS = ['failed', 'returned', 'cancelled'];
/** The statuses the team may move this order to (its own status is not listed: In Transit again moves warehouse) */
export function nextStepsFor(order) {
  if (!order) return [];
  if (AT_WAREHOUSE_TRANSITIONS[order.status] && atWarehouse(order)) return AT_WAREHOUSE_TRANSITIONS[order.status];
  return VALID_TRANSITIONS[order.status] || [];
}
/**
 * Why a move is refused: { message, next }. A move that skips ahead names the step to take first, the
 * allowed step closest to the one asked for ("Next step is Out for Delivery"); next is null otherwise.
 */
function refusedMove(order, to, allowed) {
  const from = order.status;
  if (!allowed.length) return { message: `The order is ${statusLabel(from)}: its status can't change any more`, next: null };
  const want = FLOW_RANK[to];
  if (want != null && FLOW_RANK[from] != null && want > FLOW_RANK[from]) {
    const before = allowed.filter(s => !EXITS.includes(s) && FLOW_RANK[s] != null && FLOW_RANK[s] > FLOW_RANK[from] && FLOW_RANK[s] < want);
    const next = before.sort((a, b) => FLOW_RANK[b] - FLOW_RANK[a])[0] || null;
    if (next) return { message: `Next step is ${statusLabel(next)}`, next };
  }
  return { message: `Cannot change status from ${statusLabel(from)} to ${statusLabel(to)}`, next: null };
}
// Extra preconditions PATCH /:id/status enforces on top of the map (why an allowed move can still be refused).
export const TRANSITION_REQUIREMENTS = {
  assigned: 'Assign a driver first',
  pickup_assigned: 'Assign a pickup driver first',
  delivery_assigned: 'Assign a delivery driver first',
};
// The statuses' English names (the dashboard shows its own translations from the codes)
const STATUS_NAMES = {
  pending: 'Pending', confirmed: 'Confirmed', assigned: 'Assigned', accepted: 'Accepted', pickup_assigned: 'Assigned Pickup',
  picked_up: 'Picked Up', in_transit: 'In Transit', delivery_assigned: 'Assigned Delivery', out_for_delivery: 'Out for Delivery',
  delivered: 'Delivered', failed: 'Failed', returned: 'Returned', cancelled: 'Cancelled',
};
const statusLabel = (s) => STATUS_NAMES[s] || String(s).replace(/_/g, ' ');
// What a shared order action answers: { status, body } for the route (or a bulk result row)
const reply = (status, body) => ({ status, body });


/* ══════════════════════════════════════════════════════════════
   MODULE B — AWB Number Generation & Shipping Labels
   ══════════════════════════════════════════════════════════════ */

// Ensure awb_number column + AWB sequence table exist
async function ensureAWBSchema() {
  try {
    await execute(`ALTER TABLE orders ADD COLUMN awb_number VARCHAR(40) NULL AFTER tracking_token`);
  } catch (_) { /* column already exists */ }
  try {
    await execute(`ALTER TABLE orders ADD INDEX idx_awb_number (awb_number)`);
  } catch (_) { /* index already exists */ }
  await execute(`
    CREATE TABLE IF NOT EXISTS awb_sequences (
      tenant_id INT NOT NULL PRIMARY KEY,
      last_sequence INT NOT NULL DEFAULT 0,
      tenant_code VARCHAR(10) NOT NULL DEFAULT '',
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
}
ensureAWBSchema().catch(e => console.error('AWB schema init:', e.message));


/**
 * Get label template for a tenant from settings, or return defaults.
 */
async function getLabelTemplate(tenantId) {
  try {
    const [row] = await query(
      "SELECT `value` FROM settings WHERE tenant_id = ? AND `key` = 'label_template'",
      [tenantId]
    );
    if (row?.value) return JSON.parse(row.value);
  } catch (_) {}
  return null; // will use defaults in the generator
}

// GET /api/orders/stats — aggregate KPIs for the tenant
router.get('/stats', staffReads, async (req, res) => {
  try {
    await ensureReturnColumns().catch(() => {}); // customer_returns reads returns_requests
    const [counts] = await query(
      `SELECT
         COUNT(*) as total,
         SUM(status = 'pending')    as pending,
         SUM(status = 'confirmed')  as confirmed,
         SUM(status = 'assigned')   as assigned,
         SUM(status = 'accepted')   as accepted,
         SUM(status = 'picked_up')  as picked_up,
         SUM(status = 'in_transit') as in_transit,
         SUM(status = 'out_for_delivery') as out_for_delivery,
         SUM(status = 'pickup_assigned') as pickup_assigned,
         SUM(status = 'delivery_assigned') as delivery_assigned,
         SUM(status = 'delivered')  as delivered,
         SUM(status = 'failed')     as failed,
         SUM(status = 'returned')   as returned,
         SUM(status = 'cancelled')  as cancelled,
         SUM(status = 'delivered' AND EXISTS (SELECT 1 FROM returns_requests r
             WHERE r.tenant_id = orders.tenant_id AND r.order_id = orders.id AND r.status NOT IN ('rejected', 'cancelled'))) as customer_returns,
         -- What deliveries earned, as Reports counts revenue (delivered, less discounts)
         COALESCE(SUM(CASE WHEN status = 'delivered' THEN delivery_fee - COALESCE(discount, 0) END), 0) as total_revenue,
         COALESCE(SUM(cod_amount), 0)     as total_cod,
         COALESCE(SUM(total_amount), 0)   as total_amount,
         COALESCE(SUM(commission_amount), 0) as total_commission,
         COALESCE(SUM(vat_amount), 0)     as total_vat,
         COALESCE(SUM(net_payable), 0)    as total_net_payable,
         SUM(DATE(created_at) = CURDATE()) as today,
         SUM(YEARWEEK(created_at, 1) = YEARWEEK(CURDATE(), 1)) as this_week,
         SUM(YEAR(created_at) = YEAR(CURDATE()) AND MONTH(created_at) = MONTH(CURDATE())) as this_month
       FROM orders WHERE tenant_id = ?`,
      [req.tenantId]
    );
    const byType = await query(
      `SELECT order_type, COUNT(*) as count FROM orders WHERE tenant_id = ? GROUP BY order_type`,
      [req.tenantId]
    );
    const byPayment = await query(
      `SELECT payment_method, COUNT(*) as count FROM orders WHERE tenant_id = ? GROUP BY payment_method`,
      [req.tenantId]
    );
    const topClients = await query(
      `SELECT c.id, c.full_name, c.company_name, c.type,
              COUNT(o.id) as total_orders,
              SUM(CASE WHEN o.status='delivered' THEN 1 ELSE 0 END) as delivered_orders,
              COALESCE(SUM(o.delivery_fee), 0) as revenue
       FROM orders o
       INNER JOIN clients c ON o.client_id = c.id
       WHERE o.tenant_id = ?
       GROUP BY c.id ORDER BY total_orders DESC LIMIT 5`,
      [req.tenantId]
    );
    return res.json({ success: true, data: { ...counts, by_type: byType, by_payment: byPayment, top_clients: topClients, top_merchants: topClients } });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Failed to fetch order stats' });
  }
});

// GET /api/orders
// The orders list's filters (GET /orders, /orders/list-counts, /orders/export share them, release 1.4a):
// status (one or a list, or customer_returns), driver, merchant, zone, type, payment, created dates, planned days,
// search (lib/order-search.js, Nov 24 2026: order number, reference, AWB, tracking token or link, customer, phones, shipper,
// area, address and zone, folded for Arabic; on a dated tab of the Orders page it looks at every day unless days are
// picked), and the Dispatch List view's own:
//   tab       deliveries (not return orders) | pickups (waiting for pickup) | returns (return orders) | at_warehouse
//             (waiting at a warehouse now): the List view's tabs, the same as Dispatch's (release 1.5a)
//   kind      open | delivered | problems (failed, returned, cancelled) | returns: the List view's State filter
//   source    typed (made in the dashboard) | import | api | history (past orders imported)
//   needs     unpriced (open, fee 0) | failed | cash (delivered cash not handed in yet)
//   warehouse_id  orders at that warehouse or sent from it, and only the person's warehouses (wf: lib/user-warehouses.js)
//   city      the order's emirate or city (lib/order-city.js): one, or a comma list; __none = orders without one
//   job_from / job_to  the days a driver worked the job (Driver profile › Jobs, lib/driver-jobs.js)
// and the Orders page's own (lib/orders-page.js): stage (current, scheduled, completed, incomplete, history), card (the
// number cards on Current: no_driver, with_driver, at_warehouse, cash), from and to (the company's days of a dated tab).
// skipKind leaves `kind` out (the tab counts are counted across it). Returns { where, params, range, orderBy } (range: a
// dated tab's days, `all` when a search looks at every day; orderBy: the search's best matches first, for ORDER BY).
const CLOSED_STATUSES = ['delivered', 'completed', 'failed', 'returned', 'cancelled'];
// The list's sorts by a column (?sort_by=); a search's best matches go first only without one
const SORT_COLS = ['date', 'cod', 'zone', 'status', 'recipient', 'order_number', 'delivered_at', 'picked_up_at'];
const validSort = (v) => SORT_COLS.includes(v);
// A dated tab's days for the page: { from, to }, or every day ({ from: null, to: null, all: true }) for a search
const periodOf = (range) => (range.all ? { from: null, to: null, all: true } : { from: range.from, to: range.to });
const PICKUP_WAITING = ['pending', 'confirmed', 'pickup_assigned'];
async function listFilters(q, tenantId, { skipKind = false, skipTab = false, wf = null } = {}) {
  const { status, driver_id, client_id, zone_id, date_from, date_to, order_type, payment_method, search } = q;
  let where = 'WHERE o.tenant_id = ?';
  const params = [tenantId];

  if (status === 'customer_returns') {
    // Delivered orders a customer is returning (or returned): they stay Delivered, so the
    // status counts still add up, and this finds them
    where += ` AND o.status = 'delivered' AND EXISTS (SELECT 1 FROM returns_requests r
               WHERE r.tenant_id = o.tenant_id AND r.order_id = o.id AND r.status NOT IN ('rejected', 'cancelled'))`;
  } else if (status) {
    // One status, or a comma-separated list (Dashboard 2.0 views: "pending,confirmed" = To assign)
    const statuses = String(status).split(',').map((s) => s.trim()).filter(Boolean);
    if (statuses.length > 1) { where += ` AND o.status IN (${statuses.map(() => '?').join(',')})`; params.push(...statuses); }
    else { where += ' AND o.status = ?'; params.push(statuses[0] || ''); }
  }
  if (driver_id) { where += ' AND o.driver_id = ?'; params.push(driver_id); }
  // Closed after Delivered (Velora, Nov 19 2026): close=open (finished, not closed yet) | closed
  if (q.close) where += closeFilterSql(String(q.close));
  // Driver profile › Jobs › Collected (Velora, Nov 18 2026): the orders this driver picked up, as the pickup driver of a
  // split order or as the delivery driver who collected it (lib/pickup-assignment.js canPickupSql, the app's own rule)
  if (/^\d+$/.test(String(q.collected_by || ''))) {
    where += ` AND o.picked_up_at IS NOT NULL AND ${canPickupSql('o')}`;
    params.push(...canPickupParams(Number(q.collected_by)));
  }
  // client_id=none: the company's own orders, with no shipper (Orders › By shipper, Nov 21 2026)
  if (client_id === 'none') where += ' AND o.client_id IS NULL';
  else if (client_id) { where += ' AND o.client_id = ?'; params.push(client_id); }
  // One zone, or a comma list (Dispatch / Orders zone filter, Nov 17 2026: several zones at once)
  if (zone_id) {
    const zones = String(zone_id).split(',').map((z) => z.trim()).filter((z) => /^\d+$/.test(z));
    if (zones.length > 1) { where += ` AND o.zone_id IN (${zones.map(() => '?').join(',')})`; params.push(...zones); }
    else if (zones.length === 1) { where += ' AND o.zone_id = ?'; params.push(zones[0]); }
  }
  // The city filter (Nov 16 2026, lib/order-city.js): the order's emirate or city, one or a comma list
  if (q.city) { const cf = cityFilter(q.city, 'o'); where += cf.sql; params.push(...cf.params); }
  if (order_type) { where += ' AND o.order_type = ?'; params.push(order_type); }
  if (payment_method) { where += ' AND o.payment_method = ?'; params.push(payment_method); }
  if (date_from) { where += ' AND DATE(o.created_at) >= ?'; params.push(date_from); }
  if (date_to) { where += ' AND DATE(o.created_at) <= ?'; params.push(date_to); }
  // Driver profile › Jobs, the days picked (Nov 21 2026): the day the driver worked the job on the company's
  // calendar — when it closed, else when they picked it up, else when the order was made (lib/driver-jobs.js).
  // Collected counts the pickup day. Only one day sent = that day.
  if (q.job_from || q.job_to) {
    const clock = await companyClock(tenantId);
    const jr = jobRange(q.job_from, q.job_to, clock.tz);
    if (jr) {
      const at = /^\d+$/.test(String(q.collected_by || '')) ? COLLECTED_AT('o') : JOB_AT('o');
      where += ` AND ${at} >= ? AND ${at} < ?`;
      params.push(jr.fromUtc, jr.toUtc);
    }
  }
  // The day a leg is planned for (run sheets): ?delivery_date= / ?pickup_date= YYYY-MM-DD
  for (const key of ['delivery_date', 'pickup_date']) {
    const v = String(q[key] || '');
    if (/^\d{4}-\d{2}-\d{2}$/.test(v) && orderStepsReady()) { where += ` AND o.${key} = ?`; params.push(v); }
  }
  const closed = CLOSED_STATUSES.map(() => '?').join(',');
  if (!skipTab) {
    if (q.tab === 'deliveries') where += " AND o.order_type <> 'return'";
    else if (q.tab === 'pickups') { where += ` AND o.status IN (${PICKUP_WAITING.map(() => '?').join(',')})`; params.push(...PICKUP_WAITING); }
    else if (q.tab === 'returns') where += " AND o.order_type = 'return'";
    else if (q.tab === 'at_warehouse') { await ensureWarehouseSchema(); where += ` AND ${atWarehouseSql('o')}`; }
  }
  if (!skipKind) {
    if (q.kind === 'open') { where += ` AND o.status NOT IN (${closed})`; params.push(...CLOSED_STATUSES); }
    else if (q.kind === 'delivered') where += " AND o.status IN ('delivered', 'completed')";
    else if (q.kind === 'problems') where += " AND o.status IN ('failed', 'returned', 'cancelled')";
    else if (q.kind === 'returns') where += " AND o.order_type = 'return'";
  }
  // The Orders page's tab and number card (lib/orders-page.js)
  let range = null;
  if (STAGES.includes(q.stage)) {
    const clock = await companyClock(tenantId);
    range = stageRange(q.stage, q, clock);
    const st = stageSql(q.stage, clock, range, { stepsReady: orderStepsReady() });
    where += st.sql; params.push(...st.params);
    if (q.stage === 'current' && CARDS.includes(q.card)) { await ensureWarehouseSchema(); where += cardSql(q.card, atWarehouseSql('o')); }
  }
  if (q.needs === 'unpriced') { where += ` AND COALESCE(o.delivery_fee, 0) <= 0 AND o.order_type <> 'return' AND o.status NOT IN (${closed})`; params.push(...CLOSED_STATUSES); }
  else if (q.needs === 'failed') where += " AND o.status = 'failed'";
  else if (q.needs === 'cash') where += ` AND ${codHeldSql('o')}`;
  if (q.source && await ensureOrderSourceColumns()) {
    if (q.source === 'typed') where += " AND (o.created_via IS NULL OR o.created_via NOT IN ('import', 'import_history', 'api'))";
    else if (q.source === 'history') where += " AND o.created_via = 'import_history'";
    else if (['import', 'api'].includes(q.source)) { where += ' AND o.created_via = ?'; params.push(q.source); }
  }
  // The warehouse picked (warehouse_id) and the person's warehouses (release 1.4b, D14): the caller's warehouseFilter
  if (wf?.sql) { where += wf.sql; params.push(...wf.params); }
  // The search last (lib/order-search.js), so the cheaper filters above rule rows out first. Its columns exist after
  // ensureOrderSourceColumns (the reference and the second phone)
  let orderBy = null;
  if (String(search ?? '').trim()) {
    await ensureOrderSourceColumns();
    const found = await searchSql(search, 'o');
    if (found) { where += found.sql; params.push(...found.params); orderBy = found.orderBy; }
  }
  return { where, params, range, orderBy };
}

// /api/orders lets a driver's token in (index.js). The driver web dashboard's Barcode page lists orders here, so a driver
// gets only their own (delivery or pickup) and never the team's note (orders.notes); GET /:id and the changes are staff only
router.get('/', async (req, res) => {
  try {
    const { page = 1, limit = 50, sort_by, sort_dir } = req.query;
    const pg = parseInt(page, 10) || 1;
    const lim = parseInt(limit, 10) || 50;
    const offset = (pg - 1) * lim;

    let wf;
    try { wf = await warehouseFilter(req); } catch (err) { if (err instanceof ScopeError) return res.status(403).json({ success: false, code: err.code, message: err.message }); throw err; }
    const { where: listWhere, params, range, orderBy: best } = await listFilters(req.query, req.tenantId, { wf });
    let where = listWhere;
    const isDriver = req.user?.role === 'driver' && !req.user?.permissions?.platform_owner;
    if (isDriver) {
      const [me] = await query('SELECT id FROM drivers WHERE user_id = ? AND tenant_id = ?', [req.user.id, req.tenantId]);
      where += ' AND (o.driver_id = ? OR o.pickup_driver_id = ?)';
      params.push(me?.id ?? 0, me?.id ?? 0);
    }

    await ensureReturnColumns().catch(() => {});
    const [{ total }] = await query(`SELECT COUNT(*) as total FROM orders o ${where}`, params);
    const orders = await query(
      `SELECT o.*, d.full_name as driver_name, d.phone as driver_phone, d.vehicle_type,
              c.full_name as client_name, c.company_name as client_company, z.name as zone_name,
              (SELECT pd.full_name FROM drivers pd WHERE pd.id = o.pickup_driver_id) AS pickup_driver_name,
              ${warehouseColumnsReady() ? '(SELECT w.name FROM warehouses w WHERE w.id = o.warehouse_id) AS warehouse_name,' : ''}
              ${pickupColumnsReady() ? '(SELECT w.name FROM warehouses w WHERE w.id = o.pickup_warehouse_id) AS pickup_warehouse_name,' : ''}
              COALESCE(oa.assigned_at, osl_assign.created_at, o.created_at) AS assigned_at,
              -- Stops of a multi-stop order (the list shows its first recipient and "+N more"):
              -- packages sharing a stop number, else a recipient, as POST / groups them
              (SELECT COUNT(DISTINCT COALESCE(CONCAT('#', p.stop_seq),
                        CONCAT_WS('|', LOWER(TRIM(p.recipient_name)), TRIM(p.recipient_phone), LOWER(TRIM(p.address)))))
                 FROM packages p WHERE p.order_id = o.id) AS stop_count,
              -- An open customer return (the order still reads Delivered)
              (SELECT r.status FROM returns_requests r
                WHERE r.tenant_id = o.tenant_id AND r.order_id = o.id AND r.status NOT IN ('rejected', 'cancelled')
                ORDER BY r.id DESC LIMIT 1) AS return_status
       FROM orders o
       LEFT JOIN drivers d ON o.driver_id = d.id
       LEFT JOIN clients c ON o.client_id = c.id
       LEFT JOIN zones z ON o.zone_id = z.id
       LEFT JOIN order_assignments oa ON oa.order_id = o.id AND oa.driver_id = o.driver_id AND oa.is_current = TRUE
       LEFT JOIN (SELECT order_id, MIN(created_at) AS created_at FROM order_status_logs WHERE status = 'assigned' GROUP BY order_id) osl_assign ON osl_assign.order_id = o.id
       ${where} ORDER BY ${(() => {
         const validCols = { date:'o.created_at', cod:'o.cod_amount', zone:'z.name', status:'o.status', recipient:'o.recipient_name', order_number:'o.order_number', delivered_at:'o.delivered_at', picked_up_at:'o.picked_up_at' };
         const col = validCols[sort_by];
         if (col) { const d = sort_dir === 'asc' ? 'ASC' : 'DESC'; return `${col} ${d}`; }
         // The Orders page: the soonest planned first on Scheduled, the latest first on its other tabs
         const byStage = STAGES.includes(req.query.stage) ? stageOrder(req.query.stage, { stepsReady: orderStepsReady() }) : null;
         const usual = byStage || 'GREATEST(COALESCE(o.delivered_at, o.created_at), COALESCE(o.failed_at, o.created_at), o.created_at) DESC';
         // A search: what was typed in full first, then phones, then names (lib/order-search.js), each in the usual order
         return best ? `${best.sql}, ${usual}` : usual;
       })()}
       LIMIT ${lim} OFFSET ${offset}`,
      [...params, ...(best && !validSort(sort_by) ? best.params : [])]
    );  
    // Waiting for an OK over the merchant's credit limit (release 1.8d-b2), and the tries of failed orders (release 1.8d-c): the List view marks them
    const held = await waitingHolds(req.tenantId, orders.map(o => o.id)).catch(() => new Map());
    const tries = await tryStates(req.tenantId, orders).catch(() => new Map());
    const mark = (o) => ({ ...o, ...(held.has(Number(o.id)) ? { hold: { waiting: true, reason: 'credit_limit' } } : {}), ...(tries.has(Number(o.id)) ? { tries: tries.get(Number(o.id)) } : {}) });
    if (isDriver) orders.forEach((o) => { delete o.notes; });
    return res.json({ success: true, data: held.size || tries.size ? orders.map(mark) : orders, pagination: { total, page: pg, limit: lim },
      ...(range ? { period: periodOf(range) } : {}) });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Failed to fetch orders' });
  }
});

// GET /api/orders/list-counts — the Dispatch List view's tab and "needs you" counts for the filters it has
// (release 1.4a): all, open, delivered, problems, returns, and unpriced, failed, cash with drivers
// GET /api/orders/cities: the company's cities for the city filter (Nov 16 2026, lib/order-city.js), most orders first,
// and how many orders have none: { cities: [{ name, orders }], none }
router.get('/cities', requireRole('admin', 'dispatcher'), async (req, res) => {
  try { return res.json({ success: true, data: await orderCities(req.tenantId) }); }
  catch (err) { console.error('[orders/cities]', err.message); return res.status(500).json({ success: false, message: 'Failed to load the cities' }); }
});

router.get('/list-counts', requireRole('admin', 'dispatcher'), async (req, res) => {
  try {
    let wf;
    try { wf = await warehouseFilter(req); } catch (err) { if (err instanceof ScopeError) return res.status(403).json({ success: false, code: err.code, message: err.message }); throw err; }
    // The tabs are counted across the tab and "needs you"; the State filter (kind) and the others apply (release 1.5a)
    const { where, params } = await listFilters({ ...req.query, needs: undefined }, req.tenantId, { skipTab: true, wf });
    await ensureWarehouseSchema();
    const closed = CLOSED_STATUSES.map(() => '?').join(',');
    const pick = PICKUP_WAITING.map(() => '?').join(',');
    const [r] = await query(
      `SELECT COUNT(*) AS \`all\`,
              COALESCE(SUM(o.order_type <> 'return'), 0) AS deliveries,
              COALESCE(SUM(o.status IN (${pick})), 0) AS pickups,
              COALESCE(SUM(${atWarehouseSql('o')}), 0) AS at_warehouse,
              COALESCE(SUM(o.status NOT IN (${closed})), 0) AS open,
              COALESCE(SUM(o.status IN ('delivered', 'completed')), 0) AS delivered,
              COALESCE(SUM(o.status IN ('failed', 'returned', 'cancelled')), 0) AS problems,
              COALESCE(SUM(o.order_type = 'return'), 0) AS returns,
              COALESCE(SUM(COALESCE(o.delivery_fee, 0) <= 0 AND o.order_type <> 'return' AND o.status NOT IN (${closed})), 0) AS unpriced,
              COALESCE(SUM(o.status = 'failed'), 0) AS failed,
              COALESCE(SUM(${codHeldSql('o')}), 0) AS cash
       FROM orders o ${where}`,
      [...PICKUP_WAITING, ...CLOSED_STATUSES, ...CLOSED_STATUSES, ...params]);
    const data = Object.fromEntries(Object.entries(r || {}).map(([k, v]) => [k, Number(v) || 0]));
    return res.json({ success: true, data });
  } catch (err) {
    console.error('[Orders] list-counts error:', err);
    return res.status(500).json({ success: false, message: 'Failed to count orders' });
  }
});

// GET /api/orders/page-counts — the Orders page's tab counts and number cards (lib/orders-page.js) for its filters
// (merchant, driver, area, search, the person's warehouses). Completed and Incomplete count the days picked
// (?from= ?to=, today unless picked). { current, scheduled, completed, incomplete, no_driver, with_driver, at_warehouse,
// cash: { orders, amount }, currency, today, period }
router.get('/page-counts', requireRole('admin', 'dispatcher'), async (req, res) => {
  try {
    let wf;
    try { wf = await warehouseFilter(req); } catch (err) { if (err instanceof ScopeError) return res.status(403).json({ success: false, code: err.code, message: err.message }); throw err; }
    const base = { ...req.query, stage: undefined, card: undefined, needs: undefined, kind: undefined, tab: undefined };
    const { where, params } = await listFilters(base, req.tenantId, { wf, skipTab: true, skipKind: true });
    await ensureWarehouseSchema();
    const clock = await companyClock(req.tenantId);
    const range = stageRange('completed', req.query, clock);
    const data = await pageCounts(where, params, clock, range, { stepsReady: orderStepsReady(), atWarehouse: atWarehouseSql('o') });
    return res.json({ success: true, data: { ...data, currency: clock.currency, today: clock.today, period: periodOf(range) } });
  } catch (err) {
    console.error('[Orders] page-counts error:', err);
    return res.status(500).json({ success: false, message: 'Failed to count orders' });
  }
});

// GET /api/orders/export — the List view's export, made on the server with the same filters (release 1.4a):
// a CSV of at most 50,000 orders, newest first, times in the company's time zone. X-Export-Total says how many
// matched, so the page can say when the file was cut at the cap.
const EXPORT_CAP = 50000;
const csvCell = (v) => {
  let s = v == null ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // never a formula when opened in a spreadsheet
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
router.get('/export', requireRole('admin', 'dispatcher'), async (req, res) => {
  try {
    let wf;
    try { wf = await warehouseFilter(req); } catch (err) { if (err instanceof ScopeError) return res.status(403).json({ success: false, code: err.code, message: err.message }); throw err; }
    const { where, params } = await listFilters(req.query, req.tenantId, { wf });
    const refs = await ensureOrderSourceColumns();
    const [{ total }] = await query(`SELECT COUNT(*) AS total FROM orders o ${where}`, params);
    const rows = await query(
      `SELECT o.order_number, ${refs ? 'o.reference_id' : 'NULL AS reference_id'}, o.created_at, o.status,
              COALESCE(NULLIF(c.company_name, ''), c.full_name) AS merchant, o.recipient_name, o.recipient_phone,
              o.recipient_area, o.recipient_emirate, z.name AS zone_name, d.full_name AS driver_name,
              o.payment_method, o.cod_amount, o.delivery_fee, o.discount, o.delivered_at
       FROM orders o LEFT JOIN clients c ON c.id = o.client_id LEFT JOIN zones z ON z.id = o.zone_id
       LEFT JOIN drivers d ON d.id = o.driver_id
       ${where} ORDER BY o.created_at DESC, o.id DESC LIMIT ${EXPORT_CAP}`, params);
    const [t] = await query('SELECT timezone FROM tenants WHERE id = ?', [req.tenantId]);
    let tz = t?.timezone || 'Asia/Dubai';
    try { new Intl.DateTimeFormat('en', { timeZone: tz }); } catch { tz = 'Asia/Dubai'; }
    const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    const when = (v) => {
      if (!v) return '';
      const d = v instanceof Date ? v : new Date(`${String(v).replace(' ', 'T')}Z`);
      return Number.isNaN(d.getTime()) ? String(v) : fmt.format(d).replace(',', '');
    };
    const head = ['Order number', 'Reference', 'Created', 'Status', 'Merchant', 'Customer', 'Phone', 'Area', 'City', 'Zone', 'Driver',
      'Payment', 'Cash to collect', 'Delivery fee', 'Discount', 'Delivered at'];
    const lines = [head, ...rows.map(o => [o.order_number, o.reference_id, when(o.created_at), o.status, o.merchant, o.recipient_name, o.recipient_phone,
      o.recipient_area, o.recipient_emirate, o.zone_name, o.driver_name, o.payment_method, o.cod_amount, o.delivery_fee, o.discount, when(o.delivered_at)])];
    const day = fmt.format(new Date()).slice(0, 10);
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', `attachment; filename="orders-${day}.csv"`);
    res.set('X-Export-Total', String(total));
    res.set('X-Export-Capped', total > EXPORT_CAP ? '1' : '0');
    res.set('Access-Control-Expose-Headers', 'X-Export-Total, X-Export-Capped, Content-Disposition');
    res.set('Cache-Control', 'no-store');
    return res.send('\ufeff' + lines.map(l => l.map(csvCell).join(',')).join('\r\n'));
  } catch (err) {
    console.error('[Orders] export error:', err);
    return res.status(500).json({ success: false, message: 'Failed to export orders' });
  }
});

/* Orders › By shipper (owner, Nov 21 2026; lib/shipper-orders.js): the page's tab and filters split per shipper, a file
   per shipper (PDF or CSV, several in one .zip) and a link per shipper to send on WhatsApp. Admins and dispatchers, as
   the export. The POSTs carry the page's filters in `filters` (the same keys as GET /orders) and the PDF's words. */
const SHIPPER_FILTER_KEYS = ['search', 'driver_id', 'zone_id', 'city', 'stage', 'card', 'from', 'to', 'close', 'warehouse_id'];
const shipperFilters = (raw) => Object.fromEntries(SHIPPER_FILTER_KEYS
  .map(k => [k, raw && typeof raw === 'object' && raw[k] != null && typeof raw[k] !== 'object' ? String(raw[k]).slice(0, 200) : ''])
  .filter(([, v]) => v));
// The list's filters as " AND …" after the company (listFilters always starts with it), for lib/shipper-orders.js
async function shipperScope(req, filters, { keepShipper = false } = {}) {
  const wf = await warehouseFilter(req, filters.warehouse_id || null);
  const { where, params, range } = await listFilters({ ...filters, client_id: keepShipper ? filters.client_id || undefined : undefined }, req.tenantId, { wf });
  const head = 'WHERE o.tenant_id = ?';
  if (!where.startsWith(head) || params[0] !== req.tenantId) throw new Error('Unexpected list filter shape');
  return { restrict: where.slice(head.length), params: params.slice(1), range };
}
const shipperFailed = (res, err, what) => {
  if (err instanceof ScopeError) return res.status(403).json({ success: false, code: err.code, message: err.message });
  if (err instanceof ShipperOrdersError) {
    return res.status(err.status).json({ success: false, code: err.code, message: err.message, ...(err.total != null ? { total: err.total, cap: err.cap } : {}) });
  }
  console.error(`[Orders] by shipper ${what}:`, err);
  return res.status(500).json({ success: false, message: `Failed to ${what}` });
};
// The day the file names end with: the days picked on a dated tab, else today
const fileDay = (range, today) => (range && !range.all ? (range.from === range.to ? range.from : `${range.from} to ${range.to}`) : today);

// GET /api/orders/by-shipper?<the list's filters> — one line per shipper: { groups, orders, shippers, currency, today, period }
router.get('/by-shipper', requireRole('admin', 'dispatcher'), async (req, res) => {
  try {
    let wf;
    try { wf = await warehouseFilter(req); } catch (err) { if (err instanceof ScopeError) return res.status(403).json({ success: false, code: err.code, message: err.message }); throw err; }
    const { where, params, range } = await listFilters({ ...req.query, client_id: req.query.client_id || undefined }, req.tenantId, { wf });
    const clock = await companyClock(req.tenantId);
    const data = await shipperGroups({ where, params });
    return res.json({ success: true, data: { ...data, currency: clock.currency, today: clock.today, period: range ? periodOf(range) : null } });
  } catch (err) { return shipperFailed(res, err, 'group the orders by shipper'); }
});

// POST /api/orders/by-shipper/files { filters, client_ids: [id | 'none'], format: pdf | csv, labels, lang }
// One shipper: their file. More: one .zip with a file per shipper. X-Export-Total (orders) and X-Export-Files say what is in it.
router.post('/by-shipper/files', requireRole('admin', 'dispatcher'), async (req, res) => {
  try {
    const b = req.body || {};
    const filters = shipperFilters(b.filters);
    const { restrict, params, range } = await shipperScope(req, filters);
    const clock = await companyClock(req.tenantId);
    const out = await shipperFiles({
      tenantId: req.tenantId, restrict, params, stage: filters.stage, clientIds: b.client_ids, format: b.format === 'csv' ? 'csv' : 'pdf',
      labels: b.labels && typeof b.labels === 'object' ? b.labels : {}, lang: String(b.lang || 'en').slice(0, 8), day: fileDay(range, clock.today),
    });
    res.set('Access-Control-Expose-Headers', 'X-Export-Total, X-Export-Files, Content-Disposition');
    res.set('Cache-Control', 'no-store');
    res.set('X-Export-Total', String(out.orders));
    res.set('X-Export-Files', String(out.files));
    if (!out.buffer) return res.status(204).end();
    const dot = out.name.lastIndexOf('.');
    res.set('Content-Type', out.mime);
    res.set('Content-Disposition', disposition(out.name.slice(0, dot), out.name.slice(dot + 1), 'orders'));
    return res.send(out.buffer);
  } catch (err) { return shipperFailed(res, err, 'make the files'); }
});

// POST /api/orders/by-shipper/links { filters, client_ids, labels, lang } — a link per shipper to their orders PDF (30 days)
router.post('/by-shipper/links', requireRole('admin', 'dispatcher'), async (req, res) => {
  try {
    const b = req.body || {};
    const filters = shipperFilters(b.filters);
    const { restrict, params, range } = await shipperScope(req, filters);
    const clock = await companyClock(req.tenantId);
    const links = await makeShipperLinks({
      tenantId: req.tenantId, restrict, params, stage: filters.stage, clientIds: b.client_ids,
      lang: String(b.lang || 'en').slice(0, 8), labels: b.labels && typeof b.labels === 'object' ? b.labels : {},
      day: fileDay(range, clock.today), userId: req.user?.id || null,
    });
    await logAudit({ tenantId: req.tenantId, userId: req.user?.id, action: 'orders.shipper_links', entityType: 'client', entityId: null,
      newValue: { count: links.length, stage: filters.stage || null, clients: links.map(l => l.client_id), orders: links.reduce((a, l) => a + l.orders, 0) } }).catch(() => {});
    return res.json({ success: true, data: links });
  } catch (err) { return shipperFailed(res, err, 'make the links'); }
});

/* Orders › By status (owner, Nov 21 2026: "حط كمان by status"): the same tab and filters (the shipper filter too) split by
   status, and a file per status (lib/shipper-orders.js statusGroups, statusFiles). Admins and dispatchers. */
const statusFilters = (raw) => {
  const f = shipperFilters(raw);
  const c = raw && typeof raw === 'object' && raw.client_id != null && typeof raw.client_id !== 'object' ? String(raw.client_id) : '';
  return /^(\d{1,10}|none)$/.test(c) ? { ...f, client_id: c } : f;
};

// GET /api/orders/by-status?<the list's filters> — one line per status: { groups, orders, statuses, currency, today, period }
router.get('/by-status', requireRole('admin', 'dispatcher'), async (req, res) => {
  try {
    let wf;
    try { wf = await warehouseFilter(req); } catch (err) { if (err instanceof ScopeError) return res.status(403).json({ success: false, code: err.code, message: err.message }); throw err; }
    const { where, params, range } = await listFilters({ ...req.query, status: undefined, client_id: req.query.client_id || undefined }, req.tenantId, { wf });
    const clock = await companyClock(req.tenantId);
    const data = await statusGroups({ where, params });
    return res.json({ success: true, data: { ...data, currency: clock.currency, today: clock.today, period: range ? periodOf(range) : null } });
  } catch (err) { return shipperFailed(res, err, 'group the orders by status'); }
});

// POST /api/orders/by-status/files { filters, statuses: [...], format: pdf | csv, labels, lang } — a status's file, or a zip
router.post('/by-status/files', requireRole('admin', 'dispatcher'), async (req, res) => {
  try {
    const b = req.body || {};
    const filters = statusFilters(b.filters);
    const { restrict, params, range } = await shipperScope(req, filters, { keepShipper: true });
    const clock = await companyClock(req.tenantId);
    const out = await statusFiles({
      tenantId: req.tenantId, restrict, params, stage: filters.stage, statuses: b.statuses, format: b.format === 'csv' ? 'csv' : 'pdf',
      labels: b.labels && typeof b.labels === 'object' ? b.labels : {}, lang: String(b.lang || 'en').slice(0, 8), day: fileDay(range, clock.today),
    });
    res.set('Access-Control-Expose-Headers', 'X-Export-Total, X-Export-Files, Content-Disposition');
    res.set('Cache-Control', 'no-store');
    res.set('X-Export-Total', String(out.orders));
    res.set('X-Export-Files', String(out.files));
    if (!out.buffer) return res.status(204).end();
    const dot = out.name.lastIndexOf('.');
    res.set('Content-Type', out.mime);
    res.set('Content-Disposition', disposition(out.name.slice(0, dot), out.name.slice(dot + 1), 'orders'));
    return res.send(out.buffer);
  } catch (err) { return shipperFailed(res, err, 'make the files'); }
});

/* ══════════════════════════════════════════════════════════════
   MODULE A — Pre-Order Barcode Pre-Printing
   ══════════════════════════════════════════════════════════════ */

// Helper — generate unique tracking token (same TRS-XXXXXXXX format)
function genTrackingToken() {
  return 'TRS-' + crypto.randomBytes(4).toString('hex').toUpperCase();
}

// POST /api/orders/pre-generate — create N blank tracking tokens without an order
router.post('/pre-generate', async (req, res) => {
  try {
    const count = Math.min(Math.max(parseInt(req.body.count) || 1, 1), 200);
    const batch_name = req.body.batch_name || null;
    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + 30); // tokens expire in 30 days
    const expiresStr = expiresAt.toISOString().slice(0, 19).replace('T', ' ');

    const tokens = [];
    for (let i = 0; i < count; i++) {
      // Generate unique token — retry on collision
      let token, attempts = 0;
      while (attempts < 5) {
        token = genTrackingToken();
        const [exists] = await query(
          'SELECT id FROM pregenerated_tokens WHERE tracking_token = ? UNION SELECT id FROM orders WHERE tracking_token = ?',
          [token, token]
        );
        if (!exists) break;
        attempts++;
      }
      if (attempts >= 5) {
        return res.status(500).json({ success: false, message: 'Failed to generate unique tokens. Please try again.' });
      }

      const result = await execute(
        `INSERT INTO pregenerated_tokens (tenant_id, tracking_token, barcode_value, batch_name, expires_at)
         VALUES (?, ?, ?, ?, ?)`,
        [req.tenantId, token, token, batch_name, expiresStr]
      );

      tokens.push({
        id: result.insertId,
        tracking_token: token,
        barcode_value: token,
        batch_name,
        expires_at: expiresStr,
      });
    }

    return res.status(201).json({
      success: true,
      message: `Generated ${tokens.length} pre-printed barcode tokens`,
      data: tokens,
    });
  } catch (err) {
    console.error('[Orders] Pre-generate error:', err);
    return res.status(500).json({ success: false, message: 'Failed to pre-generate tokens' });
  }
});

// GET /api/orders/pre-generated — list pre-generated tokens for this tenant
router.get('/pre-generated', async (req, res) => {
  try {
    const { used, batch_name, page = 1, limit = 100 } = req.query;
    const pg  = Math.max(1, parseInt(page) || 1);
    const lim = Math.min(Math.max(1, parseInt(limit) || 100), 500);
    const offset = (pg - 1) * lim;

    let where = 'WHERE pt.tenant_id = ?';
    const params = [req.tenantId];

    if (used === 'false' || used === '0') {
      where += ' AND pt.is_used = 0 AND (pt.expires_at IS NULL OR pt.expires_at > NOW())';
    } else if (used === 'true' || used === '1') {
      where += ' AND pt.is_used = 1';
    }
    if (batch_name) {
      where += ' AND pt.batch_name = ?';
      params.push(batch_name);
    }

    const [{ total }] = await query(
      `SELECT COUNT(*) as total FROM pregenerated_tokens pt ${where}`,
      params
    );
    const tokens = await query(
      `SELECT pt.*,
              o.order_number, o.recipient_name, o.status as order_status,
              DATEDIFF(pt.expires_at, NOW()) as days_remaining
       FROM pregenerated_tokens pt
       LEFT JOIN orders o ON pt.order_id = o.id
       ${where} ORDER BY pt.created_at DESC LIMIT ${lim} OFFSET ${offset}`,
      params
    );

    return res.json({ success: true, data: tokens, pagination: { total, page: pg, limit: lim } });
  } catch (err) {
    console.error('[Orders] Pre-generated list error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch pre-generated tokens' });
  }
});

// GET /api/orders/pre-generated/stats — summary counts for pre-generated tokens
router.get('/pre-generated/stats', async (req, res) => {
  try {
    const [counts] = await query(
      `SELECT
         COUNT(*) as total,
         CAST(COALESCE(SUM(is_used = 0 AND (expires_at IS NULL OR expires_at > NOW())), 0) AS UNSIGNED) as available,
         CAST(COALESCE(SUM(is_used = 1), 0) AS UNSIGNED) as used,
         CAST(COALESCE(SUM(is_used = 0 AND expires_at IS NOT NULL AND expires_at <= NOW()), 0) AS UNSIGNED) as expired
       FROM pregenerated_tokens WHERE tenant_id = ?`,
      [req.tenantId]
    );
    return res.json({ success: true, data: { total: Number(counts.total), available: Number(counts.available), used: Number(counts.used), expired: Number(counts.expired) } });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch stats' });
  }
});

// DELETE /api/orders/pre-generated/:id — delete a single unused pre-generated token
router.delete('/pre-generated/:id', async (req, res) => {
  try {
    const [token] = await query(
      'SELECT id, is_used FROM pregenerated_tokens WHERE id = ? AND tenant_id = ?',
      [req.params.id, req.tenantId]
    );
    if (!token) return res.status(404).json({ success: false, message: 'Token not found' });
    if (token.is_used) return res.status(400).json({ success: false, message: 'Cannot delete a token that has been linked to an order' });

    await execute('DELETE FROM pregenerated_tokens WHERE id = ?', [req.params.id]);
    return res.json({ success: true, message: 'Token deleted' });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to delete token' });
  }
});

// POST /api/orders/pre-generated/:id/link — link an available token to an existing order
router.post('/pre-generated/:id/link', async (req, res) => {
  try {
    const { order_id } = req.body;
    if (!order_id) return res.status(400).json({ success: false, message: 'order_id is required' });

    const [token] = await query(
      'SELECT id, tracking_token, is_used, expires_at FROM pregenerated_tokens WHERE id = ? AND tenant_id = ?',
      [req.params.id, req.tenantId]
    );
    if (!token) return res.status(404).json({ success: false, message: 'Token not found' });
    if (token.is_used) return res.status(400).json({ success: false, message: 'Token is already linked to an order' });
    if (token.expires_at && new Date(token.expires_at) <= new Date()) {
      return res.status(400).json({ success: false, message: 'Token has expired' });
    }

    const [order] = await query(
      'SELECT id, order_number, tracking_token FROM orders WHERE id = ? AND tenant_id = ?',
      [order_id, req.tenantId]
    );
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

    // Update the order's tracking_token to the pre-generated token
    await execute(
      'UPDATE orders SET tracking_token = ?, pregenerated_token_id = ? WHERE id = ?',
      [token.tracking_token, token.id, order.id]
    );

    // Mark token as used
    await execute(
      'UPDATE pregenerated_tokens SET is_used = 1, order_id = ?, used_at = NOW() WHERE id = ?',
      [order.id, token.id]
    );

    return res.json({
      success: true,
      message: `Token ${token.tracking_token} linked to order ${order.order_number}`,
      data: { token_id: token.id, order_id: order.id, order_number: order.order_number, tracking_token: token.tracking_token }
    });
  } catch (err) {
    console.error('[Orders] Link token error:', err);
    return res.status(500).json({ success: false, message: 'Failed to link token to order' });
  }
});

// POST /api/orders/pre-generated/:id/unlink — unlink a token from its linked order
router.post('/pre-generated/:id/unlink', async (req, res) => {
  try {
    const [token] = await query(
      'SELECT id, tracking_token, is_used, order_id FROM pregenerated_tokens WHERE id = ? AND tenant_id = ?',
      [req.params.id, req.tenantId]
    );
    if (!token) return res.status(404).json({ success: false, message: 'Token not found' });
    if (!token.is_used || !token.order_id) {
      return res.status(400).json({ success: false, message: 'Token is not linked to any order' });
    }

    // Generate a new random tracking_token for the order so it's not left empty
    const newToken = 'TRS-' + crypto.randomBytes(4).toString('hex').toUpperCase();
    await execute(
      'UPDATE orders SET tracking_token = ?, pregenerated_token_id = NULL WHERE id = ? AND tenant_id = ?',
      [newToken, token.order_id, req.tenantId]
    );

    // Mark token as available again
    await execute(
      'UPDATE pregenerated_tokens SET is_used = 0, order_id = NULL, used_at = NULL WHERE id = ?',
      [token.id]
    );

    return res.json({
      success: true,
      message: `Token ${token.tracking_token} unlinked`,
      data: { token_id: token.id, tracking_token: token.tracking_token }
    });
  } catch (err) {
    console.error('[Orders] Unlink token error:', err);
    return res.status(500).json({ success: false, message: 'Failed to unlink token' });
  }
});

// GET /api/orders/linkable — search orders that can be linked (for barcode link modal)
router.get('/linkable', staffReads, async (req, res) => {
  try {
    const { q = '' } = req.query;
    const search = q.trim();
    let where = 'WHERE o.tenant_id = ?';
    const params = [req.tenantId];

    if (search) {
      where += ' AND (o.order_number LIKE ? OR o.recipient_name LIKE ? OR o.tracking_token LIKE ?)';
      params.push(`%${search}%`, `%${search}%`, `%${search}%`);
    }

    const orders = await query(
      `SELECT o.id, o.order_number, o.recipient_name, o.status, o.tracking_token, o.created_at
       FROM orders o ${where}
       ORDER BY o.created_at DESC LIMIT 20`,
      params
    );
    return res.json({ success: true, data: orders });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch orders' });
  }
});

// POST /api/orders/validate-pregenerated — check if a token is valid and available
router.post('/validate-pregenerated', async (req, res) => {
  try {
    const { tracking_token } = req.body;
    if (!tracking_token) return res.status(400).json({ success: false, message: 'tracking_token required' });

    const [token] = await query(
      `SELECT pt.*, o.order_number
       FROM pregenerated_tokens pt
       LEFT JOIN orders o ON pt.order_id = o.id
       WHERE pt.tracking_token = ? AND pt.tenant_id = ?`,
      [tracking_token.trim().toUpperCase(), req.tenantId]
    );

    if (!token) {
      return res.json({ success: true, data: { valid: false, reason: 'not_found' } });
    }
    if (token.is_used) {
      return res.json({ success: true, data: { valid: false, reason: 'already_used', order_number: token.order_number } });
    }
    if (token.expires_at && new Date(token.expires_at) <= new Date()) {
      return res.json({ success: true, data: { valid: false, reason: 'expired' } });
    }
    return res.json({ success: true, data: { valid: true, token_id: token.id, tracking_token: token.tracking_token } });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Validation failed' });
  }
});

// The VAT on an order's fee, for the New order sheet's VAT lines (owner, Nov 13 2026): the company's rate when VAT is on and
// applies to the delivery fee, none for a tax exempt merchant of this company. A merchant id of another company counts as no
// merchant. Never fails the quote: on an error, no VAT line.
async function feeVat(tenantId, clientId) {
  try {
    const cfg = await getFinancialConfig(tenantId);
    if (!cfg.vatEnabled || cfg.applyVatOnDeliveryFee === false) return { rate: 0, exempt: false };
    const rate = Math.max(0, Math.min(100, Number(cfg.vatRate) || 0));
    const id = Number(clientId);
    if (Number.isInteger(id) && id > 0) {
      const [c] = await query('SELECT tax_exempt FROM clients WHERE id = ? AND tenant_id = ?', [id, tenantId]);
      if (Number(c?.tax_exempt) === 1) return { rate: 0, exempt: true };
    }
    return { rate, exempt: false };
  } catch {
    return { rate: 0, exempt: false };
  }
}

// POST /api/orders/quote-fee — delivery fee for one stop of the order wizard, from the tenant's
// pricing rules, priced as every order path prices (priceDelivery): the client type comes from the
// client record, with no zone chosen the zone is detected from the drop-off pin, and with no matching
// rule the zone's base fee is returned (source 'zone'), else no fee ('none').
// Body: { zone_id, order_type, client_id, weight_kg, cod_amount, pickup_lat, pickup_lng, delivery_lat, delivery_lng }
router.post('/quote-fee', requireRole('admin', 'dispatcher'), async (req, res) => {
  try {
    const p = await priceDelivery(req.tenantId, req.body || {});
    const data = { client_type: p.client_type, zone_id: p.zone_id, zone_name: p.zone_name, zone_detected: p.zone_detected,
                   source: p.source, fee: p.fee };
    if (p.source === 'rule') {
      Object.assign(data, { breakdown: p.breakdown, rule_id: p.rule_id, rule_name: p.rule_name,
                            distance_missing: p.distance_missing, distance_estimated: p.distance_estimated });
    }
    data.vat = await feeVat(req.tenantId, req.body?.client_id);
    // Who pays the fee on this order by default (docs/fee-payer-2026-11): the merchant's own setting, else the company's
    data.fee_payer = await merchantFeePayer(req.tenantId, parseInt(req.body?.client_id, 10) || null).catch(() => 'sender');
    // The shipper's standing discount, so the wizard shows what comes off before the order exists
    const dis = await merchantDiscount(req.tenantId, req.body?.client_id).catch(() => null);
    data.discount = dis && dis.active
      ? { type: dis.type, value: dis.value, until: dis.until, amount: discountAmount(dis, p.fee || 0) }
      : null;
    return res.json({ success: true, data });
  } catch (err) {
    console.error('[Orders] quote-fee error:', err);
    return res.status(500).json({ success: false, message: 'Failed to calculate the delivery fee' });
  }
});

// GET /api/orders/extra-charges — the company's extra charges that can be picked on an order now (on, with an
// amount): the New order sheet's chips and the order panel (release 1.6c). The list itself is in Pricing.
router.get('/extra-charges', requireRole('admin', 'dispatcher'), async (req, res) => {
  try {
    const all = await listCharges(req.tenantId);
    return res.json({ success: true, data: all.filter(c => c.pickable), unset: all.filter(c => c.is_active && !c.pickable).length });
  } catch (err) {
    console.error('[Orders] extra charges:', err);
    return res.status(500).json({ success: false, message: 'Failed to load the extra charges' });
  }
});

// The same number written differently: 050 123 4567, +971 50 123 4567, 00971501234567 (lib/imports.js samePhone)
const phoneKey = (v) => String(v ?? '').replace(/\D/g, '').replace(/^00/, '').replace(/^0+/, '');
function samePhone(a, b) {
  const x = phoneKey(a), y = phoneKey(b);
  if (x.length < 7 || y.length < 7) return false;
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  return short.length >= 8 ? long.endsWith(short) : short === long;
}

// POST /api/orders/customer-lookup { phones: [...] } (or { phone }) — the New order sheet's phone first lookup
// (release 1.3): for each number, this company's earlier orders to it, however it was written: how many, and
// the latest one's name, address, pin and zone, so a known customer's details fill themselves in. At most 200.
router.post('/customer-lookup', requireRole('admin', 'dispatcher'), async (req, res) => {
  try {
    const asked = Array.isArray(req.body?.phones) ? req.body.phones : [req.body?.phone];
    const phones = [...new Set(asked.map(p => String(p ?? '').trim().slice(0, 40)).filter(p => phoneKey(p).length >= 7))].slice(0, 200);
    const altReady = await ensureOrderSourceColumns();
    const data = {};
    for (const phone of phones) {
      const rows = await query(
        `SELECT recipient_name, recipient_phone, recipient_email, recipient_address, recipient_area, recipient_emirate,
                recipient_lat, recipient_lng, address_type, building_name, floor_number, flat_number, zone_id,
                ${altReady ? 'recipient_phone_alt,' : ''} created_at
         FROM orders WHERE tenant_id = ? AND recipient_phone LIKE ? ORDER BY created_at DESC, id DESC LIMIT 200`,
        [req.tenantId, `%${phoneKey(phone).slice(-7)}`]);
      const mine = rows.filter(r => samePhone(r.recipient_phone, phone));
      if (!mine.length) continue;
      const last = mine[0];
      data[phone] = {
        count: mine.length, last_order_at: last.created_at,
        name: last.recipient_name || '', phone: last.recipient_phone, phone_alt: last.recipient_phone_alt || '',
        email: last.recipient_email || '', address: last.recipient_address || '', area: last.recipient_area || '',
        emirate: last.recipient_emirate || '', lat: last.recipient_lat, lng: last.recipient_lng, zone_id: last.zone_id || null,
        address_type: last.address_type || '', building_name: last.building_name || '', floor_number: last.floor_number || '',
        flat_number: last.flat_number || '',
      };
    }
    return res.json({ success: true, data });
  } catch (err) {
    console.error('[Orders] customer-lookup error:', err);
    return res.status(500).json({ success: false, message: 'Failed to look up the customer' });
  }
});

// GET /api/orders/merchant-places/:clientId — where a merchant's orders are picked up (release 1.3, the New order
// sheet): the merchant's own address and its saved pickup addresses (the portal's address book)
// GET /api/orders/sender-book?phone= : a person who sent before, found by phone (release 2.1s-a, D85)
router.get('/sender-book', requireRole('admin', 'dispatcher'), async (req, res) => {
  try {
    const sender = await findSender(req.tenantId, req.query.phone);
    return res.json({ success: true, data: sender ? { found: true, ...sender } : { found: false } });
  } catch (err) {
    console.error('[Orders] sender book:', err.message);
    return res.status(500).json({ success: false, message: 'Couldn’t look up the sender' });
  }
});

router.get('/merchant-places/:clientId', requireRole('admin', 'dispatcher'), async (req, res) => {
  try {
    // Address parts once each (city and emirate are often both "Dubai")
    const joinParts = (parts) => parts.map(v => String(v ?? '').trim()).filter((v, i, all) => v && all.findIndex(x => x.toLowerCase() === v.toLowerCase()) === i).join(', ');
    const [c] = await query('SELECT * FROM clients WHERE id = ? AND tenant_id = ?', [req.params.clientId, req.tenantId]);
    if (!c) return res.status(404).json({ success: false, message: 'Merchant not found' });
    const lat = c.latitude ?? c.lat ?? null, lng = c.longitude ?? c.lng ?? null;
    const main = {
      id: 'main', label: c.company_name || c.full_name || '', contact_name: c.full_name || '', contact_phone: c.phone || '',
      address: joinParts([c.address_line1 || c.address, c.address_line2, c.area, c.city, c.emirate]),
      lat: lat != null && lat !== '' ? Number(lat) : null, lng: lng != null && lng !== '' ? Number(lng) : null, is_default: 0,
    };
    let saved = [];
    try {
      saved = (await query('SELECT * FROM client_saved_addresses WHERE client_id = ? AND tenant_id = ? ORDER BY is_default DESC, label ASC',
        [c.id, req.tenantId])).map(a => ({
        id: a.id, label: a.label, contact_name: a.contact_name || '', contact_phone: a.contact_phone || '',
        address: joinParts([a.address_line1, a.area, a.city, a.emirate]),
        lat: a.lat != null ? Number(a.lat) : null, lng: a.lng != null ? Number(a.lng) : null, is_default: a.is_default ? 1 : 0,
      }));
    } catch (e) { if (e.code !== 'ER_NO_SUCH_TABLE') throw e; } // the portal creates the table on first use
    return res.json({ success: true, data: { main: main.address || main.lat != null ? main : null, saved } });
  } catch (err) {
    console.error('[Orders] merchant-places error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load the merchant addresses' });
  }
});

// GET /api/orders/meta/status-transitions — the status state machine, for the order status dropdown
// at_warehouse: the moves of an order waiting in a warehouse where they differ (In Transit there goes out before Delivered)
router.get('/meta/status-transitions', (_req, res) => {
  return res.json({ success: true, transitions: VALID_TRANSITIONS, at_warehouse: AT_WAREHOUSE_TRANSITIONS, requirements: TRANSITION_REQUIREMENTS });
});

// GET /api/orders/:id
/* GET /api/orders/:id/assignments: who had the order, and why it moved (release 1.2, Dispatch panel's
   "Assignment history"). Merges order_assignments (each assignment: driver, by whom, when, current) with the
   status log lines about the driver: accepted, rejected with the reason, taken back when nobody answered. */
router.get('/:id/assignments', requireRole('admin', 'dispatcher'), async (req, res) => {
  try {
    const [order] = await query('SELECT id FROM orders WHERE id = ? AND tenant_id = ?', [req.params.id, req.tenantId]);
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });
    const assigned = await query(
      `SELECT oa.id, oa.assigned_at AS at, oa.is_current, d.full_name AS driver_name, u.full_name AS by_name
         FROM order_assignments oa
         LEFT JOIN drivers d ON d.id = oa.driver_id AND d.tenant_id = ?
         LEFT JOIN users u ON u.id = oa.assigned_by AND u.tenant_id = ?
        WHERE oa.order_id = ?`,
      [req.tenantId, req.tenantId, order.id]
    );
    const logs = await query(
      `SELECT sl.id, sl.status, sl.note, sl.created_at AS at, u.full_name AS by_name, u.role AS by_role
         FROM order_status_logs sl
         LEFT JOIN users u ON u.id = sl.changed_by AND u.tenant_id = ?
        WHERE sl.order_id = ?
          AND (sl.status IN ('accepted', 'pickup_assigned')
               OR sl.note LIKE 'Driver rejected:%' OR sl.note LIKE 'Auto-unassigned:%')`,
      [req.tenantId, order.id]
    );
    const items = [
      ...assigned.map(a => ({ kind: 'assigned', at: a.at, driver_name: a.driver_name || null, by_name: a.by_name || null, auto: !a.by_name, current: !!a.is_current })),
      ...logs.map(l => {
        const note = String(l.note || '');
        if (note.startsWith('Driver rejected:')) return { kind: 'declined', at: l.at, by_name: l.by_name || null, note: note.slice('Driver rejected:'.length).trim() };
        if (note.startsWith('Auto-unassigned:')) return { kind: 'timeout', at: l.at, note: note.slice('Auto-unassigned:'.length).trim() };
        if (l.status === 'accepted') return { kind: 'accepted', at: l.at, by_name: l.by_name || null };
        return { kind: 'pickup_assigned', at: l.at, by_name: l.by_name || null, note: note || null };
      }),
    ].sort((a, b) => new Date(a.at) - new Date(b.at));
    return res.json({ success: true, data: items });
  } catch (err) {
    console.error('[Orders] assignments error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to load the assignment history' });
  }
});

router.get('/:id', requireRole('admin', 'dispatcher'), async (req, res) => {
  try {
    const [order] = await query(
      `SELECT o.*, d.full_name as driver_name, d.phone as driver_phone, d.vehicle_type, d.vehicle_plate,
              pd.full_name AS pickup_driver_name, pd.phone AS pickup_driver_phone,
              c.full_name as client_name, c.phone as client_phone, c.company_name,
              z.name as zone_name,
              ${warehouseColumnsReady() ? '(SELECT w.name FROM warehouses w WHERE w.id = o.warehouse_id) AS warehouse_name,' : ''}
              ${pickupColumnsReady() ? '(SELECT w.name FROM warehouses w WHERE w.id = o.pickup_warehouse_id) AS pickup_warehouse_name,' : ''}
              COALESCE(oa.assigned_at, osl_assign.created_at, o.created_at) AS assigned_at
       FROM orders o
       LEFT JOIN drivers d ON o.driver_id = d.id
       LEFT JOIN drivers pd ON o.pickup_driver_id = pd.id
       LEFT JOIN clients c ON o.client_id = c.id
       LEFT JOIN zones z ON o.zone_id = z.id
       LEFT JOIN order_assignments oa ON oa.order_id = o.id AND oa.driver_id = o.driver_id AND oa.is_current = TRUE
       LEFT JOIN (SELECT order_id, MIN(created_at) AS created_at FROM order_status_logs WHERE status = 'assigned' GROUP BY order_id) osl_assign ON osl_assign.order_id = o.id
       WHERE o.id = ? AND o.tenant_id = ?`,
      [req.params.id, req.tenantId]
    );
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

    const items = await query('SELECT * FROM order_items WHERE order_id = ?', [req.params.id]);
    const statusLogs = await query(
      `SELECT sl.*, u.full_name as changed_by_name
       FROM order_status_logs sl
       LEFT JOIN users u ON sl.changed_by = u.id
       WHERE sl.order_id = ? ORDER BY sl.created_at ASC`,
      [req.params.id]
    );

    // Include packages if available
    let packages = [];
    try {
      packages = await query(
        'SELECT * FROM packages WHERE order_id = ? AND tenant_id = ? ORDER BY sequence ASC',
        [req.params.id, req.tenantId]
      );
    } catch (_) { /* packages table may not exist yet */ }

    // Include delivery photos
    let photos = [];
    try {
      photos = await query(
        'SELECT id, photo_url, photo_type, caption, stop_id, driver_id, lat, lng, uploaded_at FROM delivery_photos WHERE order_id = ? ORDER BY uploaded_at ASC',
        [req.params.id]
      );
    } catch (_) { /* delivery_photos table may not exist yet */ }

    // A delivered order the customer is returning (it still reads Delivered), and for a return's
    // pickup order the return it is for
    let customerReturn = null, returnFor = null;
    try {
      await ensureReturnColumns();
      [customerReturn = null] = await query(
        `SELECT r.id, r.status, r.reason, r.refund_amount, r.refund_by, ro.order_number AS return_order_number, ro.status AS return_order_status
         FROM returns_requests r LEFT JOIN orders ro ON ro.id = r.return_order_id AND ro.tenant_id = r.tenant_id
         WHERE r.tenant_id = ? AND r.order_id = ? AND r.status NOT IN ('rejected', 'cancelled')
         ORDER BY r.id DESC LIMIT 1`,
        [req.tenantId, req.params.id]
      );
      if (order.order_type === 'return') {
        [returnFor = null] = await query(
          'SELECT r.id, r.status, r.order_id, r.order_number FROM returns_requests r WHERE r.tenant_id = ? AND r.return_order_id = ? LIMIT 1',
          [req.tenantId, req.params.id]
        );
      }
    } catch (e) { console.error('[Orders] return info:', e.message); }

    // Extra charges on the order and why they can't change now, if so (release 1.6c)
    let extras = [], extrasLocked = null;
    try {
      extras = (await extrasOf(req.tenantId, [order.id])).get(order.id) || [];
      extrasLocked = await extrasLock(req.tenantId, order);
    } catch (e) { console.error('[Orders] extras:', e.message); }

    // Waiting for an OK over the merchant's credit limit (release 1.8d-b2): the numbers only for people who see money
    let hold = null;
    try { hold = holdOut((await waitingHolds(req.tenantId, [order.id])).get(Number(order.id)), { money: await canSeeCashflow(req.user) }); } catch (e) { console.error('[Orders] hold:', e.message); }
    // Tries and days at the hub (release 1.8d-c)
    let tries = null;
    try { tries = (await tryStates(req.tenantId, [order])).get(Number(order.id)) || null; } catch (e) { console.error('[Orders] tries:', e.message); }
    return res.json({ success: true, data: { ...order, items, packages, photos, status_logs: statusLogs, customer_return: customerReturn, return_for: returnFor,
      extras, extras_lock: extrasLocked, hold, tries } });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch order' });
  }
});

// POST /api/orders/:id/extras { extra_charge_id } and DELETE /api/orders/:id/extras/:extraId: an extra charge
// added to the order's fee or taken off, while its invoice is unpaid and it isn't in a merchant payout (release 1.6c)
async function orderExtraChange(req, res, change) {
  try {
    const [order] = await query('SELECT id, order_number FROM orders WHERE id = ? AND tenant_id = ?', [req.params.id, req.tenantId]);
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });
    const out = await changeOrderExtra(req.tenantId, order.id, change, req.user.id);
    await logAudit({ tenantId: req.tenantId, userId: req.user.id, action: change.add != null ? 'order.extra_added' : 'order.extra_removed',
      entityType: 'order', entityId: order.id, newValue: { order_number: order.order_number, name: out.extra.name, amount: out.extra.amount, fee: out.fee } });
    const extras = (await extrasOf(req.tenantId, [order.id])).get(order.id) || [];
    return res.json({ success: true, data: { fee: out.fee, extras } });
  } catch (err) {
    if (err instanceof ExtraChargeError) return res.status(err.status).json({ success: false, code: err.code, message: err.message });
    console.error('[Orders] extra charge:', err);
    return res.status(500).json({ success: false, message: 'Failed to change the extra charge' });
  }
}
router.post('/:id/extras', requireRole('admin', 'dispatcher'), (req, res) => orderExtraChange(req, res, { add: parseInt(req.body?.extra_charge_id) || 0 }));
router.delete('/:id/extras/:extraId', requireRole('admin', 'dispatcher'), (req, res) => orderExtraChange(req, res, { remove: parseInt(req.params.extraId) || 0 }));

// GET /api/orders/:id/photos — get all delivery photos for an order (admin)
router.get('/:id/photos', staffReads, async (req, res) => {
  try {
    const [order] = await query(
      'SELECT id FROM orders WHERE id = ? AND tenant_id = ?',
      [req.params.id, req.tenantId]
    );
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

    const photos = await query(
      `SELECT dp.*, d.full_name as driver_name
       FROM delivery_photos dp
       LEFT JOIN drivers d ON dp.driver_id = d.id
       WHERE dp.order_id = ? AND dp.tenant_id = ?
       ORDER BY dp.stop_id ASC, dp.uploaded_at ASC`,
      [order.id, req.tenantId]
    );

    return res.json({ success: true, data: photos });
  } catch (err) {
    console.error('[Orders] get photos error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load photos' });
  }
});

// The folder the driver app's uploads are written to (driver-app.js UPLOADS_DIR); photo URLs read /uploads/<folder>/<file>
const UPLOADS_ROOT = path.resolve('uploads');
// The order's latest photo left of one kind (not a stop's or a package's), for its single photo column that showed a
// deleted one: %s '<>' gives the delivery photos (the photo grid), '=' the pickup photos (as driver-app.js writes them)
const ORDER_PHOTO_SQL = `SELECT dp.photo_url FROM delivery_photos dp WHERE dp.tenant_id = o.tenant_id AND dp.order_id = o.id AND dp.stop_id IS NULL
  AND (dp.caption IS NULL OR dp.caption NOT REGEXP '^Package #[0-9]+$') AND dp.photo_type %s 'pickup_proof' ORDER BY dp.uploaded_at DESC, dp.id DESC LIMIT 1`;

// DELETE /api/orders/:id/photos/:photoId — delete a photo (admins and platform owners only, release 1.8f-f D183: a photo
// can be a merchant case's proof; dispatchers get requireRole's 403)
router.delete('/:id/photos/:photoId', requireRole('admin'), async (req, res) => {
  try {
    const [photo] = await query(
      'SELECT id, order_id, photo_url FROM delivery_photos WHERE id = ? AND order_id = ? AND tenant_id = ?',
      [req.params.photoId, req.params.id, req.tenantId]
    );
    if (!photo) return res.status(404).json({ success: false, message: 'Photo not found' });

    await execute('DELETE FROM delivery_photos WHERE id = ?', [photo.id]);

    // The single photo columns that still show it move to the latest photo of the same kind left, else NULL, so the
    // deleted photo doesn't keep showing (or turn into a broken image once its file is gone)
    const url = photo.photo_url;
    await execute(`UPDATE orders o SET o.proof_of_delivery_url = (${ORDER_PHOTO_SQL.replace('%s', '<>')}) WHERE o.id = ? AND o.tenant_id = ? AND o.proof_of_delivery_url = ?`,
      [photo.order_id, req.tenantId, url]);
    await execute(`UPDATE orders o SET o.pickup_proof_url = (${ORDER_PHOTO_SQL.replace('%s', '=')}) WHERE o.id = ? AND o.tenant_id = ? AND o.pickup_proof_url = ?`,
      [photo.order_id, req.tenantId, url]);
    await execute(
      `UPDATE order_stops s SET s.proof_photo_url = (SELECT dp.photo_url FROM delivery_photos dp WHERE dp.tenant_id = s.tenant_id AND dp.stop_id = s.id
         ORDER BY dp.uploaded_at DESC, dp.id DESC LIMIT 1)
       WHERE s.order_id = ? AND s.tenant_id = ? AND s.proof_photo_url = ?`, [photo.order_id, req.tenantId, url]);
    await execute(
      `UPDATE packages p SET p.proof_photo_url = (SELECT dp.photo_url FROM delivery_photos dp WHERE dp.tenant_id = p.tenant_id AND dp.order_id = p.order_id
         AND dp.photo_type = 'proof_of_delivery' AND dp.caption = CONCAT('Package #', p.id) ORDER BY dp.uploaded_at DESC, dp.id DESC LIMIT 1)
       WHERE p.order_id = ? AND p.tenant_id = ? AND p.proof_photo_url = ?`, [photo.order_id, req.tenantId, url]);

    // The file, inside the uploads folder (path.resolve would read the stored /uploads/... from the disk's root). The row
    // is gone already, so a file that can't be removed is logged rather than answered with an error
    const rel = String(url || '').replace(/^\/?uploads\//, '');
    const filePath = path.resolve(UPLOADS_ROOT, rel);
    if (rel && rel !== url && filePath.startsWith(UPLOADS_ROOT + path.sep)) {
      await fs.promises.unlink(filePath).catch((err) => { if (err.code !== 'ENOENT') console.error('[Orders] delete photo file:', filePath, err.message); });
    }

    return res.json({ success: true, message: 'Photo deleted' });
  } catch (err) {
    console.error('[Orders] delete photo error:', err);
    return res.status(500).json({ success: false, message: 'Failed to delete photo' });
  }
});

/* ── Packages sent with POST / and PUT /:id ─────────────────────────
 * A multi-stop order keeps each stop's own order type, zone, stop number (stop_seq) and fee on its
 * packages; a NULL type or zone means the order's.
 */

// One drop-off: name, phone and address compared without case or surrounding spaces (as the admin
// CSV import groups them)
const dropOffKey = (...parts) => parts.map(v => String(v ?? '').trim().toLowerCase()).join('|');

// The 400 for a discount above the delivery fee (code + amounts, so the dashboard says it in the user's language)
const discountAboveFee = (discount, fee) => ({
  success: false, code: 'DISCOUNT_ABOVE_FEE', discount: Math.round(discount * 100) / 100, fee: Math.round(fee * 100) / 100,
  message: `The discount (${discount.toFixed(2)}) can't be more than the delivery fee (${fee.toFixed(2)})`,
});

// A package's zone: its zone_id when that is one of this tenant's zones, else detected from its
// drop-off pin. One resolver per request, so stops sharing a zone or a pin are looked up once.
function zoneResolver(tenantId) {
  const known = new Map();    // zone id -> is this tenant's
  const detected = new Map(); // "lat,lng" -> detected zone id or null
  return async (zoneId, lat, lng) => {
    const id = parseInt(zoneId) || null;
    if (id) {
      if (!known.has(id)) known.set(id, (await query('SELECT id FROM zones WHERE id = ? AND tenant_id = ?', [id, tenantId])).length > 0);
      if (known.get(id)) return id;
    }
    const la = parseFloat(lat), ln = parseFloat(lng);
    if (!Number.isFinite(la) || !Number.isFinite(ln)) return null;
    const key = `${la},${ln}`;
    if (!detected.has(key)) {
      let found = null;
      try { found = await detectZone(tenantId, la, ln); } catch (e) { console.error('Zone auto-detect error:', e); }
      detected.set(key, found || null);
    }
    return detected.get(key);
  };
}

// At most this many packages in one order (the merchant portal's cap, client-portal.js)
const MAX_PACKAGES_PER_ORDER = 100;
// The values packages.address_type (an ENUM) takes
const PACKAGE_ADDRESS_TYPES = ['building', 'villa', 'compound', 'office', 'warehouse', 'other'];

// Each package's order_type (null = not sent), zone_id, stop_seq and delivery_fee (null = not sent),
// worked out before anything is written: the package loops swallow errors and fall back, so a fee,
// weight or cash the column can't hold must be refused up front. Returns { error } or { meta }.
async function preparePackages(tenantId, pkgs) {
  if (pkgs.length > MAX_PACKAGES_PER_ORDER) return { error: `An order can have at most ${MAX_PACKAGES_PER_ORDER} packages.` };
  const resolveZone = zoneResolver(tenantId);
  const meta = [];
  for (const [i, pkg] of pkgs.entries()) {
    const fee = isFeeOmitted(pkg.delivery_fee) ? null : parseFloat(pkg.delivery_fee) || 0;
    if (fee !== null && fee < 0) return { error: 'Package delivery fee cannot be negative' };
    if (fee !== null && fee > 99999999) return { error: 'Package delivery fee is too large' };
    // The order's own ranges: weight 0 to 99,999 kg, cash 0 to 99,999,999. A weight the insert would
    // store (any value but '', 0 or none) and a cash sent must be numbers in range.
    if (pkg.weight_kg) {
      const w = parseFloat(pkg.weight_kg);
      if (!Number.isFinite(w) || w < 0 || w > 99999) return { error: `Package ${i + 1}: weight must be a number from 0 to 99,999 kg.` };
    }
    if (pkg.cod_amount != null && String(pkg.cod_amount).trim() !== '') {
      const cash = parseFloat(pkg.cod_amount);
      if (!Number.isFinite(cash) || cash < 0 || cash > 99999999) return { error: `Package ${i + 1}: cash to collect must be a number from 0 to 99,999,999.` };
    }
    // The package's own text must fit its column (VARCHAR, counted in characters as MySQL does), and an address type
    // must be one the column takes: else that package's insert fails, unanswered, while the order keeps its cash and fee
    for (const [field, v, max] of [
      ['area', pkg.recipient_area || pkg.area, 100], ['region', pkg.recipient_emirate || pkg.emirate, 100],
      ['recipient name', pkg.recipient_name, 255], ['recipient email', pkg.recipient_email, 255], ['building name', pkg.building_name, 255],
      ['recipient phone', pkg.recipient_phone, 50], ['floor number', pkg.floor_number, 50], ['flat number', pkg.flat_number, 50],
      ['dimensions', pkg.dimensions, 100],
    ]) {
      if (v && [...String(v)].length > max) return { error: `Package ${i + 1}: ${field} is too long (at most ${max} characters).` };
    }
    if (pkg.address_type && !PACKAGE_ADDRESS_TYPES.includes(pkg.address_type)) {
      return { error: `Package ${i + 1}: address type must be one of ${PACKAGE_ADDRESS_TYPES.join(', ')}.` };
    }
    const seq = parseInt(pkg.stop_seq);
    meta.push({
      order_type: normalizeOrderType(pkg.order_type),
      zone_id: await resolveZone(pkg.zone_id, pkg.recipient_lat || pkg.lat, pkg.recipient_lng || pkg.lng),
      stop_seq: seq > 0 && seq <= 100000 ? seq : null,
      fee,
    });
  }
  return { meta };
}

// Zone names for package labels (a multi-stop order's stops can be in different zones)
async function packageZoneNames(tenantId, pkgs) {
  const ids = [...new Set(pkgs.map(p => p.zone_id).filter(Boolean))];
  if (!ids.length) return {};
  const rows = await query(
    `SELECT id, name FROM zones WHERE tenant_id = ? AND id IN (${ids.map(() => '?').join(',')})`,
    [tenantId, ...ids]
  );
  return Object.fromEntries(rows.map(z => [z.id, z.name]));
}

// Pickup notes for the pickup driver (the body is already HTML-stripped by sanitizeBody): trimmed
// and capped; blank or not text = none. Public tracking (GET /tracking/:token) never selects them.
const PICKUP_NOTES_MAX = 1000;
const cleanPickupNotes = (v) => (typeof v === 'string' ? v.trim().slice(0, PICKUP_NOTES_MAX) || null : null);

// An order from one of the company's pickup places (pickup_warehouse_id): the company is the sender,
// so never with a merchant. Returns { place } or { error } (the reply body).
const PICKUP_WITH_MERCHANT = { success: false, code: 'PICKUP_PLACE_WITH_MERCHANT', message: 'A pickup place is for orders your company sends' };
const PICKUP_NOT_FOUND = { success: false, code: 'PICKUP_PLACE_NOT_FOUND', message: 'Choose one of your pickup places' };
async function pickupFrom(tenantId, id, clientId) {
  if (clientId) return { error: PICKUP_WITH_MERCHANT };
  const place = await pickupPlace(tenantId, id);
  return place ? { place } : { error: PICKUP_NOT_FOUND };
}

// POST /api/orders
router.post('/', requireRole('admin', 'dispatcher'), async (req, res) => {
  try {
    // D.2 — Check monthly order limit before creating
    if (req.subscription && !req.subscription.bypass) {
      const tenantId = req.tenantId || req.user?.tenant_id;
      const usage = await getUsageStats(tenantId);
      const maxOrders = req.subscription.limits?.max_orders_per_month || 1000;
      if (usage.orders_this_month >= maxOrders) {
        return res.status(403).json({
          success: false,
          upgrade_required: true,
          limit_type: 'max_orders_per_month',
          current_usage: usage.orders_this_month,
          limit: maxOrders,
          current_plan: req.subscription.plan,
          message: `Order limit reached (${usage.orders_this_month}/${maxOrders}). Upgrade your plan for more orders.`,
        });
      }
    }

    // D.2b — Check multi-stop limit per plan
    // Multiple packages to the same address = 1 stop (allowed on all plans).
    // Only gate multi_stop feature when there are genuinely multiple unique stops.
    const { packages } = req.body;
    if (packages && Array.isArray(packages) && packages.length > 1) {
      const uniqueStops = new Set(packages.map(p => dropOffKey(p.recipient_name || req.body.recipient_name,
        p.recipient_address || p.address || req.body.recipient_address))).size;
      if (uniqueStops > 1) {
        const multiAllowed = req.subscription?.features?.multi_stop;
        if (!req.subscription?.bypass && !multiAllowed) {
          return res.status(403).json({
            success: false,
            upgrade_required: true,
            feature: 'multi_stop',
            current_plan: req.subscription?.plan,
            message: 'Multi-stop orders require the Growth plan or higher. Upgrade to unlock this feature.',
          });
        }
        const maxStops = req.subscription?.features?.max_stops_per_order || 1;
        if (!req.subscription?.bypass && uniqueStops > maxStops) {
          return res.status(403).json({
            success: false,
            upgrade_required: true,
            feature: 'max_stops_per_order',
            current_plan: req.subscription?.plan,
            message: `Your plan allows up to ${maxStops} stops per order. Upgrade for more stops.`,
          });
        }
      }
    }

    const {
      client_id, zone_id, order_type = 'standard', category = 'parcel',
      sender_name, sender_phone, sender_address, sender_lat, sender_lng,
      recipient_name, recipient_phone, recipient_email, recipient_address, recipient_area,
      recipient_emirate: rawRecipientEmirate, recipient_lat, recipient_lng,
      address_type, building_name, floor_number, flat_number,
      weight_kg, dimensions, description, special_instructions, scheduled_at,
      payment_method = 'cod', cod_amount = 0, delivery_fee,
      discount = 0, items = [], notes, pickup_notes,
      pregenerated_token // MODULE A — optional pre-printed barcode token
    } = req.body;

    // A person sends it (release 2.1s-a, D85, D86): no merchant; their name and phone; who pays the fee
    const senderType = req.body.sender_type === 'person' ? 'person' : null;
    const feePayer = senderType ? (FEE_PAYERS.includes(req.body.fee_payer) ? req.body.fee_payer : 'sender') : null;
    if (senderType) {
      if (client_id) return res.status(400).json({ success: false, code: 'PERSON_WITH_MERCHANT', message: 'A person sends this order: leave the merchant out' });
      if (!String(sender_name || '').trim() || !String(sender_phone || '').trim()) {
        return res.status(400).json({ success: false, code: 'SENDER_NEEDED', message: 'Add the sender’s name and phone' });
      }
    }

    // The client must be this tenant's (the order joins it for names, labels and emails)
    let client = null;
    if (client_id) {
      [client] = await query('SELECT id, email FROM clients WHERE id = ? AND tenant_id = ?', [client_id, req.tenantId]);
      if (!client) return res.status(400).json({ success: false, message: 'Client not found' });
      // A sign up through the company link takes no orders until the company OKs it (release 1.8e, R8): the New order
      // sheet, Many orders and the upload window all create here. The pause never stops the team (D126)
      try { await assertTakingOrders(req.tenantId, client.id, { who: 'team' }); } catch (e) {
        if (e instanceof PauseError) return res.status(e.status).json({ success: false, code: e.code, message: e.message, name: e.name ?? null, approval: e.approval ?? null });
        throw e;
      }
    }
    // From one of the company's pickup places ('' or null: the main address, as before)
    let pickup = null;
    const pickupIn = req.body.pickup_warehouse_id;
    if (pickupIn != null && pickupIn !== '') {
      const p = await pickupFrom(req.tenantId, pickupIn, client_id);
      if (p.error) return res.status(400).json(p.error);
      pickup = p.place;
    }

    // If no recipient_email provided but client has email, use that
    let resolvedEmail = recipient_email || '';
    if (!resolvedEmail && client?.email) resolvedEmail = client.email;

    if (!recipient_name || !recipient_phone || !recipient_address) {
      return res.status(400).json({ success: false, message: 'Recipient name, phone and address required' });
    }
    // A real number for the country ("+971 123" was accepted as a UAE mobile), the order's and each stop's
    for (const ph of [recipient_phone, ...(Array.isArray(packages) ? packages.map(p => p?.recipient_phone).filter(Boolean) : [])]) {
      const phoneErr = phoneProblem(ph);
      if (phoneErr) return res.status(400).json({ success: false, code: 'PHONE_INVALID', field: 'recipient_phone', message: `Recipient phone: ${phoneErr}` });
    }
    // The customer's second number (optional, release 1.3)
    const phoneAlt = String(req.body?.recipient_phone_alt ?? '').trim().slice(0, 50);
    if (phoneAlt) {
      const altErr = phoneProblem(phoneAlt);
      if (altErr) return res.status(400).json({ success: false, code: 'PHONE_INVALID', field: 'recipient_phone_alt', message: `Second phone: ${altErr}` });
    }
    // The customer's language for WhatsApp messages (optional, release T, D202): any language WhatsApp has
    const langRaw = String(req.body?.recipient_language ?? '').trim();
    const recipientLang = langRaw ? toMetaLang(langRaw) : null;
    if (langRaw && !recipientLang) return res.status(400).json({ success: false, code: 'BAD_LANGUAGE', field: 'recipient_language', message: 'Unknown customer language' });

    // Coerce empty-string ENUM fields to their defaults (CSV/bulk-import often sends "")
    const VALID_ORDER_TYPES = ['standard', 'express', 'same_day', 'scheduled', 'return'];
    const VALID_CATEGORIES  = ['parcel', 'document', 'food', 'grocery', 'medicine', 'electronics', 'fragile', 'other'];
    const VALID_PAY_METHODS = ORDER_PAY_METHODS;

    let   _order_type = (!order_type || !VALID_ORDER_TYPES.includes(order_type)) ? 'standard' : order_type;
    const _category   = (!category   || !VALID_CATEGORIES.includes(category))    ? 'parcel'   : category;
    const _payment_method = (!payment_method || !VALID_PAY_METHODS.includes(payment_method)) ? 'cod' : payment_method;
    const recipient_emirate = rawRecipientEmirate ? String(rawRecipientEmirate).slice(0, 100) : null;

    // Coerce numeric fields — empty strings from forms must become numbers/null.
    // A fee left out is priced from the pricing rules below; one sent (0 included) is kept.
    const feeOmitted    = isFeeOmitted(delivery_fee);
    const _cod_amount   = cod_amount   === '' || cod_amount   == null ? 0   : parseFloat(cod_amount)   || 0;
    let   _delivery_fee = delivery_fee === '' || delivery_fee == null ? 0   : parseFloat(delivery_fee) || 0;
    let   _discount     = discount     === '' || discount     == null ? 0   : parseFloat(discount)     || 0;
    const _weight_kg    = weight_kg    === '' || weight_kg    == null ? null : parseFloat(weight_kg)   || null;
    // A discount typed on the order (0 included) wins over the shipper's standing one, applied below
    const discountSent  = !isFeeOmitted(req.body.discount);

    // Validate numeric ranges — no negatives and no DB overflow
    if (_cod_amount < 0) {
      return res.status(400).json({ success: false, message: 'COD amount cannot be negative' });
    }
    if (_delivery_fee < 0) {
      return res.status(400).json({ success: false, message: 'Delivery fee cannot be negative' });
    }
    if (_discount < 0) {
      return res.status(400).json({ success: false, message: 'Discount cannot be negative' });
    }
    if (_weight_kg !== null && _weight_kg < 0) {
      return res.status(400).json({ success: false, message: 'Weight cannot be negative' });
    }
    if (_weight_kg !== null && _weight_kg > 99999) {
      return res.status(400).json({ success: false, message: 'Weight must be less than 100,000 kg' });
    }
    if (_cod_amount > 99999999) {
      return res.status(400).json({ success: false, message: 'COD amount is too large' });
    }
    if (_delivery_fee > 99999999) {
      return res.status(400).json({ success: false, message: 'Delivery fee is too large' });
    }
    if (_discount > 99999999) {
      return res.status(400).json({ success: false, message: 'Discount is too large' });
    }

    // ── Packages sent inline: each one's own order type, zone, stop and fee, checked before anything
    // is written. The order is listed under its most urgent stop's type. ──
    const inlinePackages = Array.isArray(packages) ? packages : [];
    const pkgPrep = await preparePackages(req.tenantId, inlinePackages);
    if (pkgPrep.error) return res.status(400).json({ success: false, message: pkgPrep.error });
    // Settings › Delivery: Max COD per drop-off, max weight per package
    const overLimit = await orderLimitError(req.tenantId, {
      payment_method: _payment_method, cod_amount: _cod_amount, weight_kg: _weight_kg,
      recipient_name, recipient_phone, recipient_address,
    }, inlinePackages.map((p, i) => ({ ...p, stop_seq: pkgPrep.meta[i]?.stop_seq })));
    if (overLimit) return res.status(overLimit.status).json(limitResponse(overLimit));
    const pkgMeta = pkgPrep.meta;
    const pkgTypes = pkgMeta.map(m => m.order_type || _order_type);
    if (pkgMeta.some(m => m.order_type)) _order_type = mostUrgentOrderType(pkgTypes, _order_type);

    // ── Zone: the one sent if it is this tenant's, else detected from the recipient pin ──
    let resolvedZoneId = await zoneResolver(req.tenantId)(zone_id, recipient_lat, recipient_lng);

    // ── Auto-fill sender from tenant (company) if not provided ──
    let _sender_name    = sender_name    || null;
    let _sender_phone   = sender_phone   || null;
    let _sender_address = sender_address || null;
    let _sender_lat     = sender_lat     || null;
    let _sender_lng     = sender_lng     || null;
    // From a pickup place: its address and pin whatever was sent (pricing below reads them), the
    // company's name and the place's phone unless sent
    if (pickup) {
      const [tenant] = await query('SELECT name, phone, country FROM tenants WHERE id = ?', [req.tenantId]);
      const from = placeSender(tenant, pickup);
      _sender_name    = _sender_name || tenant?.name || null;
      _sender_phone   = _sender_phone || from.sender_phone_fallback;
      _sender_address = from.sender_address;
      _sender_lat     = from.sender_lat;
      _sender_lng     = from.sender_lng;
    }
    if (!_sender_address && !pickup) {
      try {
        const [tenant] = await query(
          'SELECT name, phone, address, building_name, floor, office_number, area, company_lat, company_lng, city, emirate, country FROM tenants WHERE id = ?',
          [req.tenantId]
        );
        if (tenant) {
          if (!_sender_name)    _sender_name    = tenant.name || null;
          if (!_sender_phone)   _sender_phone   = tenant.phone || null;
          const addrParts = [tenant.building_name, tenant.floor ? `Floor ${tenant.floor}` : null, tenant.office_number ? `Office ${tenant.office_number}` : null, tenant.address, tenant.area, tenant.city, tenant.emirate, tenant.country];
          _sender_address = addrParts.filter(Boolean).join(', ') || null;
          _sender_lat     = tenant.company_lat || null;
          _sender_lng     = tenant.company_lng || null;
        }
      } catch (e) { console.error('Tenant sender auto-fill error:', e); }
    }

    // ── Delivery fee left out (admin CSV import, API): priced from the pricing rules — per stop when
    // packages are sent (each stop's fee on its first package, 0 on the rest), else for the order.
    // With no rule and no zone fee it is 0 and the order's log says the fee needs setting. ──
    const feeSources = [];
    if (feeOmitted) {
      const priceInput = { client_id, pickup_lat: _sender_lat, pickup_lng: _sender_lng };
      if (inlinePackages.length) {
        // A stop: the packages sharing a stop_seq, else a recipient
        const stops = new Map();
        inlinePackages.forEach((pkg, i) => {
          const key = pkgMeta[i].stop_seq ? `#${pkgMeta[i].stop_seq}`
            : dropOffKey(pkg.recipient_name || recipient_name, pkg.recipient_phone || recipient_phone, pkg.recipient_address || pkg.address || recipient_address);
          stops.set(key, [...(stops.get(key) || []), i]);
        });
        const single = stops.size === 1; // one stop: what its packages leave out comes from the order
        for (const idx of stops.values()) {
          if (idx.some(i => pkgMeta[i].fee !== null)) continue; // a stop sent with its fee keeps it
          const first = inlinePackages[idx[0]];
          const sum = (k) => idx.reduce((a, i) => a + (parseFloat(inlinePackages[i][k]) || 0), 0);
          const p = await priceDelivery(req.tenantId, {
            ...priceInput,
            zone_id: pkgMeta[idx[0]].zone_id || (single ? resolvedZoneId : null),
            order_type: pkgTypes[idx[0]],
            weight_kg: sum('weight_kg') || (single ? _weight_kg : null),
            cod_amount: sum('cod_amount') || (single ? _cod_amount : 0),
            payment_method: VALID_PAY_METHODS.includes(first.payment_method) ? first.payment_method : _payment_method,
            delivery_lat: first.recipient_lat || first.lat || (single ? recipient_lat : null),
            delivery_lng: first.recipient_lng || first.lng || (single ? recipient_lng : null),
          });
          idx.forEach((i, n) => { pkgMeta[i].fee = n === 0 ? (p.fee ?? 0) : 0; });
          feeSources.push(p.source);
        }
        _delivery_fee = Math.round(pkgMeta.reduce((a, m) => a + (m.fee || 0), 0) * 100) / 100;
      } else {
        const p = await priceDelivery(req.tenantId, {
          ...priceInput, zone_id: resolvedZoneId, order_type: _order_type, weight_kg: _weight_kg,
          cod_amount: _cod_amount, payment_method: _payment_method,
          delivery_lat: recipient_lat, delivery_lng: recipient_lng,
        });
        _delivery_fee = p.fee ?? 0;
        feeSources.push(p.source);
      }
    }
    // 'request' when the fee was sent, else the least certain source among what was priced
    const feeSource = ['none', 'zone', 'rule'].find(s => feeSources.includes(s)) || 'request';

    // The shipper's standing discount (Shippers › Prices › Discount, lib/merchant-discount.js): it fills
    // the order's discount when none was typed, and comes off the delivery fee before any extra charge
    let standing = null;
    if (!discountSent && client_id) {
      standing = await merchantDiscount(req.tenantId, client_id).catch(() => null);
      _discount = discountAmount(standing, _delivery_fee);
      if (!_discount) standing = null;
    }

    // Extra charges picked on the order (release 1.6c, D79): added to its fee, each kept as a named line
    let extraCharges = [];
    if (Array.isArray(req.body.extra_charge_ids) && req.body.extra_charge_ids.length) {
      try { extraCharges = await pickable(req.tenantId, req.body.extra_charge_ids); } catch (e) {
        if (e instanceof ExtraChargeError) return res.status(e.status).json({ success: false, code: e.code, message: e.message });
        throw e;
      }
      _delivery_fee = Math.round((_delivery_fee + extraCharges.reduce((a, c) => a + c.amount, 0)) * 100) / 100;
    }

    // A discount takes the fee down to 0 at most: a bigger one left the order at the full fee while
    // its invoice read 0.00
    if (_discount > _delivery_fee + 0.004) return res.status(400).json(discountAboveFee(_discount, _delivery_fee));

    const total_amount  = _cod_amount + _delivery_fee - _discount;

    // ── Financial Engine: commission, VAT, net payout (#60 #61 #62) ──
    let finConfig;
    try { finConfig = await getFinancialConfig(req.tenantId); } catch { finConfig = { commissionPercent: 0, vatEnabled: false, vatRate: 0, vatNumber: '', applyVatOnDeliveryFee: true, applyVatOnCod: false }; }
    const fin = computeOrderFinancials({
      deliveryFee: _delivery_fee,
      discount: _discount,
      codAmount: _cod_amount,
      config: finConfig,
    });

    // The cash typed as the total the customer pays (owner, Nov 21 2026, docs/cash-total-2026-11-21; the staff screens send
    // cod_is_total): when the customer pays the fee, the total has to cover the fee after its discount and its VAT, and
    // the merchant's amount is what is left. One drop off only: with more, the merchant pays the fee (lib/fee-payer.js).
    const cashIsTotal = !senderType && isCashTotal(req.body.cod_is_total) && _payment_method === 'cod';
    if (cashIsTotal) {
      const stopsN = inlinePackages.length ? new Set(pkgMeta.map(m => m?.stop_seq || 1)).size : 1;
      const payerNew = stopsN > 1 ? 'sender' : await payerForNewOrder(req.tenantId, client_id, req.body.fee_payer);
      const owed = payerNew === 'receiver' ? totalShort({ total: _cod_amount, fee: _delivery_fee, discount: _discount, vat: fin.vatAmount }) : null;
      if (owed != null) {
        return res.status(400).json({ success: false, code: 'TOTAL_BELOW_FEE', owed,
          message: `The total is less than the delivery fee with its VAT (${owed.toFixed(2)})` });
      }
    }

    const order_number = await uniqueOrderNumber(req.tenantId);

    // ── MODULE A: Use pre-generated token if provided, else generate new one ──
    let tracking_token;
    let pregeneratedTokenId = null;
    if (pregenerated_token) {
      const tokenVal = pregenerated_token.trim().toUpperCase();
      const [pt] = await query(
        'SELECT id, tracking_token, is_used, expires_at FROM pregenerated_tokens WHERE tracking_token = ? AND tenant_id = ?',
        [tokenVal, req.tenantId]
      );
      if (!pt) {
        return res.status(400).json({ success: false, message: 'Pre-generated token not found' });
      }
      if (pt.is_used) {
        return res.status(400).json({ success: false, message: 'This barcode token is already linked to an order' });
      }
      if (pt.expires_at && new Date(pt.expires_at) <= new Date()) {
        return res.status(400).json({ success: false, message: 'This barcode token has expired' });
      }
      tracking_token = pt.tracking_token;
      pregeneratedTokenId = pt.id;
    } else {
      tracking_token = crypto.randomBytes(6).toString('hex').toUpperCase();
    }

    const result = await execute(
      `INSERT INTO orders (tenant_id, order_number, client_id, zone_id, order_type, category,
        sender_name, sender_phone, sender_address, sender_lat, sender_lng,
        recipient_name, recipient_phone, recipient_email, recipient_address, recipient_area, recipient_emirate,
        address_type, building_name, floor_number, flat_number,
        recipient_lat, recipient_lng, weight_kg, dimensions, description, special_instructions,
        scheduled_at, payment_method, cod_amount, delivery_fee, discount, total_amount,
        commission_rate, commission_amount, vat_rate, vat_amount, platform_fee, net_payable,
        status, tracking_token, pregenerated_token_id, notes, pickup_notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`,
      [req.tenantId, order_number, client_id || null, resolvedZoneId, _order_type, _category,
       _sender_name, _sender_phone, _sender_address, _sender_lat, _sender_lng,
       recipient_name, recipient_phone, resolvedEmail || null, recipient_address, recipient_area || null, recipient_emirate,
       address_type || null, building_name || null, floor_number || null, flat_number || null,
       recipient_lat || null, recipient_lng || null, _weight_kg, dimensions || null,
       description || null, special_instructions || null, scheduled_at || null,
       _payment_method, _cod_amount, _delivery_fee, _discount, fin.totalAmount,
       fin.commissionRate, fin.commissionAmount, fin.vatRate, fin.vatAmount, fin.platformFee, fin.netPayable,
       tracking_token, pregeneratedTokenId, notes || null, cleanPickupNotes(pickup_notes)]
    );
    const orderId = result.insertId;
    if (extraCharges.length) await saveOrderExtras(req.tenantId, orderId, extraCharges, req.user.id);
    if (pickup && pickupColumnsReady()) {
      await execute('UPDATE orders SET pickup_warehouse_id = ? WHERE id = ? AND tenant_id = ?', [pickup.id, orderId, req.tenantId]);
    }
    // A person's order (release 2.1s-a): who sends it and who pays the fee; the sender book; a fee paid at the counter now
    if (senderType) {
      try {
        await ensureSenderSchema();
        // The item price, owed to the sender once it's collected (release 2.1s-b): as sent, else the cash less the fee the receiver pays
        const sentItem = req.body.item_price === '' || req.body.item_price == null ? NaN : Number(req.body.item_price);
        const itemPrice = Number.isFinite(sentItem) && sentItem >= 0 ? Math.min(sentItem, _cod_amount)
          : feePayer === 'receiver' ? Math.max(0, _cod_amount - Math.max(0, _delivery_fee - _discount)) : _cod_amount;
        await execute('UPDATE orders SET sender_type = ?, fee_payer = ?, item_price = ? WHERE id = ? AND tenant_id = ?',
          [senderType, feePayer, Math.round(itemPrice * 100) / 100, orderId, req.tenantId]);
        await saveSender(req.tenantId, { name: String(sender_name).trim(), phone: String(sender_phone).trim(),
          address: pickup ? null : (sender_address || null), lat: pickup ? null : (sender_lat || null), lng: pickup ? null : (sender_lng || null) });
        if (feePayer === 'sender' && req.body.fee_paid === 'counter') await markFeePaid(req.tenantId, orderId, 'counter', req.user.id);
      } catch (err) { console.error('[Orders] person sender:', err.message); }
    }

    // MODULE A: Mark pre-generated token as used
    if (pregeneratedTokenId) {
      await execute(
        'UPDATE pregenerated_tokens SET is_used = 1, order_id = ?, used_at = NOW() WHERE id = ?',
        [orderId, pregeneratedTokenId]
      );
    }

    // Insert items
    for (const item of items) {
      await execute(
        'INSERT INTO order_items (order_id, name, quantity, weight_kg, unit_price, notes) VALUES (?, ?, ?, ?, ?, ?)',
        [orderId, item.name, item.quantity || 1, item.weight_kg || null, item.unit_price || 0, item.notes || null]
      );
    }

    // Insert initial status log
    await execute(
      'INSERT INTO order_status_logs (order_id, status, changed_by, note) VALUES (?, ?, ?, ?)',
      [orderId, 'pending', req.user.id, 'Order created']
    );
    // Bulk import: the previous system's order number as the reference, and where the order came from
    if ((req.body?.import === true || req.body?.reference_id) && await ensureOrderSourceColumns()) {
      await execute('UPDATE orders SET reference_id = ?, created_via = ? WHERE id = ? AND tenant_id = ?',
        [req.body.reference_id ? String(req.body.reference_id).trim().slice(0, 100) || null : null,
         req.body.import === true ? 'import' : null, orderId, req.tenantId]);
    }
    if (phoneAlt && await ensureOrderSourceColumns()) {
      await execute('UPDATE orders SET recipient_phone_alt = ? WHERE id = ? AND tenant_id = ?', [phoneAlt, orderId, req.tenantId]);
    }
    if (recipientLang && await ensureWhatsAppSchema()) {
      await execute('UPDATE orders SET recipient_language = ? WHERE id = ? AND tenant_id = ?', [recipientLang, orderId, req.tenantId]);
    }
    // Not in the status log: public tracking shows its notes to recipients
    if (feeSources.includes('none')) {
      await logAudit({ tenantId: req.tenantId, userId: req.user.id, action: 'order.fee_unpriced', entityType: 'order', entityId: orderId,
        newValue: { reason: 'No pricing rule or zone fee matched; delivery fee saved as 0 and needs setting' }, ip: req.ip });
    }
    // Why this order has a discount nobody typed
    if (standing) {
      logAudit({ tenantId: req.tenantId, userId: req.user.id, action: 'order.discount_standing', entityType: 'order', entityId: orderId,
        newValue: { client_id, type: standing.type, value: standing.value, until: standing.until, discount: _discount }, ip: req.ip }).catch(() => {});
    }

    const [order] = await query('SELECT * FROM orders WHERE id = ?', [orderId]);

    // ── PACKAGES LAYER: create packages if provided inline ──
    let createdPackages = [];
    await packagesSchemaReady; // the per-stop package columns
    if (inlinePackages.length > 0) {
      try {
        // Set master tracking
        const masterTracking = tracking_token;
        await execute(
          'UPDATE orders SET master_tracking = ?, total_packages = ? WHERE id = ?',
          [masterTracking, inlinePackages.length, orderId]
        );

        for (let i = 0; i < inlinePackages.length; i++) {
          const pkg = inlinePackages[i];
          const seq = i + 1;
          const pkgBarcode = `${masterTracking}-${seq}`;
          // A package going to the order's own drop-off (or with no address of its own) takes its pin
          const ownAddress = pkg.recipient_address || pkg.address;
          const orderPin = !ownAddress || dropOffKey(ownAddress) === dropOffKey(recipient_address);
          await execute(
            `INSERT INTO packages (
              tenant_id, order_id, barcode, tracking_number, sequence,
              recipient_name, recipient_phone, recipient_email,
              address, area, emirate, address_type, building_name, floor_number, flat_number,
              lat, lng,
              weight_kg, dimensions, category, description, special_instructions,
              cod_amount, delivery_fee, payment_method, discount, notes,
              order_type, zone_id, stop_seq
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              req.tenantId, orderId, pkgBarcode, pkgBarcode, seq,
              pkg.recipient_name || recipient_name,
              pkg.recipient_phone || recipient_phone,
              pkg.recipient_email || null,
              pkg.recipient_address || pkg.address || recipient_address,
              pkg.recipient_area || pkg.area || recipient_area || null,
              // The package's region, else the order's, else none (no country's default on its label)
              pkg.recipient_emirate || pkg.emirate || recipient_emirate || null,
              pkg.address_type || address_type || null,
              pkg.building_name || building_name || null,
              pkg.floor_number || floor_number || null,
              pkg.flat_number || flat_number || null,
              pkg.recipient_lat || pkg.lat || (orderPin && recipient_lat) || null,
              pkg.recipient_lng || pkg.lng || (orderPin && recipient_lng) || null,
              pkg.weight_kg ? parseFloat(pkg.weight_kg) : null,
              pkg.dimensions || null,
              // The column takes the built in types only: a company's own parcel type gets the order's
              VALID_CATEGORIES.includes(pkg.category) ? pkg.category : _category,
              pkg.description || null,
              pkg.special_instructions || null,
              parseFloat(pkg.cod_amount) || 0,
              pkgMeta[i].fee ?? 0,
              VALID_PAY_METHODS.includes(pkg.payment_method) ? pkg.payment_method : _payment_method,
              parseFloat(pkg.discount) || 0,
              pkg.notes || null,
              pkgTypes[i], pkgMeta[i].zone_id, pkgMeta[i].stop_seq,
            ]
          );
        }
        createdPackages = await query(
          'SELECT * FROM packages WHERE order_id = ? ORDER BY sequence ASC',
          [orderId]
        );
      } catch (pkgErr) {
        console.error('[Orders] Inline packages creation error:', pkgErr.message);
        // Non-blocking: order still created successfully. The packages written before the error stay,
        // so read them again: the default package below runs only when none were written.
        createdPackages = await query('SELECT * FROM packages WHERE order_id = ? ORDER BY sequence ASC', [orderId])
          .catch((e) => { console.error('[Orders] Inline packages read error:', e.message); return []; });
      }
    }

    // ── AUTO-CREATE DEFAULT PACKAGE if none were provided ──
    // Ensures every order has at least 1 package (single source of truth for barcodes)
    if (createdPackages.length === 0) {
      try {
        const masterTracking = tracking_token;
        const defaultBarcode = `${masterTracking}-1`;
        const defaultPkg = await execute(
          `INSERT INTO packages (
            tenant_id, order_id, barcode, tracking_number, sequence,
            recipient_name, recipient_phone, recipient_email,
            address, area, emirate, lat, lng,
            weight_kg, category, description, special_instructions,
            cod_amount, delivery_fee
          ) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            req.tenantId, orderId, defaultBarcode, defaultBarcode,
            recipient_name, recipient_phone, resolvedEmail || null,
            recipient_address, recipient_area || null, recipient_emirate,
            recipient_lat || null, recipient_lng || null,
            _weight_kg, _category,
            description || null, special_instructions || null,
            _cod_amount, _delivery_fee,
          ]
        );
        // Columns added at runtime (packages.js): best effort, so the package exists even if an
        // ALTER failed. The payment method keeps a prepaid order's package from defaulting to COD.
        try {
          await execute('UPDATE packages SET payment_method = ?, order_type = ?, zone_id = ?, stop_seq = 1 WHERE id = ?',
            [_payment_method, _order_type, resolvedZoneId, defaultPkg.insertId]);
        } catch (e) { console.error('[Orders] Default package details error:', e.message); }
        await execute(
          'UPDATE orders SET master_tracking = ?, total_packages = 1 WHERE id = ?',
          [masterTracking, orderId]
        );
        createdPackages = await query(
          'SELECT * FROM packages WHERE order_id = ? ORDER BY sequence ASC',
          [orderId]
        );
      } catch (defaultPkgErr) {
        console.error('[Orders] Default package creation error:', defaultPkgErr.message);
      }
    }
    // total_packages was set to the number sent before the rows were written, and an insert that
    // fails is not answered with an error: count the rows that are there
    await syncOrderPackageCounts(orderId);

    // Who pays the delivery fee (docs/fee-payer-2026-11): when the customer pays it at the door (the choice sent, else the
    // merchant's own setting, else the company's), the cash sent is the goods price and the order's cash takes the fee and VAT
    if (!senderType) {
      try {
        const payer = await payerForNewOrder(req.tenantId, client_id, req.body.fee_payer);
        if (payer === 'receiver' && await setOrderFeePayer(req.tenantId, orderId, 'receiver', cashIsTotal ? { total: _cod_amount } : {})) {
          const [fresh] = await query('SELECT * FROM orders WHERE id = ?', [orderId]);
          if (fresh) Object.assign(order, fresh);
          createdPackages = await query('SELECT * FROM packages WHERE order_id = ? ORDER BY sequence ASC', [orderId]);
        }
      } catch (err) { console.error('[Orders] fee payer:', err.message); }
    }

    // Link pregenerated token to the first package
    if (pregeneratedTokenId && createdPackages.length > 0) {
      await execute(
        'UPDATE pregenerated_tokens SET package_id = ? WHERE id = ?',
        [createdPackages[0].id, pregeneratedTokenId]
      ).catch(() => {});
    }

    // Send email notification for new order (non-blocking); an import can leave customers out
    if (req.body?.notify_customer !== false) {
      notifyOrderStatus({
        order, status: 'pending', tenantId: req.tenantId, changedBy: req.user.id,
      }).catch(e => console.error('[Notify] New order email error:', e.message));
    }
    dispatchOrderWebhooks({ tenantId: req.tenantId, orderId, status: 'pending', created: true });

    return res.status(201).json({
      success: true,
      data: {
        ...order,
        packages: createdPackages,
        master_tracking: createdPackages.length > 0 ? tracking_token : null,
        fee_source: feeSource,
      },
    });
  } catch (err) {
    console.error('[Orders] Create error:', err);
    // Return a more descriptive message for common DB errors
    let msg = 'Failed to create order';
    if (err.code === 'ER_WARN_DATA_OUT_OF_RANGE') {
      msg = 'One or more numeric values are out of range. Please check weight, amounts, and coordinates.';
    } else if (err.code === 'WARN_DATA_TRUNCATED') {
      msg = 'Invalid value for one or more fields. Please check order type, category, and payment method.';
    } else if (err.code === 'ER_DUP_ENTRY') {
      msg = 'Duplicate order number generated. Please try again.';
    } else if (err.code === 'ER_NO_REFERENCED_ROW' || err.code === 'ER_NO_REFERENCED_ROW_2') {
      msg = 'Invalid reference: client, zone, or driver does not exist.';
    }
    return res.status(500).json({ success: false, message: msg });
  }
});

// One order's status change: PATCH /:id/status and POST /bulk-status. ctx = { tenantId, user }.
// Returns { status, body } for the route to send (throws only on an unexpected error).
// Exported for the Traseallo MCP staff tools (src/mcp/tools-staff-act.js)
export async function changeOrderStatus(ctx, orderId, body) {
  const { status, note, lat, lng } = body;
  const validStatuses = ['pending','confirmed','assigned','accepted','pickup_assigned','picked_up','in_transit','delivery_assigned','out_for_delivery','delivered','failed','returned','cancelled'];
  if (!validStatuses.includes(status)) {
    return reply(400, { success: false, message: 'Invalid status' });
  }
  const [order] = await query(
    `SELECT o.*, c.email AS client_email
     FROM orders o
     LEFT JOIN clients c ON o.client_id = c.id
     WHERE o.id = ? AND o.tenant_id = ?`,
    [orderId, ctx.tenantId]
  );
  if (!order) return reply(404, { success: false, message: 'Order not found' });

  // Next step only (VALID_TRANSITIONS, AT_WAREHOUSE_TRANSITIONS): checked before anything is written
  const allowed = nextStepsFor(order);
  // Its own status again is no move: it only rewrote the step's time and sent the customer the same message again (a
  // delivered order "delivered" again). In Transit again with a warehouse moves the parcel to that warehouse.
  const movesWarehouse = status === 'in_transit' && body.warehouse_id != null && body.warehouse_id !== '';
  if (order.status === status && !movesWarehouse) {
    return reply(400, { success: false, code: 'SAME_STATUS', message: `The order is already ${statusLabel(status)}`, from: order.status, to: status, next: null, allowed });
  }
  if (order.status !== status && !allowed.includes(status)) {
    const why = refusedMove(order, status, allowed);
    return reply(400, {
      success: false,
      code: 'INVALID_TRANSITION',
      message: why.message,
      from: order.status,
      to: status,
      next: why.next,
      allowed,
    });
  }
  // Another try for a failed order: not once it used its tries or was kept too long (release 1.8d-c, D138, D139)
  if (order.status === 'failed' && status === 'confirmed') {
    try { await assertCanRetry(ctx.tenantId, order.id); } catch (e) {
      if (e instanceof TriesError) return reply(e.status, { success: false, code: e.code, reason: e.reason, message: e.message });
      throw e;
    }
  }

  // (the database takes the new step at startup: lib/order-status.js)
  if (['out_for_delivery', 'pickup_assigned', 'delivery_assigned'].includes(status) && !(await ensureOutForDeliveryStatus())) {
    return reply(503, { success: false, code: 'NOT_READY', message: 'Out for delivery is not available yet. Please try again in a minute.' });
  }

  // Pickup assigned / Delivery assigned come from choosing the driver (with its day)
  if (status === 'pickup_assigned' && order.status !== status && !(Number(order.pickup_driver_explicit) === 1 && order.pickup_driver_id)) {
    return reply(400, { success: false, code: 'PICKUP_DRIVER_REQUIRED', message: 'Assign a pickup driver first', from: order.status, to: status, allowed });
  }
  if (status === 'delivery_assigned' && order.status !== status && !order.driver_id) {
    return reply(400, { success: false, code: 'DRIVER_REQUIRED', message: 'Assign a delivery driver first', from: order.status, to: status, allowed });
  }

  // Validate: cannot transition to "assigned" without a driver
  if (status === 'assigned' && !order.driver_id) {
    return reply(400, {
      success: false,
      code: 'DRIVER_REQUIRED',
      message: 'Cannot assign order without a driver. Please assign a driver first.',
      from: order.status,
      to: status,
      allowed,
    });
  }

  // In transit at a warehouse: once the company has warehouses the team chooses which one (choosing
  // again for an order already in transit moves it); Out for delivery is logged at the one it leaves
  const warehousesReady = await ensureWarehouseSchema();
  let warehouse = null;
  if (status === 'in_transit' && warehousesReady) {
    if (body.warehouse_id != null && body.warehouse_id !== '') {
      warehouse = await activeWarehouse(ctx.tenantId, body.warehouse_id);
      if (!warehouse) return reply(400, { success: false, code: 'WAREHOUSE_NOT_FOUND', message: 'Choose one of your warehouses' });
    } else if (await usesWarehouses(ctx.tenantId)) {
      return reply(400, { success: false, code: 'WAREHOUSE_REQUIRED', message: 'Choose the warehouse the order is in' });
    }
  }
  const logWarehouseId = warehouse ? warehouse.id
    : status === 'out_for_delivery' && atWarehouse(order) && warehousesReady ? order.warehouse_id || null : null;

  const timestamps = {};
  if (status === 'accepted')   timestamps.accepted_at   = new Date();
  if (status === 'picked_up')  timestamps.picked_up_at  = new Date();
  if (status === 'in_transit') timestamps.in_transit_at = new Date();
  if (status === 'out_for_delivery') timestamps.out_for_delivery_at = new Date();
  if (status === 'delivered')  timestamps.delivered_at  = new Date();
  if (status === 'failed')     timestamps.failed_at     = new Date();
  if (status === 'returned')   timestamps.returned_at   = new Date();
  if (status === 'cancelled')  timestamps.cancelled_at  = new Date();

  const sets = { ...timestamps };
  // The failure dialog's reason is the order's failure_reason (Reports › Why deliveries failed
  // reads that column; only the driver app used to write it)
  const failureReason = String(body.failure_reason || body.reason || note || '').trim().slice(0, 500);
  if (status === 'failed' && failureReason) sets.failure_reason = failureReason;
  // Back to Confirmed = back to the To assign queue: the queue only lists orders without a driver,
  // so an order sent back from Assigned / Failed that kept its driver showed up nowhere
  const backToQueue = status === 'confirmed' && order.status !== 'confirmed' && !!order.driver_id;
  if (backToQueue) sets.driver_id = null;
  // …and from Pickup assigned without its pickup driver too
  const clearPickup = status === 'confirmed' && order.status === 'pickup_assigned' && Number(order.pickup_driver_explicit) === 1;
  if (clearPickup) { sets.pickup_driver_id = null; sets.pickup_driver_explicit = 0; }
  // Back to a warehouse from Delivery assigned / Out for delivery: it waits there for a new delivery driver
  const leavesDriver = status === 'in_transit' && ['delivery_assigned', 'out_for_delivery'].includes(order.status) && !!order.driver_id;
  if (leavesDriver) sets.driver_id = null;
  if (warehouse) { sets.warehouse_id = warehouse.id; sets.warehouse_at = new Date(); }

  const setClause = ['status = ?', ...Object.keys(sets).map(k => `${k} = ?`)].join(', ');
  const setValues = [status, ...Object.values(sets), orderId, ctx.tenantId, order.status];

  // Only from the status the move was checked against: an order that changed meanwhile (the app, another
  // person, the next order of a bulk run touching it) is left as it is, with nothing written
  const moved = await execute(`UPDATE orders SET ${setClause} WHERE id = ? AND tenant_id = ? AND status = ?`, setValues);
  if (!moved.affectedRows) {
    return reply(409, { success: false, code: 'ORDER_CHANGED', message: 'The order changed meanwhile. Reload and try again.', from: order.status, to: status });
  }
  // Marked delivered from the dashboard: who took the parcel goes on the timeline (the photo, if
  // any, was uploaded just before via POST /uploads/orders/:id/proof)
  const receivedBy = status === 'delivered' ? String(body.received_by || '').trim().slice(0, 120) : '';
  const logNote = [receivedBy ? `Received by: ${receivedBy}` : '', warehouse ? `Warehouse: ${warehouse.name}` : '', note || '']
    .filter(Boolean).join(' · ') || null;
  await execute(
    `INSERT INTO order_status_logs (order_id, status, changed_by, note, lat, lng${warehousesReady ? ', warehouse_id' : ''})
     VALUES (?, ?, ?, ?, ?, ?${warehousesReady ? ', ?' : ''})`,
    [orderId, status, ctx.user.id, logNote, lat || null, lng || null, ...(warehousesReady ? [logWarehouseId] : [])]
  );
  if (clearPickup) await afterPickupCleared({ tenantId: ctx.tenantId, orderId: order.id, orderNumber: order.order_number, previousDriverId: order.pickup_driver_id });
  if (leavesDriver) {
    await afterDeliveryDriverChange({ tenantId: ctx.tenantId, orderId: order.id, oldDriverId: order.driver_id, newDriverId: null });
    await execute('UPDATE order_assignments SET is_current = FALSE WHERE order_id = ?', [order.id]);
  }
  if (backToQueue) {
    await afterDeliveryDriverChange({ tenantId: ctx.tenantId, orderId: order.id, oldDriverId: order.driver_id, newDriverId: null });
    await execute('UPDATE order_assignments SET is_current = FALSE WHERE order_id = ?', [order.id]);
    await execute(
      "UPDATE packages SET status = 'created' WHERE order_id = ? AND tenant_id = ? AND status = 'assigned'",
      [order.id, ctx.tenantId]
    ).catch(() => {});
  }
  // The order's packages follow it (they stayed "Created" through a whole delivery)
  if (status !== order.status && status !== 'delivered') {
    await cascadeOrderPackages(order.id, ctx.tenantId, status, { changedBy: ctx.user.id, note: note || null, lat: lat || null, lng: lng || null });
  }

  // ✨ AUTO-GENERATE INVOICE WHEN ORDER IS CONFIRMED ✨
  if (status === 'confirmed') {
    try {
      const invoice = await createInvoiceFromOrder(orderId, ctx.tenantId, ctx.user.id);
      if (invoice) {
        console.log(`✅ Invoice ${invoice.invoice_number} auto-created for order ${order.order_number}`);
      }
    } catch (invoiceErr) {
      console.error('⚠️ Failed to auto-create invoice:', invoiceErr.message);
      // Don't fail the order status update if invoice creation fails
    }

    // ✨ MODULE B: AUTO-ASSIGN AWB NUMBER ON CONFIRMATION ✨
    try {
      if (!order.awb_number) {
        const awbNumber = await generateAWB(ctx.tenantId);
        await execute('UPDATE orders SET awb_number = ? WHERE id = ? AND tenant_id = ?', [awbNumber, orderId, ctx.tenantId]);
        console.log(`✅ AWB ${awbNumber} assigned to order ${order.order_number}`);
      }
    } catch (awbErr) {
      console.error('⚠️ Failed to auto-assign AWB:', awbErr.message);
    }
  }

  // Picked up (or straight to In transit) from the menu: the pickup is recorded once, with its
  // commission, and a delivery driver waiting for it is told (this route logs and sends the webhook)
  if (['picked_up', 'in_transit', 'out_for_delivery'].includes(status) && order.pickup_status !== 'picked_up') {
    await onOrderPickedUp({ tenantId: ctx.tenantId, orderId: order.id, userId: ctx.user.id, note: note || null, lat, lng, log: false, webhook: false });
  }

  if (status === 'delivered' && order.status !== 'delivered') {
    if (order.driver_id) {
      await execute('UPDATE drivers SET total_deliveries = total_deliveries + 1 WHERE id = ?', [order.driver_id]);
    }
    // Invoice, driver earning, COD collected + wallet ledger, packages and stops
    await onOrderDelivered({ tenantId: ctx.tenantId, orderId: order.id, userId: ctx.user.id });
  }
  // A returned parcel is followed in Returns
  if (status === 'returned' && order.status !== 'returned') {
    await onOrderReturned({ tenantId: ctx.tenantId, orderId: order.id, userId: ctx.user.id, reason: note || null });
  }
  // Cancelled: its unpaid invoice is voided, an open pickup is called off (its pickup driver told)
  // and a return's pickup order puts the return back (packages followed above, the driver is freed below)
  if (status === 'cancelled' && order.status !== 'cancelled') {
    await onOrderCancelled({ tenantId: ctx.tenantId, orderId: order.id, userId: ctx.user.id, note: note || null });
  }
  // Failed: billed at the company's failed-delivery charge (none by default)
  if (status === 'failed' && order.status !== 'failed') {
    await onOrderFailed({ tenantId: ctx.tenantId, orderId: order.id, userId: ctx.user.id, reason: failureReason || null });
  }

  // Release driver back to available when order reaches a terminal or final-leg status,
  // or when it went back to the queue without them
  if ((['delivered','failed','returned','cancelled'].includes(status) || backToQueue || leavesDriver) && order.driver_id) {
    const stillActive = await query(
      "SELECT id FROM orders WHERE driver_id = ? AND id != ? AND status IN ('assigned','accepted','pickup_assigned','picked_up','in_transit','delivery_assigned','out_for_delivery') LIMIT 1",
      [order.driver_id, order.id]
    );
    if (!stillActive.length) {
      await execute("UPDATE drivers SET status = 'available' WHERE id = ?", [order.driver_id]);
    }
  }

  // ── Unified notifications: SMS + Email + Push + Socket.io ──
  // Enrich order with driver info for notification templates
  let enrichedOrder = { ...order };
  if (order.driver_id) {
    const [driverInfo] = await query('SELECT full_name, phone FROM drivers WHERE id = ?', [order.driver_id]).catch(() => []);
    if (driverInfo) {
      enrichedOrder.driver_name = driverInfo.full_name;
      enrichedOrder.driver_phone = driverInfo.phone;
    }
  }
  // Fire all notification channels (non-blocking)
  notifyOrderStatus({
    order: enrichedOrder, status, tenantId: ctx.tenantId, changedBy: ctx.user.id,
    extra: warehouse ? { warehouse_name: warehouse.name } : {},
  }).catch(e => console.error('[Notify] Error:', e.message));

  // Fire outbound webhooks (non-blocking) when the status really changed
  if (order.status !== status) dispatchOrderWebhooks({ tenantId: ctx.tenantId, orderId: order.id, status });

  return reply(200, { success: true, message: `Order ${status}` });
}

// PATCH /api/orders/:id/status — update order status (staff: the driver app has its own routes, and a
// driver signed in here could change any order of the company)
/**
 * POST /api/orders/receive { code, warehouse_id }: Scan to receive here (release 1.7b, Figma 01f 170:6251). A scanned
 * or typed code (order number, tracking code, AWB, a package barcode, a printed label, or the merchant's reference
 * when it is the only match) puts that parcel in the warehouse: In transit there, through the same status change as
 * the order panel. A parcel the merchant brought in (Confirmed), or one still waiting for its pickup driver to confirm
 * the pickup (Assigned Pickup), is marked Picked up first: one step at a time. One already there says so.
 */
router.post('/receive', requireRole('admin', 'dispatcher'), async (req, res) => {
  try {
    const code = String(req.body?.code ?? '').trim().slice(0, 120);
    if (!code) return res.status(400).json({ success: false, code: 'NO_CODE', message: 'Scan or type a code' });
    if (!(await ensureWarehouseSchema())) return res.status(503).json({ success: false, code: 'NOT_READY', message: 'Warehouses are not ready yet' });
    const wh = await activeWarehouse(req.tenantId, req.body?.warehouse_id);
    if (!wh) return res.status(400).json({ success: false, code: 'WAREHOUSE_NOT_FOUND', message: 'Choose one of your warehouses' });
    const scope = await scopeOf(req);
    if (scope && !scope.includes(Number(wh.id))) return res.status(403).json({ success: false, code: 'WAREHOUSE_NOT_YOURS', message: 'Choose one of your warehouses' });

    const F = 'o.id, o.order_number, o.status, o.driver_id, o.warehouse_id, o.warehouse_at, o.out_for_delivery_at, o.recipient_area, o.cod_amount, o.payment_method';
    const ref = (await ensureOrderSourceColumns()) ? ' OR o.reference_id = ?' : '';
    let rows = await query(
      `SELECT ${F} FROM orders o WHERE o.tenant_id = ? AND (o.order_number = ? OR o.tracking_token = ? OR o.awb_number = ?${ref}) LIMIT 3`,
      [req.tenantId, code, code.toUpperCase(), code, ...(ref ? [code] : [])]);
    if (!rows.length) {
      rows = await query(
        `SELECT ${F} FROM orders o WHERE o.tenant_id = ? AND o.id IN (
           SELECT p.order_id FROM packages p WHERE p.tenant_id = ? AND (p.barcode = ? OR p.tracking_number = ?)
           UNION SELECT t.order_id FROM pregenerated_tokens t WHERE t.tenant_id = ? AND t.tracking_token = ? AND t.order_id IS NOT NULL) LIMIT 3`,
        [req.tenantId, req.tenantId, code, code, req.tenantId, code.toUpperCase()]).catch(() => []);
    }
    if (!rows.length) return res.status(404).json({ success: false, code: 'NOT_FOUND', message: 'No order has this code' });
    if (rows.length > 1) return res.status(409).json({ success: false, code: 'MORE_THAN_ONE', message: 'More than one order has this code: scan the label or type the order number' });
    const order = rows[0];
    const out = (extra = {}) => ({ id: order.id, order_number: order.order_number, area: order.recipient_area || null,
      cod_amount: order.payment_method === 'cod' ? Number(order.cod_amount) || 0 : 0, ...extra });
    if (atWarehouse(order) && Number(order.warehouse_id) === Number(wh.id)) {
      return res.json({ success: true, already: true, order: out({ status: order.status }), warehouse: { id: wh.id, name: wh.name } });
    }
    if (['delivered', 'returned', 'cancelled'].includes(order.status)) {
      return res.status(409).json({ success: false, code: 'CLOSED', order_status: order.status, order: out({ status: order.status }), message: `The order is ${order.status.replace(/_/g, ' ')}` });
    }
    if (order.status === 'pending') {
      return res.status(409).json({ success: false, code: 'NOT_CONFIRMED', order_status: order.status, order: out({ status: order.status }), message: 'Confirm the order first' });
    }
    if (['assigned', 'accepted', 'failed'].includes(order.status)) {
      return res.status(409).json({ success: false, code: 'CANT_RECEIVE', order_status: order.status, order: out({ status: order.status }),
        message: order.status === 'failed' ? 'The delivery failed: put it back in the queue first' : 'A driver is set to collect it: take the driver off first' });
    }
    const ctx = { tenantId: req.tenantId, user: req.user };
    // Brought in by the merchant, or by its pickup driver before the pickup was confirmed: it is in our hands now
    // (Picked up), then in the warehouse; one step at a time (next step only, VALID_TRANSITIONS)
    if (['confirmed', 'pickup_assigned'].includes(order.status)) {
      const p = await changeOrderStatus(ctx, order.id, { status: 'picked_up', note: `Brought in at ${wh.name}` });
      if (p.status !== 200 || p.body?.success === false) return res.status(p.status === 200 ? 409 : p.status).json({ ...p.body, order: out({ status: order.status }) });
    }
    const r = await changeOrderStatus(ctx, order.id, { status: 'in_transit', warehouse_id: wh.id, note: 'Scanned in' });
    if (r.status !== 200 || r.body?.success === false) return res.status(r.status === 200 ? 409 : r.status).json({ ...r.body, order: out({ status: order.status }) });
    return res.json({ success: true, received: true, order: out({ status: 'in_transit', was: order.status }), warehouse: { id: wh.id, name: wh.name } });
  } catch (err) {
    console.error('[Orders] receive:', err);
    return res.status(500).json({ success: false, message: 'Failed to receive the parcel' });
  }
});

router.patch('/:id/status', requireRole('admin', 'dispatcher'), async (req, res) => {
  try {
    const r = await changeOrderStatus({ tenantId: req.tenantId, user: req.user }, req.params.id, req.body || {});
    return res.status(r.status).json(r.body);
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to update status' });
  }
});

/* ══════════════════════════════════════════════════════════════
   MODULE B — Shipping Label Endpoints
   ══════════════════════════════════════════════════════════════ */

// GET /api/orders/:id/label — generate shipping label PDF (one page per package)
router.get('/:id/label', staffReads, async (req, res) => {
  try {
    const [order] = await query(
      `SELECT o.*, z.name as zone_name, c.full_name as client_name
       FROM orders o
       LEFT JOIN zones z ON o.zone_id = z.id
       LEFT JOIN clients c ON o.client_id = c.id
       WHERE o.id = ? AND o.tenant_id = ?`,
      [req.params.id, req.tenantId]
    );
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

    // Fetch packages for this order
    let packages = [];
    try {
      packages = await query(
        'SELECT * FROM packages WHERE order_id = ? AND tenant_id = ? ORDER BY sequence ASC',
        [order.id, req.tenantId]
      );
    } catch (_) {}

    // Count items
    const [itemCount] = await query('SELECT COUNT(*) as cnt FROM order_items WHERE order_id = ?', [order.id]);
    order.item_count = itemCount?.cnt || 0;

    // Get tenant info
    const [tenant] = await query('SELECT * FROM tenants WHERE id = ?', [req.tenantId]);

    // Get label template
    const template = await getLabelTemplate(req.tenantId);

    // If packages exist, generate one label per package; otherwise fall back to order-level
    if (packages.length > 0) {
      const zoneNames = await packageZoneNames(req.tenantId, packages);
      const labelItems = packages.map(pkg => ({
        ...order,
        // Package-level overrides
        _package_barcode: pkg.barcode,
        _package_sequence: pkg.sequence,
        _total_packages: packages.length,
        recipient_name: pkg.recipient_name || order.recipient_name,
        recipient_phone: pkg.recipient_phone || order.recipient_phone,
        recipient_address: pkg.address || order.recipient_address,
        recipient_area: pkg.area || order.recipient_area,
        recipient_emirate: pkg.emirate || order.recipient_emirate,
        payment_method: pkg.payment_method || order.payment_method,
        cod_amount: pkg.cod_amount ?? order.cod_amount,
        discount: pkg.discount ?? order.discount,
        // A box with no weight of its own shows the order's weight only when it is the order's one box
        weight_kg: pkg.weight_kg || (packages.length === 1 ? order.weight_kg : null),
        dimensions: pkg.dimensions || order.dimensions,
        category: pkg.category || order.category,
        special_instructions: pkg.special_instructions || order.special_instructions,
        description: pkg.description || order.description,
        // A multi-stop order's stops keep their own type and zone
        order_type: pkg.order_type || order.order_type,
        zone_name: zoneNames[pkg.zone_id] || order.zone_name,
      }));
      await generateShippingLabelPDF(res, { orders: labelItems, tenant, template });
    } else {
      await generateShippingLabelPDF(res, { orders: [order], tenant, template });
    }
  } catch (err) {
    console.error('[Label] Single label error:', err);
    if (!res.headersSent) res.status(500).json({ success: false, message: 'Failed to generate shipping label' });
  }
});

// POST /api/orders/labels — batch: generate multi-page shipping label PDF (per package)
router.post('/labels', async (req, res) => {
  try {
    const { order_ids } = req.body;
    if (!order_ids || !Array.isArray(order_ids) || order_ids.length === 0) {
      return res.status(400).json({ success: false, message: 'order_ids array required' });
    }
    if (order_ids.length > 200) {
      return res.status(400).json({ success: false, message: 'Maximum 200 labels per batch' });
    }
    // Label formats (Nov 13 2026): 4x6, 4x4, A6, A5, A4 sheets; none = the company's label template, as before
    const fmt = labelFormatFromRequest(req); if (!fmt.ok) return res.status(400).json({ success: false, code: 'BAD_LABEL_FORMAT', message: fmt.message, formats: FORMAT_KEYS });

    const placeholders = order_ids.map(() => '?').join(',');
    const orders = await query(
      `SELECT o.*, z.name as zone_name, c.full_name as client_name
       FROM orders o
       LEFT JOIN zones z ON o.zone_id = z.id
       LEFT JOIN clients c ON o.client_id = c.id
       WHERE o.id IN (${placeholders}) AND o.tenant_id = ?
       ORDER BY FIELD(o.id, ${placeholders})`,
      [...order_ids, req.tenantId, ...order_ids]
    );

    if (orders.length === 0) {
      return res.status(404).json({ success: false, message: 'No orders found' });
    }

    // Get item counts for all orders
    const idList = orders.map(o => o.id);
    const countPlaceholders = idList.map(() => '?').join(',');
    const itemCounts = await query(
      `SELECT order_id, COUNT(*) as cnt FROM order_items WHERE order_id IN (${countPlaceholders}) GROUP BY order_id`,
      idList
    );
    const countMap = Object.fromEntries(itemCounts.map(c => [c.order_id, c.cnt]));

    // Fetch all packages for these orders
    let allPackages = [];
    try {
      allPackages = await query(
        `SELECT * FROM packages WHERE order_id IN (${countPlaceholders}) AND tenant_id = ? ORDER BY order_id, sequence ASC`,
        [...idList, req.tenantId]
      );
    } catch (_) {}
    const pkgMap = {};
    for (const pkg of allPackages) {
      if (!pkgMap[pkg.order_id]) pkgMap[pkg.order_id] = [];
      pkgMap[pkg.order_id].push(pkg);
    }
    const zoneNames = await packageZoneNames(req.tenantId, allPackages);

    // Build label items: one per package (or one per order if no packages)
    const labelItems = [];
    for (const order of orders) {
      order.item_count = countMap[order.id] || 0;
      const pkgs = pkgMap[order.id];
      if (pkgs && pkgs.length > 0) {
        for (const pkg of pkgs) {
          labelItems.push({
            ...order,
            _package_barcode: pkg.barcode,
            _package_sequence: pkg.sequence,
            _total_packages: pkgs.length,
            recipient_name: pkg.recipient_name || order.recipient_name,
            recipient_phone: pkg.recipient_phone || order.recipient_phone,
            recipient_address: pkg.address || order.recipient_address,
            recipient_area: pkg.area || order.recipient_area,
            recipient_emirate: pkg.emirate || order.recipient_emirate,
            payment_method: pkg.payment_method || order.payment_method,
            cod_amount: pkg.cod_amount ?? order.cod_amount,
            discount: pkg.discount ?? order.discount,
            // A box with no weight of its own shows the order's weight only when it is the order's one box
            weight_kg: pkg.weight_kg || (pkgs.length === 1 ? order.weight_kg : null),
            dimensions: pkg.dimensions || order.dimensions,
            category: pkg.category || order.category,
            special_instructions: pkg.special_instructions || order.special_instructions,
            description: pkg.description || order.description,
            order_type: pkg.order_type || order.order_type,
            zone_name: zoneNames[pkg.zone_id] || order.zone_name,
          });
        }
      } else {
        labelItems.push(order);
      }
    }

    const [tenant] = await query('SELECT * FROM tenants WHERE id = ?', [req.tenantId]);
    const template = await getLabelTemplate(req.tenantId);

    await generateShippingLabelPDF(res, { orders: labelItems, tenant, template, format: fmt.format });
  } catch (err) {
    console.error('[Label] Batch label error:', err);
    if (!res.headersSent) res.status(500).json({ success: false, message: 'Failed to generate shipping labels' });
  }
});

// GET /api/orders/:id/barcode — generate barcode SVG for the order
router.get('/:id/barcode', staffReads, async (req, res) => {
  try {
    const [order] = await query(
      'SELECT id, order_number, tracking_token FROM orders WHERE id = ? AND tenant_id = ?',
      [req.params.id, req.tenantId]
    );
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

    // Generate a simple visual barcode SVG (Code-like pattern from tracking token bytes)
    const text = order.tracking_token || order.order_number;
    const barWidth = 2;
    const barCount = text.length * 8;
    const width = barCount * barWidth + 20;
    const height = 80;

    let bars = '';
    let x = 10;
    for (let i = 0; i < text.length; i++) {
      const byte = text.charCodeAt(i);
      for (let bit = 7; bit >= 0; bit--) {
        const fill = (byte >> bit) & 1 ? '#000' : '#fff';
        bars += `<rect x="${x}" y="5" width="${barWidth}" height="60" fill="${fill}"/>`;
        x += barWidth;
      }
    }

    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  <rect width="${width}" height="${height}" fill="#fff"/>
  ${bars}
  <text x="${width / 2}" y="${height - 6}" font-family="monospace" font-size="10" text-anchor="middle" fill="#000">${text}</text>
</svg>`;

    res.set('Content-Type', 'image/svg+xml');
    res.send(svg);
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to generate barcode' });
  }
});

// One order's driver: PATCH /:id/assign-driver and POST /bulk-assign. ctx = { tenantId, user }.
// Returns { status, body } for the route to send (throws only on an unexpected error).
// Exported for the Traseallo MCP staff tools (src/mcp/tools-staff-act.js)
export async function assignOrderDriver(ctx, orderId, body) {
  const { driver_id } = body;
  if (!driver_id) return reply(400, { success: false, message: 'driver_id required' });
  // Waiting for an OK over the merchant's credit limit (release 1.8d-b2, D133): no driver gets it
  try { await assertNotHeld(ctx.tenantId, parseInt(orderId, 10) || 0); } catch (e) { if (e instanceof CreditError) return reply(e.status, { success: false, code: e.code, message: e.message }); throw e; }
  // The day of the delivery (run sheets): the one chosen, else today where the company is
  let day = null;
  if (orderStepsReady()) {
    const plan = await planDay(ctx.tenantId, body.delivery_date);
    if (plan.error) return reply(400, { success: false, code: 'BAD_DATE', message: plan.error });
    day = plan.day;
  }

  const [order] = await query(
    'SELECT id, status, zone_id, awb_number, driver_id, pickup_status, pickup_driver_id, pickup_driver_explicit FROM orders WHERE id = ? AND tenant_id = ?',
    [orderId, ctx.tenantId]
  );
  if (!order) return reply(404, { success: false, message: 'Order not found' });
  // A finished order gets no driver (it kept the status and took the driver); a failed one goes
  // back to the queue (Confirmed) first
  if (['delivered', 'failed', 'returned', 'cancelled'].includes(order.status)) {
    return reply(400, {
      success: false, code: 'ORDER_CLOSED', order_status: order.status,
      message: order.status === 'failed'
        ? 'Put the failed order back in the queue (Confirmed) before assigning a driver'
        : `A ${statusLabel(order.status)} order can't get a driver`,
    });
  }

  const [driver] = await query(
    'SELECT id, full_name, zone_id FROM drivers WHERE id = ? AND tenant_id = ?',
    [driver_id, ctx.tenantId]
  );
  if (!driver) return reply(404, { success: false, message: 'Driver not found' });
  // The driving licence has ended (release 1.9c-b, D43; lib/driver-licence.js): no new orders until a new licence is added
  // (the driver who already has the order keeps it, for a new day)
  if (Number(order.driver_id) !== Number(driver.id)) {
    try { await assertLicenceOk(ctx.tenantId, driver); } catch (e) { if (e instanceof LicenceError) return reply(e.status, e.body()); throw e; }
  }

  // (the pickup driver is no longer copied from the delivery driver: an explicit pickup driver is
  // set in Dispatch › Pickups, and either driver collects an order without one)
  // Pending / Confirmed → Assigned; collected (Picked up, In transit) → Delivery assigned; else it keeps its step
  const newStatus = statusOnDeliveryAssign(order.status);
  await execute(
    `UPDATE orders SET driver_id = ?, status = ?${day ? ', delivery_date = ?' : ''} WHERE id = ? AND tenant_id = ?`,
    [driver_id, newStatus, ...(day ? [day] : []), orderId, ctx.tenantId]
  );
  await afterDeliveryDriverChange({ tenantId: ctx.tenantId, orderId, oldDriverId: order.driver_id, newDriverId: driver.id });
  // Still waiting for another driver's pickup: this driver hears about it when it's picked up
  const waitsForPickup = isSplitOpen({ ...order, driver_id: driver.id });
  // An order already collected has no accept step: the driver is busy with it now
  if (['picked_up', 'in_transit', 'delivery_assigned', 'out_for_delivery'].includes(order.status)) {
    await execute("UPDATE drivers SET status = 'busy' WHERE id = ? AND status = 'available'", [driver.id]);
  }

  // NOTE: Driver stays in current status until they explicitly accept.
  // Status changes to 'busy' in POST /api/driver-app/orders/:id/accept

  // Packages follow the order to Assigned, as they do from Dispatch
  if (['pending', 'confirmed'].includes(order.status)) {
    await cascadeOrderPackages(order.id, ctx.tenantId, 'assigned', { changedBy: ctx.user.id });
  }

  // Track assignment in order_assignments table (for assigned_at timestamp)
  await execute('UPDATE order_assignments SET is_current = FALSE WHERE order_id = ?', [orderId]);
  await execute(
    'INSERT INTO order_assignments (order_id, driver_id, assigned_by, assigned_at, is_current) VALUES (?, ?, ?, NOW(), TRUE)',
    [orderId, driver_id, ctx.user.id]
  );

  await execute(
    'INSERT INTO order_status_logs (order_id, status, changed_by, note) VALUES (?, ?, ?, ?)',
    [orderId, newStatus, ctx.user.id, `Assigned to driver: ${driver.full_name}${day ? ` (${day})` : ''}${await zoneOverrideNote(ctx.tenantId, order, driver)}`]
  );

  // ✨ AUTO-GENERATE INVOICE WHEN THE ORDER GETS ITS DRIVER ✨ (from Confirmed too: an order
  // confirmed by a path that doesn't bill, then assigned here, was never invoiced)
  if (['pending', 'confirmed'].includes(order.status)) {
    try {
      const invoice = await createInvoiceFromOrder(orderId, ctx.tenantId, ctx.user.id);
      if (invoice) {
        console.log(`✅ Invoice ${invoice.invoice_number} auto-created for order ${order.id}`);
      }
    } catch (invoiceErr) {
      console.error('⚠️ Failed to auto-create invoice:', invoiceErr.message);
      // Don't fail the assignment if invoice creation fails
    }

    // ✨ MODULE B: AUTO-ASSIGN AWB NUMBER (only if not already assigned) ✨
    try {
      if (!order.awb_number) {
        const awbNumber = await generateAWB(ctx.tenantId);
        await execute('UPDATE orders SET awb_number = ? WHERE id = ? AND tenant_id = ?', [awbNumber, orderId, ctx.tenantId]);
        console.log(`✅ AWB ${awbNumber} assigned to order ${order.id}`);
      }
    } catch (awbErr) {
      console.error('⚠️ Failed to auto-assign AWB:', awbErr.message);
    }
  }

  // Notify driver via push notification (FCM + Web Push) + email + SMS to recipient
  notifyDriverAssigned({ order, driver, tenantId: ctx.tenantId, notifyDriver: !waitsForPickup })
    .catch(e => console.error('[assign-driver] notify error:', e.message));
  dispatchOrderWebhooks({
    tenantId: ctx.tenantId, orderId: order.id,
    status: newStatus !== order.status ? newStatus : undefined,
    driverAssigned: order.driver_id !== driver.id,
  });

  return reply(200, {
    success: true, message: `Order assigned to ${driver.full_name}`, driver_id, status: newStatus,
    ...(day ? { delivery_date: day } : {}),
    ...(waitsForPickup ? { waits_for_pickup: true } : {}),
  });
}

// PATCH /api/orders/:id/assign-driver — assign a driver to an order (staff)
router.patch('/:id/assign-driver', requireRole('admin', 'dispatcher'), async (req, res) => {
  try {
    const r = await assignOrderDriver({ tenantId: req.tenantId, user: req.user }, req.params.id, req.body || {});
    return res.status(r.status).json(r.body);
  } catch (err) {
    console.error('[assign-driver]', err.message, err.stack?.split('\n')[1]);
    return res.status(500).json({ success: false, message: 'Failed to assign driver' });
  }
});

/* ── Bulk actions on selected orders (Orders page, Dispatch) ──
   Each order goes through the same change as on its own (transition checks, invoices, packages,
   notifications, webhooks), one after another; the answer says what happened to each. */
const BULK_MAX = 200;
function bulkIds(body) {
  const ids = [...new Set((Array.isArray(body?.ids) ? body.ids : []).map(n => parseInt(n, 10)).filter(n => n > 0))];
  if (!ids.length) throw reply(400, { success: false, code: 'NO_ORDERS', message: 'Select at least one order' });
  if (ids.length > BULK_MAX) throw reply(400, { success: false, code: 'TOO_MANY', max: BULK_MAX, message: `At most ${BULK_MAX} orders at a time` });
  return ids;
}
async function runBulk(req, ids, action) {
  const ctx = { tenantId: req.tenantId, user: req.user };
  const found = await query(`SELECT id, order_number FROM orders WHERE tenant_id = ? AND id IN (${ids.map(() => '?').join(',')})`, [req.tenantId, ...ids]);
  const numberOf = new Map(found.map(o => [o.id, o.order_number]));
  const results = [];
  for (const id of ids) {
    let r;
    try {
      r = numberOf.has(id) ? await action(ctx, id) : reply(404, { success: false, message: 'Order not found' });
    } catch (e) {
      console.error(`[bulk] order ${id}:`, e.message);
      r = reply(500, { success: false, message: 'Something went wrong with this order' });
    }
    results.push({
      id, order_number: numberOf.get(id) || null, ok: r.status === 200 && r.body?.success !== false,
      code: r.body?.code || null, message: r.status === 200 ? null : (r.body?.message || null),
      from: r.body?.from || r.body?.order_status || null, // the order's status, for the skip reason
      // A status move refused: the step to take first ("Next step is Out for Delivery") and what it can move to now
      ...(r.body?.code === 'INVALID_TRANSITION' ? { next: r.body.next || null, allowed: r.body.allowed || [] } : {}),
      // A refusal's details (a delivered order's correction names its closing or Zoho Books journal, Nov 23 2026)
      ...(r.status !== 200 && r.body?.data && typeof r.body.data === 'object' ? { data: r.body.data } : {}),
    });
  }
  const updated = results.filter(x => x.ok).length;
  return { success: true, updated, skipped: results.length - updated, results };
}
const bulkFail = (res, err, label) => {
  if (err?.status && err?.body) return res.status(err.status).json(err.body);
  console.error(`[${label}]`, err);
  return res.status(500).json({ success: false, message: 'Bulk update failed' });
};

// POST /api/orders/bulk-status — { ids, status, failure_reason?, note?, warehouse_id? }
// POST /api/orders/:id/one-more-try: an admin allows one more try for an order to return (release 1.8d-c, D138; audited)
router.post('/:id/one-more-try', requireRole('admin'), async (req, res) => {
  try {
    const [o] = await query('SELECT id FROM orders WHERE id = ? AND tenant_id = ?', [parseInt(req.params.id, 10) || 0, req.tenantId]);
    if (!o) return res.status(404).json({ success: false, code: 'NOT_FOUND', message: 'Order not found' });
    return res.json({ success: true, data: await allowOneMore({ tenantId: req.tenantId, orderId: o.id, userId: req.user?.id }) });
  } catch (err) {
    if (err instanceof TriesError) return res.status(err.status).json({ success: false, code: err.code, message: err.message });
    console.error('[Orders] one more try:', err);
    return res.status(500).json({ success: false, message: 'Something went wrong. Please try again.' });
  }
});

// POST /api/orders/:id/hold-ok: OK an order waiting over the merchant's credit limit (release 1.8d-b2, D134; dispatchers and admins)
router.post('/:id/hold-ok', requireRole('admin', 'dispatcher'), async (req, res) => {
  try {
    const [o] = await query('SELECT id FROM orders WHERE id = ? AND tenant_id = ?', [parseInt(req.params.id, 10) || 0, req.tenantId]);
    if (!o) return res.status(404).json({ success: false, code: 'NOT_FOUND', message: 'Order not found' });
    return res.json({ success: true, data: await okHold({ tenantId: req.tenantId, orderId: o.id, userId: req.user?.id }) });
  } catch (err) {
    if (err instanceof CreditError) return res.status(err.status).json({ success: false, code: err.code, message: err.message });
    console.error('[Orders] hold ok:', err);
    return res.status(500).json({ success: false, message: 'Something went wrong. Please try again.' });
  }
});

// POST /api/orders/close { ids: [order ids] } — Closed after Delivered (Velora, Nov 19 2026; lib/order-close.js): delivered or
// returned orders are closed; with the company's "Finance waits for Closed" on, each gets its invoice now
router.post('/close', requireRole('admin', 'dispatcher'), async (req, res) => {
  try {
    const out = await closeOrders(req.tenantId, req.body?.ids, { userId: req.user?.id || null, makeInvoice: createInvoiceFromOrder });
    if (out.closed.length) {
      await logAudit({ tenantId: req.tenantId, userId: req.user?.id, action: 'order.closed', entityType: 'order', entityId: out.closed[0],
        newValue: { orders: out.closed, invoices: out.invoiced.map(i => i.invoice_number) } }).catch(() => {});
    }
    return res.json({ success: true, data: out });
  } catch (err) {
    if (err instanceof CloseError) return res.status(err.status).json({ success: false, code: err.code, message: err.message });
    console.error('[Orders] close:', err.message);
    return res.status(500).json({ success: false, message: 'Couldn’t close the orders' });
  }
});

router.post('/bulk-status', requireRole('admin', 'dispatcher'), async (req, res) => {
  try {
    const ids = bulkIds(req.body);
    const { status, failure_reason, note, warehouse_id } = req.body;
    // Assigned needs a driver: that is bulk-assign
    if (status === 'assigned') return res.status(400).json({ success: false, code: 'USE_BULK_ASSIGN', message: 'Assign a driver to move orders to Assigned' });
    const out = await runBulk(req, ids, (ctx, id) => changeOrderStatus(ctx, id, { status, failure_reason, note, warehouse_id }));
    return res.json(out);
  } catch (err) { return bulkFail(res, err, 'bulk-status'); }
});

// POST /api/orders/bulk-assign — { ids, driver_id, delivery_date? }
router.post('/bulk-assign', requireRole('admin', 'dispatcher'), async (req, res) => {
  try {
    const ids = bulkIds(req.body);
    const driverId = parseInt(req.body?.driver_id, 10);
    const [driver] = driverId ? await query('SELECT id, full_name FROM drivers WHERE id = ? AND tenant_id = ?', [driverId, req.tenantId]) : [];
    if (!driver) return res.status(404).json({ success: false, code: 'DRIVER_NOT_FOUND', message: 'Driver not found' });
    // The driving licence has ended (release 1.9c-b, D43; lib/driver-licence.js): no new orders until a new licence is added
    try { await assertLicenceOk(req.tenantId, driver); } catch (e) { if (e instanceof LicenceError) return res.status(e.status).json(e.body()); throw e; }
    const plan = await planDay(req.tenantId, req.body?.delivery_date);
    if (plan.error) return res.status(400).json({ success: false, code: 'BAD_DATE', message: plan.error });
    const out = await runBulk(req, ids, (ctx, id) => assignOrderDriver(ctx, id, { driver_id: driverId, delivery_date: plan.day }));
    return res.json(out);
  } catch (err) { return bulkFail(res, err, 'bulk-assign'); }
});

/* ── A delivered order corrected by an admin (owner, Nov 23 2026: change its driver, or take it back to an earlier step);
   lib/delivered-change.js moves or undoes the money and says why it can't when the money has moved on ── */
const deliveredReply = async (fn) => {
  try { return reply(200, { success: true, data: await fn() }); } catch (e) {
    if (e instanceof DeliveredChangeError) return reply(e.status, { success: false, code: e.code, message: e.message, ...(e.data ? { data: e.data } : {}) });
    throw e;
  }
};
const moveDeliveredDriver = (ctx, id, body) => deliveredReply(() => changeDeliveredDriver({ tenantId: ctx.tenantId, orderId: parseInt(id, 10) || 0,
  driverId: body.driver_id, reason: body.reason, userId: ctx.user?.id || null }));
const backFromDelivered = async (ctx, id, body) => {
  const r = await deliveredReply(() => undoDelivery({ tenantId: ctx.tenantId, orderId: parseInt(id, 10) || 0, status: body.status, reason: body.reason, userId: ctx.user?.id || null }));
  // The merchant's systems hear the status (the customer gets no message for a correction)
  if (r.status === 200) dispatchOrderWebhooks({ tenantId: ctx.tenantId, orderId: parseInt(id, 10), status: body.status });
  return r;
};
const deliveredFail = (res, err, label) => {
  console.error(`[${label}]`, err?.message || err);
  return res.status(500).json({ success: false, message: 'Something went wrong. Please try again.' });
};
// GET /api/orders/:id/after-delivery: the cash and pay tied to a delivered order's driver, and what blocks each correction
router.get('/:id/after-delivery', requireRole('admin'), async (req, res) => {
  try {
    const data = await afterDeliveryView(req.tenantId, parseInt(req.params.id, 10) || 0);
    if (!data) return res.status(404).json({ success: false, code: 'NOT_FOUND', message: 'Order not found' });
    return res.json({ success: true, data });
  } catch (err) { return deliveredFail(res, err, 'after-delivery'); }
});
// POST /api/orders/:id/delivered-driver { driver_id, reason }
router.post('/:id/delivered-driver', requireRole('admin'), async (req, res) => {
  try {
    const r = await moveDeliveredDriver({ tenantId: req.tenantId, user: req.user }, req.params.id, req.body || {});
    return res.status(r.status).json(r.body);
  } catch (err) { return deliveredFail(res, err, 'delivered-driver'); }
});
// POST /api/orders/:id/undo-delivery { status: out_for_delivery | picked_up, reason }
router.post('/:id/undo-delivery', requireRole('admin'), async (req, res) => {
  try {
    const r = await backFromDelivered({ tenantId: req.tenantId, user: req.user }, req.params.id, req.body || {});
    return res.status(r.status).json(r.body);
  } catch (err) { return deliveredFail(res, err, 'undo-delivery'); }
});
// POST /api/orders/bulk-delivered-driver { ids, driver_id, reason } and /bulk-undo-delivery { ids, status, reason }: one by one
router.post('/bulk-delivered-driver', requireRole('admin'), async (req, res) => {
  try {
    const ids = bulkIds(req.body);
    const driverId = parseInt(req.body?.driver_id, 10);
    const [driver] = driverId ? await query('SELECT id FROM drivers WHERE id = ? AND tenant_id = ?', [driverId, req.tenantId]) : [];
    if (!driver) return res.status(404).json({ success: false, code: 'DRIVER_NOT_FOUND', message: 'Driver not found' });
    if (String(req.body?.reason ?? '').trim().length < 3) return res.status(400).json({ success: false, code: 'REASON_REQUIRED', message: 'Write why, for the timeline' });
    return res.json(await runBulk(req, ids, (ctx, id) => moveDeliveredDriver(ctx, id, req.body)));
  } catch (err) { return bulkFail(res, err, 'bulk-delivered-driver'); }
});
router.post('/bulk-undo-delivery', requireRole('admin'), async (req, res) => {
  try {
    const ids = bulkIds(req.body);
    if (!['out_for_delivery', 'picked_up'].includes(req.body?.status)) return res.status(400).json({ success: false, code: 'BAD_STEP', message: 'Choose Out for delivery or Picked up' });
    if (String(req.body?.reason ?? '').trim().length < 3) return res.status(400).json({ success: false, code: 'REASON_REQUIRED', message: 'Write why, for the timeline' });
    return res.json(await runBulk(req, ids, (ctx, id) => backFromDelivered(ctx, id, req.body)));
  } catch (err) { return bulkFail(res, err, 'bulk-undo-delivery'); }
});

// POST /api/orders/bulk-pickup-assign — { ids, driver_id, pickup_date? } (driver_id null clears the pickup driver)
router.post('/bulk-pickup-assign', requireRole('admin', 'dispatcher'), async (req, res) => {
  try {
    const ids = bulkIds(req.body);
    const raw = req.body?.driver_id;
    const driverId = raw === null || raw === '' ? null : parseInt(raw, 10);
    if (raw === undefined || (driverId !== null && !(driverId > 0))) {
      return res.status(400).json({ success: false, code: 'DRIVER_REQUIRED', message: 'Choose a pickup driver (or none)' });
    }
    if (driverId) {
      const [driver] = await query('SELECT id, full_name FROM drivers WHERE id = ? AND tenant_id = ?', [driverId, req.tenantId]);
      if (!driver) return res.status(404).json({ success: false, code: 'DRIVER_NOT_FOUND', message: 'Driver not found' });
      try { await assertLicenceOk(req.tenantId, driver); } catch (e) { if (e instanceof LicenceError) return res.status(e.status).json(e.body()); throw e; }
    }
    const plan = await planDay(req.tenantId, req.body?.pickup_date);
    if (plan.error) return res.status(400).json({ success: false, code: 'BAD_DATE', message: plan.error });
    const out = await runBulk(req, ids, (ctx, id) => assignPickupDriver({ tenantId: ctx.tenantId, orderId: id, driverId, userId: ctx.user.id, pickupDate: plan.day }));
    return res.json(out);
  } catch (err) { return bulkFail(res, err, 'bulk-pickup-assign'); }
});

// PUT /api/orders/:id
router.put('/:id', requireRole('admin', 'dispatcher'), async (req, res) => {
  try {
    // The drop off before the edit too: the packages that went to it follow a new one (lib/dropoff-follow.js)
    const [existing] = await query(`SELECT id, client_id, ${DROP_FIELDS.join(', ')} FROM orders WHERE id = ? AND tenant_id = ?`, [req.params.id, req.tenantId]);
    if (!existing) return res.status(404).json({ success: false, message: 'Order not found' });
    // A delivered order's money before the edit: its fee invoice, cash and statement follow a change (lib/delivered-edit.js)
    const delivered = await deliveredSnapshot(req.tenantId, req.params.id);

    const {
      zone_id, order_type, category,
      sender_name, sender_phone, sender_address, sender_lat, sender_lng,
      recipient_name, recipient_phone, recipient_email,
      recipient_address, recipient_area, recipient_emirate, recipient_lat, recipient_lng,
      weight_kg, dimensions, description, special_instructions, payment_method,
      cod_amount, delivery_fee, discount, scheduled_at, notes, pickup_notes,
    } = req.body;

    if (!recipient_name || !recipient_phone || !recipient_address) {
      return res.status(400).json({ success: false, message: 'Recipient name, phone and address required' });
    }
    // The drop off pin (Edit order has the map since Nov 23 2026): both or neither, each a real map point
    const pinIn = (v) => v !== undefined && v !== null && v !== '';
    if (pinIn(recipient_lat) || pinIn(recipient_lng)) {
      const la = Number(recipient_lat), ln = Number(recipient_lng);
      if (!pinIn(recipient_lat) || !pinIn(recipient_lng) || !Number.isFinite(la) || !Number.isFinite(ln) || Math.abs(la) > 90 || Math.abs(ln) > 180) {
        return res.status(400).json({ success: false, code: 'BAD_PIN', field: 'recipient_lat', message: 'The drop off pin is not a valid map point' });
      }
    }
    // Checked when the number changes (an older order with a short number can still be edited)
    if (String(recipient_phone).trim() !== String(existing.recipient_phone || '').trim()) {
      const phoneErr = phoneProblem(recipient_phone);
      if (phoneErr) return res.status(400).json({ success: false, code: 'PHONE_INVALID', field: 'recipient_phone', message: `Recipient phone: ${phoneErr}` });
    }

    // Pickup notes only when sent ('' or null clears them): the pickup flow writes them too, and an
    // edit from a dashboard or client that doesn't send them must leave them as they are
    const pickupNotesSent = pickup_notes !== undefined;
    // The reference number and the second phone, also only when sent (release 1.3)
    const refSent = req.body.reference_id !== undefined;
    const altSent = req.body.recipient_phone_alt !== undefined;
    const altPhone = altSent ? String(req.body.recipient_phone_alt ?? '').trim().slice(0, 50) : '';
    if (altPhone) {
      const altErr = phoneProblem(altPhone);
      if (altErr) return res.status(400).json({ success: false, code: 'PHONE_INVALID', field: 'recipient_phone_alt', message: `Second phone: ${altErr}` });
    }
    // The customer's language (release T), only when sent: '' or null goes back to the company's default
    const langSent = req.body.recipient_language !== undefined;
    const langEdit = langSent ? String(req.body.recipient_language ?? '').trim() : '';
    if (langEdit && !toMetaLang(langEdit)) return res.status(400).json({ success: false, code: 'BAD_LANGUAGE', field: 'recipient_language', message: 'Unknown customer language' });

    // Pickup place only when sent: a place sends the order from there (its address and pin, no
    // repricing), '' or null clears it and keeps the sender fields sent, left out it stays as it is
    const pickupIn = req.body.pickup_warehouse_id;
    if (pickupIn !== undefined) await ensureWarehouseSchema(); // the column may be added only now
    const pickupSent = pickupIn !== undefined && pickupColumnsReady();
    let pickup = null;
    if (pickupIn != null && pickupIn !== '') {
      const p = await pickupFrom(req.tenantId, pickupIn, existing.client_id);
      if (p.error) return res.status(400).json(p.error);
      pickup = p.place;
    }
    const sender = { name: sender_name || null, phone: sender_phone || null, address: sender_address || null, lat: sender_lat || null, lng: sender_lng || null };
    if (pickup) {
      const [tenant] = await query('SELECT name, phone, country FROM tenants WHERE id = ?', [req.tenantId]);
      const from = placeSender(tenant, pickup);
      Object.assign(sender, { name: sender.name || tenant?.name || null, phone: sender.phone || from.sender_phone_fallback,
        address: from.sender_address, lat: from.sender_lat, lng: from.sender_lng });
    }

    // Validate ENUM fields (same whitelist as POST)
    const VALID_ORDER_TYPES = ['standard', 'express', 'same_day', 'scheduled', 'return'];
    const VALID_CATEGORIES  = ['parcel', 'document', 'food', 'grocery', 'medicine', 'electronics', 'fragile', 'other'];
    const VALID_PAY_METHODS = ORDER_PAY_METHODS;

    let   _order_type = (!order_type || !VALID_ORDER_TYPES.includes(order_type)) ? 'standard' : order_type;
    const _category   = (!category   || !VALID_CATEGORIES.includes(category))    ? 'parcel'   : category;
    const _payment_method = (!payment_method || !VALID_PAY_METHODS.includes(payment_method)) ? 'cod' : payment_method;
    const _recipient_emirate = recipient_emirate ? String(recipient_emirate).slice(0, 100) : null;

    // Coerce numeric fields (same as POST)
    let   _cod_amount   = cod_amount   === '' || cod_amount   == null ? 0    : parseFloat(cod_amount)   || 0;
    // Who pays the delivery fee (docs/fee-payer-2026-11): on a merchant order where the customer pays it, the cash is the
    // goods price plus the fee and VAT, so an edit works on the goods price (item_price, or the cash sent when it changed)
    const payerNow = await feePayerOf(req.tenantId, req.params.id);
    const merchantOrder = !!(payerNow && payerNow.sender_type !== 'person'); // a merchant's order, or one with no merchant
    const payerWanted = merchantOrder ? (isPayer(req.body.fee_payer) ? req.body.fee_payer : payerNow.fee_payer === 'receiver' ? 'receiver' : 'sender') : null;
    // The staff screens send the total the customer pays (cod_is_total, docs/cash-total-2026-11-21): it is kept as sent
    // and the goods are worked out from it once the fee and VAT are known (setOrderFeePayer with total)
    const cashIsTotal = merchantOrder && isCashTotal(req.body.cod_is_total);
    if (merchantOrder && payerNow.fee_payer === 'receiver' && !cashIsTotal) {
      const goods = goodsFromEdit(payerNow, req.body);
      if (goods != null) _cod_amount = goods;
    }
    const _delivery_fee = delivery_fee === '' || delivery_fee == null ? 0    : parseFloat(delivery_fee) || 0;
    const _discount     = discount     === '' || discount     == null ? 0    : parseFloat(discount)     || 0;
    const _weight_kg    = weight_kg    === '' || weight_kg    == null ? null : parseFloat(weight_kg)    || null;

    if (_weight_kg !== null && _weight_kg > 99999) {
      return res.status(400).json({ success: false, message: 'Weight must be less than 100,000 kg' });
    }
    if (_cod_amount > 99999999)   return res.status(400).json({ success: false, message: 'COD amount is too large' });
    if (_delivery_fee > 99999999) return res.status(400).json({ success: false, message: 'Delivery fee is too large' });
    if (_discount > 99999999)     return res.status(400).json({ success: false, message: 'Discount is too large' });
    if (_discount > _delivery_fee + 0.004) return res.status(400).json(discountAboveFee(_discount, _delivery_fee));

    // ── Packages sent with the edit: checked before anything is written (as in POST). A package sent
    // without a type keeps its stored one; the order is listed under its most urgent stop's type. ──
    const { packages: editPackages } = req.body;
    const pkgPrep = await preparePackages(req.tenantId, Array.isArray(editPackages) ? editPackages : []);
    if (pkgPrep.error) return res.status(400).json({ success: false, message: pkgPrep.error });
    // Settings › Delivery limits, for an edit that raises the COD or weight past them (an order
    // accepted before the limit was set can still have its address or notes corrected)
    const overLimit = await orderLimitError(req.tenantId, {
      payment_method: _payment_method, cod_amount: _cod_amount, weight_kg: _weight_kg,
      recipient_name, recipient_phone, recipient_address,
    }, (Array.isArray(editPackages) ? editPackages : []).map((p, i) => ({ ...p, stop_seq: pkgPrep.meta[i]?.stop_seq })));
    if (overLimit) {
      const [was] = await query(
        `SELECT o.cod_amount, o.weight_kg, (SELECT MAX(p.weight_kg) FROM packages p WHERE p.order_id = o.id) AS max_pkg_weight
         FROM orders o WHERE o.id = ? AND o.tenant_id = ?`,
        [req.params.id, req.tenantId]
      );
      const before = overLimit.code === 'COD_LIMIT'
        ? parseFloat(was?.cod_amount) || 0
        : Math.max(parseFloat(was?.weight_kg) || 0, parseFloat(was?.max_pkg_weight) || 0);
      if (overLimit.value > before) return res.status(overLimit.status).json(limitResponse(overLimit));
    }
    const pkgMeta = pkgPrep.meta;
    const pkgTypes = pkgMeta.map(m => m.order_type || _order_type);
    if (pkgMeta.some(m => m.order_type)) _order_type = mostUrgentOrderType(pkgTypes, _order_type);

    const total_amount = _cod_amount + _delivery_fee - _discount;

    // ── Financial Engine: commission, VAT, net payout (#60 #61 #62) ──
    let finConfig;
    try { finConfig = await getFinancialConfig(req.tenantId); } catch { finConfig = { commissionPercent: 0, vatEnabled: false, vatRate: 0, vatNumber: '', applyVatOnDeliveryFee: true, applyVatOnCod: false }; }
    const fin = computeOrderFinancials({
      deliveryFee: _delivery_fee,
      discount: _discount,
      codAmount: _cod_amount,
      config: finConfig,
    });

    // A total that doesn't cover the fee and its VAT when the customer pays them (one drop off): nothing is written
    if (cashIsTotal && payerWanted === 'receiver' && _payment_method === 'cod') {
      let stopsN = 1;
      if (Array.isArray(editPackages) && editPackages.length) stopsN = new Set(pkgPrep.meta.map(m => m?.stop_seq || 1)).size;
      else {
        const [{ n } = { n: 1 }] = await query('SELECT COUNT(DISTINCT COALESCE(stop_seq, 1)) AS n FROM packages WHERE order_id = ? AND tenant_id = ?',
          [req.params.id, req.tenantId]);
        stopsN = Number(n) || 1;
      }
      const owed = stopsN > 1 ? null : totalShort({ total: _cod_amount, fee: _delivery_fee, discount: _discount, vat: fin.vatAmount });
      if (owed != null) {
        return res.status(400).json({ success: false, code: 'TOTAL_BELOW_FEE', owed,
          message: `The total is less than the delivery fee with its VAT (${owed.toFixed(2)})` });
      }
    }

    // A delivered order (owner, Nov 22 2026): who may change its money and until when (lib/delivered-edit.js)
    let deliveredIntended = null;
    if (delivered) {
      const feeNet = Math.max(0, _delivery_fee - _discount);
      const receiverNow = merchantOrder && payerWanted === 'receiver';
      deliveredIntended = {
        method: _payment_method, fee: _delivery_fee, discount: _discount, payer: receiverNow ? 'receiver' : 'sender',
        cash: _payment_method !== 'cod' ? 0
          : Math.round((receiverNow && !cashIsTotal ? _cod_amount + feeNet + (fin.vatAmount || 0) : _cod_amount) * 100) / 100,
      };
      const lock = await deliveredEditLock({ tenantId: req.tenantId, before: delivered, intended: deliveredIntended, role: req.user?.role });
      if (lock) return res.status(lock.status).json({ success: false, code: lock.code, message: lock.message, ...(lock.data ? { data: lock.data } : {}) });
    }

    // ── Zone: the one sent if it is this tenant's, else detected from the recipient pin ──
    let resolvedZoneId = await zoneResolver(req.tenantId)(zone_id, recipient_lat, recipient_lng);

    await execute(
      `UPDATE orders SET
        zone_id=?, order_type=?, category=?,
        sender_name=?, sender_phone=?, sender_address=?, sender_lat=?, sender_lng=?,
        recipient_name=?, recipient_phone=?, recipient_email=?,
        recipient_address=?, recipient_area=?, recipient_emirate=?, recipient_lat=?, recipient_lng=?,
        weight_kg=?, dimensions=?, description=?, special_instructions=?, payment_method=?,
        cod_amount=?, delivery_fee=?, discount=?, total_amount=?,
        commission_rate=?, commission_amount=?, vat_rate=?, vat_amount=?, platform_fee=?, net_payable=?,
        scheduled_at=?, notes=?${pickupNotesSent ? ', pickup_notes=?' : ''}${pickupSent ? ', pickup_warehouse_id=?' : ''}
       WHERE id = ? AND tenant_id = ?`,
      [resolvedZoneId, _order_type, _category,
       sender.name, sender.phone, sender.address, sender.lat, sender.lng,
       recipient_name, recipient_phone, recipient_email || null,
       recipient_address, recipient_area || null, _recipient_emirate, recipient_lat || null, recipient_lng || null,
       _weight_kg, dimensions || null, description || null, special_instructions || null, _payment_method,
       _cod_amount, _delivery_fee, _discount, fin.totalAmount,
       fin.commissionRate, fin.commissionAmount, fin.vatRate, fin.vatAmount, fin.platformFee, fin.netPayable,
       scheduled_at || null, notes || null, ...(pickupNotesSent ? [cleanPickupNotes(pickup_notes)] : []),
       ...(pickupSent ? [pickup ? pickup.id : null] : []),
       req.params.id, req.tenantId]
    );
    if ((refSent || altSent) && await ensureOrderSourceColumns()) {
      const sets = [], vals = [];
      if (refSent) { sets.push('reference_id = ?'); vals.push(String(req.body.reference_id ?? '').trim().slice(0, 100) || null); }
      if (altSent) { sets.push('recipient_phone_alt = ?'); vals.push(altPhone || null); }
      await execute(`UPDATE orders SET ${sets.join(', ')} WHERE id = ? AND tenant_id = ?`, [...vals, req.params.id, req.tenantId]);
    }
    if (langSent && await ensureWhatsAppSchema()) {
      await execute('UPDATE orders SET recipient_language = ? WHERE id = ? AND tenant_id = ?', [langEdit ? toMetaLang(langEdit) : null, req.params.id, req.tenantId]);
    }
    // A new drop off with no packages sent (Edit order): the packages that went to the old one follow it, with their stops
    if (!(Array.isArray(editPackages) && editPackages.length > 0)) {
      await followOrderDropOff({ tenantId: req.tenantId, orderId: req.params.id, before: existing,
        after: { recipient_name, recipient_phone, recipient_address, recipient_area: recipient_area || null, recipient_emirate: _recipient_emirate,
          recipient_lat: recipient_lat || null, recipient_lng: recipient_lng || null } });
    }
    // ── Update packages if provided (edit flow) ──
    if (Array.isArray(editPackages) && editPackages.length > 0) {
      await packagesSchemaReady; // the per-stop package columns
      try {
        const existingPkgs = await query(
          'SELECT id, barcode, tracking_number, sequence, recipient_name, recipient_phone, address FROM packages WHERE order_id = ? AND tenant_id = ? ORDER BY sequence ASC',
          [req.params.id, req.tenantId]
        );

        // A dashboard still running the bundle from before per-stop data sends no stop_seq or type: it
        // can't know each stop's fee, zone, type or number. Rows are updated by position, so a row
        // keeps its stored ones only while it still goes to the same drop-off; a row that now holds
        // another recipient gets none (the order's type, the sent zone, no stop number, fee 0).
        const legacyEdit = !editPackages.some(p => p.stop_seq != null || p.order_type);
        for (let i = 0; i < editPackages.length; i++) {
          const pkg = editPackages[i];
          if (i < existingPkgs.length) {
            const was = existingPkgs[i];
            const keepStop = legacyEdit && dropOffKey(was.recipient_name, was.recipient_phone, was.address)
              === dropOffKey(pkg.recipient_name || recipient_name, pkg.recipient_phone || recipient_phone, pkg.recipient_address || pkg.address || recipient_address);
            const stopSql = keepStop ? 'order_type=COALESCE(?, order_type)'
              : legacyEdit ? 'delivery_fee=0, order_type=?, zone_id=?, stop_seq=NULL'
              : 'delivery_fee=?, order_type=COALESCE(?, order_type), zone_id=?, stop_seq=?';
            const stopParams = keepStop ? [null]
              : legacyEdit ? [_order_type, pkgMeta[i].zone_id]
              : [pkgMeta[i].fee ?? 0, pkgMeta[i].order_type, pkgMeta[i].zone_id, pkgMeta[i].stop_seq];
            // Update existing package
            await execute(
              `UPDATE packages SET
                recipient_name=?, recipient_phone=?,
                address=?, area=?, emirate=?, lat=?, lng=?,
                weight_kg=?, dimensions=?, category=?,
                description=?, special_instructions=?,
                cod_amount=?, payment_method=?, discount=?,
                ${stopSql}
               WHERE id=?`,
              [
                pkg.recipient_name || recipient_name,
                pkg.recipient_phone || recipient_phone,
                pkg.recipient_address || pkg.address || recipient_address,
                pkg.recipient_area || pkg.area || null,
                pkg.recipient_emirate || pkg.emirate || 'Dubai',
                pkg.recipient_lat || pkg.lat || null,
                pkg.recipient_lng || pkg.lng || null,
                pkg.weight_kg ? parseFloat(pkg.weight_kg) : null,
                pkg.dimensions || null,
                pkg.category || _category,
                pkg.description || null,
                pkg.special_instructions || null,
                parseFloat(pkg.cod_amount) || 0,
                VALID_PAY_METHODS.includes(pkg.payment_method) ? pkg.payment_method : _payment_method,
                parseFloat(pkg.discount) || 0,
                ...stopParams,
                existingPkgs[i].id,
              ]
            );

            // Cascade update to order_stops linked to this package
            await execute(
              `UPDATE order_stops SET
                contact_name=?, contact_phone=?,
                address=?, area=?, emirate=?, lat=?, lng=?,
                cod_amount=?, special_instructions=?
               WHERE package_id=? AND order_id=?`,
              [
                pkg.recipient_name || recipient_name,
                pkg.recipient_phone || recipient_phone,
                pkg.recipient_address || pkg.address || recipient_address,
                pkg.recipient_area || pkg.area || null,
                pkg.recipient_emirate || pkg.emirate || 'Dubai',
                pkg.recipient_lat || pkg.lat || null,
                pkg.recipient_lng || pkg.lng || null,
                parseFloat(pkg.cod_amount) || 0,
                pkg.special_instructions || null,
                existingPkgs[i].id,
                req.params.id,
              ]
            );
          } else {
            // Insert new package (if more packages were added)
            const masterTracking = (await query('SELECT master_tracking FROM orders WHERE id=? AND tenant_id=?', [req.params.id, req.tenantId]))[0]?.master_tracking || `TRK-${req.params.id}`;
            const seq = i + 1;
            const pkgBarcode = `${masterTracking}-${seq}`;
            await execute(
              `INSERT INTO packages (
                tenant_id, order_id, barcode, tracking_number, sequence,
                recipient_name, recipient_phone,
                address, area, emirate, lat, lng,
                weight_kg, dimensions, category, description, special_instructions,
                cod_amount, delivery_fee, payment_method, discount,
                order_type, zone_id, stop_seq
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              [
                req.tenantId, req.params.id, pkgBarcode, pkgBarcode, seq,
                pkg.recipient_name || recipient_name,
                pkg.recipient_phone || recipient_phone,
                pkg.recipient_address || pkg.address || recipient_address,
                pkg.recipient_area || pkg.area || null,
                pkg.recipient_emirate || pkg.emirate || 'Dubai',
                pkg.recipient_lat || pkg.lat || null,
                pkg.recipient_lng || pkg.lng || null,
                pkg.weight_kg ? parseFloat(pkg.weight_kg) : null,
                pkg.dimensions || null,
                pkg.category || _category,
                pkg.description || null,
                pkg.special_instructions || null,
                parseFloat(pkg.cod_amount) || 0,
                pkgMeta[i].fee ?? 0,
                VALID_PAY_METHODS.includes(pkg.payment_method) ? pkg.payment_method : _payment_method,
                parseFloat(pkg.discount) || 0,
                pkgTypes[i], pkgMeta[i].zone_id, pkgMeta[i].stop_seq,
              ]
            );
          }
        }

        // Remove extra packages if fewer were submitted
        if (existingPkgs.length > editPackages.length) {
          for (let i = editPackages.length; i < existingPkgs.length; i++) {
            await execute('DELETE FROM order_stops WHERE package_id=? AND order_id=?', [existingPkgs[i].id, req.params.id]);
            await execute('DELETE FROM packages WHERE id=?', [existingPkgs[i].id]);
          }
        }

        // Update total_packages count
        await execute('UPDATE orders SET total_packages=? WHERE id=? AND tenant_id=?', [editPackages.length, req.params.id, req.tenantId]);
      } catch (pkgErr) {
        console.error('[Orders] Package update during edit error:', pkgErr.message);
        // Non-blocking: order update still succeeded
      }
    }

    // The cash follows who pays the fee, after the packages are written (they carry the cash too)
    if (merchantOrder && (payerWanted === 'receiver' || payerNow.fee_payer === 'receiver')) {
      try {
        const cash = _payment_method === 'cod' ? _cod_amount : 0;
        await setOrderFeePayer(req.tenantId, req.params.id, payerWanted, cashIsTotal ? { total: cash } : { goods: cash });
      }
      catch (err) { console.error('[Orders] fee payer on edit:', err.message); }
    }

    // A delivered order: its fee invoice, the cash recorded for the driver and the goods price follow (lib/delivered-edit.js)
    let moneyFollowed = null;
    if (delivered) {
      try {
        moneyFollowed = await followDeliveredEdit({ tenantId: req.tenantId, orderId: req.params.id, before: delivered, intended: deliveredIntended,
          cashIsTotal, userId: req.user?.id || null });
      } catch (err) {
        console.error('[Orders] delivered order money:', err.message);
        moneyFollowed = { failed: true };
      }
    }

    const [order] = await query('SELECT * FROM orders WHERE id = ? AND tenant_id = ?', [req.params.id, req.tenantId]);
    return res.json({ success: true, data: order, ...(moneyFollowed ? { money: moneyFollowed } : {}) });
  } catch (err) {
    console.error('[Orders] Update error:', err);
    let msg = 'Failed to update order';
    if (err.code === 'ER_WARN_DATA_OUT_OF_RANGE') {
      msg = 'One or more numeric values are out of range.';
    } else if (err.code === 'WARN_DATA_TRUNCATED') {
      msg = 'Invalid value for one or more fields. Please check order type, category, and payment method.';
    }
    return res.status(500).json({ success: false, message: msg });
  }
});

/* ── Order items management ─────────────────────────────────────── */

// GET /api/orders/:id/items — list items for an order
router.get('/:id/items', staffReads, async (req, res) => {
  try {
    const [order] = await query('SELECT id FROM orders WHERE id = ? AND tenant_id = ?', [req.params.id, req.tenantId]);
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });
    const items = await query('SELECT * FROM order_items WHERE order_id = ?', [req.params.id]);
    return res.json({ success: true, data: items });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch items' });
  }
});

// POST /api/orders/:id/items — add item to an order
router.post('/:id/items', requireRole('admin', 'dispatcher'), async (req, res) => {
  try {
    const [order] = await query('SELECT id FROM orders WHERE id = ? AND tenant_id = ?', [req.params.id, req.tenantId]);
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });
    const { name, quantity = 1, weight_kg, unit_price = 0, notes } = req.body;
    if (!name) return res.status(400).json({ success: false, message: 'Item name required' });
    const result = await execute(
      'INSERT INTO order_items (order_id, name, quantity, weight_kg, unit_price, notes) VALUES (?, ?, ?, ?, ?, ?)',
      [req.params.id, name, parseInt(quantity) || 1, weight_kg ? parseFloat(weight_kg) : null, parseFloat(unit_price) || 0, notes || null]
    );
    const [item] = await query('SELECT * FROM order_items WHERE id = ?', [result.insertId]);
    return res.status(201).json({ success: true, data: item });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to add item' });
  }
});

// PUT /api/orders/:id/items/:itemId — update an order item
router.put('/:id/items/:itemId', requireRole('admin', 'dispatcher'), async (req, res) => {
  try {
    const [order] = await query('SELECT id FROM orders WHERE id = ? AND tenant_id = ?', [req.params.id, req.tenantId]);
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });
    const { name, quantity, weight_kg, unit_price, notes } = req.body;
    await execute(
      'UPDATE order_items SET name=?, quantity=?, weight_kg=?, unit_price=?, notes=? WHERE id = ? AND order_id = ?',
      [name, parseInt(quantity) || 1, weight_kg ? parseFloat(weight_kg) : null, parseFloat(unit_price) || 0, notes || null, req.params.itemId, req.params.id]
    );
    const [item] = await query('SELECT * FROM order_items WHERE id = ? AND order_id = ?', [req.params.itemId, req.params.id]);
    return res.json({ success: true, data: item });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to update item' });
  }
});

// DELETE /api/orders/:id/items/:itemId — remove an order item
router.delete('/:id/items/:itemId', requireRole('admin', 'dispatcher'), async (req, res) => {
  try {
    const [order] = await query('SELECT id FROM orders WHERE id = ? AND tenant_id = ?', [req.params.id, req.tenantId]);
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });
    await execute('DELETE FROM order_items WHERE id = ? AND order_id = ?', [req.params.itemId, req.params.id]);
    return res.json({ success: true, message: 'Item removed' });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to remove item' });
  }
});

// DELETE /api/orders/:id — soft-delete (archive) an order: it is cancelled
// Only an order that can still be cancelled (VALID_TRANSITIONS). This used to cancel delivered,
// failed and returned orders too, leaving their COD, invoice and earning behind a cancelled order.
router.delete('/:id', requireRole('admin', 'dispatcher'), async (req, res) => {
  try {
    const [order] = await query(
      "SELECT id, status, driver_id FROM orders WHERE id = ? AND tenant_id = ?",
      [req.params.id, req.tenantId]
    );
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });
    if (order.status === 'cancelled') return res.json({ success: true, message: 'Order cancelled/archived' });

    if (!(VALID_TRANSITIONS[order.status] || []).includes('cancelled')) {
      return res.status(400).json({
        success: false,
        code: 'INVALID_TRANSITION',
        message: `Cannot archive an order with status '${statusLabel(order.status)}'`,
      });
    }

    const upd = await execute(
      "UPDATE orders SET status = 'cancelled', cancelled_at = NOW() WHERE id = ? AND tenant_id = ? AND status = ?",
      [req.params.id, req.tenantId, order.status]
    );
    if (!upd.affectedRows) return res.status(409).json({ success: false, message: 'The order changed meanwhile. Reload and try again.' });
    await execute(
      'INSERT INTO order_status_logs (order_id, status, changed_by, note) VALUES (?, ?, ?, ?)',
      [order.id, 'cancelled', req.user.id, 'Archived']
    );
    await onOrderCancelled({ tenantId: req.tenantId, orderId: order.id, userId: req.user.id, note: 'Archived', driverId: order.driver_id });
    notifyStatusChange({ orderId: order.id, status: 'cancelled', tenantId: req.tenantId, changedBy: req.user.id });
    dispatchOrderWebhooks({ tenantId: req.tenantId, orderId: order.id, status: 'cancelled' });
    return res.json({ success: true, message: 'Order cancelled/archived' });
  } catch (err) {
    console.error('[Orders] archive:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to archive order' });
  }
});

// POST /api/orders/:id/rate-driver — the team records a 1 to 5 star rating for the driver (a customer who rated by phone).
// Same rules and the same average as the customer's rating from the tracking page (lib/driver-ratings.js, release 1.9a)
router.post('/:id/rate-driver', requireRole('admin', 'dispatcher'), async (req, res) => {
  try {
    const r = await rateOrder({ tenantId: req.tenantId, orderId: req.params.id, stars: req.body?.rating ?? req.body?.stars,
      tags: req.body?.tags, comment: req.body?.comment, source: 'team', userId: req.user?.id || null });
    return res.json({ success: true, message: 'Rating submitted', rating: r.stars, driver_id: r.driver_id, driver: r.driver });
  } catch (err) {
    if (err instanceof RatingError) return res.status(err.status).json({ success: false, code: err.code, message: err.message });
    console.error('Rate driver error:', err);
    return res.status(500).json({ success: false, message: 'Failed to submit rating' });
  }
});

export default router;
