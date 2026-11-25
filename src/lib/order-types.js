/**
 * Order types. A multi-stop order keeps each stop's own type on its packages (packages.order_type);
 * the order itself is listed under its most urgent stop.
 */
export const ORDER_TYPES = ['standard', 'express', 'same_day', 'scheduled', 'return'];

export const normalizeOrderType = (v) => (ORDER_TYPES.includes(v) ? v : null);

const URGENCY = { same_day: 3, express: 2, standard: 1, scheduled: 1 };

// Most urgent of the stops' types: same_day > express > standard / scheduled (a tie keeps the
// earlier stop's). 'return' only when every stop is a return. Mirrored in the order wizard.
export function mostUrgentOrderType(types, fallback = 'standard') {
  const valid = (types || []).map(normalizeOrderType).filter(Boolean);
  if (!valid.length) return fallback;
  const deliveries = valid.filter(t => t !== 'return');
  if (!deliveries.length) return 'return';
  return deliveries.reduce((best, t) => (URGENCY[t] > URGENCY[best] ? t : best));
}
