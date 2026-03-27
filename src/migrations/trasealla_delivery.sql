-- ============================================================
-- Trasealla Solutions Platform — Full DB Schema
-- Database: trasealla_delivery
-- ============================================================

CREATE DATABASE IF NOT EXISTS trasealla_delivery CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
USE trasealla_delivery;

-- ============================================================
-- 1. PLANS (subscription tiers — managed by super admin)
-- ============================================================
CREATE TABLE IF NOT EXISTS plans (
  id INT AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(100) NOT NULL,
  slug VARCHAR(100) NOT NULL UNIQUE,
  description VARCHAR(500) DEFAULT NULL,
  max_drivers INT DEFAULT 10,
  max_users INT DEFAULT 5,
  max_orders_per_month INT DEFAULT 1000,
  price_aed DECIMAL(10,2) DEFAULT 0.00,
  setup_fee_aed DECIMAL(10,2) DEFAULT 0.00,
  features JSON,
  is_active BOOLEAN DEFAULT TRUE,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

INSERT INTO plans (name, slug, description, max_drivers, max_users, max_orders_per_month, price_aed, setup_fee_aed, features) VALUES
('Starter', 'starter', '1,000 base deliveries and unlimited drivers and dashboard members', 999999, 999999, 1000, 125.00, 0.00, '["Create and optimize routes","Unlimited merchants and drivers","Real-time tracking and notifications","1 custom delivery property","5 proof of delivery photos per stop","30 day data history"]'),
('Growth', 'professional', '2,000 base deliveries and unlimited drivers and dashboard members', 999999, 999999, 2000, 225.00, 0.00, '["Everything in Starter","Branded recipient tracking page","Custom notification sender ID","3 custom delivery properties","Extra proof of delivery photos per stop (10)","1 year data history"]'),
('Enterprise', 'enterprise', '12,000 base deliveries and unlimited drivers and dashboard members', 999999, 999999, 12000, 415.00, 0.00, '["Everything in Growth","Personalized onboarding","Geofencing-restricted deliveries","10 custom delivery properties","5 year data history","Dedicated account manager"]');

-- ============================================================
-- 2. TENANTS (businesses using the platform)
-- ============================================================
CREATE TABLE IF NOT EXISTS tenants (
  id INT AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(255) NOT NULL,
  slug VARCHAR(100) NOT NULL UNIQUE,
  type ENUM('ecommerce','restaurant','corporate','other') DEFAULT 'other',
  plan_id INT,
  status ENUM('active','suspended','trial','cancelled') DEFAULT 'trial',
  logo_url VARCHAR(500),
  logo_url_white VARCHAR(500),
  phone VARCHAR(50),
  email VARCHAR(255),
  address TEXT,
  city VARCHAR(100),
  emirate ENUM('Dubai','Abu Dhabi','Sharjah','Ajman','Umm Al Quwain','Ras Al Khaimah','Fujairah') DEFAULT 'Dubai',
  country VARCHAR(10) DEFAULT 'UAE',
  currency VARCHAR(10) DEFAULT 'AED',
  timezone VARCHAR(50) DEFAULT 'Asia/Dubai',
  trial_ends_at TIMESTAMP NULL,
  billing_cycle_start TIMESTAMP NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  FOREIGN KEY (plan_id) REFERENCES plans(id)
);

-- ============================================================
-- 3. USERS (all platform users — linked to tenant + role)
-- ============================================================
CREATE TABLE IF NOT EXISTS users (
  id INT AUTO_INCREMENT PRIMARY KEY,
  tenant_id INT,
  full_name VARCHAR(255) NOT NULL,
  username VARCHAR(100) NOT NULL UNIQUE,
  email VARCHAR(255) NOT NULL UNIQUE,
  phone VARCHAR(50),
  password VARCHAR(255) NOT NULL,
  role ENUM('superadmin','admin','dispatcher','driver','client') NOT NULL DEFAULT 'admin',
  avatar_url VARCHAR(500),
  is_active BOOLEAN DEFAULT TRUE,
  is_owner BOOLEAN DEFAULT FALSE,
  last_login_at TIMESTAMP NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE
);

-- ============================================================
-- 4. DRIVERS
-- ============================================================
CREATE TABLE IF NOT EXISTS drivers (
  id INT AUTO_INCREMENT PRIMARY KEY,
  tenant_id INT NOT NULL,
  user_id INT,
  full_name VARCHAR(255) NOT NULL,
  phone VARCHAR(50) NOT NULL,
  email VARCHAR(255),
  national_id VARCHAR(100),
  license_number VARCHAR(100),
  vehicle_type ENUM('motorcycle','car','van','truck') DEFAULT 'motorcycle',
  vehicle_plate VARCHAR(50),
  vehicle_model VARCHAR(100),
  vehicle_color VARCHAR(50),
  status ENUM('available','busy','offline','on_break') DEFAULT 'offline',
  is_active BOOLEAN DEFAULT TRUE,
  avatar_url VARCHAR(500),
  rating DECIMAL(3,2) DEFAULT 5.00,
  total_deliveries INT DEFAULT 0,
  zone_id INT,
  notes TEXT,
  joined_at DATE,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL
);

-- ============================================================
-- 5. ZONES (UAE delivery zones)
-- ============================================================
CREATE TABLE IF NOT EXISTS zones (
  id INT AUTO_INCREMENT PRIMARY KEY,
  tenant_id INT NOT NULL,
  name VARCHAR(255) NOT NULL,
  emirate ENUM('Dubai','Abu Dhabi','Sharjah','Ajman','Umm Al Quwain','Ras Al Khaimah','Fujairah') NOT NULL,
  polygon JSON COMMENT 'GeoJSON polygon coordinates',
  color VARCHAR(20) DEFAULT '#3B82F6',
  is_active BOOLEAN DEFAULT TRUE,
  notes TEXT,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE
);

-- ============================================================
-- 6. PRICING RULES
-- ============================================================
CREATE TABLE IF NOT EXISTS pricing_rules (
  id INT AUTO_INCREMENT PRIMARY KEY,
  tenant_id INT NOT NULL,
  name VARCHAR(255) NOT NULL,
  zone_id INT,
  client_type ENUM('ecommerce','restaurant','corporate','all') DEFAULT 'all',
  base_price DECIMAL(10,2) NOT NULL DEFAULT 15.00,
  price_per_km DECIMAL(10,2) DEFAULT 0.00,
  price_per_kg DECIMAL(10,2) DEFAULT 0.00,
  min_price DECIMAL(10,2) DEFAULT 10.00,
  max_price DECIMAL(10,2) DEFAULT 500.00,
  cod_fee_pct DECIMAL(5,2) DEFAULT 0.00 COMMENT 'COD percentage fee',
  express_surcharge DECIMAL(10,2) DEFAULT 10.00,
  is_active BOOLEAN DEFAULT TRUE,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE,
  FOREIGN KEY (zone_id) REFERENCES zones(id) ON DELETE SET NULL
);

-- ============================================================
-- 7. CLIENTS (B2B accounts or end-recipients)
-- ============================================================
CREATE TABLE IF NOT EXISTS clients (
  id INT AUTO_INCREMENT PRIMARY KEY,
  tenant_id INT NOT NULL,
  user_id INT,
  full_name VARCHAR(255) NOT NULL,
  company_name VARCHAR(255),
  email VARCHAR(255),
  phone VARCHAR(50) NOT NULL,
  phone_alt VARCHAR(50),
  type ENUM('individual','business','ecommerce','restaurant','corporate','other') DEFAULT 'individual',
  client_category ENUM('ecommerce','restaurant','corporate','retail','wholesale','food','logistics','healthcare','tech','other') DEFAULT 'other',
  address_line1 TEXT,
  address_line2 TEXT,
  area VARCHAR(100),
  city VARCHAR(100),
  emirate ENUM('Dubai','Abu Dhabi','Sharjah','Ajman','Umm Al Quwain','Ras Al Khaimah','Fujairah') DEFAULT 'Dubai',
  latitude DECIMAL(10,7),
  longitude DECIMAL(10,7),
  zone_id INT,
  credit_limit DECIMAL(10,2) DEFAULT 0.00,
  credit_used DECIMAL(10,2) DEFAULT 0.00,
  is_active BOOLEAN DEFAULT TRUE,
  notes TEXT,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL,
  FOREIGN KEY (zone_id) REFERENCES zones(id) ON DELETE SET NULL
);

-- ============================================================
-- 8. ORDERS (master order table)
-- ============================================================
CREATE TABLE IF NOT EXISTS orders (
  id INT AUTO_INCREMENT PRIMARY KEY,
  tenant_id INT NOT NULL,
  order_number VARCHAR(100) NOT NULL UNIQUE,
  client_id INT,
  driver_id INT,
  zone_id INT,
  pricing_rule_id INT,

  -- Sender info
  sender_name VARCHAR(255),
  sender_phone VARCHAR(50),
  sender_address TEXT,
  sender_lat DECIMAL(10,7),
  sender_lng DECIMAL(10,7),

  -- Recipient info
  recipient_name VARCHAR(255) NOT NULL,
  recipient_phone VARCHAR(50) NOT NULL,
  recipient_address TEXT NOT NULL,
  recipient_area VARCHAR(100),
  recipient_emirate ENUM('Dubai','Abu Dhabi','Sharjah','Ajman','Umm Al Quwain','Ras Al Khaimah','Fujairah') DEFAULT 'Dubai',
  recipient_lat DECIMAL(10,7),
  recipient_lng DECIMAL(10,7),

  -- Order details
  order_type ENUM('standard','express','same_day','scheduled','return') DEFAULT 'standard',
  category ENUM('parcel','document','food','grocery','medicine','electronics','fragile','other') DEFAULT 'parcel',
  weight_kg DECIMAL(8,3),
  dimensions VARCHAR(100) COMMENT 'LxWxH in cm',
  description TEXT,
  special_instructions TEXT,

  -- Scheduling
  scheduled_at TIMESTAMP NULL,
  picked_up_at TIMESTAMP NULL,
  delivered_at TIMESTAMP NULL,
  failed_at TIMESTAMP NULL,

  -- Payment
  payment_method ENUM('cod','prepaid','credit','wallet') DEFAULT 'cod',
  payment_status ENUM('pending','partial','paid','refunded') DEFAULT 'pending',
  cod_amount DECIMAL(10,2) DEFAULT 0.00,
  delivery_fee DECIMAL(10,2) DEFAULT 0.00,
  discount DECIMAL(10,2) DEFAULT 0.00,
  total_amount DECIMAL(10,2) DEFAULT 0.00,

  -- Status
  status ENUM('pending','confirmed','assigned','accepted','picked_up','in_transit','delivered','failed','returned','cancelled') DEFAULT 'pending',
  cancellation_reason TEXT,
  failure_reason TEXT,

  -- Tracking
  tracking_token VARCHAR(100) UNIQUE,
  signature_url VARCHAR(500),
  proof_of_delivery_url VARCHAR(500),

  notes TEXT,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE,
  FOREIGN KEY (client_id) REFERENCES clients(id) ON DELETE SET NULL,
  FOREIGN KEY (driver_id) REFERENCES drivers(id) ON DELETE SET NULL,
  FOREIGN KEY (zone_id) REFERENCES zones(id) ON DELETE SET NULL
);

-- ============================================================
-- 9. ORDER ITEMS
-- ============================================================
CREATE TABLE IF NOT EXISTS order_items (
  id INT AUTO_INCREMENT PRIMARY KEY,
  order_id INT NOT NULL,
  name VARCHAR(255) NOT NULL,
  quantity INT DEFAULT 1,
  weight_kg DECIMAL(8,3),
  unit_price DECIMAL(10,2) DEFAULT 0.00,
  notes TEXT,
  FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE
);

-- ============================================================
-- 10. ORDER STATUS LOGS (full timeline per order)
-- ============================================================
CREATE TABLE IF NOT EXISTS order_status_logs (
  id INT AUTO_INCREMENT PRIMARY KEY,
  order_id INT NOT NULL,
  status ENUM('pending','confirmed','assigned','accepted','picked_up','in_transit','delivered','failed','returned','cancelled') NOT NULL,
  changed_by INT COMMENT 'user_id who made the change',
  note TEXT,
  lat DECIMAL(10,7),
  lng DECIMAL(10,7),
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE
);

-- ============================================================
-- 11. ORDER ASSIGNMENTS (driver assignment records)
-- ============================================================
CREATE TABLE IF NOT EXISTS order_assignments (
  id INT AUTO_INCREMENT PRIMARY KEY,
  order_id INT NOT NULL,
  driver_id INT NOT NULL,
  assigned_by INT COMMENT 'user_id',
  assigned_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  accepted_at TIMESTAMP NULL,
  rejected_at TIMESTAMP NULL,
  rejection_reason TEXT,
  is_current BOOLEAN DEFAULT TRUE,
  FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE,
  FOREIGN KEY (driver_id) REFERENCES drivers(id) ON DELETE CASCADE
);

-- ============================================================
-- 12. DRIVER LOCATIONS (GPS ping history)
-- ============================================================
CREATE TABLE IF NOT EXISTS driver_locations (
  id INT AUTO_INCREMENT PRIMARY KEY,
  driver_id INT NOT NULL,
  order_id INT,
  lat DECIMAL(10,7) NOT NULL,
  lng DECIMAL(10,7) NOT NULL,
  speed DECIMAL(5,2),
  heading DECIMAL(5,2),
  accuracy DECIMAL(8,2),
  recorded_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (driver_id) REFERENCES drivers(id) ON DELETE CASCADE,
  FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE SET NULL
);

-- ============================================================
-- 13. NOTIFICATIONS LOG
-- ============================================================
CREATE TABLE IF NOT EXISTS notifications (
  id INT AUTO_INCREMENT PRIMARY KEY,
  tenant_id INT NOT NULL,
  type ENUM('sms','whatsapp','push','email') NOT NULL,
  recipient_phone VARCHAR(50),
  recipient_email VARCHAR(255),
  template_key VARCHAR(100),
  message TEXT NOT NULL,
  order_id INT,
  user_id INT,
  driver_id INT,
  status ENUM('pending','sent','delivered','failed') DEFAULT 'pending',
  error_message TEXT,
  sent_at TIMESTAMP NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE,
  FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE SET NULL
);

-- ============================================================
-- 14. WALLETS
-- ============================================================
CREATE TABLE IF NOT EXISTS wallets (
  id INT AUTO_INCREMENT PRIMARY KEY,
  tenant_id INT NOT NULL UNIQUE,
  balance DECIMAL(12,2) DEFAULT 0.00,
  cod_pending DECIMAL(12,2) DEFAULT 0.00 COMMENT 'COD collected not yet settled',
  currency VARCHAR(10) DEFAULT 'AED',
  last_transaction_at TIMESTAMP NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE
);

-- ============================================================
-- 15. WALLET TRANSACTIONS
-- ============================================================
CREATE TABLE IF NOT EXISTS wallet_transactions (
  id INT AUTO_INCREMENT PRIMARY KEY,
  wallet_id INT NOT NULL,
  tenant_id INT NOT NULL,
  type ENUM('topup','charge','cod_credit','cod_debit','refund','adjustment') NOT NULL,
  amount DECIMAL(12,2) NOT NULL,
  balance_before DECIMAL(12,2),
  balance_after DECIMAL(12,2),
  reference VARCHAR(255),
  order_id INT,
  description TEXT,
  created_by INT,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (wallet_id) REFERENCES wallets(id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE,
  FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE SET NULL
);

-- ============================================================
-- 16. INVOICES
-- ============================================================
CREATE TABLE IF NOT EXISTS invoices (
  id INT AUTO_INCREMENT PRIMARY KEY,
  tenant_id INT NOT NULL,
  invoice_number VARCHAR(100) NOT NULL UNIQUE,
  period_start DATE,
  period_end DATE,
  total_orders INT DEFAULT 0,
  subtotal DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  tax_pct DECIMAL(5,2) DEFAULT 5.00 COMMENT 'UAE VAT 5%',
  tax_amount DECIMAL(12,2) DEFAULT 0.00,
  total_amount DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  status ENUM('draft','issued','paid','overdue','cancelled') DEFAULT 'draft',
  due_date DATE,
  paid_at TIMESTAMP NULL,
  pdf_url VARCHAR(500),
  notes TEXT,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE
);

-- ============================================================
-- 17. API KEYS (for 3rd party integrations)
-- ============================================================
CREATE TABLE IF NOT EXISTS api_keys (
  id INT AUTO_INCREMENT PRIMARY KEY,
  tenant_id INT NOT NULL,
  name VARCHAR(255) NOT NULL,
  api_key VARCHAR(255) NOT NULL UNIQUE,
  secret VARCHAR(255),
  permissions JSON COMMENT '["orders:create","orders:read","tracking:read"]',
  last_used_at TIMESTAMP NULL,
  expires_at TIMESTAMP NULL,
  is_active BOOLEAN DEFAULT TRUE,
  created_by INT,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE
);

-- ============================================================
-- 18. SETTINGS (per-tenant key-value config)
-- ============================================================
CREATE TABLE IF NOT EXISTS settings (
  id INT AUTO_INCREMENT PRIMARY KEY,
  tenant_id INT NOT NULL,
  `key` VARCHAR(100) NOT NULL,
  `value` TEXT,
  type ENUM('string','number','boolean','json') DEFAULT 'string',
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY unique_tenant_key (tenant_id, `key`),
  FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE
);

-- ============================================================
-- 19. SUPER ADMINS (platform-level administrators)
-- ============================================================
CREATE TABLE IF NOT EXISTS super_admins (
  id INT AUTO_INCREMENT PRIMARY KEY,
  username VARCHAR(100) NOT NULL UNIQUE,
  email VARCHAR(255) NOT NULL UNIQUE,
  password VARCHAR(255) NOT NULL,
  full_name VARCHAR(255),
  role ENUM('super_admin','support') DEFAULT 'super_admin',
  permissions JSON,
  is_active BOOLEAN DEFAULT TRUE,
  last_login TIMESTAMP NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);

-- ============================================================
-- INDEXES
-- ============================================================
CREATE INDEX idx_orders_tenant ON orders(tenant_id);
CREATE INDEX idx_orders_status ON orders(status);
CREATE INDEX idx_orders_driver ON orders(driver_id);
CREATE INDEX idx_orders_client ON orders(client_id);
CREATE INDEX idx_orders_tracking ON orders(tracking_token);
CREATE INDEX idx_orders_created ON orders(created_at);
CREATE INDEX idx_drivers_tenant ON drivers(tenant_id);
CREATE INDEX idx_drivers_status ON drivers(status);
CREATE INDEX idx_status_logs_order ON order_status_logs(order_id);
CREATE INDEX idx_driver_locations_driver ON driver_locations(driver_id);
CREATE INDEX idx_notifications_tenant ON notifications(tenant_id);
CREATE INDEX idx_wallet_txn_tenant ON wallet_transactions(tenant_id);

-- ============================================================
-- ORDER SCAN LOGS (driver/warehouse QR scan events)
-- ============================================================
CREATE TABLE IF NOT EXISTS order_scan_logs (
  id INT AUTO_INCREMENT PRIMARY KEY,
  order_id INT NOT NULL,
  tenant_id INT NOT NULL,
  scanned_by INT NULL,
  scan_type ENUM('driver_scan','warehouse_in','warehouse_out','pickup_scan','delivery_scan') DEFAULT 'driver_scan',
  lat DECIMAL(10,8) NULL,
  lng DECIMAL(11,8) NULL,
  note TEXT NULL,
  scanned_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE INDEX idx_scan_logs_order  ON order_scan_logs(order_id);
CREATE INDEX idx_scan_logs_tenant ON order_scan_logs(tenant_id);
-- ============================================================
-- INVOICES (auto-generated from confirmed orders)
-- ============================================================
CREATE TABLE IF NOT EXISTS invoices (
  id INT AUTO_INCREMENT PRIMARY KEY,
  tenant_id INT NOT NULL,
  order_id INT,
  invoice_number VARCHAR(20) NOT NULL,
  client_id INT NOT NULL,
  subtotal DECIMAL(12,2) DEFAULT 0,
  discount_amount DECIMAL(12,2) DEFAULT 0,
  discount_type ENUM('fixed','percentage') DEFAULT 'fixed',
  tax_rate DECIMAL(5,2) DEFAULT 0,
  tax_amount DECIMAL(12,2) DEFAULT 0,
  total_amount DECIMAL(12,2) DEFAULT 0,
  amount_paid DECIMAL(12,2) DEFAULT 0,
  currency VARCHAR(10) DEFAULT 'AED',
  status ENUM('draft','sent','paid','partially_paid','overdue','void','cancelled') DEFAULT 'draft',
  payment_method VARCHAR(50),
  paid_at DATETIME NULL,
  due_date DATE NULL,
  notes TEXT,
  created_by INT,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_tenant (tenant_id),
  INDEX idx_invoice_number (invoice_number),
  INDEX idx_order_id (order_id),
  INDEX idx_client (client_id),
  INDEX idx_status (status),
  FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE,
  FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE SET NULL,
  FOREIGN KEY (client_id) REFERENCES clients(id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- ============================================================
-- INVOICE ITEMS (line items in invoices)
-- ============================================================
CREATE TABLE IF NOT EXISTS invoice_items (
  id INT AUTO_INCREMENT PRIMARY KEY,
  invoice_id INT NOT NULL,
  item_type ENUM('delivery','cod','discount') DEFAULT 'delivery',
  description VARCHAR(255) NOT NULL,
  quantity INT DEFAULT 1,
  unit_price DECIMAL(12,2) DEFAULT 0,
  discount DECIMAL(12,2) DEFAULT 0,
  total DECIMAL(12,2) DEFAULT 0,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_invoice (invoice_id),
  FOREIGN KEY (invoice_id) REFERENCES invoices(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE INDEX idx_invoices_tenant ON invoices(tenant_id);
CREATE INDEX idx_invoices_status ON invoices(status);
CREATE INDEX idx_invoices_client ON invoices(client_id);
CREATE INDEX idx_invoices_created ON invoices(created_at);