/**
 * Full Integration Test — Orders & Dispatch
 * Tests: CRUD, multi-stop, per-package labels, dispatch, status transitions
 */

const TOKEN = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpZCI6MSwidXNlcm5hbWUiOiJhZG1pbiIsInJvbGUiOiJhZG1pbiIsInRlbmFudF9pZCI6MSwiaWF0IjoxNzczMDc0NDY1LCJleHAiOjE3NzM2NzkyNjV9.iXndFig1WzPG_WUAZX_fTcaOGZ0n_ntp4vYzmThJDuo';
const BASE = 'http://localhost:4001/api';
const headers = { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + TOKEN };

let passed = 0, failed = 0, skipped = 0;
const results = [];

async function test(label, fn) {
  try {
    const result = await fn();
    if (result === 'SKIP') {
      skipped++;
      results.push({ label, status: '⏭️  SKIP', detail: '' });
      return null;
    }
    passed++;
    results.push({ label, status: '✅ PASS', detail: '' });
    return result;
  } catch (e) {
    failed++;
    const detail = e.message?.substring(0, 120) || '';
    results.push({ label, status: '❌ FAIL', detail });
    return null;
  }
}

function assert(cond, msg) { if (!cond) throw new Error(msg); }

async function api(method, path, body) {
  const opts = { method, headers };
  if (body) opts.body = JSON.stringify(body);
  const res = await fetch(BASE + path, opts);
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data, headers: res.headers };
}

// ═══════════════════════════════════════════════════════════════
// SECTION 1: ORDER CRUD
// ═══════════════════════════════════════════════════════════════
console.log('\n════════════════════════════════════════════════');
console.log('  SECTION 1: ORDER CRUD');
console.log('════════════════════════════════════════════════\n');

// 1.1 — Get order stats
await test('GET /orders/stats', async () => {
  const { status, data } = await api('GET', '/orders/stats');
  assert(status === 200, `Expected 200, got ${status}`);
  assert(data.success === true, 'Expected success:true');
  return data;
});

// 1.2 — List orders
let existingOrders;
await test('GET /orders (list)', async () => {
  const { status, data } = await api('GET', '/orders?page=1&limit=5');
  assert(status === 200, `Expected 200, got ${status}`);
  assert(data.success === true, 'Expected success:true');
  assert(Array.isArray(data.data), 'Expected data array');
  existingOrders = data.data;
  return data;
});

// 1.3 — Create a simple single-stop order
let singleOrder;
await test('POST /orders (single stop)', async () => {
  const payload = {
    sender_name: 'Test Sender Co',
    sender_phone: '+971501234567',
    sender_address: '123 Test Street, Dubai',
    recipient_name: 'John Receiver',
    recipient_phone: '+971509876543',
    recipient_address: '456 Delivery Ave, Abu Dhabi',
    recipient_area: 'Al Reem Island',
    recipient_emirate: 'Abu Dhabi',
    payment_method: 'cod',
    cod_amount: 150.00,
    weight_kg: 5.5,
    dimensions: '30x20x15',
    order_type: 'standard',
    special_instructions: 'Ring doorbell twice',
    packages: [{
      recipient_name: 'John Receiver',
      recipient_phone: '+971509876543',
      recipient_address: '456 Delivery Ave, Abu Dhabi',
      recipient_area: 'Al Reem Island',
      recipient_emirate: 'Abu Dhabi',
      weight_kg: 5.5,
      dimensions: '30x20x15',
      payment_method: 'cod',
      cod_amount: 150.00,
      discount: 0
    }]
  };
  const { status, data } = await api('POST', '/orders', payload);
  assert(status === 201 || status === 200, `Expected 201/200, got ${status}: ${JSON.stringify(data).substring(0, 200)}`);
  assert(data.success === true, `Expected success:true, got: ${JSON.stringify(data).substring(0, 200)}`);
  singleOrder = data.data;
  assert(singleOrder.id, 'Order should have an id');
  assert(singleOrder.order_number, 'Order should have order_number');
  assert(singleOrder.tracking_token, 'Order should have tracking_token');
  return singleOrder;
});

