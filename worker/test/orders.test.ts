import { describe, it, expect } from 'vitest';
import { generateKeyPairSync } from 'node:crypto';
import worker from '../src/index';
import { canMove, hit, LIMITS } from '../src/orders';
import { signGeneric } from '../src/orderProviders/generic';
import { getProvider } from '../src/orderProviders';
import { makeEnv, post, tenantPayload, get } from './harness.mjs';

const KEY = 'ABCDE-FGHIJ-KLMNO-PQRST-UVWXY';
const KEY_B = 'BBBBB-FGHIJ-KLMNO-PQRST-UVWXY';
const FP = 'a'.repeat(64);
const P = 'india-restaurant';

const outlet = { name: 'Chai Point Indiranagar', address: '12 CMH Road', phone: '+91 98765 43210', menuPublic: true, feedbackEnabled: false, orderingEnabled: true, priceNote: 'GST is added to the bill.' };
const MENU = [
  { id: 1, name: 'Masala Dosa', category: 'Mains', categoryOrder: 1, price: 90, veg: true, available: true, isOn: true, taxRate: 5 },
  { id: 2, name: 'Filter Coffee', category: 'Drinks', categoryOrder: 2, price: 40, veg: true, available: true, isOn: true, taxRate: 5 },
  { id: 3, name: 'Chicken 65', category: 'Starters', categoryOrder: 0, price: 180, veg: false, available: false, isOn: false, taxRate: 5 },
  { id: 4, name: 'Thali', category: 'Mains', categoryOrder: 1, price: 2600, veg: true, available: true, isOn: true, taxRate: 5 },
];

async function till() {
  const ctx = makeEnv();
  const pair = generateKeyPairSync('ed25519');
  (ctx.env as any).LICENSE_SIGNING_KEY = pair.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64');
  const db = ctx.indiaRestaurant;
  db.prepare("INSERT INTO activation_keys (key_code, status, plan_name, period_days, max_devices) VALUES (?, 'available', 'monthly', 30, 2)").run(KEY);
  await post(worker, ctx.env, 'initialize-tenant', tenantPayload(P, KEY, { machineFingerprint: FP }));
  const leaseFor = async (appInstanceId = 'device-1', fp = FP, tenantId = 'tenant-india-restaurant-1') =>
    (await post(worker, ctx.env, 'license-lease', { product: P, tenantId, appInstanceId, machineFingerprint: fp })).body.lease;
  const lease = await leaseFor();
  const call = (path: string, body: Record<string, unknown>, l = lease) => post(worker, ctx.env, path, { product: P, lease: l, outlet, ...body });
  const sync = await call('cloud/menu', { chunk: 0, items: MENU });
  const slug = sync.body.slug as string;
  const tables = await call('cloud/tables', { tables: [{ id: 1, label: 'T1' }, { id: 2, label: 'T2' }, { id: 3, label: 'T3' }, { id: 4, label: 'T4' }, { id: 5, label: 'T5' }, { id: 6, label: 'T6' }, { id: 7, label: 'T7' }] });
  const tokenOf = (id: number) => new URL(tables.body.tables.find((t: any) => t.id === id).url).searchParams.get('t')!;
  return { ...ctx, db, lease, leaseFor, call, slug, tables: tables.body.tables, tokenOf };
}

type Ctx = Awaited<ReturnType<typeof till>>;

