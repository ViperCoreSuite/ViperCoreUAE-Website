/**
 * Cloud add-ons: sales sync, owner dashboard, online menu, receipt feedback.
 *
 * Till -> cloud (authenticated by the till's signed licence lease):
 *   POST /cloud/sync               orders (+items), deleted bills, refunds, outlet profile
 *   POST /cloud/menu               the menu (chunked; chunk 0 replaces)
 *   POST /cloud/owner-credentials  owner email + password for the dashboard
 * Owner (email + password, HMAC session token):
 *   GET  /owner                    dashboard page
 *   POST /owner/login              -> token
 *   GET  /owner/api/overview       sales, payment mix, top items, feedback
 * Public:
 *   GET  /m/:slug                  online menu with live availability
 *   GET  /f/:slug?till=&b=         rate-your-visit form (QR on the receipt)
 *   POST /f/:slug                  store a rating
 *
 * Bulk writes pass one JSON parameter and expand it with json_each, so a sync
 * stays far inside D1's per-query parameter and per-request query limits.
 */
import { menuPage, feedbackPage, thanksPage, notFoundPage, ownerPage, type MenuOrdering } from "./cloudPages";
import { cleanOptions, readOptions } from "./menuOptions";
export { cleanOptions, readOptions };

export interface CloudEnv {
  LICENSE_SIGNING_KEY?: string;
}

export class CloudError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

type HashFn = (secret: string) => Promise<string>;
type VerifyFn = (secret: string, hash: string) => Promise<boolean>;

const enc = new TextEncoder();
const MAX_ORDERS = 60;
const MAX_ITEMS = 400;
const MAX_MENU = 150;
const OWNER_SESSION_DAYS = 30;

// ─── lease auth ──────────────────────────────────────────────────────────────

function b64urlToBytes(s: string): Uint8Array {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
export function bytesToB64url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

let cachedPublic: { raw: string; key: CryptoKey } | null = null;
/** The verify key, derived from the signing key (Ed25519 JWK `x`), so there is one secret. */
async function leaseVerifyKey(env: CloudEnv): Promise<CryptoKey> {
  const raw = env.LICENSE_SIGNING_KEY;
  if (!raw) throw new CloudError("Cloud features are not configured.", 503);
  if (cachedPublic?.raw === raw) return cachedPublic.key;
  const priv = await crypto.subtle.importKey("pkcs8", b64urlToBytes(raw.replace(/\s+/g, "")), { name: "Ed25519" }, true, ["sign"]);
  const jwk = (await crypto.subtle.exportKey("jwk", priv)) as JsonWebKey;
  const key = await crypto.subtle.importKey("jwk", { kty: "OKP", crv: "Ed25519", x: jwk.x }, { name: "Ed25519" }, false, ["verify"]);
  cachedPublic = { raw, key };
  return key;
}

interface Till {
  tenantRowId: number;
  till: string;
}

/** A till proves itself with its current lease: genuine, this product, paid up. */
export async function authTill(db: D1Database, env: CloudEnv, product: string, lease: unknown): Promise<Till> {
  const token = String(lease || "");
  const [body, sig] = token.split(".");
  if (!body || !sig) throw new CloudError("Missing licence.", 401);
  const key = await leaseVerifyKey(env);
  let p: Record<string, any>;
  try {
    const ok = await crypto.subtle.verify({ name: "Ed25519" }, key, b64urlToBytes(sig), enc.encode(body));
    if (!ok) throw new Error("bad signature");
    p = JSON.parse(new TextDecoder().decode(b64urlToBytes(body)));
  } catch {
    throw new CloudError("Licence not genuine.", 401);
  }
  if (p.product !== product) throw new CloudError("Licence is for another product.", 401);
  if (!["active", "grace"].includes(p.state)) throw new CloudError("Subscription not active.", 402);
  if (!(Number(p.leaseExpiresAt) > Date.now())) throw new CloudError("Licence expired; renew it first.", 401);
  const tenant = await db
    .prepare(
      `SELECT t.id FROM tenants t JOIN tenant_devices d ON d.tenant_id = t.id
       WHERE t.tenant_id = ? AND t.activation_status = 'active' AND d.app_instance_id = ? AND d.status = 'active'`
    )
    .bind(p.tenantId, p.appInstanceId)
    .first<{ id: number }>();
  if (!tenant) throw new CloudError("This till is not active.", 403);
  return { tenantRowId: tenant.id, till: String(p.appInstanceId).slice(0, 12) };
}

// ─── outlet ──────────────────────────────────────────────────────────────────

export const clean = (v: unknown, max = 160) => String(v ?? "").trim().slice(0, max);

function slugify(name: string) {
  const base = name.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 28) || "outlet";
  const rnd = [...crypto.getRandomValues(new Uint8Array(3))].map((b) => b.toString(36).padStart(2, "0")).join("").slice(0, 4);
  return `${base}-${rnd}`;
}

