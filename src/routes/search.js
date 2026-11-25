/**
 * GET /api/search?q= — one search for the top bar and Cmd+K (release 1.4a, Figma 06). Admins and dispatchers,
 * this company only. At least 2 characters. Answers, each list short and best match first:
 *   orders     by order number, tracking token, reference number (exact matches first), phone or name
 *   packages   by package barcode (a scanner types it and presses Enter), with their order
 *   customers  recipients by phone or name, with how many orders and the last one
 *   merchants  by company or contact name, phone or email
 *   drivers    by name, phone or plate, with their status
 * A person limited to some warehouses finds only the orders, packages and customers they may see (release 1.4b).
 */
import express from 'express';
import { query } from '../lib/database.js';
import { authMiddleware } from '../middleware/auth.js';
import { ensureOrderSourceColumns } from '../lib/order-source.js';
import { warehouseFilter } from '../lib/user-warehouses.js';

const router = express.Router();
router.use(authMiddleware);

const like = (v) => `%${String(v).replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

router.get('/', async (req, res) => {
  try {
    const q = String(req.query.q ?? '').trim().slice(0, 80);
    const empty = { orders: [], packages: [], customers: [], merchants: [], drivers: [] };
    if (q.length < 2) return res.json({ success: true, data: empty });
    const t = req.tenantId;
    const digits = q.replace(/\D/g, '');
    // A phone typed any way: its last 9 digits (050 123 4567, +971501234567 and 501234567 all match)
    const phoneLike = /^[\d\s+\-().]+$/.test(q) && digits.length >= 4 ? like(digits.replace(/^0+/, '').slice(-9)) : null;
    const refs = await ensureOrderSourceColumns();
    const L = like(q);
    const wf = await warehouseFilter(req, null); // the person's warehouses only (no switcher here)

    const orders = await query(
      `SELECT o.id, o.order_number, ${refs ? 'o.reference_id' : 'NULL AS reference_id'}, o.tracking_token, o.status, o.recipient_name,
              o.recipient_phone, o.recipient_area, o.created_at, o.delivered_at,
              COALESCE(NULLIF(c.company_name, ''), c.full_name) AS merchant,
              (o.order_number = ? OR o.tracking_token = ?${refs ? ' OR o.reference_id = ?' : ''}) AS exact
       FROM orders o LEFT JOIN clients c ON c.id = o.client_id
       WHERE o.tenant_id = ?${wf.sql} AND (o.order_number LIKE ? OR o.tracking_token LIKE ? OR o.recipient_name LIKE ?
             ${refs ? 'OR o.reference_id LIKE ?' : ''} ${phoneLike ? 'OR REPLACE(REPLACE(o.recipient_phone, \' \', \'\'), \'-\', \'\') LIKE ?' : ''})
       ORDER BY exact DESC, o.created_at DESC, o.id DESC LIMIT 6`,
      [q, q, ...(refs ? [q] : []), t, ...wf.params, L, L, L, ...(refs ? [L] : []), ...(phoneLike ? [phoneLike] : [])]);

    const packages = await query(
      `SELECT p.id, p.barcode, p.sequence, p.status, p.order_id, o.order_number, o.recipient_name
       FROM packages p JOIN orders o ON o.id = p.order_id AND o.tenant_id = ?${wf.sql}
       WHERE p.tenant_id = ? AND p.barcode LIKE ? ORDER BY (p.barcode = ?) DESC, p.id DESC LIMIT 4`,
      [t, ...wf.params, t, L, q]).catch(() => []); // a company without the packages table yet

    const customers = phoneLike || q.length >= 3 ? await query(
      // One customer per number however it was written (its last 9 digits), with the latest name and number
      `SELECT SUBSTRING_INDEX(GROUP_CONCAT(o.recipient_name ORDER BY o.created_at DESC SEPARATOR '\u0001'), '\u0001', 1) AS name,
              SUBSTRING_INDEX(GROUP_CONCAT(o.recipient_phone ORDER BY o.created_at DESC SEPARATOR '\u0001'), '\u0001', 1) AS phone,
              COUNT(*) AS orders, MAX(o.created_at) AS last_order_at
       FROM orders o
       WHERE o.tenant_id = ?${wf.sql} AND (${phoneLike ? 'REPLACE(REPLACE(o.recipient_phone, \' \', \'\'), \'-\', \'\') LIKE ?' : 'o.recipient_name LIKE ?'})
       GROUP BY RIGHT(REPLACE(REPLACE(REPLACE(o.recipient_phone, ' ', ''), '-', ''), '+', ''), 9) ORDER BY last_order_at DESC LIMIT 3`,
      [t, ...wf.params, phoneLike || L]) : [];

    const merchants = await query(
      `SELECT id, full_name, company_name, phone, email, is_active FROM clients
       WHERE tenant_id = ? AND (company_name LIKE ? OR full_name LIKE ? OR email LIKE ?${phoneLike ? ' OR REPLACE(phone, \' \', \'\') LIKE ?' : ''})
       ORDER BY is_active DESC, COALESCE(NULLIF(company_name, ''), full_name) LIMIT 4`,
      [t, L, L, L, ...(phoneLike ? [phoneLike] : [])]);

    const drivers = await query(
      `SELECT id, full_name, phone, status, vehicle_type, vehicle_plate, is_active FROM drivers
       WHERE tenant_id = ? AND (full_name LIKE ? OR vehicle_plate LIKE ?${phoneLike ? ' OR REPLACE(phone, \' \', \'\') LIKE ?' : ''})
       ORDER BY is_active DESC, full_name LIMIT 4`,
      [t, L, L, ...(phoneLike ? [phoneLike] : [])]);

    return res.json({
      success: true,
      data: {
        orders: orders.map(({ exact, ...o }) => ({ ...o, exact: !!exact })),
        packages, customers: customers.map(c => ({ ...c, orders: Number(c.orders) || 0 })), merchants, drivers,
      },
    });
  } catch (err) {
    console.error('[Search] error:', err);
    return res.status(500).json({ success: false, message: 'Search failed. Please try again.' });
  }
});

export default router;
