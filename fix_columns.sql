-- Fix missing columns - MySQL compatible (uses stored procedure for safe column adds)

DELIMITER //
DROP PROCEDURE IF EXISTS add_col//
CREATE PROCEDURE add_col(
  IN p_table VARCHAR(64),
  IN p_column VARCHAR(64),
  IN p_definition VARCHAR(500)
)
BEGIN
  SET @col_exists = (
    SELECT COUNT(*) FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = p_table AND COLUMN_NAME = p_column
  );
  IF @col_exists = 0 THEN
    SET @ddl = CONCAT('ALTER TABLE `', p_table, '` ADD COLUMN `', p_column, '` ', p_definition);
    PREPARE stmt FROM @ddl;
    EXECUTE stmt;
    DEALLOCATE PREPARE stmt;
  END IF;
END//
DELIMITER ;

-- ========== ORDERS TABLE ==========
CALL add_col('orders', 'recipient_email', 'VARCHAR(255) DEFAULT NULL');
CALL add_col('orders', 'commission_rate', 'DECIMAL(5,2) DEFAULT 0.00');
CALL add_col('orders', 'commission_amount', 'DECIMAL(10,2) DEFAULT 0.00');
CALL add_col('orders', 'vat_rate', 'DECIMAL(5,2) DEFAULT 0.00');
CALL add_col('orders', 'vat_amount', 'DECIMAL(10,2) DEFAULT 0.00');
CALL add_col('orders', 'platform_fee', 'DECIMAL(10,2) DEFAULT 0.00');
CALL add_col('orders', 'net_payable', 'DECIMAL(10,2) DEFAULT 0.00');
CALL add_col('orders', 'pregenerated_token_id', 'INT DEFAULT NULL');
CALL add_col('orders', 'awb_number', 'VARCHAR(40) DEFAULT NULL');
CALL add_col('orders', 'in_transit_at', 'TIMESTAMP NULL DEFAULT NULL');
CALL add_col('orders', 'returned_at', 'TIMESTAMP NULL DEFAULT NULL');
CALL add_col('orders', 'cancelled_at', 'TIMESTAMP NULL DEFAULT NULL');
CALL add_col('orders', 'cod_collected', 'TINYINT NOT NULL DEFAULT 0');
CALL add_col('orders', 'cod_collected_at', 'TIMESTAMP NULL DEFAULT NULL');
CALL add_col('orders', 'driver_rating', 'TINYINT UNSIGNED DEFAULT NULL');
CALL add_col('orders', 'driver_rated_at', 'TIMESTAMP NULL DEFAULT NULL');
CALL add_col('orders', 'pickup_status', "VARCHAR(30) DEFAULT 'none'");
CALL add_col('orders', 'pickup_scheduled_at', 'TIMESTAMP NULL DEFAULT NULL');
CALL add_col('orders', 'pickup_scheduled_end', 'TIMESTAMP NULL DEFAULT NULL');
CALL add_col('orders', 'pickup_driver_id', 'INT DEFAULT NULL');
CALL add_col('orders', 'pickup_confirmed_at', 'TIMESTAMP NULL DEFAULT NULL');
CALL add_col('orders', 'pickup_notes', 'TEXT DEFAULT NULL');
CALL add_col('orders', 'barcode', 'VARCHAR(100) DEFAULT NULL');
CALL add_col('orders', 'reference_id', 'VARCHAR(255) DEFAULT NULL');
CALL add_col('orders', 'created_via', 'VARCHAR(50) DEFAULT NULL');
CALL add_col('orders', 'total_amount', 'DECIMAL(10,2) DEFAULT 0.00');

-- ========== DRIVERS TABLE ==========
CALL add_col('drivers', 'photo_url', 'VARCHAR(500) DEFAULT NULL');
CALL add_col('drivers', 'zone_id', 'INT DEFAULT NULL');

-- ========== CLIENTS TABLE ==========
CALL add_col('clients', 'company_name', 'VARCHAR(255) DEFAULT NULL');
CALL add_col('clients', 'is_verified', 'TINYINT DEFAULT 0');
CALL add_col('clients', 'verification_token', 'VARCHAR(255) DEFAULT NULL');
CALL add_col('clients', 'verification_expires', 'TIMESTAMP NULL DEFAULT NULL');
CALL add_col('clients', 'reset_token', 'VARCHAR(255) DEFAULT NULL');
CALL add_col('clients', 'reset_token_expires', 'TIMESTAMP NULL DEFAULT NULL');
CALL add_col('clients', 'last_login_at', 'TIMESTAMP NULL DEFAULT NULL');
CALL add_col('clients', 'password_hash', 'VARCHAR(255) DEFAULT NULL');

-- ========== USERS TABLE ==========
CALL add_col('users', 'role_id', 'INT DEFAULT NULL');
CALL add_col('users', 'permissions', 'JSON DEFAULT NULL');

-- Cleanup procedure
DROP PROCEDURE IF EXISTS add_col;

-- ========== PICKUP REQUESTS TABLE ==========
CREATE TABLE IF NOT EXISTS pickup_requests (
  id INT AUTO_INCREMENT PRIMARY KEY,
  tenant_id INT NOT NULL,
  order_id INT,
  client_id INT,
  driver_id INT,
  status VARCHAR(30) DEFAULT 'pending',
  scheduled_at TIMESTAMP NULL DEFAULT NULL,
  scheduled_end TIMESTAMP NULL DEFAULT NULL,
  pickup_address TEXT,
  pickup_lat DECIMAL(10,8) DEFAULT NULL,
  pickup_lng DECIMAL(11,8) DEFAULT NULL,
  notes TEXT,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);

SELECT 'All columns added successfully!' AS result;
