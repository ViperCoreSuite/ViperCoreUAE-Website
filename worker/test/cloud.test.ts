import { describe, it, expect } from 'vitest';
import { generateKeyPairSync, sign } from 'node:crypto';
import worker from '../src/index';
import { makeEnv, post, tenantPayload, get } from './harness.mjs';

const KEY = 'ABCDE-FGHIJ-KLMNO-PQRST-UVWXY';
const FP = 'a'.repeat(64);

async function till(maxDevices = 2) {
  const ctx = makeEnv();
  const pair = generateKeyPairSync('ed25519');
  (ctx.env as any).LICENSE_SIGNING_KEY = pair.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64');
  ctx.indiaRestaurant.prepare("INSERT INTO activation_keys (key_code, status, plan_name, period_days, max_devices) VALUES (?, 'available', 'monthly', 30, ?)").run(KEY, maxDevices);
  await post(worker, ctx.env, 'initialize-tenant', tenantPayload('india-restaurant', KEY, { machineFingerprint: FP }));
  const leaseFor = async (appInstanceId = 'device-1', fp = FP) =>
    (await post(worker, ctx.env, 'license-lease', { product: 'india-restaurant', tenantId: 'tenant-india-restaurant-1', appInstanceId, machineFingerprint: fp })).body.lease;
  return { ...ctx, lease: await leaseFor(), leaseFor, privateKey: pair.privateKey };
}

const today = new Date().toISOString().slice(0, 10);
const order = (billno: number, total: number, extra: Record<string, unknown> = {}) => ({
  billno, date: today, createdAt: `${today} 12:00:00`, total, tax: Math.round(total * 0.05 * 100) / 100, paymentMethod: 'upi', orderType: 'dine-in', cashier: 'Asha',
  items: [{ name: 'Masala Dosa', category: 'Mains', qty: 2, total: total * 0.6 }, { name: 'Filter Coffee', category: 'Drinks', qty: 1, total: total * 0.4 }],
  ...extra,
});
const outlet = { name: 'Chai Point Indiranagar', address: '12 CMH Road', phone: '+91 98765 43210', menuPublic: true, feedbackEnabled: true, priceNote: 'GST is added to the bill.' };

async function sync(ctx: any, body: Record<string, unknown>) {
  return post(worker, ctx.env, 'cloud/sync', { product: 'india-restaurant', lease: ctx.lease, outlet, ...body });
}

