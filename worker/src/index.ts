/**
 * ViperCore Cloudflare Worker
 * Replaces Supabase Edge Functions for the POS app.
 *
 * Routes:
 *   POST /initialize-tenant
 *   POST /check-update
 *   POST /subscription-status
 *   POST /admin-reset-password-self
 *   POST /license-lease        (signed licence lease; see src/license.ts)
 *   POST /billing/start | /billing/confirm | /billing/razorpay-webhook  (src/billing.ts)
 *   Cloud add-ons: /cloud/*, /owner, /m/:slug, /f/:slug  (src/cloud.ts)
 *   Online orders: /o/:slug, /hooks/orders/:provider/:slug, /cloud/orders/poll, /cloud/tables,
 *                  /cloud/hook-secret, /owner/api/menu-push  (src/orders.ts)
 */

import { issueLease, parseLeaseRequest } from "./license";
import { moveDevice, setMasterPin } from "./recovery";
import { BillingError, confirmBilling, handleWebhook, linkBillingOnActivation, startBilling, type BillingEnv } from "./billing";
import { getBackup, listBackups, putBackup } from "./backup";
import { guestOrderPage, guestOrderStatus, ownerMenuPush, placeGuestOrder, pollOrders, receiveHook, setHookSecret, syncTables } from "./orders";
import { CloudError, type CloudEnv, feedbackForm, ownerDashboard, ownerLogin, ownerOverview, publicMenu, setOwnerCredentials, submitFeedback, syncCloud, syncMenu } from "./cloud";

interface Env extends BillingEnv, CloudEnv {
  /**
   * Per-edition D1 databases. Restaurant and Retail — each shipped separately
   * for the UAE and India markets — are separate products with their own
   * activation keys, tenants, subscriptions and release lines, so each has
   * its own database. Every request selects one based on the request body's
   * `product` field (see `selectDb`).
   */
  DB_RESTAURANT?: D1Database;
  DB_RETAIL?: D1Database;
  DB_INDIA_RESTAURANT?: D1Database;
  DB_INDIA_RETAIL?: D1Database;
  /** Legacy single binding — used as a fallback if an edition binding is unset. */
  DB?: D1Database;
  /**
   * Per-edition R2 buckets holding the installer binaries. Bound so the worker
   * can serve downloads directly (native R2 egress is free), replacing the
   * website's AWS-S3-SDK proxy.
   */
  R2_RESTAURANT?: R2Bucket;
  R2_RETAIL?: R2Bucket;
  R2_INDIA_RESTAURANT?: R2Bucket;
  R2_INDIA_RETAIL?: R2Bucket;
  /**
   * Allowed CORS origin for browser-based callers. Configure via
   * wrangler.toml `[vars]` (see ALLOWED_ORIGIN). Falls back to "*" only when
   * unset, so nothing breaks in environments where the var hasn't been
   * configured yet (e.g. a fresh local `wrangler dev`).
   */
  ALLOWED_ORIGIN?: string;
  /**
   * HMAC secret for short-lived download tokens. The /download route is gated:
   * browsers present a download key, and updating desktop apps present a token
   * that check-update mints with this secret. Set via `wrangler secret put
   * DOWNLOAD_TOKEN_SECRET`. If unset, the token path is disabled (key-gated
   * downloads still work), so in-app auto-update requires it to be configured.
   */
  DOWNLOAD_TOKEN_SECRET?: string;
  /**
   * Ed25519 private key (PKCS#8, base64) that signs licence leases. The matching
   * public key ships inside the POS app. Set with `wrangler secret put
   * LICENSE_SIGNING_KEY` (see scripts/gen-license-keys.mjs). If unset,
   * /license-lease answers 503 and tills keep their current lease.
   */
  LICENSE_SIGNING_KEY?: string;
}

/** The four shippable editions, used when a lookup must scan every DB. */
const PRODUCTS = ["restaurant", "retail", "india-restaurant", "india-retail"] as const;

/** Route a request to the correct edition's database by its `product` field. */
function selectDb(env: Env, product: string): D1Database | null {
  if (product === "restaurant") return env.DB_RESTAURANT || env.DB || null;
  if (product === "retail") return env.DB_RETAIL || env.DB || null;
  if (product === "india-restaurant") return env.DB_INDIA_RESTAURANT || null;
  if (product === "india-retail") return env.DB_INDIA_RETAIL || null;
  return null;
}

/** Every configured edition database, for lookups that span editions. */
function allDbs(env: Env): Array<[string, D1Database]> {
  return PRODUCTS.map((p) => [p, selectDb(env, p)] as [string, D1Database | null]).filter((e): e is [string, D1Database] => Boolean(e[1]));
}

/** Route to the correct edition's R2 bucket by product. */
function selectBucket(env: Env, product: string): R2Bucket | null {
  if (product === "restaurant") return env.R2_RESTAURANT || null;
  if (product === "retail") return env.R2_RETAIL || null;
  if (product === "india-restaurant") return env.R2_INDIA_RESTAURANT || null;
  if (product === "india-retail") return env.R2_INDIA_RETAIL || null;
  return null;
}

/**
 * Build the CORS header set for a single request. This is computed fresh
 * per-request (from `env`) and threaded explicitly through the call chain
 * rather than stored in a module-level constant, so concurrent in-flight
 * requests handled by the same isolate can never read/clobber each other's
 * headers.
 */
function buildCorsHeaders(request: Request, env: Env): Record<string, string> {
  // ALLOWED_ORIGIN may be a comma-separated allowlist. Reflect the caller's
  // Origin when it matches (so both the production domain and the pages.dev
  // preview work); fall back to the first entry otherwise. "*" allows any.
  const list = (env.ALLOWED_ORIGIN || "*").split(",").map((s) => s.trim()).filter(Boolean);
  const origin = request.headers.get("Origin") || "";
  let allowOrigin: string;
  if (list.includes("*")) {
    allowOrigin = "*";
  } else if (origin && list.includes(origin)) {
    allowOrigin = origin;
  } else {
    allowOrigin = list[0] || "*";
  }
  return {
    "Access-Control-Allow-Origin": allowOrigin,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Vary": "Origin",
  };
}

// ─── Crypto helpers (PBKDF2-SHA256) ──────────────────────────────────────────

const HASH_PREFIX = "pbkdf2";
const HASH_ALGO = "SHA-256";
const HASH_ITERATIONS = 100_000;
const HASH_BYTES = 32;

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

