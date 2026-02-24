/**
 * ═══════════════════════════════════════════════════════════════════
 *  Notification Service  –  Unified delivery lifecycle notifications
 * ═══════════════════════════════════════════════════════════════════
 *
 *  Channels:  SMS  ·  Email  ·  Push (Web Push)  ·  In-App (Socket.io)
 *
 *  Usage:
 *    import { notifyOrderStatus, notifyDriverAssigned } from '../lib/notify.js';
 *    await notifyOrderStatus({ order, status, tenantId, changedBy });
 *
 *  All channel failures are non-blocking — the delivery lifecycle
 *  continues even if one channel fails.  Every attempt is logged to
 *  the `notifications` table.
 * ═══════════════════════════════════════════════════════════════════
 */

import { config } from '../config.js';
import { query, execute } from './database.js';
import { sendSMS, interpolate } from './sms.js';
import { sendEmail, buildOrderStatusEmail, getTenantBranding } from './email.js';
import { sendPushToUser, sendPushToTenant } from './push.js';
import { getIO } from './socket.js';

// ─── Status metadata ──────────────────────────────────────────
const STATUS_META = {
  pending:    { emoji: '🕐', label: 'Pending',          color: '#f59e0b' },
  confirmed:  { emoji: '✅', label: 'Confirmed',        color: '#10b981' },
  assigned:   { emoji: '👤', label: 'Assigned',          color: '#6366f1' },
  picked_up:  { emoji: '📦', label: 'Picked Up',        color: '#3b82f6' },
  in_transit: { emoji: '🚗', label: 'Out for Delivery',  color: '#f97316' },
  delivered:  { emoji: '🎉', label: 'Delivered',        color: '#16a34a' },
  failed:     { emoji: '❌', label: 'Delivery Failed',   color: '#dc2626' },
  returned:   { emoji: '↩️', label: 'Returned to Hub',  color: '#8b5cf6' },
  cancelled:  { emoji: '🚫', label: 'Cancelled',        color: '#94a3b8' },
};

// ─── SMS templates per status ─────────────────────────────────
const SMS_TEMPLATES = {
  confirmed:  'Hi {recipient_name}, your order {order_number} is confirmed and will be delivered soon.',
  assigned:   'Your order {order_number} has been assigned to driver {driver_name}. Tracking: {tracking_url}',
  picked_up:  'Your order {order_number} has been picked up and is on its way!',
  in_transit: 'Your order {order_number} is out for delivery. Expected shortly!',
  delivered:  'Hi {recipient_name}, your order {order_number} has been delivered. Thank you!',
  failed:     'We were unable to deliver order {order_number}. Please contact us to reschedule.',
  returned:   'Order {order_number} is being returned to the hub. We will contact you shortly.',
};

// ─── Email subjects per status ────────────────────────────────
const EMAIL_SUBJECTS = {
  confirmed:  '✅ Order {order_number} Confirmed',
  assigned:   '👤 Driver Assigned to Order {order_number}',
  picked_up:  '📦 Order {order_number} Picked Up',
  in_transit: '🚗 Order {order_number} Out for Delivery',
  delivered:  '🎉 Order {order_number} Delivered!',
  failed:     '❌ Delivery Failed — Order {order_number}',
  returned:   '↩️ Order {order_number} Returned',
  cancelled:  '🚫 Order {order_number} Cancelled',
};

// ─── Push notification templates ──────────────────────────────
const PUSH_TEMPLATES = {
  // For recipient/client
  customer: {
    confirmed:  { title: 'Order Confirmed ✅',     body: 'Your order {order_number} is confirmed.' },
    assigned:   { title: 'Driver Assigned 👤',      body: 'Your order {order_number} has been assigned to {driver_name}.' },
    picked_up:  { title: 'Order Picked Up 📦',     body: '{order_number} has been picked up.' },
    in_transit: { title: 'Out for Delivery 🚗',    body: '{order_number} is on its way to you!' },
    delivered:  { title: 'Delivered! 🎉',           body: '{order_number} has been delivered.' },
    failed:     { title: 'Delivery Failed ❌',      body: 'We couldn\'t deliver {order_number}.' },
    returned:   { title: 'Order Returned ↩️',       body: '{order_number} is returning to hub.' },
  },
  // For driver
  driver: {
    assigned:   { title: 'New Order Assigned 📋',   body: 'You have a new delivery: {order_number} to {recipient_name}.' },
    cancelled:  { title: 'Order Cancelled 🚫',     body: '{order_number} has been cancelled.' },
  },
  // For admin / ops team
  admin: {
    picked_up:  { title: 'Order Picked Up',         body: '{driver_name} picked up {order_number}.' },
    in_transit: { title: 'Order In Transit',        body: '{driver_name} started delivery of {order_number}.' },
    delivered:  { title: 'Order Delivered ✅',       body: '{driver_name} delivered {order_number}.' },
    failed:     { title: 'Delivery Failed ⚠️',      body: '{driver_name} marked {order_number} as failed.' },
    returned:   { title: 'Order Returned',           body: '{order_number} returned by {driver_name}.' },
  },
};

