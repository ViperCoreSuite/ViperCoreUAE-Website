import { describe, it, expect, vi, afterEach } from 'vitest';
import { generateKeyPairSync } from 'node:crypto';
import worker from '../src/index';
import { KEEP } from '../src/backup';
import { makeEnv, post, tenantPayload } from './harness.mjs';

const KEY = 'ABCDE-FGHIJ-KLMNO-PQRST-UVWXY';

async function till() {
  const ctx = makeEnv();
  (ctx.env as any).LICENSE_SIGNING_KEY = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64');
  ctx.indiaRestaurant.prepare("INSERT INTO activation_keys (key_code, status, plan_name, period_days, max_devices) VALUES (?, 'available', 'monthly', 30, 1)").run(KEY);
  await post(worker, ctx.env, 'initialize-tenant', tenantPayload('india-restaurant', KEY, { machineFingerprint: 'a'.repeat(64) }));
  const lease = (await post(worker, ctx.env, 'license-lease', { product: 'india-restaurant', tenantId: 'tenant-india-restaurant-1', appInstanceId: 'device-1', machineFingerprint: 'a'.repeat(64) })).body.lease;
  return { ...ctx, lease };
}

const put = (ctx: any, bytes: Uint8Array, lease = ctx.lease, sealed = 'sealed-key-blob') =>
  worker.fetch(new Request('https://worker.test/cloud/backup?product=india-restaurant', {
    method: 'PUT', headers: { Authorization: `Lease ${lease}`, 'X-VC-Key': sealed, 'Content-Type': 'application/octet-stream' }, body: bytes,
  }), ctx.env);

afterEach(() => vi.useRealTimers());

describe('cloud backup', () => {
  it('stores today\'s backup with its sealed key and gives it back byte for byte', async () => {
    const ctx = await till();
    const bytes = new Uint8Array([1, 2, 3, 4, 250]);
    const res = await put(ctx, bytes);
    expect(res.status).toBe(200);
    const today = new Date().toISOString().slice(0, 10);
    const list = await (await worker.fetch(new Request('https://worker.test/cloud/backups?product=india-restaurant', { headers: { Authorization: `Lease ${ctx.lease}` } }), ctx.env)).json() as any;
    expect(list.backups.map((b: any) => b.date)).toEqual([today]);
    const got = await worker.fetch(new Request(`https://worker.test/cloud/backup/${today}?product=india-restaurant`, { headers: { Authorization: `Lease ${ctx.lease}` } }), ctx.env);
    expect(got.headers.get('X-VC-Key')).toBe('sealed-key-blob');
    expect(new Uint8Array(await got.arrayBuffer())).toEqual(bytes);
  });

  it('refuses without a genuine lease, or without a sealed key', async () => {
    const ctx = await till();
    expect((await put(ctx, new Uint8Array([1]), 'x.y')).status).toBe(401);
    expect((await put(ctx, new Uint8Array([1]), ctx.lease, '')).status).toBe(400);
  });

  it(`keeps only the newest ${KEEP} days`, async () => {
    const ctx = await till();
    const start = Date.UTC(2027, 0, 1);
    vi.useFakeTimers({ toFake: ['Date'] });
    for (let d = 0; d < KEEP + 3; d++) {
      vi.setSystemTime(start + d * 86400000);
      const lease = (await post(worker, ctx.env, 'license-lease', { product: 'india-restaurant', tenantId: 'tenant-india-restaurant-1', appInstanceId: 'device-1', machineFingerprint: 'a'.repeat(64) })).body.lease;
      ctx.indiaRestaurant.prepare("UPDATE tenant_subscriptions SET expires_at = datetime(?, 'unixepoch', '+30 days')").run(Math.floor((start + d * 86400000) / 1000));
      expect((await put(ctx, new Uint8Array([d]), lease)).status).toBe(200);
    }
    const keys = [...(ctx.r2IndiaRestaurant as any).objects.keys()].sort();
    expect(keys).toHaveLength(KEEP);
    expect(keys[0]).toContain('2027-01-04');
  });
});
