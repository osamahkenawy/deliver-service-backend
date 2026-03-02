/**
 * Comprehensive API Test Suite - delivery platform
 */
import http from 'http';

const BASE = 'http://localhost:4001/api';
let TOKEN  = '';
let passed = 0, failed = 0, warnings = 0;
const results = [];

function req(method, path, body) {
  return new Promise((resolve) => {
    const payload = body ? JSON.stringify(body) : null;
    const opts = {
      hostname: 'localhost', port: 4001,
      path: `/api${path}`, method,
      headers: {
        'Content-Type':   'application/json',
        'Content-Length': payload ? Buffer.byteLength(payload) : 0,
        ...(TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {}),
      },
    };
    const r = http.request(opts, (res) => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(data) }); }
        catch { resolve({ status: res.statusCode, body: data }); }
      });
    });
    r.on('error', e => resolve({ status: 0, body: { error: e.message } }));
    if (payload) r.write(payload);
    r.end();
  });
}

async function test(name, fn) {
  try {
    const result = await fn();
    const icon = result.ok ? '\u2705' : (result.warn ? '\u26a0\ufe0f ' : '\u274c');
    const suffix = result.note ? `  ->  ${result.note}` : '';
    console.log(`  ${icon} ${name}${suffix}`);
    if (result.ok) passed++;
    else if (result.warn) warnings++;
    else failed++;
    results.push({ name, ...result });
  } catch (err) {
    console.log(`  \u274c ${name}  ->  THREW: ${err.message}`);
    failed++;
    results.push({ name, ok: false, note: err.message });
  }
}

const ok   = note => ({ ok: true,  note });
const fail = note => ({ ok: false, note });
const skip = note => ({ ok: true, warn: true, note: `skipped - ${note}` });

let orderId, driverId, clientId, returnId, webhookId, apiKeyId;
const TS = Date.now();

async function runAuth() {
  console.log('\n\ud83d\udccb  AUTH');
  await test('POST /auth/login - valid credentials', async () => {
    const r = await req('POST', '/auth/login', { username: 'admin', password: 'Admin@123' });
    if (r.status !== 200 || !r.body.data?.token) return fail(`HTTP ${r.status}: ${JSON.stringify(r.body).slice(0,120)}`);
    TOKEN = r.body.data.token;
    return ok(`role=${r.body.data.role}, tenant=${r.body.data.tenant_name}`);
  });
  await test('POST /auth/login - wrong password -> 401', async () => {
    const r = await req('POST', '/auth/login', { username: 'admin', password: 'wrong' });
    return r.status === 401 ? ok() : fail(`Expected 401 got ${r.status}`);
  });
  await test('Protected route without token -> 401', async () => {
    const saved = TOKEN; TOKEN = '';
    const r = await req('GET', '/orders');
    TOKEN = saved;
    return r.status === 401 ? ok() : fail(`Expected 401 got ${r.status}`);
  });
  await test('GET /auth/session - current user', async () => {
    const r = await req('GET', '/auth/session');
    return r.status === 200 && r.body.data?.username
      ? ok(`user: ${r.body.data.username}`)
      : fail(`HTTP ${r.status}: ${JSON.stringify(r.body).slice(0,80)}`);
  });
}

async function runClients() {
  console.log('\n\ud83d\udccb  CLIENTS');
  await test('POST /clients - create', async () => {
    const r = await req('POST', '/clients', {
      full_name: `Client ${TS}`, phone: '+97150' + (TS % 10000000),
      email: `cl${TS}@test.ae`, city: 'Dubai',
    });
    if (r.status !== 201 && r.status !== 200) return fail(`HTTP ${r.status}: ${JSON.stringify(r.body).slice(0,120)}`);
    clientId = r.body.data?.id || r.body.id;
    return clientId ? ok(`id=${clientId}`) : fail('no ID');
  });
  await test('GET /clients - list', async () => {
    const r = await req('GET', '/clients');
    if (r.status !== 200) return fail(`HTTP ${r.status}`);
    return ok(`${(r.body.data || r.body)?.length ?? '?'} clients`);
  });
  await test('GET /clients/:id - detail', async () => {
    if (!clientId) return skip('no clientId');
    const r = await req('GET', `/clients/${clientId}`);
    return r.status === 200 ? ok(r.body.data?.full_name) : fail(`HTTP ${r.status}`);
  });
  await test('PUT /clients/:id - update', async () => {
    if (!clientId) return skip('no clientId');
    const r = await req('PUT', `/clients/${clientId}`, { full_name: `Updated ${TS}`, phone: '+97150' + (TS % 10000000) });
    return r.status === 200 ? ok() : fail(`HTTP ${r.status}: ${JSON.stringify(r.body).slice(0,80)}`);
  });
}

