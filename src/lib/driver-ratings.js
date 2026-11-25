/**
 * Customer ratings of drivers (release 1.9a, D50; docs/drivers-1.9a-2026-11/SPEC.md). The customer rates the driver from
 * the tracking link once the order is Delivered (one rating per order, within 14 days); staff can record one for a
 * customer who rated by phone. Stars 1 to 5, quick tags, an optional comment. The driver's rating is the average of all
 * their rated orders in the company, recalculated on every new rating; a 1 or 2 star rating rings the team's bell.
 * Stored on the order: driver_rating, review_comment, review_tags, rating_source, driver_rated_at.
 */
import { query, execute } from './database.js';
import { createInAppNotification } from './notify.js';

export const GOOD_TAGS = ['on_time', 'friendly', 'careful'];
export const BAD_TAGS = ['late', 'rude', 'damaged', 'no_call'];
export const RATING_TAGS = [...GOOD_TAGS, ...BAD_TAGS];
export const RATE_WINDOW_DAYS = 14;
export const LOW_STARS = 2;

const addColumn = (sql) => execute(sql).catch((err) => { if (err.code !== 'ER_DUP_FIELDNAME') throw err; });
let ready = null;
/** The columns this needs (once per process): the quick tags and who gave the rating */
export function ensureRatingSchema() {
  ready ||= (async () => {
    await addColumn("ALTER TABLE orders ADD COLUMN review_tags VARCHAR(120) NULL DEFAULT NULL COMMENT 'Quick tags from the rating, comma separated'");
    await addColumn("ALTER TABLE orders ADD COLUMN rating_source VARCHAR(10) NULL DEFAULT NULL COMMENT 'customer or team'");
  })().catch((err) => { ready = null; throw err; });
  return ready;
}

export class RatingError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

/** Known tags only, each once, at most 4 */
export function cleanTags(list) {
  const arr = Array.isArray(list) ? list : String(list || '').split(',');
  return [...new Set(arr.map(t => String(t).trim().toLowerCase()).filter(t => RATING_TAGS.includes(t)))].slice(0, 4);
}

