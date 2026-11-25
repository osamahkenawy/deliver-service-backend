/**
 * Next step only for drivers (owner, Nov 13 2026: the web driver pages and Pickups confirm follow the team's rule;
 * docs/status-next-driver-2026-11/RULES.md). The driver's part of the team's map (routes/orders.js VALID_TRANSITIONS):
 * forward one step at a time, the exits where the team has them, no corrections backwards (the team does those).
 * Read by routes/tracking.js (the web driver pages: status, scan, order), routes/pickup.js (confirm) and
 * routes/multi-stop.js (stops). The phone app has its own routes (routes/driver-app.js).
 */
import { atWarehouse } from './warehouses.js';

export const DRIVER_STEPS = {
  pending:          ['confirmed', 'cancelled'],
  confirmed:        ['picked_up', 'cancelled'],
  assigned:         ['picked_up', 'cancelled'],
  accepted:         ['picked_up', 'cancelled'],
  pickup_assigned:  ['picked_up', 'cancelled'],
  picked_up:        ['in_transit', 'out_for_delivery', 'failed', 'returned'],
  // Delivered only when it is not waiting in a warehouse (a parcel in a hub goes out first)
  in_transit:       ['out_for_delivery', 'delivered', 'failed', 'returned'],
  delivery_assigned: ['out_for_delivery', 'failed', 'returned'],
  out_for_delivery: ['delivered', 'failed', 'returned'],
  delivered:        [],
  failed:           ['returned', 'confirmed'],
  returned:         [],
  cancelled:        [],
};

// The forward order of the steps (sideways steps share a place), as routes/orders.js STATUS_FLOW
const FLOW = ['pending', 'confirmed', ['assigned', 'pickup_assigned'], 'accepted', 'picked_up', 'in_transit',
  'delivery_assigned', 'out_for_delivery', 'delivered'];
const RANK = Object.fromEntries(FLOW.flatMap((s, i) => (Array.isArray(s) ? s : [s]).map(x => [x, i])));
const EXITS = ['failed', 'returned', 'cancelled'];
const NAMES = {
  pending: 'Pending', confirmed: 'Confirmed', assigned: 'Assigned', accepted: 'Accepted', pickup_assigned: 'Assigned Pickup',
  picked_up: 'Picked Up', in_transit: 'In Transit', delivery_assigned: 'Assigned Delivery', out_for_delivery: 'Out for Delivery',
  delivered: 'Delivered', failed: 'Failed', returned: 'Returned', cancelled: 'Cancelled',
};
export const stepName = (s) => NAMES[s] || String(s || '').replace(/_/g, ' ');

/** Where a driver may move this order now (needs status; warehouse_id, warehouse_at, out_for_delivery_at for a hub) */
export function driverNextSteps(order) {
  if (!order) return [];
  const steps = DRIVER_STEPS[order.status] || [];
  if (order.status === 'in_transit' && atWarehouse(order)) return steps.filter(s => s !== 'delivered');
  return steps;
}

/** True when the order already went past this step (a package catching up with its order) */
export const isPast = (order, step) => RANK[order?.status] != null && RANK[step] != null && RANK[order.status] > RANK[step];

/**
 * null when the move is allowed; else the refusal body (as routes/orders.js answers the team): SAME_STATUS, or
 * INVALID_TRANSITION naming the step to take first when the move skips ahead ("Next step is Out for Delivery").
 */
export function driverStepRefusal(order, to) {
  const from = order?.status;
  const allowed = driverNextSteps(order);
  if (from === to) {
    return { success: false, code: 'SAME_STATUS', message: `The order is already ${stepName(to)}`, from, to, next: null, allowed };
  }
  if (allowed.includes(to)) return null;
  let message = `Cannot change status from ${stepName(from)} to ${stepName(to)}`;
  let next = null;
  if (!allowed.length) message = `The order is ${stepName(from)}: its status can't change any more`;
  else if (RANK[to] != null && RANK[from] != null && RANK[to] > RANK[from]) {
    next = allowed.filter(s => !EXITS.includes(s) && RANK[s] != null && RANK[s] > RANK[from] && RANK[s] < RANK[to])
      .sort((a, b) => RANK[b] - RANK[a])[0] || null;
    if (next) message = `Next step is ${stepName(next)}`;
  }
  return { success: false, code: 'INVALID_TRANSITION', message, from, to, next, allowed };
}