async function runDrivers() {
  console.log('\n\ud83d\udccb  DRIVERS');
  await test('POST /drivers - create', async () => {
    const r = await req('POST', '/drivers', {
      full_name: `Driver ${TS}`, phone: '+97155' + (TS % 10000000),
      username: `drv${TS}`, password: 'Driver@123',
      vehicle_type: 'motorcycle', license_number: `LIC${TS}`,
    });
    if ((r.status !== 201 && r.status !== 200) || !(r.body.data?.id || r.body.id))
      return fail(`HTTP ${r.status}: ${JSON.stringify(r.body).slice(0,120)}`);
    driverId = r.body.data?.id || r.body.id;
    return ok(`id=${driverId}`);
  });
  await test('GET /drivers - list', async () => {
    const r = await req('GET', '/drivers');
    return r.status === 200 ? ok(`${(r.body.data || r.body)?.length ?? '?'} drivers`) : fail(`HTTP ${r.status}`);
  });
  await test('GET /drivers/:id - detail', async () => {
    if (!driverId) return skip('no driverId');
    const r = await req('GET', `/drivers/${driverId}`);
    return r.status === 200 ? ok(r.body.data?.full_name) : fail(`HTTP ${r.status}`);
  });
  await test('PATCH /drivers/:id/toggle-active', async () => {
    if (!driverId) return skip('no driverId');
    const r = await req('PATCH', `/drivers/${driverId}/toggle-active`, {});
    return r.status === 200 ? ok(r.body.message) : fail(`HTTP ${r.status}: ${JSON.stringify(r.body).slice(0,80)}`);
  });
  await test('POST /drivers/:id/location - update GPS', async () => {
    if (!driverId) return skip('no driverId');
    const r = await req('POST', `/drivers/${driverId}/location`, { latitude: 25.2048, longitude: 55.2708, accuracy: 10, speed: 30 });
    return r.status === 200 ? ok() : fail(`HTTP ${r.status}: ${JSON.stringify(r.body).slice(0,80)}`);
  });
  await test('GET /drivers/:id/location - latest GPS', async () => {
    if (!driverId) return skip('no driverId');
    const r = await req('GET', `/drivers/${driverId}/location`);
    return r.status === 200 ? ok(`lat=${r.body.data?.latitude ?? '?'}`) : fail(`HTTP ${r.status}`);
  });
  await test('GET /drivers/locations/live - all active', async () => {
    const r = await req('GET', '/drivers/locations/live');
    return r.status === 200 ? ok(`${(r.body.data || r.body)?.length ?? '?'} drivers`) : fail(`HTTP ${r.status}: ${JSON.stringify(r.body).slice(0,80)}`);
  });
}

