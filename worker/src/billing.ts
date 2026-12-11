/**
 * Razorpay billing (subscriptions with UPI Autopay / card mandates).
 *
 *   POST /billing/start    {product, plan, name, businessName, email, phone, tenantId?}
 *        Creates a Razorpay subscription. New customers get a 7-day free trial
 *        (first charge at start_at); an existing till (tenantId) renews now.
 *        Returns what the browser needs to open Razorpay Checkout.
 *   POST /billing/confirm  {product, razorpay_payment_id, razorpay_subscription_id, razorpay_signature}
 *        Called by the checkout success handler. Verifies Razorpay's signature
 *        (so only the payer gets keys), then issues the activation + download
 *        keys for a new customer. Idempotent.
 *   POST /billing/razorpay-webhook   (raw body, X-Razorpay-Signature)
 *        Renewals and failures. Extends (or stops extending) the linked
 *        tenant's subscription, which licence leases are computed from.
 *
 * Secrets: RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET, RAZORPAY_WEBHOOK_SECRET.
 * Var:     RAZORPAY_PLANS = {"india-restaurant":{"monthly":"plan_…","yearly":"plan_…"}}
 */

export const TRIAL_DAYS = 7;
const DAY_S = 86_400;

export interface BillingEnv {
  RAZORPAY_KEY_ID?: string;
  RAZORPAY_KEY_SECRET?: string;
  RAZORPAY_WEBHOOK_SECRET?: string;
  RAZORPAY_PLANS?: string;
  /** Unlocks the hidden Rs 5 "test" plan (see startBilling). Unset = no such plan. */
  BILLING_TEST_CODE?: string;
}

// "test" is a hidden Rs 5 plan for checking live payments end to end: charged
// once, straight away, no trial. It needs the code in BILLING_TEST_CODE.
type Plan = "monthly" | "yearly" | "test";

export class BillingError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

// ─── helpers ─────────────────────────────────────────────────────────────────

const enc = new TextEncoder();

async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(message)));
  return [...sig].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Razorpay Checkout success: signature = HMAC_SHA256(payment_id + "|" + subscription_id, key_secret). */
export async function verifyCheckoutSignature(secret: string, paymentId: string, subscriptionId: string, signature: string) {
  return timingSafeEqualHex(await hmacHex(secret, `${paymentId}|${subscriptionId}`), String(signature || "").toLowerCase());
}

/** Webhook: X-Razorpay-Signature = HMAC_SHA256(raw body, webhook secret). */
export async function verifyWebhookSignature(secret: string, rawBody: string, signature: string) {
  return timingSafeEqualHex(await hmacHex(secret, rawBody), String(signature || "").toLowerCase());
}

function planIdFor(env: BillingEnv, product: string, plan: Plan): string {
  let plans: Record<string, Record<string, string>> = {};
  try {
    plans = JSON.parse(env.RAZORPAY_PLANS || "{}");
  } catch {
    throw new BillingError("Billing plans are misconfigured.", 500);
  }
  const id = plans?.[product]?.[plan];
  if (!id) throw new BillingError("This plan is not available for online payment yet.", 503);
  return id;
}

function requireConfigured(env: BillingEnv) {
  if (!env.RAZORPAY_KEY_ID || !env.RAZORPAY_KEY_SECRET) {
    throw new BillingError("Online payment is not configured yet.", 503);
  }
}

