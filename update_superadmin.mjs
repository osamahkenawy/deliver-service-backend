import 'dotenv/config';
import mysql from 'mysql2/promise';
import bcrypt from 'bcryptjs';

const conn = await mysql.createConnection({
  host: process.env.DB_HOST || '127.0.0.1',
  port: process.env.DB_PORT || 3306,
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASSWORD || 'RootPassword123!',
  database: process.env.DB_NAME || 'trasealla_delivery',
});

const NEW_EMAIL = 'info@trasealla.com';
const NEW_PASS  = 'ALPHa251611@';

const hash = await bcrypt.hash(NEW_PASS, 10);

const [existing] = await conn.execute(
  'SELECT id, username, email FROM super_admins WHERE email = ?', [NEW_EMAIL]
);

if (existing.length > 0) {
  await conn.execute('UPDATE super_admins SET password = ?, is_active = 1 WHERE email = ?', [hash, NEW_EMAIL]);
  console.log(`✅ Updated password for existing ${NEW_EMAIL} (id=${existing[0].id})`);
} else {
  const [old] = await conn.execute("SELECT id FROM super_admins WHERE email = 'superadmin@trasealla.com'");
  if (old.length > 0) {
    await conn.execute('UPDATE super_admins SET email = ?, password = ? WHERE id = ?', [NEW_EMAIL, hash, old[0].id]);
    console.log(`✅ Updated superadmin: email → ${NEW_EMAIL}, password updated (id=${old[0].id})`);
  } else {
    await conn.execute(
      "INSERT INTO super_admins (username, email, password, full_name, role, is_active) VALUES ('superadmin', ?, ?, 'Super Admin', 'super_admin', TRUE)",
      [NEW_EMAIL, hash]
    );
    console.log(`✅ Created new superadmin: ${NEW_EMAIL}`);
  }
}

const [admins] = await conn.execute('SELECT id, username, email, role, is_active FROM super_admins');
console.table(admins);
await conn.end();
