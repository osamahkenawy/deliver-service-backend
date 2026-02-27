import 'dotenv/config';
import { config } from './src/config.js';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import fs from 'fs';

const token = jwt.sign({ id: 1, username: 'admin', role: 'admin', tenant_id: 1 }, config.jwt.secret, { expiresIn: '1h' });

// Test 1: Authenticated PDF
console.log('=== Test 1: Authenticated PDF ===');
try {
  const r1 = await fetch('http://localhost:4001/api/invoices/1/pdf', {
    headers: { Authorization: 'Bearer ' + token, 'x-tenant-id': '1' }
  });
  console.log('Status:', r1.status);
  console.log('Content-Type:', r1.headers.get('content-type'));
  if (r1.status === 200) {
    const buf = await r1.arrayBuffer();
    console.log('PDF Size:', buf.byteLength, 'bytes');
    console.log('Header:', String.fromCharCode(...new Uint8Array(buf).slice(0, 5)));
    fs.writeFileSync('/tmp/invoice_test.pdf', Buffer.from(buf));
    console.log('Saved to /tmp/invoice_test.pdf');
  } else {
    console.log('Error:', await r1.text());
  }
} catch (e) {
  console.log('Fetch error:', e.message);
}

// Test 2: Public PDF (no auth)
console.log();
console.log('=== Test 2: Public PDF (no auth) ===');
try {
  const secret = process.env.JWT_SECRET || 'trasealla_delivery_secret_2026';
  const hmac = crypto.createHmac('sha256', secret).update('1-1').digest('hex').slice(0, 16);
  const publicToken = '1-1-' + hmac;
  console.log('Token:', publicToken);
  const r2 = await fetch('http://localhost:4001/api/invoices/public/' + publicToken + '/pdf');
  console.log('Status:', r2.status);
  console.log('Content-Type:', r2.headers.get('content-type'));
  if (r2.status === 200) {
    const buf = await r2.arrayBuffer();
    console.log('PDF Size:', buf.byteLength, 'bytes');
    console.log('Header:', String.fromCharCode(...new Uint8Array(buf).slice(0, 5)));
  } else {
    console.log('Error:', await r2.text());
  }
} catch (e) {
  console.log('Fetch error:', e.message);
}
