import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createHmac, generateKeyPairSync } from 'node:crypto';
import worker from '../src/index';
import { TRIAL_DAYS } from '../src/billing';
import { makeEnv, post, tenantPayload, seedRelease } from './harness.mjs';

const KEY_SECRET = 'rzp_test_secret';
const WEBHOOK_SECRET = 'whsec_test';
const PLANS = { 'india-restaurant': { monthly: 'plan_M', yearly: 'plan_Y' } };

let calls: Array<{ url: string; body: any; auth: string }>;
let nextSubId = 1;

function billingEnv() {
  const ctx = makeEnv();
  const signing = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64');
  Object.assign(ctx.env as Record<string, unknown>, {
    RAZORPAY_KEY_ID: 'rzp_test_key',
    RAZORPAY_KEY_SECRET: KEY_SECRET,
    RAZORPAY_WEBHOOK_SECRET: WEBHOOK_SECRET,
    RAZORPAY_PLANS: JSON.stringify(PLANS),
    LICENSE_SIGNING_KEY: signing,
  });
  return ctx;
}

beforeEach(() => {
  calls = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: any) => {
    const body = init?.body ? JSON.parse(init.body) : undefined;
    calls.push({ url, body, auth: init?.headers?.Authorization });
    const id = `sub_${nextSubId++}`;
    return new Response(JSON.stringify({ id, status: 'created', short_url: `https://rzp.io/i/${id}` }), { status: 200 });
  }));
});
afterEach(() => vi.unstubAllGlobals());

const signup = { product: 'india-restaurant', plan: 'monthly', name: 'Asha', businessName: 'Chai Point', email: 'asha@example.in', phone: '+91 98765 43210' };
const checkoutSig = (paymentId: string, subId: string) => createHmac('sha256', KEY_SECRET).update(`${paymentId}|${subId}`).digest('hex');

async function webhook(env: any, event: string, sub: Record<string, unknown>, eventId = `evt_${Math.random()}`) {
  const raw = JSON.stringify({ event, payload: { subscription: { entity: { notes: { product: 'india-restaurant' }, ...sub } } } });
  const res = await worker.fetch(new Request('https://worker.test/billing/razorpay-webhook', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Razorpay-Signature': createHmac('sha256', WEBHOOK_SECRET).update(raw).digest('hex'), 'X-Razorpay-Event-Id': eventId },
    body: raw,
  }), env);
  return { status: res.status, body: await res.json() as any };
}

/** Full self-serve signup: start -> pay -> keys -> activate the till. */
async function signupAndActivate(ctx: ReturnType<typeof billingEnv>) {
  const start = await post(worker, ctx.env, 'billing/start', signup);
  const subId = start.body.subscriptionId;
  const keys = await post(worker, ctx.env, 'billing/confirm', {
    product: 'india-restaurant', razorpay_payment_id: 'pay_1', razorpay_subscription_id: subId, razorpay_signature: checkoutSig('pay_1', subId),
  });
  const act = await post(worker, ctx.env, 'initialize-tenant', tenantPayload('india-restaurant', keys.body.activationKey));
  expect(act.status).toBe(200);
  const tenant = ctx.indiaRestaurant.prepare("SELECT id FROM tenants WHERE tenant_id = 'tenant-india-restaurant-1'").get() as { id: number };
  return { subId, keys: keys.body, tenantRowId: tenant.id };
}

