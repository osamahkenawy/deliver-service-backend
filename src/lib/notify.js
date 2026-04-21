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
import { sendFCMToUser } from './firebase.js';
import { getIO } from './socket.js';

// ─── In-App notification helper ───────────────────────────────
/**
 * Create an in-app notification record for a specific user.
 * These appear in the notification bell dropdown.
 */
export async function createInAppNotification({ tenantId, userId, title, body, type = 'info', icon = '🔔', link = null, orderId = null }) {
  try {
    // ── N7: insert-time dedup ──
    // For order-scoped notifications, suppress if an identical
    // (user_id, order_id, type) row was created in the last hour.
    // Prevents racing crons / endpoints from inserting duplicates.
    if (orderId) {
      try {
        const dup = await query(
          `SELECT id FROM user_notifications
            WHERE user_id = ? AND order_id = ? AND type = ?
              AND created_at > DATE_SUB(NOW(), INTERVAL 1 HOUR)
            LIMIT 1`,
          [userId, orderId, type]
        );
        if (dup && dup.length) {
          return { success: true, id: dup[0].id, deduped: true };
        }
      } catch (_) { /* table or columns may not exist yet — proceed */ }
    }

    const result = await execute(
      `INSERT INTO user_notifications (tenant_id, user_id, title, body, type, icon, link, order_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [tenantId, userId, title, body, type, icon, link || null, orderId || null]
    );

    // Push real-time via Socket.io so UI updates instantly
    try {
      const io = getIO();
      io.to(`user:${userId}`).emit('notification:new', {
        id: result.insertId,
        title, body, type, icon, link, order_id: orderId,
        is_read: false,
        created_at: new Date().toISOString(),
      });
    } catch (_) { /* socket may not be ready */ }

    return { success: true, id: result.insertId };
  } catch (e) {
    console.error('[InApp] Failed to create in-app notification:', e.message);
    return { success: false, error: e.message };
  }
}

// ─── Status metadata ──────────────────────────────────────────
const STATUS_META = {
  pending:    { icon: 'clock',      label: 'Pending',          color: '#f59e0b' },
  confirmed:  { icon: 'check',      label: 'Confirmed',        color: '#10b981' },
  assigned:   { icon: 'user',       label: 'Assigned',          color: '#6366f1' },
  picked_up:  { icon: 'package',    label: 'Picked Up',        color: '#3b82f6' },
  in_transit: { icon: 'truck',      label: 'Out for Delivery',  color: '#f97316' },
  delivered:  { icon: 'delivery',   label: 'Delivered',        color: '#16a34a' },
  failed:     { icon: 'error',      label: 'Delivery Failed',   color: '#dc2626' },
  returned:   { icon: 'returned',   label: 'Returned to Hub',  color: '#8b5cf6' },
  cancelled:  { icon: 'cancelled',  label: 'Cancelled',        color: '#94a3b8' },
};

// ─── SMS templates per status ─────────────────────────────────
const SMS_TEMPLATES = {
  pending:    'Hi {recipient_name}, your order {order_number} has been placed. You can track it here: {tracking_url}',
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
  pending:    'Order {order_number} — Placed Successfully',
  confirmed:  'Order {order_number} Confirmed',
  assigned:   'Driver Assigned to Order {order_number}',
  picked_up:  'Order {order_number} Picked Up',
  in_transit: 'Order {order_number} Out for Delivery',
  delivered:  'Order {order_number} Delivered!',
  failed:     'Delivery Failed — Order {order_number}',
  returned:   'Order {order_number} Returned',
  cancelled:  'Order {order_number} Cancelled',
};

// ─── Push notification templates ──────────────────────────────
const PUSH_TEMPLATES = {
  // For recipient/client
  customer: {
    pending:    { title: 'Order Placed',             body: 'Your order {order_number} has been placed. Track it online!' },
    confirmed:  { title: 'Order Confirmed',         body: 'Your order {order_number} is confirmed.' },
    assigned:   { title: 'Driver Assigned',          body: 'Your order {order_number} has been assigned to {driver_name}.' },
    picked_up:  { title: 'Order Picked Up',          body: '{order_number} has been picked up.' },
    in_transit: { title: 'Out for Delivery',         body: '{order_number} is on its way to you!' },
    delivered:  { title: 'Delivered!',               body: '{order_number} has been delivered.' },
    failed:     { title: 'Delivery Failed',          body: 'We couldn\'t deliver {order_number}.' },
    returned:   { title: 'Order Returned',           body: '{order_number} is returning to hub.' },
  },
  // For driver
  driver: {
    assigned:   { title: 'New Order Assigned',       body: 'You have a new delivery: {order_number} to {recipient_name}.' },
    picked_up:  { title: 'Order Picked Up',          body: 'You picked up {order_number}. Head to the delivery address.' },
    in_transit: { title: 'In Transit',               body: 'You are delivering {order_number}. Drive safely!' },
    delivered:  { title: 'Delivery Complete',         body: 'You delivered {order_number}. Great job!' },
    failed:     { title: 'Delivery Failed',          body: '{order_number} marked as failed. Please report details.' },
    returned:   { title: 'Order Returned',           body: '{order_number} is being returned to hub.' },
    cancelled:  { title: 'Order Cancelled',          body: '{order_number} has been cancelled.' },
  },
  // For admin / ops team
  admin: {
    picked_up:  { title: 'Order Picked Up',          body: '{driver_name} picked up {order_number}.' },
    in_transit: { title: 'Order In Transit',         body: '{driver_name} started delivery of {order_number}.' },
    delivered:  { title: 'Order Delivered',           body: '{driver_name} delivered {order_number}.' },
    failed:     { title: 'Delivery Failed',          body: '{driver_name} marked {order_number} as failed.' },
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
  let base = config.frontendUrl || 'http://localhost:5173';
  // Production safety fallback — never send localhost links in prod emails
  if (process.env.NODE_ENV === 'production' && base.includes('localhost')) {
    base = 'https://delivery.traseallo.com';
  }
  return `${base}/track/${token}`;
}

// ─── Helper: build template vars ──────────────────────────────
function buildVars(order, extra = {}) {
  return {
    recipient_name:     order.recipient_name      || 'Customer',
    order_number:       order.order_number         || '',
    tracking_token:     order.tracking_token       || '',
    tracking_url:       trackingUrl(order.tracking_token),
    driver_name:        order.driver_name          || extra.driver_name || 'your driver',
    driver_phone:       order.driver_phone         || extra.driver_phone || '',
    cod_amount:         order.cod_amount ? `${extra.currency || 'AED'} ${parseFloat(order.cod_amount).toFixed(2)}` : '',
    delivery_fee:       order.delivery_fee ? `${extra.currency || 'AED'} ${parseFloat(order.delivery_fee).toFixed(2)}` : '',
    // Package-level variables
    barcode:            extra.barcode              || order.barcode || '',
    package_number:     extra.package_number       || '',
    package_status:     extra.package_status       || '',
    packages_delivered: extra.packages_delivered != null ? String(extra.packages_delivered) : (order.delivered_packages != null ? String(order.delivered_packages) : ''),
    packages_total:     extra.packages_total != null ? String(extra.packages_total) : (order.total_packages != null ? String(order.total_packages) : ''),
    master_tracking:    order.master_tracking      || order.tracking_token || '',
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
  const [_t] = await query('SELECT currency FROM tenants WHERE id = ?', [tenantId]);
  const currency = _t?.currency || 'AED';
  const vars = buildVars(order, { ...extra, currency });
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
        branding, currency,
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
        const subject  = interpolate(`Order ${order.order_number} — ${meta.label}`, vars);
        const html     = buildOrderStatusEmail({ order, status, trackingUrl: trackingUrl(order.tracking_token), branding, currency });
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
  //  4. Push notification to driver (Web Push + FCM)
  // ──────────────────────────────────────────
  if (PUSH_TEMPLATES.driver[status] && order.driver_id) {
    try {
      // Look up the user_id linked to this driver
      const [driver] = await query('SELECT user_id FROM drivers WHERE id = ?', [order.driver_id]);
      if (driver?.user_id) {
        const t = PUSH_TEMPLATES.driver[status];
        const pushPayload = {
          title: interpolate(t.title, vars),
          body:  interpolate(t.body,  vars),
          url:   '/driver/orders',
          tag:   `order-${order.id}`,
          data:  { orderId: order.id, status, orderNumber: order.order_number },
        };
        // Web Push (browser)
        await sendPushToUser(driver.user_id, pushPayload);
        // FCM (mobile app)
        await sendFCMToUser(driver.user_id, pushPayload).catch(e =>
          console.error('[Notify] FCM (driver) error:', e.message)
        );
      }
    } catch (e) {
      console.error('[Notify] Push (driver) error:', e.message);
    }
  }

  // ──────────────────────────────────────
  //  5. Push notification to admin/ops team (Web Push + FCM)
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
        const pushPayload = {
          title: interpolate(t.title, vars),
          body:  interpolate(t.body,  vars),
          url:   `/orders`,
          tag:   `admin-order-${order.id}`,
          data:  { orderId: order.id, status, orderNumber: order.order_number },
        };
        await sendPushToUser(admin.id, pushPayload).catch(() => {});
        await sendFCMToUser(admin.id, pushPayload).catch(() => {});
      }
    } catch (e) {
      console.error('[Notify] Push (admin) error:', e.message);
    }
  }

  // ──────────────────────────────────────
  //  5b. In-app notifications (driver + admin team)
  // ──────────────────────────────────────
  try {
    // In-app to driver
    if (order.driver_id) {
      const [drv] = await query('SELECT user_id FROM drivers WHERE id = ?', [order.driver_id]);
      if (drv?.user_id) {
        const driverTmpl = PUSH_TEMPLATES.driver[status];
        if (driverTmpl) {
          await createInAppNotification({
            tenantId, userId: drv.user_id,
            title: interpolate(driverTmpl.title, vars),
            body: interpolate(driverTmpl.body, vars),
            type: 'order_update', icon: meta.icon,
            link: '/driver/orders', orderId: order.id,
          });
        }
      }
    }

    // In-app to admin/ops team
    const adminTmpl = PUSH_TEMPLATES.admin[status];
    if (adminTmpl) {
      const adminUsers = await query(
        "SELECT id FROM users WHERE tenant_id = ? AND role IN ('admin','manager','dispatcher') AND id != ?",
        [tenantId, changedBy || 0]
      );
      for (const au of adminUsers) {
        await createInAppNotification({
          tenantId, userId: au.id,
          title: interpolate(adminTmpl.title, vars),
          body: interpolate(adminTmpl.body, vars),
          type: 'order_update', icon: meta.icon,
          link: `/orders`, orderId: order.id,
        }).catch(() => {});
      }
    }
  } catch (e) {
    console.error('[Notify] In-app error:', e.message);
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
  const [_t] = await query('SELECT currency FROM tenants WHERE id = ?', [tenantId]);
  const currency = _t?.currency || 'AED';
  const vars = buildVars(order, {
    driver_name:  driver.full_name || driver.name,
    driver_phone: driver.phone,
    currency,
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
        branding, currency,
      });
      await sendEmail({ to: recipientEmail, subject, html, tenantId });
      await logNotification({
        tenantId, type: 'email', recipientEmail,
        templateKey: 'driver_assigned', message: subject, orderId: order.id,
        driverId: driver.id, status: 'sent',
      });
    } catch (e) { /* non-blocking */ }
  }

  // Push to the driver (Web Push + FCM)
  if (driver.user_id) {
    try {
      const pushPayload = {
        title: 'New Order Assigned',
        body:  `You have a new delivery: ${order.order_number} to ${order.recipient_name}`,
        url:   '/driver/orders',
        tag:   `assigned-${order.id}`,
        data:  { orderId: order.id, orderNumber: order.order_number },
      };
      await sendPushToUser(driver.user_id, pushPayload);
      await sendFCMToUser(driver.user_id, pushPayload).catch(e =>
        console.error('[Notify] FCM (driver assign) error:', e.message)
      );
    } catch (e) { /* non-blocking */ }
  }

  // Email to the DRIVER's own account email
  if (driver.user_id) {
    try {
      const [driverUser] = await query('SELECT email, full_name FROM users WHERE id = ?', [driver.user_id]);
      if (driverUser?.email) {
        const branding = await getTenantBranding(tenantId);
        const { sendNotificationEmail } = await import('./email.js');
        const dispatchDate = new Date().toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
        const dispatchTime = new Date().toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' });
        await sendNotificationEmail({
          to: driverUser.email,
          subject: `New Delivery Assigned — ${order.order_number}`,
          title: 'New Delivery Assignment',
          body: `
            <p>Hi <strong>${driverUser.full_name || 'Driver'}</strong>,</p>
            <p>A new delivery has been assigned to you:</p>
            <table style="width:100%;border-collapse:collapse;margin:16px 0;">
              <tr><td style="padding:8px 12px;border:1px solid #e2e8f0;font-weight:600;background:#f8fafc;width:140px;">Order</td><td style="padding:8px 12px;border:1px solid #e2e8f0;">${order.order_number}</td></tr>
              <tr><td style="padding:8px 12px;border:1px solid #e2e8f0;font-weight:600;background:#f8fafc;">Recipient</td><td style="padding:8px 12px;border:1px solid #e2e8f0;">${order.recipient_name || '—'}</td></tr>
              <tr><td style="padding:8px 12px;border:1px solid #e2e8f0;font-weight:600;background:#f8fafc;">Phone</td><td style="padding:8px 12px;border:1px solid #e2e8f0;">${order.recipient_phone || '—'}</td></tr>
              <tr><td style="padding:8px 12px;border:1px solid #e2e8f0;font-weight:600;background:#f8fafc;">Pickup From</td><td style="padding:8px 12px;border:1px solid #e2e8f0;">${order.pickup_address || order.sender_address || '—'}</td></tr>
              <tr><td style="padding:8px 12px;border:1px solid #e2e8f0;font-weight:600;background:#f8fafc;">Deliver To</td><td style="padding:8px 12px;border:1px solid #e2e8f0;">${order.recipient_address || '—'}</td></tr>
              ${order.cod_amount ? `<tr><td style="padding:8px 12px;border:1px solid #e2e8f0;font-weight:600;background:#f8fafc;">COD Amount</td><td style="padding:8px 12px;border:1px solid #e2e8f0;color:#f97316;font-weight:700;">${currency} ${parseFloat(order.cod_amount).toFixed(2)}</td></tr>` : ''}
              <tr><td style="padding:8px 12px;border:1px solid #e2e8f0;font-weight:600;background:#f8fafc;">Dispatch Date</td><td style="padding:8px 12px;border:1px solid #e2e8f0;">${dispatchDate}</td></tr>
              <tr><td style="padding:8px 12px;border:1px solid #e2e8f0;font-weight:600;background:#f8fafc;">Dispatch Time</td><td style="padding:8px 12px;border:1px solid #e2e8f0;">${dispatchTime}</td></tr>
              ${order.notes ? `<tr><td style="padding:8px 12px;border:1px solid #e2e8f0;font-weight:600;background:#f8fafc;">Notes</td><td style="padding:8px 12px;border:1px solid #e2e8f0;">${order.notes}</td></tr>` : ''}
            </table>
            <p>Please log in to your driver dashboard to view full details and start the delivery.</p>
          `,
          ctaText: 'View My Deliveries',
          ctaUrl: `${config.frontendUrl || 'http://localhost:5173'}/driver/orders`,
          tenantId,
        });
        await logNotification({
          tenantId, type: 'email', recipientEmail: driverUser.email,
          templateKey: 'driver_assignment_email', message: `Driver assignment email for ${order.order_number}`,
          orderId: order.id, driverId: driver.id, userId: driver.user_id, status: 'sent',
        });
      }
    } catch (e) {
      console.error('[Notify] Driver email error:', e.message);
    }
  }

  // In-app notification to the driver
  if (driver.user_id) {
    try {
      const dispatchDateStr = new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
      await createInAppNotification({
        tenantId, userId: driver.user_id,
        title: 'New Delivery Assigned',
        body: `Order ${order.order_number} to ${order.recipient_name || 'customer'}. Pickup from ${order.pickup_address || order.sender_address || 'hub'}. Dispatched: ${dispatchDateStr}${order.cod_amount ? '. COD: ' + currency + ' ' + parseFloat(order.cod_amount).toFixed(2) : ''}`,
        type: 'assignment', icon: 'assignment',
        link: '/driver/orders', orderId: order.id,
      });
    } catch (e) { /* non-blocking */ }
  }

  // In-app notification to admin team
  try {
    const adminUsers = await query(
      "SELECT id FROM users WHERE tenant_id = ? AND role IN ('admin','manager','dispatcher')",
      [tenantId]
    );
    for (const au of adminUsers) {
      await createInAppNotification({
        tenantId, userId: au.id,
        title: 'Driver Assigned',
        body: `${vars.driver_name} assigned to order ${order.order_number}`,
        type: 'assignment', icon: 'assignment',
        link: `/orders`, orderId: order.id,
      }).catch(() => {});
    }
  } catch (e) { /* non-blocking */ }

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
  const [_t] = await query('SELECT currency FROM tenants WHERE id = ?', [tenantId]);
  const currency = _t?.currency || 'AED';
  const vars = buildVars(order, { amount: `${currency} ${parseFloat(amount).toFixed(2)}`, currency });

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
        to: email, subject: subject || 'Notification from Traseallo',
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
      const pushPayload = {
        title: subject || 'Notification',
        body:  message,
        url:   orderId ? `/orders/${orderId}` : '/',
      };
      const r = await sendPushToUser(userId, pushPayload);
      results.push = r;
      // Also send via FCM to mobile devices
      await sendFCMToUser(userId, pushPayload).catch(() => {});
    } catch (e) { results.push = { success: false, error: e.message }; }
  }

  return results;
}

// ═══════════════════════════════════════════════════════════════
//  Notify: Per-package status change (MPS tracking)
// ═══════════════════════════════════════════════════════════════

/**
 * Send notifications when an individual package status changes.
 * Particularly useful for multi-piece shipments: "Package 2/3 delivered".
 *
 * @param {Object}  opts
 * @param {Object}  opts.order        – Parent order row
 * @param {Object}  opts.pkg          – Package row (id, barcode, sequence, status, recipient_name, etc.)
 * @param {string}  opts.newStatus    – The new package status
 * @param {number}  opts.tenantId
 * @param {number}  [opts.changedBy]
 * @param {number}  [opts.delivered]  – Count of delivered packages
 * @param {number}  [opts.total]      – Total packages in the order
 */
export async function notifyPackageStatus({ order, pkg, newStatus, tenantId, changedBy, delivered = 0, total = 0 }) {
  if (!order || !pkg) return;

  const PKG_SMS = {
    picked_up:  'Package {package_number}/{packages_total} of order {order_number} has been picked up. Barcode: {barcode}',
    in_transit: 'Package {package_number}/{packages_total} of order {order_number} is on its way!',
    delivered:  'Package {package_number}/{packages_total} of order {order_number} has been delivered ({packages_delivered}/{packages_total} complete).',
    failed:     'Package {package_number}/{packages_total} of order {order_number} could not be delivered.',
  };

  const template = PKG_SMS[newStatus];
  if (!template) return;

  const recipientPhone = pkg.recipient_phone || order.recipient_phone;
  if (!recipientPhone) return;

  const vars = buildVars(order, {
    barcode: pkg.barcode,
    package_number: String(pkg.sequence || 1),
    package_status: newStatus,
    packages_delivered: String(delivered),
    packages_total: String(total),
    recipient_name: pkg.recipient_name || order.recipient_name || 'Customer',
  });

  try {
    const body = interpolate(template, vars);
    await sendSMS(recipientPhone, body);
    await logNotification({
      tenantId, type: 'sms', recipientPhone,
      templateKey: `package_${newStatus}`, message: body, orderId: order.id,
      status: 'sent',
    });
  } catch (e) {
    console.error('[Notify] Package SMS error:', e.message);
  }

  // Socket.io real-time event for package status
  try {
    const io = getIO();
    io.to(`tenant:${tenantId}`).emit('package:status-changed', {
      packageId: pkg.id,
      packageBarcode: pkg.barcode,
      packageSequence: pkg.sequence,
      orderId: order.id,
      orderNumber: order.order_number,
      status: newStatus,
      delivered,
      total,
      timestamp: new Date().toISOString(),
    });
  } catch (_) { /* socket not ready */ }
}

export default {
  notifyOrderStatus,
  notifyDriverAssigned,
  notifyCODCollected,
  notifyPackageStatus,
  sendCustomNotification,
};
