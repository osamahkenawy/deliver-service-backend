/**
 * ══════════════════════════════════════════════
 *  Trasealla Solutions PLATFORM — FULL TEST SUITE
 * ══════════════════════════════════════════════
 */

const BASE = 'http://localhost:4001/api';
let TOKEN = '';
let PASS = 0, FAIL = 0, SKIP = 0;
const RESULTS = [];

// ── Helpers ──────────────────────────────────────
async function api(method, path, body = null, expectStatus = 200) {
  const opts = {
    method,
    headers: { 'Content-Type': 'application/json' },
  };
  if (TOKEN) opts.headers['Authorization'] = `Bearer ${TOKEN}`;
  if (body) opts.body = JSON.stringify(body);

  try {
    const res = await fetch(`${BASE}${path}`, opts);
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data, ok: res.ok };
  } catch (err) {
    return { status: 0, data: { message: err.message }, ok: false };
  }
}

function test(name, passed, detail = '') {
  if (passed) {
    PASS++;
    RESULTS.push({ name, status: '✅ PASS', detail });
  } else {
    FAIL++;
    RESULTS.push({ name, status: '❌ FAIL', detail });
  }
  const icon = passed ? '✅' : '❌';
  console.log(`  ${icon} ${name}${detail ? ' — ' + detail : ''}`);
}

function skip(name, reason) {
  SKIP++;
  RESULTS.push({ name, status: '⏭️ SKIP', detail: reason });
  console.log(`  ⏭️  ${name} — ${reason}`);
}

// ══════════════════════════════════════════════════
//  1. HEALTH CHECK
// ══════════════════════════════════════════════════
console.log('\n═══ 1. HEALTH CHECK ═══');
{
  const r = await api('GET', '/health');
  test('GET /api/health returns 200', r.ok);
  test('Health response has success=true', r.data?.success === true);
  test('Health response has version', !!r.data?.version);
}

// ══════════════════════════════════════════════════
//  2. AUTHENTICATION
// ══════════════════════════════════════════════════
console.log('\n═══ 2. AUTHENTICATION ═══');
{
  // Bad login
  const bad = await api('POST', '/auth/login', { username: 'nobody', password: 'wrong' });
  test('Bad login returns 401', bad.status === 401);

  // Missing fields
  const missing = await api('POST', '/auth/login', {});
  test('Missing fields returns 400', missing.status === 400);

  // Good login
  const good = await api('POST', '/auth/login', { username: 'admin', password: 'Admin@123' });
  test('Valid login returns 200', good.ok, `token=${!!good.data?.data?.token}`);
  test('Login returns user data', !!good.data?.data?.username);

  if (good.data?.data?.token) {
    TOKEN = good.data.data.token;
  } else {
    console.log('  ⚠️  No token — remaining tests will fail');
  }

  // Session check
  const session = await api('GET', '/auth/session');
  test('GET /api/auth/session returns user', session.ok && !!session.data?.data?.username);
}

// ══════════════════════════════════════════════════
//  3. ORDERS
// ══════════════════════════════════════════════════
console.log('\n═══ 3. ORDERS ═══');
let testOrderId = null;
let testOrderNumber = null;
{
  // Stats
  const stats = await api('GET', '/orders/stats');
  test('GET /orders/stats returns data', stats.ok && stats.data?.data?.total !== undefined,
    `total=${stats.data?.data?.total}`);

  // List
  const list = await api('GET', '/orders');
  test('GET /orders returns data array', stats.ok && Array.isArray(list.data?.data),
    `count=${list.data?.data?.length}`);

  // Create
  const create = await api('POST', '/orders', {
    recipient_name: 'Test Recipient',
    recipient_phone: '+971501234567',
    recipient_address: '123 Test Street, Dubai',
    payment_method: 'cod',
    cod_amount: 150,
    delivery_fee: 25,
    order_type: 'standard',
    description: 'Test order from automated test suite',
  });
  test('POST /orders creates order', create.ok && !!create.data?.data?.id,
    `id=${create.data?.data?.id}, order_number=${create.data?.data?.order_number}`);

  if (create.data?.data?.id) {
    testOrderId = create.data.data.id;
    testOrderNumber = create.data.data.order_number;
  }

  // Create validation
  const badCreate = await api('POST', '/orders', { recipient_name: 'No Phone' });
  test('POST /orders validates required fields', badCreate.status === 400);

  // Get by ID
  if (testOrderId) {
    const detail = await api('GET', `/orders/${testOrderId}`);
    test('GET /orders/:id returns order', detail.ok && detail.data?.data?.id === testOrderId);
    test('Order has tracking_token', !!detail.data?.data?.tracking_token);
    test('Order has status_logs array', Array.isArray(detail.data?.data?.status_logs));
  }

  // Filtering
  const filtered = await api('GET', '/orders?status=pending');
  test('GET /orders?status=pending filters', filtered.ok);

  const searched = await api('GET', `/orders?search=${encodeURIComponent('Test')}`);
  test('GET /orders?search=Test returns results', searched.ok);
}