function fromBase64(input: string): Uint8Array {
  const binary = atob(input);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function safeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

async function derive(secret: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    "PBKDF2",
    false,
    ["deriveBits"]
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: HASH_ALGO, salt, iterations },
    keyMaterial,
    HASH_BYTES * 8
  );
  return new Uint8Array(bits);
}

async function hashSecret(secret: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const digest = await derive(secret, salt, HASH_ITERATIONS);
  return `${HASH_PREFIX}$${HASH_ALGO}$${HASH_ITERATIONS}$${toBase64(salt)}$${toBase64(digest)}`;
}

async function verifySecret(secret: string, storedHash: string): Promise<boolean> {
  const parts = storedHash.split("$");
  if (parts.length !== 5) return false;
  const [prefix, algo, iterRaw, saltB64, hashB64] = parts;
  if (prefix !== HASH_PREFIX || algo !== HASH_ALGO) return false;
  const iterations = Number(iterRaw);
  if (!Number.isFinite(iterations) || iterations < 50_000) return false;
  const salt = fromBase64(saltB64);
  const expected = fromBase64(hashB64);
  const actual = await derive(secret, salt, iterations);
  return safeEqual(actual, expected);
}

function isValidPin(pin: string): boolean {
  return /^\d{4,8}$/.test(pin);
}

function isValidActivationKey(key: string): boolean {
  return /^[A-Z0-9]{5}(?:-[A-Z0-9]{5}){4}$/.test(key.trim().toUpperCase());
}
// Note: activation keys are not throttled the way the PIN-reset flow is below.
// They're already single-use (status flips to 'reserved'/'used' on first hit)
// and high-entropy (25 alphanumeric chars, ~129 bits), so online brute-forcing
// is not practical the way a 4-digit PIN is. No lockout is needed here.

function json(data: unknown, status: number, cors: Record<string, string>): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...cors },
  });
}

// ─── Route: initialize-tenant ────────────────────────────────────────────────

async function initializeTenant(db: D1Database, body: Record<string, unknown>, cors: Record<string, string>) {
  const activationKey = String(body.activationKey || "").trim().toUpperCase();
  const tenantId = String(body.tenantId || "").trim();
  const tenantName = String(body.tenantName || "").trim();
  const tenantLocation = String(body.tenantLocation || "").trim();
  const contactName = String(body.contactName || "").trim();
  const contactPhone = String(body.contactPhone || "").trim();
  const contactEmail = String(body.contactEmail || "").trim();
  const contactAddress = String(body.contactAddress || "").trim();
  const appInstanceId = String(body.appInstanceId || "").trim();
  const appVersion = String(body.appVersion || "").trim() || "unknown";
  const platform = String(body.platform || "").trim() || "unknown";
  const arch = String(body.arch || "").trim() || "unknown";
  const machineFingerprint = /^[0-9a-f]{64}$/.test(String(body.machineFingerprint || "").trim().toLowerCase())
    ? String(body.machineFingerprint).trim().toLowerCase()
    : null;
  const masterPin = String(body.masterPin || "").trim();
  const adminName = String(body.adminName || "").trim();
  const adminUsername = String(body.adminUsername || "").trim().toLowerCase();
  const adminPassword = String(body.adminPassword || "");

  if (!isValidActivationKey(activationKey)) {
    return json({ success: false, message: "Invalid activation key format" }, 400, cors);
  }
  if (!tenantId || !tenantName || !tenantLocation || !contactName || !contactPhone) {
    return json({ success: false, message: "Tenant and contact details are required" }, 400, cors);
  }
  if (!adminName || !adminUsername || adminPassword.length < 6) {
    return json({ success: false, message: "Admin details are invalid" }, 400, cors);
  }
  if (!appInstanceId) {
    return json({ success: false, message: "App installation identity is required" }, 400, cors);
  }
  if (!isValidPin(masterPin)) {
    return json({ success: false, message: "Master PIN must be 4-8 digits" }, 400, cors);
  }

  // Reserve activation key
  const keyResult = await db
    .prepare(
      `UPDATE activation_keys SET status = 'reserved', assigned_at = datetime('now')
       WHERE key_code = ? AND status = 'available'
       RETURNING id, key_code, plan_name, period_days, max_devices`
    )
    .bind(activationKey)
    .first<{ id: number; key_code: string; plan_name: string | null; period_days: number | null; max_devices: number | null }>();

  if (!keyResult) {
    // Idempotent retry: the worker may have activated successfully while the app's
    // LOCAL persistence failed (crash, disk error) — the customer then retries with
    // the same key from the same installation. Without this, the key reads as
    // consumed and the customer is bricked with a "used" key they legitimately own.
    const existing = await db
      .prepare(
        `SELECT t.id, t.tenant_id, t.tenant_name, t.tenant_location
         FROM activation_keys k
         JOIN tenants t ON t.id = k.used_tenant_id
         JOIN tenant_devices d ON d.tenant_id = t.id
         WHERE k.key_code = ? AND k.status = 'used' AND d.app_instance_id = ?`
      )
      .bind(activationKey, appInstanceId)
      .first<{ id: number; tenant_id: string; tenant_name: string; tenant_location: string }>();

    if (existing) {
      const adminUser = await db
        .prepare(
          `SELECT id, full_name, username, user_type FROM tenant_users
           WHERE tenant_id = ? AND user_type = 'master_admin' ORDER BY id LIMIT 1`
        )
        .bind(existing.id)
        .first<{ id: number; full_name: string; username: string; user_type: string }>();
      const { id: _id, ...tenant } = existing;
      return json({ success: true, tenant: { id: existing.id, ...tenant }, adminUser, idempotentRetry: true }, 200, cors);
    }

    return json({ success: false, message: "Activation key is invalid or already used" }, 409, cors);
  }

  const masterPinHash = await hashSecret(masterPin);
  const adminPasswordHash = await hashSecret(adminPassword);

  // Create tenant
  const tenantResult = await db
    .prepare(
      `INSERT INTO tenants (tenant_id, tenant_name, tenant_location, contact_name, contact_phone, contact_email, contact_address, master_pin_hash, activation_key_id, activation_status, activated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', datetime('now'))
       RETURNING id, tenant_id, tenant_name, tenant_location`
    )
    .bind(tenantId, tenantName, tenantLocation, contactName, contactPhone, contactEmail || null, contactAddress || null, masterPinHash, keyResult.id)
    .first<{ id: number; tenant_id: string; tenant_name: string; tenant_location: string }>();

  if (!tenantResult) {
    await db.prepare("UPDATE activation_keys SET status = 'available', assigned_at = NULL WHERE id = ?").bind(keyResult.id).run();
    return json({ success: false, message: "Failed to create tenant" }, 500, cors);
  }

  // Create admin user
  const adminResult = await db
    .prepare(
      `INSERT INTO tenant_users (tenant_id, user_type, full_name, username, password_hash, pin_hash, login_method_preference, active)
       VALUES (?, 'master_admin', ?, ?, ?, ?, 'both', 1)
       RETURNING id, full_name, username, user_type`
    )
    .bind(tenantResult.id, adminName, adminUsername, adminPasswordHash, masterPinHash)
    .first<{ id: number; full_name: string; username: string; user_type: string }>();

  if (!adminResult) {
    await db.prepare("DELETE FROM tenants WHERE id = ?").bind(tenantResult.id).run();
    await db.prepare("UPDATE activation_keys SET status = 'available', assigned_at = NULL WHERE id = ?").bind(keyResult.id).run();
    return json({ success: false, message: "Failed to create admin account" }, 500, cors);
  }

  // Register device
  await db
    .prepare(
      `INSERT INTO tenant_devices (tenant_id, app_instance_id, machine_fingerprint_hash, platform, arch, app_version, status, first_registered_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?, 'active', datetime('now'), datetime('now'))
       ON CONFLICT(tenant_id, app_instance_id) DO UPDATE SET
         last_seen_at = datetime('now'), app_version = excluded.app_version, status = 'active',
         machine_fingerprint_hash = COALESCE(excluded.machine_fingerprint_hash, machine_fingerprint_hash)`
    )
    .bind(tenantResult.id, appInstanceId, machineFingerprint, platform, arch, appVersion)
    .run();

  // Start the subscription the activation key was sold with. ViperCore is
  // subscription-only: the key carries its plan, the paid period in days and
  // how many tills may run on it. Renewals extend expires_at (see
  // ViperCoreSuite/docs/LICENSING.md); once the period plus grace runs out, every till's
  // licence lease lapses and the POS drops to read-only.
  const planName = String(keyResult.plan_name || "monthly");
  const periodDays = Math.max(1, Math.min(3660, Number(keyResult.period_days) || 30));
  const maxDevices = Math.max(1, Math.min(100, Number(keyResult.max_devices) || 1));
  await db
    .prepare(
      `INSERT INTO tenant_subscriptions (tenant_id, plan_name, status, starts_at, expires_at, max_devices, notes)
       VALUES (?, ?, 'active', datetime('now'), datetime('now', ?), ?, 'Started by activation key')
       ON CONFLICT(tenant_id) DO UPDATE SET plan_name = excluded.plan_name, status = 'active',
         starts_at = excluded.starts_at, expires_at = excluded.expires_at, max_devices = excluded.max_devices,
         updated_at = datetime('now')`
    )
    .bind(tenantResult.id, planName, `+${periodDays} days`, maxDevices)
    .run();

  // Finalize activation key
  await db
    .prepare("UPDATE activation_keys SET status = 'used', used_tenant_id = ?, used_at = datetime('now') WHERE id = ?")
    .bind(tenantResult.id, keyResult.id)
    .run();

  // A key bought online: tie its Razorpay subscription to this tenant so
  // renewals extend it, and honour any period already charged.
  await linkBillingOnActivation(db, keyResult.id, tenantResult.id);

  return json({ success: true, tenant: tenantResult, adminUser: adminResult }, 200, cors);
}