async function upsertOutlet(db: D1Database, tenantRowId: number, outlet: Record<string, unknown> | undefined) {
  const existing = await db.prepare("SELECT slug FROM cloud_outlets WHERE tenant_id = ?").bind(tenantRowId).first<{ slug: string }>();
  const o = outlet || {};
  const name = clean(o.name, 80);
  if (!existing) {
    const slug = slugify(name || "outlet");
    await db
      .prepare(
        `INSERT INTO cloud_outlets (tenant_id, slug, name, address, phone, menu_public, feedback_enabled, price_note, ordering_enabled, last_sync_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`
      )
      .bind(tenantRowId, slug, name || null, clean(o.address, 200) || null, clean(o.phone, 40) || null, o.menuPublic ? 1 : 0, o.feedbackEnabled ? 1 : 0, clean(o.priceNote, 120) || null, o.orderingEnabled ? 1 : 0)
      .run();
    return slug;
  }
  await db
    .prepare(
      `UPDATE cloud_outlets SET name = COALESCE(?, name), address = COALESCE(?, address), phone = COALESCE(?, phone),
         menu_public = ?, feedback_enabled = ?, price_note = COALESCE(?, price_note), ordering_enabled = ?, last_sync_at = datetime('now'), updated_at = datetime('now')
       WHERE tenant_id = ?`
    )
    .bind(name || null, clean(o.address, 200) || null, clean(o.phone, 40) || null, o.menuPublic ? 1 : 0, o.feedbackEnabled ? 1 : 0, clean(o.priceNote, 120) || null, o.orderingEnabled ? 1 : 0, tenantRowId)
    .run();
  return existing.slug;
}

// ─── till -> cloud ───────────────────────────────────────────────────────────