let ipSeq = 0;
async function order(ctx: Ctx, body: Record<string, unknown> = {}, ip = `10.0.0.${++ipSeq}`) {
  const res = await worker.fetch(new Request(`https://worker.test/o/${ctx.slug}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': ip },
    body: JSON.stringify({ t: ctx.tokenOf(1), name: 'Asha', phone: '98765 43210', note: 'Less spicy', items: [{ id: 1, qty: 2 }, { id: 2, qty: 1 }], ...body }),
  }), ctx.env);
  return { status: res.status, body: await res.json() as any };
}

const poll = (ctx: Ctx, body: Record<string, unknown> = {}, lease = ctx.lease) => post(worker, ctx.env, 'cloud/orders/poll', { product: P, lease, ...body });

async function guestStatus(ctx: Ctx, statusUrl: string) {
  const u = new URL(statusUrl);
  return get(worker, ctx.env, `${u.pathname.slice(1)}/status${u.search}`);
}

describe('status transitions', () => {
  it.each([
    ['pending', 'accepted', true], ['pending', 'rejected', true], ['pending', 'cancelled', true], ['pending', 'ready', true], ['pending', 'preparing', true], ['pending', 'completed', true],
    ['accepted', 'preparing', true], ['accepted', 'ready', true], ['preparing', 'accepted', false], ['ready', 'completed', true],
    ['accepted', 'rejected', false], ['accepted', 'cancelled', true], ['completed', 'cancelled', false], ['rejected', 'accepted', false],
    ['ready', 'ready', true], ['pending', 'bogus', false],
  ])('%s -> %s is %s', (from, to, ok) => {
    expect(canMove(from, to)).toBe(ok);
  });
});

describe('table QR codes', () => {
  it('issues one stable token per table, keeps it on relabel, drops removed tables, rotates on request', async () => {
    const ctx = await till();
    expect(ctx.tables).toHaveLength(7);
    expect(ctx.tables[0].url).toMatch(new RegExp(`^https://worker.test/m/${ctx.slug}\\?t=[A-Za-z0-9_-]{10,}$`));
    const again = await ctx.call('cloud/tables', { tables: [{ id: 1, label: 'Window 1' }] });
    expect(again.body.tables).toEqual([{ id: 1, label: 'Window 1', url: ctx.tables[0].url }]);
    expect(ctx.db.prepare('SELECT COUNT(*) AS n FROM cloud_tables').get()).toEqual({ n: 1 });
    const rotated = await ctx.call('cloud/tables', { tables: [{ id: 1, label: 'Window 1' }], rotate: true });
    expect(rotated.body.tables[0].url).not.toBe(ctx.tables[0].url);
  });

  it('the menu opens in ordering mode only with a valid token on an outlet that takes orders', async () => {
    const ctx = await till();
    const page = await get(worker, ctx.env, `m/${ctx.slug}?t=${ctx.tokenOf(2)}`);
    expect(page.status).toBe(200);
    expect(page.body).toContain('Review order');
    expect(page.body).toContain('<strong>T2</strong>');
    expect(page.body).toContain('data-id="1"');
    expect(page.body).not.toContain('data-id="3"'); // sold out: no Add control
    const bad = await get(worker, ctx.env, `m/${ctx.slug}?t=nope`);
    expect(bad.body).toContain('Ordering from the table is not available');
    expect(bad.body).not.toContain('Review order');
    await ctx.call('cloud/sync', { outlet: { ...outlet, orderingEnabled: false }, orders: [] });
    const off = await get(worker, ctx.env, `m/${ctx.slug}?t=${ctx.tokenOf(2)}`);
    expect(off.body).not.toContain('Review order');
    expect((await get(worker, ctx.env, `m/${ctx.slug}`)).body).not.toContain('Ordering from the table');
  });
});

