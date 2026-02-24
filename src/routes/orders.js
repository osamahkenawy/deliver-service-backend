import express from 'express';
import { query, execute } from '../lib/database.js';
import { authMiddleware } from '../middleware/auth.js';
import { sendSMS, interpolate } from '../lib/sms.js';
import crypto from 'crypto';

const router = express.Router();
router.use(authMiddleware);

function genOrderNumber() {
  const d = new Date();
  const stamp = `${d.getFullYear()}${String(d.getMonth()+1).padStart(2,'0')}${String(d.getDate()).padStart(2,'0')}`;
  const rand = Math.floor(Math.random() * 9000) + 1000;
  return `TRS-${stamp}-${rand}`;
}

// GET /api/orders/stats — aggregate KPIs for the tenant
router.get('/stats', async (req, res) => {
  try {
    const [counts] = await query(
      `SELECT
         COUNT(*) as total,
         SUM(status = 'pending')    as pending,
         SUM(status = 'confirmed')  as confirmed,
         SUM(status = 'assigned')   as assigned,
         SUM(status = 'picked_up')  as picked_up,
         SUM(status = 'in_transit') as in_transit,
         SUM(status = 'delivered')  as delivered,
         SUM(status = 'failed')     as failed,
         SUM(status = 'returned')   as returned,
         SUM(status = 'cancelled')  as cancelled,
         COALESCE(SUM(delivery_fee), 0)   as total_revenue,
         COALESCE(SUM(cod_amount), 0)     as total_cod,
         COALESCE(SUM(total_amount), 0)   as total_amount,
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
    return res.json({ success: true, data: { ...counts, by_type: byType, by_payment: byPayment, top_clients: topClients } });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Failed to fetch order stats' });
  }
});

// GET /api/orders
router.get('/', async (req, res) => {
  try {
    const { status, driver_id, client_id, zone_id, date_from, date_to,
            order_type, payment_method, search, page = 1, limit = 50 } = req.query;
    const pg = parseInt(page, 10) || 1;
    const lim = parseInt(limit, 10) || 50;
    const offset = (pg - 1) * lim;

    let where = 'WHERE o.tenant_id = ?';
    const params = [req.tenantId];

    if (status) { where += ' AND o.status = ?'; params.push(status); }
    if (driver_id) { where += ' AND o.driver_id = ?'; params.push(driver_id); }
    if (client_id) { where += ' AND o.client_id = ?'; params.push(client_id); }
    if (zone_id) { where += ' AND o.zone_id = ?'; params.push(zone_id); }
    if (order_type) { where += ' AND o.order_type = ?'; params.push(order_type); }
    if (payment_method) { where += ' AND o.payment_method = ?'; params.push(payment_method); }
    if (date_from) { where += ' AND DATE(o.created_at) >= ?'; params.push(date_from); }
    if (date_to) { where += ' AND DATE(o.created_at) <= ?'; params.push(date_to); }
    if (search) {
      where += ' AND (o.order_number LIKE ? OR o.recipient_name LIKE ? OR o.recipient_phone LIKE ? OR o.tracking_token LIKE ?)';
      params.push(`%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`);
    }

    const [{ total }] = await query(`SELECT COUNT(*) as total FROM orders o ${where}`, params);
    const orders = await query(
      `SELECT o.*, d.full_name as driver_name, d.phone as driver_phone, d.vehicle_type,
              c.full_name as client_name, z.name as zone_name
       FROM orders o
       LEFT JOIN drivers d ON o.driver_id = d.id
       LEFT JOIN clients c ON o.client_id = c.id
       LEFT JOIN zones z ON o.zone_id = z.id
       ${where} ORDER BY o.created_at DESC LIMIT ${lim} OFFSET ${offset}`,
      params
    );
    return res.json({ success: true, data: orders, pagination: { total, page: pg, limit: lim } });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Failed to fetch orders' });
  }
});

// GET /api/orders/:id
router.get('/:id', async (req, res) => {
  try {
    const [order] = await query(
      `SELECT o.*, d.full_name as driver_name, d.phone as driver_phone, d.vehicle_type, d.vehicle_plate,
              c.full_name as client_name, c.phone as client_phone, c.company_name,
              z.name as zone_name
       FROM orders o
       LEFT JOIN drivers d ON o.driver_id = d.id
       LEFT JOIN clients c ON o.client_id = c.id
       LEFT JOIN zones z ON o.zone_id = z.id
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
    return res.json({ success: true, data: { ...order, items, status_logs: statusLogs } });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch order' });
  }
});

// POST /api/orders
router.post('/', async (req, res) => {
  try {
    const {
      client_id, zone_id, order_type = 'standard', category = 'parcel',
      sender_name, sender_phone, sender_address, sender_lat, sender_lng,
      recipient_name, recipient_phone, recipient_address, recipient_area,
      recipient_emirate = 'Dubai', recipient_lat, recipient_lng,
      weight_kg, dimensions, description, special_instructions, scheduled_at,
      payment_method = 'cod', cod_amount = 0, delivery_fee = 0,
      discount = 0, items = [], notes
    } = req.body;

    if (!recipient_name || !recipient_phone || !recipient_address) {
      return res.status(400).json({ success: false, message: 'Recipient name, phone and address required' });
    }

    // Coerce numeric fields — empty strings from forms must become numbers/null
    const _cod_amount   = cod_amount   === '' || cod_amount   == null ? 0   : parseFloat(cod_amount)   || 0;
    const _delivery_fee = delivery_fee === '' || delivery_fee == null ? 0   : parseFloat(delivery_fee) || 0;
    const _discount     = discount     === '' || discount     == null ? 0   : parseFloat(discount)     || 0;
    const _weight_kg    = weight_kg    === '' || weight_kg    == null ? null : parseFloat(weight_kg)   || null;
    const total_amount  = _delivery_fee - _discount;

    const order_number = genOrderNumber();
    const tracking_token = crypto.randomBytes(6).toString('hex').toUpperCase();

    const result = await execute(
      `INSERT INTO orders (tenant_id, order_number, client_id, zone_id, order_type, category,
        sender_name, sender_phone, sender_address, sender_lat, sender_lng,
        recipient_name, recipient_phone, recipient_address, recipient_area, recipient_emirate,
        recipient_lat, recipient_lng, weight_kg, dimensions, description, special_instructions,
        scheduled_at, payment_method, cod_amount, delivery_fee, discount, total_amount,
        status, tracking_token, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
      [req.tenantId, order_number, client_id || null, zone_id || null, order_type, category,
       sender_name || null, sender_phone || null, sender_address || null, sender_lat || null, sender_lng || null,
       recipient_name, recipient_phone, recipient_address, recipient_area || null, recipient_emirate,
       recipient_lat || null, recipient_lng || null, _weight_kg, dimensions || null,
       description || null, special_instructions || null, scheduled_at || null,
       payment_method, _cod_amount, _delivery_fee, _discount, total_amount, tracking_token, notes || null]
    );
    const orderId = result.insertId;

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

    const [order] = await query('SELECT * FROM orders WHERE id = ?', [orderId]);
    return res.status(201).json({ success: true, data: order });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Failed to create order' });
  }
});

/* ── Status transition map ─────────────────────────────────────── */
const VALID_TRANSITIONS = {
  pending:    ['confirmed', 'cancelled'],
  confirmed:  ['assigned', 'picked_up', 'cancelled'],
  assigned:   ['picked_up', 'cancelled', 'confirmed'],
  picked_up:  ['in_transit', 'failed', 'returned'],
  in_transit: ['delivered', 'failed', 'returned'],
  delivered:  [],
  failed:     ['returned', 'confirmed'],
  returned:   [],
  cancelled:  ['pending'],
};

// PATCH /api/orders/:id/status — update order status
router.patch('/:id/status', async (req, res) => {
  try {
    const { status, note, lat, lng } = req.body;
    const validStatuses = ['pending','confirmed','assigned','picked_up','in_transit','delivered','failed','returned','cancelled'];
    if (!validStatuses.includes(status)) {
      return res.status(400).json({ success: false, message: 'Invalid status' });
    }
    const [order] = await query('SELECT * FROM orders WHERE id = ? AND tenant_id = ?', [req.params.id, req.tenantId]);
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

    // Validate status transition
    const allowed = VALID_TRANSITIONS[order.status] || [];
    if (order.status !== status && !allowed.includes(status)) {
      return res.status(400).json({
        success: false,
        message: `Cannot change from "${order.status}" to "${status}". Allowed: ${allowed.join(', ') || 'none'}`,
      });
    }

    const timestamps = {};
    if (status === 'picked_up')  timestamps.picked_up_at  = new Date();
    if (status === 'in_transit') timestamps.in_transit_at = new Date();
    if (status === 'delivered')  timestamps.delivered_at  = new Date();
    if (status === 'failed')     timestamps.failed_at     = new Date();
    if (status === 'returned')   timestamps.returned_at   = new Date();
    if (status === 'cancelled')  timestamps.cancelled_at  = new Date();

    const setClause = ['status = ?', ...Object.keys(timestamps).map(k => `${k} = ?`)].join(', ');
    const setValues = [status, ...Object.values(timestamps), req.params.id, req.tenantId];

    await execute(`UPDATE orders SET ${setClause} WHERE id = ? AND tenant_id = ?`, setValues);
    await execute(
      'INSERT INTO order_status_logs (order_id, status, changed_by, note, lat, lng) VALUES (?, ?, ?, ?, ?, ?)',
      [req.params.id, status, req.user.id, note || null, lat || null, lng || null]
    );

    // If delivered, increment driver total
    if (status === 'delivered' && order.driver_id) {
      await execute('UPDATE drivers SET total_deliveries = total_deliveries + 1 WHERE id = ?', [order.driver_id]);
    }

    // Release driver back to available when order reaches a terminal or final-leg status
    if (['delivered','failed','returned','cancelled'].includes(status) && order.driver_id) {
      const stillActive = await query(
        "SELECT id FROM orders WHERE driver_id = ? AND id != ? AND status IN ('assigned','picked_up','in_transit') LIMIT 1",
        [order.driver_id, order.id]
      );
      if (!stillActive.length) {
        await execute("UPDATE drivers SET status = 'available' WHERE id = ?", [order.driver_id]);
      }
    }

    // SMS triggers for key status changes
    const smsTemplates = {
      confirmed:  'Hi {recipient_name}, your order {order_number} is confirmed and will be delivered soon.',
      picked_up:  'Your order {order_number} has been picked up by the driver and is on its way.',
      in_transit: 'Your order {order_number} is out for delivery. Expected shortly!',
      delivered:  'Hi {recipient_name}, your order {order_number} has been delivered. Thank you!',
      failed:     'We were unable to deliver order {order_number}. Please contact us to reschedule.',
    };
    if (smsTemplates[status] && order.recipient_phone) {
      const body = interpolate(smsTemplates[status], {
        recipient_name: order.recipient_name,
        order_number:   order.order_number,
      });
      const smsResult = await sendSMS(order.recipient_phone, body);
      await execute(
        `INSERT INTO notifications (tenant_id, type, recipient_phone, message, order_id, status, sent_at)
         VALUES (?, 'sms', ?, ?, ?, ?, NOW())`,
        [req.tenantId, order.recipient_phone, body, order.id, smsResult.success ? 'sent' : 'failed']
      ).catch(() => {});
    }

    return res.json({ success: true, message: `Order ${status}` });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to update status' });
  }
});

// PUT /api/orders/:id
router.put('/:id', async (req, res) => {
  try {
    const {
      zone_id, order_type, category, recipient_name, recipient_phone, recipient_address,
      recipient_area, recipient_emirate, recipient_lat, recipient_lng, weight_kg, description,
      special_instructions, payment_method, cod_amount, delivery_fee, discount, scheduled_at, notes
    } = req.body;
    const total_amount = parseFloat(delivery_fee || 0) - parseFloat(discount || 0);
    await execute(
      `UPDATE orders SET zone_id=?, order_type=?, category=?, recipient_name=?, recipient_phone=?,
       recipient_address=?, recipient_area=?, recipient_emirate=?, recipient_lat=?, recipient_lng=?,
       weight_kg=?, description=?,
       special_instructions=?, payment_method=?, cod_amount=?, delivery_fee=?, discount=?,
       total_amount=?, scheduled_at=?, notes=? WHERE id = ? AND tenant_id = ?`,
      [zone_id || null, order_type || 'standard', category || 'parcel', recipient_name, recipient_phone,
       recipient_address, recipient_area || null, recipient_emirate || 'Dubai',
       recipient_lat || null, recipient_lng || null,
       weight_kg || null,
       description || null, special_instructions || null, payment_method || 'cod',
       cod_amount || 0, delivery_fee || 0, discount || 0, total_amount, scheduled_at || null,
       notes || null, req.params.id, req.tenantId]
    );
    const [order] = await query('SELECT * FROM orders WHERE id = ?', [req.params.id]);
    return res.json({ success: true, data: order });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to update order' });
  }
});

export default router;
