-- ═══════════════════════════════════════════════════════════════
-- Migration 007: Complete Financial Modules (#63-#109)
-- ═══════════════════════════════════════════════════════════════

-- #63 Surge pricing rules
CREATE TABLE IF NOT EXISTS surge_rules (
  id            INT AUTO_INCREMENT PRIMARY KEY,
  tenant_id     INT NOT NULL,
  name          VARCHAR(100) NOT NULL,
  day_of_week   TINYINT COMMENT '0=Sun, 1=Mon … 6=Sat, NULL=all',
  start_hour    TINYINT NOT NULL DEFAULT 0,
  end_hour      TINYINT NOT NULL DEFAULT 23,
  multiplier    DECIMAL(4,2) NOT NULL DEFAULT 1.50,
  zone_id       INT,
  is_active     TINYINT(1) DEFAULT 1,
  created_at    TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_tenant (tenant_id),
  INDEX idx_active (tenant_id, is_active)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- #66 Bank accounts for withdrawal
CREATE TABLE IF NOT EXISTS bank_accounts (
  id              INT AUTO_INCREMENT PRIMARY KEY,
  tenant_id       INT NOT NULL,
  account_holder  VARCHAR(255) NOT NULL,
  bank_name       VARCHAR(255) NOT NULL,
  iban            VARCHAR(50) NOT NULL,
  swift_code      VARCHAR(20),
  currency        VARCHAR(10) DEFAULT 'AED',
  is_default      TINYINT(1) DEFAULT 0,
  created_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_tenant (tenant_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- #66 Withdrawal requests
CREATE TABLE IF NOT EXISTS withdrawal_requests (
  id              INT AUTO_INCREMENT PRIMARY KEY,
  tenant_id       INT NOT NULL,
  bank_account_id INT NOT NULL,
  amount          DECIMAL(12,2) NOT NULL,
  status          ENUM('pending','approved','processing','completed','rejected') DEFAULT 'pending',
  reference       VARCHAR(100),
  notes           TEXT,
  requested_by    INT,
  approved_by     INT,
  approved_at     DATETIME,
  completed_at    DATETIME,
  created_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_tenant (tenant_id),
  INDEX idx_status (status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- #67 Settlement schedules
CREATE TABLE IF NOT EXISTS settlement_schedules (
  id              INT AUTO_INCREMENT PRIMARY KEY,
  tenant_id       INT NOT NULL,
  frequency       ENUM('daily','weekly','biweekly','monthly') DEFAULT 'weekly',
  next_run        DATETIME,
  payment_method  VARCHAR(50) DEFAULT 'bank_transfer',
  is_active       TINYINT(1) DEFAULT 1,
  created_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_tenant (tenant_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- #84 Commission rules (category-based)
CREATE TABLE IF NOT EXISTS commission_rules (
  id              INT AUTO_INCREMENT PRIMARY KEY,
  tenant_id       INT NOT NULL,
  name            VARCHAR(100) NOT NULL,
  category        VARCHAR(100),
  order_type      VARCHAR(50),
  rate            DECIMAL(5,2) NOT NULL DEFAULT 10.00,
  min_amount      DECIMAL(12,2) DEFAULT 0,
  is_active       TINYINT(1) DEFAULT 1,
  created_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_tenant (tenant_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- #85 Refunds table
CREATE TABLE IF NOT EXISTS refunds (
  id              INT AUTO_INCREMENT PRIMARY KEY,
  tenant_id       INT NOT NULL,
  order_id        INT NOT NULL,
  invoice_id      INT,
  amount          DECIMAL(12,2) NOT NULL,
  reason          TEXT,
  status          ENUM('pending','approved','rejected','completed') DEFAULT 'pending',
  refund_method   VARCHAR(50) DEFAULT 'wallet',
  requested_by    INT,
  approved_by     INT,
  approved_at     DATETIME,
  completed_at    DATETIME,
  created_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_tenant (tenant_id),
  INDEX idx_order (order_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- #93 Comprehensive audit logs
CREATE TABLE IF NOT EXISTS audit_logs (
  id              INT AUTO_INCREMENT PRIMARY KEY,
  tenant_id       INT NOT NULL,
  user_id         INT,
  action          VARCHAR(100) NOT NULL,
  entity_type     VARCHAR(50) NOT NULL,
  entity_id       INT,
  old_value       JSON,
  new_value       JSON,
  ip_address      VARCHAR(45),
  user_agent      VARCHAR(500),
  created_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_tenant (tenant_id),
  INDEX idx_entity (entity_type, entity_id),
  INDEX idx_user (user_id),
  INDEX idx_created (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- #108 Disputes
CREATE TABLE IF NOT EXISTS disputes (
  id              INT AUTO_INCREMENT PRIMARY KEY,
  tenant_id       INT NOT NULL,
  order_id        INT,
  invoice_id      INT,
  merchant_id     INT,
  amount          DECIMAL(12,2) NOT NULL DEFAULT 0,
  reason          TEXT NOT NULL,
  status          ENUM('open','investigating','resolved','closed') DEFAULT 'open',
  resolution      TEXT,
  resolved_by     INT,
  resolved_at     DATETIME,
  created_by      INT,
  created_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_tenant (tenant_id),
  INDEX idx_status (status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- #101 Driver earnings
CREATE TABLE IF NOT EXISTS driver_earnings (
  id              INT AUTO_INCREMENT PRIMARY KEY,
  tenant_id       INT NOT NULL,
  driver_id       INT NOT NULL,
  order_id        INT NOT NULL,
  earning_type    ENUM('delivery','tip','bonus','penalty') DEFAULT 'delivery',
  amount          DECIMAL(12,2) NOT NULL DEFAULT 0,
  status          ENUM('pending','paid','cancelled') DEFAULT 'pending',
  paid_at         DATETIME,
  created_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_tenant_driver (tenant_id, driver_id),
  INDEX idx_order (order_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Add columns to orders for distance and failure tracking
-- ALTER TABLE orders ADD COLUMN calculated_distance_km DECIMAL(8,2) DEFAULT NULL;
-- ALTER TABLE orders ADD COLUMN failure_reason VARCHAR(255) DEFAULT NULL;
-- (failure_reason already exists, calculated_distance_km added via runtime migration)

-- Add columns to clients for tax exemption (#88)
-- ALTER TABLE clients ADD COLUMN tax_exempt TINYINT(1) DEFAULT 0;
-- ALTER TABLE clients ADD COLUMN tax_exempt_certificate VARCHAR(255) DEFAULT NULL;
-- (added via runtime migration)

-- Add type column to invoices for credit notes (#89)
-- ALTER TABLE invoices ADD COLUMN invoice_type ENUM('invoice','credit_note') DEFAULT 'invoice';
-- ALTER TABLE invoices ADD COLUMN original_invoice_id INT DEFAULT NULL;
-- (added via runtime migration)

-- Add earning_type to wallet_transactions (#69)
-- ALTER TABLE wallet_transactions ADD COLUMN earning_type ENUM('cod','prepaid','credit','withdrawal','refund') DEFAULT 'cod';
-- (added via runtime migration)

-- Add held_balance to wallets (#79)
-- ALTER TABLE wallets ADD COLUMN held_balance DECIMAL(12,2) DEFAULT 0;
-- (added via runtime migration)