export async function syncCloud(db: D1Database, env: CloudEnv, product: string, body: Record<string, any>, origin: string) {
  const { tenantRowId, till } = await authTill(db, env, product, body.lease);
  const orders = Array.isArray(body.orders) ? body.orders.slice(0, MAX_ORDERS) : [];
  const items: any[] = [];
  const orderRows = orders.map((o: any) => {
    const billno = Math.trunc(Number(o.billno));
    for (const it of Array.isArray(o.items) ? o.items.slice(0, 60) : []) {
      if (items.length >= MAX_ITEMS) break;
      items.push({ billno, name: clean(it.name, 80), category: clean(it.category, 60), qty: Number(it.qty) || 0, total: Number(it.total) || 0 });
    }
    return {
      billno,
      date: clean(o.date, 10),
      createdAt: clean(o.createdAt, 19) || null,
      total: Number(o.total) || 0,
      tax: Number(o.tax) || 0,
      payment: clean(o.paymentMethod, 30) || null,
      type: clean(o.orderType, 20) || null,
      cashier: clean(o.cashier, 60) || null,
      refunded: Number(o.refunded) || 0,
    };
  }).filter((o: any) => Number.isFinite(o.billno) && /^\d{4}-\d{2}-\d{2}$/.test(o.date));

  const slug = await upsertOutlet(db, tenantRowId, body.outlet);

  if (orderRows.length) {
    await db
      .prepare(
        `INSERT INTO cloud_orders (tenant_id, till, billno, business_date, created_at, total, tax, payment_method, order_type, cashier, refunded, status, synced_at)
         SELECT ?, ?, json_extract(value, '$.billno'), json_extract(value, '$.date'), json_extract(value, '$.createdAt'),
                json_extract(value, '$.total'), json_extract(value, '$.tax'), json_extract(value, '$.payment'),
                json_extract(value, '$.type'), json_extract(value, '$.cashier'), json_extract(value, '$.refunded'), 'paid', datetime('now')
         FROM json_each(?) WHERE true
         ON CONFLICT (tenant_id, till, billno) DO UPDATE SET business_date = excluded.business_date, created_at = excluded.created_at,
           total = excluded.total, tax = excluded.tax, payment_method = excluded.payment_method, order_type = excluded.order_type,
           cashier = excluded.cashier, refunded = excluded.refunded, status = 'paid', synced_at = excluded.synced_at`
      )
      .bind(tenantRowId, till, JSON.stringify(orderRows))
      .run();
    // Items of the synced bills are replaced wholesale (edits change them).
    await db
      .prepare(`DELETE FROM cloud_order_items WHERE tenant_id = ? AND till = ? AND billno IN (SELECT value FROM json_each(?))`)
      .bind(tenantRowId, till, JSON.stringify(orderRows.map((o: any) => o.billno)))
      .run();
    if (items.length) {
      await db
        .prepare(
          `INSERT INTO cloud_order_items (tenant_id, till, billno, item_name, category, quantity, line_total)
           SELECT ?, ?, json_extract(value, '$.billno'), json_extract(value, '$.name'), json_extract(value, '$.category'),
                  json_extract(value, '$.qty'), json_extract(value, '$.total')
           FROM json_each(?) WHERE true
           ON CONFLICT (tenant_id, till, billno, item_name) DO UPDATE SET quantity = quantity + excluded.quantity, line_total = line_total + excluded.line_total`
        )
        .bind(tenantRowId, till, JSON.stringify(items))
        .run();
    }
  }

  const deleted = (Array.isArray(body.deleted) ? body.deleted : []).map((b: unknown) => Math.trunc(Number(b))).filter(Number.isFinite).slice(0, 200);
  if (deleted.length) {
    await db
      .prepare(`UPDATE cloud_orders SET status = 'deleted', synced_at = datetime('now') WHERE tenant_id = ? AND till = ? AND billno IN (SELECT value FROM json_each(?))`)
      .bind(tenantRowId, till, JSON.stringify(deleted))
      .run();
  }

  return { success: true, synced: orderRows.length, slug, till, ...links(origin, slug) };
}

export function links(origin: string, slug: string) {
  return { menuUrl: `${origin}/m/${slug}`, feedbackUrl: `${origin}/f/${slug}`, ownerUrl: `${origin}/owner` };
}

export async function syncMenu(db: D1Database, env: CloudEnv, product: string, body: Record<string, any>, origin: string) {
  const { tenantRowId } = await authTill(db, env, product, body.lease);
  const slug = await upsertOutlet(db, tenantRowId, body.outlet);
  const rows = (Array.isArray(body.items) ? body.items.slice(0, MAX_MENU) : []).map((it: any) => ({
    id: Math.trunc(Number(it.id)),
    name: clean(it.name, 80),
    category: clean(it.category, 60),
    order: Math.trunc(Number(it.categoryOrder) || 0),
    price: Number(it.price) || 0,
    veg: it.veg ? 1 : 0,
    available: it.available ? 1 : 0,
    // Older tills do not send these: treat the item as switched on, tax unknown.
    isOn: it.isOn === undefined ? 1 : it.isOn ? 1 : 0,
    taxRate: Number.isFinite(Number(it.taxRate)) && it.taxRate !== null && it.taxRate !== "" ? Number(it.taxRate) : null,
    // Add-ons (Extra cheese) and the add-on groups of an item; see migration 0009.
    addon: it.addon ? 1 : 0,
    options: cleanOptions(it.options),
  })).filter((r: any) => Number.isFinite(r.id) && r.name);
  if (Number(body.chunk) === 0) {
    await db.prepare("DELETE FROM cloud_menu_items WHERE tenant_id = ?").bind(tenantRowId).run();
  }
  if (rows.length) {
    await db
      .prepare(
        `INSERT INTO cloud_menu_items (tenant_id, item_id, name, category, category_order, price, veg, available, is_on, tax_rate, is_addon, options)
         SELECT ?, json_extract(value, '$.id'), json_extract(value, '$.name'), json_extract(value, '$.category'),
                json_extract(value, '$.order'), json_extract(value, '$.price'), json_extract(value, '$.veg'), json_extract(value, '$.available'),
                json_extract(value, '$.isOn'), json_extract(value, '$.taxRate'), json_extract(value, '$.addon'), json_extract(value, '$.options')
         FROM json_each(?) WHERE true
         ON CONFLICT (tenant_id, item_id) DO UPDATE SET name = excluded.name, category = excluded.category,
           category_order = excluded.category_order, price = excluded.price, veg = excluded.veg, available = excluded.available,
           is_on = excluded.is_on, tax_rate = excluded.tax_rate, is_addon = excluded.is_addon, options = excluded.options`
      )
      .bind(tenantRowId, JSON.stringify(rows))
      .run();
  }
  return { success: true, items: rows.length, slug, ...links(origin, slug) };
}

