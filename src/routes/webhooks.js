/**
 * ═══════════════════════════════════════════════════════════════════
 *  Webhooks — Outbound webhook endpoint management + delivery logs
 * ═══════════════════════════════════════════════════════════════════
 *  Routes:
 *    GET    /api/webhooks              — list endpoints
 *    POST   /api/webhooks              — create endpoint
 *    PUT    /api/webhooks/:id          — update endpoint
 *    DELETE /api/webhooks/:id          — delete endpoint
 *    PATCH  /api/webhooks/:id/toggle   — enable / disable
 *    POST   /api/webhooks/:id/test     — send a test ping, or a sample of one event
 *    GET    /api/webhooks/:id/secret   — the signing secret (audited)
 *    GET    /api/webhooks/sample/:event — what an event's POST looks like
 *    GET    /api/webhooks/deliveries   — delivery log (with filter)
 *    POST   /api/webhooks/retry/:deliveryId — retry one delivery
 * ═══════════════════════════════════════════════════════════════════
 */
import express from 'express';
import crypto from 'crypto';
import { query, execute } from '../lib/database.js';
import { authMiddleware } from '../middleware/auth.js';
import { logAudit } from '../lib/audit.js';
import { buildSamplePayload } from '../lib/webhook-dispatcher.js';
import { ensureShipperColumns, shipperOf, shipperName, SHIPPER_EVENTS } from '../lib/shipper-keys.js';

const router = express.Router();
router.use(authMiddleware);

// ── Available event types ─────────────────────────────────────
// Each one is sent (lib/webhook-dispatcher.js). No driver.location: a POST per GPS ping, each
// logged in webhook_deliveries, is too heavy; live position is on the tracking page.
export const WEBHOOK_EVENTS = [
  'order.created',
  'order.confirmed',
  'order.assigned',
  'order.pickup_assigned',
  'order.picked_up',
  'order.in_transit',
  'order.delivery_assigned',
  'order.out_for_delivery',
  'order.delivered',
  'order.failed',
  'order.returned',
  'order.cancelled',
  'driver.assigned',
  'return.created',
  'return.approved',
  'return.picked_up',
  'return.refunded',
  'cod.settled',
];

// ── Auto-create tables if they don't exist (called once at startup) ────
async function ensureWebhookTables() {
  await execute(`
    CREATE TABLE IF NOT EXISTS webhook_endpoints (
      id          INT AUTO_INCREMENT PRIMARY KEY,
      tenant_id   INT NOT NULL,
      name        VARCHAR(100) NOT NULL,
      url         VARCHAR(500) NOT NULL,
      secret      VARCHAR(64)  NOT NULL,
      events      JSON         NOT NULL DEFAULT ('[]'),
      is_active   TINYINT      NOT NULL DEFAULT 1,
      headers     JSON,
      description VARCHAR(255),
      failure_count INT NOT NULL DEFAULT 0,
      last_fired_at DATETIME,
      created_at  DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at  DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_tenant (tenant_id)
    )
  `);

  await execute(`
    CREATE TABLE IF NOT EXISTS webhook_deliveries (
      id           BIGINT AUTO_INCREMENT PRIMARY KEY,
      tenant_id    INT    NOT NULL,
      endpoint_id  INT    NOT NULL,
      event        VARCHAR(60)   NOT NULL,
      payload      JSON          NOT NULL,
      status       ENUM('pending','sent','failed') NOT NULL DEFAULT 'pending',
      http_status  SMALLINT,
      response     TEXT,
      duration_ms  INT,
      attempt      TINYINT NOT NULL DEFAULT 1,
      next_retry_at DATETIME,
      delivered_at  DATETIME,
      created_at   DATETIME DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_endpoint   (endpoint_id),
      INDEX idx_tenant_evt (tenant_id, event),
      INDEX idx_status     (status)
    )
  `);
}

// Run once at startup; then client_id (an endpoint for one shipper's orders, docs/shipper-api-2026-11-23)
ensureWebhookTables().then(() => ensureShipperColumns()).catch(() => {});

/**
 * The shipper an endpoint is for, from the body's client_id: { ok, shipper } (shipper null = every order of the
 * company), or { error } to send back. A shipper's endpoint takes their order events only.
 */