describe('POST /billing/start', () => {
  it('creates a Razorpay subscription with a 7-day trial for a new customer', async () => {
    const ctx = billingEnv();
    const { status, body } = await post(worker, ctx.env, 'billing/start', signup);
    expect(status).toBe(200);
    expect(body).toMatchObject({ success: true, keyId: 'rzp_test_key', trialDays: TRIAL_DAYS });
    expect(calls[0].url).toBe('https://api.razorpay.com/v1/subscriptions');
    expect(calls[0].auth).toBe(`Basic ${btoa('rzp_test_key:' + KEY_SECRET)}`);
    expect(calls[0].body).toMatchObject({ plan_id: 'plan_M', quantity: 1, notes: { product: 'india-restaurant', plan: 'monthly' } });
    const trialDays = (calls[0].body.start_at - Date.now() / 1000) / 86400;
    expect(trialDays).toBeGreaterThan(TRIAL_DAYS - 0.01);
    const row = ctx.indiaRestaurant.prepare('SELECT plan, email, tenant_id FROM billing_accounts').get() as any;
    expect(row).toMatchObject({ plan: 'monthly', email: 'asha@example.in', tenant_id: null });
  });

  it('7-day plan: one payment of Rs 5 through an order, keys for 7 days, emailed, and only once per customer', async () => {
    const ctx = billingEnv();
    const sent: any[] = [];
    Object.assign(ctx.env as Record<string, unknown>, {
      OWNER_EMAIL: 'owner@example.in',
      EMAIL: { send: async (m: any) => { sent.push(m); return { messageId: 'm' }; } },
    });

    const start = await post(worker, ctx.env, 'billing/start', { ...signup, plan: 'week' });
    expect(start.status).toBe(200);
    expect(start.body).toMatchObject({ success: true, oneTime: true, amount: 500, currency: 'INR', days: 7, trialDays: 0, keyId: 'rzp_test_key' });
    expect(start.body.subscriptionId).toBeUndefined();
    expect(calls[0].url).toBe('https://api.razorpay.com/v1/orders');
    expect(calls[0].body).toMatchObject({ amount: 500, currency: 'INR', notes: { product: 'india-restaurant', plan: 'week' } });

    const orderId = start.body.orderId;
    const orderSig = (oid: string, pid: string) => createHmac('sha256', KEY_SECRET).update(`${oid}|${pid}`).digest('hex');
    const confirm = (sig: string, extra: Record<string, unknown> = {}) => post(worker, ctx.env, 'billing/confirm', {
      product: 'india-restaurant', razorpay_payment_id: 'pay_w', razorpay_order_id: orderId, razorpay_signature: sig, ...extra,
    });

    // A forged signature, and the subscription-style signature, are both refused.
    expect((await confirm('00'.repeat(32))).status).toBe(403);
    expect((await confirm(checkoutSig('pay_w', orderId))).status).toBe(403);
    expect(ctx.indiaRestaurant.prepare('SELECT COUNT(*) AS n FROM activation_keys').get()).toEqual({ n: 0 });

    const keys = await confirm(orderSig(orderId, 'pay_w'));
    expect(keys.status).toBe(200);
    expect(keys.body).toMatchObject({ success: true, plan: 'week', days: 7, trialDays: 0 });
    const key = ctx.indiaRestaurant.prepare('SELECT plan_name, period_days, max_devices FROM activation_keys WHERE key_code = ?').get(keys.body.activationKey) as any;
    expect(key).toEqual({ plan_name: 'week', period_days: 7, max_devices: 1 });
    expect(ctx.indiaRestaurant.prepare('SELECT plan, plan_code, status FROM billing_accounts').get()).toEqual({ plan: 'monthly', plan_code: 'week', status: 'paid' });

    // Emailed: the buyer gets the keys, the owner gets a copy.
    expect(sent.map((m) => m.to)).toEqual(['asha@example.in', 'owner@example.in']);
    expect(sent[0].from).toEqual({ email: 'onboarding@vipercore.in', name: 'ViperCore POS Onboarding' });
    expect(sent[0].replyTo).toBe('support@vipercore.in');
    expect(sent[0].text).toContain(keys.body.activationKey);
    expect(sent[0].text).toContain(keys.body.downloadKey);
    expect(sent[0].text).toContain('7-day plan');
    expect(sent[1].text).toContain('Chai Point');

    // Reloading the page returns the same keys and sends nothing more.
    const again = await confirm(orderSig(orderId, 'pay_w'));
    expect(again.body.activationKey).toBe(keys.body.activationKey);
    expect(sent).toHaveLength(2);

    // The till it activates is licensed for 7 days.
    const act = await post(worker, ctx.env, 'initialize-tenant', tenantPayload('india-restaurant', keys.body.activationKey));
    expect(act.status).toBe(200);
    const sub = ctx.indiaRestaurant.prepare("SELECT plan_name, status, CAST(round(julianday(expires_at) - julianday('now')) AS INTEGER) AS days FROM tenant_subscriptions").get() as any;
    expect(sub).toEqual({ plan_name: 'week', status: 'active', days: 7 });

    // Once per customer: the same email, or the same phone written differently.
    const sameEmail = await post(worker, ctx.env, 'billing/start', { ...signup, plan: 'week', phone: '+91 90000 00000' });
    expect(sameEmail.status).toBe(400);
    expect(sameEmail.body.message).toMatch(/already used the 7-day plan/);
    const samePhone = await post(worker, ctx.env, 'billing/start', { ...signup, plan: 'week', email: 'other@example.in', phone: '098765-43210' });
    expect(samePhone.status).toBe(400);
    // Monthly is still open to them.
    expect((await post(worker, ctx.env, 'billing/start', signup)).status).toBe(200);
  });

  it('7-day plan: an unpaid attempt does not use up the offer, and an existing till cannot buy it', async () => {
    const ctx = billingEnv();
    expect((await post(worker, ctx.env, 'billing/start', { ...signup, plan: 'week' })).status).toBe(200);
    // Never paid: they can start again.
    expect((await post(worker, ctx.env, 'billing/start', { ...signup, plan: 'week' })).status).toBe(200);

    const { tenantRowId } = await signupAndActivate(ctx);
    expect(tenantRowId).toBeGreaterThan(0);
    const renew = await post(worker, ctx.env, 'billing/start', { product: 'india-restaurant', plan: 'week', tenantId: 'tenant-india-restaurant-1' });
    expect(renew.status).toBe(400);
    expect(renew.body.message).toMatch(/new customers/);
  });

  it('7-day plan: the order.paid webhook issues and emails the keys when the page never confirmed', async () => {
    const ctx = billingEnv();
    const sent: any[] = [];
    Object.assign(ctx.env as Record<string, unknown>, { EMAIL: { send: async (m: any) => { sent.push(m); return { messageId: 'm' }; } } });
    const start = await post(worker, ctx.env, 'billing/start', { ...signup, plan: 'week' });
    const orderId = start.body.orderId;
    const hook = async (order: Record<string, unknown>, eventId: string) => {
      const raw = JSON.stringify({ event: 'order.paid', payload: { order: { entity: { notes: { product: 'india-restaurant', plan: 'week' }, ...order } } } });
      const res = await worker.fetch(new Request('https://worker.test/billing/razorpay-webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Razorpay-Signature': createHmac('sha256', WEBHOOK_SECRET).update(raw).digest('hex'), 'X-Razorpay-Event-Id': eventId },
        body: raw,
      }), ctx.env);
      return await res.json() as any;
    };
    expect(await hook({ id: orderId, amount_paid: 100 }, 'evt_short')).toMatchObject({ ignored: 'not fully paid' });
    expect(await hook({ id: 'order_unknown', amount_paid: 500 }, 'evt_x')).toMatchObject({ ignored: 'unknown order' });
    expect(await hook({ id: orderId, amount_paid: 500 }, 'evt_paid')).toMatchObject({ keysIssued: true });
    expect(await hook({ id: orderId, amount_paid: 500 }, 'evt_paid')).toMatchObject({ duplicate: true });
    expect(ctx.indiaRestaurant.prepare('SELECT COUNT(*) AS n FROM activation_keys').get()).toEqual({ n: 1 });
    expect(sent.map((m) => m.to)).toEqual(['asha@example.in']);

    // The buyer comes back to the page later: same keys, no second email.
    const orderSig = createHmac('sha256', KEY_SECRET).update(`${orderId}|pay_late`).digest('hex');
    const late = await post(worker, ctx.env, 'billing/confirm', { product: 'india-restaurant', razorpay_payment_id: 'pay_late', razorpay_order_id: orderId, razorpay_signature: orderSig });
    expect(late.body.activationKey).toBeTruthy();
    expect(sent).toHaveLength(1);
  });

  it('the old hidden test plan is gone', async () => {
    const ctx = billingEnv();
    expect((await post(worker, ctx.env, 'billing/start', { ...signup, plan: 'test', testCode: 'open-sesame' })).status).toBe(400);
  });

  it('uses the yearly plan id', async () => {
    const ctx = billingEnv();
    await post(worker, ctx.env, 'billing/start', { ...signup, plan: 'yearly' });
    expect(calls[0].body.plan_id).toBe('plan_Y');
  });

  it('validates the signup form', async () => {
    const ctx = billingEnv();
    expect((await post(worker, ctx.env, 'billing/start', { ...signup, email: 'nope' })).status).toBe(400);
    expect((await post(worker, ctx.env, 'billing/start', { ...signup, plan: 'weekly' })).status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  it('answers 503 until Razorpay is configured', async () => {
    const ctx = makeEnv();
    expect((await post(worker, ctx.env, 'billing/start', signup)).status).toBe(503);
  });

  it('a registered till renews without a trial and is linked to its tenant', async () => {
    const ctx = billingEnv();
    const { tenantRowId } = await signupAndActivate(ctx);
    calls = [];
    const res = await post(worker, ctx.env, 'billing/start', { product: 'india-restaurant', plan: 'yearly', tenantId: 'tenant-india-restaurant-1' });
    expect(res.body.trialDays).toBe(0);
    expect(calls[0].body.start_at).toBeUndefined();
    const row = ctx.indiaRestaurant.prepare('SELECT tenant_id FROM billing_accounts WHERE razorpay_subscription_id = ?').get(res.body.subscriptionId) as any;
    expect(row.tenant_id).toBe(tenantRowId);
  });
});

describe('POST /billing/confirm', () => {
  it('rejects a forged checkout signature', async () => {
    const ctx = billingEnv();
    const start = await post(worker, ctx.env, 'billing/start', signup);
    const res = await post(worker, ctx.env, 'billing/confirm', {
      product: 'india-restaurant', razorpay_payment_id: 'pay_1', razorpay_subscription_id: start.body.subscriptionId, razorpay_signature: 'deadbeef',
    });
    expect(res.status).toBe(403);
    expect(ctx.indiaRestaurant.prepare('SELECT COUNT(*) AS n FROM activation_keys').get()).toEqual({ n: 0 });
  });

  it('issues an activation key (trial, monthly) and an India download key, once', async () => {
    const ctx = billingEnv();
    const start = await post(worker, ctx.env, 'billing/start', signup);
    const subId = start.body.subscriptionId;
    const payload = { product: 'india-restaurant', razorpay_payment_id: 'pay_1', razorpay_subscription_id: subId, razorpay_signature: checkoutSig('pay_1', subId) };
    const first = await post(worker, ctx.env, 'billing/confirm', payload);
    expect(first.status).toBe(200);
    expect(first.body.activationKey).toMatch(/^[A-Z0-9]{5}(-[A-Z0-9]{5}){4}$/);
    expect(first.body.downloadKey).toMatch(/^DL/);
    const key = ctx.indiaRestaurant.prepare('SELECT plan_name, period_days, max_devices FROM activation_keys').get();
    expect(key).toEqual({ plan_name: 'monthly', period_days: TRIAL_DAYS, max_devices: 1 });

    const again = await post(worker, ctx.env, 'billing/confirm', payload);
    expect(again.body.activationKey).toBe(first.body.activationKey);
    expect(ctx.indiaRestaurant.prepare('SELECT COUNT(*) AS n FROM activation_keys').get()).toEqual({ n: 1 });
  });

  it('the issued download key works on the India download page (was impossible before 0005)', async () => {
    const ctx = billingEnv();
    seedRelease(ctx.indiaRestaurant, { version: '1.0.0' });
    const start = await post(worker, ctx.env, 'billing/start', signup);
    const subId = start.body.subscriptionId;
    const keys = await post(worker, ctx.env, 'billing/confirm', { product: 'india-restaurant', razorpay_payment_id: 'p', razorpay_subscription_id: subId, razorpay_signature: checkoutSig('p', subId) });
    const dl = await post(worker, ctx.env, 'verify-download-key', { downloadKey: keys.body.downloadKey });
    expect(dl.status).toBe(200);
    expect(dl.body.product).toBe('india-restaurant');
  });
});

describe('activation of a key bought online', () => {
  it('starts the 7-day trial and links the Razorpay subscription to the tenant', async () => {
    const ctx = billingEnv();
    const { subId, tenantRowId } = await signupAndActivate(ctx);
    const acct = ctx.indiaRestaurant.prepare('SELECT tenant_id FROM billing_accounts WHERE razorpay_subscription_id = ?').get(subId) as any;
    expect(acct.tenant_id).toBe(tenantRowId);
    const sub = ctx.indiaRestaurant.prepare('SELECT plan_name, expires_at FROM tenant_subscriptions WHERE tenant_id = ?').get(tenantRowId) as any;
    expect(sub.plan_name).toBe('monthly');
    const days = (Date.parse(sub.expires_at.replace(' ', 'T') + 'Z') - Date.now()) / 86400000;
    expect(days).toBeGreaterThan(TRIAL_DAYS - 0.1);
    expect(days).toBeLessThan(TRIAL_DAYS + 0.1);
  });

  it('honours a charge that arrived before the till was activated', async () => {
    const ctx = billingEnv();
    const start = await post(worker, ctx.env, 'billing/start', signup);
    const subId = start.body.subscriptionId;
    const keys = await post(worker, ctx.env, 'billing/confirm', { product: 'india-restaurant', razorpay_payment_id: 'p', razorpay_subscription_id: subId, razorpay_signature: checkoutSig('p', subId) });
    const end = Math.floor(Date.now() / 1000) + 40 * 86400;
    await webhook(ctx.env, 'subscription.charged', { id: subId, status: 'active', current_end: end });
    await post(worker, ctx.env, 'initialize-tenant', tenantPayload('india-restaurant', keys.body.activationKey));
    const sub = ctx.indiaRestaurant.prepare('SELECT expires_at FROM tenant_subscriptions').get() as any;
    expect(Math.abs(Date.parse(sub.expires_at.replace(' ', 'T') + 'Z') / 1000 - end)).toBeLessThan(2);
  });
});

describe('POST /billing/razorpay-webhook', () => {
  it('rejects a bad signature', async () => {
    const ctx = billingEnv();
    const res = await worker.fetch(new Request('https://worker.test/billing/razorpay-webhook', {
      method: 'POST', headers: { 'X-Razorpay-Signature': 'bad' }, body: '{"event":"subscription.charged"}',
    }), ctx.env);
    expect(res.status).toBe(401);
  });

  it('a successful charge extends the tenant to the new period end and clears past_due', async () => {
    const ctx = billingEnv();
    const { subId, tenantRowId } = await signupAndActivate(ctx);
    ctx.indiaRestaurant.prepare("UPDATE tenant_subscriptions SET status = 'past_due' WHERE tenant_id = ?").run(tenantRowId);
    const end = Math.floor(Date.now() / 1000) + 37 * 86400;
    const res = await webhook(ctx.env, 'subscription.charged', { id: subId, status: 'active', current_end: end });
    expect(res.status).toBe(200);
    const sub = ctx.indiaRestaurant.prepare('SELECT status, expires_at FROM tenant_subscriptions WHERE tenant_id = ?').get(tenantRowId) as any;
    expect(sub.status).toBe('active');
    expect(Math.abs(Date.parse(sub.expires_at.replace(' ', 'T') + 'Z') / 1000 - end)).toBeLessThan(2);
  });

  it('a replayed event is applied once', async () => {
    const ctx = billingEnv();
    const { subId } = await signupAndActivate(ctx);
    const end = Math.floor(Date.now() / 1000) + 37 * 86400;
    await webhook(ctx.env, 'subscription.charged', { id: subId, status: 'active', current_end: end }, 'evt_same');
    const dup = await webhook(ctx.env, 'subscription.charged', { id: subId, status: 'active', current_end: end }, 'evt_same');
    expect(dup.body.duplicate).toBe(true);
  });

  it('a failing charge marks past_due; a halted mandate cancels but keeps the paid period', async () => {
    const ctx = billingEnv();
    const { subId, tenantRowId } = await signupAndActivate(ctx);
    const before = (ctx.indiaRestaurant.prepare('SELECT expires_at FROM tenant_subscriptions WHERE tenant_id = ?').get(tenantRowId) as any).expires_at;
    await webhook(ctx.env, 'subscription.pending', { id: subId, status: 'pending' });
    expect((ctx.indiaRestaurant.prepare('SELECT status FROM tenant_subscriptions').get() as any).status).toBe('past_due');
    await webhook(ctx.env, 'subscription.halted', { id: subId, status: 'halted' });
    const sub = ctx.indiaRestaurant.prepare('SELECT status, expires_at FROM tenant_subscriptions').get() as any;
    expect(sub).toEqual({ status: 'cancelled', expires_at: before });
  });

  it('the licence lease follows billing: halted + period over = read-only', async () => {
    const ctx = billingEnv();
    const { subId, tenantRowId } = await signupAndActivate(ctx);
    await webhook(ctx.env, 'subscription.halted', { id: subId, status: 'halted' });
    ctx.indiaRestaurant.prepare("UPDATE tenant_subscriptions SET expires_at = datetime('now', '-10 days') WHERE tenant_id = ?").run(tenantRowId);
    const lease = await post(worker, ctx.env, 'license-lease', { product: 'india-restaurant', tenantId: 'tenant-india-restaurant-1', appInstanceId: 'device-1', machineFingerprint: 'a'.repeat(64) });
    expect(lease.body.state).toBe('expired');
  });

  it('ignores events for other products or unknown subscriptions', async () => {
    const ctx = billingEnv();
    const res = await webhook(ctx.env, 'subscription.charged', { id: 'sub_unknown', status: 'active', current_end: 1 });
    expect(res.body.ignored).toBe('unknown subscription');
  });
});
