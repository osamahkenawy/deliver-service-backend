import 'dotenv/config';
import { config } from './src/config.js';
import jwt from 'jsonwebtoken';

const token = jwt.sign({ id: 1, username: 'admin', role: 'admin', tenant_id: 1 }, config.jwt.secret, { expiresIn: '1h' });
const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
const BASE = 'http://localhost:4001/api';

let pass = 0, fail = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✅ ${name}`);
    pass++;
  } catch (e) {
    console.log(`  ❌ ${name}: ${e.message}`);
    fail++;
  }
}

function assert(condition, msg) {
  if (!condition) throw new Error(msg);
}

console.log('\n🧪 Invoice Module Tests\n');

// 1. List invoices
await test('GET /invoices — list all', async () => {
  const r = await fetch(`${BASE}/invoices`, { headers });
  const j = await r.json();
  assert(r.status === 200, `Expected 200, got ${r.status}`);
  assert(j.success === true, 'Expected success: true');
  assert(Array.isArray(j.data), 'Expected data to be an array');
  assert(j.data.length > 0, 'Expected at least 1 invoice');
  assert(j.pagination, 'Expected pagination');
  console.log(`    → ${j.pagination.total} invoices, page ${j.pagination.page}`);
});

// 2. Get single invoice
let invoiceId;
await test('GET /invoices/:id — single invoice', async () => {
  const list = await (await fetch(`${BASE}/invoices`, { headers })).json();
  invoiceId = list.data[0].id;
  const r = await fetch(`${BASE}/invoices/${invoiceId}`, { headers });
  const j = await r.json();
  assert(r.status === 200, `Expected 200, got ${r.status}`);
  assert(j.success === true, 'Expected success: true');
  assert(j.data.invoice_number, 'Expected invoice_number');
  assert(j.data.items !== undefined, 'Expected items array');
  console.log(`    → ${j.data.invoice_number}, ${j.data.currency} ${j.data.total_amount}, items: ${j.data.items?.length}`);
});

// 3. PDF download
await test('GET /invoices/:id/pdf — download PDF', async () => {
  const r = await fetch(`${BASE}/invoices/${invoiceId}/pdf`, { headers });
  assert(r.status === 200, `Expected 200, got ${r.status}: ${await r.text().catch(() => '')}`);
  const ct = r.headers.get('content-type');
  assert(ct?.includes('application/pdf'), `Expected PDF content-type, got ${ct}`);
  const buf = await r.arrayBuffer();
  assert(buf.byteLength > 500, `PDF too small: ${buf.byteLength} bytes`);
  console.log(`    → PDF size: ${buf.byteLength} bytes`);
});

// 4. Get stats
await test('GET /invoices/stats — stats', async () => {
  const r = await fetch(`${BASE}/invoices/stats`, { headers });
  const j = await r.json();
  assert(r.status === 200, `Expected 200, got ${r.status}`);
  assert(j.success === true, 'Expected success: true');
  console.log(`    → total: ${j.data?.total}, paid: ${j.data?.paid}, pending: ${j.data?.pending}`);
});

// 5. Status update (mark as paid then back to sent)
await test('PATCH /invoices/:id/status — mark paid', async () => {
  const r = await fetch(`${BASE}/invoices/${invoiceId}/status`, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ status: 'paid' })
  });
  const j = await r.json();
  assert(r.status === 200, `Expected 200, got ${r.status}: ${j.message}`);
  assert(j.success === true, `Expected success: ${j.message}`);
  
  // Verify it changed
  const check = await (await fetch(`${BASE}/invoices/${invoiceId}`, { headers })).json();
  assert(check.data.status === 'paid', `Expected paid, got ${check.data.status}`);
});

await test('PATCH /invoices/:id/status — revert to sent', async () => {
  const r = await fetch(`${BASE}/invoices/${invoiceId}/status`, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ status: 'sent' })
  });
  const j = await r.json();
  assert(r.status === 200, `Expected 200, got ${r.status}: ${j.message}`);
});

// 6. Filter by status
await test('GET /invoices?status=sent — filter', async () => {
  const r = await fetch(`${BASE}/invoices?status=sent`, { headers });
  const j = await r.json();
  assert(r.status === 200, `Expected 200, got ${r.status}`);
  assert(j.data.every(i => i.status === 'sent'), 'All should be sent');
  console.log(`    → ${j.data.length} sent invoices`);
});

// 7. Search
await test('GET /invoices?search=INV-0001 — search', async () => {
  const r = await fetch(`${BASE}/invoices?search=INV-0001`, { headers });
  const j = await r.json();
  assert(r.status === 200, `Expected 200, got ${r.status}`);
  assert(j.data.length >= 1, 'Expected at least 1 result');
  assert(j.data[0].invoice_number === 'INV-0001', 'Should find INV-0001');
});

// 8. Generate missing (should say none needed now)
await test('POST /invoices/generate-missing — idempotent', async () => {
  const r = await fetch(`${BASE}/invoices/generate-missing`, { method: 'POST', headers });
  const j = await r.json();
  assert(r.status === 200, `Expected 200, got ${r.status}`);
  assert(j.success === true, 'Expected success');
  console.log(`    → created: ${j.data.created}, failed: ${j.data.failed}`);
});

console.log(`\n📊 Results: ${pass} passed, ${fail} failed\n`);
process.exit(fail > 0 ? 1 : 0);