/** Plain text, no markup, at most 500 characters; null when empty */
export function cleanComment(c) {
  if (c == null) return null;
  const s = String(c).replace(/<[^>]*>/g, '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim().slice(0, 500);
  return s || null;
}

const round2 = (n) => Math.round(n * 100) / 100;

/** The driver's average and count over every rated order in the company, written to drivers.rating */
export async function recalcDriverRating(tenantId, driverId) {
  const [r] = await query(
    `SELECT AVG(driver_rating) AS avg, COUNT(*) AS n,
            AVG(CASE WHEN driver_rated_at >= UTC_TIMESTAMP() - INTERVAL 30 DAY THEN driver_rating END) AS avg30,
            SUM(driver_rated_at >= UTC_TIMESTAMP() - INTERVAL 30 DAY) AS n30
     FROM orders WHERE tenant_id = ? AND driver_id = ? AND driver_rating IS NOT NULL`,
    [tenantId, driverId]);
  const count = Number(r?.n) || 0;
  const avg = count ? round2(Number(r.avg)) : null;
  if (avg != null) await execute('UPDATE drivers SET rating = ? WHERE id = ? AND tenant_id = ?', [avg.toFixed(2), driverId, tenantId]);
  return { avg, count, avg_30d: r?.avg30 != null ? round2(Number(r.avg30)) : null, count_30d: Number(r?.n30) || 0 };
}

/**
 * Saves one rating on a delivered order and recalculates the driver. source 'customer' (the tracking link) or 'team'.
 * Throws RatingError: 404 not found, 409 not delivered, no driver, already rated, too old; 400 bad stars.
 */
export async function rateOrder({ tenantId, orderId, stars, tags, comment, source = 'customer', userId = null }) {
  await ensureRatingSchema();
  // Whole stars only: 2.5, true, null or '' are refused (parseInt would have read 2.5 as 2)
  const s = typeof stars === 'number' || (typeof stars === 'string' && stars.trim() !== '') ? Number(stars) : NaN;
  if (!Number.isInteger(s) || s < 1 || s > 5) throw new RatingError(400, 'BAD_STARS', 'Choose 1 to 5 stars');
  const [order] = await query(
    `SELECT id, order_number, driver_id, status, driver_rating, delivered_at,
            delivered_at < UTC_TIMESTAMP() - INTERVAL ${RATE_WINDOW_DAYS} DAY AS too_old
     FROM orders WHERE id = ? AND tenant_id = ?`, [orderId, tenantId]);
  if (!order) throw new RatingError(404, 'NOT_FOUND', 'Order not found');
  if (order.status !== 'delivered') throw new RatingError(409, 'NOT_DELIVERED', 'You can rate the driver once the order is delivered');
  if (!order.driver_id) throw new RatingError(409, 'NO_DRIVER', 'This order has no driver to rate');
  if (order.driver_rating != null) throw new RatingError(409, 'ALREADY_RATED', 'This delivery has already been rated');
  if (source === 'customer' && Number(order.too_old)) throw new RatingError(409, 'TOO_OLD', `Ratings are open for ${RATE_WINDOW_DAYS} days after delivery`);
  const t = cleanTags(tags);
  const c = cleanComment(comment);
  // Guarded: two taps at once save one rating
  const done = await execute(
    `UPDATE orders SET driver_rating = ?, review_comment = ?, review_tags = ?, rating_source = ?, driver_rated_at = UTC_TIMESTAMP()
     WHERE id = ? AND tenant_id = ? AND driver_rating IS NULL`,
    [s, c, t.length ? t.join(',') : null, source === 'team' ? 'team' : 'customer', order.id, tenantId]);
  if (!done.affectedRows) throw new RatingError(409, 'ALREADY_RATED', 'This delivery has already been rated');
  const driver = await recalcDriverRating(tenantId, order.driver_id);
  if (s <= LOW_STARS) await bellLowRating(tenantId, order, s, c).catch(() => {});
  return { stars: s, tags: t, comment: c, driver_id: order.driver_id, driver };
}

/** A 1 or 2 star rating: the team's bell (admins, managers, dispatchers), linked to the driver */
async function bellLowRating(tenantId, order, stars, comment) {
  const [d] = await query('SELECT full_name FROM drivers WHERE id = ? AND tenant_id = ?', [order.driver_id, tenantId]);
  const staff = await query("SELECT id FROM users WHERE tenant_id = ? AND role IN ('admin','manager','dispatcher') AND is_active = TRUE", [tenantId]);
  const title = `${d?.full_name || 'A driver'} got a ${stars} star rating`;
  const body = `Order ${order.order_number}${comment ? `: "${comment.slice(0, 120)}"` : ''}`;
  for (const u of staff) {
    await createInAppNotification({ tenantId, userId: u.id, title, body, type: 'driver_low_rating', icon: '⭐',
      link: `/drivers?driver=${order.driver_id}`, orderId: order.id });
  }
}

/** What the tracking page shows about rating this order (nothing personal) */
export async function ratingStateOf(order) {
  if (!order) return null;
  await ensureRatingSchema().catch(() => {});
  if (order.status !== 'delivered' || !order.driver_id) return { can_rate: false, rated: false };
  if (order.driver_rating != null) {
    return { can_rate: false, rated: true, stars: Number(order.driver_rating), tags: cleanTags(order.review_tags || ''), comment: order.review_comment || null };
  }
  const tooOld = order.delivered_at && (Date.now() - new Date(order.delivered_at).getTime()) > RATE_WINDOW_DAYS * 86400000;
  return { can_rate: !tooOld, rated: false, tags: { good: GOOD_TAGS, bad: BAD_TAGS } };
}
