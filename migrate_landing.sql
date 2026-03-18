-- Add landing-page-specific columns to plans table
ALTER TABLE plans ADD COLUMN base_stops INT DEFAULT 0 AFTER max_orders_per_month;
ALTER TABLE plans ADD COLUMN extra_rate_aed DECIMAL(8,4) DEFAULT 0 AFTER base_stops;
ALTER TABLE plans ADD COLUMN is_featured TINYINT(1) DEFAULT 0 AFTER extra_rate_aed;
ALTER TABLE plans ADD COLUMN badge_key VARCHAR(100) DEFAULT NULL AFTER is_featured;
ALTER TABLE plans ADD COLUMN landing_features JSON DEFAULT NULL AFTER badge_key;
ALTER TABLE plans ADD COLUMN landing_visible TINYINT(1) DEFAULT 1 AFTER landing_features;
ALTER TABLE plans ADD COLUMN sort_order INT DEFAULT 0 AFTER landing_visible;

-- Seed landing pricing data into existing plans
UPDATE plans SET base_stops=1000, extra_rate_aed=0.0400, is_featured=0, badge_key=NULL, sort_order=1, landing_visible=1,
  landing_features='["starterF1","starterF2","starterF3","starterF4","starterF5","starterF6"]' WHERE slug='starter';

UPDATE plans SET base_stops=2000, extra_rate_aed=0.0600, is_featured=1, badge_key='pricing.bestForFleets', sort_order=2, landing_visible=1,
  landing_features='["growthF1","growthF2","growthF3","growthF4","growthF5"]' WHERE slug='professional';

UPDATE plans SET base_stops=12000, extra_rate_aed=0.0700, is_featured=0, badge_key=NULL, sort_order=3, landing_visible=1,
  landing_features='["enterpriseF1","enterpriseF2","enterpriseF3","enterpriseF4"]' WHERE slug='enterprise';

-- Create landing_contacts table
CREATE TABLE IF NOT EXISTS landing_contacts (
  id INT AUTO_INCREMENT PRIMARY KEY,
  first_name VARCHAR(100) NOT NULL,
  last_name VARCHAR(100),
  email VARCHAR(255) NOT NULL,
  phone VARCHAR(50),
  subject VARCHAR(255),
  message TEXT,
  source VARCHAR(50) DEFAULT 'landing_page',
  ip_address VARCHAR(45),
  user_agent TEXT,
  status ENUM('new','read','replied','archived') DEFAULT 'new',
  notes TEXT,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_email (email),
  INDEX idx_status (status),
  INDEX idx_created (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Create trial_requests table
CREATE TABLE IF NOT EXISTS trial_requests (
  id INT AUTO_INCREMENT PRIMARY KEY,
  first_name VARCHAR(100) NOT NULL,
  last_name VARCHAR(100),
  email VARCHAR(255) NOT NULL,
  company_name VARCHAR(255),
  phone VARCHAR(50),
  plan_slug VARCHAR(100) DEFAULT 'starter',
  estimated_deliveries INT DEFAULT 0,
  source VARCHAR(50) DEFAULT 'landing_page',
  ip_address VARCHAR(45),
  user_agent TEXT,
  status ENUM('pending','email_sent','activated','expired','rejected') DEFAULT 'pending',
  notes TEXT,
  tenant_id INT DEFAULT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_email (email),
  INDEX idx_status (status),
  INDEX idx_created (created_at),
  UNIQUE KEY uk_email (email)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