describe('guest orders', () => {
  it('prices the order from the synced menu, not from the phone, and shows live status', async () => {
    const ctx = await till();
    const r = await order(ctx, { items: [{ id: 1, qty: 2, price: 1 }, { id: 2, qty: 1 }, { id: 1, qty: 1 }] });
    expect(r.status).toBe(200);
    expect(r.body.statusUrl).toMatch(/\/o\/.+\/o_.+\?k=/);
    const row = ctx.db.prepare('SELECT status, total, items, table_id, table_label, source, kind FROM online_orders').get() as any;
    expect(row).toMatchObject({ status: 'pending', total: 310, table_id: 1, table_label: 'T1', source: 'qr', kind: 'dine-in' });
    expect(JSON.parse(row.items)).toEqual([{ itemId: 1, name: 'Masala Dosa', qty: 3, price: 90 }, { itemId: 2, name: 'Filter Coffee', qty: 1, price: 40 }]);
    const st = await guestStatus(ctx, r.body.statusUrl);
    expect(st.body).toMatchObject({ success: true, status: 'pending', label: 'Sent to the restaurant', stale: false });
    const u = new URL(r.body.statusUrl);
    const page = await get(worker, ctx.env, `${u.pathname.slice(1)}${u.search}`);
    expect(page.status).toBe(200);
    expect(page.body).toContain('Masala Dosa');
    expect((await get(worker, ctx.env, `${u.pathname.slice(1)}/status?k=wrong`)).status).toBe(404);
  });

  it('refuses bad input', async () => {
    const ctx = await till();
    expect((await order(ctx, { t: 'forged' })).status).toBe(403);
    expect((await order(ctx, { name: '' })).status).toBe(400);
    expect((await order(ctx, { phone: '123' })).status).toBe(400);
    expect((await order(ctx, { items: [] })).status).toBe(400);
    expect((await order(ctx, { items: [{ id: 3, qty: 1 }] })).body.message).toMatch(/sold out/);
    expect((await order(ctx, { items: [{ id: 99, qty: 1 }] })).status).toBe(409);
    expect((await order(ctx, { items: [{ id: 2, qty: LIMITS.maxQtyPerLine + 1 }] })).status).toBe(400);
    expect((await order(ctx, { items: [{ id: 4, qty: 4 }] })).body.message).toMatch(/large order/); // ₹10,400 > max amount
    expect(ctx.db.prepare('SELECT COUNT(*) AS n FROM online_orders').get()).toEqual({ n: 0 });
  });

  it('is closed when the outlet has ordering off', async () => {
    const ctx = await till();
    await ctx.call('cloud/sync', { outlet: { ...outlet, orderingEnabled: false }, orders: [] });
    expect((await order(ctx)).status).toBe(404);
  });

  it('rate-limits a table with too many open orders and a phone that keeps ordering', async () => {
    const ctx = await till();
    for (let i = 0; i < LIMITS.openPerTable; i++) expect((await order(ctx, {}, `9.9.9.${i}`)).status).toBe(200);
    expect((await order(ctx, {}, '9.9.9.200')).status).toBe(429);

    const ip = '5.5.5.5';
    for (let table = 2; table < 2 + LIMITS.ipPer10Min; table++) {
      expect((await order(ctx, { t: ctx.tokenOf(table) }, ip)).status).toBe(200);
    }
    const blocked = await order(ctx, { t: ctx.tokenOf(7) }, ip);
    expect(blocked.status).toBe(429);
    expect((await order(ctx, { t: ctx.tokenOf(7) }, '6.6.6.6')).status).toBe(200);
  });

  it('fixed-window counter resets in the next window', async () => {
    const ctx = await till();
    const db = (ctx.env as any).DB_INDIA_RESTAURANT;
    const t0 = 1_800_000_000_000;
    expect(await hit(db, 'k', 2, 60, t0)).toBe(true);
    expect(await hit(db, 'k', 2, 60, t0 + 1000)).toBe(true);
    expect(await hit(db, 'k', 2, 60, t0 + 2000)).toBe(false);
    expect(await hit(db, 'k', 2, 60, t0 + 61_000)).toBe(true);
  });
});