async function endpointShipper(req, events) {
  if (events !== undefined && events !== null && !Array.isArray(events)) {
    return { error: { status: 400, code: 'EVENTS_NOT_A_LIST', message: 'events must be a list of event names' } };
  }
  const raw = req.body?.client_id;
  if (raw === undefined || raw === null || raw === '' || Number(raw) === 0) return { ok: true, shipper: null };
  const shipper = await shipperOf(req.tenantId, raw);
  if (!shipper) return { error: { status: 400, code: 'SHIPPER_NOT_FOUND', message: 'client_id does not match any of your shippers' } };
  const wrong = (Array.isArray(events) ? events : []).filter(e => !SHIPPER_EVENTS.includes(e));
  if (wrong.length) {
    return { error: { status: 400, code: 'EVENT_NOT_FOR_SHIPPER', message: `A shipper's endpoint gets their order events only, not ${wrong.join(', ')}` } };
  }
  return { ok: true, shipper };
}

// ─────────────────────────────────────────────────────────────
// GET /api/webhooks — list endpoints
// ─────────────────────────────────────────────────────────────
router.get('/', async (req, res) => {
  try {
    await ensureShipperColumns();
    // With each endpoint's latest delivery and the last 4 characters of its signing secret
    const endpoints = await query(
      `SELECT e.id, e.name, e.url, e.events, e.is_active, e.description, e.failure_count, e.last_fired_at, e.created_at,
              RIGHT(e.secret, 4) AS secret_last4,
              d.status AS last_status, d.http_status AS last_http_status, d.event AS last_event, d.created_at AS last_delivery_at,
              e.client_id, COALESCE(NULLIF(c.company_name, ''), c.full_name) AS client_name
       FROM webhook_endpoints e
       LEFT JOIN webhook_deliveries d ON d.id = (SELECT MAX(id) FROM webhook_deliveries WHERE endpoint_id = e.id)
       LEFT JOIN clients c ON c.id = e.client_id AND c.tenant_id = e.tenant_id
       WHERE e.tenant_id = ? ORDER BY e.created_at DESC`,
      [req.tenantId]
    );
    // Parse JSON events field
    const enriched = endpoints.map(e => ({
      ...e,
      events: typeof e.events === 'string' ? JSON.parse(e.events) : (e.events || []),
    }));
    return res.json({ success: true, data: enriched });
  } catch (err) {
    console.error('[Webhooks] list error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to fetch webhooks' });
  }
});

// GET /api/webhooks/events — available event types
router.get('/events', (_req, res) => {
  return res.json({ success: true, data: WEBHOOK_EVENTS });
});

// GET /api/webhooks/sample/:event — the POST body an event sends, from the latest matching record
router.get('/sample/:event', async (req, res) => {
  try {
    if (!WEBHOOK_EVENTS.includes(req.params.event)) {
      return res.status(400).json({ success: false, message: 'Unknown event' });
    }
    const sample = await buildSamplePayload(req.tenantId, req.params.event);
    return res.json({ success: true, data: sample.payload, source: sample.source });
  } catch (err) {
    console.error('[Webhooks] sample error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to build the sample' });
  }
});

// GET /api/webhooks/:id/secret — the signing secret, for setting up the receiver (audited)
router.get('/:id/secret', async (req, res) => {
  try {
    const [endpoint] = await query(
      'SELECT id, secret FROM webhook_endpoints WHERE id = ? AND tenant_id = ?',
      [req.params.id, req.tenantId]
    );
    if (!endpoint) return res.status(404).json({ success: false, message: 'Webhook not found' });
    await logAudit({ tenantId: req.tenantId, userId: req.user?.id, action: 'webhook.secret_viewed',
      entityType: 'webhook_endpoint', entityId: endpoint.id, ip: req.ip });
    return res.json({ success: true, data: { secret: endpoint.secret } });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to read the secret' });
  }
});

