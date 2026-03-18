import { query, execute } from './src/lib/database.js';

async function migrate() {
  try {
    const cols = await query('SHOW COLUMNS FROM landing_contacts');
    const colNames = cols.map(c => c.Field);
    console.log('Current columns:', colNames.join(', '));

    if (!colNames.includes('status')) {
      await execute(`ALTER TABLE landing_contacts
        ADD COLUMN status ENUM('new','read','replied','archived') DEFAULT 'new' AFTER source,
        ADD COLUMN notes TEXT AFTER status,
        ADD COLUMN updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP AFTER notes,
        ADD INDEX idx_status (status)`);
      console.log('Added: status, notes, updated_at columns');
    } else {
      console.log('status column already exists');
    }

    if (!colNames.includes('phone')) {
      await execute(`ALTER TABLE landing_contacts ADD COLUMN phone VARCHAR(50) AFTER email`);
      console.log('Added: phone column');
    } else {
      console.log('phone column already exists');
    }

    const newCols = await query('SHOW COLUMNS FROM landing_contacts');
    console.log('Updated columns:', newCols.map(c => c.Field).join(', '));

    process.exit(0);
  } catch (e) {
    console.error('Migration error:', e.message);
    process.exit(1);
  }
}
migrate();
