-- Full ViperCore schema for Cloudflare D1
-- Migrated from Supabase PostgreSQL schema

-- Activation key inventory
CREATE TABLE IF NOT EXISTS activation_keys (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    key_code TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL DEFAULT 'available'
        CHECK (status IN ('available', 'reserved', 'used', 'revoked')),
    notes TEXT,
    assigned_at TEXT,
    used_tenant_id INTEGER,
    used_at TEXT,
    -- The subscription this key starts (see worker/migrations/0004_license_lease.sql).
    plan_name TEXT NOT NULL DEFAULT 'monthly',
    period_days INTEGER NOT NULL DEFAULT 30,
    max_devices INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_activation_keys_status ON activation_keys (status);

-- Download key inventory. Separate from activation keys: a download key gates
-- who may pull the installer from the website, and encodes WHICH edition +
-- version it serves. Lives per-edition alongside activation_keys (a restaurant
-- download key is in the restaurant DB). Reusable until revoked (customers
-- reinstall), so no single-use consumption — just a usage counter.
CREATE TABLE IF NOT EXISTS download_keys (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    key_code TEXT NOT NULL UNIQUE,
    product TEXT NOT NULL CHECK (product IN ('restaurant', 'retail', 'india-restaurant', 'india-retail')),
    version TEXT,                          -- specific version to serve, or NULL = latest active release
    status TEXT NOT NULL DEFAULT 'active'
        CHECK (status IN ('active', 'revoked')),
    download_count INTEGER NOT NULL DEFAULT 0,
    last_used_at TEXT,
    notes TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_download_keys_lookup ON download_keys (key_code, status);

-- Tenants
CREATE TABLE IF NOT EXISTS tenants (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant_id TEXT NOT NULL UNIQUE,
    tenant_name TEXT NOT NULL,
    tenant_location TEXT NOT NULL,
    contact_name TEXT NOT NULL,
    contact_phone TEXT NOT NULL,
    contact_email TEXT,
    contact_address TEXT,
    master_pin_hash TEXT NOT NULL,
    activation_key_id INTEGER REFERENCES activation_keys(id),
    activation_status TEXT NOT NULL DEFAULT 'active'
        CHECK (activation_status IN ('active', 'suspended', 'revoked')),
    activated_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_tenants_tenant_id ON tenants (tenant_id);

-- Tenant users (master admin + employees)
CREATE TABLE IF NOT EXISTS tenant_users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    user_type TEXT NOT NULL DEFAULT 'employee'
        CHECK (user_type IN ('master_admin', 'employee')),
    full_name TEXT NOT NULL,
    username TEXT NOT NULL,
    password_hash TEXT,
    pin_hash TEXT,
    login_method_preference TEXT DEFAULT 'both'
        CHECK (login_method_preference IN ('password', 'pin', 'both')),
    active INTEGER NOT NULL DEFAULT 1,
    last_login_at TEXT,
    -- Brute-force throttle for admin-reset-password-self (the master-PIN-gated
    -- password recovery flow). See worker/migrations/0001_auth_throttle.sql
    -- for the ALTER TABLE statements that add these to already-provisioned
    -- databases; they're declared here too so fresh databases get them
    -- for free.
    failed_reset_attempts INTEGER NOT NULL DEFAULT 0,
    reset_locked_until TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (tenant_id, username)
);

CREATE INDEX IF NOT EXISTS idx_tenant_users_tenant ON tenant_users (tenant_id);

-- Tenant devices (app installations)
CREATE TABLE IF NOT EXISTS tenant_devices (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    app_instance_id TEXT NOT NULL,
    machine_fingerprint_hash TEXT,
    platform TEXT NOT NULL DEFAULT 'unknown',
    arch TEXT NOT NULL DEFAULT 'unknown',
    app_version TEXT NOT NULL DEFAULT 'unknown',
    status TEXT NOT NULL DEFAULT 'active'
        CHECK (status IN ('active', 'inactive', 'blocked')),
    first_registered_at TEXT NOT NULL DEFAULT (datetime('now')),
    last_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
    -- Set when an owner moved this seat to another computer (migration 0010).
    replaced_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (tenant_id, app_instance_id)
);

CREATE INDEX IF NOT EXISTS idx_tenant_devices_tenant ON tenant_devices (tenant_id);
CREATE INDEX IF NOT EXISTS idx_tenant_devices_fingerprint ON tenant_devices (tenant_id, machine_fingerprint_hash);

-- Tenant subscriptions
CREATE TABLE IF NOT EXISTS tenant_subscriptions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant_id INTEGER NOT NULL UNIQUE REFERENCES tenants(id) ON DELETE CASCADE,
    plan_name TEXT,
    status TEXT NOT NULL DEFAULT 'active'
        CHECK (status IN ('active', 'trial', 'past_due', 'expired', 'cancelled', 'lifetime')),
    starts_at TEXT,
    expires_at TEXT,
    grace_until TEXT,
    -- How many tills may hold a licence lease at once.
    max_devices INTEGER NOT NULL DEFAULT 1,
    notes TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_tenant_subscriptions_tenant ON tenant_subscriptions (tenant_id);

-- Update audit log
CREATE TABLE IF NOT EXISTS update_audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant_id INTEGER REFERENCES tenants(id) ON DELETE SET NULL,
    app_instance_id TEXT,
    action TEXT NOT NULL
        CHECK (action IN ('allowed', 'denied', 'no_update', 'error')),
    current_version TEXT,
    target_version TEXT,
    channel TEXT,
    platform TEXT,
    arch TEXT,
    reason TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_update_audit_log_tenant ON update_audit_log (tenant_id);

-- Razorpay billing (worker/migrations/0005_billing.sql)
CREATE TABLE IF NOT EXISTS billing_accounts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    razorpay_subscription_id TEXT NOT NULL UNIQUE,
    plan TEXT NOT NULL CHECK (plan IN ('monthly', 'yearly')),
    -- What was really bought: 'week' (one-time 7-day plan), 'monthly' or 'yearly' (migration 0011).
    plan_code TEXT,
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

-- Cloud add-ons (worker/migrations/0006_cloud.sql)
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
    price_note TEXT,
    ordering_enabled INTEGER NOT NULL DEFAULT 0,
    hook_secret TEXT,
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
    is_on INTEGER NOT NULL DEFAULT 1,
    tax_rate NUMERIC,
    is_addon INTEGER NOT NULL DEFAULT 0,
    options TEXT,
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

-- Online orders + chain menu (worker/migrations/0008_online_orders.sql)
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
