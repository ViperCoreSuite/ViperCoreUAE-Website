-- Migration 0006: cloud add-ons (owner dashboard, online menu, receipt feedback).
-- Apply to every edition database, e.g.:
--   npx wrangler d1 execute vipercore-releases-india-restaurant --remote --file=worker/migrations/0006_cloud.sql
--
-- Tills push a summary of their sales and their menu here (authenticated by
-- their signed licence lease). `till` is the install id, so two tills of one
-- outlet never collide on bill numbers.

CREATE TABLE IF NOT EXISTS cloud_outlets (
    tenant_id INTEGER PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
    slug TEXT NOT NULL UNIQUE,
    name TEXT,
    address TEXT,
    phone TEXT,
    owner_email TEXT,
    owner_password_hash TEXT,
    menu_public INTEGER NOT NULL DEFAULT 0,
    feedback_enabled INTEGER NOT NULL DEFAULT 0,
    last_sync_at TEXT,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_cloud_outlets_owner ON cloud_outlets (owner_email);

CREATE TABLE IF NOT EXISTS cloud_orders (
    tenant_id INTEGER NOT NULL,
    till TEXT NOT NULL,
    billno INTEGER NOT NULL,
    business_date TEXT NOT NULL,
    created_at TEXT,
    total NUMERIC NOT NULL,
    tax NUMERIC NOT NULL DEFAULT 0,
    payment_method TEXT,
    order_type TEXT,
    cashier TEXT,
    status TEXT NOT NULL DEFAULT 'paid' CHECK (status IN ('paid', 'deleted')),
    refunded NUMERIC NOT NULL DEFAULT 0,
    synced_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (tenant_id, till, billno)
);
CREATE INDEX IF NOT EXISTS idx_cloud_orders_date ON cloud_orders (tenant_id, business_date);

CREATE TABLE IF NOT EXISTS cloud_order_items (
    tenant_id INTEGER NOT NULL,
    till TEXT NOT NULL,
    billno INTEGER NOT NULL,
    item_name TEXT NOT NULL,
    category TEXT,
    quantity NUMERIC NOT NULL,
    line_total NUMERIC NOT NULL,
    PRIMARY KEY (tenant_id, till, billno, item_name)
);

CREATE TABLE IF NOT EXISTS cloud_menu_items (
    tenant_id INTEGER NOT NULL,
    item_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    category TEXT,
    category_order INTEGER NOT NULL DEFAULT 0,
    price NUMERIC NOT NULL,
    veg INTEGER NOT NULL DEFAULT 0,
    available INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY (tenant_id, item_id)
);

CREATE TABLE IF NOT EXISTS cloud_feedback (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant_id INTEGER NOT NULL,
    till TEXT NOT NULL,
    billno INTEGER NOT NULL,
    rating INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
    comment TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (tenant_id, till, billno)
);
CREATE INDEX IF NOT EXISTS idx_cloud_feedback_tenant ON cloud_feedback (tenant_id, created_at);
