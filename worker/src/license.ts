/**
 * Licence leases (POST /license-lease).
 *
 * ViperCore is sold as a subscription. Every till keeps a short-lived licence
 * lease, signed here with an Ed25519 private key that never leaves the Worker
 * (secret LICENSE_SIGNING_KEY). The POS verifies the lease offline with the
 * matching public key that ships inside the app, so:
 *
 *  - a till that is offline keeps selling until its lease expires
 *    (LEASE_TTL_DAYS), and is renewed automatically whenever it is online;
 *  - a lease can never outlive what the tenant has paid for (plus grace), so
 *    an unpaid till drops to read-only even if it never comes back online;
 *  - a pirate cannot mint or extend a lease: changing one byte breaks the
 *    signature, and the lease is bound to tenant + install + machine.
 *
 * Denials (expired, suspended, device limit...) are signed too. The app only
 * acts on signed answers, so a spoofed network response cannot lock a paying
 * customer out, and a blocked device cannot fake its way back to "active".
 */

export const LEASE_TTL_DAYS = 7;
export const DEFAULT_GRACE_DAYS = 3;
export const RENEW_AFTER_HOURS = 6;
const DAY_MS = 86_400_000;

export type LeaseState =
  | "active"
  | "grace"
  | "expired"
  | "suspended"
  | "revoked"
  | "unknown_tenant"
  | "device_limit"
  | "device_blocked";

export interface LeasePayload {
  v: 1;
  product: string;
  tenantId: string;
  appInstanceId: string;
  fingerprint: string;
  state: LeaseState;
  plan: string | null;
  subscriptionStatus: string | null;
  /** End of the paid period incl. grace (ms since epoch); null = no end. */
  paidThrough: number | null;
  /** End of the paid period before grace (ms); null when unknown/unbounded. */
  expiresAt: number | null;
  maxDevices: number;
  /** Server time when signed (ms). The app uses it to detect clock rollback. */
  issuedAt: number;
  /** The lease is invalid after this instant (ms). */
  leaseExpiresAt: number;
  /** Hint: the app should try to renew after this instant (ms). */
  renewAfter: number;
}

interface SubscriptionRow {
  plan_name: string | null;
  status: string;
  expires_at: string | null;
  grace_until: string | null;
  max_devices: number | null;
}

// ─── Encoding + signing ──────────────────────────────────────────────────────

function b64urlFromBytes(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function bytesFromB64(input: string): Uint8Array {
  const normalized = input.replace(/-/g, "+").replace(/_/g, "/").replace(/\s+/g, "");
  const bin = atob(normalized);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

let cachedKey: { raw: string; key: CryptoKey } | null = null;

async function signingKey(secret: string): Promise<CryptoKey> {
  if (cachedKey && cachedKey.raw === secret) return cachedKey.key;
  const key = await crypto.subtle.importKey("pkcs8", bytesFromB64(secret), { name: "Ed25519" }, false, ["sign"]);
  cachedKey = { raw: secret, key };
  return key;
}

/** Token format: base64url(JSON payload) + "." + base64url(Ed25519 signature over the first part). */
export async function signLease(secret: string, payload: LeasePayload): Promise<string> {
  const body = b64urlFromBytes(new TextEncoder().encode(JSON.stringify(payload)));
  const key = await signingKey(secret);
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, key, new TextEncoder().encode(body)));
  return `${body}.${b64urlFromBytes(sig)}`;
}

// ─── Entitlement ─────────────────────────────────────────────────────────────

