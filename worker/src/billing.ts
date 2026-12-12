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
 * The 7-day plan (plan "week") is different: a single payment of Rs 5 through
 * a Razorpay order, no mandate and no renewal. /billing/start returns an
 * orderId, /billing/confirm takes razorpay_order_id, and the webhook's
 * order.paid event issues the keys if the buyer closed the page early. When
 * the week ends the till turns read-only until the owner picks monthly or
 * yearly from inside the app.
 *
 * Secrets: RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET, RAZORPAY_WEBHOOK_SECRET.
 * Var:     RAZORPAY_PLANS = {"india-restaurant":{"monthly":"plan_…","yearly":"plan_…"}}
 */

import { sendKeysEmail, type MailEnv } from "./mailer";

export const TRIAL_DAYS = 7;
/** The one-time 7-day plan: Rs 5, paid once, no mandate. */
export const WEEK_PLAN_DAYS = 7;
export const WEEK_PLAN_PAISE = 500;
const DAY_S = 86_400;

export interface BillingEnv extends MailEnv {
  RAZORPAY_KEY_ID?: string;
  RAZORPAY_KEY_SECRET?: string;
  RAZORPAY_WEBHOOK_SECRET?: string;
  RAZORPAY_PLANS?: string;
}

type Plan = "monthly" | "yearly" | "week";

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