describe('cloud sync (lease-authenticated)', () => {
  it('stores orders and items and returns stable links', async () => {
    const ctx = await till();
    const res = await sync(ctx, { orders: [order(1, 200), order(2, 100)] });
    expect(res.status).toBe(200);
    expect(res.body.synced).toBe(2);
    expect(res.body.slug).toMatch(/^chai-point-indiranagar-[a-z0-9]{4}$/);
    expect(res.body.menuUrl).toBe(`https://worker.test/m/${res.body.slug}`);
    const again = await sync(ctx, { orders: [] });
    expect(again.body.slug).toBe(res.body.slug);
    expect(ctx.indiaRestaurant.prepare('SELECT COUNT(*) AS n FROM cloud_order_items').get()).toEqual({ n: 4 });
  });

  it('refuses a forged or foreign lease', async () => {
    const ctx = await till();
    const [body] = ctx.lease.split('.');
    const forged = `${body}.${sign(null, Buffer.from(body), generateKeyPairSync('ed25519').privateKey).toString('base64url')}`;
    expect((await post(worker, ctx.env, 'cloud/sync', { product: 'india-restaurant', lease: forged, orders: [] })).status).toBe(401);
    expect((await post(worker, ctx.env, 'cloud/sync', { product: 'india-restaurant', lease: 'nope', orders: [] })).status).toBe(401);
  });

  it('refuses a till whose subscription has ended', async () => {
    const ctx = await till();
    ctx.indiaRestaurant.prepare("UPDATE tenant_subscriptions SET expires_at = datetime('now','-30 days')").run();
    const expiredLease = await ctx.leaseFor();
    const res = await post(worker, ctx.env, 'cloud/sync', { product: 'india-restaurant', lease: expiredLease, orders: [order(1, 50)] });
    expect(res.status).toBe(402);
  });

  it('re-syncing an edited bill replaces its total and items; deleted bills drop out', async () => {
    const ctx = await till();
    await sync(ctx, { orders: [order(1, 200), order(2, 100)] });
    await sync(ctx, { orders: [order(1, 300, { items: [{ name: 'Thali', category: 'Mains', qty: 1, total: 300 }] })], deleted: [2] });
    const rows = ctx.indiaRestaurant.prepare('SELECT billno, total, status FROM cloud_orders ORDER BY billno').all();
    expect(rows).toEqual([{ billno: 1, total: 300, status: 'paid' }, { billno: 2, total: 100, status: 'deleted' }]);
    expect(ctx.indiaRestaurant.prepare('SELECT item_name FROM cloud_order_items WHERE billno = 1').all()).toEqual([{ item_name: 'Thali' }]);
  });

  it('two tills of one outlet never collide on bill numbers', async () => {
    const ctx = await till(2);
    const second = await ctx.leaseFor('device-2', 'b'.repeat(64));
    await sync(ctx, { orders: [order(1, 100)] });
    await post(worker, ctx.env, 'cloud/sync', { product: 'india-restaurant', lease: second, outlet, orders: [order(1, 250)] });
    expect(ctx.indiaRestaurant.prepare('SELECT COUNT(*) AS n, SUM(total) AS s FROM cloud_orders').get()).toEqual({ n: 2, s: 350 });
  });
});

describe('online menu', () => {
  it('publishes the synced menu with availability; chunk 0 replaces', async () => {
    const ctx = await till();
    const items = [
      { id: 1, name: 'Masala Dosa', category: 'Mains', categoryOrder: 1, price: 90, veg: true, available: true },
      { id: 2, name: 'Chicken 65', category: 'Starters', categoryOrder: 0, price: 180, veg: false, available: false },
    ];
    const r = await post(worker, ctx.env, 'cloud/menu', { product: 'india-restaurant', lease: ctx.lease, outlet, chunk: 0, items });
    expect(r.body.items).toBe(2);
    const page = await get(worker, ctx.env, `m/${r.body.slug}`);
    expect(page.status).toBe(200);
    expect(page.body).toContain('Masala Dosa');
    expect(page.body).toContain('₹90.00');
    expect(page.body).toContain('Sold out');
    expect(page.body).toContain('GST is added to the bill.');
    expect(page.body.indexOf('Starters')).toBeLessThan(page.body.indexOf('Mains'));
    await post(worker, ctx.env, 'cloud/menu', { product: 'india-restaurant', lease: ctx.lease, outlet, chunk: 0, items: [items[0]] });
    expect((await get(worker, ctx.env, `m/${r.body.slug}`)).body).not.toContain('Chicken 65');
  });

  it('escapes names (no HTML injection from the menu)', async () => {
    const ctx = await till();
    const r = await post(worker, ctx.env, 'cloud/menu', { product: 'india-restaurant', lease: ctx.lease, outlet, chunk: 0, items: [{ id: 1, name: '<script>x</script>', category: 'A', price: 1, veg: true, available: true }] });
    const page = await get(worker, ctx.env, `m/${r.body.slug}`);
    expect(page.body).not.toContain('<script>x');
    expect(page.body).toContain('&lt;script&gt;');
  });

  it('a private menu is not shown', async () => {
    const ctx = await till();
    const r = await post(worker, ctx.env, 'cloud/menu', { product: 'india-restaurant', lease: ctx.lease, outlet: { ...outlet, menuPublic: false }, chunk: 0, items: [] });
    expect((await get(worker, ctx.env, `m/${r.body.slug}`)).status).toBe(404);
  });
});