describe('add-ons', () => {
  const WITH_ADDONS = [
    { id: 10, name: 'Margherita', category: 'Pizza', categoryOrder: 1, price: 250, veg: true, available: true, isOn: true, taxRate: 5,
      options: [{ name: 'Toppings', min: 0, max: 2, ids: [20, 21, 22] }, { name: 'Crust', min: 1, max: 1, ids: [23, 24] }] },
    { id: 11, name: 'Garlic Bread', category: 'Sides', categoryOrder: 2, price: 120, veg: true, available: true, isOn: true, taxRate: 5 },
    { id: 20, name: 'Olives', category: 'Add-ons', categoryOrder: 9, price: 30, veg: true, available: true, isOn: true, taxRate: 5, addon: true },
    { id: 21, name: 'Jalapeno', category: 'Add-ons', categoryOrder: 9, price: 30, veg: true, available: true, isOn: true, taxRate: 5, addon: true },
    { id: 22, name: 'Extra cheese', category: 'Add-ons', categoryOrder: 9, price: 40, veg: true, available: false, isOn: true, taxRate: 5, addon: true },
    { id: 23, name: 'Thin crust', category: 'Add-ons', categoryOrder: 9, price: 0, veg: true, available: true, isOn: true, taxRate: 5, addon: true },
    { id: 24, name: 'Cheese burst', category: 'Add-ons', categoryOrder: 9, price: 60, veg: true, available: true, isOn: true, taxRate: 5, addon: true },
  ];
  const setup = async () => {
    const ctx = await till();
    await ctx.call('cloud/menu', { chunk: 0, items: WITH_ADDONS });
    return ctx;
  };

  it('lists add-ons under their item, never as rows of their own', async () => {
    const ctx = await setup();
    const plain = (await get(worker, ctx.env, `m/${ctx.slug}`)).body as string;
    expect(plain).toContain('Toppings: Olives +₹30.00, Jalapeno +₹30.00');
    expect(plain).toContain('Crust: Thin crust, Cheese burst +₹60.00');
    expect(plain).not.toContain('Extra cheese'); // not available right now
    expect(plain).not.toContain('<h2>Add-ons</h2>');
    const ordering = (await get(worker, ctx.env, `m/${ctx.slug}?t=${ctx.tokenOf(1)}`)).body as string;
    expect(ordering).toContain('data-id="10"');
    expect(ordering).toContain('data-opts=');
    expect(ordering).not.toContain('data-id="20"');
  });

  it('prices an item with its add-ons and merges the lines for the till', async () => {
    const ctx = await setup();
    const res = await order(ctx, { items: [{ id: 10, qty: 2, addons: [20, 24] }, { id: 10, qty: 1, addons: [23] }, { id: 11, qty: 1 }] });
    expect(res.body.success).toBe(true);
    const row = ctx.db.prepare('SELECT items, total FROM online_orders').get() as any;
    expect(JSON.parse(row.items)).toEqual([
      { itemId: 10, name: 'Margherita', qty: 3, price: 250 },
      { itemId: 20, name: '+ Olives', qty: 2, price: 30 },
      { itemId: 24, name: '+ Cheese burst', qty: 2, price: 60 },
      { itemId: 23, name: '+ Thin crust', qty: 1, price: 0 },
      { itemId: 11, name: 'Garlic Bread', qty: 1, price: 120 },
    ]);
    expect(row.total).toBe(3 * 250 + 2 * 30 + 2 * 60 + 120);
  });

  it('refuses add-ons that do not belong, are missing, or break the group rules', async () => {
    const ctx = await setup();
    const bad = async (items: unknown[]) => (await order(ctx, { items })).body.message as string;
    expect(await bad([{ id: 10, qty: 1 }])).toMatch(/Choose one from Crust for Margherita/);
    expect(await bad([{ id: 10, qty: 1, addons: [23, 24] }])).toMatch(/Choose only one from Crust/);
    expect(await bad([{ id: 10, qty: 1, addons: [23, 20, 21, 22] }])).toMatch(/Extra cheese is not available/);
    expect(await bad([{ id: 11, qty: 1, addons: [20] }])).toMatch(/no longer on the menu/); // not Garlic Bread's add-on
    expect(await bad([{ id: 20, qty: 1 }])).toMatch(/no longer on the menu/); // an add-on on its own
    expect(await bad([{ id: 10, qty: 1, addons: [23, 11] }])).toMatch(/no longer on the menu/); // an item passed as an add-on
    expect(ctx.db.prepare('SELECT COUNT(*) AS n FROM online_orders').get()).toEqual({ n: 0 });
  });

  it('an item whose required choice has nothing left is sold out, on the page and at the server', async () => {
    const ctx = await till();
    await ctx.call('cloud/menu', { chunk: 0, items: WITH_ADDONS.map((i) => (i.id === 23 || i.id === 24 ? { ...i, available: false } : i)) });
    const page = (await get(worker, ctx.env, `m/${ctx.slug}?t=${ctx.tokenOf(1)}`)).body as string;
    expect(page).not.toContain('data-id="10"');
    expect(page).toContain('data-id="11"');
    const res = await order(ctx, { items: [{ id: 10, qty: 1 }] });
    expect(res.body.message).toMatch(/Margherita is not available right now/);
  });

  it('a mistyped phone number does not use up the guest\'s allowance', async () => {
    const ctx = await setup();
    for (let i = 0; i < 8; i += 1) expect((await order(ctx, { phone: '123', items: [{ id: 11, qty: 1 }] }, '10.9.9.9')).body.message).toMatch(/10-digit/);
    expect((await order(ctx, { items: [{ id: 11, qty: 1 }] }, '10.9.9.9')).body.success).toBe(true);
  });

  it('a menu copied to another outlet leaves add-ons out', async () => {
    const ctx = await setup();
    const kept = ctx.db.prepare('SELECT COUNT(*) AS n FROM cloud_menu_items WHERE is_addon = 0').get() as any;
    const all = ctx.db.prepare('SELECT COUNT(*) AS n FROM cloud_menu_items').get() as any;
    expect([kept.n, all.n]).toEqual([2, 7]);
  });
});