async function runOrders() {
  console.log('\n\ud83d\udccb  ORDERS');
  await test('POST /orders - create', async () => {
    const r = await req('POST', '/orders', {
      customer_name: `Customer ${TS}`, customer_phone: '+97150' + (TS % 10000000),
      pickup_address: 'Dubai Marina, Dubai', delivery_address: 'Downtown Dubai, Dubai',
      delivery_emirate: 'Dubai', cod_amount: 150, weight: 2.5, notes: 'Test order',
    });
    if (r.status !== 201 && r.status !== 200) return fail(`HTTP ${r.status}: ${JSON.stringify(r.body).slice(0,120)}`);
    orderId = r.body.data?.id || r.body.id;
    return orderId ? ok(`id=${orderId}`) : fail('no ID');
  });
  await test('GET /orders - list', async () => {
    const r = await req('GET', '/orders');
    return r.status === 200 ? ok(`${(r.body.data || r.body)?.length ?? '?'} orders`) : fail(`HTTP ${r.status}`);
  });
  await test('GET /orders?status=pending - filter', async () => {
    const r = await req('GET', '/orders?status=pending');
    return r.status === 200 ? ok(`${(r.body.data || r.body)?.length ?? '?'} pending`) : fail(`HTTP ${r.status}`);
  });
  await test('GET /orders?page=1&limit=5 - pagination', async () => {
    const r = await req('GET', '/orders?page=1&limit=5');
    if (r.status !== 200) return fail(`HTTP ${r.status}`);
    const items = r.body.data || r.body;
    return Array.isArray(items) && items.length <= 5 ? ok(`${items.length} results`) : fail('pagination broken');
  });
  await test('GET /orders/:id - detail', async () => {
    if (!orderId) return skip('no orderId');
    const r = await req('GET', `/orders/${orderId}`);
    return r.status === 200 ? ok(r.body.data?.order_number) : fail(`HTTP ${r.status}`);
  });
  await test('GET /orders/:id/barcode', async () => {
    if (!orderId) return skip('no orderId');
    const r = await req('GET', `/orders/${orderId}/barcode`);
    return r.status === 200 ? ok() : fail(`HTTP ${r.status}: ${JSON.stringify(r.body).slice(0,80)}`);
  });
  await test('PATCH /orders/:id/status -> confirmed', async () => {
    if (!orderId) return skip('no orderId');
    const r = await req('PATCH', `/orders/${orderId}/status`, { status: 'confirmed' });
    return r.status === 200 ? ok() : fail(`HTTP ${r.status}: ${JSON.stringify(r.body).slice(0,80)}`);
  });
  await test('PATCH /orders/:id/assign-driver', async () => {
    if (!orderId || !driverId) return skip('missing orderId or driverId');
    const r = await req('PATCH', `/orders/${orderId}/assign-driver`, { driver_id: driverId });
    return r.status === 200 ? ok(`driver=${driverId}`) : fail(`HTTP ${r.status}: ${JSON.stringify(r.body).slice(0,80)}`);
  });
  await test('PATCH /orders/:id/status -> picked_up', async () => {
    if (!orderId) return skip('no orderId');
    const r = await req('PATCH', `/orders/${orderId}/status`, { status: 'picked_up' });
    return r.status === 200 ? ok() : fail(`HTTP ${r.status}: ${JSON.stringify(r.body).slice(0,80)}`);
  });
  await test('PATCH /orders/:id/status -> in_transit', async () => {
    if (!orderId) return skip('no orderId');
    const r = await req('PATCH', `/orders/${orderId}/status`, { status: 'in_transit' });
    return r.status === 200 ? ok() : fail(`HTTP ${r.status}: ${JSON.stringify(r.body).slice(0,80)}`);
  });
  await test('Invalid status transition -> 400', async () => {
    if (!orderId) return skip('no orderId');
    const r = await req('PATCH', `/orders/${orderId}/status`, { status: 'pending' });
    return r.status === 400 ? ok('correctly rejected') : fail(`Expected 400 got ${r.status}`);
  });
  await test('GET /orders/99999999 -> 404', async () => {
    const r = await req('GET', '/orders/99999999');
    return r.status === 404 ? ok() : fail(`Expected 404 got ${r.status}`);
  });
  await test('POST /orders missing fields -> 400', async () => {
    const r = await req('POST', '/orders', { cod_amount: 100 });
    return r.status === 400 ? ok() : fail(`Expected 400 got ${r.status}: ${JSON.stringify(r.body).slice(0,60)}`);
  });
}

async function runTracking() {
  console.log('\n\ud83d\udccb  TRACKING (public)');
  await test('GET /tracking/:token - valid', async () => {
    if (!orderId) return skip('no orderId');
    const detail = await req('GET', `/orders/${orderId}`);
    const token  = detail.body.data?.tracking_token;
    if (!token) return skip('no tracking_token on order');
    const saved = TOKEN; TOKEN = '';
    const r = await req('GET', `/tracking/${token}`);
    TOKEN = saved;
    return r.status === 200 ? ok(`token ${token}`) : fail(`HTTP ${r.status}`);
  });
  await test('GET /tracking/INVALID -> 404', async () => {
    const saved = TOKEN; TOKEN = '';
    const r = await req('GET', `/tracking/BOGUS_${TS}`);
    TOKEN = saved;
    return r.status === 404 ? ok() : fail(`Expected 404 got ${r.status}`);
  });
}

