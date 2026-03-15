-- Add missing columns needed by the public pricing API
ALTER TABLE plans
  ADD COLUMN base_stops INT DEFAULT 1000 AFTER max_orders_per_month,
  ADD COLUMN extra_rate_aed DECIMAL(10,4) DEFAULT 0.0070 AFTER base_stops,
  ADD COLUMN is_featured TINYINT(1) DEFAULT 0 AFTER setup_fee_aed,
  ADD COLUMN badge_key VARCHAR(100) DEFAULT NULL AFTER is_featured,
  ADD COLUMN landing_features JSON DEFAULT NULL AFTER badge_key,
  ADD COLUMN landing_visible TINYINT(1) DEFAULT 1 AFTER landing_features,
  ADD COLUMN sort_order INT DEFAULT 0 AFTER landing_visible;

-- Populate the new columns for each plan
UPDATE plans SET base_stops = 1000, extra_rate_aed = 0.0070, is_featured = 0, badge_key = NULL, landing_visible = 1, sort_order = 1, landing_features = '["driverAppFree","starterF1","starterF2","starterF3","starterF4","starterF5","starterF6"]' WHERE slug = 'starter';

UPDATE plans SET base_stops = 2000, extra_rate_aed = 0.0100, is_featured = 1, badge_key = 'pricing.bestForFleets', landing_visible = 1, sort_order = 2, landing_features = '["driverAppFree","growthF1","growthF2","growthF3","growthF4","growthF5"]' WHERE slug = 'professional';

UPDATE plans SET base_stops = 12000, extra_rate_aed = 0.0120, is_featured = 0, badge_key = NULL, landing_visible = 1, sort_order = 3, landing_features = '["driverAppFree","enterpriseF1","enterpriseF2","enterpriseF3","enterpriseF4"]' WHERE slug = 'enterprise';