describe('receipt feedback', () => {
  it('accepts one rating per bill (latest wins) and shows it to the owner', async () => {
    const ctx = await till();
    const s = await sync(ctx, { orders: [order(7, 120)] });
    const form = await get(worker, ctx.env, `f/${s.body.slug}?till=${s.body.till}&b=7`);
    expect(form.status).toBe(200);
    expect(form.body).toContain('bill 7');
    const send = (rating: string, comment = '') => worker.fetch(new Request(`https://worker.test/f/${s.body.slug}`, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ rating, comment, b: '7', till: s.body.till }).toString(),
    }), ctx.env);
    expect((await send('9')).status).toBe(400);
    expect((await send('2', 'cold')).status).toBe(200);
    expect((await send('5', 'great dosa')).status).toBe(200);
    expect(ctx.indiaRestaurant.prepare('SELECT rating, comment FROM cloud_feedback').all()).toEqual([{ rating: 5, comment: 'great dosa' }]);
  });
});

describe('owner dashboard', () => {
  it('owner signs in with the email + password set from the till and sees today', async () => {
    const ctx = await till();
    await sync(ctx, { orders: [order(1, 200), order(2, 100, { paymentMethod: 'cash' })] });
    const cred = await post(worker, ctx.env, 'cloud/owner-credentials', { product: 'india-restaurant', lease: ctx.lease, outlet, email: 'Owner@Example.in', password: 'longenough' });
    expect(cred.body.ownerUrl).toBe('https://worker.test/owner');

    expect((await post(worker, ctx.env, 'owner/login', { email: 'owner@example.in', password: 'wrong-pass' })).status).toBe(401);
    const login = await post(worker, ctx.env, 'owner/login', { email: 'owner@example.in', password: 'longenough' });
    expect(login.body.token).toBeTruthy();

    const res = await worker.fetch(new Request(`https://worker.test/owner/api/overview?days=7&today=${today}`, { headers: { Authorization: `Bearer ${login.body.token}` } }), ctx.env);
    const d = await res.json() as any;
    expect(d.outlets).toHaveLength(1);
    expect(d.outlets[0].today).toMatchObject({ sales: 300, bills: 2 });
    expect(d.outlets[0].payments.map((p: any) => p.method).sort()).toEqual(['cash', 'upi']);
    expect(d.outlets[0].topItems[0].name).toBe('Masala Dosa');
  });

  it('rejects a tampered session', async () => {
    const ctx = await till();
    const res = await worker.fetch(new Request('https://worker.test/owner/api/overview', { headers: { Authorization: 'Bearer abc.def' } }), ctx.env);
    expect(res.status).toBe(401);
  });

  it('weak passwords are refused when set from the till', async () => {
    const ctx = await till();
    expect((await post(worker, ctx.env, 'cloud/owner-credentials', { product: 'india-restaurant', lease: ctx.lease, email: 'o@x.in', password: 'short' })).status).toBe(400);
  });

  it('serves the dashboard page', async () => {
    const ctx = await till();
    const page = await get(worker, ctx.env, 'owner');
    expect(page.status).toBe(200);
    expect(page.body).toContain('ViperCore owner dashboard');
  });
});

describe('resilience', () => {
  it('owner login and public pages still work when another edition database is missing its tables', async () => {
    const ctx = await till();
    const s = await sync(ctx, { orders: [order(1, 100)] });
    await post(worker, ctx.env, 'cloud/owner-credentials', { product: 'india-restaurant', lease: ctx.lease, outlet, email: 'o@example.in', password: 'longenough' });
    ctx.restaurant.exec('DROP TABLE cloud_outlets');
    expect((await post(worker, ctx.env, 'owner/login', { email: 'o@example.in', password: 'longenough' })).status).toBe(200);
    expect((await get(worker, ctx.env, `m/${s.body.slug}`)).status).toBe(200);
  });
});