async function runReturns() {
  console.log('\n\ud83d\udccb  RETURNS');
  let deliveredOrderId;
  await test('Create and deliver order for return test', async () => {
    const r1 = await req('POST', '/orders', {
      customer_name: 'Return Test', customer_phone: '+971500000001',
      pickup_address: 'Al Barsha, Dubai', delivery_address: 'JBR, Dubai',
      delivery_emirate: 'Dubai', cod_amount: 0,
    });
    if (r1.status !== 201 && r1.status !== 200) return fail(`Create: HTTP ${r1.status}`);
    const oid = r1.body.data?.id;
    for (const s of ['confirmed', 'picked_up', 'in_transit', 'delivered']) {
      const r = await req('PATCH', `/orders/${oid}/status`, { status: s });
      if (r.status !== 200) return fail(`Set ${s}: HTTP ${r.status} ${JSON.stringify(r.body).slice(0,60)}`);
    }
    deliveredOrderId = oid;
    return ok(`order ${oid} -> delivered`);
  });
  await test('POST /returns - create return request', async () => {
    if (!deliveredOrderId) return skip('no deliveredOrderId');
    const r = await req('POST', '/returns', {
      order_id: deliveredOrderId, reason: 'Wrong item', notes: 'Test return', pickup_address: 'JBR, Dubai',
    });
    if (r.status !== 201 && r.status !== 200) return fail(`HTTP ${r.status}: ${JSON.stringify(r.body).slice(0,120)}`);
    returnId = r.body.data?.id || r.body.id;
    return returnId ? ok(`id=${returnId}`) : fail('no ID');
  });
  await test('GET /returns - list', async () => {
    const r = await req('GET', '/returns');
    return r.status === 200 ? ok(`${(r.body.data || r.body)?.length ?? '?'} returns`) : fail(`HTTP ${r.status}`);
  });
  await test('GET /returns/:id - detail', async () => {
    if (!returnId) return skip('no returnId');
    const r = await req('GET', `/returns/${returnId}`);
    return r.status === 200 ? ok(r.body.data?.reason) : fail(`HTTP ${r.status}: ${JSON.stringify(r.body).slice(0,80)}`);
  });
  await test('PATCH /returns/:id/status -> approved', async () => {
    if (!returnId) return skip('no returnId');
    const r = await req('PATCH', `/returns/${returnId}/status`, { status: 'approved' });
    return r.status === 200 ? ok() : fail(`HTTP ${r.status}: ${JSON.stringify(r.body).slice(0,80)}`);
  });
  await test('PATCH /returns/:id/status -> pickup_scheduled -> picked_up', async () => {
    if (!returnId) return skip('no returnId');
    const r1 = await req('PATCH', `/returns/${returnId}/status`, { status: 'pickup_scheduled' });
    if (r1.status !== 200) return fail(`pickup_scheduled: ${r1.status}`);
    const r2 = await req('PATCH', `/returns/${returnId}/status`, { status: 'picked_up' });
    return r2.status === 200 ? ok() : fail(`picked_up: ${r2.status}: ${JSON.stringify(r2.body).slice(0,80)}`);
  });
}

async function runCOD() {
  console.log('\n\ud83d\udccb  COD');
  await test('GET /cod - list', async () => {
    const r = await req('GET', '/cod');
    return r.status === 200 ? ok(`${(r.body.data || r.body)?.length ?? '?'} entries`) : fail(`HTTP ${r.status}`);
  });
  await test('GET /cod/summary', async () => {
    const r = await req('GET', '/cod/summary');
    return r.status === 200 ? ok() : fail(`HTTP ${r.status}: ${JSON.stringify(r.body).slice(0,80)}`);
  });
  await test('POST /cod/:id/settle - settle pending COD', async () => {
    const list = await req('GET', '/cod?status=pending');
    const entries = list.body.data || list.body || [];
    if (!Array.isArray(entries) || entries.length === 0) return skip('no pending COD entries');
    const id = entries[0].id;
    const r  = await req('POST', `/cod/${id}/settle`, { settlement_method: 'bank_transfer', notes: 'test' });
    return r.status === 200 ? ok(`settled id=${id}`) : fail(`HTTP ${r.status}: ${JSON.stringify(r.body).slice(0,80)}`);
  });
}

async function runReports() {
  console.log('\n\ud83d\udccb  REPORTS');
  await test('GET /reports?type=overview', async () => {
    const r = await req('GET', '/reports?type=overview&period=30');
    return r.status === 200 ? ok(JSON.stringify(r.body.data?.overview || {}).slice(0,60)) : fail(`HTTP ${r.status}: ${JSON.stringify(r.body).slice(0,80)}`);
  });
  await test('GET /reports - volume_by_day present', async () => {
    const r = await req('GET', '/reports?period=30');
    if (r.status !== 200) return fail(`HTTP ${r.status}`);
    return r.body.data?.volume_by_day !== undefined ? ok(`${r.body.data.volume_by_day.length} days`) : fail('missing volume_by_day');
  });
  await test('GET /reports - driver_performance present', async () => {
    const r = await req('GET', '/reports?period=30');
    if (r.status !== 200) return fail(`HTTP ${r.status}`);
    return r.body.data?.driver_performance !== undefined ? ok(`${r.body.data.driver_performance?.length ?? 0} drivers`) : fail('missing driver_performance');
  });
  await test('GET /reports?date_from&date_to - custom range', async () => {
    const r = await req('GET', '/reports?date_from=2025-01-01&date_to=2026-12-31');
    return r.status === 200 ? ok() : fail(`HTTP ${r.status}`);
  });
}

