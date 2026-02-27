import 'dotenv/config';
import { config } from './src/config.js';
import jwt from 'jsonwebtoken';

const token = jwt.sign({ id: 1, username: 'admin', role: 'admin', tenant_id: 1 }, config.jwt.secret, { expiresIn: '1h' });

// Test settle for driver 8 (has 1 unsettled order: id=9 with AED 150)
console.log('=== Settle driver 8 (has unsettled orders) ===');
const r1 = await fetch('http://localhost:4001/api/cod/settle', {
  method: 'POST',
  headers: { Authorization: 'Bearer ' + token, 'x-tenant-id': '1', 'Content-Type': 'application/json' },
  body: JSON.stringify({ driver_id: 8 })
});
console.log('Status:', r1.status);
console.log('Response:', JSON.stringify(await r1.json()));

// Test settle for driver 13 (all settled already)
console.log('\n=== Settle driver 13 (already all settled) ===');
const r2 = await fetch('http://localhost:4001/api/cod/settle', {
  method: 'POST',
  headers: { Authorization: 'Bearer ' + token, 'x-tenant-id': '1', 'Content-Type': 'application/json' },
  body: JSON.stringify({ driver_id: 13 })
});
console.log('Status:', r2.status);
console.log('Response:', JSON.stringify(await r2.json()));

process.exit(0);