// ══════════════════════════════════════════════════
//  4. ORDER STATUS TRANSITIONS
// ══════════════════════════════════════════════════
console.log('\n═══ 4. ORDER STATUS TRANSITIONS ═══');
{
  if (testOrderId) {
    // pending → confirmed
    const r1 = await api('PATCH', `/orders/${testOrderId}/status`, { status: 'confirmed' });
    test('pending → confirmed', r1.ok, r1.data?.message || '');

    // confirmed → assigned (needs driver)
    const r2 = await api('PATCH', `/orders/${testOrderId}/status`, { status: 'assigned', driver_id: 1 });
    test('confirmed → assigned (with driver)', r2.ok, r2.data?.message || '');

    // assigned → picked_up
    const r3 = await api('PATCH', `/orders/${testOrderId}/status`, { status: 'picked_up' });
    test('assigned → picked_up', r3.ok, r3.data?.message || '');

    // picked_up → in_transit
    const r4 = await api('PATCH', `/orders/${testOrderId}/status`, { status: 'in_transit' });
    test('picked_up → in_transit', r4.ok, r4.data?.message || '');

    // in_transit → delivered
    const r5 = await api('PATCH', `/orders/${testOrderId}/status`, { status: 'delivered' });
    test('in_transit → delivered', r5.ok, r5.data?.message || '');

    // Invalid transition: delivered → pending
    const bad = await api('PATCH', `/orders/${testOrderId}/status`, { status: 'pending' });
    test('delivered → pending is rejected', bad.status === 400);
  } else {
    skip('Status transitions', 'No test order created');
  }
}

// ══════════════════════════════════════════════════
//  5. DRIVERS
// ══════════════════════════════════════════════════
console.log('\n═══ 5. DRIVERS ═══');
let testDriverId = null;
{
  const list = await api('GET', '/drivers');
  test('GET /drivers returns data', list.ok, `count=${list.data?.data?.length || list.data?.drivers?.length || '?'}`);

  const create = await api('POST', '/drivers', {
    full_name: 'Test Driver',
    phone: '+971509999999',
    email: 'testdriver@test.com',
    vehicle_type: 'motorcycle',
    vehicle_plate: 'TEST-999',
    license_number: 'LIC-TEST-001',
  });
  test('POST /drivers creates driver', create.ok, `id=${create.data?.data?.id || create.data?.driver?.id || '?'}`);
  testDriverId = create.data?.data?.id || create.data?.driver?.id;

  if (testDriverId) {
    const detail = await api('GET', `/drivers/${testDriverId}`);
    test('GET /drivers/:id returns driver', detail.ok);
  }
}

// ══════════════════════════════════════════════════
//  6. CLIENTS
// ══════════════════════════════════════════════════
console.log('\n═══ 6. CLIENTS ═══');
let testClientId = null;
{
  const list = await api('GET', '/clients');
  test('GET /clients returns data', list.ok, `count=${list.data?.data?.length || '?'}`);

  const create = await api('POST', '/clients', {
    full_name: 'Test Client Corp',
    phone: '+971508888888',
    email: 'testclient@test.com',
    type: 'business',
    company_name: 'Test Corp Ltd',
    address: '456 Business Ave, Dubai',
  });
  test('POST /clients creates client', create.ok, `id=${create.data?.data?.id || '?'}`);
  testClientId = create.data?.data?.id;
}

// ══════════════════════════════════════════════════
//  7. ZONES
// ══════════════════════════════════════════════════
console.log('\n═══ 7. ZONES ═══');
{
  const list = await api('GET', '/zones');
  test('GET /zones returns data', list.ok, `count=${list.data?.data?.length || '?'}`);
}

// ══════════════════════════════════════════════════
//  8. PRICING
// ══════════════════════════════════════════════════
console.log('\n═══ 8. PRICING ═══');
{
  const list = await api('GET', '/pricing');
  test('GET /pricing returns data', list.ok);
}

// ══════════════════════════════════════════════════
//  9. DISPATCH
// ══════════════════════════════════════════════════
console.log('\n═══ 9. DISPATCH ═══');
{
  const list = await api('GET', '/dispatch');
  test('GET /dispatch returns data', list.ok);
}

