import { describe, it, expect, beforeAll } from 'vitest';
import { generateKeyPairSync, verify, createPublicKey, type KeyObject } from 'node:crypto';
import worker from '../src/index';
import { entitlement, LEASE_TTL_DAYS, DEFAULT_GRACE_DAYS } from '../src/license';
import { makeEnv, seedKey, post, tenantPayload } from './harness.mjs';

const KEY = 'ABCDE-FGHIJ-KLMNO-PQRST-UVWXY';
const DAY = 86_400_000;
const FP_A = 'a'.repeat(64);
const FP_B = 'b'.repeat(64);
const FP_C = 'c'.repeat(64);

let signingKeyB64: string;
let publicKey: KeyObject;

beforeAll(() => {
  const pair = generateKeyPairSync('ed25519');
  signingKeyB64 = pair.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64');
  publicKey = createPublicKey(pair.publicKey.export({ type: 'spki', format: 'pem' }));
});

/** Verify the way the POS app does; returns the payload or throws. */
function openLease(token: string) {
  const [body, sig] = token.split('.');
  const ok = verify(null, Buffer.from(body), publicKey, Buffer.from(sig, 'base64url'));
  if (!ok) throw new Error('bad signature');
  return JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
}

async function activated(opts: { plan?: string; periodDays?: number; maxDevices?: number } = {}) {
  const ctx = makeEnv();
  (ctx.env as Record<string, unknown>).LICENSE_SIGNING_KEY = signingKeyB64;
  ctx.indiaRestaurant
    .prepare("INSERT INTO activation_keys (key_code, status, plan_name, period_days, max_devices) VALUES (?, 'available', ?, ?, ?)")
    .run(KEY, opts.plan ?? 'monthly', opts.periodDays ?? 30, opts.maxDevices ?? 1);
  const res = await post(worker, ctx.env, 'initialize-tenant', tenantPayload('india-restaurant', KEY, { machineFingerprint: FP_A }));
  expect(res.status).toBe(200);
  const tenantRow = ctx.indiaRestaurant.prepare("SELECT id FROM tenants WHERE tenant_id = 'tenant-india-restaurant-1'").get() as { id: number };
  return { ...ctx, tenantRowId: tenantRow.id };
}

function leaseReq(overrides: Record<string, unknown> = {}) {
  return {
    product: 'india-restaurant',
    tenantId: 'tenant-india-restaurant-1',
    appInstanceId: 'device-1',
    machineFingerprint: FP_A,
    appVersion: '2.0.0',
    platform: 'win32',
    arch: 'x64',
    ...overrides,
  };
}

describe('activation starts a subscription from the key', () => {
  it('uses the key plan, period and device limit', async () => {
    const { indiaRestaurant, tenantRowId } = await activated({ plan: 'yearly', periodDays: 365, maxDevices: 3 });
    const sub = indiaRestaurant
      .prepare('SELECT plan_name, status, max_devices, expires_at FROM tenant_subscriptions WHERE tenant_id = ?')
      .get(tenantRowId) as Record<string, unknown>;
    expect(sub.plan_name).toBe('yearly');
    expect(sub.status).toBe('active');
    expect(sub.max_devices).toBe(3);
    const days = (Date.parse(String(sub.expires_at).replace(' ', 'T') + 'Z') - Date.now()) / DAY;
    expect(days).toBeGreaterThan(364);
    expect(days).toBeLessThan(366);
  });

  it('defaults an older key to a 30-day monthly plan on one device', async () => {
    const { env, restaurant } = makeEnv();
    seedKey(restaurant, KEY);
    await post(worker, env, 'initialize-tenant', tenantPayload('restaurant', KEY));
    const sub = restaurant.prepare('SELECT plan_name, max_devices FROM tenant_subscriptions').get() as Record<string, unknown>;
    expect(sub.plan_name).toBe('monthly');
    expect(sub.max_devices).toBe(1);
  });
});