async function razorpay(env: BillingEnv, method: string, path: string, body?: unknown) {
  const res = await fetch(`https://api.razorpay.com/v1${path}`, {
    method,
    headers: {
      Authorization: `Basic ${btoa(`${env.RAZORPAY_KEY_ID}:${env.RAZORPAY_KEY_SECRET}`)}`,
      "Content-Type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = (await res.json().catch(() => null)) as Record<string, any> | null;
  if (!res.ok) {
    console.error("Razorpay error", res.status, JSON.stringify(data));
    throw new BillingError(data?.error?.description || "The payment provider rejected the request.", 502);
  }
  return data || {};
}

const unixToSqlite = (s: number) => new Date(s * 1000).toISOString().replace("T", " ").slice(0, 19);

const CHARSET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
function randomGroup(n = 5) {
  const bytes = crypto.getRandomValues(new Uint8Array(n));
  let s = "";
  for (const b of bytes) s += CHARSET[b % CHARSET.length];
  return s;
}
export const makeActivationKey = () => [randomGroup(), randomGroup(), randomGroup(), randomGroup(), randomGroup()].join("-");
export const makeDownloadKey = () => ["DL" + randomGroup(3), randomGroup(), randomGroup(), randomGroup(), randomGroup()].join("-");

const clean = (v: unknown, max = 120) => String(v ?? "").trim().slice(0, max);

// ─── routes ──────────────────────────────────────────────────────────────────

export async function startBilling(db: D1Database, env: BillingEnv, product: string, body: Record<string, unknown>) {
  requireConfigured(env);
  const plan = clean(body.plan) as Plan;
  if (plan !== "monthly" && plan !== "yearly" && plan !== "test") throw new BillingError("Choose monthly or yearly.");
  if (plan === "test") {
    const given = clean(body.testCode, 80);
    if (!env.BILLING_TEST_CODE || given.length !== env.BILLING_TEST_CODE.length || !timingSafeEqualHex(await hmacHex("test-plan", given), await hmacHex("test-plan", env.BILLING_TEST_CODE))) {
      throw new BillingError("Choose monthly or yearly.");
    }
  }
  const name = clean(body.name);
  const businessName = clean(body.businessName);
  const email = clean(body.email, 160).toLowerCase();
  const phone = clean(body.phone, 20);
  const tenantPublicId = clean(body.tenantId, 80);

  let tenantRowId: number | null = null;
  if (tenantPublicId) {
    const t = await db
      .prepare("SELECT id, activation_status FROM tenants WHERE tenant_id = ?")
      .bind(tenantPublicId)
      .first<{ id: number; activation_status: string }>();
    if (!t) throw new BillingError("This till is not registered.", 404);
    if (t.activation_status === "revoked") throw new BillingError("This licence has been revoked. Contact ViperCore support.", 403);
    tenantRowId = t.id;
  } else {
    if (!name || !businessName) throw new BillingError("Enter your name and your business name.");
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new BillingError("Enter a valid email address.");
    if (!/^[\d\s+()-]{8,}$/.test(phone)) throw new BillingError("Enter a valid phone number.");
  }

  const nowS = Math.floor(Date.now() / 1000);
  const sub = await razorpay(env, "POST", "/subscriptions", {
    plan_id: planIdFor(env, product, plan),
    total_count: plan === "test" ? 1 : plan === "monthly" ? 120 : 10,
    quantity: 1,
    customer_notify: 1,
    // New customers: free trial, first charge after TRIAL_DAYS. A renewing
    // till starts charging now.
    ...(tenantRowId === null && plan !== "test" ? { start_at: nowS + TRIAL_DAYS * DAY_S } : {}),
    notes: { product, plan, ...(tenantPublicId ? { tenant_id: tenantPublicId } : { business: businessName }) },
  });

  await db
    .prepare(
      `INSERT INTO billing_accounts (razorpay_subscription_id, plan, status, customer_name, business_name, email, phone, tenant_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    // billing_accounts.plan only allows monthly or yearly; the Rs 5 test is kept as monthly.
    .bind(String(sub.id), plan === "test" ? "monthly" : plan, String(sub.status || "created"), name || null, businessName || null, email || null, phone || null, tenantRowId)
    .run();

  return {
    success: true,
    keyId: env.RAZORPAY_KEY_ID,
    subscriptionId: String(sub.id),
    shortUrl: sub.short_url ? String(sub.short_url) : null,
    trialDays: tenantRowId === null && plan !== "test" ? TRIAL_DAYS : 0,
  };
}

export async function confirmBilling(db: D1Database, env: BillingEnv, product: string, body: Record<string, unknown>) {
  requireConfigured(env);
  const paymentId = clean(body.razorpay_payment_id);
  const subscriptionId = clean(body.razorpay_subscription_id);
  const signature = clean(body.razorpay_signature, 200);
  if (!paymentId || !subscriptionId || !signature) throw new BillingError("Missing payment details.");
  if (!(await verifyCheckoutSignature(env.RAZORPAY_KEY_SECRET!, paymentId, subscriptionId, signature))) {
    throw new BillingError("Payment could not be verified.", 403);
  }

  const account = await db
    .prepare("SELECT * FROM billing_accounts WHERE razorpay_subscription_id = ?")
    .bind(subscriptionId)
    .first<Record<string, any>>();
  if (!account) throw new BillingError("Unknown subscription.", 404);

  await db
    .prepare("UPDATE billing_accounts SET status = CASE WHEN status = 'created' THEN 'authenticated' ELSE status END, updated_at = datetime('now') WHERE id = ?")
    .bind(account.id)
    .run();

  // Renewal from an existing till: nothing to issue; the webhook extends it.
  if (account.tenant_id) {
    return { success: true, renewed: true };
  }

  // Keys already issued (page reloaded / handler retried): return them again.
  if (account.activation_key_id) {
    return await issuedKeys(db, account);
  }

  const activationKey = makeActivationKey();
  const downloadKey = makeDownloadKey();
  const keyRow = await db
    .prepare(
      `INSERT INTO activation_keys (key_code, status, plan_name, period_days, max_devices, notes)
       VALUES (?, 'available', ?, ?, 1, ?) RETURNING id`
    )
    // A key from the Rs 5 test plan licenses a till like a monthly one, for the trial length.
    .bind(activationKey, account.plan === "test" ? "monthly" : account.plan, TRIAL_DAYS, `Razorpay ${subscriptionId}`)
    .first<{ id: number }>();
  const dlRow = await db
    .prepare("INSERT INTO download_keys (key_code, product, version, status, notes) VALUES (?, ?, NULL, 'active', ?) RETURNING id")
    .bind(downloadKey, product, `Razorpay ${subscriptionId}`)
    .first<{ id: number }>();
  await db
    .prepare("UPDATE billing_accounts SET activation_key_id = ?, download_key_id = ?, updated_at = datetime('now') WHERE id = ?")
    .bind(keyRow!.id, dlRow!.id, account.id)
    .run();

  return { success: true, activationKey, downloadKey, trialDays: TRIAL_DAYS, plan: account.plan };
}

async function issuedKeys(db: D1Database, account: Record<string, any>) {
  const a = await db.prepare("SELECT key_code FROM activation_keys WHERE id = ?").bind(account.activation_key_id).first<{ key_code: string }>();
  const d = await db.prepare("SELECT key_code FROM download_keys WHERE id = ?").bind(account.download_key_id).first<{ key_code: string }>();
  return { success: true, activationKey: a?.key_code, downloadKey: d?.key_code, trialDays: TRIAL_DAYS, plan: account.plan };
}

/**
 * Apply a Razorpay subscription event. `selectDbFor(product)` routes by the
 * product stored in the subscription's notes.
 */
export async function handleWebhook(
  env: BillingEnv,
  rawBody: string,
  signature: string,
  eventId: string,
  selectDbFor: (product: string) => D1Database | null
) {
  if (!env.RAZORPAY_WEBHOOK_SECRET) throw new BillingError("Webhook not configured.", 503);
  if (!(await verifyWebhookSignature(env.RAZORPAY_WEBHOOK_SECRET, rawBody, signature))) {
    throw new BillingError("Bad signature.", 401);
  }
  const evt = JSON.parse(rawBody) as Record<string, any>;
  const sub = evt?.payload?.subscription?.entity;
  if (!sub?.id) return { success: true, ignored: "no subscription" };
  const product = String(sub.notes?.product || "");
  const db = selectDbFor(product);
  if (!db) return { success: true, ignored: "unknown product" };

  if (eventId) {
    const fresh = await db
      .prepare("INSERT INTO billing_events (event_id, event) VALUES (?, ?) ON CONFLICT(event_id) DO NOTHING RETURNING event_id")
      .bind(eventId, String(evt.event || ""))
      .first<{ event_id: string }>();
    if (!fresh) return { success: true, duplicate: true };
  }

  const account = await db
    .prepare("SELECT id, tenant_id, activation_key_id, plan FROM billing_accounts WHERE razorpay_subscription_id = ?")
    .bind(String(sub.id))
    .first<{ id: number; tenant_id: number | null; activation_key_id: number | null; plan: string }>();
  if (!account) return { success: true, ignored: "unknown subscription" };

  const event = String(evt.event || "");
  const currentEnd = Number(sub.current_end) > 0 ? unixToSqlite(Number(sub.current_end)) : null;

  await db
    .prepare("UPDATE billing_accounts SET status = ?, current_end = COALESCE(?, current_end), updated_at = datetime('now') WHERE id = ?")
    .bind(String(sub.status || event), currentEnd, account.id)
    .run();

  // Not activated yet: the paid period is applied when the key is used
  // (initialize-tenant reads billing_accounts.current_end).
  if (!account.tenant_id) return { success: true, pendingActivation: true };

  if ((event === "subscription.charged" || event === "subscription.activated" || event === "subscription.resumed") && currentEnd) {
    await db
      .prepare(
        `UPDATE tenant_subscriptions SET status = 'active', plan_name = ?, grace_until = NULL,
           expires_at = CASE WHEN expires_at IS NULL OR expires_at < ? THEN ? ELSE expires_at END,
           updated_at = datetime('now') WHERE tenant_id = ?`
      )
      .bind(account.plan, currentEnd, currentEnd, account.tenant_id)
      .run();
  } else if (event === "subscription.pending") {
    await db
      .prepare("UPDATE tenant_subscriptions SET status = 'past_due', updated_at = datetime('now') WHERE tenant_id = ? AND status <> 'lifetime'")
      .bind(account.tenant_id)
      .run();
  } else if (event === "subscription.halted" || event === "subscription.cancelled" || event === "subscription.completed") {
    // Keep expires_at: the period already paid for is honoured, then the
    // normal grace applies and the till turns read-only.
    await db
      .prepare("UPDATE tenant_subscriptions SET status = 'cancelled', updated_at = datetime('now') WHERE tenant_id = ? AND status <> 'lifetime'")
      .bind(account.tenant_id)
      .run();
  }
  return { success: true };
}

/**
 * Called from initialize-tenant once an activation key is consumed: link the
 * Razorpay subscription to the new tenant and honour any period already
 * paid for (beyond the trial the key carries).
 */
export async function linkBillingOnActivation(db: D1Database, activationKeyId: number, tenantRowId: number) {
  const account = await db
    .prepare("SELECT id, current_end FROM billing_accounts WHERE activation_key_id = ?")
    .bind(activationKeyId)
    .first<{ id: number; current_end: string | null }>();
  if (!account) return;
  await db.prepare("UPDATE billing_accounts SET tenant_id = ?, updated_at = datetime('now') WHERE id = ?").bind(tenantRowId, account.id).run();
  if (account.current_end) {
    await db
      .prepare("UPDATE tenant_subscriptions SET expires_at = ? WHERE tenant_id = ? AND (expires_at IS NULL OR expires_at < ?)")
      .bind(account.current_end, tenantRowId, account.current_end)
      .run();
  }
}