// ══════════════════════════════════════════════════
// 10. TRACKING (PUBLIC)
// ══════════════════════════════════════════════════
console.log('\n═══ 10. PUBLIC TRACKING ═══');
{
  // Get a tracking token from an order
  const orders = await api('GET', '/orders?limit=1');
  const trackToken = orders.data?.data?.[0]?.tracking_token;

  if (trackToken) {
    const track = await api('GET', `/tracking/${trackToken}`);
    test('GET /tracking/:token returns order', track.ok, `token=${trackToken}`);
  } else {
    skip('Public tracking', 'No orders with tracking token');
  }

  // Invalid token
  const bad = await api('GET', '/tracking/INVALID_TOKEN_XYZ');
  test('Invalid tracking token returns 404', bad.status === 404);
}

// ══════════════════════════════════════════════════
// 11. NOTIFICATIONS
// ══════════════════════════════════════════════════
console.log('\n═══ 11. NOTIFICATIONS ═══');
{
  const list = await api('GET', '/user-notifications');
  test('GET /user-notifications returns data', list.ok);

  const unread = await api('GET', '/user-notifications/unread-count');
  test('GET /user-notifications/unread-count works', unread.ok,
    `count=${unread.data?.count ?? unread.data?.data?.count ?? '?'}`);
}

// ══════════════════════════════════════════════════
// 12. WALLET
// ══════════════════════════════════════════════════
console.log('\n═══ 12. WALLET ═══');
{
  const r = await api('GET', '/wallet');
  test('GET /wallet returns data', r.ok);
}

// ══════════════════════════════════════════════════
// 13. INVOICES
// ══════════════════════════════════════════════════
console.log('\n═══ 13. INVOICES ═══');
{
  const r = await api('GET', '/invoices');
  test('GET /invoices returns data', r.ok);
}

// ══════════════════════════════════════════════════
// 14. REPORTS
// ══════════════════════════════════════════════════
console.log('\n═══ 14. REPORTS ═══');
{
  const r = await api('GET', '/reports');
  test('GET /reports returns data', r.ok);
}

// ══════════════════════════════════════════════════
// 15. INTEGRATIONS / SETTINGS
// ══════════════════════════════════════════════════
console.log('\n═══ 15. INTEGRATIONS & SETTINGS ═══');
{
  const integ = await api('GET', '/integrations');
  test('GET /integrations returns data', integ.ok);

  const settings = await api('GET', '/settings');
  test('GET /settings returns data', settings.ok);
}

// ══════════════════════════════════════════════════
// 16. STATS
// ══════════════════════════════════════════════════
console.log('\n═══ 16. STATS ═══');
{
  const r = await api('GET', '/stats');
  test('GET /stats returns data', r.ok);
}

// ══════════════════════════════════════════════════
// 17. RETURNS (NEW MODULE)
// ══════════════════════════════════════════════════
console.log('\n═══ 17. RETURNS (NEW) ═══');
let testReturnId = null;
{
  // List (should create table automatically)
  const list = await api('GET', '/returns');
  test('GET /returns returns data', list.ok, `count=${list.data?.returns?.length ?? '?'}`);

  // Create return request
  if (testOrderId) {
    const create = await api('POST', '/returns', {
      order_id: testOrderId,
      reason: 'Wrong item delivered',
      notes: 'Customer received incorrect package',
      pickup_address: '123 Test Street, Dubai',
    });
    test('POST /returns creates return request', create.ok, `returnId=${create.data?.returnId}`);
    testReturnId = create.data?.returnId;
  }

  // Create without required fields
  const bad = await api('POST', '/returns', { notes: 'no order_id' });
  test('POST /returns validates required fields', bad.status === 400);

  // Get return detail
  if (testReturnId) {
    const detail = await api('GET', `/returns/${testReturnId}`);
    test('GET /returns/:id returns detail', detail.ok && detail.data?.returnRequest?.reason === 'Wrong item delivered');
  }

  // Status transitions
  if (testReturnId) {
    // requested → approved
    const r1 = await api('PATCH', `/returns/${testReturnId}/status`, { status: 'approved' });
    test('Return: requested → approved', r1.ok, r1.data?.message || '');

    // approved → pickup_scheduled
    const r2 = await api('PATCH', `/returns/${testReturnId}/status`, { status: 'pickup_scheduled' });
    test('Return: approved → pickup_scheduled', r2.ok, r2.data?.message || '');

    // pickup_scheduled → picked_up
    const r3 = await api('PATCH', `/returns/${testReturnId}/status`, { status: 'picked_up' });
    test('Return: pickup_scheduled → picked_up', r3.ok, r3.data?.message || '');

    // picked_up → received
    const r4 = await api('PATCH', `/returns/${testReturnId}/status`, { status: 'received' });
    test('Return: picked_up → received', r4.ok, r4.data?.message || '');

    // received → refunded
    const r5 = await api('PATCH', `/returns/${testReturnId}/status`, { status: 'refunded' });
    test('Return: received → refunded', r5.ok, r5.data?.message || '');

    // Invalid: refunded → requested
    const bad = await api('PATCH', `/returns/${testReturnId}/status`, { status: 'requested' });
    test('Return: refunded → requested is rejected', bad.status === 400);
  }

  // Test rejection flow with another return
  if (testOrderId) {
    const create2 = await api('POST', '/returns', {
      order_id: testOrderId,
      reason: 'Changed mind',
    });
    if (create2.ok && create2.data?.returnId) {
      const rejId = create2.data.returnId;
      const rej = await api('PATCH', `/returns/${rejId}/status`, { status: 'rejected', notes: 'Item was opened' });
      test('Return: requested → rejected', rej.ok);
    }
  }

  // Filter by status
  const filtered = await api('GET', '/returns?status=refunded');
  test('GET /returns?status=refunded filters', filtered.ok);

  // Search
  const searched = await api('GET', '/returns?search=Wrong');
  test('GET /returns?search works', searched.ok);
}