export async function setOwnerCredentials(db: D1Database, env: CloudEnv, product: string, body: Record<string, any>, hash: HashFn, origin: string) {
  const { tenantRowId } = await authTill(db, env, product, body.lease);
  const email = clean(body.email, 160).toLowerCase();
  const password = String(body.password || "");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new CloudError("Enter a valid email address.");
  if (password.length < 8) throw new CloudError("Use at least 8 characters for the dashboard password.");
  const slug = await upsertOutlet(db, tenantRowId, body.outlet);
  await db
    .prepare("UPDATE cloud_outlets SET owner_email = ?, owner_password_hash = ?, updated_at = datetime('now') WHERE tenant_id = ?")
    .bind(email, await hash(password), tenantRowId)
    .run();
  return { success: true, ...links(origin, slug) };
}

// ─── owner session ───────────────────────────────────────────────────────────

async function sessionKey(env: CloudEnv) {
  if (!env.LICENSE_SIGNING_KEY) throw new CloudError("Cloud features are not configured.", 503);
  const material = await crypto.subtle.digest("SHA-256", enc.encode(`owner-session|${env.LICENSE_SIGNING_KEY}`));
  return crypto.subtle.importKey("raw", material, { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

interface OwnerSession {
  email: string;
  exp: number;
  outlets: Array<{ p: string; t: number }>;
}

async function signSession(env: CloudEnv, s: OwnerSession) {
  const body = bytesToB64url(enc.encode(JSON.stringify(s)));
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", await sessionKey(env), enc.encode(body)));
  return `${body}.${bytesToB64url(sig)}`;
}

export async function readSession(env: CloudEnv, token: string): Promise<OwnerSession> {
  const [body, sig] = String(token || "").split(".");
  if (!body || !sig) throw new CloudError("Please sign in.", 401);
  const key = await sessionKey(env);
  let s: OwnerSession;
  try {
    const ok = await crypto.subtle.verify("HMAC", key, b64urlToBytes(sig), enc.encode(body));
    if (!ok) throw new Error("bad signature");
    s = JSON.parse(new TextDecoder().decode(b64urlToBytes(body))) as OwnerSession;
  } catch {
    throw new CloudError("Please sign in.", 401);
  }
  if (!(s.exp > Date.now())) throw new CloudError("Session expired. Please sign in again.", 401);
  return s;
}

export async function ownerLogin(env: CloudEnv, body: Record<string, any>, dbs: Array<[string, D1Database]>, verify: VerifyFn) {
  const email = clean(body.email, 160).toLowerCase();
  const password = String(body.password || "");
  if (!email || !password) throw new CloudError("Enter your email and password.");
  const outlets: OwnerSession["outlets"] = [];
  for (const [product, db] of dbs) {
    // One edition database being unavailable (or missing a migration) must
    // not lock owners of every other edition out.
    let rows: { results?: Array<{ tenant_id: number; owner_password_hash: string }> };
    try {
      rows = await db
        .prepare("SELECT tenant_id, owner_password_hash FROM cloud_outlets WHERE owner_email = ? AND owner_password_hash IS NOT NULL")
        .bind(email)
        .all<{ tenant_id: number; owner_password_hash: string }>();
    } catch (err) {
      console.error(`owner login: skipping ${product}:`, err);
      continue;
    }
    for (const r of rows.results || []) {
      if (await verify(password, r.owner_password_hash)) outlets.push({ p: product, t: r.tenant_id });
    }
  }
  if (!outlets.length) throw new CloudError("Email or password is not right.", 401);
  return { success: true, token: await signSession(env, { email, exp: Date.now() + OWNER_SESSION_DAYS * 86_400_000, outlets }) };
}

const isoDate = (d: Date) => d.toISOString().slice(0, 10);

export async function ownerOverview(env: CloudEnv, token: string, params: URLSearchParams, dbFor: (p: string) => D1Database | null) {
  const s = await readSession(env, token);
  const today = /^\d{4}-\d{2}-\d{2}$/.test(params.get("today") || "") ? params.get("today")! : isoDate(new Date());
  const days = Math.min(90, Math.max(1, Number(params.get("days")) || 7));
  const from = isoDate(new Date(Date.parse(`${today}T00:00:00Z`) - (days - 1) * 86_400_000));
  const yesterday = isoDate(new Date(Date.parse(`${today}T00:00:00Z`) - 86_400_000));
  const out = [];
  for (const [ref, { p, t }] of s.outlets.entries()) {
    const db = dbFor(p);
    if (!db) continue;
    const outlet = await db.prepare("SELECT slug, name, address, last_sync_at, menu_public, feedback_enabled FROM cloud_outlets WHERE tenant_id = ?").bind(t).first<Record<string, any>>();
    if (!outlet) continue;
    const paid = "tenant_id = ? AND status = 'paid'";
    const series = await db
      .prepare(`SELECT business_date AS date, ROUND(SUM(total - refunded), 2) AS sales, COUNT(*) AS bills, ROUND(SUM(tax), 2) AS tax
                FROM cloud_orders WHERE ${paid} AND business_date BETWEEN ? AND ? GROUP BY business_date ORDER BY business_date`)
      .bind(t, from, today)
      .all<Record<string, any>>();
    const yest = await db
      .prepare(`SELECT ROUND(COALESCE(SUM(total - refunded), 0), 2) AS sales, COUNT(*) AS bills FROM cloud_orders WHERE ${paid} AND business_date = ?`)
      .bind(t, yesterday)
      .first<Record<string, any>>();
    const payments = await db
      .prepare(`SELECT COALESCE(payment_method, 'other') AS method, ROUND(SUM(total - refunded), 2) AS sales, COUNT(*) AS bills
                FROM cloud_orders WHERE ${paid} AND business_date BETWEEN ? AND ? GROUP BY 1 ORDER BY 2 DESC`)
      .bind(t, from, today)
      .all<Record<string, any>>();
    const items = await db
      .prepare(`SELECT i.item_name AS name, ROUND(SUM(i.quantity), 2) AS qty, ROUND(SUM(i.line_total), 2) AS sales
                FROM cloud_order_items i JOIN cloud_orders o ON o.tenant_id = i.tenant_id AND o.till = i.till AND o.billno = i.billno
                WHERE o.tenant_id = ? AND o.status = 'paid' AND o.business_date BETWEEN ? AND ?
                GROUP BY i.item_name ORDER BY sales DESC LIMIT 10`)
      .bind(t, from, today)
      .all<Record<string, any>>();
    const fb = await db
      .prepare(`SELECT ROUND(AVG(rating), 2) AS avg, COUNT(*) AS n FROM cloud_feedback WHERE tenant_id = ? AND substr(created_at, 1, 10) BETWEEN ? AND ?`)
      .bind(t, from, today)
      .first<Record<string, any>>();
    const recent = await db
      .prepare(`SELECT rating, comment, billno, created_at FROM cloud_feedback WHERE tenant_id = ? ORDER BY created_at DESC LIMIT 8`)
      .bind(t)
      .all<Record<string, any>>();
    const todayRow = (series.results || []).find((r) => r.date === today) || { sales: 0, bills: 0, tax: 0 };
    out.push({
      ref,
      product: p,
      outlet: { name: outlet.name, address: outlet.address, slug: outlet.slug, lastSyncAt: outlet.last_sync_at, menuPublic: !!outlet.menu_public, feedbackEnabled: !!outlet.feedback_enabled },
      today: todayRow,
      yesterday: yest,
      series: series.results || [],
      payments: payments.results || [],
      topItems: items.results || [],
      feedback: { average: fb?.avg ?? null, count: fb?.n ?? 0, recent: recent.results || [] },
    });
  }
  return { success: true, email: s.email, today, from, days, outlets: out };
}

// ─── public pages ────────────────────────────────────────────────────────────

export async function findOutlet(slug: string, dbs: Array<[string, D1Database]>) {
  for (const [product, db] of dbs) {
    try {
      const o = await db.prepare("SELECT * FROM cloud_outlets WHERE slug = ?").bind(slug).first<Record<string, any>>();
      if (o) return { db, outlet: o };
    } catch (err) {
      console.error(`outlet lookup: skipping ${product}:`, err);
    }
  }
  return null;
}

export const html = (body: string, status = 200) =>
  new Response(body, { status, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });

/** The online menu; `?t=<table token>` opens it in ordering mode (src/orders.ts). */
export async function publicMenu(slug: string, dbs: Array<[string, D1Database]>, url?: URL) {
  const found = await findOutlet(slug, dbs);
  if (!found || !found.outlet.menu_public) return html(notFoundPage("This menu is not available."), 404);
  const rows = await found.db
    .prepare("SELECT item_id, name, category, price, veg, available, is_addon, options FROM cloud_menu_items WHERE tenant_id = ? ORDER BY category_order, category, name")
    .bind(found.outlet.tenant_id)
    .all<Record<string, any>>();
  const token = clean(url?.searchParams.get("t"), 40);
  let ordering: MenuOrdering = null;
  if (token) {
    const table = found.outlet.ordering_enabled
      ? await found.db.prepare("SELECT label FROM cloud_tables WHERE tenant_id = ? AND token = ?").bind(found.outlet.tenant_id, token).first<{ label: string }>()
      : null;
    ordering = table ? { slug: String(found.outlet.slug), token, tableLabel: table.label } : { closed: true };
  }
  return html(menuPage(found.outlet, rows.results || [], ordering));
}

export async function feedbackForm(slug: string, url: URL, dbs: Array<[string, D1Database]>) {
  const found = await findOutlet(slug, dbs);
  if (!found || !found.outlet.feedback_enabled) return html(notFoundPage("Feedback is not open for this place."), 404);
  return html(feedbackPage(found.outlet, clean(url.searchParams.get("till"), 12), Math.trunc(Number(url.searchParams.get("b")) || 0)));
}

export async function submitFeedback(slug: string, request: Request, dbs: Array<[string, D1Database]>) {
  const found = await findOutlet(slug, dbs);
  if (!found || !found.outlet.feedback_enabled) return html(notFoundPage("Feedback is not open for this place."), 404);
  const form = await request.formData();
  const rating = Math.trunc(Number(form.get("rating")));
  const billno = Math.trunc(Number(form.get("b")));
  const till = clean(form.get("till"), 12);
  if (!(rating >= 1 && rating <= 5) || !billno || !till) return html(feedbackPage(found.outlet, till, billno, "Pick a rating from 1 to 5."), 400);
  await found.db
    .prepare(
      `INSERT INTO cloud_feedback (tenant_id, till, billno, rating, comment) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (tenant_id, till, billno) DO UPDATE SET rating = excluded.rating, comment = excluded.comment, created_at = datetime('now')`
    )
    .bind(found.outlet.tenant_id, till, billno, rating, clean(form.get("comment"), 500) || null)
    .run();
  return html(thanksPage(found.outlet));
}

export function ownerDashboard() {
  return html(ownerPage());
}
