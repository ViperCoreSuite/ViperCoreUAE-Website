import { describe, it, expect, beforeAll } from 'vitest';
import { generateKeyPairSync } from 'node:crypto';
import worker from '../src/index';
import { makeEnv, post, tenantPayload } from './harness.mjs';

const KEY = 'ABCDE-FGHIJ-KLMNO-PQRST-UVWXY';
const FP_A = 'a'.repeat(64);
const FP_B = 'b'.repeat(64);
const FP_C = 'c'.repeat(64);
const PRODUCT = 'india-restaurant';
const TENANT = `tenant-${PRODUCT}-1`;

let signingKeyB64: string;

beforeAll(() => {
  const pair = generateKeyPairSync('ed25519');
  signingKeyB64 = pair.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64');
});

const payloadOf = (token: string) => JSON.parse(Buffer.from(token.split('.')[0], 'base64url').toString('utf8'));

async function activated(maxDevices = 1) {
  const ctx = makeEnv();
  (ctx.env as Record<string, unknown>).LICENSE_SIGNING_KEY = signingKeyB64;
  ctx.indiaRestaurant
    .prepare("INSERT INTO activation_keys (key_code, status, plan_name, period_days, max_devices) VALUES (?, 'available', 'monthly', 30, ?)")
    .run(KEY, maxDevices);
  const res = await post(worker, ctx.env, 'initialize-tenant', tenantPayload(PRODUCT, KEY, { machineFingerprint: FP_A }));
  expect(res.status).toBe(200);
  return ctx;
}

const device = (id: string, fp: string) => ({ product: PRODUCT, appInstanceId: id, machineFingerprint: fp, appVersion: '1.1.2', platform: 'win32', arch: 'x64' });
const move = (env: unknown, id: string, fp: string, extra: Record<string, unknown> = {}) =>
  post(worker, env, 'move-device', { ...device(id, fp), activationKey: KEY, masterPin: '1234', ...extra });
const lease = (env: unknown, id: string, fp: string) => post(worker, env, 'license-lease', { ...device(id, fp), tenantId: TENANT });

