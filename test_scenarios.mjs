/**
 * Comprehensive Test Suite — Driver Login + Multi-Stop Delivery
 * Run:  node test_scenarios.mjs
 */

const BASE = 'http://localhost:4001/api';
let ADMIN_TOKEN = '';
let DRIVER_TOKEN = '';
let TEST_ORDER_ID = null;
let STOP_IDS = [];

const results = { passed: 0, failed: 0, bugs: [] };

async function req(method, path, body = null, token = ADMIN_TOKEN) {
  const opts = {
    method,
    headers: { 'Content-Type': 'application/json' },
  };
  if (token) opts.headers['Authorization'] = `Bearer ${token}`;
  if (body) opts.body = JSON.stringify(body);
  try {
    const res = await fetch(`${BASE}${path}`, opts);
    const json = await res.json().catch(() => ({}));
    return { status: res.status, ...json };
  } catch (err) {
    return { status: 0, error: err.message };
  }
}

function test(name, passed, detail = '') {
  if (passed) {
    results.passed++;
    console.log(`  ✅ ${name}`);
  } else {
    results.failed++;
    results.bugs.push({ name, detail });
    console.log(`  ❌ ${name}${detail ? ' — ' + detail : ''}`);
  }
}

// ═══════════════════════════════════════════════════════════
//  A. DRIVER LOGIN TESTS
// ═══════════════════════════════════════════════════════════
async function testDriverLogin() {
  console.log('\n══════════════════════════════════════');
  console.log('  A. DRIVER LOGIN ENDPOINT TESTS');
  console.log('══════════════════════════════════════');

  console.log('\n--- A1: Validation ---');
  let r = await req('POST', '/auth/driver-login', {});
  test('A1.1 Missing both fields → 400', r.status === 400);

  r = await req('POST', '/auth/driver-login', { username: 'osama9557' });
  test('A1.2 Missing password → 400', r.status === 400);

  r = await req('POST', '/auth/driver-login', { password: 'Driver@123' });
  test('A1.3 Missing username → 400', r.status === 400);

  console.log('\n--- A2: Valid Login ---');
  r = await req('POST', '/auth/driver-login', { username: 'osama9557', password: 'Driver@123' });
  test('A2.1 Driver login by username → 200', r.status === 200 && r.success === true, `status=${r.status}`);
  test('A2.2 Returns token', !!r.token, `token=${r.token ? 'present' : 'missing'}`);
  test('A2.3 Returns user object', !!r.user, `user=${r.user ? 'present' : 'missing'}`);
  test('A2.4 User role is driver', r.user?.role === 'driver', `role=${r.user?.role}`);
  test('A2.5 Returns driver profile', !!r.driver, `driver=${r.driver ? 'present' : 'missing'}`);
  test('A2.6 Driver has stats', r.driver?.active_orders !== undefined, `active_orders=${r.driver?.active_orders}`);
  test('A2.7 Returns tenant info', !!r.user?.tenant, `tenant=${JSON.stringify(r.user?.tenant)?.substring(0, 50)}`);
  if (r.token) DRIVER_TOKEN = r.token;

  console.log('\n--- A3: Login by Email ---');
  r = await req('POST', '/auth/driver-login', { username: 'osama_driver@yopmail.com', password: 'Driver@123' });
  test('A3.1 Driver login by email → 200', r.status === 200 && r.success === true, `status=${r.status}`);

  console.log('\n--- A4: Login by Phone ---');
  r = await req('POST', '/auth/driver-login', { username: '0522200730', password: 'Driver@123' });
  test('A4.1 Driver login by phone → 200', r.status === 200 && r.success === true, `status=${r.status}, msg=${r.message}`);

  console.log('\n--- A5: Wrong Password ---');
  r = await req('POST', '/auth/driver-login', { username: 'osama9557', password: 'WrongPass' });
  test('A5.1 Wrong password → 401', r.status === 401, `status=${r.status}`);

  console.log('\n--- A6: Non-existent User ---');
  r = await req('POST', '/auth/driver-login', { username: 'nonexistent_user', password: 'Test@123' });
  test('A6.1 Non-existent user → 401', r.status === 401, `status=${r.status}`);

  console.log('\n--- A7: Admin Cannot Use Driver Login ---');
  r = await req('POST', '/auth/driver-login', { username: 'admin', password: 'Admin@123' });
  test('A7.1 Admin user cannot use driver-login → 401', r.status === 401, `status=${r.status}`);

  console.log('\n--- A8: Empty Strings ---');
  r = await req('POST', '/auth/driver-login', { username: '', password: '' });
  test('A8.1 Empty strings → 400', r.status === 400, `status=${r.status}`);
}