// ══════════════════════════════════════════════════
// 18. COD (NEW MODULE)
// ══════════════════════════════════════════════════
console.log('\n═══ 18. COD RECONCILIATION (NEW) ═══');
{
  // Summary
  const summary = await api('GET', '/cod/summary');
  test('GET /cod/summary returns data', summary.ok, `drivers=${summary.data?.drivers?.length ?? '?'}`);

  // Settlements list
  const settlements = await api('GET', '/cod/settlements');
  test('GET /cod/settlements returns data', settlements.ok);

  // Settle — try with driver 1
  const settle = await api('POST', '/cod/settle', { driver_id: 1 });
  // May return 400 if no COD orders to settle, which is also valid
  test('POST /cod/settle responds correctly', settle.ok || settle.status === 400,
    settle.data?.message || '');

  // Settle without driver_id
  const bad = await api('POST', '/cod/settle', {});
  test('POST /cod/settle validates driver_id', bad.status === 400);
}

// ══════════════════════════════════════════════════
// 19. DRIVER TRACKING ENDPOINTS
// ══════════════════════════════════════════════════
console.log('\n═══ 19. DRIVER TRACKING ═══');
{
  // These endpoints require a driver profile linked to the user
  // Admin user is NOT a driver, so 400/403 is expected
  const myOrders = await api('GET', '/tracking/my-orders');
  test('GET /tracking/my-orders rejects non-driver', [400, 403, 404].includes(myOrders.status));

  const startTrip = await api('POST', '/tracking/start-trip', { order_ids: [] });
  test('POST /tracking/start-trip rejects non-driver', [400, 403, 404].includes(startTrip.status));
}

// ══════════════════════════════════════════════════
// 20. ERROR HANDLING
// ══════════════════════════════════════════════════
console.log('\n═══ 20. ERROR HANDLING ═══');
{
  // 404 endpoint
  const notFound = await api('GET', '/nonexistent-endpoint');
  test('Unknown endpoint returns 404', notFound.status === 404);

  // 401 without token
  const oldToken = TOKEN;
  TOKEN = '';
  const unauth = await api('GET', '/orders');
  test('Request without token returns 401', unauth.status === 401);
  TOKEN = oldToken;

  // Invalid token
  const badToken = TOKEN;
  TOKEN = 'invalid.jwt.token';
  const invalidAuth = await api('GET', '/orders');
  test('Request with bad token returns 401', invalidAuth.status === 401);
  TOKEN = badToken;

  // Non-existent order
  const noOrder = await api('GET', '/orders/999999');
  test('GET /orders/999999 returns 404', noOrder.status === 404);

  // Non-existent return
  const noReturn = await api('GET', '/returns/999999');
  test('GET /returns/999999 returns 404', noReturn.status === 404);
}

// ══════════════════════════════════════════════════
//  SUMMARY
// ══════════════════════════════════════════════════
console.log('\n' + '═'.repeat(55));
console.log(`  TOTAL: ${PASS + FAIL + SKIP}  |  ✅ PASS: ${PASS}  |  ❌ FAIL: ${FAIL}  |  ⏭️ SKIP: ${SKIP}`);
console.log('═'.repeat(55));

if (FAIL > 0) {
  console.log('\n  Failed tests:');
  RESULTS.filter(r => r.status === '❌ FAIL').forEach(r => {
    console.log(`    ❌ ${r.name}${r.detail ? ' — ' + r.detail : ''}`);
  });
}

console.log('');
process.exit(FAIL > 0 ? 1 : 0);
