/**
 * The order's drop off moved (Nov 23 2026, owner: "in all edit order there is not drop off input as the creation"): the
 * Edit order form now has the New order sheet's address search and map pin. PUT /orders/:id writes the order's own
 * recipient fields; the packages that went to that drop off keep a copy of it (address, area, region, pin, and the name
 * and phone), and the order labels (POST /orders/labels, /packages/labels) and the multi stop route (order_stops, built
 * from each drop off's first package) read that copy. So when the edit leaves the packages out, the ones that went to
 * the order's old drop off follow the new one, with their linked stops.
 *
 * A package went to the order's drop off when its address was the order's old address (case and spaces aside) or it
 * had none. Its name and phone follow only where they were the order's old ones (or empty), so a package for someone
 * else at the same address keeps its own. Packages for other drop offs (a multi stop order's other stops) stay.
 */
import { query, execute } from './database.js';

const key = (v) => String(v ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
const pinStr = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? '' : Number(v).toFixed(7));

/** The drop off fields that a package keeps a copy of */
export const DROP_FIELDS = ['recipient_name', 'recipient_phone', 'recipient_address', 'recipient_area', 'recipient_emirate', 'recipient_lat', 'recipient_lng'];

/** Did the edit change the drop off: the address, area, region, pin, name or phone */
export function dropOffChanged(before, after) {
  if (!before || !after) return false;
  return key(before.recipient_name) !== key(after.recipient_name)
    || key(before.recipient_phone) !== key(after.recipient_phone)
    || key(before.recipient_address) !== key(after.recipient_address)
    || key(before.recipient_area) !== key(after.recipient_area)
    || key(before.recipient_emirate) !== key(after.recipient_emirate)
    || pinStr(before.recipient_lat) !== pinStr(after.recipient_lat)
    || pinStr(before.recipient_lng) !== pinStr(after.recipient_lng);
}

/** Which of the order's packages went to its old drop off: [{ id, name, phone }] with the fields that follow */
export function packagesAtDropOff(pkgs, before) {
  const addr = key(before.recipient_address);
  return pkgs.filter(p => !key(p.address) || key(p.address) === addr).map(p => ({
    id: p.id,
    name: !key(p.recipient_name) || key(p.recipient_name) === key(before.recipient_name),
    phone: !key(p.recipient_phone) || key(p.recipient_phone) === key(before.recipient_phone),
  }));
}

/**
 * Move the packages (and their stops) that went to the order's old drop off to the new one. `before` and `after` hold
 * DROP_FIELDS (after = what the PUT wrote). Returns the number of packages moved; never throws (the order is saved).
 */
export async function followOrderDropOff({ tenantId, orderId, before, after }) {
  try {
    if (!dropOffChanged(before, after)) return 0;
    const pkgs = await query('SELECT id, recipient_name, recipient_phone, address FROM packages WHERE order_id = ? AND tenant_id = ?', [orderId, tenantId]);
    const hits = packagesAtDropOff(pkgs, before);
    if (!hits.length) return 0;
    const lat = after.recipient_lat === '' || after.recipient_lat == null ? null : after.recipient_lat;
    const lng = after.recipient_lng === '' || after.recipient_lng == null ? null : after.recipient_lng;
    const area = after.recipient_area || null;
    const region = after.recipient_emirate || null;
    for (const h of hits) {
      await execute(
        `UPDATE packages SET address = ?, area = ?, emirate = ?, lat = ?, lng = ?
          ${h.name ? ', recipient_name = ?' : ''}${h.phone ? ', recipient_phone = ?' : ''}
         WHERE id = ? AND order_id = ? AND tenant_id = ?`,
        [after.recipient_address, area, region, lat, lng,
          ...(h.name ? [after.recipient_name] : []), ...(h.phone ? [after.recipient_phone] : []),
          h.id, orderId, tenantId]
      );
      await execute(
        `UPDATE order_stops SET address = ?, area = ?, emirate = ?, lat = ?, lng = ?
          ${h.name ? ', contact_name = ?' : ''}${h.phone ? ', contact_phone = ?' : ''}
         WHERE package_id = ? AND order_id = ?`,
        [after.recipient_address, area, region, lat, lng,
          ...(h.name ? [after.recipient_name] : []), ...(h.phone ? [after.recipient_phone] : []),
          h.id, orderId]
      );
    }
    return hits.length;
  } catch (err) {
    console.error('[Orders] drop off follow on edit:', err.message);
    return 0;
  }
}