// ═══════════════════════════════════════════════════════════
//  B. MULTI-STOP DELIVERY TESTS
// ═══════════════════════════════════════════════════════════
async function testMultiStop() {
  console.log('\n══════════════════════════════════════');
  console.log('  B. MULTI-STOP DELIVERY TESTS');
  console.log('══════════════════════════════════════');

  // Login as admin
  let r = await req('POST', '/auth/login', { username: 'admin', password: 'Admin@123' });
  if (r.status === 200 && r.data?.token) {
    ADMIN_TOKEN = r.data.token;
    console.log('  [Admin logged in]');
  } else {
    console.log(`  ⚠️  Admin login failed: status=${r.status}, msg=${r.message}`);
    return;
  }

  // B1 — Create a test order
  console.log('\n--- B1: Create Test Order ---');
  r = await req('POST', '/orders', {
    sender_name: 'Test Sender',
    sender_phone: '0501234567',
    sender_address: 'Dubai Investment Park, Warehouse 10',
    recipient_name: 'Test Recipient',
    recipient_phone: '0509876543',
    recipient_address: 'Jumeirah Beach Residence, Tower A',
    recipient_area: 'JBR',
    recipient_emirate: 'Dubai',
    package_type: 'parcel',
    weight: 2.5,
    payment_method: 'cod',
    cod_amount: 150,
    delivery_fee: 25,
    special_instructions: 'Multi-stop test order',
    driver_id: 1,
  });
  test('B1.1 Create order → 201', r.status === 201, `status=${r.status}, msg=${r.message}`);
  if (r.data?.id || r.data?.order?.id) {
    TEST_ORDER_ID = r.data?.id || r.data?.order?.id;
    console.log(`  [Created order #${TEST_ORDER_ID}]`);
  } else {
    TEST_ORDER_ID = 1;
    console.log(`  [Using existing order #${TEST_ORDER_ID}]`);
  }

  // Assign the order to driver
  await req('PUT', `/orders/${TEST_ORDER_ID}`, { driver_id: 1, status: 'assigned' });

  // B2 — Add stops
  console.log('\n--- B2: Add Stops ---');
  r = await req('POST', `/multi-stop/orders/${TEST_ORDER_ID}/stops`, {
    stops: [
      { address: 'Dubai Mall, Main Entrance', contact_name: 'Alice', contact_phone: '0501111111', stop_type: 'pickup', cod_amount: 50 },
      { address: 'Business Bay, Tower B Floor 8', contact_name: 'Bob', contact_phone: '0502222222', stop_type: 'delivery', cod_amount: 30 },
      { address: 'Downtown Dubai, Burj Khalifa Blvd', contact_name: 'Charlie', contact_phone: '0503333333', stop_type: 'delivery', cod_amount: 20 },
    ]
  });
  test('B2.1 Add 3 stops → 201', r.status === 201, `status=${r.status}, msg=${r.message}`);
  test('B2.2 Returns stop data', Array.isArray(r.data) && r.data.length === 3, `count=${r.data?.length}`);
  test('B2.3 total_stops updated', r.total_stops === 3, `total_stops=${r.total_stops}`);
  if (Array.isArray(r.data)) {
    STOP_IDS = r.data.map(s => s.id);
    console.log(`  [Stop IDs: ${STOP_IDS.join(', ')}]`);
  }

  // B3 — Fetch stops
  console.log('\n--- B3: Fetch Stops ---');
  r = await req('GET', `/multi-stop/orders/${TEST_ORDER_ID}/stops`);
  test('B3.1 Get stops → 200', r.status === 200 && r.success, `status=${r.status}`);
  test('B3.2 Returns order info', !!r.data?.order, `order present=${!!r.data?.order}`);
  test('B3.3 Returns stops array', Array.isArray(r.data?.stops), `is_array=${Array.isArray(r.data?.stops)}`);
  test('B3.4 Stops sorted by sequence',
    r.data?.stops?.length >= 2 && r.data?.stops?.[0]?.sequence_number <= r.data?.stops?.[1]?.sequence_number,
    `seq: ${r.data?.stops?.map(s => s.sequence_number).join(',')}`
  );
  test('B3.5 Order marked as multi-stop', r.data?.order?.is_multi_stop === 1, `is_multi_stop=${r.data?.order?.is_multi_stop}`);

  // B4 — Validation
  console.log('\n--- B4: Validation ---');
  r = await req('POST', `/multi-stop/orders/${TEST_ORDER_ID}/stops`, { stops: [] });
  test('B4.1 Empty stops array → 400', r.status === 400, `status=${r.status}`);

  r = await req('POST', `/multi-stop/orders/${TEST_ORDER_ID}/stops`, {});
  test('B4.2 Missing stops field → 400', r.status === 400, `status=${r.status}`);

  r = await req('POST', `/multi-stop/orders/${TEST_ORDER_ID}/stops`, { stops: [{ contact_name: 'No Address' }] });
  test('B4.3 Stop without address skipped gracefully', r.status === 201, `status=${r.status}`);

  // B5 — Reorder stops
  console.log('\n--- B5: Reorder Stops ---');
  if (STOP_IDS.length >= 3) {
    const reordered = [STOP_IDS[2], STOP_IDS[0], STOP_IDS[1]];
    r = await req('PUT', `/multi-stop/orders/${TEST_ORDER_ID}/stops/reorder`, { stop_ids: reordered });
    test('B5.1 Reorder stops → 200', r.status === 200 && r.success, `status=${r.status}`);
    test('B5.2 Sequences updated', r.data?.[0]?.id === STOP_IDS[2] && r.data?.[0]?.sequence_number === 1,
      `first_stop_id=${r.data?.[0]?.id}, seq=${r.data?.[0]?.sequence_number}`);

    // Reorder back
    await req('PUT', `/multi-stop/orders/${TEST_ORDER_ID}/stops/reorder`, { stop_ids: STOP_IDS });
  }

  r = await req('PUT', `/multi-stop/orders/${TEST_ORDER_ID}/stops/reorder`, { stop_ids: [] });
  test('B5.3 Empty stop_ids → 400', r.status === 400, `status=${r.status}`);

  r = await req('PUT', `/multi-stop/orders/${TEST_ORDER_ID}/stops/reorder`, { stop_ids: [99999] });
  test('B5.4 Invalid stop_id → 400', r.status === 400, `status=${r.status}`);

  // B6 — Edit a stop
  console.log('\n--- B6: Edit Stop ---');
  if (STOP_IDS.length > 0) {
    r = await req('PUT', `/multi-stop/orders/${TEST_ORDER_ID}/stops/${STOP_IDS[0]}`, {
      contact_name: 'Alice Updated',
      special_instructions: 'Ring doorbell twice',
    });
    test('B6.1 Edit pending stop → 200', r.status === 200 && r.success, `status=${r.status}`);
    test('B6.2 Name updated', r.data?.contact_name === 'Alice Updated', `name=${r.data?.contact_name}`);
  }

  // B7 — Non-existent stop
  console.log('\n--- B7: Non-existent Stop ---');
  r = await req('GET', `/multi-stop/orders/99999/stops`);
  test('B7.1 Non-existent order returns empty or 404',
    r.status === 404 || (r.status === 200 && r.data?.stops?.length === 0),
    `status=${r.status}, stops=${r.data?.stops?.length}`);

  r = await req('PUT', `/multi-stop/orders/${TEST_ORDER_ID}/stops/99999`, { contact_name: 'X' });
  test('B7.2 Non-existent stop → 404', r.status === 404, `status=${r.status}`);

  r = await req('DELETE', `/multi-stop/orders/${TEST_ORDER_ID}/stops/99999`);
  test('B7.3 Delete non-existent stop → 404', r.status === 404, `status=${r.status}`);

  // B8 — Status transitions
  console.log('\n--- B8: Stop Status Transitions ---');
  if (STOP_IDS.length >= 3) {
    // pending → arrived
    r = await req('PATCH', `/multi-stop/orders/${TEST_ORDER_ID}/stops/${STOP_IDS[0]}/status`, { status: 'arrived' });
    test('B8.1 pending → arrived', r.status === 200 && r.data?.status === 'arrived', `status=${r.status}, stop=${r.data?.status}`);

    // arrived → completed
    r = await req('PATCH', `/multi-stop/orders/${TEST_ORDER_ID}/stops/${STOP_IDS[0]}/status`, { status: 'completed', signature_url: '/sig/1.png' });
    test('B8.2 arrived → completed', r.status === 200 && r.data?.status === 'completed', `status=${r.status}, stop=${r.data?.status}`);
    test('B8.3 COD auto-collected', r.data?.cod_collected === 1, `cod_collected=${r.data?.cod_collected}`);
    test('B8.4 Progress returned', r.progress?.completed === 1, `progress=${JSON.stringify(r.progress)}`);

    // completed → arrived (FAIL)
    r = await req('PATCH', `/multi-stop/orders/${TEST_ORDER_ID}/stops/${STOP_IDS[0]}/status`, { status: 'arrived' });
    test('B8.5 completed → arrived BLOCKED', r.status === 400, `status=${r.status}`);

    // pending → skipped
    r = await req('PATCH', `/multi-stop/orders/${TEST_ORDER_ID}/stops/${STOP_IDS[1]}/status`, { status: 'skipped' });
    test('B8.6 pending → skipped', r.status === 200, `status=${r.status}`);

    // skipped → pending (retry)
    r = await req('PATCH', `/multi-stop/orders/${TEST_ORDER_ID}/stops/${STOP_IDS[1]}/status`, { status: 'pending' });
    test('B8.7 skipped → pending (retry)', r.status === 200 && r.data?.status === 'pending', `status=${r.status}`);

    // pending → arrived → failed
    await req('PATCH', `/multi-stop/orders/${TEST_ORDER_ID}/stops/${STOP_IDS[1]}/status`, { status: 'arrived' });
    r = await req('PATCH', `/multi-stop/orders/${TEST_ORDER_ID}/stops/${STOP_IDS[1]}/status`, { status: 'failed', failure_reason: 'Nobody home' });
    test('B8.8 arrived → failed', r.status === 200 && r.data?.status === 'failed', `status=${r.status}`);
    test('B8.9 Failure reason saved', r.data?.failure_reason === 'Nobody home', `reason=${r.data?.failure_reason}`);

    // failed → pending
    r = await req('PATCH', `/multi-stop/orders/${TEST_ORDER_ID}/stops/${STOP_IDS[1]}/status`, { status: 'pending' });
    test('B8.10 failed → pending (retry)', r.status === 200, `status=${r.status}`);

    // pending → completed BLOCKED (skip arrived)
    r = await req('PATCH', `/multi-stop/orders/${TEST_ORDER_ID}/stops/${STOP_IDS[1]}/status`, { status: 'completed' });
    test('B8.11 pending → completed BLOCKED', r.status === 400, `status=${r.status}`);

    // Missing status
    r = await req('PATCH', `/multi-stop/orders/${TEST_ORDER_ID}/stops/${STOP_IDS[1]}/status`, {});
    test('B8.12 Missing status → 400', r.status === 400, `status=${r.status}`);
  }

  // B9 — Auto-completion
  console.log('\n--- B9: Auto-completion ---');
  if (STOP_IDS.length >= 3) {
    // Complete stop 2
    await req('PATCH', `/multi-stop/orders/${TEST_ORDER_ID}/stops/${STOP_IDS[1]}/status`, { status: 'arrived' });
    await req('PATCH', `/multi-stop/orders/${TEST_ORDER_ID}/stops/${STOP_IDS[1]}/status`, { status: 'completed' });

    // Complete stop 3
    await req('PATCH', `/multi-stop/orders/${TEST_ORDER_ID}/stops/${STOP_IDS[2]}/status`, { status: 'arrived' });
    r = await req('PATCH', `/multi-stop/orders/${TEST_ORDER_ID}/stops/${STOP_IDS[2]}/status`, { status: 'completed' });
    test('B9.1 Last stop completed', r.status === 200, `status=${r.status}`);
    test('B9.2 Order auto-completed', r.order_auto_completed === true, `auto_completed=${r.order_auto_completed}`);
    test('B9.3 Progress 3/3', r.progress?.completed === 3 && r.progress?.total === 3, `progress=${JSON.stringify(r.progress)}`);

    // Verify order status
    const orderCheck = await req('GET', `/orders/${TEST_ORDER_ID}`);
    test('B9.4 Order status is delivered',
      orderCheck.data?.status === 'delivered' || orderCheck.data?.order?.status === 'delivered',
      `order_status=${orderCheck.data?.status || orderCheck.data?.order?.status}`);
  }

  // B10 — Cannot edit/delete non-pending stops
  console.log('\n--- B10: Edit/Delete Completed Stops ---');
  if (STOP_IDS.length > 0) {
    r = await req('PUT', `/multi-stop/orders/${TEST_ORDER_ID}/stops/${STOP_IDS[0]}`, { contact_name: 'X' });
    test('B10.1 Edit completed stop → 400', r.status === 400, `status=${r.status}`);

    r = await req('DELETE', `/multi-stop/orders/${TEST_ORDER_ID}/stops/${STOP_IDS[0]}`);
    test('B10.2 Delete completed stop → 400', r.status === 400, `status=${r.status}`);
  }

  // B11 — Driver route
  console.log('\n--- B11: Driver Route ---');
  if (DRIVER_TOKEN) {
    r = await req('GET', '/multi-stop/driver/route', null, DRIVER_TOKEN);
    test('B11.1 Driver route → 200', r.status === 200 && r.success, `status=${r.status}, msg=${r.message}`);
    test('B11.2 Route has data', !!r.data, `data=${!!r.data}`);
    test('B11.3 Has route array', Array.isArray(r.data?.route), `is_array=${Array.isArray(r.data?.route)}`);

    r = await req('GET', '/multi-stop/driver/route/summary', null, DRIVER_TOKEN);
    test('B11.4 Route summary → 200', r.status === 200 && r.success, `status=${r.status}, msg=${r.message}`);
    test('B11.5 Has remaining_stops', r.data?.remaining_stops !== undefined, `remaining=${r.data?.remaining_stops}`);
    test('B11.6 Has completed_today', r.data?.completed_today !== undefined, `completed_today=${r.data?.completed_today}`);
    test('B11.7 Has total_cod_to_collect', r.data?.total_cod_to_collect !== undefined, `cod=${r.data?.total_cod_to_collect}`);
  }

  // B12 — Auth required
  console.log('\n--- B12: Auth Required ---');
  r = await req('GET', `/multi-stop/orders/${TEST_ORDER_ID}/stops`, null, null);
  test('B12.1 No token → 401', r.status === 401, `status=${r.status}`);

  r = await req('GET', '/multi-stop/driver/route', null, 'invalid-token-xyz');
  test('B12.2 Invalid token → 401', r.status === 401, `status=${r.status}`);
}