describe('POST /license-lease', () => {
  it('issues a signed active lease bound to tenant, install and machine', async () => {
    const { env } = await activated();
    const { status, body } = await post(worker, env, 'license-lease', leaseReq());
    expect(status).toBe(200);
    expect(body.state).toBe('active');
    const lease = openLease(body.lease);
    expect(lease).toMatchObject({
      v: 1,
      product: 'india-restaurant',
      tenantId: 'tenant-india-restaurant-1',
      appInstanceId: 'device-1',
      fingerprint: FP_A,
      state: 'active',
      plan: 'monthly',
    });
    expect(lease.leaseExpiresAt - lease.issuedAt).toBe(LEASE_TTL_DAYS * DAY);
  });

  it('a tampered lease fails verification', async () => {
    const { env } = await activated();
    const { body } = await post(worker, env, 'license-lease', leaseReq());
    const [payload, sig] = body.lease.split('.');
    const forged = JSON.parse(Buffer.from(payload, 'base64url').toString());
    forged.leaseExpiresAt += 365 * DAY;
    const forgedToken = `${Buffer.from(JSON.stringify(forged)).toString('base64url')}.${sig}`;
    expect(() => openLease(forgedToken)).toThrow('bad signature');
  });

  it('never extends a lease past the paid period plus grace', async () => {
    const { env, indiaRestaurant, tenantRowId } = await activated();
    indiaRestaurant.prepare("UPDATE tenant_subscriptions SET expires_at = datetime('now', '+2 days') WHERE tenant_id = ?").run(tenantRowId);
    const lease = openLease((await post(worker, env, 'license-lease', leaseReq())).body.lease);
    expect(lease.state).toBe('active');
    expect(lease.leaseExpiresAt).toBe(lease.paidThrough);
    const days = (lease.leaseExpiresAt - lease.issuedAt) / DAY;
    expect(days).toBeGreaterThan(2 + DEFAULT_GRACE_DAYS - 0.01);
    expect(days).toBeLessThan(LEASE_TTL_DAYS);
  });

  it('reports grace after expiry, then expired once grace runs out', async () => {
    const { env, indiaRestaurant, tenantRowId } = await activated();
    indiaRestaurant.prepare("UPDATE tenant_subscriptions SET expires_at = datetime('now', '-1 days') WHERE tenant_id = ?").run(tenantRowId);
    expect((await post(worker, env, 'license-lease', leaseReq())).body.state).toBe('grace');
    indiaRestaurant
      .prepare("UPDATE tenant_subscriptions SET expires_at = datetime('now', '-10 days'), grace_until = NULL WHERE tenant_id = ?")
      .run(tenantRowId);
    const res = await post(worker, env, 'license-lease', leaseReq());
    expect(res.status).toBe(200);
    expect(res.body.state).toBe('expired');
    expect(openLease(res.body.lease).state).toBe('expired');
  });

  it('signs a denial for a suspended or revoked tenant', async () => {
    const { env, indiaRestaurant } = await activated();
    indiaRestaurant.prepare("UPDATE tenants SET activation_status = 'suspended'").run();
    expect(openLease((await post(worker, env, 'license-lease', leaseReq())).body.lease).state).toBe('suspended');
    indiaRestaurant.prepare("UPDATE tenants SET activation_status = 'revoked'").run();
    expect(openLease((await post(worker, env, 'license-lease', leaseReq())).body.lease).state).toBe('revoked');
  });

  it('signs unknown_tenant for a made-up tenant id', async () => {
    const { env } = await activated();
    const { body } = await post(worker, env, 'license-lease', leaseReq({ tenantId: 'nope' }));
    expect(openLease(body.lease).state).toBe('unknown_tenant');
  });

  it('enforces the device limit for a second machine', async () => {
    const { env } = await activated({ maxDevices: 1 });
    const second = await post(worker, env, 'license-lease', leaseReq({ appInstanceId: 'device-2', machineFingerprint: FP_B }));
    expect(second.body.state).toBe('device_limit');
  });

  it('allows a second machine on a two-seat plan, but not a third', async () => {
    const { env } = await activated({ maxDevices: 2 });
    expect((await post(worker, env, 'license-lease', leaseReq({ appInstanceId: 'device-2', machineFingerprint: FP_B }))).body.state).toBe('active');
    expect((await post(worker, env, 'license-lease', leaseReq({ appInstanceId: 'device-3', machineFingerprint: FP_C }))).body.state).toBe('device_limit');
  });

  it('a reinstall on the same machine reuses its seat', async () => {
    const { env, indiaRestaurant } = await activated({ maxDevices: 1 });
    const res = await post(worker, env, 'license-lease', leaseReq({ appInstanceId: 'device-1-reinstalled' }));
    expect(res.body.state).toBe('active');
    const n = indiaRestaurant.prepare("SELECT COUNT(*) AS n FROM tenant_devices WHERE status = 'active'").get() as { n: number };
    expect(n.n).toBe(1);
  });

  it('a copied installation on another machine does not share the seat', async () => {
    const { env } = await activated({ maxDevices: 2 });
    const res = await post(worker, env, 'license-lease', leaseReq({ machineFingerprint: FP_B }));
    expect(res.body.state).toBe('device_limit');
  });

  it('a blocked device stays blocked', async () => {
    const { env, indiaRestaurant } = await activated();
    indiaRestaurant.prepare("UPDATE tenant_devices SET status = 'blocked'").run();
    expect((await post(worker, env, 'license-lease', leaseReq())).body.state).toBe('device_blocked');
  });

  it('lifetime subscriptions get full-length leases with no paid-through end', async () => {
    const { env, indiaRestaurant } = await activated();
    indiaRestaurant.prepare("UPDATE tenant_subscriptions SET status = 'lifetime', expires_at = datetime('now', '-100 days')").run();
    const lease = openLease((await post(worker, env, 'license-lease', leaseReq())).body.lease);
    expect(lease.state).toBe('active');
    expect(lease.paidThrough).toBeNull();
  });

  it('rejects malformed requests without signing anything', async () => {
    const { env } = await activated();
    const res = await post(worker, env, 'license-lease', leaseReq({ machineFingerprint: 'short' }));
    expect(res.status).toBe(400);
    expect(res.body.lease).toBeUndefined();
  });

  it('answers 503 when the signing key is not configured', async () => {
    const { env } = await activated();
    delete (env as Record<string, unknown>).LICENSE_SIGNING_KEY;
    expect((await post(worker, env, 'license-lease', leaseReq())).status).toBe(503);
  });
});

describe('entitlement()', () => {
  const now = Date.UTC(2027, 0, 15);
  it('no subscription row is expired (there is no free tier)', () => {
    expect(entitlement(null, now).state).toBe('expired');
  });
  it('a cancelled plan honours the period already paid', () => {
    const e = entitlement({ plan_name: 'monthly', status: 'cancelled', expires_at: '2027-01-20 00:00:00', grace_until: null, max_devices: 1 }, now);
    expect(e.state).toBe('active');
  });
  it('an explicit grace_until overrides the default grace', () => {
    const e = entitlement({ plan_name: 'monthly', status: 'past_due', expires_at: '2027-01-01 00:00:00', grace_until: '2027-01-20 00:00:00', max_devices: 1 }, now);
    expect(e.state).toBe('grace');
  });
});