describe('till poll', () => {
  it('hands each order to one till once, takes status changes back, and the guest sees them', async () => {
    const ctx = await till();
    const a = await order(ctx);
    const first = await poll(ctx);
    expect(first.status).toBe(200);
    expect(first.body.orders).toHaveLength(1);
    const o = first.body.orders[0];
    expect(o).toMatchObject({ id: a.body.id, source: 'qr', kind: 'dine-in', tableId: 1, tableLabel: 'T1', customerName: 'Asha', note: 'Less spicy', total: 220, status: 'pending' });
    expect(first.body.seq).toBe(o.seq);

    // The cursor stops a re-send; a second till of the outlet never gets it.
    expect((await poll(ctx, { since: first.body.seq })).body.orders).toEqual([]);
    const second = await ctx.leaseFor('device-2', 'b'.repeat(64));
    expect((await poll(ctx, {}, second)).body.orders).toEqual([]);
    expect((await poll(ctx, { updates: [{ id: o.id, status: 'accepted' }] }, second)).body.results[0]).toMatchObject({ ok: false });

    const acc = await poll(ctx, { since: first.body.seq, updates: [{ id: o.id, status: 'accepted' }] });
    expect(acc.body.results).toEqual([{ id: o.id, ok: true, status: 'accepted' }]);
    expect((await guestStatus(ctx, a.body.statusUrl)).body.status).toBe('accepted');
    // Retried update is harmless; going backwards is refused.
    expect((await poll(ctx, { updates: [{ id: o.id, status: 'accepted' }] })).body.results[0].ok).toBe(true);
    expect((await poll(ctx, { updates: [{ id: o.id, status: 'pending' }] })).body.results[0]).toMatchObject({ ok: false, status: 'accepted' });
    await poll(ctx, { updates: [{ id: o.id, status: 'ready' }] });
    expect((await guestStatus(ctx, a.body.statusUrl)).body.label).toBe('Ready');
  });

  it('a rejection carries its reason to the guest', async () => {
    const ctx = await till();
    const a = await order(ctx);
    await poll(ctx);
    await poll(ctx, { updates: [{ id: a.body.id, status: 'rejected', reason: 'Kitchen closed' }] });
    expect((await guestStatus(ctx, a.body.statusUrl)).body).toMatchObject({ status: 'rejected', reason: 'Kitchen closed' });
    expect((await poll(ctx, { updates: [{ id: a.body.id, status: 'accepted' }] })).body.results[0].ok).toBe(false);
  });

  it('does not hand over orders nobody picked up in time; the guest is told to ask staff', async () => {
    const ctx = await till();
    const a = await order(ctx);
    ctx.db.prepare("UPDATE online_orders SET created_at = datetime('now', '-3 hours')").run();
    expect((await poll(ctx)).body.orders).toEqual([]);
    expect((await guestStatus(ctx, a.body.statusUrl)).body.stale).toBe(true);
  });

  it('a till that does not take orders still polls for menu pushes without claiming', async () => {
    const ctx = await till();
    await order(ctx);
    expect((await poll(ctx, { receiveOrders: false })).body.orders).toEqual([]);
    expect(ctx.db.prepare('SELECT claimed_till FROM online_orders').get()).toEqual({ claimed_till: null });
  });

  it('refuses a missing lease', async () => {
    const ctx = await till();
    expect((await poll(ctx, {}, 'nope')).status).toBe(401);
  });
});