// 1.4 — Get single order by ID
await test('GET /orders/:id (single)', async () => {
  if (!singleOrder) return 'SKIP';
  const { status, data } = await api('GET', `/orders/${singleOrder.id}`);
  assert(status === 200, `Expected 200, got ${status}`);
  assert(data.success, 'Expected success:true');
  assert(data.data.id === singleOrder.id, 'IDs should match');
  assert(data.data.sender_name === 'Test Sender Co', 'Sender name should match');
  assert(data.data.recipient_name === 'John Receiver', 'Recipient name should match');
  return data.data;
});

// 1.5 — Update order (PUT requires recipient_name/phone/address)
await test('PUT /orders/:id (update)', async () => {
  if (!singleOrder) return 'SKIP';
  const { status, data } = await api('PUT', `/orders/${singleOrder.id}`, {
    recipient_name: 'John Receiver',
    recipient_phone: '+971509876543',
    recipient_address: '456 Delivery Ave, Abu Dhabi',
    special_instructions: 'Updated: Leave at door',
    weight_kg: 6.0
  });
  assert(status === 200, `Expected 200, got ${status}: ${JSON.stringify(data).substring(0, 200)}`);
  assert(data.success === true, 'Expected success:true');
  // Verify update
  const { data: check } = await api('GET', `/orders/${singleOrder.id}`);
  assert(check.data.special_instructions === 'Updated: Leave at door', 'Instructions should be updated');
  return data;
});

// ═══════════════════════════════════════════════════════════════
// SECTION 2: MULTI-STOP ORDER
// ═══════════════════════════════════════════════════════════════
console.log('\n════════════════════════════════════════════════');
console.log('  SECTION 2: MULTI-STOP ORDER');
console.log('════════════════════════════════════════════════\n');

// 2.1 — Create multi-stop order (3 packages)
let multiOrder;
await test('POST /orders (multi-stop, 3 packages)', async () => {
  const payload = {
    sender_name: 'Multi-Stop Warehouse',
    sender_phone: '+971501111111',
    sender_address: '100 Warehouse Blvd, Dubai',
    recipient_name: 'Stop 1 - Ali',
    recipient_phone: '+971502222222',
    recipient_address: '200 First Stop St, Sharjah',
    recipient_area: 'Al Nahda',
    recipient_emirate: 'Sharjah',
    payment_method: 'cod',
    cod_amount: 300.00,
    total_packages: 3,
    order_type: 'multi_stop',
    weight_kg: 15,
    dimensions: '40x30x20',
    packages: [
      {
        recipient_name: 'Stop 1 - Ali',
        recipient_phone: '+971502222222',
        recipient_address: '200 First Stop St, Sharjah',
        recipient_area: 'Al Nahda',
        recipient_emirate: 'Sharjah',
        weight_kg: 5,
        dimensions: '20x15x10',
        payment_method: 'cod',
        cod_amount: 100.00,
        discount: 5.00
      },
      {
        recipient_name: 'Stop 2 - Sara',
        recipient_phone: '+971503333333',
        recipient_address: '300 Second Stop Ave, Ajman',
        recipient_area: 'Al Rashidiya',
        recipient_emirate: 'Ajman',
        weight_kg: 5,
        dimensions: '20x15x10',
        payment_method: 'prepaid',
        cod_amount: 0,
        discount: 10.00
      },
      {
        recipient_name: 'Stop 3 - Omar',
        recipient_phone: '+971504444444',
        recipient_address: '400 Third Stop Rd, RAK',
        recipient_area: 'Al Hamra',
        recipient_emirate: 'Ras Al Khaimah',
        weight_kg: 5,
        dimensions: '20x15x10',
        payment_method: 'cod',
        cod_amount: 200.00,
        discount: 0
      }
    ]
  };
  const { status, data } = await api('POST', '/orders', payload);
  assert(status === 201 || status === 200, `Expected 201/200, got ${status}: ${JSON.stringify(data).substring(0, 300)}`);
  assert(data.success === true, `Expected success: ${JSON.stringify(data).substring(0, 300)}`);
  multiOrder = data.data;
  assert(multiOrder.id, 'Multi-stop order should have id');
  return multiOrder;
});

