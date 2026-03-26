-- Add route data columns to orders table
ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS route_distance_km DECIMAL(8,2) DEFAULT NULL AFTER delivery_fee,
  ADD COLUMN IF NOT EXISTS route_duration_min DECIMAL(8,1) DEFAULT NULL AFTER route_distance_km,
  ADD COLUMN IF NOT EXISTS route_polyline JSON DEFAULT NULL AFTER route_duration_min;
