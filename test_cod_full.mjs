/**
 * Full COD Module Test
 * Tests: login → create COD order → assign driver → deliver → verify cod_collected → settlement
 */
import 'dotenv/config';

const BASE = 'http://localhost:4001/api';
let TOKEN = '';
let DRIVER_TOKEN = '';
let testOrderId = null;
let testOrderNumber = '';
let testTrackingToken = '';
let testDriverId = null;

const pass = (msg) => console.log(`  ✅ ${msg}`);
const fail = (msg) => { console.log(`  ❌ ${msg}`); };
const section = (msg) => console.log(`\n═══ ${msg} ═══`);

async function api(method, path, body, token) {
  const opts = {
    method,
    headers: { 'Content-Type': 'application/json' },
  };
  if (token) opts.headers.Authorization = `Bearer ${token}`;
  if (body) opts.body = JSON.stringify(body);
  const res = await fetch(`${BASE}${path}`, opts);
  const data = await res.json();
  return { status: res.status, ...data };
}

// ─── 1. Login as admin ─────────────────────────────────────
section('1. ADMIN LOGIN');
try {
  const login = await api('POST', '/auth/login', { username: 'admin', password: 'Admin@123' });
  if (login.success && (login.token || login.data?.token)) {
    TOKEN = login.token || login.data?.token;
    pass(`Admin logged in (user: ${login.data?.email || login.user?.email || 'ok'})`);
  } else {
    fail(`Login failed: ${login.message}`);
    process.exit(1);
  }
} catch (e) { fail(`Login error: ${e.message}`); process.exit(1); }

// ─── 2. Get existing drivers ───────────────────────────────
section('2. FETCH DRIVERS');
try {
  const driversRes = await api('GET', '/drivers', null, TOKEN);
  if (driversRes.success && driversRes.data?.length) {
    testDriverId = driversRes.data[0].id;
    pass(`Found ${driversRes.data.length} drivers. Using driver #${testDriverId} (${driversRes.data[0].full_name})`);

    // Try to login as driver
    const driverUser = driversRes.data[0];
    if (driverUser.user_id) {
      // Find driver user email
      const userRes = await api('GET', `/drivers/${testDriverId}`, null, TOKEN);
      if (userRes.data?.email) {
        const dLogin = await api('POST', '/auth/login', { email: userRes.data.email, password: 'driver123' });
        if (dLogin.success) { DRIVER_TOKEN = dLogin.token; pass(`Driver login OK`); }
      }
    }
  } else {
    fail('No drivers found');
  }
} catch (e) { fail(`Drivers error: ${e.message}`); }

// ─── 3. Create a COD order ─────────────────────────────────
section('3. CREATE COD ORDER');
try {
  const orderData = {
    recipient_name: 'COD Test Customer',
    recipient_phone: '0501234567',
    recipient_address: 'Test Street 123, Dubai',
    recipient_emirate: 'Dubai',
    recipient_area: 'Business Bay',
    payment_method: 'cod',
    cod_amount: 150,
    delivery_fee: 25,
    order_type: 'standard',
    sender_name: 'Test Sender',
    sender_phone: '0509876543',
    sender_address: 'Warehouse 1, Dubai',
  };
  const createRes = await api('POST', '/orders', orderData, TOKEN);
  if (createRes.success && createRes.data) {
    testOrderId = createRes.data.id;
    testOrderNumber = createRes.data.order_number;
    testTrackingToken = createRes.data.tracking_token;
    pass(`Order created: #${testOrderNumber} (ID: ${testOrderId}, Token: ${testTrackingToken})`);
    pass(`COD amount: ${createRes.data.cod_amount}, Payment: ${createRes.data.payment_method}`);
  } else {
    fail(`Create order failed: ${createRes.message}`);
  }
} catch (e) { fail(`Create order error: ${e.message}`); }

// ─── 4. Assign driver ──────────────────────────────────────
section('4. ASSIGN DRIVER');
if (testOrderId && testDriverId) {
  try {
    // First confirm the order
    const confirmRes = await api('PATCH', `/orders/${testOrderId}/status`, { status: 'confirmed' }, TOKEN);
    if (confirmRes.success) pass('Order confirmed');
    else fail(`Confirm failed: ${confirmRes.message}`);

    // Then assign driver
    const assignRes = await api('PATCH', `/orders/${testOrderId}/assign-driver`, { driver_id: testDriverId }, TOKEN);
    if (assignRes.success) {
      pass(`Order assigned to driver #${testDriverId}`);
    } else {
      fail(`Assign failed: ${assignRes.message}`);
    }
  } catch (e) { fail(`Assign error: ${e.message}`); }
}