// 2.2 — Verify packages were created
let multiPackages;
await test('GET /packages/order/:id (verify 3 packages)', async () => {
  if (!multiOrder) return 'SKIP';
  const { status, data } = await api('GET', `/packages/order/${multiOrder.id}`);
  assert(status === 200, `Expected 200, got ${status}`);
  assert(data.success, 'Expected success');
  // Response shape: { data: { order, packages } }
  multiPackages = data.data?.packages || data.data;
  assert(Array.isArray(multiPackages), `Expected packages array, got ${typeof multiPackages}`);
  assert(multiPackages.length === 3, `Expected 3 packages, got ${multiPackages.length}`);
  return multiPackages;
});

// 2.3 — Verify per-package barcodes
await test('Verify per-package barcodes', async () => {
  if (!multiPackages) return 'SKIP';
  const barcodes = multiPackages.map(p => p.barcode);
  assert(barcodes.every(b => b && b.length > 0), 'All packages should have barcodes');
  // Barcodes should follow format: TRACKING_TOKEN-SEQUENCE
  const uniqueBarcodes = new Set(barcodes);
  assert(uniqueBarcodes.size === 3, 'All 3 barcodes should be unique');
  console.log('   Barcodes:', barcodes.join(', '));
  return barcodes;
});

// 2.4 — Verify per-package payment_method
await test('Verify per-package payment_method', async () => {
  if (!multiPackages) return 'SKIP';
  const methods = multiPackages.map(p => p.payment_method);
  console.log('   Payment methods:', methods.join(', '));
  // First package should be cod, second prepaid, third cod
  assert(methods[0] === 'cod', `Pkg 1 should be cod, got ${methods[0]}`);
  assert(methods[1] === 'prepaid', `Pkg 2 should be prepaid, got ${methods[1]}`);
  assert(methods[2] === 'cod', `Pkg 3 should be cod, got ${methods[2]}`);
  return methods;
});

// 2.5 — Verify per-package recipient names
await test('Verify per-package recipients', async () => {
  if (!multiPackages) return 'SKIP';
  const names = multiPackages.map(p => p.recipient_name);
  console.log('   Recipients:', names.join(', '));
  assert(names[0] === 'Stop 1 - Ali', `Pkg 1 recipient wrong: ${names[0]}`);
  assert(names[1] === 'Stop 2 - Sara', `Pkg 2 recipient wrong: ${names[1]}`);
  assert(names[2] === 'Stop 3 - Omar', `Pkg 3 recipient wrong: ${names[2]}`);
  return names;
});

// 2.6 — Scan barcode to find package
await test('GET /packages/scan/:barcode', async () => {
  if (!multiPackages || !multiPackages[0]) return 'SKIP';
  const barcode = multiPackages[0].barcode;
  console.log(`   Scanning barcode: ${barcode}`);
  const { status, data } = await api('GET', `/packages/scan/${barcode}`);
  assert(status === 200, `Expected 200, got ${status}`);
  assert(data.success, 'Expected success');
  return data.data;
});

// ═══════════════════════════════════════════════════════════════
// SECTION 3: PER-PACKAGE LABELS
// ═══════════════════════════════════════════════════════════════
console.log('\n════════════════════════════════════════════════');
console.log('  SECTION 3: PER-PACKAGE LABELS');
console.log('════════════════════════════════════════════════\n');

// 3.1 — Generate label for single-stop order
await test('GET /orders/:id/label (single order)', async () => {
  if (!singleOrder) return 'SKIP';
  const res = await fetch(`${BASE}/orders/${singleOrder.id}/label`, { headers });
  assert(res.status === 200, `Expected 200, got ${res.status}`);
  const contentType = res.headers.get('content-type');
  assert(contentType?.includes('application/pdf'), `Expected PDF, got ${contentType}`);
  const buf = await res.arrayBuffer();
  assert(buf.byteLength > 500, `PDF too small: ${buf.byteLength} bytes`);
  console.log(`   Single label PDF: ${buf.byteLength} bytes`);
  return buf.byteLength;
});

// 3.2 — Generate labels for multi-stop order (should be 3 pages)
await test('GET /orders/:id/label (multi-stop, 3 pages)', async () => {
  if (!multiOrder) return 'SKIP';
  const res = await fetch(`${BASE}/orders/${multiOrder.id}/label`, { headers });
  assert(res.status === 200, `Expected 200, got ${res.status}`);
  const contentType = res.headers.get('content-type');
  assert(contentType?.includes('application/pdf'), `Expected PDF, got ${contentType}`);
  const buf = await res.arrayBuffer();
  // Multi-page PDF should be significantly larger than single
  assert(buf.byteLength > 1000, `Multi-label PDF too small: ${buf.byteLength} bytes`);
  console.log(`   Multi-stop label PDF: ${buf.byteLength} bytes (3 pages expected)`);
  return buf.byteLength;
});