// ═══════════════════════════════════════════════════════════
//  C. ADMIN LOGIN REGRESSION
// ═══════════════════════════════════════════════════════════
async function testAdminLogin() {
  console.log('\n══════════════════════════════════════');
  console.log('  C. ADMIN LOGIN REGRESSION TESTS');
  console.log('══════════════════════════════════════');

  let r = await req('POST', '/auth/login', { username: 'admin', password: 'Admin@123' });
  test('C1 Admin login → 200', r.status === 200 && r.success, `status=${r.status}`);
  test('C2 Returns token', !!r.data?.token, `token=${r.data?.token ? 'present' : 'missing'}`);
  test('C3 Returns user data', !!r.data?.username, `username=${r.data?.username}`);
  test('C4 Returns tenant', !!r.data?.tenant, `tenant=${r.data?.tenant?.name}`);

  if (r.data?.token) {
    const sr = await req('GET', '/auth/session', null, r.data.token);
    test('C5 Session → 200', sr.status === 200 && sr.success, `status=${sr.status}`);
  }

  r = await req('POST', '/auth/login', { username: 'admin', password: 'wrong' });
  test('C6 Wrong admin password → 401', r.status === 401, `status=${r.status}`);
}

// ═══════════════════════════════════════════════════════════
async function main() {
  console.log('╔══════════════════════════════════════════════════════╗');
  console.log('║  TRASEALLO — COMPREHENSIVE TEST SUITE               ║');
  console.log('╚══════════════════════════════════════════════════════╝');

  await testDriverLogin();
  await testMultiStop();
  await testAdminLogin();

  console.log('\n\n╔══════════════════════════════════════════════════════╗');
  console.log('║  TEST RESULTS                                       ║');
  console.log('╠══════════════════════════════════════════════════════╣');
  console.log(`║  ✅ Passed: ${results.passed}`);
  console.log(`║  ❌ Failed: ${results.failed}`);
  console.log(`║  Total:  ${results.passed + results.failed}`);
  console.log('╚══════════════════════════════════════════════════════╝');

  if (results.bugs.length > 0) {
    console.log('\n🐛 BUGS FOUND:');
    console.log('─────────────────────────────────────');
    results.bugs.forEach((bug, i) => {
      console.log(`  ${i + 1}. ${bug.name}`);
      if (bug.detail) console.log(`     Detail: ${bug.detail}`);
    });
  } else {
    console.log('\n🎉 All tests passed! No bugs found.');
  }
}

main().catch(console.error);