// ─── Helper: log notification to DB ───────────────────────────
async function logNotification({
  tenantId, type, recipientPhone, recipientEmail,
  templateKey, message, orderId, userId, driverId, status, errorMessage,
}) {
  try {
    await execute(
      `INSERT INTO notifications
       (tenant_id, type, recipient_phone, recipient_email, template_key, message, order_id, user_id, driver_id, status, error_message, sent_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${status === 'sent' ? 'NOW()' : 'NULL'})`,
      [tenantId, type, recipientPhone || null, recipientEmail || null,
       templateKey || null, message, orderId || null, userId || null,
       driverId || null, status || 'pending', errorMessage || null]
    );
  } catch (e) {
    console.error('[Notify] Failed to log notification:', e.message);
  }
}

// ─── Helper: build tracking URL ───────────────────────────────
function trackingUrl(token) {
  const base = config.frontendUrl || 'http://localhost:5173';
  return `${base}/track/${token}`;
}

// ─── Helper: build template vars ──────────────────────────────
function buildVars(order, extra = {}) {
  return {
    recipient_name:  order.recipient_name  || 'Customer',
    order_number:    order.order_number     || '',
    tracking_token:  order.tracking_token   || '',
    tracking_url:    trackingUrl(order.tracking_token),
    driver_name:     order.driver_name      || extra.driver_name || 'your driver',
    driver_phone:    order.driver_phone     || extra.driver_phone || '',
    cod_amount:      order.cod_amount ? `AED ${parseFloat(order.cod_amount).toFixed(2)}` : '',
    delivery_fee:    order.delivery_fee ? `AED ${parseFloat(order.delivery_fee).toFixed(2)}` : '',
    ...extra,
  };
}

// ═══════════════════════════════════════════════════════════════
//  MAIN: Notify on order status change
// ═══════════════════════════════════════════════════════════════

/**
 * Fire all notification channels for an order status change.
 *
 * @param {Object}  opts
 * @param {Object}  opts.order     – Full order row (with driver_name, client fields, etc.)
 * @param {string}  opts.status    – The new status
 * @param {number}  opts.tenantId  – Tenant ID
 * @param {number}  [opts.changedBy] – User ID who triggered the change
 * @param {Object}  [opts.extra]     – Extra template variables
 */
