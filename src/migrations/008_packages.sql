-- ============================================================
-- 008 — Packages Layer (Enterprise Logistics Model)
--
-- Order → Packages → Stops → Barcode Tracking
-- Each order can contain 1..N physical packages, each with:
--   • its own barcode / tracking number
--   • its own recipient + destination
--   • its own weight, dimensions, status
--   • its own COD amount
--   • proof-of-delivery (signature, photo)
--
-- The package is the atomic trackable unit (like Aramex, DHL, Fetchr).
-- ============================================================

-- ============================================================
-- 1. PACKAGES TABLE
-- ============================================================
CREATE TABLE IF NOT EXISTS packages (
  id INT AUTO_INCREMENT PRIMARY KEY,
  tenant_id INT NOT NULL,
  order_id INT NOT NULL,

  -- Tracking identity
  barcode VARCHAR(60) NOT NULL,
  tracking_number VARCHAR(60) NOT NULL,
  sequence INT NOT NULL DEFAULT 1 COMMENT 'Package 1, 2, 3… within the order',

  -- Recipient (may differ per package)
  recipient_name VARCHAR(255),
  recipient_phone VARCHAR(50),
  recipient_email VARCHAR(255),
  address TEXT,
  area VARCHAR(100),
  emirate VARCHAR(100) DEFAULT 'Dubai',
  lat DECIMAL(10,8) DEFAULT NULL,
  lng DECIMAL(11,8) DEFAULT NULL,

  -- Physical properties
  weight_kg DECIMAL(8,3) DEFAULT NULL,
  dimensions VARCHAR(100) COMMENT 'LxWxH in cm',
  category ENUM('parcel','document','food','grocery','medicine','electronics','fragile','other') DEFAULT 'parcel',
  description TEXT,
  special_instructions TEXT,

  -- Financial
  cod_amount DECIMAL(10,2) DEFAULT 0.00,
  cod_collected TINYINT DEFAULT 0,
  delivery_fee DECIMAL(10,2) DEFAULT 0.00,

  -- Status (package-level lifecycle)
  status ENUM(
    'created',
    'warehouse_in',
    'assigned',
    'picked_up',
    'in_transit',
    'out_for_delivery',
    'delivered',
    'failed',
    'returned',
    'cancelled'
  ) DEFAULT 'created',

  -- Timestamps
  picked_up_at TIMESTAMP NULL DEFAULT NULL,
  in_transit_at TIMESTAMP NULL DEFAULT NULL,
  delivered_at TIMESTAMP NULL DEFAULT NULL,
  failed_at TIMESTAMP NULL DEFAULT NULL,
  returned_at TIMESTAMP NULL DEFAULT NULL,
  failure_reason TEXT,

  -- Proof of delivery
  signature_url VARCHAR(500),
  proof_photo_url VARCHAR(500),

  notes TEXT,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,

  -- Indexes
  UNIQUE KEY uk_barcode (barcode),
  UNIQUE KEY uk_tracking_number (tracking_number),
  INDEX idx_pkg_tenant (tenant_id),
  INDEX idx_pkg_order (order_id),
  INDEX idx_pkg_status (status),
  INDEX idx_pkg_recipient_phone (recipient_phone),

  -- Foreign keys
  FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE,
  FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;


-- ============================================================
-- 2. ADD package_id TO order_stops (link stops → packages)
-- ============================================================
-- Safe: uses ALTER IGNORE + column-exists guard in runtime migration

-- ============================================================
-- 3. ADD package_id TO order_scan_logs (scan events → packages)
-- ============================================================
-- Safe: uses ALTER IGNORE + column-exists guard in runtime migration

-- ============================================================
-- 4. PACKAGE TRACKING NUMBER SEQUENCE (per tenant)
-- ============================================================
CREATE TABLE IF NOT EXISTS package_sequences (
  tenant_id INT NOT NULL PRIMARY KEY,
  last_sequence INT NOT NULL DEFAULT 0,
  tenant_code VARCHAR(10) NOT NULL DEFAULT '',
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- ============================================================
-- 5. UPDATE orders TABLE — add package count columns
-- ============================================================
-- total_packages and package tracking reference
-- (Safe to run multiple times — ALTER IGNORE or runtime migration handles dupes)
