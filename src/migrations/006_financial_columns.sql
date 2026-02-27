-- ============================================================
-- MIGRATION 006: Financial Columns — Commission, VAT, Net Payout
-- Date: 2026-02-26
-- Features: #60 Commission Engine, #61 VAT Auto-Application, #62 Net Payout
-- ============================================================

-- ── Add commission & VAT & net payout columns to orders ──
ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS commission_rate DECIMAL(5,2) DEFAULT 0.00 COMMENT 'Platform commission % at time of order',
  ADD COLUMN IF NOT EXISTS commission_amount DECIMAL(12,2) DEFAULT 0.00 COMMENT 'Computed commission on this order',
  ADD COLUMN IF NOT EXISTS vat_rate DECIMAL(5,2) DEFAULT 0.00 COMMENT 'VAT % applied at order time',
  ADD COLUMN IF NOT EXISTS vat_amount DECIMAL(12,2) DEFAULT 0.00 COMMENT 'VAT computed on delivery_fee',
  ADD COLUMN IF NOT EXISTS platform_fee DECIMAL(12,2) DEFAULT 0.00 COMMENT 'Any extra platform fixed fee',
  ADD COLUMN IF NOT EXISTS net_payable DECIMAL(12,2) DEFAULT 0.00 COMMENT 'Net amount payable to merchant after all deductions';

-- ── Ensure settings table can store commission & VAT config ──
-- These are stored as key/value in the existing `settings` table:
--   platform_commission_percent  (number)  — e.g. 15
--   vat_enabled                  (boolean) — true/false
--   vat_rate                     (number)  — e.g. 5
--   vat_number                   (string)  — TRN e.g. "100XXXXXXXXX003"
--   apply_vat_on_delivery_fee    (boolean) — whether to charge VAT on delivery fee
--   apply_vat_on_cod             (boolean) — whether to charge VAT on COD amount