// ─── Route: check-update ─────────────────────────────────────────────────────

/**
 * Parse a SQLite `datetime('now')` value ("YYYY-MM-DD HH:MM:SS", UTC, no zone
 * suffix) into epoch milliseconds. Plain `new Date(value)` treats that string
 * as LOCAL time, which skews every comparison by the host's UTC offset — enough
 * to silently break a 15-minute lockout window. Always interpret it as UTC.
 */
function sqliteUtcMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const iso = value.includes("T") ? value : value.replace(" ", "T");
  const ms = new Date(iso.endsWith("Z") ? iso : `${iso}Z`).getTime();
  return Number.isNaN(ms) ? null : ms;
}

function compareVersions(left: string, right: string): number {
  const l = String(left || "0").split(".").map(Number);
  const r = String(right || "0").split(".").map(Number);
  const len = Math.max(l.length, r.length);
  for (let i = 0; i < len; i++) {
    const a = l[i] || 0;
    const b = r[i] || 0;
    if (a > b) return 1;
    if (a < b) return -1;
  }
  return 0;
}

function rolloutBucket(value: string): number {
  let hash = 0;
  for (let i = 0; i < value.length; i++) {
    hash = ((hash << 5) - hash + value.charCodeAt(i)) | 0;
  }
  return Math.abs(hash) % 100;
}

// Build the installer download URL the client should fetch. Always derived from
// THIS worker's origin + the R2-streaming /download route — never the stored
// app_releases.download_url column, which the CI pipeline has historically
// written with a stale host/path (e.g. https://vipercore.app/api/download/...
// against a now-static site). Recomputing here keeps auto-update working even
// if the stored column is wrong. Mirrors latestRelease() exactly.
function buildDownloadUrl(origin: string, product: string, fileName: string): string {
  return `${origin}/download/${product}/${encodeURIComponent(fileName)}`;
}

// ─── /download gating: download keys (browser) + tokens (auto-update) ─────────
// The installer route is not public. A browser download presents a `key` (a row
// in download_keys); an updating desktop app presents a short-lived `token` that
// check-update minted. Same worker signs and verifies the token, so no keypair
// is needed.

const DOWNLOAD_TOKEN_TTL_MS = 15 * 60 * 1000; // 15 minutes