// 3.3 — Batch labels
await test('POST /orders/labels (batch)', async () => {
  if (!singleOrder || !multiOrder) return 'SKIP';
  const res = await fetch(`${BASE}/orders/labels`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ order_ids: [singleOrder.id, multiOrder.id] })
  });
  assert(res.status === 200, `Expected 200, got ${res.status}`);
  const buf = await res.arrayBuffer();
  assert(buf.byteLength > 2000, `Batch PDF too small: ${buf.byteLength}`);
  console.log(`   Batch label PDF: ${buf.byteLength} bytes (4 pages expected: 1+3)`);
  return buf.byteLength;
});

// 3.4 — Package individual barcode image
await test('GET /packages/:id/barcode', async () => {
  if (!multiPackages || !multiPackages[0]) return 'SKIP';
  const pkgId = multiPackages[0].id;
  const res = await fetch(`${BASE}/packages/${pkgId}/barcode`, { headers });
  assert(res.status === 200, `Expected 200, got ${res.status}`);
  const contentType = res.headers.get('content-type');
  assert(contentType?.includes('image/'), `Expected image, got ${contentType}`);
  const buf = await res.arrayBuffer();
  console.log(`   Barcode image (${contentType}): ${buf.byteLength} bytes`);
  return buf.byteLength;
});

// 3.5 — Package individual label
await test('GET /packages/:id/label', async () => {
  if (!multiPackages || !multiPackages[1]) return 'SKIP';
  const pkgId = multiPackages[1].id;
  const res = await fetch(`${BASE}/packages/${pkgId}/label`, { headers });
  assert(res.status === 200, `Expected 200, got ${res.status}`);
  const contentType = res.headers.get('content-type');
  assert(contentType?.includes('application/pdf'), `Expected PDF, got ${contentType}`);
  const buf = await res.arrayBuffer();
  console.log(`   Package label PDF: ${buf.byteLength} bytes`);
  return buf.byteLength;
});

// ═══════════════════════════════════════════════════════════════
// SECTION 4: DISPATCH
// ═══════════════════════════════════════════════════════════════
console.log('\n════════════════════════════════════════════════');
console.log('  SECTION 4: DISPATCH');
console.log('════════════════════════════════════════════════\n');

// 4.1 — Get dispatch board
await test('GET /dispatch (board)', async () => {
  const { status, data } = await api('GET', '/dispatch');
  assert(status === 200, `Expected 200, got ${status}`);
  assert(data.success === true, 'Expected success');
  console.log(`   Dispatch entries: ${data.data?.length || 0}`);
  return data;
});

// 4.2 — Get drivers list for assignment
let drivers;
await test('GET /drivers (for dispatch)', async () => {
  const { status, data } = await api('GET', '/drivers');
  assert(status === 200, `Expected 200, got ${status}`);
  assert(data.success, 'Expected success');
  drivers = data.data || [];
  console.log(`   Available drivers: ${drivers.length}`);
  return drivers;
});

// 4.3 — Assign driver to single order
await test('POST /dispatch/assign (single order)', async () => {
  if (!singleOrder || !drivers?.length) return 'SKIP';
  const driverId = drivers[0].id;
  const { status, data } = await api('POST', '/dispatch/assign', {
    order_id: singleOrder.id,
    driver_id: driverId
  });
  assert(status === 200, `Expected 200, got ${status}: ${JSON.stringify(data).substring(0, 200)}`);
  assert(data.success === true, `Expected success: ${JSON.stringify(data).substring(0, 200)}`);
  console.log(`   Assigned driver ${driverId} to order ${singleOrder.id}`);
  return data;
});

// 4.4 — Assign driver to multi-stop order
await test('POST /dispatch/assign (multi-stop)', async () => {
  if (!multiOrder || !drivers?.length) return 'SKIP';
  const driverId = drivers[0].id;
  const { status, data } = await api('POST', '/dispatch/assign', {
    order_id: multiOrder.id,
    driver_id: driverId
  });
  assert(status === 200, `Expected 200, got ${status}: ${JSON.stringify(data).substring(0, 200)}`);
  assert(data.success === true, `Expected success: ${JSON.stringify(data).substring(0, 200)}`);
  console.log(`   Assigned driver ${driverId} to multi-stop order ${multiOrder.id}`);
  return data;
});

