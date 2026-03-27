const axios = require('axios');
const BASE = 'http://localhost:4001/api';

async function main() {
  console.log('Testing...');
  const loginRes = await axios.post(BASE + '/auth/login', { username: 'admin', password: 'Admin@123' }, { headers: { 'x-tenant-id': '24' } });
  console.log('Admin login:', loginRes.data.success);
  const TOKEN = loginRes.data.data.token;
  const H = { headers: { Authorization: 'Bearer ' + TOKEN, 'x-tenant-id': '24' } };

  const createRes = await axios.post(BASE + '/orders', {
    sender_name: 'Test Sender', sender_phone: '+971501234567', sender_address: 'Dubai',
    recipient_name: 'Test Recipient', recipient_phone: '+971509876543', recipient_address: 'Sharjah',
    category: 'standard', payment_method: 'prepaid', total_amount: 50
  }, H);
  const oid = createRes.data.data.id;
  console.log('Created order:', oid);

  await axios.patch(BASE + '/orders/' + oid + '/status', { status: 'confirmed' }, H);
  console.log('Confirmed');

  await axios.patch(BASE + '/orders/' + oid + '/assign-driver', { driver_id: 1 }, H);
  const d = await axios.get(BASE + '/orders/' + oid, H);
  console.log('After assign - status:', d.data.data.status, 'driver_id:', d.data.data.driver_id);

  if (d.data.data.status !== 'assigned') {
    console.error('FAIL: Expected assigned, got', d.data.data.status);
    process.exit(1);
  }

  const dl = await axios.post(BASE + '/driver-app/login', { username: 'osama9557', password: 'Driver@123' }, { headers: { 'x-tenant-id': '24' } });
  const DT = dl.data.token;
  const DH = { headers: { Authorization: 'Bearer ' + DT, 'x-tenant-id': '24' } };

  const ar = await axios.post(BASE + '/driver-app/orders/' + oid + '/accept', {}, DH);
  console.log('Accept:', ar.data.message);

  const er = await axios.post(BASE + '/driver-app/pickups/' + oid + '/en-route', { lat: 25.2, lng: 55.3 }, DH);
  console.log('En-route:', er.data.message);

  await axios.patch(BASE + '/orders/' + oid + '/status', { status: 'cancelled' }, H).catch(function() {});
  console.log('ALL OK');
}
main().catch(function(e) { console.error('FAIL:', e.response ? JSON.stringify(e.response.data) : e.message, 'status:', e.response ? e.response.status : 'N/A'); });