// ─── 5. Check order before delivery ────────────────────────
section('5. PRE-DELIVERY CHECK');
if (testOrderId) {
  try {
    const orderRes = await api('GET', `/orders/${testOrderId}`, null, TOKEN);
    if (orderRes.success && orderRes.data) {
      const o = orderRes.data;
      pass(`Status: ${o.status}, COD: ${o.cod_amount}, cod_collected: ${o.cod_collected}, payment_method: ${o.payment_method}`);
      if (o.status === 'assigned') pass('Status is assigned ✓');
      else fail(`Expected assigned, got ${o.status}`);
      if (o.cod_collected == 0 || o.cod_collected == null) pass('cod_collected is 0 (not collected) ✓');
      else fail(`Expected cod_collected=0, got ${o.cod_collected}`);
    }
  } catch (e) { fail(`Pre-check error: ${e.message}`); }
}

// ─── 6. Simulate delivery flow: assigned → picked_up → in_transit → delivered ──
section('6. DELIVERY FLOW');
if (testTrackingToken) {
  const useToken = DRIVER_TOKEN || TOKEN;
  const transitions = [
    { status: 'picked_up', label: 'Pickup' },
    { status: 'in_transit', label: 'In Transit' },
    { status: 'delivered', label: 'Delivered' },
  ];
  for (const t of transitions) {
    try {
      const body = { status: t.status, lat: 25.2048, lng: 55.2708 };
      if (t.status === 'delivered') body.cod_collected_amount = 150;
      const res = await api('PATCH', `/tracking/${testTrackingToken}/status`, body, useToken);
      if (res.success) {
        pass(`${t.label}: order marked as ${t.status}`);
      } else {
        fail(`${t.label} failed: ${res.message}`);
      }
    } catch (e) { fail(`${t.label} error: ${e.message}`); }
  }
}

// ─── 7. Verify cod_collected after delivery ─────────────────
section('7. POST-DELIVERY COD CHECK');
if (testOrderId) {
  try {
    const orderRes = await api('GET', `/orders/${testOrderId}`, null, TOKEN);
    if (orderRes.success && orderRes.data) {
      const o = orderRes.data;
      pass(`Status: ${o.status}, cod_collected: ${o.cod_collected}, payment_status: ${o.payment_status}`);
      
      if (o.status === 'delivered') pass('Status is delivered ✓');
      else fail(`Expected delivered, got ${o.status}`);
      
      if (o.cod_collected == 1) pass('cod_collected = 1 (collected by driver) ✓');
      else fail(`BUG: Expected cod_collected=1, got ${o.cod_collected}`);
      
      if (o.payment_status === 'paid') pass('payment_status = paid ✓');
      else fail(`Expected payment_status=paid, got ${o.payment_status}`);
    }
  } catch (e) { fail(`Post-check error: ${e.message}`); }
}

// ─── 8. Check COD list endpoint ─────────────────────────────
section('8. COD LIST ENDPOINT');
try {
  const codRes = await api('GET', '/cod?status=collected', null, TOKEN);
  if (codRes.success) {
    const ourOrder = codRes.data?.find(o => o.id === testOrderId);
    pass(`COD list returned ${codRes.data?.length || 0} orders`);
    if (ourOrder) {
      pass(`Test order found in COD collected list ✓ (cod_collected: ${ourOrder.cod_collected})`);
    } else {
      // Check pending too
      const pendingRes = await api('GET', '/cod?status=pending', null, TOKEN);
      const inPending = pendingRes.data?.find(o => o.id === testOrderId);
      if (inPending) {
        fail(`BUG: Order is in pending list (cod_collected: ${inPending.cod_collected}) — should be in collected`);
      } else {
        fail('Test order NOT found in COD collected list');
      }
    }
  } else {
    fail(`COD list failed: ${codRes.message}`);
  }
} catch (e) { fail(`COD list error: ${e.message}`); }