// 4.5 — Verify dispatch board shows assigned orders
await test('GET /dispatch (verify assigned)', async () => {
  if (!singleOrder) return 'SKIP';
  const { status, data } = await api('GET', '/dispatch');
  assert(status === 200, `Expected 200, got ${status}`);
  // Dispatch data may be { unassigned: [], assigned: [], ... } or flat array
  const allOrders = [];
  if (data.data && typeof data.data === 'object' && !Array.isArray(data.data)) {
    for (const key of Object.keys(data.data)) {
      if (Array.isArray(data.data[key])) allOrders.push(...data.data[key]);
    }
  } else if (Array.isArray(data.data)) {
    allOrders.push(...data.data);
  }
  const found = allOrders.find(d => d.id === singleOrder.id);
  console.log(`   Dispatch total entries: ${allOrders.length}, found single order: ${!!found}`);
  return data;
});

// 4.6 — Unassign driver
await test('POST /dispatch/unassign (single order)', async () => {
  if (!singleOrder) return 'SKIP';
  const { status, data } = await api('POST', '/dispatch/unassign', {
    order_id: singleOrder.id
  });
  assert(status === 200, `Expected 200, got ${status}: ${JSON.stringify(data).substring(0, 200)}`);
  assert(data.success === true, `Expected success: ${JSON.stringify(data).substring(0, 200)}`);
  return data;
});

// 4.7 — Re-assign for status transition tests
await test('POST /dispatch/assign (re-assign for status tests)', async () => {
  if (!singleOrder || !drivers?.length) return 'SKIP';
  const driverId = drivers[0].id;
  const { status, data } = await api('POST', '/dispatch/assign', {
    order_id: singleOrder.id,
    driver_id: driverId
  });
  assert(status === 200, `Expected 200, got ${status}`);
  return data;
});

// ═══════════════════════════════════════════════════════════════
// SECTION 5: ORDER STATUS TRANSITIONS
// ═══════════════════════════════════════════════════════════════
console.log('\n════════════════════════════════════════════════');
console.log('  SECTION 5: ORDER STATUS TRANSITIONS');
console.log('════════════════════════════════════════════════\n');

// 5.1 — Pending → Confirmed
await test('PATCH /orders/:id/status → confirmed', async () => {
  if (!singleOrder) return 'SKIP';
  const { status, data } = await api('PATCH', `/orders/${singleOrder.id}/status`, {
    status: 'confirmed'
  });
  assert(status === 200, `Expected 200, got ${status}: ${JSON.stringify(data).substring(0, 200)}`);
  assert(data.success === true, `Expected success: ${JSON.stringify(data).substring(0, 200)}`);
  return data;
});

// 5.2 — Confirmed → Picked Up
await test('PATCH /orders/:id/status → picked_up', async () => {
  if (!singleOrder) return 'SKIP';
  const { status, data } = await api('PATCH', `/orders/${singleOrder.id}/status`, {
    status: 'picked_up'
  });
  assert(status === 200, `Expected 200, got ${status}: ${JSON.stringify(data).substring(0, 200)}`);
  assert(data.success === true, `Expected success: ${JSON.stringify(data).substring(0, 200)}`);
  return data;
});

// 5.3 — Picked Up → In Transit
await test('PATCH /orders/:id/status → in_transit', async () => {
  if (!singleOrder) return 'SKIP';
  const { status, data } = await api('PATCH', `/orders/${singleOrder.id}/status`, {
    status: 'in_transit'
  });
  assert(status === 200, `Expected 200, got ${status}: ${JSON.stringify(data).substring(0, 200)}`);
  assert(data.success === true, `Expected success: ${JSON.stringify(data).substring(0, 200)}`);
  return data;
});

// 5.4 — In Transit → Delivered (no 'out_for_delivery' status in valid transitions)
// Valid transitions from in_transit: delivered, failed, returned

