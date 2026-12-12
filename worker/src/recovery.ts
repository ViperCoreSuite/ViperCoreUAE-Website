/**
 * Owner self-service recovery.
 *
 *  POST /move-device     A till's PC died or was replaced. The owner proves
 *                        who they are with the activation key and the Master
 *                        PIN, and the licence seat moves to the new computer.
 *                        The computer it replaces stops getting leases.
 *  POST /set-master-pin  The licensed till (proved by its current lease plus
 *                        the activation key) sets a new Master PIN, so a
 *                        leaked or forgotten PIN can be replaced.
 *
 * Both exist so that an owner never has to wait for ViperCore support to get
 * back to billing.
 */

import { issueLease, parseLeaseRequest, sqliteUtcToMs } from "./license";
import { authTill, CloudError, type CloudEnv } from "./cloud";

/** A seat may move this many times per rolling window before support must step in. */
export const MOVE_LIMIT = 3;
export const MOVE_WINDOW_DAYS = 30;
const PIN_MAX_ATTEMPTS = 5;
const PIN_LOCKOUT_MINUTES = 15;

type Verify = (secret: string, storedHash: string) => Promise<boolean>;
type Hash = (secret: string) => Promise<string>;

const normalizeKey = (value: unknown) => String(value || "").trim().toUpperCase();
const isKey = (key: string) => /^[A-Z0-9]{5}(?:-[A-Z0-9]{5}){4}$/.test(key);
const isPin = (pin: string) => /^\d{4,8}$/.test(pin);

interface TenantByKey {
  id: number;
  tenant_id: string;
  tenant_name: string;
  activation_status: string;
}

async function tenantForKey(db: D1Database, activationKey: string): Promise<TenantByKey | null> {
  return db
    .prepare(
      `SELECT t.id, t.tenant_id, t.tenant_name, t.activation_status
       FROM activation_keys k JOIN tenants t ON t.id = k.used_tenant_id
       WHERE k.key_code = ? AND k.status = 'used'`
    )
    .bind(activationKey)
    .first<TenantByKey>();
}

/**
 * Check the Master PIN against the tenant's master admin, with the same
 * lockout the password reset uses (5 wrong guesses, then 15 minutes).
 */
async function checkMasterPin(db: D1Database, tenantRowId: number, pin: string, verify: Verify): Promise<void> {
  const admin = await db
    .prepare(
      `SELECT id, pin_hash, failed_reset_attempts, reset_locked_until FROM tenant_users
       WHERE tenant_id = ? AND user_type = 'master_admin' AND active = 1 ORDER BY id LIMIT 1`
    )
    .bind(tenantRowId)
    .first<{ id: number; pin_hash: string; failed_reset_attempts: number; reset_locked_until: string | null }>();
  if (!admin) throw new CloudError("This licence has no admin account. Contact ViperCore support.", 404);

  const lockedUntil = sqliteUtcToMs(admin.reset_locked_until);
  if (lockedUntil !== null && lockedUntil > Date.now()) {
    throw new CloudError("Too many wrong attempts. Wait 15 minutes and try again.", 429);
  }

  if (!(await verify(pin, admin.pin_hash))) {
    const attempts = (admin.failed_reset_attempts || 0) + 1;
    if (attempts >= PIN_MAX_ATTEMPTS) {
      await db
        .prepare(`UPDATE tenant_users SET failed_reset_attempts = 0, reset_locked_until = datetime('now', '+${PIN_LOCKOUT_MINUTES} minutes') WHERE id = ?`)
        .bind(admin.id)
        .run();
    } else {
      await db.prepare("UPDATE tenant_users SET failed_reset_attempts = ? WHERE id = ?").bind(attempts, admin.id).run();
    }
    throw new CloudError("That activation key and Master PIN do not match.", 401);
  }

  await db.prepare("UPDATE tenant_users SET failed_reset_attempts = 0, reset_locked_until = NULL WHERE id = ?").bind(admin.id).run();
}

