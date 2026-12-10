-- Migration 0008: online orders (QR table ordering + delivery-app inbox) and
-- the central menu for chains. Apply to EVERY edition database, e.g.:
--   npx wrangler d1 execute vipercore-releases-india-restaurant --remote --file=migrations/0008_online_orders.sql
--   npx wrangler d1 execute vipercore-releases-india-retail     --remote --file=migrations/0008_online_orders.sql
--   npx wrangler d1 execute vipercore-releases-uae-restaurant   --remote --file=migrations/0008_online_orders.sql
--   npx wrangler d1 execute vipercore-releases-uae-retail       --remote --file=migrations/0008_online_orders.sql
-- Run it once per database: ALTER TABLE ADD COLUMN fails if repeated.

-- Outlet switches, set by the till. hook_secret is the per-outlet HMAC secret
-- for delivery-app webhooks; NULL means the delivery inbox is off.
ALTER TABLE cloud_outlets ADD COLUMN ordering_enabled INTEGER NOT NULL DEFAULT 0;
ALTER TABLE cloud_outlets ADD COLUMN hook_secret TEXT;

-- A chain menu copy needs the on/off switch and the tax rate, not only the
-- live "available" flag (which also folds in stock).
ALTER TABLE cloud_menu_items ADD COLUMN is_on INTEGER NOT NULL DEFAULT 1;
ALTER TABLE cloud_menu_items ADD COLUMN tax_rate NUMERIC;

-- One row per dining table with a QR. The token in the QR URL is random per
-- table; the till can rotate all of them ("New QR codes").
CREATE TABLE IF NOT EXISTS cloud_tables (
    tenant_id INTEGER NOT NULL,
    table_id INTEGER NOT NULL,
    label TEXT NOT NULL,
    token TEXT NOT NULL,
    PRIMARY KEY (tenant_id, table_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_cloud_tables_token ON cloud_tables (tenant_id, token);

-- Orders from guests (source 'qr') and delivery apps (source = provider id).
-- `seq` increases on every cloud-side change; the till polls "seq > cursor".
-- `claimed_till` is the till that received the order, so an outlet with two
-- tills never imports one order twice.
CREATE TABLE IF NOT EXISTS online_orders (
    id TEXT PRIMARY KEY,
    tenant_id INTEGER NOT NULL,
    seq INTEGER NOT NULL,
    source TEXT NOT NULL,
    external_id TEXT,
    kind TEXT NOT NULL CHECK (kind IN ('dine-in', 'take-away', 'delivery')),
    table_id INTEGER,
    table_label TEXT,
    customer_name TEXT,
    customer_phone TEXT,
    address TEXT,
    note TEXT,
    items TEXT NOT NULL,
    total NUMERIC NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'accepted', 'preparing', 'ready', 'completed', 'rejected', 'cancelled')),
    reason TEXT,
    guest_key TEXT,
    claimed_till TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (tenant_id, source, external_id)
);
CREATE INDEX IF NOT EXISTS idx_online_orders_seq ON online_orders (tenant_id, seq);
CREATE INDEX IF NOT EXISTS idx_online_orders_open ON online_orders (tenant_id, status, table_id);

-- Fixed-window counters for the guest order form and webhooks. Cheaper than a
-- Durable Object and enough to stop a prankster or a runaway script.
CREATE TABLE IF NOT EXISTS rate_limits (
    key TEXT PRIMARY KEY,
    window_start INTEGER NOT NULL,
    hits INTEGER NOT NULL
);

-- Central menu for chains: the owner copies one outlet's menu to others. The
-- receiving tills fetch the pending push and apply it only after staff confirm.
CREATE TABLE IF NOT EXISTS menu_snapshots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    owner_email TEXT NOT NULL,
    source_tenant_id INTEGER NOT NULL,
    source_name TEXT,
    items TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS menu_pushes (
    snapshot_id INTEGER NOT NULL,
    target_tenant_id INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'applied', 'declined', 'superseded')),
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    decided_at TEXT,
    PRIMARY KEY (snapshot_id, target_tenant_id)
);
CREATE INDEX IF NOT EXISTS idx_menu_pushes_target ON menu_pushes (target_tenant_id, status);
