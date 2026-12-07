-- Migration 0005: Razorpay billing + India download keys.
-- Apply to every edition database, e.g.:
--   npx wrangler d1 execute vipercore-releases-india-restaurant --remote --file=worker/migrations/0005_billing.sql
--
-- 1) download_keys.product was CHECK (product IN ('restaurant','retail')), but
--    the India editions look keys up as 'india-restaurant' / 'india-retail',
--    so no India download key could ever be stored. SQLite cannot drop a
--    CHECK, so the table is rebuilt (it holds a handful of rows).
CREATE TABLE IF NOT EXISTS download_keys_v2 (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    key_code TEXT NOT NULL UNIQUE,
    product TEXT NOT NULL CHECK (product IN ('restaurant', 'retail', 'india-restaurant', 'india-retail')),
    version TEXT,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
    download_count INTEGER NOT NULL DEFAULT 0,
    last_used_at TEXT,
    notes TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
INSERT OR IGNORE INTO download_keys_v2 (id, key_code, product, version, status, download_count, last_used_at, notes, created_at)
    SELECT id, key_code, product, version, status, download_count, last_used_at, notes, created_at FROM download_keys;
DROP TABLE download_keys;
ALTER TABLE download_keys_v2 RENAME TO download_keys;
CREATE INDEX IF NOT EXISTS idx_download_keys_lookup ON download_keys (key_code, status);

-- 2) One row per Razorpay subscription. Created when checkout starts; keys are
--    issued once the customer authorises the mandate; renewals arrive by
--    webhook and extend the linked tenant's subscription.
CREATE TABLE IF NOT EXISTS billing_accounts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    razorpay_subscription_id TEXT NOT NULL UNIQUE,
    plan TEXT NOT NULL CHECK (plan IN ('monthly', 'yearly')),
    status TEXT NOT NULL DEFAULT 'created',
    current_end TEXT,
    customer_name TEXT,
    business_name TEXT,
    email TEXT,
    phone TEXT,
    activation_key_id INTEGER REFERENCES activation_keys(id),
    download_key_id INTEGER REFERENCES download_keys(id),
    tenant_id INTEGER REFERENCES tenants(id),
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_billing_accounts_key ON billing_accounts (activation_key_id);
CREATE INDEX IF NOT EXISTS idx_billing_accounts_tenant ON billing_accounts (tenant_id);

-- 3) Webhook idempotency: Razorpay retries deliveries.
CREATE TABLE IF NOT EXISTS billing_events (
    event_id TEXT PRIMARY KEY,
    event TEXT NOT NULL,
    received_at TEXT NOT NULL DEFAULT (datetime('now'))
);