// ─── 9. Check COD summary endpoint ─────────────────────────
section('9. COD SUMMARY ENDPOINT');
try {
  const summaryRes = await api('GET', '/cod/summary', null, TOKEN);
  if (summaryRes.success && summaryRes.drivers) {
    const driverSummary = summaryRes.drivers.find(d => d.driver_id == testDriverId);
    if (driverSummary) {
      pass(`Driver summary: collected=${driverSummary.collected}, pending=${driverSummary.pending}, settled=${driverSummary.settled || 0}`);
      if (parseFloat(driverSummary.collected) >= 150) pass('Collected amount includes our test order ✓');
      else fail(`Expected collected >= 150, got ${driverSummary.collected}`);
    } else {
      fail('Driver not found in summary');
    }
  } else {
    fail(`Summary failed: ${summaryRes.message}`);
  }
} catch (e) { fail(`Summary error: ${e.message}`); }

// ─── 10. Settle COD ────────────────────────────────────────
section('10. SETTLE COD');
try {
  const settleRes = await api('POST', '/cod/settle', {
    driver_id: testDriverId,
    order_ids: [testOrderId],
    notes: 'Test settlement',
  }, TOKEN);
  if (settleRes.success) {
    pass(`Settlement created: ${settleRes.message}`);
    pass(`Amount: ${settleRes.settlement?.amount}, Orders: ${settleRes.settlement?.order_count}`);
  } else {
    fail(`Settlement failed: ${settleRes.message}`);
  }
} catch (e) { fail(`Settlement error: ${e.message}`); }

// ─── 11. Verify order is now settled (cod_collected = 2) ────
section('11. POST-SETTLEMENT CHECK');
if (testOrderId) {
  try {
    const orderRes = await api('GET', `/orders/${testOrderId}`, null, TOKEN);
    if (orderRes.success && orderRes.data) {
      const o = orderRes.data;
      pass(`Status: ${o.status}, cod_collected: ${o.cod_collected}`);
      if (o.cod_collected == 2) pass('cod_collected = 2 (settled) ✓');
      else fail(`BUG: Expected cod_collected=2 after settlement, got ${o.cod_collected}`);
    }
  } catch (e) { fail(`Post-settlement error: ${e.message}`); }
}

// ─── 12. Check settlement history ──────────────────────────
section('12. SETTLEMENT HISTORY');
try {
  const histRes = await api('GET', '/cod/settlements', null, TOKEN);
  if (histRes.success && histRes.settlements?.length) {
    const latest = histRes.settlements[0];
    pass(`Settlement history: ${histRes.settlements.length} records`);
    pass(`Latest: ID=${latest.id}, Amount=${latest.amount}, Status=${latest.status}, Driver=${latest.driver_name}`);
    if (latest.status === 'completed') pass('Settlement status = completed ✓');
    else if (latest.status === 'pending') pass('Settlement status = pending (needs approval)');
    else fail(`Unexpected settlement status: ${latest.status}`);
  } else {
    fail('No settlement history found');
  }
} catch (e) { fail(`Settlement history error: ${e.message}`); }

// ─── 13. Try to settle again (should fail) ──────────────────
section('13. DOUBLE-SETTLE GUARD');
try {
  const settleRes = await api('POST', '/cod/settle', {
    driver_id: testDriverId,
    order_ids: [testOrderId],
  }, TOKEN);
  if (!settleRes.success) {
    pass(`Double-settle blocked: "${settleRes.message}" ✓`);
  } else {
    fail('BUG: Double-settle was allowed!');
  }
} catch (e) { fail(`Double-settle error: ${e.message}`); }

// ─── 14. COD list - check settled filter ─────────────────────
section('14. SETTLED FILTER');
try {
  const settledRes = await api('GET', '/cod?status=settled', null, TOKEN);
  if (settledRes.success) {
    const ourOrder = settledRes.data?.find(o => o.id === testOrderId);
    pass(`Settled list: ${settledRes.data?.length || 0} orders`);
    if (ourOrder) {
      pass(`Test order in settled list ✓ (cod_collected: ${ourOrder.cod_collected})`);
    } else {
      fail('Test order NOT found in settled list');
    }
  }
} catch (e) { fail(`Settled filter error: ${e.message}`); }

// ─── Cleanup ─────────────────────────────────────────────────
section('SUMMARY');
console.log('\nCOD module test complete.\n');
process.exit(0);
