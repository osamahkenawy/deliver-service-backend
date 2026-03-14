-- Migration: Add email verification support to users table
-- Run: mysql -u root -pRootPassword123! traseallo_delivery < src/migrations/add_email_verification.sql

-- Add email_verified flag
ALTER TABLE users
  ADD COLUMN email_verified TINYINT(1) NOT NULL DEFAULT 0 AFTER is_owner;

-- Add verification token and expiry
ALTER TABLE users
  ADD COLUMN email_verification_token VARCHAR(255) NULL AFTER email_verified,
  ADD COLUMN email_verification_expires DATETIME NULL AFTER email_verification_token;

-- Add index for fast token lookup
ALTER TABLE users
  ADD INDEX idx_email_verification_token (email_verification_token);

-- Mark all existing users as verified (they were created before this feature)
UPDATE users SET email_verified = 1 WHERE email_verified = 0;

-- Add 'pending_verification' to tenant status enum if not already present
ALTER TABLE tenants
  MODIFY COLUMN status ENUM('active','inactive','suspended','trial','cancelled','trial_expired','past_due','pending_verification')
  DEFAULT 'active';