function b64url(bytes: ArrayBuffer): string {
  let s = "";
  const arr = new Uint8Array(bytes);
  for (let i = 0; i < arr.length; i++) s += String.fromCharCode(arr[i]);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function hmacB64url(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return b64url(sig);
}

// Token = "<expiryMs>.<hmac(product:fileName:expiryMs)>". Bound to the exact
// product + file so it can't be replayed against a different installer.
async function mintDownloadToken(secret: string, product: string, fileName: string, nowMs: number): Promise<string> {
  const exp = nowMs + DOWNLOAD_TOKEN_TTL_MS;
  const sig = await hmacB64url(secret, `${product}:${fileName}:${exp}`);
  return `${exp}.${sig}`;
}

async function verifyDownloadToken(secret: string, token: string, product: string, fileName: string, nowMs: number): Promise<boolean> {
  const dot = token.indexOf(".");
  if (dot <= 0) return false;
  const exp = Number(token.slice(0, dot));
  const sig = token.slice(dot + 1);
  if (!Number.isFinite(exp) || exp < nowMs) return false;
  const expected = await hmacB64url(secret, `${product}:${fileName}:${exp}`);
  // Constant-time compare over equal-length strings.
  if (sig.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < sig.length; i++) diff |= sig.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

interface DownloadKeyRow {
  id: number;
  product: string;
  version: string | null;
  status: string;
}

interface KeyReleaseRow {
  version: string;
  file_name: string;
  sha256: string | null;
  file_size: number | null;
  release_notes: string | null;
}

// Resolve the single installer a download key is entitled to: its pinned version
// (any active state, stable channel), or the latest ACTIVE stable release when
// the key is version-less. This is the authority for BOTH what verify-download-key
// advertises AND what the /download gate will actually stream, so a key can only
// pull the exact file it maps to — not any file of the edition, and not a recalled
// (active=0) latest build.
async function resolveDownloadKeyRelease(db: D1Database, keyRow: DownloadKeyRow): Promise<KeyReleaseRow | null> {
  const row = keyRow.version
    ? await db
        .prepare(
          `SELECT version, file_name, sha256, file_size, release_notes FROM app_releases
           WHERE version = ? AND channel = 'stable' AND platform = ? AND arch = ? ORDER BY published_at DESC, id DESC LIMIT 1`
        )
        .bind(keyRow.version, RELEASE_PLATFORM, RELEASE_ARCH)
        .first<KeyReleaseRow>()
    : await db
        .prepare(
          `SELECT version, file_name, sha256, file_size, release_notes FROM app_releases
           WHERE channel = 'stable' AND platform = ? AND arch = ? AND active = 1 ORDER BY published_at DESC, id DESC LIMIT 1`
        )
        .bind(RELEASE_PLATFORM, RELEASE_ARCH)
        .first<KeyReleaseRow>();
  return row || null;
}

// Look up an ACTIVE download key in a specific edition's DB. The `product = ?`
// filter makes the edition boundary self-enforcing rather than depending only on
// selectDb picking the right binding (defense in depth against a binding misconfig).
async function findActiveDownloadKey(env: Env, product: string, keyCode: string): Promise<DownloadKeyRow | null> {
  const db = selectDb(env, product);
  if (!db) return null;
  const row = await db
    .prepare("SELECT id, product, version, status FROM download_keys WHERE key_code = ? AND status = 'active' AND product = ?")
    .bind(keyCode, product)
    .first<DownloadKeyRow>();
  return row || null;
}

// Find an active download key across EVERY edition DB — the key alone tells us
// the edition, so verify-download-key doesn't need the caller to send `product`.
async function findDownloadKeyAnyEdition(env: Env, keyCode: string): Promise<DownloadKeyRow | null> {
  for (const product of PRODUCTS) {
    // One edition's database being unavailable must not stop a key that
    // belongs to another edition from being found.
    try {
      const row = await findActiveDownloadKey(env, product, keyCode);
      if (row) return { ...row, product: row.product || product };
    } catch (e) {
      console.error(`download key lookup failed for ${product}:`, e);
    }
  }
  return null;
}

async function checkUpdate(db: D1Database, body: Record<string, unknown>, origin: string, env: Env, cors: Record<string, string>) {
  const tenantId = String(body.tenantId || "").trim();
  const appInstanceId = String(body.appInstanceId || "").trim();
  const currentVersion = String(body.currentVersion || "0.0.0").trim();
  const platform = String(body.platform || "").trim() || "win32";
  const arch = String(body.arch || "").trim() || "x64";
  const product = String(body.product || "").trim().toLowerCase(); // echoed back; DB already routed by product

  if (!tenantId || !appInstanceId) {
    return json({ success: false, message: "Tenant and installation identity are required" }, 400, cors);
  }

  // Validate tenant
  const tenant = await db
    .prepare("SELECT id, tenant_id, activation_status FROM tenants WHERE tenant_id = ?")
    .bind(tenantId)
    .first<{ id: number; tenant_id: string; activation_status: string }>();

  if (!tenant) return json({ success: false, message: "Tenant not found" }, 404, cors);
  if (tenant.activation_status !== "active") return json({ success: false, message: "Tenant is not active" }, 403, cors);

  // Expire past-due subscriptions
  await db
    .prepare("UPDATE tenant_subscriptions SET status = 'expired' WHERE tenant_id = ? AND status IN ('active', 'trial') AND expires_at IS NOT NULL AND expires_at < datetime('now')")
    .bind(tenant.id)
    .run();

  // Annual maintenance / updates entitlement. The app itself has LIFETIME
  // access and is never locked here — a lapsed maintenance plan only means no
  // NEW updates are offered; the installed app keeps working offline forever.
  const subscription = await db
    .prepare("SELECT status, expires_at, grace_until, plan_name FROM tenant_subscriptions WHERE tenant_id = ?")
    .bind(tenant.id)
    .first<{ status: string; expires_at: string | null; grace_until: string | null; plan_name: string | null }>();

  let updatesEntitled = false;
  if (subscription) {
    const expiresAt = sqliteUtcMs(subscription.expires_at);
    const graceUntil = sqliteUtcMs(subscription.grace_until);
    const now = Date.now();
    const statusOk =
      subscription.status === "active" ||
      subscription.status === "trial" ||
      subscription.status === "lifetime" ||
      (subscription.status === "past_due" && graceUntil !== null && graceUntil >= now);
    const notExpired = subscription.status === "lifetime" || expiresAt === null || expiresAt >= now;
    updatesEntitled = statusOk && notExpired;
  }

  // Validate device
  const device = await db
    .prepare("SELECT id, status FROM tenant_devices WHERE tenant_id = ? AND app_instance_id = ?")
    .bind(tenant.id, appInstanceId)
    .first<{ id: number; status: string }>();

  if (!device) return json({ success: false, message: "This installation is not registered" }, 403, cors);
  if (device.status !== "active") return json({ success: false, message: "This installation has been revoked" }, 403, cors);

  // Update last seen
  await db
    .prepare("UPDATE tenant_devices SET last_seen_at = datetime('now'), app_version = ? WHERE id = ?")
    .bind(String(body.appVersion || currentVersion).trim() || currentVersion, device.id)
    .run();

  // Fetch the latest stable release for this edition. Each edition has its own
  // database (routed at the request entrypoint), so releases are naturally
  // scoped to this product. Single update tier — no premium channel.
  const release = await db
    .prepare(
      `SELECT id, version, file_name, sha256, release_notes, mandatory, file_size, download_url, rollout_percent
       FROM app_releases
       WHERE channel = 'stable' AND platform = ? AND arch = ? AND active = 1
       ORDER BY published_at DESC, id DESC LIMIT 1`
    )
    .bind(platform, arch)
    .first<{
      id: number;
      version: string;
      file_name: string;
      sha256: string | null;
      release_notes: string | null;
      mandatory: number;
      file_size: number | null;
      download_url: string | null;
      rollout_percent: number;
    }>();

  if (!release) {
    await db
      .prepare(
        `INSERT INTO update_audit_log (tenant_id, app_instance_id, current_version, target_version, channel, platform, arch, action, reason)
         VALUES (?, ?, ?, NULL, 'stable', ?, ?, 'no_update', 'No release configured')`
      )
      .bind(tenant.id, appInstanceId, currentVersion, platform, arch)
      .run();

    return json({
      success: true,
      updateAvailable: false,
      message: "No release is configured for this edition yet",
      currentVersion,
      latestVersion: null,
      product,
      updatesEntitled,
    }, 200, cors);
  }

  const shouldRollout = (release.rollout_percent || 100) >= rolloutBucket(`${tenantId}:${appInstanceId}:${release.version}`);
  const updateAvailable = compareVersions(currentVersion, release.version) < 0;
  const downloadAllowed = shouldRollout || release.mandatory;

  // A newer version exists but the annual maintenance plan has lapsed: the app
  // keeps working (lifetime access) — we simply don't hand out the update until
  // it's renewed.
  if (updateAvailable && !updatesEntitled) {
    await db
      .prepare(
        `INSERT INTO update_audit_log (tenant_id, app_instance_id, current_version, target_version, channel, platform, arch, action, reason)
         VALUES (?, ?, ?, ?, 'stable', ?, ?, 'denied', 'Maintenance plan expired')`
      )
      .bind(tenant.id, appInstanceId, currentVersion, release.version, platform, arch)
      .run();

    return json({
      success: true,
      updateAvailable: false,
      maintenanceExpired: true,
      message: "A newer version is available. Renew your subscription to receive updates.",
      currentVersion,
      latestVersion: release.version,
      product,
      updatesEntitled,
    }, 200, cors);
  }

  if (!downloadAllowed || !updateAvailable) {
    await db
      .prepare(
        `INSERT INTO update_audit_log (tenant_id, app_instance_id, current_version, target_version, channel, platform, arch, action, reason)
         VALUES (?, ?, ?, ?, 'stable', ?, ?, ?, ?)`
      )
      .bind(
        tenant.id, appInstanceId, currentVersion, release.version,
        platform, arch,
        downloadAllowed ? "no_update" : "denied",
        downloadAllowed ? "Already on latest" : "Not in rollout bucket"
      )
      .run();

    return json({
      success: true,
      updateAvailable: false,
      message: downloadAllowed ? "You are already on the latest version" : "Update not rolled out to this installation",
      currentVersion,
      latestVersion: release.version,
      product,
      updatesEntitled,
    }, 200, cors);
  }

  // Mint a short-lived token so the (already-entitled) desktop app can pull the
  // installer from the gated /download route without a download key.
  let downloadUrl = buildDownloadUrl(origin, product, release.file_name);
  if (env.DOWNLOAD_TOKEN_SECRET) {
    const token = await mintDownloadToken(env.DOWNLOAD_TOKEN_SECRET, product, release.file_name, Date.now());
    downloadUrl += `?token=${token}`;
  }

  await db
    .prepare(
      `INSERT INTO update_audit_log (tenant_id, app_instance_id, current_version, target_version, channel, platform, arch, action, reason)
       VALUES (?, ?, ?, ?, 'stable', ?, ?, 'allowed', 'Update approved')`
    )
    .bind(tenant.id, appInstanceId, currentVersion, release.version, platform, arch)
    .run();

  return json({
    success: true,
    updateAvailable: true,
    currentVersion,
    latestVersion: release.version,
    product,
    updatesEntitled,
    releaseNotes: release.release_notes,
    mandatory: Boolean(release.mandatory),
    downloadUrl,
    fileSize: release.file_size,
    fileName: release.file_name,
    sha256: release.sha256,
    message: "Update available",
  }, 200, cors);
}

// ─── Public GET routes: release info + installer download ────────────────────

const RELEASE_PLATFORM = "win32";
const RELEASE_ARCH = "x64";

// GET /latest-release?product=restaurant|retail|india-restaurant|india-retail — public release metadata for
// the website's download page (replaces the old Next.js /api/latest-release).
async function latestRelease(env: Env, url: URL, cors: Record<string, string>): Promise<Response> {
  const product = String(url.searchParams.get("product") || url.searchParams.get("app") || "").trim().toLowerCase();
  const db = selectDb(env, product);
  if (!db) return json({ success: false, message: "Unknown or missing product edition" }, 400, cors);

  const release = await db
    .prepare(
      `SELECT version, file_name, sha256, release_notes, mandatory, file_size
       FROM app_releases
       WHERE channel = 'stable' AND platform = ? AND arch = ? AND active = 1
       ORDER BY published_at DESC, id DESC LIMIT 1`
    )
    .bind(RELEASE_PLATFORM, RELEASE_ARCH)
    .first<{ version: string; file_name: string; sha256: string | null; release_notes: string | null; mandatory: number; file_size: number | null }>();

  if (!release) {
    return json({ success: true, available: false, product, message: "No release published for this edition yet" }, 200, cors);
  }

  return json({
    success: true,
    available: true,
    product,
    version: release.version,
    fileName: release.file_name,
    fileSize: release.file_size,
    sha256: release.sha256,
    releaseNotes: release.release_notes,
    mandatory: Boolean(release.mandatory),
    downloadUrl: buildDownloadUrl(url.origin, product, release.file_name),
  }, 200, cors);
}

// GET /download/:product/:fileName — stream an installer straight from R2.
// Gated: the caller must present either ?key=<download key> (browser, from the
// website's verify step) or ?token=<mint from check-update> (auto-update). An
// anonymous request is refused, so the installer is never a free public download.
async function downloadRelease(env: Env, product: string, fileName: string, url: URL, cors: Record<string, string>): Promise<Response> {
  const bucket = selectBucket(env, product);
  if (!bucket) return json({ success: false, message: "Unknown product edition" }, 400, cors);
  const safe = fileName.replace(/^\/+/, "");
  // Filename only — no path traversal, no slashes.
  if (!/^[A-Za-z0-9._-]+$/.test(safe)) return json({ success: false, message: "Invalid file name" }, 400, cors);

  // ── Authorize: a valid update token OR an active download key for this edition.
  const token = url.searchParams.get("token") || "";
  const keyCode = url.searchParams.get("key") || "";
  let authorized = false;
  let keyRow: DownloadKeyRow | null = null;

  if (token && env.DOWNLOAD_TOKEN_SECRET) {
    // Tokens are minted by check-update for a specific product+file, so a valid
    // token is already file-scoped.
    authorized = await verifyDownloadToken(env.DOWNLOAD_TOKEN_SECRET, token, product, safe, Date.now());
  }
  if (!authorized && keyCode) {
    const found = await findActiveDownloadKey(env, product, keyCode);
    if (found) {
      // File-scope the key: it may only pull the exact installer it resolves to
      // (its pinned version, or the current latest), not any file of the edition.
      const entitled = await resolveDownloadKeyRelease(selectDb(env, product)!, found);
      if (entitled && entitled.file_name === safe) {
        authorized = true;
        keyRow = found;
      }
    }
  }
  if (!authorized) {
    return json({ success: false, message: "A valid download key is required to download this build." }, 401, cors);
  }

  const object = await bucket.get(`releases/${safe}`);
  if (!object) return json({ success: false, message: "File not found" }, 404, cors);

  // Record usage on a real key-gated download (best-effort; never blocks the stream).
  if (keyRow) {
    try {
      await selectDb(env, product)!
        .prepare("UPDATE download_keys SET download_count = download_count + 1, last_used_at = datetime('now') WHERE id = ?")
        .bind(keyRow.id)
        .run();
    } catch (e) {
      console.error("download_keys usage update failed:", e);
    }
  }

  const headers = new Headers(cors);
  headers.set("Content-Type", "application/octet-stream");
  headers.set("Content-Disposition", `attachment; filename="${safe}"`);
  headers.set("Content-Length", String(object.size));
  if (object.httpEtag) headers.set("ETag", object.httpEtag);
  headers.set("Cache-Control", "public, max-age=86400");
  return new Response(object.body, { status: 200, headers });
}

// POST /verify-download-key — the website presents a download key; the worker
// finds which edition + version it unlocks (the key alone determines the
// edition, so every DB is scanned) and returns installer metadata plus a keyed
// download URL the browser can stream. No `product` needed from the caller.
async function handleVerifyDownloadKey(env: Env, body: Record<string, unknown>, origin: string, cors: Record<string, string>): Promise<Response> {
  const keyCode = String(body.downloadKey || body.key || "").trim();
  if (!keyCode) return json({ success: false, message: "Enter your download key." }, 400, cors);

  const keyRow = await findDownloadKeyAnyEdition(env, keyCode);
  if (!keyRow) return json({ success: false, message: "Invalid or revoked download key." }, 403, cors);

  const product = keyRow.product;
  const db = selectDb(env, product);
  if (!db) return json({ success: false, message: "This edition is unavailable." }, 500, cors);

  // The key pins a specific version, or (NULL) means "always the latest". Uses the
  // same resolver the download gate enforces, so advertised == downloadable.
  const release = await resolveDownloadKeyRelease(db, keyRow);

  if (!release) {
    return json(
      { success: false, message: keyRow.version ? `No installer found for version ${keyRow.version}.` : "No installer has been published for this edition yet." },
      404,
      cors
    );
  }

  return json({
    success: true,
    available: true,
    product,
    version: release.version,
    fileName: release.file_name,
    fileSize: release.file_size,
    sha256: release.sha256,
    releaseNotes: release.release_notes,
    downloadUrl: `${origin}/download/${product}/${encodeURIComponent(release.file_name)}?key=${encodeURIComponent(keyCode)}`,
  }, 200, cors);
}

// ─── Route: subscription-status ──────────────────────────────────────────────

async function subscriptionStatus(db: D1Database, body: Record<string, unknown>, cors: Record<string, string>) {
  const tenantId = String(body.tenantId || "").trim();
  if (!tenantId) return json({ success: false, message: "tenantId is required" }, 400, cors);

  const tenant = await db
    .prepare("SELECT id, tenant_id, activation_status FROM tenants WHERE tenant_id = ?")
    .bind(tenantId)
    .first<{ id: number; tenant_id: string; activation_status: string }>();

  if (!tenant || tenant.activation_status !== "active") {
    return json({ success: false, message: "Tenant not active" }, 403, cors);
  }

  // Expire past-due
  await db
    .prepare("UPDATE tenant_subscriptions SET status = 'expired' WHERE tenant_id = ? AND status IN ('active', 'trial') AND expires_at IS NOT NULL AND expires_at < datetime('now')")
    .bind(tenant.id)
    .run();

  const sub = await db
    .prepare("SELECT plan_name, status, starts_at, expires_at, grace_until FROM tenant_subscriptions WHERE tenant_id = ?")
    .bind(tenant.id)
    .first<{ plan_name: string | null; status: string; starts_at: string | null; expires_at: string | null; grace_until: string | null }>();

  if (!sub) {
    return json({
      success: true,
      subscription: null,
      message: "No active subscription",
    }, 200, cors);
  }

  return json({
    success: true,
    subscription: {
      planName: sub.plan_name,
      status: sub.status,
      startsAt: sub.starts_at,
      expiresAt: sub.expires_at,
      graceUntil: sub.grace_until,
      hasExpiry: Boolean(sub.expires_at),
      remainingDays: sub.expires_at
        ? Math.max(0, Math.ceil(((sqliteUtcMs(sub.expires_at) ?? Date.now()) - Date.now()) / 86400000))
        : null,
    },
  }, 200, cors);
}

// ─── Route: admin-reset-password-self ────────────────────────────────────────

// Lockout tuning for the master-PIN-gated password reset. A 4-digit PIN only
// has 10,000 possibilities, so without a lockout an attacker who already knows
// a valid tenantId + adminUsername could brute-force it in a modest number of
// requests. These thresholds cap that to 5 guesses per 15-minute window.
const RESET_MAX_ATTEMPTS = 5;
const RESET_LOCKOUT_MINUTES = 15;

async function adminResetPasswordSelf(db: D1Database, body: Record<string, unknown>, cors: Record<string, string>) {
  const tenantId = String(body.tenantId || "").trim();
  const adminUsername = String(body.adminUsername || "").trim().toLowerCase();
  const masterPin = String(body.masterPin || "").trim();
  const newPassword = String(body.newPassword || "");

  if (!tenantId || !adminUsername || !masterPin || newPassword.length < 6) {
    return json({ success: false, message: "All fields are required (password min 6 chars)" }, 400, cors);
  }

  const tenant = await db
    .prepare("SELECT id FROM tenants WHERE tenant_id = ? AND activation_status = 'active'")
    .bind(tenantId)
    .first<{ id: number }>();

  if (!tenant) return json({ success: false, message: "Tenant not active" }, 403, cors);

  // Verify admin user exists, pulling the throttle state alongside it.
  const user = await db
    .prepare(
      "SELECT id, pin_hash, failed_reset_attempts, reset_locked_until FROM tenant_users WHERE tenant_id = ? AND username = ? AND user_type = 'master_admin' AND active = 1"
    )
    .bind(tenant.id, adminUsername)
    .first<{ id: number; pin_hash: string; failed_reset_attempts: number; reset_locked_until: string | null }>();

  if (!user) return json({ success: false, message: "Admin user not found" }, 404, cors);

  // Brute-force lockout: if the account is currently in its cooldown window,
  // reject before even looking at the submitted PIN. `reset_locked_until` is a
  // SQLite UTC datetime, so parse it as UTC (see sqliteUtcMs) — parsing it as
  // local time would shift the 15-minute window by the host's timezone offset.
  if (user.reset_locked_until) {
    const lockedUntilMs = sqliteUtcMs(user.reset_locked_until);
    if (lockedUntilMs !== null && lockedUntilMs > Date.now()) {
      return json({ success: false, message: "Too many attempts, try later" }, 429, cors);
    }
  }

  // Verify master PIN
  const pinValid = await verifySecret(masterPin, user.pin_hash);
  if (!pinValid) {
    const attempts = (user.failed_reset_attempts || 0) + 1;
    if (attempts >= RESET_MAX_ATTEMPTS) {
      // Trip the lockout and reset the counter so the next window starts clean.
      await db
        .prepare(
          `UPDATE tenant_users
           SET failed_reset_attempts = 0, reset_locked_until = datetime('now', '+${RESET_LOCKOUT_MINUTES} minutes')
           WHERE id = ?`
        )
        .bind(user.id)
        .run();
    } else {
      await db
        .prepare("UPDATE tenant_users SET failed_reset_attempts = ? WHERE id = ?")
        .bind(attempts, user.id)
        .run();
    }
    // Generic message regardless of attempt count -- don't tell the caller how
    // close they are to tripping the lockout.
    return json({ success: false, message: "Invalid master PIN" }, 401, cors);
  }

  // Success: clear throttle state and rotate the password.
  const newHash = await hashSecret(newPassword);
  await db
    .prepare(
      "UPDATE tenant_users SET password_hash = ?, updated_at = datetime('now'), failed_reset_attempts = 0, reset_locked_until = NULL WHERE id = ?"
    )
    .bind(newHash, user.id)
    .run();

  return json({ success: true, message: "Password recovered successfully." }, 200, cors);
}

// ─── Main handler ────────────────────────────────────────────────────────────

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    // Computed once per request from env, then threaded explicitly through
    // every handler/response below (see buildCorsHeaders doc comment for why
    // this isn't a shared module-level constant).
    const cors = buildCorsHeaders(request, env);

    if (request.method === "OPTIONS") {
      return new Response("ok", { headers: cors });
    }

    const url = new URL(request.url);
    const path = url.pathname.replace(/^\/+/, "");

    // Public GET routes: release info + installer download (served straight
    // from R2). Everything else is a POST licensing route.
    if (request.method === "GET") {
      try {
        if (path === "latest-release") return await latestRelease(env, url, cors);
        if (path === "owner") return ownerDashboard();
        if (path === "cloud/backups" || path.startsWith("cloud/backup/")) {
          const p = String(url.searchParams.get("product") || "").toLowerCase();
          const bdb = selectDb(env, p);
          if (!bdb) return json({ success: false, message: "Unknown product" }, 400, cors);
          if (path === "cloud/backups") return json(await listBackups(request, bdb, selectBucket(env, p), env, p), 200, cors);
          return await getBackup(request, bdb, selectBucket(env, p), env, p, path.slice("cloud/backup/".length), cors);
        }
        if (path === "owner/api/overview") {
          const bearer = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
          return json(await ownerOverview(env, bearer, url.searchParams, (p) => selectDb(env, p)), 200, cors);
        }
        if (path.startsWith("m/")) return await publicMenu(decodeURIComponent(path.slice(2)), allDbs(env), url);
        if (path.startsWith("o/")) {
          // /o/:slug/:id (status page) and /o/:slug/:id/status (JSON the page polls)
          const [slug = "", id = "", tail = ""] = path.slice(2).split("/").map((x) => decodeURIComponent(x));
          const key = url.searchParams.get("k") || "";
          if (tail === "status") return json(await guestOrderStatus(slug, id, key, allDbs(env)), 200, cors);
          if (!tail) return await guestOrderPage(slug, id, key, allDbs(env));
          return json({ success: false, message: "Not found" }, 404, cors);
        }
        if (path.startsWith("f/")) return await feedbackForm(decodeURIComponent(path.slice(2)), url, allDbs(env));
        if (path.startsWith("download/")) {
          const rest = path.slice("download/".length);
          const slash = rest.indexOf("/");
          const dlProduct = slash >= 0 ? rest.slice(0, slash).toLowerCase() : "";
          const fileName = slash >= 0 ? decodeURIComponent(rest.slice(slash + 1)) : "";
          return await downloadRelease(env, dlProduct, fileName, url, cors);
        }
        return json({ success: false, message: "Not found" }, 404, cors);
      } catch (error: unknown) {
        if (error instanceof CloudError) return json({ success: false, message: error.message }, error.status, cors);
        console.error("Unhandled worker error (GET):", error);
        return json({ success: false, message: "Internal error" }, 500, cors);
      }
    }

    if (request.method === "PUT" && path === "cloud/backup") {
      try {
        const p = String(url.searchParams.get("product") || "").toLowerCase();
        const bdb = selectDb(env, p);
        if (!bdb) return json({ success: false, message: "Unknown product" }, 400, cors);
        return json(await putBackup(request, bdb, selectBucket(env, p), env, p), 200, cors);
      } catch (error: unknown) {
        if (error instanceof CloudError) return json({ success: false, message: error.message }, error.status, cors);
        console.error("backup upload error:", error);
        return json({ success: false, message: "Internal error" }, 500, cors);
      }
    }

    if (request.method !== "POST") {
      return json({ success: false, message: "Method not allowed" }, 405, cors);
    }

    // Delivery-app webhooks: the raw body is needed for the HMAC check.
    if (path.startsWith("hooks/orders/")) {
      try {
        const [provider = "", slug = ""] = path.slice("hooks/orders/".length).split("/").map((x) => decodeURIComponent(x));
        const raw = await request.text();
        const r = await receiveHook(provider, slug, raw, request.headers, allDbs(env));
        return json(r.body, r.status, cors);
      } catch (error: unknown) {
        console.error("order webhook error:", error);
        return json({ success: false, message: "Internal error" }, 500, cors);
      }
    }

    // A guest placing an order from a table QR.
    if (path.startsWith("o/") && !path.slice(2).includes("/")) {
      try {
        if (Number(request.headers.get("Content-Length") || 0) > 32_000) return json({ success: false, message: "Order too large." }, 413, cors);
        let order: Record<string, unknown> = {};
        try {
          order = await request.json();
        } catch {
          return json({ success: false, message: "Invalid order." }, 400, cors);
        }
        const ip = request.headers.get("CF-Connecting-IP") || "";
        return json(await placeGuestOrder(decodeURIComponent(path.slice(2)), order, ip, allDbs(env), url.origin), 200, cors);
      } catch (error: unknown) {
        if (error instanceof CloudError) return json({ success: false, message: error.message }, error.status, cors);
        console.error("guest order error:", error);
        return json({ success: false, message: "Could not place the order. Please try again." }, 500, cors);
      }
    }

    if (path.startsWith("f/")) {
      try {
        return await submitFeedback(decodeURIComponent(path.slice(2)), request, allDbs(env));
      } catch (error: unknown) {
        console.error("feedback error:", error);
        return json({ success: false, message: "Internal error" }, 500, cors);
      }
    }

    if (path === "billing/razorpay-webhook") {
      try {
        const raw = await request.text();
        const result = await handleWebhook(
          env,
          raw,
          request.headers.get("X-Razorpay-Signature") || "",
          request.headers.get("X-Razorpay-Event-Id") || "",
          (p) => selectDb(env, p)
        );
        return json(result, 200, cors);
      } catch (error: unknown) {
        if (error instanceof BillingError) return json({ success: false, message: error.message }, error.status, cors);
        console.error("razorpay webhook error:", error);
        return json({ success: false, message: "Internal error" }, 500, cors);
      }
    }

    let body: Record<string, unknown> = {};
    try {
      body = await request.json();
    } catch {
      return json({ success: false, message: "Invalid JSON body" }, 400, cors);
    }

    // Central menu for chains: the owner copies one outlet's menu to others.
    if (path === "owner/api/menu-push") {
      try {
        const bearer = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
        return json(await ownerMenuPush(env, bearer, body, (p) => selectDb(env, p)), 200, cors);
      } catch (error: unknown) {
        if (error instanceof CloudError) return json({ success: false, message: error.message }, error.status, cors);
        console.error("menu push error:", error);
        return json({ success: false, message: "Internal error" }, 500, cors);
      }
    }

    // The owner dashboard spans every outlet (and edition) of one owner.
    if (path === "owner/login") {
      try {
        return json(await ownerLogin(env, body, allDbs(env), verifySecret), 200, cors);
      } catch (error: unknown) {
        if (error instanceof CloudError) return json({ success: false, message: error.message }, error.status, cors);
        console.error("owner login error:", error);
        return json({ success: false, message: "Internal error" }, 500, cors);
      }
    }

    // verify-download-key derives its edition from the key itself (it scans both
    // DBs), so it runs BEFORE the product guard the licensing routes rely on.
    if (path === "verify-download-key") {
      try {
        return await handleVerifyDownloadKey(env, body, url.origin, cors);
      } catch (error: unknown) {
        console.error("verify-download-key error:", error);
        return json({ success: false, message: "Internal error" }, 500, cors);
      }
    }

    // Select the edition database up front — every remaining route is edition-scoped.
    const product = String(body.product || "").trim().toLowerCase();
    const db = selectDb(env, product);
    if (!db) {
      return json(
        {
          success: false,
          message:
            "Unknown or missing product edition (expected 'restaurant', 'retail', 'india-restaurant', or 'india-retail')",
        },
        400,
        cors
      );
    }

    try {
      switch (path) {
        case "initialize-tenant":
          return await initializeTenant(db, body, cors);
        case "check-update":
          return await checkUpdate(db, body, url.origin, env, cors);
        case "subscription-status":
          return await subscriptionStatus(db, body, cors);
        case "admin-reset-password-self":
          return await adminResetPasswordSelf(db, body, cors);
        case "cloud/sync":
          return json(await syncCloud(db, env, product, body, url.origin), 200, cors);
        case "cloud/menu":
          return json(await syncMenu(db, env, product, body, url.origin), 200, cors);
        case "cloud/tables":
          return json(await syncTables(db, env, product, body, url.origin), 200, cors);
        case "cloud/orders/poll":
          return json(await pollOrders(db, env, product, body), 200, cors);
        case "cloud/hook-secret":
          return json(await setHookSecret(db, env, product, body, url.origin), 200, cors);
        case "cloud/owner-credentials":
          return json(await setOwnerCredentials(db, env, product, body, hashSecret, url.origin), 200, cors);
        case "move-device":
          return json(await moveDevice(db, product, body, env.LICENSE_SIGNING_KEY, verifySecret), 200, cors);
        case "set-master-pin":
          return json(await setMasterPin(db, env, product, body, hashSecret), 200, cors);
        case "billing/start":
          return json(await startBilling(db, env, product, body), 200, cors);
        case "billing/confirm":
          return json(await confirmBilling(db, env, product, body), 200, cors);
        case "license-lease": {
          if (!env.LICENSE_SIGNING_KEY) {
            return json({ success: false, message: "Licensing is not configured" }, 503, cors);
          }
          const req = parseLeaseRequest(product, body);
          if (typeof req === "string") return json({ success: false, message: req }, 400, cors);
          const { payload, token } = await issueLease(db, req, env.LICENSE_SIGNING_KEY);
          return json({ success: true, state: payload.state, lease: token }, 200, cors);
        }
        default:
          return json({ success: false, message: "Not found" }, 404, cors);
      }
    } catch (error: unknown) {
      if (error instanceof BillingError || error instanceof CloudError) {
        return json({ success: false, message: error.message }, error.status, cors);
      }
      // Log the real error for operators (visible via `wrangler tail` / the
      // Cloudflare dashboard's Worker logs), but never leak internals
      // (stack traces, D1/SQL error text, etc.) to the caller.
      console.error("Unhandled worker error:", error);
      return json({ success: false, message: "Internal error" }, 500, cors);
    }
  },
};
