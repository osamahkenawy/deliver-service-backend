/**
 * Proof of delivery for the public API and webhooks (owner, Nov 24 2026: an integrator asked "will i know the coordinate of
 * delivery and proof of delivery images?"; owner: "Yes, add them"). One block per delivered order:
 *
 *   proof_of_delivery: {
 *     delivered_at,                                   when the order was delivered
 *     location: { lat, lng, recorded_at } | null,     where the driver was when they marked it delivered (driver app GPS)
 *     photo_url, signature_url,                       full links (the order's main photo and the recipient's signature)
 *     photos: [{ url, taken_at, lat, lng }],          every delivery photo the driver took, full links
 *   }
 *
 * null until the order is delivered. Payment receipts (bank transfer, card) and pickup photos are never in it. Links open
 * without signing in, like the tracking page's photo: /uploads paths become <public base>/api/file?path=…, which the
 * dashboard uses too. The existing order fields (proof_of_delivery_url, signature_url) stay as they were.
 */
import { config } from '../config.js';
import { query } from './database.js';

const BASE = () => String(process.env.PUBLIC_FILES_URL || config.frontendUrl || '').replace(/\/+$/, '');

const keyPath = (p) => p.split('/').map(encodeURIComponent).join('/');

/** A stored file path as a link anyone with it can open; null when there is none */
export function fullFileUrl(u) {
  const s = String(u ?? '').trim();
  if (!s) return null;
  if (/^https?:\/\//i.test(s)) return s;
  if (s.startsWith('/uploads/')) return `${BASE()}/api/file?path=${keyPath(s.slice('/uploads/'.length))}`;
  if (s.startsWith('/')) return `${BASE()}${s}`;
  return `${BASE()}/api/file?path=${keyPath(s)}`;
}

const num = (v) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
const delivered = (o) => o && (o.status === 'delivered' || o.delivered_at);

/**
 * The proof_of_delivery block for each order (Map id → block or null), in three queries for any number of orders.
 * orders: rows with id, status, delivered_at, proof_of_delivery_url, signature_url (missing fields are read here).
 */
export async function proofsFor(tenantId, orders) {
  const out = new Map();
  const list = (orders || []).filter(Boolean);
  for (const o of list) out.set(Number(o.id), null);
  const ids = list.filter(delivered).map((o) => Number(o.id));
  if (!ids.length) return out;

  const [base, logs, pkgLogs, photos] = await Promise.all([
    query(`SELECT id, delivered_at, proof_of_delivery_url, signature_url FROM orders WHERE tenant_id = ? AND id IN (?)`, [tenantId, ids]),
    // The driver app sends its position with the status change; the latest Delivered with a position wins
    query(`SELECT order_id, lat, lng, created_at FROM order_status_logs
            WHERE order_id IN (?) AND status = 'delivered' AND lat IS NOT NULL AND lng IS NOT NULL
            ORDER BY id DESC`, [ids]).catch(() => []),
    query(`SELECT order_id, lat, lng, created_at FROM package_status_logs
            WHERE tenant_id = ? AND order_id IN (?) AND status = 'delivered' AND lat IS NOT NULL AND lng IS NOT NULL
            ORDER BY id DESC`, [tenantId, ids]).catch(() => []),
    query(`SELECT order_id, photo_url, uploaded_at, lat, lng FROM delivery_photos
            WHERE tenant_id = ? AND order_id IN (?) AND photo_type = 'proof_of_delivery'
            ORDER BY uploaded_at ASC, id ASC`, [tenantId, ids]).catch(() => []),
  ]);

  const firstBy = (rows) => {
    const m = new Map();
    for (const r of rows) {
      const k = Number(r.order_id);
      if (!m.has(k) && num(r.lat) !== null && num(r.lng) !== null && !(Number(r.lat) === 0 && Number(r.lng) === 0)) m.set(k, r);
    }
    return m;
  };
  const where = firstBy(logs);
  const wherePkg = firstBy(pkgLogs);
  const photosBy = new Map();
  for (const p of photos) {
    const k = Number(p.order_id);
    if (!photosBy.has(k)) photosBy.set(k, []);
    const url = fullFileUrl(p.photo_url);
    if (url) photosBy.get(k).push({ url, taken_at: p.uploaded_at, lat: num(p.lat), lng: num(p.lng) });
  }

  for (const b of base) {
    const k = Number(b.id);
    const at = where.get(k) || wherePkg.get(k) || null;
    out.set(k, {
      delivered_at: b.delivered_at || null,
      location: at ? { lat: num(at.lat), lng: num(at.lng), recorded_at: at.created_at } : null,
      photo_url: fullFileUrl(b.proof_of_delivery_url),
      signature_url: fullFileUrl(b.signature_url),
      photos: photosBy.get(k) || [],
    });
  }
  return out;
}

/** One order's block (or null) */
export async function proofOf(tenantId, order) {
  if (!delivered(order)) return null;
  return (await proofsFor(tenantId, [order])).get(Number(order.id)) || null;
}
