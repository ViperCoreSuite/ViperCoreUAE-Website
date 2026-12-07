-- Migration 0004: subscription licensing (signed licence leases).
-- Apply to every edition database (uae-restaurant, uae-retail,
-- india-restaurant, india-retail), e.g.:
--   npx wrangler d1 execute vipercore-releases-india-restaurant --remote --file=worker/migrations/0004_license_lease.sql
--
-- Activation keys now carry the subscription they start: plan name, paid
-- period in days, and how many tills may run on it. The subscription row keeps
-- the device limit so it can be changed on renewal/upgrade.

ALTER TABLE activation_keys ADD COLUMN plan_name TEXT NOT NULL DEFAULT 'monthly';
ALTER TABLE activation_keys ADD COLUMN period_days INTEGER NOT NULL DEFAULT 30;
ALTER TABLE activation_keys ADD COLUMN max_devices INTEGER NOT NULL DEFAULT 1;

ALTER TABLE tenant_subscriptions ADD COLUMN max_devices INTEGER NOT NULL DEFAULT 1;

CREATE INDEX IF NOT EXISTS idx_tenant_devices_fingerprint ON tenant_devices (tenant_id, machine_fingerprint_hash);