export async function notifyOrderStatus({ order, status, tenantId, changedBy, extra = {} }) {
  const vars = buildVars(order, extra);
  const meta = STATUS_META[status];
  if (!meta) return;

  const results = { sms: null, email: null, push: null, socket: null };

  // ──────────────────────────────────────
  //  1. SMS to recipient
  // ──────────────────────────────────────
  if (SMS_TEMPLATES[status] && order.recipient_phone) {
    try {
      const body = interpolate(SMS_TEMPLATES[status], vars);
      const smsResult = await sendSMS(order.recipient_phone, body);
      results.sms = smsResult;
      await logNotification({
        tenantId, type: 'sms', recipientPhone: order.recipient_phone,
        templateKey: `order_${status}`, message: body, orderId: order.id,
        status: smsResult.success ? 'sent' : 'failed',
        errorMessage: smsResult.error || null,
      });
    } catch (e) {
      console.error('[Notify] SMS error:', e.message);
    }
  }

  // ──────────────────────────────────────
  //  2. Email to recipient (if email available)
  // ──────────────────────────────────────
  const recipientEmail = order.recipient_email || order.client_email;
  if (EMAIL_SUBJECTS[status] && recipientEmail) {
    try {
      const branding = await getTenantBranding(tenantId);
      const subject  = interpolate(EMAIL_SUBJECTS[status], vars);
      const html     = buildOrderStatusEmail({
        order, status,
        trackingUrl: trackingUrl(order.tracking_token),
        branding,
      });
      const emailResult = await sendEmail({ to: recipientEmail, subject, html, tenantId });
      results.email = emailResult;
      await logNotification({
        tenantId, type: 'email', recipientEmail,
        templateKey: `order_${status}`, message: subject, orderId: order.id,
        status: emailResult.success ? 'sent' : 'failed',
        errorMessage: emailResult.error || null,
      });
    } catch (e) {
      console.error('[Notify] Email error:', e.message);
    }
  }

  // ──────────────────────────────────────
  //  3. Email to client (business sender) — if client_id has email
  // ──────────────────────────────────────
  if (['delivered', 'failed', 'returned'].includes(status) && order.client_id) {
    try {
      const [client] = await query('SELECT email, full_name FROM clients WHERE id = ?', [order.client_id]);
      if (client?.email && client.email !== recipientEmail) {
        const branding = await getTenantBranding(tenantId);
        const subject  = interpolate(`${meta.emoji} Order ${order.order_number} — ${meta.label}`, vars);
        const html     = buildOrderStatusEmail({ order, status, trackingUrl: trackingUrl(order.tracking_token), branding });
        await sendEmail({ to: client.email, subject, html, tenantId });
        await logNotification({
          tenantId, type: 'email', recipientEmail: client.email,
          templateKey: `client_${status}`, message: subject, orderId: order.id,
          status: 'sent',
        });
      }
    } catch (e) { /* non-blocking */ }
  }

  // ──────────────────────────────────────
  //  4. Push notification to driver
  // ──────────────────────────────────────
  if (PUSH_TEMPLATES.driver[status] && order.driver_id) {
    try {
      // Look up the user_id linked to this driver
      const [driver] = await query('SELECT user_id FROM drivers WHERE id = ?', [order.driver_id]);
      if (driver?.user_id) {
        const t = PUSH_TEMPLATES.driver[status];
        await sendPushToUser(driver.user_id, {
          title: interpolate(t.title, vars),
          body:  interpolate(t.body,  vars),
          url:   '/driver/orders',
          tag:   `order-${order.id}`,
          data:  { orderId: order.id, status, orderNumber: order.order_number },
        });
      }
    } catch (e) {
      console.error('[Notify] Push (driver) error:', e.message);
    }
  }

  // ──────────────────────────────────────
  //  5. Push notification to admin/ops team
  // ──────────────────────────────────────
  if (PUSH_TEMPLATES.admin[status]) {
    try {
      const t = PUSH_TEMPLATES.admin[status];
      // Get all admin/manager users for this tenant
      const admins = await query(
        "SELECT id FROM users WHERE tenant_id = ? AND role IN ('admin','manager','dispatcher') AND id != ?",
        [tenantId, changedBy || 0]
      );
      for (const admin of admins) {
        await sendPushToUser(admin.id, {
          title: interpolate(t.title, vars),
          body:  interpolate(t.body,  vars),
          url:   `/orders`,
          tag:   `admin-order-${order.id}`,
          data:  { orderId: order.id, status, orderNumber: order.order_number },
        }).catch(() => {});
      }
    } catch (e) {
      console.error('[Notify] Push (admin) error:', e.message);
    }
  }

  // ──────────────────────────────────────
  //  6. Socket.io real-time event
  // ──────────────────────────────────────
  try {
    const io = getIO();
    io.to(`tenant:${tenantId}`).emit('order:status-changed', {
      orderId:     order.id,
      orderNumber: order.order_number,
      status,
      previousStatus: order.status,
      driverName:  vars.driver_name,
      timestamp:   new Date().toISOString(),
    });
  } catch (e) {
    // Socket might not be initialized in testing
  }

  return results;
}

// ═══════════════════════════════════════════════════════════════
//  Notify: Driver assigned to order
// ═══════════════════════════════════════════════════════════════

/**
 * Notify when a driver is assigned to an order.
 */
