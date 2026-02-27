import { execute, query } from './src/lib/database.js';

// 1. Create roles table
await execute(`
  CREATE TABLE IF NOT EXISTS roles (
    id          INT AUTO_INCREMENT PRIMARY KEY,
    tenant_id   INT NOT NULL,
    name        VARCHAR(100) NOT NULL,
    name_ar     VARCHAR(100) DEFAULT NULL,
    slug        VARCHAR(50)  NOT NULL,
    description VARCHAR(255) DEFAULT NULL,
    modules     JSON         DEFAULT NULL,
    is_system   TINYINT(1)   DEFAULT 0,
    is_active   TINYINT(1)   DEFAULT 1,
    created_at  TIMESTAMP    DEFAULT CURRENT_TIMESTAMP,
    updated_at  TIMESTAMP    DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY uniq_tenant_slug (tenant_id, slug),
    KEY idx_tenant (tenant_id),
    CONSTRAINT fk_roles_tenant FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
`);
console.log('✅ roles table created');

// 2. Add role_id column to users
try {
  await execute('ALTER TABLE users ADD COLUMN role_id INT DEFAULT NULL AFTER role');
  console.log('✅ users.role_id column added');
} catch(e) {
  if (e.code === 'ER_DUP_FIELDNAME') console.log('⏭ users.role_id already exists');
  else throw e;
}

// 3. Add FK constraint
try {
  await execute('ALTER TABLE users ADD CONSTRAINT fk_users_role FOREIGN KEY (role_id) REFERENCES roles(id) ON DELETE SET NULL');
  console.log('✅ FK constraint added');
} catch(e) {
  if (e.message.includes('Duplicate') || e.message.includes('already exists')) console.log('⏭ FK already exists');
  else console.log('⚠ FK warning:', e.message);
}

// 4. Seed default roles for all tenants
const tenants = await query('SELECT id FROM tenants');

const ALL_MODULES = [
  'dashboard','orders','dispatch','drivers','clients','live-map',
  'shipment-tracking','bulk-import','returns','wallet','invoices',
  'cod','reports','performance','zones','pricing','notifications','settings','integrations'
];
const DISPATCHER_MODULES = [
  'dashboard','orders','dispatch','drivers','clients','live-map',
  'shipment-tracking','bulk-import','returns','wallet','invoices',
  'cod','reports','performance'
];
const DRIVER_MODULES = ['driver-dashboard','my-deliveries','driver-scan','barcode'];
const CLIENT_MODULES = [];

const defaults = [
  { name:'Admin', name_ar:'مدير', slug:'admin', desc:'Full access to all modules', modules:ALL_MODULES, is_system:1 },
  { name:'Dispatcher', name_ar:'مرسل', slug:'dispatcher', desc:'Operations and finance access', modules:DISPATCHER_MODULES, is_system:1 },
  { name:'Driver', name_ar:'سائق', slug:'driver', desc:'Driver-specific tools only', modules:DRIVER_MODULES, is_system:1 },
  { name:'Client', name_ar:'عميل', slug:'client', desc:'Client portal access', modules:CLIENT_MODULES, is_system:1 },
];

for (const t of tenants) {
  for (const r of defaults) {
    try {
      await execute(
        'INSERT INTO roles (tenant_id, name, name_ar, slug, description, modules, is_system) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [t.id, r.name, r.name_ar, r.slug, r.desc, JSON.stringify(r.modules), r.is_system]
      );
      console.log(`  ✅ Tenant ${t.id}: seeded ${r.name}`);
    } catch(e) {
      if (e.code === 'ER_DUP_ENTRY') console.log(`  ⏭ Tenant ${t.id}: ${r.name} exists`);
      else throw e;
    }
  }
}

// 5. Link existing users to their role records
const roles = await query('SELECT id, tenant_id, slug FROM roles');
for (const role of roles) {
  const result = await execute(
    'UPDATE users SET role_id = ? WHERE tenant_id = ? AND role = ? AND role_id IS NULL',
    [role.id, role.tenant_id, role.slug]
  );
  if (result.affectedRows > 0) {
    console.log(`✅ Linked ${result.affectedRows} user(s) to ${role.slug} (tenant ${role.tenant_id})`);
  }
}

// 6. Verify
const check = await query('SELECT u.id, u.full_name, u.role, u.role_id, r.name as role_name FROM users u LEFT JOIN roles r ON u.role_id = r.id ORDER BY u.id');
console.table(check);

console.log('\n✅ Migration complete!');
process.exit(0);
