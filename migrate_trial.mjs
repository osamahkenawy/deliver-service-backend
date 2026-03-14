import mysql from 'mysql2/promise';

const pool = mysql.createPool({
  host: 'localhost',
  port: 3306,
  user: 'root',
  password: 'RootPassword123!',
  database: 'traseallo_delivery',
});

async function migrate() {
  const conn = await pool.getConnection();
  try {
    // 1. Check current tenants status enum
    const [cols] = await conn.query("SHOW COLUMNS FROM tenants WHERE Field = 'status'");
    console.log('Current tenants.status:', cols[0]?.Type);

    // 2. Expand tenants.status enum to include trial_expired
    if (!cols[0]?.Type?.includes('trial_expired')) {
      await conn.query("ALTER TABLE tenants MODIFY COLUMN status ENUM('active','inactive','suspended','trial','cancelled','trial_expired','past_due') DEFAULT 'active'");
      console.log('✅ tenants.status enum expanded');
    } else {
      console.log('✅ tenants.status already has trial_expired');
    }

    // 3. Verify subscriptions trial fields exist
    const [subCols] = await conn.query('SHOW COLUMNS FROM subscriptions');
    const colNames = subCols.map(c => c.Field);
    console.log('Subscription trial columns:', colNames.filter(c => c.includes('trial')).join(', '));

    // 4. Check subscriptions.status enum
    const statusCol = subCols.find(c => c.Field === 'status');
    console.log('Current subscriptions.status:', statusCol?.Type);

    console.log('\n✅ Migration complete!');
  } finally {
    conn.release();
    await pool.end();
  }
}

migrate().catch(e => { console.error(e); process.exit(1); });