export async function moveDevice(db: D1Database, product: string, body: Record<string, unknown>, signingKey: string | undefined, verify: Verify) {
  if (!signingKey) throw new CloudError("Licensing is not configured.", 503);
  const activationKey = normalizeKey(body.activationKey);
  const masterPin = String(body.masterPin || "").trim();
  if (!isKey(activationKey) || !isPin(masterPin)) {
    throw new CloudError("Enter the activation key and the Master PIN.", 400);
  }

  const tenant = await tenantForKey(db, activationKey);
  // Same answer for an unknown key and a wrong PIN: a caller learns nothing
  // about which keys exist.
  if (!tenant) throw new CloudError("That activation key and Master PIN do not match.", 401);
  if (tenant.activation_status !== "active") {
    throw new CloudError("This licence is not active. Contact ViperCore support.", 403);
  }

  const req = parseLeaseRequest(product, { ...body, tenantId: tenant.tenant_id });
  if (typeof req === "string") throw new CloudError(req, 400);

  await checkMasterPin(db, tenant.id, masterPin, verify);

  // Already holding a seat (same install, or a reinstall on the same
  // machine)? Then there is nothing to move: just hand out a lease.
  const mine = await db
    .prepare(
      `SELECT id FROM tenant_devices WHERE tenant_id = ? AND status = 'active'
       AND (app_instance_id = ? OR machine_fingerprint_hash = ?) LIMIT 1`
    )
    .bind(tenant.id, req.appInstanceId, req.fingerprint)
    .first<{ id: number }>();

  let moved = false;
  if (!mine) {
    const sub = await db.prepare("SELECT max_devices FROM tenant_subscriptions WHERE tenant_id = ?").bind(tenant.id).first<{ max_devices: number | null }>();
    const maxDevices = Math.max(1, Number(sub?.max_devices) || 1);
    const active = await db
      .prepare("SELECT id FROM tenant_devices WHERE tenant_id = ? AND status = 'active' ORDER BY last_seen_at ASC, id ASC")
      .bind(tenant.id)
      .all<{ id: number }>();
    const rows = active.results || [];
    if (rows.length >= maxDevices) {
      const recent = await db
        .prepare(`SELECT COUNT(*) AS n FROM tenant_devices WHERE tenant_id = ? AND replaced_at IS NOT NULL AND replaced_at > datetime('now', '-${MOVE_WINDOW_DAYS} days')`)
        .bind(tenant.id)
        .first<{ n: number }>();
      if ((recent?.n ?? 0) >= MOVE_LIMIT) {
        throw new CloudError(`This licence has already moved ${MOVE_LIMIT} times in ${MOVE_WINDOW_DAYS} days. Contact ViperCore support to move it again.`, 429);
      }
      // Free exactly as many seats as this computer needs: the ones not seen
      // for the longest go first.
      const free = rows.slice(0, rows.length - maxDevices + 1);
      for (const row of free) {
        await db.prepare("UPDATE tenant_devices SET status = 'inactive', replaced_at = datetime('now') WHERE id = ?").bind(row.id).run();
      }
      moved = true;
    }
  }

  const { payload, token } = await issueLease(db, req, signingKey);
  return {
    success: true,
    moved,
    state: payload.state,
    lease: token,
    tenant: { tenantId: tenant.tenant_id, tenantName: tenant.tenant_name },
  };
}

export async function setMasterPin(db: D1Database, env: CloudEnv, product: string, body: Record<string, unknown>, hash: Hash) {
  const { tenantRowId } = await authTill(db, env, product, body.lease);
  const activationKey = normalizeKey(body.activationKey);
  const newPin = String(body.newPin || "").trim();
  if (!isPin(newPin)) throw new CloudError("The Master PIN must be 4 to 8 digits.", 400);

  const tenant = isKey(activationKey) ? await tenantForKey(db, activationKey) : null;
  if (!tenant || tenant.id !== tenantRowId) {
    throw new CloudError("This till could not be matched to its licence. Contact ViperCore support.", 403);
  }

  const pinHash = await hash(newPin);
  await db.prepare("UPDATE tenants SET master_pin_hash = ?, updated_at = datetime('now') WHERE id = ?").bind(pinHash, tenantRowId).run();
  await db
    .prepare(
      `UPDATE tenant_users SET pin_hash = ?, failed_reset_attempts = 0, reset_locked_until = NULL, updated_at = datetime('now')
       WHERE tenant_id = ? AND user_type = 'master_admin'`
    )
    .bind(pinHash, tenantRowId)
    .run();
  return { success: true };
}