/** D1 stores UTC as "YYYY-MM-DD HH:MM:SS" (no zone); parse it as UTC. */
export function sqliteUtcToMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const s = String(value).trim();
  const iso = /[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : `${s.replace(" ", "T")}Z`;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Work out what a subscription row entitles the tenant to right now.
 * No row means no subscription: ViperCore has no free tier.
 */
export function entitlement(sub: SubscriptionRow | null, now: number) {
  if (!sub) {
    return { state: "expired" as LeaseState, paidThrough: now, expiresAt: null as number | null };
  }
  if (sub.status === "lifetime") {
    return { state: "active" as LeaseState, paidThrough: null as number | null, expiresAt: null as number | null };
  }
  const expiresAt = sqliteUtcToMs(sub.expires_at);
  if (expiresAt === null) {
    // An open-ended active/trial subscription (e.g. a comped account). A
    // cancelled/expired row with no date has nothing left to honour.
    const open = sub.status === "active" || sub.status === "trial";
    return { state: (open ? "active" : "expired") as LeaseState, paidThrough: open ? null : now, expiresAt: null };
  }
  const graceUntil = sqliteUtcToMs(sub.grace_until) ?? expiresAt + DEFAULT_GRACE_DAYS * DAY_MS;
  const paidThrough = Math.max(expiresAt, graceUntil);
  let state: LeaseState;
  if (now <= expiresAt) state = "active";
  else if (now <= paidThrough) state = "grace";
  else state = "expired";
  return { state, paidThrough, expiresAt };
}

// ─── Route ───────────────────────────────────────────────────────────────────

export interface LeaseRequest {
  product: string;
  tenantId: string;
  appInstanceId: string;
  fingerprint: string;
  appVersion: string;
  platform: string;
  arch: string;
}

export function parseLeaseRequest(product: string, body: Record<string, unknown>): LeaseRequest | string {
  const tenantId = String(body.tenantId || "").trim();
  const appInstanceId = String(body.appInstanceId || "").trim();
  const fingerprint = String(body.machineFingerprint || "").trim().toLowerCase();
  if (!tenantId) return "tenantId is required";
  if (!appInstanceId) return "appInstanceId is required";
  if (!/^[0-9a-f]{64}$/.test(fingerprint)) return "machineFingerprint must be a sha256 hex digest";
  return {
    product,
    tenantId,
    appInstanceId,
    fingerprint,
    appVersion: String(body.appVersion || "").trim().slice(0, 40) || "unknown",
    platform: String(body.platform || "").trim().slice(0, 20) || "unknown",
    arch: String(body.arch || "").trim().slice(0, 20) || "unknown",
  };
}

/**
 * Resolve the device slot for this install. Returns the device state, or
 * "device_limit" when a new machine would exceed the plan's device count.
 * A reinstall on the same machine (new appInstanceId, same fingerprint)
 * takes over its old slot instead of consuming a new one.
 */
async function resolveDevice(
  db: D1Database,
  tenantRowId: number,
  req: LeaseRequest,
  maxDevices: number
): Promise<"ok" | "device_limit" | "device_blocked"> {
  const byInstance = await db
    .prepare("SELECT id, status, machine_fingerprint_hash FROM tenant_devices WHERE tenant_id = ? AND app_instance_id = ?")
    .bind(tenantRowId, req.appInstanceId)
    .first<{ id: number; status: string; machine_fingerprint_hash: string | null }>();

  if (byInstance?.status === "blocked") return "device_blocked";

  // A copied installation (same appInstanceId) on a different machine is a
  // different device: it must not ride on the original machine's slot.
  const sameMachine =
    byInstance && (!byInstance.machine_fingerprint_hash || byInstance.machine_fingerprint_hash === req.fingerprint);

  if (byInstance && sameMachine && byInstance.status === "active") {
    await db
      .prepare(
        `UPDATE tenant_devices SET machine_fingerprint_hash = ?, last_seen_at = datetime('now'),
           app_version = ?, platform = ?, arch = ? WHERE id = ?`
      )
      .bind(req.fingerprint, req.appVersion, req.platform, req.arch, byInstance.id)
      .run();
    return "ok";
  }

  const byMachine = await db
    .prepare(
      "SELECT id, status FROM tenant_devices WHERE tenant_id = ? AND machine_fingerprint_hash = ? ORDER BY last_seen_at DESC LIMIT 1"
    )
    .bind(tenantRowId, req.fingerprint)
    .first<{ id: number; status: string }>();

  if (byMachine?.status === "blocked") return "device_blocked";

  if (byMachine && byMachine.status === "active") {
    // Reinstall on a known machine: hand its slot to the new install.
    if (byInstance && byInstance.id !== byMachine.id) {
      await db.prepare("DELETE FROM tenant_devices WHERE id = ?").bind(byInstance.id).run();
    }
    await db
      .prepare(
        `UPDATE tenant_devices SET app_instance_id = ?, last_seen_at = datetime('now'),
           app_version = ?, platform = ?, arch = ? WHERE id = ?`
      )
      .bind(req.appInstanceId, req.appVersion, req.platform, req.arch, byMachine.id)
      .run();
    return "ok";
  }

  // A machine that needs a fresh slot.
  const active = await db
    .prepare("SELECT COUNT(*) AS n FROM tenant_devices WHERE tenant_id = ? AND status = 'active'")
    .bind(tenantRowId)
    .first<{ n: number }>();
  if ((active?.n ?? 0) >= maxDevices) return "device_limit";

  if (byInstance) {
    // Same install id seen before (inactive, or copied from another machine
    // whose slot we keep): re-home this row only if it was not active.
    if (byInstance.status !== "active") {
      await db
        .prepare(
          `UPDATE tenant_devices SET status = 'active', machine_fingerprint_hash = ?, last_seen_at = datetime('now'),
             app_version = ?, platform = ?, arch = ? WHERE id = ?`
        )
        .bind(req.fingerprint, req.appVersion, req.platform, req.arch, byInstance.id)
        .run();
      return "ok";
    }
    // Copied install on a new machine: the original keeps its row; the copy
    // cannot share an appInstanceId, so it must reinstall to get its own.
    return "device_limit";
  }

  await db
    .prepare(
      `INSERT INTO tenant_devices (tenant_id, app_instance_id, machine_fingerprint_hash, platform, arch, app_version, status, first_registered_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?, 'active', datetime('now'), datetime('now'))`
    )
    .bind(tenantRowId, req.appInstanceId, req.fingerprint, req.platform, req.arch, req.appVersion)
    .run();
  return "ok";
}

export async function issueLease(db: D1Database, req: LeaseRequest, secret: string, now = Date.now()) {
  const base = {
    v: 1 as const,
    product: req.product,
    tenantId: req.tenantId,
    appInstanceId: req.appInstanceId,
    fingerprint: req.fingerprint,
    issuedAt: now,
    renewAfter: now + RENEW_AFTER_HOURS * 3_600_000,
  };
  const deny = (state: LeaseState, extra: Partial<LeasePayload> = {}): LeasePayload => ({
    ...base,
    state,
    plan: null,
    subscriptionStatus: null,
    paidThrough: null,
    expiresAt: null,
    maxDevices: 0,
    leaseExpiresAt: now + LEASE_TTL_DAYS * DAY_MS,
    ...extra,
  });

  const tenant = await db
    .prepare("SELECT id, activation_status FROM tenants WHERE tenant_id = ?")
    .bind(req.tenantId)
    .first<{ id: number; activation_status: string }>();

  let payload: LeasePayload;
  if (!tenant) {
    payload = deny("unknown_tenant");
  } else if (tenant.activation_status !== "active") {
    payload = deny(tenant.activation_status === "revoked" ? "revoked" : "suspended");
  } else {
    const sub = await db
      .prepare("SELECT plan_name, status, expires_at, grace_until, max_devices FROM tenant_subscriptions WHERE tenant_id = ?")
      .bind(tenant.id)
      .first<SubscriptionRow>();
    const maxDevices = Math.max(1, Number(sub?.max_devices) || 1);
    const ent = entitlement(sub, now);
    const subInfo = {
      plan: sub?.plan_name ?? null,
      subscriptionStatus: sub?.status ?? null,
      paidThrough: ent.paidThrough,
      expiresAt: ent.expiresAt,
      maxDevices,
    };
    const device = await resolveDevice(db, tenant.id, req, maxDevices);
    if (device !== "ok") {
      payload = deny(device, subInfo);
    } else if (ent.state === "expired") {
      payload = deny("expired", subInfo);
    } else {
      const ttlEnd = now + LEASE_TTL_DAYS * DAY_MS;
      payload = {
        ...base,
        ...subInfo,
        state: ent.state,
        leaseExpiresAt: ent.paidThrough === null ? ttlEnd : Math.min(ttlEnd, ent.paidThrough),
      };
    }
  }

  return { payload, token: await signLease(secret, payload) };
}