describe('delivery-app webhook', () => {
  const body = (id = 'A-1001', extra: Record<string, unknown> = {}) => JSON.stringify({
    event: 'order.created',
    order: { id, type: 'delivery', customer: { name: 'Ravi', phone: '+91 90000 00000' }, address: '4 MG Road', note: 'Ring twice', items: [{ id: 1, name: 'Masala Dosa', qty: 2, price: 95 }, { name: 'Unknown Thing', qty: 1, price: 10 }], total: 200, ...extra },
  });

  async function hook(ctx: Ctx, raw: string, secret: string, opts: { provider?: string; ts?: number; sig?: string } = {}) {
    const ts = opts.ts ?? Math.floor(Date.now() / 1000);
    const res = await worker.fetch(new Request(`https://worker.test/hooks/orders/${opts.provider || 'generic'}/${ctx.slug}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-ViperCore-Signature': opts.sig ?? await signGeneric(secret, raw, ts) },
      body: raw,
    }), ctx.env);
    return { status: res.status, body: await res.json() as any };
  }

  async function enable(ctx: Ctx) {
    const r = await ctx.call('cloud/hook-secret', { action: 'enable' });
    expect(r.body.enabled).toBe(true);
    expect(r.body.providers.map((p: any) => [p.id, p.ready])).toEqual([['generic', true], ['swiggy', false], ['zomato', false]]);
    expect(r.body.providers[0].url).toBe(`https://worker.test/hooks/orders/generic/${ctx.slug}`);
    return r.body.secret as string;
  }

  it('stores a signed order once, normalised, and hands it to the till', async () => {
    const ctx = await till();
    const secret = await enable(ctx);
    expect((await ctx.call('cloud/hook-secret', { action: 'enable' })).body.secret).toBe(secret); // enable keeps the secret
    const r = await hook(ctx, body(), secret);
    expect(r.status).toBe(200);
    const dup = await hook(ctx, body(), secret);
    expect(dup.body).toMatchObject({ success: true, id: r.body.id, duplicate: true });
    const p = await poll(ctx);
    expect(p.body.orders).toHaveLength(1);
    expect(p.body.orders[0]).toMatchObject({
      source: 'generic', externalId: 'A-1001', kind: 'delivery', customerName: 'Ravi', address: '4 MG Road', total: 200, status: 'pending',
      items: [{ itemId: 1, ref: null, name: 'Masala Dosa', qty: 2, price: 95, note: null }, { itemId: null, ref: null, name: 'Unknown Thing', qty: 1, price: 10, note: null }],
    });
  });

  it('rejects bad or stale signatures, unknown providers, stubs and outlets with the inbox off', async () => {
    const ctx = await till();
    expect((await hook(ctx, body(), 'whatever')).status).toBe(404); // inbox off: no secret yet
    const secret = await enable(ctx);
    expect((await hook(ctx, body(), 'wrong-secret')).status).toBe(401);
    expect((await hook(ctx, body(), secret, { sig: 'garbage' })).status).toBe(401);
    expect((await hook(ctx, body(), secret, { ts: Math.floor(Date.now() / 1000) - 600 })).status).toBe(401);
    expect((await hook(ctx, body(), secret, { provider: 'ubereats' })).status).toBe(404);
    expect((await hook(ctx, body(), secret, { provider: 'swiggy' })).status).toBe(501);
    expect((await hook(ctx, body(), secret, { provider: 'zomato' })).status).toBe(501);
    expect((await hook(ctx, '{"event":"order.created","order":{"id":"x","type":"delivery","items":[]}}', secret)).status).toBe(400);
    expect((await hook(ctx, 'not json', secret)).status).toBe(400);
    const rotated = (await ctx.call('cloud/hook-secret', { action: 'rotate' })).body.secret;
    expect(rotated).not.toBe(secret);
    expect((await hook(ctx, body(), secret)).status).toBe(401);
    await ctx.call('cloud/hook-secret', { action: 'disable' });
    expect((await hook(ctx, body(), rotated)).status).toBe(404);
    expect(ctx.db.prepare('SELECT COUNT(*) AS n FROM online_orders').get()).toEqual({ n: 0 });
  });

  it('a provider cancellation reaches the till even after acceptance', async () => {
    const ctx = await till();
    const secret = await enable(ctx);
    const r = await hook(ctx, body('C-1'), secret);
    const first = await poll(ctx);
    await poll(ctx, { since: first.body.seq, updates: [{ id: r.body.id, status: 'accepted' }] });
    const c = await hook(ctx, JSON.stringify({ event: 'order.cancelled', order: { id: 'C-1' }, reason: 'Rider unavailable' }), secret);
    expect(c.body.cancelled).toBe(true);
    const after = await poll(ctx, { since: first.body.seq });
    expect(after.body.orders).toHaveLength(1);
    expect(after.body.orders[0]).toMatchObject({ id: r.body.id, status: 'cancelled', reason: 'Rider unavailable' });
    expect((await hook(ctx, JSON.stringify({ event: 'order.cancelled', order: { id: 'C-1' } }), secret)).body.cancelled).toBe(false);
  });

  it('the generic adapter parses and verifies on its own', async () => {
    const g = getProvider('generic')!;
    const raw = body();
    const ts = 1_800_000_000;
    const headers = new Headers({ 'X-ViperCore-Signature': await signGeneric('s3cret', raw, ts) });
    expect(await g.verify({ headers, rawBody: raw, secret: 's3cret', nowMs: ts * 1000 + 1000 })).toBe(true);
    expect(await g.verify({ headers, rawBody: raw + ' ', secret: 's3cret', nowMs: ts * 1000 })).toBe(false);
    expect(g.parse(raw)).toMatchObject({ type: 'order', order: { externalId: 'A-1001', total: 200 } });
    expect(g.parse(body('B', { total: undefined }))).toMatchObject({ order: { total: 200 } }); // computed when absent
  });
});

describe('central menu for chains', () => {
  async function chain() {
    const ctx = await till();
    ctx.db.prepare("INSERT INTO activation_keys (key_code, status, plan_name, period_days, max_devices) VALUES (?, 'available', 'monthly', 30, 1)").run(KEY_B);
    await post(worker, ctx.env, 'initialize-tenant', tenantPayload(P, KEY_B, { tenantId: 'tenant-b', appInstanceId: 'device-b', machineFingerprint: 'c'.repeat(64), contactEmail: 'b@example.com' }));
    const leaseB = await ctx.leaseFor('device-b', 'c'.repeat(64), 'tenant-b');
    expect(leaseB).toBeTruthy();
    const creds = { email: 'owner@example.in', password: 'longenough' };
    await ctx.call('cloud/owner-credentials', creds);
    await ctx.call('cloud/owner-credentials', { ...creds, outlet: { ...outlet, name: 'Chai Point Koramangala' } }, leaseB);
    const token = (await post(worker, ctx.env, 'owner/login', creds)).body.token as string;
    const overview = await worker.fetch(new Request('https://worker.test/owner/api/overview?days=1', { headers: { Authorization: `Bearer ${token}` } }), ctx.env);
    const outlets = ((await overview.json()) as any).outlets;
    const refOf = (name: string) => outlets.find((o: any) => o.outlet.name === name).ref;
    const push = async (payload: Record<string, unknown>, auth = token) => {
      const res = await worker.fetch(new Request('https://worker.test/owner/api/menu-push', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${auth}` }, body: JSON.stringify(payload),
      }), ctx.env);
      return { status: res.status, body: await res.json() as any };
    };
    return { ...ctx, leaseB, push, a: refOf('Chai Point Indiranagar'), b: refOf('Chai Point Koramangala') };
  }

  it('snapshots one outlet and offers it to the other till until staff decide', async () => {
    const ctx = await chain();
    const r = await ctx.push({ from: ctx.a, to: [ctx.b, ctx.a] });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ success: true, items: 4, results: [{ ref: ctx.b, sent: true }] });

    const p1 = await poll(ctx, {}, ctx.leaseB);
    expect(p1.body.menuPush).toMatchObject({ id: r.body.snapshotId, fromName: 'Chai Point Indiranagar' });
    expect(p1.body.menuPush.items).toContainEqual({ name: 'Chicken 65', category: 'Starters', categoryOrder: 0, price: 180, veg: false, isOn: false, taxRate: 5 });
    // Known push: metadata only, the items travel once.
    const p2 = await poll(ctx, { knownMenuPush: r.body.snapshotId }, ctx.leaseB);
    expect(p2.body.menuPush.items).toBeUndefined();
    // The source outlet is not a target.
    expect((await poll(ctx)).body.menuPush).toBeNull();

    // A newer push supersedes the old one; deciding clears it.
    const r2 = await ctx.push({ from: ctx.a, to: [ctx.b] });
    expect((await poll(ctx, { knownMenuPush: r.body.snapshotId }, ctx.leaseB)).body.menuPush.id).toBe(r2.body.snapshotId);
    await poll(ctx, { menuPushDecisions: [{ id: r2.body.snapshotId, status: 'declined' }] }, ctx.leaseB);
    expect((await poll(ctx, {}, ctx.leaseB)).body.menuPush).toBeNull();
    expect(ctx.db.prepare('SELECT status FROM menu_pushes ORDER BY snapshot_id').all()).toEqual([{ status: 'superseded' }, { status: 'declined' }]);
  });

  it('refuses an empty target list, a source with no menu, and a bad session', async () => {
    const ctx = await chain();
    expect((await ctx.push({ from: ctx.a, to: [] })).status).toBe(400);
    expect((await ctx.push({ from: ctx.b, to: [ctx.a] })).status).toBe(409); // outlet b never synced a menu
    expect((await ctx.push({ from: ctx.a, to: [ctx.b] }, 'abc.def')).status).toBe(401);
  });
});
