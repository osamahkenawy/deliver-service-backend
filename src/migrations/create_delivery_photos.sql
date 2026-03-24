-- delivery_photos: multi-photo proof of delivery per order/stop
-- Plan-based limits: starter=5, growth=10, enterprise=10 photos per stop

CREATE TABLE IF NOT EXISTS delivery_photos (
  id            INT AUTO_INCREMENT PRIMARY KEY,
  tenant_id     INT NOT NULL,
  order_id      INT NOT NULL,
  stop_id       INT DEFAULT NULL,
  driver_id     INT NOT NULL,
  photo_url     VARCHAR(500) NOT NULL,
  photo_type    ENUM('proof_of_delivery','pickup_proof','damage','other') DEFAULT 'proof_of_delivery',
  caption       VARCHAR(255) DEFAULT NULL,
  lat           DECIMAL(10,7) DEFAULT NULL,
  lng           DECIMAL(10,7) DEFAULT NULL,
  uploaded_at   TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_dp_tenant_order (tenant_id, order_id),
  INDEX idx_dp_stop (stop_id),
  INDEX idx_dp_driver (driver_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