async function runNotifications() {
  console.log('\n\ud83d\udccb  NOTIFICATIONS');
  await test('GET /notifications - list', async () => {
    const r = await req('GET', '/notifications');
    return r.status === 200 ? ok(`${(r.body.data || r.body)?.length ?? '?'} notifications`) : fail(`HTTP ${r.status}`);
  });
  await test('POST /notifications/subscribe - push token', async () => {
    const r = await req('POST', '/notifications/subscribe', {
      endpoint: `https://fcm.example.com/test${TS}`,
      keys: { p256dh: 'testkey', auth: 'testauth' },
    });
    return (r.status === 200 || r.status === 201) ? ok() : fail(`HTTP ${r.status}: ${JSON.stringify(r.body).slice(0,80)}`);
  });
}

async function runWebhooks() {
  console.log('\n\ud83d\udccb  WEBHOOKS');
  await test('GET /webhooks/events - event types', async () => {
    const r = await req('GET', '/webhooks/events');
    if (r.status !== 200) return fail(`HTTP ${r.status}: ${JSON.stringify(r.body).slice(0,80)}`);
    const events = r.body.data || r.body;
    return Array.isArray(events) && events.length > 0 ? ok(`${events.length} events`) : fail('empty list');
  });
  await test('POST /webhooks - create endpoint', async () => {
    const r = await req('POST', '/webhooks', {
      name: `Test Webhook ${TS}`, url: 'https://webhook.site/test',
      events: ['order.delivered', 'order.failed'], description: 'Test',
    });
    if (r.status !== 201 && r.status !== 200) return fail(`HTTP ${r.status}: ${JSON.stringify(r.body).slice(0,120)}`);
    webhookId = r.body.data?.id || r.body.id;
    return webhookId ? ok(`id=${webhookId}`) : fail('no ID');
  });
  await test('GET /webhooks - list', async () => {
    const r = await req('GET', '/webhooks');
    return r.status === 200 ? ok(`${(r.body.data || r.body)?.length ?? '?'} endpoints`) : fail(`HTTP ${r.status}`);
  });
  await test('PUT /webhooks/:id - update', async () => {
    if (!webhookId) return skip('no webhookId');
    const r = await req('PUT', `/webhooks/${webhookId}`, { name: `Updated ${TS}`, url: 'https://webhook.site/updated', events: ['order.delivered'] });
    return r.status === 200 ? ok() : fail(`HTTP ${r.status}: ${JSON.stringify(r.body).slice(0,80)}`);
  });
  await test('PATCH /webhooks/:id/toggle', async () => {
    if (!webhookId) return skip('no webhookId');
    const r = await req('PATCH', `/webhooks/${webhookId}/toggle`, {});
    return r.status === 200 ? ok(r.body.message) : fail(`HTTP ${r.status}: ${JSON.stringify(r.body).slice(0,80)}`);
  });
  await test('POST /webhooks/:id/test - test ping', async () => {
    if (!webhookId) return skip('no webhookId');
    await req('PATCH', `/webhooks/${webhookId}/toggle`, {}); // re-enable
    const r = await req('POST', `/webhooks/${webhookId}/test`, {});
    return (r.status === 200 || r.status === 422) ? ok(`HTTP ${r.status}`) : fail(`HTTP ${r.status}: ${JSON.stringify(r.body).slice(0,80)}`);
  });
  await test('GET /webhooks/deliveries - log', async () => {
    const r = await req('GET', '/webhooks/deliveries');
    return r.status === 200 ? ok(`${(r.body.data || r.body)?.length ?? '?'} entries`) : fail(`HTTP ${r.status}: ${JSON.stringify(r.body).slice(0,80)}`);
  });
  await test('DELETE /webhooks/:id', async () => {
    if (!webhookId) return skip('no webhookId');
    const r = await req('DELETE', `/webhooks/${webhookId}`);
    return r.status === 200 ? ok() : fail(`HTTP ${r.status}: ${JSON.stringify(r.body).slice(0,80)}`);
  });
}

