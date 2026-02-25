const TOKEN = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpZCI6MSwidXNlcm5hbWUiOiJhZG1pbiIsInJvbGUiOiJhZG1pbiIsInRlbmFudF9pZCI6MSwiaWF0IjoxNzcxOTU3NDU4LCJleHAiOjE3NzI1NjIyNTh9._ai81jdedBmnOh74I30zAt855yEIRoTSaQcJjaW71Y0';
const BASE = 'http://localhost:4001/api';
const headers = { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + TOKEN };

async function test(label, url, opts = {}) {
  try {
    const r = await fetch(BASE + url, { headers, ...opts });
    const j = await r.json();
    const ok = r.ok && j.success !== false;
    console.log(ok ? '✅' : '❌', label, '→', r.status, JSON.stringify(j).slice(0, 200));
    return j;
  } catch(e) {
    console.log('❌', label, '→ ERROR:', e.message);
    return null;
  }
}

(async () => {
  console.log('\n=== CLIENTS ===');
  await test('GET /clients', '/clients');
  const c = await test('POST /clients', '/clients', { method: 'POST', body: JSON.stringify({
    full_name: 'Test Client API', phone: '0501234567', email: 'testclient_api@yopmail.com',
    company_name: 'Test Co', address: 'Dubai, UAE'
  })});
  const cid = c?.data?.id;
  if (cid) {
    await test('GET /clients/:id', '/clients/' + cid);
    await test('PUT /clients/:id', '/clients/' + cid, { method: 'PUT', body: JSON.stringify({ full_name: 'Updated Client API' }) });
  }

  console.log('\n=== ORDERS ===');
  await test('GET /orders', '/orders');

  // Create a valid order
  const o = await test('POST /orders (valid)', '/orders', { method: 'POST', body: JSON.stringify({
    client_id: cid || '', sender_name: 'API Test Sender', sender_phone: '0501234567',
    sender_address: 'Test HQ, Dubai', recipient_name: 'API Test Recipient',
    recipient_phone: '0509876543', recipient_address: 'Delivery St, Dubai',
    recipient_emirate: 'Dubai', order_type: 'standard', category: 'parcel',
    payment_method: 'cod', cod_amount: 50, delivery_fee: 15, weight_kg: 2.5
  })});
  const oid = o?.data?.id;
  if (oid) {
    await test('GET /orders/:id', '/orders/' + oid);
    await test('PATCH status→confirmed', '/orders/' + oid + '/status', {
      method: 'PATCH', body: JSON.stringify({ status: 'confirmed', note: 'API test' })
    });
    await test('PATCH status→assigned', '/orders/' + oid + '/status', {
      method: 'PATCH', body: JSON.stringify({ status: 'assigned', note: 'assigning' })
    });
  }

  // Test order with huge weight (should fail validation now)
  await test('POST /orders (bad weight=999999)', '/orders', { method: 'POST', body: JSON.stringify({
    recipient_name: 'Test', recipient_phone: '050', recipient_address: 'Test',
    weight_kg: '999999', payment_method: 'cod'
  })});

  // Test order with empty strings like the user's original request
  await test('POST /orders (empty strings)', '/orders', { method: 'POST', body: JSON.stringify({
    client_id: '', zone_id: '', scheduled_at: '', notes: '',
    sender_name: 'Sender', sender_phone: '050', sender_address: 'Dubai',
    recipient_name: 'Recipient', recipient_phone: '050', recipient_address: 'Dubai',
    recipient_emirate: 'Dubai', order_type: 'standard', category: 'medicine',
    payment_method: 'cod', cod_amount: '100', delivery_fee: 0, discount: '10',
    weight_kg: '5', dimensions: '10x10x10', description: 'test'
  })});

  console.log('\n=== DISPATCH ===');
  const disp = await test('GET /dispatch', '/dispatch');
  if (disp?.data) {
    console.log('   unassigned:', disp.data.unassigned?.length || 0, '| drivers:', disp.data.available_drivers?.length || 0);
  }

  console.log('\n=== DRIVERS ===');
  await test('GET /drivers', '/drivers');

  console.log('\n=== ZONES ===');
  await test('GET /zones', '/zones');

  console.log('\n=== STATS ===');
  await test('GET /stats', '/stats');

  console.log('\n=== TRACKING ===');
  if (o?.data?.tracking_token) {
    await test('GET /tracking/:token', '/tracking/' + o.data.tracking_token);
  }

  console.log('\n✨ All tests complete!\n');
})();
