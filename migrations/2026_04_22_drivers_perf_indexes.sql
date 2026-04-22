-- ═══════════════════════════════════════════════════════════════
-- Drivers module — performance indexes (P3)
-- Adds composite indexes that the audit (DRIVERS_BUGS.txt) called out
-- as missing. Run once per environment. All statements are idempotent
-- (use IF NOT EXISTS or wrap in IGNORE).
-- ═══════════════════════════════════════════════════════════════

-- Drivers list / status filtering (B1 + P1 + P3)
ALTER TABLE drivers
  ADD INDEX IF NOT EXISTS idx_drivers_tenant_status (tenant_id, status);

ALTER TABLE drivers
  ADD INDEX IF NOT EXISTS idx_drivers_tenant_active (tenant_id, is_active);

ALTER TABLE drivers
  ADD INDEX IF NOT EXISTS idx_drivers_tenant_zone (tenant_id, zone_id);

ALTER TABLE drivers
  ADD INDEX IF NOT EXISTS idx_drivers_user (user_id);

ALTER TABLE drivers
  ADD INDEX IF NOT EXISTS idx_drivers_phone (phone);

-- Driver location lookups (live-locations, location-history, B7 / B11)
ALTER TABLE driver_locations
  ADD INDEX IF NOT EXISTS idx_dl_driver_recorded (driver_id, recorded_at);

ALTER TABLE driver_locations
  ADD INDEX IF NOT EXISTS idx_dl_recorded (recorded_at);

-- Orders ↔ driver joins for the new aggregate stats subquery (B1)
ALTER TABLE orders
  ADD INDEX IF NOT EXISTS idx_orders_tenant_driver_status (tenant_id, driver_id, status);

ALTER TABLE orders
  ADD INDEX IF NOT EXISTS idx_orders_driver_created (driver_id, created_at);

-- Driver earnings reads (P6)
ALTER TABLE driver_earnings
  ADD INDEX IF NOT EXISTS idx_de_tenant_driver (tenant_id, driver_id);

ALTER TABLE driver_earnings
  ADD INDEX IF NOT EXISTS idx_de_status (tenant_id, status);