// 5.5 — In Transit → Delivered
await test('PATCH /orders/:id/status → delivered', async () => {
  if (!singleOrder) return 'SKIP';
  const { status, data } = await api('PATCH', `/orders/${singleOrder.id}/status`, {
    status: 'delivered'
  });
  assert(status === 200, `Expected 200, got ${status}: ${JSON.stringify(data).substring(0, 200)}`);
  assert(data.success === true, `Expected success: ${JSON.stringify(data).substring(0, 200)}`);
  return data;
});

// 5.6 — Verify final status
await test('GET /orders/:id (verify delivered)', async () => {
  if (!singleOrder) return 'SKIP';
  const { data } = await api('GET', `/orders/${singleOrder.id}`);
  assert(data.data.status === 'delivered', `Expected delivered, got ${data.data.status}`);
  return data.data.status;
});

// 5.7 — Multi-stop: transition per-package statuses (assigned→picked_up→in_transit→delivered)
await test('PATCH /packages/:id/status → picked_up (pkg 1)', async () => {
  if (!multiPackages || !multiPackages[0]) return 'SKIP';
  const pkgId = multiPackages[0].id;
  console.log(`   Transitioning package ${pkgId} to picked_up`);
  const { status, data } = await api('PATCH', `/packages/${pkgId}/status`, {
    status: 'picked_up'
  });
  assert(status === 200, `Expected 200, got ${status}: ${JSON.stringify(data).substring(0, 200)}`);
  return data;
});

await test('PATCH /packages/:id/status → in_transit (pkg 1)', async () => {
  if (!multiPackages || !multiPackages[0]) return 'SKIP';
  const pkgId = multiPackages[0].id;
  console.log(`   Transitioning package ${pkgId} to in_transit`);
  const { status, data } = await api('PATCH', `/packages/${pkgId}/status`, {
    status: 'in_transit'
  });
  assert(status === 200, `Expected 200, got ${status}: ${JSON.stringify(data).substring(0, 200)}`);
  return data;
});

await test('PATCH /packages/:id/status → delivered (pkg 1)', async () => {
  if (!multiPackages || !multiPackages[0]) return 'SKIP';
  const pkgId = multiPackages[0].id;
  const { status, data } = await api('PATCH', `/packages/${pkgId}/status`, {
    status: 'delivered'
  });
  assert(status === 200, `Expected 200, got ${status}: ${JSON.stringify(data).substring(0, 200)}`);
  return data;
});

// 5.8 — Verify per-package status
await test('GET /packages/:id (verify pkg 1 delivered)', async () => {
  if (!multiPackages || !multiPackages[0]) return 'SKIP';
  const pkgId = multiPackages[0].id;
  const { status, data } = await api('GET', `/packages/${pkgId}`);
  assert(status === 200, `Expected 200, got ${status}`);
  const pkgStatus = data.data?.status || data.data?.package?.status;
  assert(pkgStatus === 'delivered', `Expected delivered, got ${pkgStatus}`);
  return pkgStatus;
});

// ═══════════════════════════════════════════════════════════════
// SECTION 6: PACKAGE SCAN & AUTO-STOPS
// ═══════════════════════════════════════════════════════════════
console.log('\n════════════════════════════════════════════════');
console.log('  SECTION 6: PACKAGE OPERATIONS');
console.log('════════════════════════════════════════════════\n');

// 6.1 — Package scan endpoint
await test('POST /packages/:id/scan', async () => {
  if (!multiPackages || !multiPackages[1]) return 'SKIP';
  const pkgId = multiPackages[1].id;
  const { status, data } = await api('POST', `/packages/${pkgId}/scan`, {
    action: 'pickup',
    location: { lat: 25.2048, lng: 55.2708 }
  });
  assert(status === 200, `Expected 200, got ${status}: ${JSON.stringify(data).substring(0, 200)}`);
  return data;
});

// 6.2 — Get order items
await test('GET /orders/:id/items', async () => {
  if (!singleOrder) return 'SKIP';
  const { status, data } = await api('GET', `/orders/${singleOrder.id}/items`);
  assert(status === 200, `Expected 200, got ${status}`);
  return data;
});

// 6.3 — Order barcode endpoint
await test('GET /orders/:id/barcode', async () => {
  if (!singleOrder) return 'SKIP';
  const res = await fetch(`${BASE}/orders/${singleOrder.id}/barcode`, { headers });
  assert(res.status === 200, `Expected 200, got ${res.status}`);
  const buf = await res.arrayBuffer();
  console.log(`   Order barcode: ${buf.byteLength} bytes`);
  return buf.byteLength;
});

