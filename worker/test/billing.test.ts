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

  it('hidden Rs 5 test plan: needs the code, charges once with no trial, and issues a monthly key', async () => {
    const ctx = billingEnv();
    Object.assign(ctx.env as Record<string, unknown>, {
      BILLING_TEST_CODE: 'open-sesame',
      RAZORPAY_PLANS: JSON.stringify({ 'india-restaurant': { ...PLANS['india-restaurant'], test: 'plan_T' } }),
    });
    // No code, a wrong code, or no code configured: looks like an unknown plan.
    expect((await post(worker, ctx.env, 'billing/start', { ...signup, plan: 'test' })).status).toBe(400);
    expect((await post(worker, ctx.env, 'billing/start', { ...signup, plan: 'test', testCode: 'guess' })).status).toBe(400);
    expect(calls.length).toBe(0);

    const start = await post(worker, ctx.env, 'billing/start', { ...signup, plan: 'test', testCode: 'open-sesame' });
    expect(start.status).toBe(200);
    expect(start.body.trialDays).toBe(0);
    expect(calls[0].body).toMatchObject({ plan_id: 'plan_T', total_count: 1 });
    expect(calls[0].body.start_at).toBeUndefined();

    const subId = start.body.subscriptionId;
    const keys = await post(worker, ctx.env, 'billing/confirm', {
      product: 'india-restaurant', razorpay_payment_id: 'pay_t', razorpay_subscription_id: subId, razorpay_signature: checkoutSig('pay_t', subId),
    });
    expect(keys.status).toBe(200);
    const key = ctx.indiaRestaurant.prepare('SELECT plan_name FROM activation_keys WHERE key_code = ?').get(keys.body.activationKey) as any;
    expect(key.plan_name).toBe('monthly');
  });

  it('the test plan does not exist when no code is configured', async () => {
    const ctx = billingEnv();
    expect((await post(worker, ctx.env, 'billing/start', { ...signup, plan: 'test', testCode: '' })).status).toBe(400);
    expect((await post(worker, ctx.env, 'billing/start', { ...signup, plan: 'test', testCode: 'undefined' })).status).toBe(400);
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