// ─────────────────────────────────────────────────────────────
// GET /api/webhooks/deliveries — delivery log
// ─────────────────────────────────────────────────────────────
router.get('/deliveries', async (req, res) => {
  try {
    const { endpoint_id, status, event, page = 1, limit = 50 } = req.query;
    const pg  = Math.max(1, parseInt(page, 10) || 1);
    const lim = Math.min(100, parseInt(limit, 10) || 50);
    const offset = (pg - 1) * lim;

    let where = 'WHERE d.tenant_id = ?';
    const params = [req.tenantId];
    if (endpoint_id) { where += ' AND d.endpoint_id = ?'; params.push(endpoint_id); }
    if (status)      { where += ' AND d.status = ?';      params.push(status); }
    if (event)       { where += ' AND d.event = ?';        params.push(event); }

    const [{ total }] = await query(
      `SELECT COUNT(*) as total FROM webhook_deliveries d ${where}`, params
    );
    const rows = await query(
      `SELECT d.*, e.name as endpoint_name, e.url
       FROM webhook_deliveries d
       LEFT JOIN webhook_endpoints e ON d.endpoint_id = e.id
       ${where} ORDER BY d.created_at DESC LIMIT ? OFFSET ?`,
      [...params, lim, offset]
    );
    // Counts by status for every delivery of the tenant (the log's filter chips)
    const counts = await query(
      'SELECT status, COUNT(*) AS n FROM webhook_deliveries WHERE tenant_id = ? GROUP BY status',
      [req.tenantId]
    );
    const summary = { sent: 0, failed: 0, pending: 0 };
    counts.forEach(c => { summary[c.status] = Number(c.n); });
    return res.json({ success: true, data: rows, total, page: pg, limit: lim, summary });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch deliveries' });
  }
});