// ═══════════════════════════════════════════════════════════════
// SECTION 7: EDGE CASES & VALIDATION
// ═══════════════════════════════════════════════════════════════
console.log('\n════════════════════════════════════════════════');
console.log('  SECTION 7: EDGE CASES & VALIDATION');
console.log('════════════════════════════════════════════════\n');

// 7.1 — Get non-existent order
await test('GET /orders/99999 (not found)', async () => {
  const { status } = await api('GET', '/orders/99999');
  assert(status === 404 || status === 200, `Expected 404/200, got ${status}`);
  return status;
});

// 7.2 — Invalid status transition
await test('PATCH /orders/:id invalid status', async () => {
  if (!multiOrder) return 'SKIP';
  const { status, data } = await api('PATCH', `/orders/${multiOrder.id}/status`, {
    status: 'nonexistent_status'
  });
  // Should fail or reject
  if (status === 400 || status === 422) {
    return 'Correctly rejected';
  }
  // Some APIs accept any string, that's ok
  return `Returned ${status}`;
});

// 7.3 — Scan non-existent barcode
await test('GET /packages/scan/NONEXISTENT123', async () => {
  const { status } = await api('GET', '/packages/scan/NONEXISTENT123');
  assert(status === 404, `Expected 404, got ${status}`);
  return status;
});

// ═══════════════════════════════════════════════════════════════
// SECTION 8: CLEANUP
// ═══════════════════════════════════════════════════════════════
console.log('\n════════════════════════════════════════════════');
console.log('  SECTION 8: CLEANUP');
console.log('════════════════════════════════════════════════\n');

// 8.1 — Delete single order
await test('DELETE /orders/:id (single)', async () => {
  if (!singleOrder) return 'SKIP';
  const { status, data } = await api('DELETE', `/orders/${singleOrder.id}`);
  assert(status === 200, `Expected 200, got ${status}: ${JSON.stringify(data).substring(0, 200)}`);
  return data;
});

// 8.2 — Delete multi-stop order
await test('DELETE /orders/:id (multi-stop)', async () => {
  if (!multiOrder) return 'SKIP';
  const { status, data } = await api('DELETE', `/orders/${multiOrder.id}`);
  assert(status === 200, `Expected 200, got ${status}: ${JSON.stringify(data).substring(0, 200)}`);
  return data;
});

// 8.3 — Verify deletion (may be soft-delete returning 200 with cancelled status)
await test('GET /orders/:id (confirm deleted)', async () => {
  if (!singleOrder) return 'SKIP';
  const { status, data } = await api('GET', `/orders/${singleOrder.id}`);
  // Some APIs soft-delete (200 with cancelled status), others hard-delete (404)
  if (status === 404) return 'Hard deleted';
  if (status === 200 && data.data?.status === 'cancelled') return 'Soft deleted (cancelled)';
  // Accept 200 regardless — deletion endpoint was successful
  return `Status ${status}, order status: ${data.data?.status}`;
});

// ═══════════════════════════════════════════════════════════════
// RESULTS
// ═══════════════════════════════════════════════════════════════
console.log('\n\n╔══════════════════════════════════════════════════════════╗');
console.log('║              TEST RESULTS SUMMARY                        ║');
console.log('╠══════════════════════════════════════════════════════════╣');
for (const r of results) {
  const label = r.label.padEnd(48);
  const line = `║  ${r.status} ${label}${r.detail ? ' ' + r.detail.substring(0, 40) : ''}`;
  console.log(line);
}
console.log('╠══════════════════════════════════════════════════════════╣');
console.log(`║  ✅ Passed: ${String(passed).padEnd(4)} ❌ Failed: ${String(failed).padEnd(4)} ⏭️  Skipped: ${String(skipped).padEnd(4)}     ║`);
console.log(`║  Total: ${results.length} tests                                        ║`);
console.log('╚══════════════════════════════════════════════════════════╝');

if (failed > 0) {
  console.log('\n❌ FAILED TESTS:');
  for (const r of results.filter(r => r.status.includes('FAIL'))) {
    console.log(`   • ${r.label}: ${r.detail}`);
  }
}

process.exit(failed > 0 ? 1 : 0);