describe('move-device', () => {
  it('moves the seat to a new computer and stops the old one', async () => {
    const { env, indiaRestaurant } = await activated();

    // Before the move the new computer is refused.
    const before = (await lease(env, 'device-2', FP_B)).body;
    expect(before.state).toBe('device_limit');

    const res = await move(env, 'device-2', FP_B);
    expect(res.status).toBe(200);
    const body = res.body;
    expect(body).toMatchObject({ success: true, moved: true, state: 'active', tenant: { tenantId: TENANT } });
    expect(payloadOf(body.lease)).toMatchObject({ tenantId: TENANT, appInstanceId: 'device-2', fingerprint: FP_B, state: 'active' });

    const rows = indiaRestaurant.prepare('SELECT app_instance_id, status, replaced_at FROM tenant_devices ORDER BY id').all() as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ app_instance_id: 'device-1', status: 'inactive' });
    expect(rows[0].replaced_at).toBeTruthy();
    expect(rows[1]).toMatchObject({ app_instance_id: 'device-2', status: 'active', replaced_at: null });

    // The new computer keeps renewing; the old one is now the one refused.
    expect(((await lease(env, 'device-2', FP_B)).body).state).toBe('active');
    expect(((await lease(env, 'device-1', FP_A)).body).state).toBe('device_limit');
  });

  it('accepts a lower-case key, and does nothing when this computer already holds the seat', async () => {
    const { env, indiaRestaurant } = await activated();
    const res = await move(env, 'device-1', FP_A, { activationKey: KEY.toLowerCase() });
    const body = res.body;
    expect(body).toMatchObject({ success: true, moved: false, state: 'active' });
    expect(indiaRestaurant.prepare("SELECT COUNT(*) AS n FROM tenant_devices WHERE replaced_at IS NOT NULL").get()).toEqual({ n: 0 });
  });

  it('gives the same refusal for a wrong PIN and an unknown key, and changes nothing', async () => {
    const { env, indiaRestaurant } = await activated();
    const wrongPin = await move(env, 'device-2', FP_B, { masterPin: '9999' });
    const wrongKey = await move(env, 'device-2', FP_B, { activationKey: 'ZZZZZ-ZZZZZ-ZZZZZ-ZZZZZ-ZZZZZ' });
    expect(wrongPin.status).toBe(401);
    expect(wrongKey.status).toBe(401);
    expect(wrongPin.body.message).toBe(wrongKey.body.message);
    expect(indiaRestaurant.prepare("SELECT app_instance_id, status FROM tenant_devices").all()).toEqual([{ app_instance_id: 'device-1', status: 'active' }]);
  });

  it('locks out after five wrong PINs, even for the right one', async () => {
    const { env } = await activated();
    for (let i = 0; i < 5; i += 1) expect((await move(env, 'device-2', FP_B, { masterPin: '0000' })).status).toBe(401);
    expect((await move(env, 'device-2', FP_B)).status).toBe(429);
  });

  it('refuses a fourth move inside 30 days', async () => {
    const { env } = await activated();
    expect((await move(env, 'device-2', FP_B)).status).toBe(200);
    expect((await move(env, 'device-3', FP_C)).status).toBe(200);
    expect((await move(env, 'device-4', 'd'.repeat(64))).status).toBe(200);
    const fourth = await move(env, 'device-5', 'e'.repeat(64));
    expect(fourth.status).toBe(429);
    expect(fourth.body.message).toMatch(/Contact ViperCore support/);
    // The third computer still works.
    expect(((await lease(env, 'device-4', 'd'.repeat(64))).body).state).toBe('active');
  });

  it('uses a free seat without replacing anyone on a multi-till plan', async () => {
    const { env, indiaRestaurant } = await activated(2);
    const body = (await move(env, 'device-2', FP_B)).body;
    expect(body).toMatchObject({ moved: false, state: 'active' });
    expect(indiaRestaurant.prepare("SELECT COUNT(*) AS n FROM tenant_devices WHERE status = 'active'").get()).toEqual({ n: 2 });
  });

  it('refuses a suspended licence and malformed input', async () => {
    const { env, indiaRestaurant } = await activated();
    expect((await move(env, 'device-2', FP_B, { masterPin: '12' })).status).toBe(400);
    expect((await move(env, 'device-2', 'not-a-fingerprint')).status).toBe(400);
    indiaRestaurant.prepare("UPDATE tenants SET activation_status = 'suspended'").run();
    expect((await move(env, 'device-2', FP_B)).status).toBe(403);
  });
});

describe('set-master-pin', () => {
  async function withLease() {
    const ctx = await activated();
    const body = (await lease(ctx.env, 'device-1', FP_A)).body;
    return { ...ctx, lease: body.lease };
  }

  it('replaces the Master PIN used for seat moves and password resets', async () => {
    const { env, lease: token } = await withLease();
    const res = await post(worker, env, 'set-master-pin', { product: PRODUCT, lease: token, activationKey: KEY, newPin: '482913' });
    expect(res.status).toBe(200);

    expect((await move(env, 'device-2', FP_B, { masterPin: '1234' })).status).toBe(401);
    expect((await move(env, 'device-2', FP_B, { masterPin: '482913' })).status).toBe(200);
  });

  it('needs a genuine lease, the matching key and a valid PIN', async () => {
    const { env, lease: token } = await withLease();
    const call = (extra: Record<string, unknown>) =>
      post(worker, env, 'set-master-pin', { product: PRODUCT, lease: token, activationKey: KEY, newPin: '482913', ...extra });
    expect((await call({ lease: `${token.slice(0, -4)}AAAA` })).status).toBe(401);
    expect((await call({ lease: '' })).status).toBe(401);
    expect((await call({ activationKey: 'ZZZZZ-ZZZZZ-ZZZZZ-ZZZZZ-ZZZZZ' })).status).toBe(403);
    expect((await call({ newPin: '12' })).status).toBe(400);
    // Nothing changed: the original PIN still works.
    expect((await move(env, 'device-1', FP_A)).status).toBe(200);
  });
});