export async function notifyDriverAssigned({ order, driver, tenantId }) {
  const vars = buildVars(order, {
    driver_name:  driver.full_name || driver.name,
    driver_phone: driver.phone,
  });

  // SMS to recipient
  if (SMS_TEMPLATES.assigned && order.recipient_phone) {
    try {
      const body = interpolate(SMS_TEMPLATES.assigned, vars);
      const smsResult = await sendSMS(order.recipient_phone, body);
      await logNotification({
        tenantId, type: 'sms', recipientPhone: order.recipient_phone,
        templateKey: 'driver_assigned', message: body, orderId: order.id,
        driverId: driver.id, status: smsResult.success ? 'sent' : 'failed',
      });
    } catch (e) { /* non-blocking */ }
  }

  // Email to recipient
  const recipientEmail = order.recipient_email || order.client_email;
  if (recipientEmail) {
    try {
      const branding = await getTenantBranding(tenantId);
      const subject  = interpolate(EMAIL_SUBJECTS.assigned, vars);
      const html     = buildOrderStatusEmail({
        order: { ...order, driver_name: vars.driver_name, driver_phone: vars.driver_phone },
        status: 'assigned',
        trackingUrl: trackingUrl(order.tracking_token),
        branding,
      });
      await sendEmail({ to: recipientEmail, subject, html, tenantId });
      await logNotification({
        tenantId, type: 'email', recipientEmail,
        templateKey: 'driver_assigned', message: subject, orderId: order.id,
        driverId: driver.id, status: 'sent',
      });
    } catch (e) { /* non-blocking */ }
  }

  // Push to the driver
  if (driver.user_id) {
    try {
      await sendPushToUser(driver.user_id, {
        title: '📋 New Order Assigned',
        body:  `You have a new delivery: ${order.order_number} to ${order.recipient_name}`,
        url:   '/driver/orders',
        tag:   `assigned-${order.id}`,
        data:  { orderId: order.id, orderNumber: order.order_number },
      });
    } catch (e) { /* non-blocking */ }
  }

  // Socket
  try {
    const io = getIO();
    io.to(`tenant:${tenantId}`).emit('order:driver-assigned', {
      orderId:     order.id,
      orderNumber: order.order_number,
      driverId:    driver.id,
      driverName:  vars.driver_name,
      timestamp:   new Date().toISOString(),
    });
  } catch (e) { /* non-blocking */ }
}

// ═══════════════════════════════════════════════════════════════
//  Notify: COD collected
// ═══════════════════════════════════════════════════════════════

export async function notifyCODCollected({ order, amount, tenantId }) {
  const vars = buildVars(order, { amount: `AED ${parseFloat(amount).toFixed(2)}` });

  // SMS to client
  if (order.recipient_phone) {
    try {
      const body = interpolate(
        'Cash on delivery of {amount} has been collected for order {order_number}. Thank you!',
        vars
      );
      await sendSMS(order.recipient_phone, body);
      await logNotification({
        tenantId, type: 'sms', recipientPhone: order.recipient_phone,
        templateKey: 'cod_collected', message: body, orderId: order.id, status: 'sent',
      });
    } catch (e) { /* non-blocking */ }
  }

  // Socket broadcast
  try {
    const io = getIO();
    io.to(`tenant:${tenantId}`).emit('order:cod-collected', {
      orderId: order.id, orderNumber: order.order_number,
      amount: parseFloat(amount), timestamp: new Date().toISOString(),
    });
  } catch (e) { /* non-blocking */ }
}

// ═══════════════════════════════════════════════════════════════
//  Notify: Custom / manual notification
// ═══════════════════════════════════════════════════════════════

/**
 * Send a custom notification via one or more channels.
 *
 * @param {Object}  opts
 * @param {string[]} opts.channels  – ['sms', 'email', 'push']
 * @param {string}  opts.phone      – Recipient phone (for SMS)
 * @param {string}  opts.email      – Recipient email
 * @param {string}  opts.message    – Message text
 * @param {string}  [opts.subject]  – Email subject
 * @param {number}  [opts.tenantId]
 * @param {number}  [opts.orderId]
 * @param {number}  [opts.userId]   – Target user for push
 */
export async function sendCustomNotification({ channels = [], phone, email, message, subject, tenantId, orderId, userId }) {
  const results = {};

  if (channels.includes('sms') && phone) {
    try {
      const r = await sendSMS(phone, message);
      results.sms = r;
      await logNotification({
        tenantId, type: 'sms', recipientPhone: phone,
        templateKey: 'custom', message, orderId,
        status: r.success ? 'sent' : 'failed', errorMessage: r.error,
      });
    } catch (e) { results.sms = { success: false, error: e.message }; }
  }

  if (channels.includes('email') && email) {
    try {
      const { sendNotificationEmail } = await import('./email.js');
      const r = await sendNotificationEmail({
        to: email, subject: subject || 'Notification from Trasealla',
        title: subject || 'Notification',
        body: `<p>${message}</p>`,
        tenantId,
      });
      results.email = r;
      await logNotification({
        tenantId, type: 'email', recipientEmail: email,
        templateKey: 'custom', message: subject || message, orderId,
        status: r.success ? 'sent' : 'failed', errorMessage: r.error,
      });
    } catch (e) { results.email = { success: false, error: e.message }; }
  }

  if (channels.includes('push') && userId) {
    try {
      const r = await sendPushToUser(userId, {
        title: subject || 'Notification',
        body:  message,
        url:   orderId ? `/orders/${orderId}` : '/',
      });
      results.push = r;
    } catch (e) { results.push = { success: false, error: e.message }; }
  }

  return results;
}

export default {
  notifyOrderStatus,
  notifyDriverAssigned,
  notifyCODCollected,
  sendCustomNotification,
};