/** Razorpay Checkout success for a one-time order: signature = HMAC_SHA256(order_id + "|" + payment_id, key_secret). */
export async function verifyOrderSignature(secret: string, orderId: string, paymentId: string, signature: string) {
  return timingSafeEqualHex(await hmacHex(secret, `${orderId}|${paymentId}`), String(signature || "").toLowerCase());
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
  if (plan !== "monthly" && plan !== "yearly" && plan !== "week") throw new BillingError("Choose a plan.");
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

  if (plan === "week") {
    // A first look at the product, not a way to run a till week by week.
    if (tenantRowId !== null) throw new BillingError("The 7-day plan is for new customers. Choose monthly or yearly to continue.");
    const digits = phone.replace(/\D+/g, "").slice(-10);
    const used = await db
      .prepare(
        `SELECT 1 AS used FROM billing_accounts
         WHERE plan_code = 'week' AND status = 'paid'
           AND (email = ? OR (? <> '' AND substr(replace(replace(replace(replace(replace(phone, ' ', ''), '-', ''), '+', ''), '(', ''), ')', ''), -10) = ?))
         LIMIT 1`
      )
      .bind(email, digits, digits)
      .first<{ used: number }>();
    if (used) throw new BillingError("This email or phone number has already used the 7-day plan. Choose monthly or yearly to continue.");

    const order = await razorpay(env, "POST", "/orders", {
      amount: WEEK_PLAN_PAISE,
      currency: "INR",
      receipt: `week-${Date.now().toString(36)}`,
      notes: { product, plan: "week", business: businessName },
    });
    await db
      .prepare(
        `INSERT INTO billing_accounts (razorpay_subscription_id, plan, plan_code, status, customer_name, business_name, email, phone, tenant_id)
         VALUES (?, 'monthly', 'week', 'created', ?, ?, ?, ?, NULL)`
      )
      // billing_accounts.plan only allows monthly or yearly; plan_code says what was really bought.
      .bind(String(order.id), name || null, businessName || null, email || null, phone || null)
      .run();
    return { success: true, keyId: env.RAZORPAY_KEY_ID, orderId: String(order.id), amount: WEEK_PLAN_PAISE, currency: "INR", oneTime: true, days: WEEK_PLAN_DAYS, trialDays: 0 };
  }

  const nowS = Math.floor(Date.now() / 1000);
  const sub = await razorpay(env, "POST", "/subscriptions", {
    plan_id: planIdFor(env, product, plan),
    total_count: plan === "monthly" ? 120 : 10,
    quantity: 1,
    customer_notify: 1,
    // New customers: free trial, first charge after TRIAL_DAYS. A renewing
    // till starts charging now.
    ...(tenantRowId === null ? { start_at: nowS + TRIAL_DAYS * DAY_S } : {}),
    notes: { product, plan, ...(tenantPublicId ? { tenant_id: tenantPublicId } : { business: businessName }) },
  });

  await db
    .prepare(
      `INSERT INTO billing_accounts (razorpay_subscription_id, plan, plan_code, status, customer_name, business_name, email, phone, tenant_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(String(sub.id), plan, plan, String(sub.status || "created"), name || null, businessName || null, email || null, phone || null, tenantRowId)
    .run();

  return {
    success: true,
    keyId: env.RAZORPAY_KEY_ID,
    subscriptionId: String(sub.id),
    shortUrl: sub.short_url ? String(sub.short_url) : null,
    trialDays: tenantRowId === null ? TRIAL_DAYS : 0,
  };
}

export async function confirmBilling(db: D1Database, env: BillingEnv, product: string, body: Record<string, unknown>) {
  requireConfigured(env);
  const paymentId = clean(body.razorpay_payment_id);
  const subscriptionId = clean(body.razorpay_subscription_id);
  const orderId = clean(body.razorpay_order_id);
  const signature = clean(body.razorpay_signature, 200);
  const reference = orderId || subscriptionId;
  if (!paymentId || !reference || !signature) throw new BillingError("Missing payment details.");
  const genuine = orderId
    ? await verifyOrderSignature(env.RAZORPAY_KEY_SECRET!, orderId, paymentId, signature)
    : await verifyCheckoutSignature(env.RAZORPAY_KEY_SECRET!, paymentId, subscriptionId, signature);
  if (!genuine) throw new BillingError("Payment could not be verified.", 403);

  const account = await db
    .prepare("SELECT * FROM billing_accounts WHERE razorpay_subscription_id = ?")
    .bind(reference)
    .first<Record<string, any>>();
  if (!account) throw new BillingError(orderId ? "Unknown payment." : "Unknown subscription.", 404);
  // A one-time order is only ever confirmed as an order, and the other way round.
  if (Boolean(orderId) !== (account.plan_code === "week")) throw new BillingError("Payment could not be verified.", 403);

  await db
    .prepare(
      orderId
        ? "UPDATE billing_accounts SET status = 'paid', updated_at = datetime('now') WHERE id = ?"
        : "UPDATE billing_accounts SET status = CASE WHEN status = 'created' THEN 'authenticated' ELSE status END, updated_at = datetime('now') WHERE id = ?"
    )
    .bind(account.id)
    .run();

  // Renewal from an existing till: nothing to issue; the webhook extends it.
  if (account.tenant_id) {
    return { success: true, renewed: true };
  }
  return await issueKeys(db, env, product, account);
}

const planOf = (account: Record<string, any>): Plan => (account.plan_code === "week" ? "week" : account.plan === "yearly" ? "yearly" : "monthly");

/**
 * Create the activation and download keys for a paid signup and email them.
 * Safe to call twice (page reloaded, or confirm and webhook both arrive): the
 * second call returns the same keys and sends nothing.
 */
async function issueKeys(db: D1Database, env: BillingEnv, product: string, account: Record<string, any>) {
  const plan = planOf(account);
  const days = plan === "week" ? WEEK_PLAN_DAYS : TRIAL_DAYS;
  const reply = (activationKey?: string, downloadKey?: string, emailed = false) => ({
    success: true,
    activationKey,
    downloadKey,
    /** True only on the call that issued the keys and reached the buyer's inbox. */
    emailed,
    // The monthly and yearly plans start with a free trial; the week plan is paid for up front.
    trialDays: plan === "week" ? 0 : TRIAL_DAYS,
    days,
    plan,
  });

  if (account.activation_key_id) {
    const a = await db.prepare("SELECT key_code FROM activation_keys WHERE id = ?").bind(account.activation_key_id).first<{ key_code: string }>();
    const d = await db.prepare("SELECT key_code FROM download_keys WHERE id = ?").bind(account.download_key_id).first<{ key_code: string }>();
    return reply(a?.key_code, d?.key_code);
  }

  const activationKey = makeActivationKey();
  const downloadKey = makeDownloadKey();
  const note = `Razorpay ${account.razorpay_subscription_id}`;
  const keyRow = await db
    .prepare(
      `INSERT INTO activation_keys (key_code, status, plan_name, period_days, max_devices, notes)
       VALUES (?, 'available', ?, ?, 1, ?) RETURNING id`
    )
    .bind(activationKey, plan, days, note)
    .first<{ id: number }>();
  const dlRow = await db
    .prepare("INSERT INTO download_keys (key_code, product, version, status, notes) VALUES (?, ?, NULL, 'active', ?) RETURNING id")
    .bind(downloadKey, product, note)
    .first<{ id: number }>();
  // Claim the account only if nobody else has (confirm and webhook can race):
  // the loser's keys are discarded and the winner's are returned.
  const claimed = await db
    .prepare("UPDATE billing_accounts SET activation_key_id = ?, download_key_id = ?, updated_at = datetime('now') WHERE id = ? AND activation_key_id IS NULL RETURNING id")
    .bind(keyRow!.id, dlRow!.id, account.id)
    .first<{ id: number }>();
  if (!claimed) {
    await db.prepare("DELETE FROM activation_keys WHERE id = ?").bind(keyRow!.id).run();
    await db.prepare("DELETE FROM download_keys WHERE id = ?").bind(dlRow!.id).run();
    const fresh = await db.prepare("SELECT * FROM billing_accounts WHERE id = ?").bind(account.id).first<Record<string, any>>();
    return await issueKeys(db, env, product, fresh!);
  }

  const mailed = await sendKeysEmail(env, {
    to: String(account.email || ""),
    name: account.customer_name,
    businessName: account.business_name,
    phone: account.phone,
    activationKey,
    downloadKey,
    planLabel: plan === "week" ? "7-day plan" : plan === "yearly" ? "Yearly plan" : "Monthly plan",
    planNote:
      plan === "week"
        ? `Your ${WEEK_PLAN_DAYS} days start when you activate ViperCore. After that, choose monthly or yearly inside the app to keep billing; nothing is charged automatically.`
        : `Your first ${TRIAL_DAYS} days are free. The first payment is taken after the trial unless you cancel before then.`,
  }).catch(() => null);

  return reply(activationKey, downloadKey, Boolean(mailed?.buyer));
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

  // The one-time 7-day plan: the order was paid. Issue (and email) the keys
  // here too, in case the buyer closed the page before it could confirm.
  if (String(evt.event || "") === "order.paid") {
    const order = evt?.payload?.order?.entity;
    const orderProduct = String(order?.notes?.product || "");
    const orderDb = selectDbFor(orderProduct);
    if (!order?.id || !orderDb) return { success: true, ignored: "unknown order" };
    if (eventId) {
      const fresh = await orderDb
        .prepare("INSERT INTO billing_events (event_id, event) VALUES (?, 'order.paid') ON CONFLICT(event_id) DO NOTHING RETURNING event_id")
        .bind(eventId)
        .first<{ event_id: string }>();
      if (!fresh) return { success: true, duplicate: true };
    }
    const paid = await orderDb
      .prepare("SELECT * FROM billing_accounts WHERE razorpay_subscription_id = ? AND plan_code = 'week'")
      .bind(String(order.id))
      .first<Record<string, any>>();
    if (!paid) return { success: true, ignored: "unknown order" };
    if (Number(order.amount_paid) < WEEK_PLAN_PAISE) return { success: true, ignored: "not fully paid" };
    await orderDb.prepare("UPDATE billing_accounts SET status = 'paid', updated_at = datetime('now') WHERE id = ?").bind(paid.id).run();
    await issueKeys(orderDb, env, orderProduct, paid);
    return { success: true, keysIssued: true };
  }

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
