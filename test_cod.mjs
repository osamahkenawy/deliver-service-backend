import 'dotenv/config';
import { query } from './src/lib/database.js';

// Unsettled COD orders per driver
const rows = await query(`
  SELECT o.driver_id, d.full_name, COUNT(*) as cnt, SUM(o.cod_amount) as unsettled_total
  FROM orders o
  LEFT JOIN drivers d ON o.driver_id = d.id
  WHERE o.tenant_id = 1 AND o.payment_method = 'cod' AND o.status = 'delivered' AND o.cod_collected != 2
  GROUP BY o.driver_id
`);
console.log('Unsettled COD by driver:');
rows.forEach(r => console.log('  driver', r.driver_id, r.full_name, ':', r.cnt, 'orders, AED', r.unsettled_total));

// Already settled
const settled = await query(`
  SELECT o.driver_id, d.full_name, COUNT(*) as cnt, SUM(o.cod_amount) as settled_total
  FROM orders o
  LEFT JOIN drivers d ON o.driver_id = d.id
  WHERE o.tenant_id = 1 AND o.payment_method = 'cod' AND o.status = 'delivered' AND o.cod_collected = 2
  GROUP BY o.driver_id
`);
console.log('\nAlready settled by driver:');
settled.forEach(r => console.log('  driver', r.driver_id, r.full_name, ':', r.cnt, 'orders, AED', r.settled_total));

process.exit(0);
