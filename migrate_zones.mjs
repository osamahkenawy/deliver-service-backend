import { execute, query } from './src/lib/database.js';

async function addCol(table, col, def) {
  try {
    await execute(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
    console.log(`Added ${col}`);
  } catch (e) {
    if (e.message.includes('Duplicate column')) {
      console.log(`Column ${col} already exists`);
    } else {
      throw e;
    }
  }
}

try {
  await addCol('zones', 'city', 'VARCHAR(100) DEFAULT NULL AFTER emirate');
  await addCol('zones', 'base_delivery_fee', 'DECIMAL(10,2) DEFAULT 0.00 AFTER city');
  await addCol('zones', 'extra_km_fee', 'DECIMAL(10,2) DEFAULT 0.00 AFTER base_delivery_fee');
  await addCol('zones', 'max_weight_kg', 'DECIMAL(10,2) DEFAULT NULL AFTER extra_km_fee');
  await addCol('zones', 'estimated_minutes', 'INT DEFAULT NULL AFTER max_weight_kg');
  await addCol('zones', 'radius', 'DECIMAL(12,2) DEFAULT NULL AFTER polygon');
  await addCol('zones', 'center_lat', 'DECIMAL(10,7) DEFAULT NULL AFTER radius');
  await addCol('zones', 'center_lng', 'DECIMAL(10,7) DEFAULT NULL AFTER center_lat');

  const cols = await query('SHOW COLUMNS FROM zones');
  console.log('All columns:', cols.map(c => c.Field).join(', '));
  process.exit(0);
} catch (e) {
  console.error('Error:', e.message);
  process.exit(1);
}
