-- ============================================================
-- Update plans table with correct features matching landing page
-- Run this AFTER update_plans_landing.sql
-- ============================================================

-- Update Starter plan
UPDATE plans SET
  name = 'Starter',
  description = '1,000 base deliveries and unlimited drivers and dashboard members',
  max_drivers = 999999,
  max_users = 999999,
  max_orders_per_month = 1000,
  price_aed = 125.00,
  setup_fee_aed = 0.00,
  base_stops = 1000,
  extra_rate_aed = 0.0070,
  is_featured = 0,
  badge_key = NULL,
  landing_visible = 1,
  sort_order = 1,
  features = '[
    "Create and optimize routes",
    "Unlimited merchants and drivers",
    "Real-time tracking and notifications",
    "5 proof of delivery photos per stop",
    "30 day report history",
    "Barcode scanning",
    "Custom delivery zones",
    "Route optimization",
    "Unlimited routes",
    "Live route tracking & updates",
    "Interactive map & timeline views",
    "Route spreadsheet upload",
    "Custom time windows",
    "Standard route manifests",
    "Performance analytics",
    "Live chat support",
    "Signature capture",
    "Geotags and timestamps",
    "Strictness control",
    "Cash on delivery",
    "Driver live location tracking",
    "Customized SMS notifications",
    "Customized email notifications",
    "Standard recipient tracking page",
    "Read/Write API",
    "Webhook API",
    "Zapier integration",
    "Shopify integration"
  ]',
  landing_features = '["driverAppFree","starterF1","starterF2","starterF3","starterF4","starterF5","starterF6"]'
WHERE slug = 'starter';

-- Update Growth (Professional) plan
UPDATE plans SET
  name = 'Growth',
  description = '2,000 base deliveries and unlimited drivers and dashboard members',
  max_drivers = 999999,
  max_users = 999999,
  max_orders_per_month = 2000,
  price_aed = 225.00,
  setup_fee_aed = 0.00,
  base_stops = 2000,
  extra_rate_aed = 0.0100,
  is_featured = 1,
  badge_key = 'pricing.bestForFleets',
  landing_visible = 1,
  sort_order = 2,
  features = '[
    "Everything in Starter",
    "Orders with up to 50 stops",
    "Required photo or signature proof",
    "Extra proof of delivery photos per stop (10)",
    "1 year report history"
  ]',
  landing_features = '["driverAppFree","growthF1","growthF2","growthF3","growthF4","growthF5"]'
WHERE slug = 'professional';

-- Update Enterprise plan
UPDATE plans SET
  name = 'Enterprise',
  description = '12,000 base deliveries and unlimited drivers and dashboard members',
  max_drivers = 999999,
  max_users = 999999,
  max_orders_per_month = 12000,
  price_aed = 415.00,
  setup_fee_aed = 0.00,
  base_stops = 12000,
  extra_rate_aed = 0.0120,
  is_featured = 0,
  badge_key = NULL,
  landing_visible = 1,
  sort_order = 3,
  features = '[
    "Everything in Growth",
    "Personalized onboarding",
    "Orders with up to 200 stops",
    "5 year report history",
    "Dedicated account manager"
  ]',
  landing_features = '["driverAppFree","enterpriseF1","enterpriseF2","enterpriseF3","enterpriseF4"]'
WHERE slug = 'enterprise';