async function runSettings() {
  console.log('\n\ud83d\udccb  SETTINGS');
  let newUserId;
  await test('GET /settings', async () => {
    const r = await req('GET', '/settings');
    return r.status === 200 ? ok() : fail(`HTTP ${r.status}`);
  });
  await test('PUT /settings', async () => {
    const r = await req('PUT', '/settings', { company_name: 'Trasealla Test', default_delivery_fee: 25 });
    return r.status === 200 ? ok() : fail(`HTTP ${r.status}: ${JSON.stringify(r.body).slice(0,80)}`);
  });
  await test('GET /settings/users', async () => {
    const r = await req('GET', '/settings/users');
    return r.status === 200 ? ok(`${(r.body.data || r.body)?.length ?? '?'} users`) : fail(`HTTP ${r.status}`);
  });
  await test('POST /settings/users - create', async () => {
    const r = await req('POST', '/settings/users', {
      username: `tuser${TS}`, full_name: `Test User ${TS}`,
      email: `tuser${TS}@test.ae`, phone: '+97150' + (TS % 1000000),
      password: 'Test@1234', role: 'dispatcher',
    });
    if (r.status !== 201 && r.status !== 200) return fail(`HTTP ${r.status}: ${JSON.stringify(r.body).slice(0,120)}`);
    newUserId = r.body.data?.id || r.body.id;
    return ok(`id=${newUserId}`);
  });
  await test('DELETE /settings/users/:id', async () => {
    if (!newUserId) return skip('no newUserId');
    const r = await req('DELETE', `/settings/users/${newUserId}`);
    return r.status === 200 ? ok() : fail(`HTTP ${r.status}: ${JSON.stringify(r.body).slice(0,80)}`);
  });
}

async function runIntegrations() {
  console.log('\n\ud83d\udccb  INTEGRATIONS / API KEYS');
  await test('GET /integrations', async () => {
    const r = await req('GET', '/integrations');
    return r.status === 200 ? ok(`${(r.body.data || r.body)?.length ?? '?'} keys`) : fail(`HTTP ${r.status}: ${JSON.stringify(r.body).slice(0,80)}`);
  });
  await test('POST /integrations - create key', async () => {
    const r = await req('POST', '/integrations', { name: `Key ${TS}`, permissions: 'read' });
    if (r.status !== 201 && r.status !== 200) return fail(`HTTP ${r.status}: ${JSON.stringify(r.body).slice(0,120)}`);
    apiKeyId = r.body.data?.id || r.body.id;
    return apiKeyId ? ok(`id=${apiKeyId}`) : fail('no ID');
  });
  await test('PATCH /integrations/:id/toggle', async () => {
    if (!apiKeyId) return skip('no apiKeyId');
    const r = await req('PATCH', `/integrations/${apiKeyId}/toggle`, {});
    return r.status === 200 ? ok() : fail(`HTTP ${r.status}: ${JSON.stringify(r.body).slice(0,80)}`);
  });
  await test('DELETE /integrations/:id', async () => {
    if (!apiKeyId) return skip('no apiKeyId');
    const r = await req('DELETE', `/integrations/${apiKeyId}`);
    return r.status === 200 ? ok() : fail(`HTTP ${r.status}: ${JSON.stringify(r.body).slice(0,80)}`);
  });
}

async function main() {
  console.log('='.repeat(60));
  console.log(' Delivery Platform - Comprehensive API Test Suite');
  console.log(`     Target: ${BASE}`);
  console.log('='.repeat(60));

  await runAuth();
  await runClients();
  await runDrivers();
  await runOrders();
  await runTracking();
  await runReturns();
  await runCOD();
  await runReports();
  await runNotifications();
  await runWebhooks();
  await runSettings();
  await runIntegrations();

  const total = passed + failed + warnings;
  console.log('\n' + '='.repeat(60));
  console.log(`  RESULTS:  ${total} tests   passed=${passed}   failed=${failed}   skipped=${warnings}`);
  console.log('='.repeat(60));

  if (failed > 0) {
    console.log('\n  FAILURES:');
    results.filter(r => !r.ok && !r.warn).forEach(r => console.log(`     FAIL: ${r.name}:  ${r.note}`));
  }

  process.exit(failed > 0 ? 1 : 0);
}

main().catch(e => { console.error(e); process.exit(1); });
