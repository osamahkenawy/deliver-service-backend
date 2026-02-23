import express from 'express';
import { query, execute } from '../lib/database.js';
import { authMiddleware } from '../middleware/auth.js';

const router = express.Router();
router.use(authMiddleware);

// GET /api/notifications
router.get('/', async (req, res) => {
  try {
    const { type, status, page = 1, limit = 50 } = req.query;
    const pg = parseInt(page, 10) || 1;
    const lim = parseInt(limit, 10) || 50;
    const offset = (pg - 1) * lim;
    let where = 'WHERE n.tenant_id = ?';
    const params = [req.tenantId];
    if (type) { where += ' AND n.type = ?'; params.push(type); }
    if (status) { where += ' AND n.status = ?'; params.push(status); }

    const [{ total }] = await query(`SELECT COUNT(*) as total FROM notifications n ${where}`, params);
    const notifications = await query(
      `SELECT n.*, o.order_number FROM notifications n
       LEFT JOIN orders o ON n.order_id = o.id
       ${where} ORDER BY n.created_at DESC LIMIT ${lim} OFFSET ${offset}`,
      params
    );
    return res.json({ success: true, data: notifications, total });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch notifications' });
  }
});

// POST /api/notifications/send — send a notification
router.post('/send', async (req, res) => {
  try {
    const { type, recipient_phone, recipient_email, message, order_id, template_key } = req.body;
    if (!type || !message) {
      return res.status(400).json({ success: false, message: 'type and message required' });
    }
    // Log to DB
    const result = await execute(
      `INSERT INTO notifications (tenant_id, type, recipient_phone, recipient_email, template_key, message, order_id, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending')`,
      [req.tenantId, type, recipient_phone || null, recipient_email || null,
       template_key || null, message, order_id || null]
    );
    // NOTE: Actual sending (Twilio/SMS) would be triggered here via an integration
    // For now mark as sent immediately
    await execute('UPDATE notifications SET status = ?, sent_at = NOW() WHERE id = ?', ['sent', result.insertId]);
    return res.status(201).json({ success: true, message: 'Notification queued' });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to send notification' });
  }
});

// GET /api/notifications/templates — built-in message templates
router.get('/templates', async (req, res) => {
  const templates = [
    { key: 'order_confirmed', label: 'Order Confirmed', type: 'whatsapp', message: 'Hi {name}, your order {order_number} has been confirmed and will be delivered soon.' },
    { key: 'driver_assigned', label: 'Driver Assigned', type: 'sms', message: 'Your order {order_number} is assigned to driver {driver_name} ({driver_phone}).' },
    { key: 'order_picked_up', label: 'Order Picked Up', type: 'sms', message: 'Your order {order_number} has been picked up and is on the way.' },
    { key: 'order_delivered', label: 'Order Delivered', type: 'whatsapp', message: 'Hi {name}, your order {order_number} has been delivered successfully. Thank you!' },
    { key: 'order_failed', label: 'Delivery Failed', type: 'sms', message: 'We were unable to deliver order {order_number}. Please contact us to reschedule.' },
    { key: 'cod_collected', label: 'COD Collected', type: 'whatsapp', message: 'Cash on delivery of AED {amount} collected for order {order_number}.' },
  ];
  return res.json({ success: true, data: templates });
});

export default router;
