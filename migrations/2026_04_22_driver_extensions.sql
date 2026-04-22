-- ─── 2026-04-22 driver extensions ─────────────────────────────────────
-- Adds driver_documents (M1), driver_refresh_tokens (S5), phone_verified
-- column on drivers (S4), and app_versions table for min-version (DM11).

-- M1 — Driver document store (KYC, license, insurance, registration)
CREATE TABLE IF NOT EXISTS driver_documents (
  id            BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  tenant_id     BIGINT UNSIGNED NOT NULL,
  driver_id     BIGINT UNSIGNED NOT NULL,
  doc_type      ENUM('national_id','license','insurance','registration','other') NOT NULL,
  file_url      VARCHAR(512) NOT NULL,
  file_name     VARCHAR(255) DEFAULT NULL,
  expiry_date   DATE DEFAULT NULL,
  status        ENUM('pending','approved','rejected') NOT NULL DEFAULT 'pending',
  reviewed_by   BIGINT UNSIGNED DEFAULT NULL,
  reviewed_at   DATETIME DEFAULT NULL,
  notes         TEXT DEFAULT NULL,
  created_at    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_dd_tenant_driver (tenant_id, driver_id),
  KEY idx_dd_expiry (expiry_date),
  KEY idx_dd_status (status),
  CONSTRAINT fk_dd_driver FOREIGN KEY (driver_id) REFERENCES drivers(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- S4 — phone ownership flag (lightweight, defaults TRUE for backward-compat)
ALTER TABLE drivers
  ADD COLUMN IF NOT EXISTS phone_verified TINYINT(1) NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS phone_verified_at DATETIME DEFAULT NULL;

-- S5 — refresh-token store
CREATE TABLE IF NOT EXISTS driver_refresh_tokens (
  id            BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  tenant_id     BIGINT UNSIGNED NOT NULL,
  driver_id     BIGINT UNSIGNED NOT NULL,
  user_id       BIGINT UNSIGNED DEFAULT NULL,
  token_hash    CHAR(64) NOT NULL,           -- sha256 of refresh token
  user_agent    VARCHAR(255) DEFAULT NULL,
  ip            VARCHAR(64) DEFAULT NULL,
  expires_at    DATETIME NOT NULL,
  revoked_at    DATETIME DEFAULT NULL,
  created_at    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_drt_token (token_hash),
  KEY idx_drt_driver (driver_id, revoked_at),
  KEY idx_drt_expires (expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- DM11 — Min-version configuration per platform (one row per platform per tenant; tenant_id=NULL is global default)
CREATE TABLE IF NOT EXISTS driver_app_versions (
  id              BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  tenant_id       BIGINT UNSIGNED DEFAULT NULL,
  platform        ENUM('android','ios') NOT NULL,
  min_version     VARCHAR(32) NOT NULL,        -- semver, e.g. '1.4.0'
  latest_version  VARCHAR(32) DEFAULT NULL,
  force_update    TINYINT(1) NOT NULL DEFAULT 0,
  release_notes   TEXT DEFAULT NULL,
  store_url       VARCHAR(512) DEFAULT NULL,
  updated_at      DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_dav_tenant_platform (tenant_id, platform)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