// ─────────────────────────────────────────────────────────────
// POST /api/webhooks — create endpoint
// ─────────────────────────────────────────────────────────────
router.post('/', async (req, res) => {
  try {
    const { name, url, events = [], description, headers } = req.body;
    if (!name || !url) {
      return res.status(400).json({ success: false, message: 'name and url are required' });
    }
    try { new URL(url); } catch {
      return res.status(400).json({ success: false, message: 'Invalid URL format' });
    }
    const who = await endpointShipper(req, events);
    if (who.error) return res.status(who.error.status).json({ success: false, code: who.error.code, message: who.error.message });
    await ensureShipperColumns();

    const secret = crypto.randomBytes(24).toString('hex');
    const eventsJson = JSON.stringify(Array.isArray(events) ? events : []);
    const headersJson = headers ? JSON.stringify(headers) : null;

    const result = await execute(
      `INSERT INTO webhook_endpoints (tenant_id, name, url, secret, events, description, headers, client_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [req.tenantId, name.trim(), url.trim(), secret, eventsJson, description || null, headersJson, who.shipper ? who.shipper.id : null]
    );
    return res.status(201).json({ success: true, data: { id: result.insertId, name, url, secret, events,
      client_id: who.shipper ? who.shipper.id : null, client_name: who.shipper ? shipperName(who.shipper) : null } });
  } catch (err) {
    console.error('[Webhooks] create error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to create webhook' });
  }
});

// ─────────────────────────────────────────────────────────────
// PUT /api/webhooks/:id — update endpoint
// ─────────────────────────────────────────────────────────────
router.put('/:id', async (req, res) => {
  try {
    const { name, url, events, description, headers } = req.body;
    if (url) {
      try { new URL(url); } catch {
        return res.status(400).json({ success: false, message: 'Invalid URL' });
      }
    }
    await ensureShipperColumns();
    const [existing] = await query(
      'SELECT * FROM webhook_endpoints WHERE id = ? AND tenant_id = ?',
      [req.params.id, req.tenantId]
    );
    if (!existing) return res.status(404).json({ success: false, message: 'Webhook not found' });
    // The shipper it is for: the one sent (client_id, null for the whole company), else the one it has
    const sentShipper = Object.prototype.hasOwnProperty.call(req.body || {}, 'client_id');
    const checkReq = sentShipper ? req : { ...req, body: { client_id: existing.client_id } };
    const nextEvents = events || (typeof existing.events === 'string' ? JSON.parse(existing.events || '[]') : (existing.events || []));
    const who = await endpointShipper(checkReq, nextEvents);
    if (who.error) return res.status(who.error.status).json({ success: false, code: who.error.code, message: who.error.message });

    const updates = [];
    const vals = [];
    if (sentShipper) {
      const next = who.shipper ? who.shipper.id : null;
      updates.push('client_id = ?'); vals.push(next);
      // Another owner (company ↔ shipper, or another shipper): a new signing secret, so the old one signs nothing for them
      if (Number(next || 0) !== Number(existing.client_id || 0)) { updates.push('secret = ?'); vals.push(crypto.randomBytes(24).toString('hex')); }
    }
    if (name)        { updates.push('name = ?');        vals.push(name.trim()); }
    if (url)         { updates.push('url = ?');          vals.push(url.trim()); }
    if (events)      { updates.push('events = ?');       vals.push(JSON.stringify(events)); }
    if (description !== undefined) { updates.push('description = ?'); vals.push(description); }
    if (headers !== undefined)     { updates.push('headers = ?');     vals.push(JSON.stringify(headers)); }

    if (updates.length) {
      await execute(
        `UPDATE webhook_endpoints SET ${updates.join(', ')} WHERE id = ? AND tenant_id = ?`,
        [...vals, req.params.id, req.tenantId]
      );
    }
    return res.json({ success: true, message: 'Webhook updated' });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to update webhook' });
  }
});

// ─────────────────────────────────────────────────────────────
// DELETE /api/webhooks/:id
// ─────────────────────────────────────────────────────────────
router.delete('/:id', async (req, res) => {
  try {
    const [existing] = await query(
      'SELECT id FROM webhook_endpoints WHERE id = ? AND tenant_id = ?',
      [req.params.id, req.tenantId]
    );
    if (!existing) return res.status(404).json({ success: false, message: 'Webhook not found' });
    await execute('DELETE FROM webhook_endpoints WHERE id = ? AND tenant_id = ?', [req.params.id, req.tenantId]);
    return res.json({ success: true, message: 'Webhook deleted' });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to delete webhook' });
  }
});

// ─────────────────────────────────────────────────────────────
// PATCH /api/webhooks/:id/toggle — enable / disable
// ─────────────────────────────────────────────────────────────
router.patch('/:id/toggle', async (req, res) => {
  try {
    const [existing] = await query(
      'SELECT id, is_active FROM webhook_endpoints WHERE id = ? AND tenant_id = ?',
      [req.params.id, req.tenantId]
    );
    if (!existing) return res.status(404).json({ success: false, message: 'Webhook not found' });
    const newVal = existing.is_active ? 0 : 1;
    await execute('UPDATE webhook_endpoints SET is_active = ? WHERE id = ? AND tenant_id = ?', [newVal, req.params.id, req.tenantId]);
    return res.json({ success: true, is_active: newVal === 1 });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to toggle webhook' });
  }
});

// ─────────────────────────────────────────────────────────────
// POST /api/webhooks/:id/test — send a test ping
// ─────────────────────────────────────────────────────────────
router.post('/:id/test', async (req, res) => {
  try {
    const [endpoint] = await query(
      'SELECT * FROM webhook_endpoints WHERE id = ? AND tenant_id = ?',
      [req.params.id, req.tenantId]
    );
    if (!endpoint) return res.status(404).json({ success: false, message: 'Webhook not found' });

    // { event } sends a sample of that event (marked test: true) so the receiver can map its fields
    const { event } = req.body || {};
    if (event && !WEBHOOK_EVENTS.includes(event)) {
      return res.status(400).json({ success: false, message: 'Unknown event' });
    }
    // A shipper's endpoint: their order events only, and a sample from their own orders
    if (event && endpoint.client_id && !SHIPPER_EVENTS.includes(event)) {
      return res.status(400).json({ success: false, code: 'EVENT_NOT_FOR_SHIPPER', message: 'A shipper\'s endpoint gets their order events only' });
    }
    const sample = event ? await buildSamplePayload(req.tenantId, event, endpoint.client_id || null) : null;
    const payload = sample
      ? { ...sample.payload, test: true }
      : {
          event: 'webhook.test',
          timestamp: new Date().toISOString(),
          data: { message: 'This is a test ping from Traseallo', endpoint_id: endpoint.id },
        };

    const result = await deliverWebhook({ endpoint, event: payload.event, payload, tenantId: req.tenantId });
    return res.json({ success: true, result });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Test delivery failed: ' + err.message });
  }
});

// ─────────────────────────────────────────────────────────────
// POST /api/webhooks/retry/:deliveryId — retry failed delivery
// ─────────────────────────────────────────────────────────────
router.post('/retry/:deliveryId', async (req, res) => {
  try {
    const [delivery] = await query(
      `SELECT d.*, e.url, e.secret, e.headers, e.id AS ep_id
       FROM webhook_deliveries d
       JOIN webhook_endpoints e ON d.endpoint_id = e.id
       WHERE d.id = ? AND d.tenant_id = ?`,
      [req.params.deliveryId, req.tenantId]
    );
    if (!delivery) return res.status(404).json({ success: false, message: 'Delivery not found' });

    const payload = typeof delivery.payload === 'string'
      ? JSON.parse(delivery.payload) : delivery.payload;

    const result = await deliverWebhook({
      endpoint: { id: delivery.ep_id, url: delivery.url, secret: delivery.secret, headers: delivery.headers },
      event: delivery.event,
      payload,
      tenantId: req.tenantId,
      deliveryId: delivery.id,
      isRetry: true,
    });
    return res.json({ success: true, result });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Retry failed: ' + err.message });
  }
});

// ═════════════════════════════════════════════════════════════
//  WEBHOOK DELIVERY ENGINE
//  Used internally by routes above AND by webhook-dispatcher.js
// ═════════════════════════════════════════════════════════════

/**
 * deliverWebhook  —  sends one HTTP POST to one endpoint URL
 * Computes HMAC-SHA256 signature, logs result to webhook_deliveries.
 */
export async function deliverWebhook({ endpoint, event, payload, tenantId, deliveryId, isRetry = false }) {
  // An endpoint that belongs to one shipper (docs/shipper-api-2026-11-23) only ever gets that shipper's order events, whoever
  // calls this (the dispatcher, a test, a retry of an older delivery made before the endpoint changed hands)
  let owner = endpoint?.client_id;
  if (owner === undefined && endpoint?.id) {
    owner = await query('SELECT * FROM webhook_endpoints WHERE id = ?', [endpoint.id]).then(([e]) => e?.client_id ?? null).catch(() => null);
  }
  if (owner && event !== 'webhook.test') {
    const theirs = SHIPPER_EVENTS.includes(event) && Number(payload?.data?.client_id) === Number(owner);
    if (!theirs) {
      console.warn(`[Webhook] ${event} not sent to endpoint ${endpoint.id}: it belongs to shipper ${owner}`);
      return { status: 'skipped', httpStatus: null, durationMs: 0, response: 'This endpoint gets one shipper\'s order events only' };
    }
  }
  const body = JSON.stringify(payload);
  const sig  = crypto.createHmac('sha256', endpoint.secret || '').update(body).digest('hex');

  const headers = {
    'Content-Type': 'application/json',
    'X-Traseallo-Event':     event,
    'X-Traseallo-Signature': `sha256=${sig}`,
    'X-Traseallo-Timestamp': String(Date.now()),
    'User-Agent': 'Traseallo-Webhook/1.0',
    ...((endpoint.headers && typeof endpoint.headers === 'string'
      ? JSON.parse(endpoint.headers) : (endpoint.headers || {}))),
  };

  const startTime = Date.now();
  let httpStatus = null;
  let responseText = '';
  let status = 'failed';

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000); // 10s timeout

    const resp = await fetch(endpoint.url, {
      method: 'POST',
      headers,
      body,
      signal: controller.signal,
    });
    clearTimeout(timeout);

    httpStatus = resp.status;
    responseText = await resp.text().catch(() => '');
    status = httpStatus >= 200 && httpStatus < 300 ? 'sent' : 'failed';
  } catch (err) {
    responseText = err.message;
    status = 'failed';
  }

  const durationMs = Date.now() - startTime;

  try {
    await ensureWebhookTables();
    if (deliveryId && isRetry) {
      await execute(
        `UPDATE webhook_deliveries
         SET status = ?, http_status = ?, response = ?, duration_ms = ?,
             attempt = attempt + 1, delivered_at = IF(? = 'sent', NOW(), NULL)
         WHERE id = ?`,
        [status, httpStatus, responseText?.slice(0, 1000), durationMs, status, deliveryId]
      );
    } else {
      await execute(
        `INSERT INTO webhook_deliveries (tenant_id, endpoint_id, event, payload, status, http_status, response, duration_ms, delivered_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, IF(? = 'sent', NOW(), NULL))`,
        [tenantId, endpoint.id || null, event, JSON.stringify(payload),
         status, httpStatus, responseText?.slice(0, 1000), durationMs, status]
      );
    }

    // Update endpoint last_fired_at + failure_count
    if (endpoint.id) {
      if (status === 'failed') {
        await execute(
          'UPDATE webhook_endpoints SET last_fired_at = NOW(), failure_count = failure_count + 1 WHERE id = ?',
          [endpoint.id]
        );
      } else {
        await execute(
          'UPDATE webhook_endpoints SET last_fired_at = NOW(), failure_count = 0 WHERE id = ?',
          [endpoint.id]
        );
      }
    }
  } catch (logErr) {
    console.error('[Webhook] Failed to log delivery:', logErr.message);
  }

  return { status, httpStatus, durationMs, response: responseText?.slice(0, 200) };
}

export default router;
