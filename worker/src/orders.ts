/**
 * Online orders: QR table ordering, the delivery-app inbox and the central
 * menu for chains. See docs/ONLINE_ORDERS.md in the till repo for the flow.
 *
 * Guests (public, per-table token from the QR):
 *   GET  /m/:slug?t=<tableToken>        the online menu in ordering mode (src/cloud.ts publicMenu)
 *   POST /o/:slug                       place an order -> { id, statusUrl }
 *   GET  /o/:slug/:id?k=<guestKey>      order status page (polls the JSON below)
 *   GET  /o/:slug/:id/status?k=         { status, label, ... }
 * Delivery apps (HMAC, per-outlet secret; adapters in src/orderProviders/):
 *   POST /hooks/orders/:provider/:slug
 * Till (lease-authenticated):
 *   POST /cloud/tables                  table list -> per-table QR tokens and URLs
 *   POST /cloud/orders/poll             status changes up, new orders + menu push down
 *   POST /cloud/hook-secret             enable / rotate / disable the delivery inbox
 * Owner (dashboard session):
 *   POST /owner/api/menu-push           copy one outlet's menu to others
 *
 * Everything lives in D1: no Durable Objects, no Queues. Rate limits are
 * fixed-window counters in `rate_limits`; the till polls instead of holding
 * a socket open.
 */
import { authTill, bytesToB64url, clean, CloudError, findOutlet, html, readOptions, readSession, type CloudEnv } from "./cloud";
import { notFoundPage, orderStatusPage } from "./cloudPages";
import { getProvider, listProviders, ProviderError, safeEqualText } from "./orderProviders";

export const LIMITS = {
  maxLines: 25,
  maxQtyPerLine: 20,
  maxUnits: 40,
  maxAmount: 10_000,
  openPerTable: 3,
  ipPer10Min: 6,
  tablePer10Min: 10,
  outletPerHour: 300,
  hooksPerHour: 600,
  /** An order nobody picked up within this many hours is not handed to a till. */
  claimHours: 2,
  maxHookBytes: 64_000,
  maxSnapshotItems: 2000,
};

export const STATUSES = ["pending", "accepted", "preparing", "ready", "completed", "rejected", "cancelled"] as const;
export type OrderStatus = (typeof STATUSES)[number];
const TERMINAL = new Set<string>(["completed", "rejected", "cancelled"]);
const RANK: Record<string, number> = { pending: 0, accepted: 1, preparing: 2, ready: 3, completed: 4 };

/**
 * Allowed status changes. Repeating the current status is a no-op (so a
 * retried update is harmless); finished orders never change; a pending order
 * is rejected, cancelled or moved forward; after that it only moves forward.
 */
export function canMove(from: string, to: string): boolean {
  if (!STATUSES.includes(to as OrderStatus)) return false;
  if (from === to) return true;
  if (TERMINAL.has(from)) return false;
  // The till reports only an order's latest status, so a pending order may
  // arrive already "preparing" (accepted and started between two polls):
  // accepting is implied by any later step.
  if (from === "pending") return to === "rejected" || to === "cancelled" || RANK[to] > RANK[from];
  if (to === "cancelled") return true;
  if (to === "rejected") return false;
  return RANK[to] > RANK[from];
}

const GUEST_LABEL: Record<string, string> = {
  pending: "Sent to the restaurant",
  accepted: "Accepted",
  preparing: "Being prepared",
  ready: "Ready",
  completed: "Served",
  rejected: "Not accepted",
  cancelled: "Cancelled",
};

const randomToken = (bytes: number) => bytesToB64url(crypto.getRandomValues(new Uint8Array(bytes)));
const newOrderId = () => `o_${randomToken(12)}`;
const NEXT_SEQ = "(SELECT COALESCE(MAX(seq), 0) + 1 FROM online_orders WHERE tenant_id = ?)";

async function sha256Hex(s: string) {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ─── rate limit ──────────────────────────────────────────────────────────────

/** Count one hit against `key`; false once the window's limit is passed. */
export async function hit(db: D1Database, key: string, limit: number, windowSec: number, nowMs = Date.now()): Promise<boolean> {
  const windowStart = Math.floor(nowMs / 1000 / windowSec) * windowSec;
  const row = await db
    .prepare(
      `INSERT INTO rate_limits (key, window_start, hits) VALUES (?, ?, 1)
       ON CONFLICT (key) DO UPDATE SET
         hits = CASE WHEN rate_limits.window_start = excluded.window_start THEN rate_limits.hits + 1 ELSE 1 END,
         window_start = excluded.window_start
       RETURNING hits`
    )
    .bind(key, windowStart)
    .first<{ hits: number }>();
  // Old windows are dead weight; sweep now and then rather than on a cron.
  if (Math.random() < 0.02) await db.prepare("DELETE FROM rate_limits WHERE window_start < ?").bind(windowStart - 86_400).run();
  return Number(row?.hits ?? 1) <= limit;
}

// ─── shapes ──────────────────────────────────────────────────────────────────

function wire(r: Record<string, any>) {
  let items: unknown = [];
  try {
    items = JSON.parse(r.items);
  } catch {
    items = [];
  }
  return {
    id: r.id,
    seq: Number(r.seq),
    source: r.source,
    externalId: r.external_id ?? null,
    kind: r.kind,
    tableId: r.table_id ?? null,
    tableLabel: r.table_label ?? null,
    customerName: r.customer_name ?? null,
    customerPhone: r.customer_phone ?? null,
    address: r.address ?? null,
    note: r.note ?? null,
    items,
    total: Number(r.total) || 0,
    status: r.status,
    reason: r.reason ?? null,
    createdAt: r.created_at,
  };
}

// ─── guests ──────────────────────────────────────────────────────────────────

export async function placeGuestOrder(slug: string, body: Record<string, any>, ip: string, dbs: Array<[string, D1Database]>, origin: string, nowMs = Date.now()) {
  const found = await findOutlet(slug, dbs);
  const outlet = found?.outlet;
  if (!found || !outlet?.menu_public || !outlet.ordering_enabled) throw new CloudError("Ordering is not open right now. Please ask the staff.", 404);
  const db = found.db;
  const tenant = Number(outlet.tenant_id);

  const token = clean(body.t, 40);
  const table = token
    ? await db.prepare("SELECT table_id, label FROM cloud_tables WHERE tenant_id = ? AND token = ?").bind(tenant, token).first<{ table_id: number; label: string }>()
    : null;
  if (!table) throw new CloudError("This QR code is no longer valid. Please ask the staff for a new one.", 403);

  const name = clean(body.name, 60);
  const phone = clean(body.phone, 20);
  const digits = phone.replace(/\D/g, "");
  if (!name) throw new CloudError("Enter your name.");
  if (digits.length < 10 || digits.length > 13) throw new CloudError("Enter a 10-digit mobile number.");

  // Each line is an item with the add-ons chosen for it. Lines are checked one
  // by one against the menu this outlet synced, then merged per item: the
  // till bills "2 x Margherita" and "2 x + Olives" as two lines.
  type Line = { id: number; qty: number; addons: number[] };
  const lines: Line[] = [];
  for (const it of Array.isArray(body.items) ? body.items.slice(0, 100) : []) {
    const id = Math.trunc(Number(it?.id));
    const qty = Math.trunc(Number(it?.qty));
    if (!(id > 0) || !(qty > 0)) continue;
    const addons = [...new Set((Array.isArray(it?.addons) ? it.addons.slice(0, 30) : []).map((v: unknown) => Math.trunc(Number(v))).filter((v: number) => v > 0))] as number[];
    lines.push({ id, qty, addons });
  }
  if (!lines.length) throw new CloudError("Add at least one item.");
  const wanted = new Map<number, number>();
  for (const l of lines) {
    wanted.set(l.id, (wanted.get(l.id) || 0) + l.qty);
    for (const a of l.addons) wanted.set(a, (wanted.get(a) || 0) + l.qty);
  }
  if (wanted.size > LIMITS.maxLines) throw new CloudError(`At most ${LIMITS.maxLines} different items per order.`);
  const units = lines.reduce((a, l) => a + l.qty, 0);
  if (lines.some((l) => l.qty > LIMITS.maxQtyPerLine) || units > LIMITS.maxUnits) {
    throw new CloudError(`That is a large order. Please order up to ${LIMITS.maxUnits} items here, or ask the staff.`);
  }
  const menu = await db
    .prepare(`SELECT item_id, name, price, available, is_addon, options FROM cloud_menu_items WHERE tenant_id = ? AND item_id IN (SELECT value FROM json_each(?))`)
    .bind(tenant, JSON.stringify([...wanted.keys()]))
    .all<{ item_id: number; name: string; price: number; available: number; is_addon: number; options: string | null }>();
  const byId = new Map((menu.results || []).map((r) => [Number(r.item_id), r]));
  // Add-ons this outlet can serve now, to tell "choose one" from "none left".
  const optionIds = [...new Set(lines.flatMap((l) => readOptions(byId.get(l.id)?.options ?? null).flatMap((g) => g.ids)))];
  const optionRows = optionIds.length
    ? await db
        .prepare(`SELECT item_id FROM cloud_menu_items WHERE tenant_id = ? AND is_addon = 1 AND available = 1 AND item_id IN (SELECT value FROM json_each(?))`)
        .bind(tenant, JSON.stringify(optionIds))
        .all<{ item_id: number }>()
    : { results: [] as { item_id: number }[] };
  const availableAddons = new Set((optionRows.results || []).map((r) => Number(r.item_id)));
  const stale = () => new CloudError("Something in your order is no longer on the menu. Please refresh the page.", 409);
  for (const l of lines) {
    const m = byId.get(l.id);
    // An add-on is only ever ordered with the item it goes on.
    if (!m || m.is_addon) throw stale();
    if (!m.available) throw new CloudError(`${m.name} just sold out. Please remove it.`, 409);
    const groups = readOptions(m.options);
    // A required choice with nothing left to choose from: the item cannot be made.
    for (const g of groups) {
      if (g.min > 0 && g.ids.filter((id) => availableAddons.has(id)).length < g.min) throw new CloudError(`${m.name} is not available right now. Please remove it.`, 409);
    }
    for (const a of l.addons) {
      const extra = byId.get(a);
      if (!extra || !extra.is_addon || !groups.some((g) => g.ids.includes(a))) throw stale();
      if (!extra.available) throw new CloudError(`${extra.name} is not available right now. Please remove it.`, 409);
    }
    for (const g of groups) {
      const picked = l.addons.filter((a) => g.ids.includes(a)).length;
      if (picked < g.min) throw new CloudError(g.min === 1 ? `Choose one from ${g.name} for ${m.name}.` : `Choose at least ${g.min} from ${g.name} for ${m.name}.`);
      if (g.max && picked > g.max) throw new CloudError(g.max === 1 ? `Choose only one from ${g.name} for ${m.name}.` : `Choose up to ${g.max} from ${g.name} for ${m.name}.`);
    }
  }
  const items = [];
  for (const [id, qty] of wanted) {
    const m = byId.get(id)!;
    items.push({ itemId: id, name: m.is_addon ? `+ ${m.name}` : m.name, qty, price: Number(m.price) || 0 });
  }
  const total = Math.round(items.reduce((a, i) => a + i.qty * i.price, 0) * 100) / 100;
  if (total > LIMITS.maxAmount) throw new CloudError("That is a large order. Please order it with the staff.");

  // Counted only now, so a mistyped phone number or a sold-out item does not
  // use up the guest's allowance.
  const ipKey = (await sha256Hex(`${tenant}|${ip || "unknown"}`)).slice(0, 20);
  const allowed =
    (await hit(db, `ip:${tenant}:${ipKey}`, LIMITS.ipPer10Min, 600, nowMs)) &&
    (await hit(db, `tbl:${tenant}:${table.table_id}`, LIMITS.tablePer10Min, 600, nowMs)) &&
    (await hit(db, `out:${tenant}`, LIMITS.outletPerHour, 3600, nowMs));
  if (!allowed) throw new CloudError("Too many orders from here in a short time. Please wait a few minutes or ask the staff.", 429);

  const open = await db
    .prepare("SELECT COUNT(*) AS n FROM online_orders WHERE tenant_id = ? AND table_id = ? AND status = 'pending'")
    .bind(tenant, table.table_id)
    .first<{ n: number }>();
  if (Number(open?.n) >= LIMITS.openPerTable) throw new CloudError("This table already has orders waiting. The staff will be with you shortly.", 429);

  const id = newOrderId();
  const key = randomToken(12);
  await db
    .prepare(
      `INSERT INTO online_orders (id, tenant_id, seq, source, kind, table_id, table_label, customer_name, customer_phone, note, items, total, guest_key)
       VALUES (?, ?, ${NEXT_SEQ}, 'qr', 'dine-in', ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(id, tenant, tenant, table.table_id, table.label, name, phone, clean(body.note, 200) || null, JSON.stringify(items), total, key)
    .run();
  return { success: true, id, statusUrl: `${origin}/o/${encodeURIComponent(slug)}/${id}?k=${key}` };
}

async function findGuestOrder(slug: string, id: string, key: string, dbs: Array<[string, D1Database]>) {
  const found = await findOutlet(slug, dbs);
  if (!found) return null;
  const row = await found.db
    .prepare("SELECT * FROM online_orders WHERE id = ? AND tenant_id = ?")
    .bind(clean(id, 40), found.outlet.tenant_id)
    .first<Record<string, any>>();
  if (!row || !row.guest_key || !safeEqualText(String(row.guest_key), clean(key, 40))) return null;
  return { outlet: found.outlet, row };
}

function guestView(row: Record<string, any>, nowMs: number) {
  const created = Date.parse(`${String(row.created_at).replace(" ", "T")}Z`);
  const stale = row.status === "pending" && nowMs - created > LIMITS.claimHours * 3_600_000;
  return {
    success: true,
    status: row.status,
    label: GUEST_LABEL[row.status] || row.status,
    reason: row.reason ?? null,
    stale,
    updatedAt: row.updated_at,
  };
}

export async function guestOrderStatus(slug: string, id: string, key: string, dbs: Array<[string, D1Database]>, nowMs = Date.now()) {
  const found = await findGuestOrder(slug, id, key, dbs);
  if (!found) throw new CloudError("Order not found.", 404);
  return guestView(found.row, nowMs);
}

export async function guestOrderPage(slug: string, id: string, key: string, dbs: Array<[string, D1Database]>, nowMs = Date.now()) {
  const found = await findGuestOrder(slug, id, key, dbs);
  if (!found) return html(notFoundPage("We could not find that order."), 404);
  return html(orderStatusPage(found.outlet, wire(found.row), guestView(found.row, nowMs), slug, clean(key, 40)));
}

// ─── delivery-app webhook ────────────────────────────────────────────────────

export async function receiveHook(providerId: string, slug: string, rawBody: string, headers: Headers, dbs: Array<[string, D1Database]>, nowMs = Date.now()): Promise<{ status: number; body: Record<string, unknown> }> {
  const provider = getProvider(clean(providerId, 30).toLowerCase());
  if (!provider) return { status: 404, body: { success: false, message: "Unknown provider." } };
  if (!provider.ready) return { status: 501, body: { success: false, message: `${provider.label} is not connected yet (awaiting partner API access).` } };
  const found = await findOutlet(slug, dbs);
  if (!found || !found.outlet.hook_secret) return { status: 404, body: { success: false, message: "Unknown outlet." } };
  if (rawBody.length > LIMITS.maxHookBytes) return { status: 413, body: { success: false, message: "Body too large." } };
  if (!(await provider.verify({ headers, rawBody, secret: String(found.outlet.hook_secret), nowMs }))) {
    return { status: 401, body: { success: false, message: "Bad signature." } };
  }
  const db = found.db;
  const tenant = Number(found.outlet.tenant_id);
  if (!(await hit(db, `hook:${tenant}`, LIMITS.hooksPerHour, 3600, nowMs))) return { status: 429, body: { success: false, message: "Too many requests." } };

  let event;
  try {
    event = provider.parse(rawBody);
  } catch (err) {
    if (err instanceof ProviderError) return { status: err.status, body: { success: false, message: err.message } };
    throw err;
  }

  if (event.type === "cancel") {
    const res = await db
      .prepare(
        `UPDATE online_orders SET status = 'cancelled', reason = ?, seq = ${NEXT_SEQ}, updated_at = datetime('now')
         WHERE tenant_id = ? AND source = ? AND external_id = ? AND status NOT IN ('completed', 'rejected', 'cancelled')`
      )
      .bind(event.reason || `Cancelled on ${provider.label}`, tenant, tenant, provider.id, event.externalId)
      .run();
    return { status: 200, body: { success: true, cancelled: Number(res.meta?.changes || 0) > 0 } };
  }

  const o = event.order;
  const id = newOrderId();
  await db
    .prepare(
      `INSERT INTO online_orders (id, tenant_id, seq, source, external_id, kind, customer_name, customer_phone, address, note, items, total)
       VALUES (?, ?, ${NEXT_SEQ}, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (tenant_id, source, external_id) DO NOTHING`
    )
    .bind(
      id, tenant, tenant, provider.id, o.externalId, o.kind, o.customerName, o.customerPhone, o.address, o.note,
      JSON.stringify(o.items.map((i) => ({ itemId: i.itemId, ref: i.externalId, name: i.name, qty: i.qty, price: i.price, note: i.note }))),
      o.total
    )
    .run();
  const stored = await db
    .prepare("SELECT id FROM online_orders WHERE tenant_id = ? AND source = ? AND external_id = ?")
    .bind(tenant, provider.id, o.externalId)
    .first<{ id: string }>();
  return { status: 200, body: { success: true, id: stored?.id, duplicate: stored?.id !== id } };
}

// ─── till ────────────────────────────────────────────────────────────────────

async function outletSlug(db: D1Database, tenantRowId: number) {
  const o = await db.prepare("SELECT slug FROM cloud_outlets WHERE tenant_id = ?").bind(tenantRowId).first<{ slug: string }>();
  if (!o) throw new CloudError("Turn on cloud sync and let the till sync once first.", 409);
  return o.slug;
}

/** The till sends its tables; new tables get a random token. Returns the QR URLs. */
export async function syncTables(db: D1Database, env: CloudEnv, product: string, body: Record<string, any>, origin: string) {
  const { tenantRowId } = await authTill(db, env, product, body.lease);
  const slug = await outletSlug(db, tenantRowId);
  const list = (Array.isArray(body.tables) ? body.tables.slice(0, 300) : [])
    .map((t: any) => ({ id: Math.trunc(Number(t?.id)), label: clean(t?.label, 40) }))
    .filter((t: any) => t.id > 0 && t.label);
  if (body.rotate === true) await db.prepare("DELETE FROM cloud_tables WHERE tenant_id = ?").bind(tenantRowId).run();
  await db
    .prepare("DELETE FROM cloud_tables WHERE tenant_id = ? AND table_id NOT IN (SELECT value FROM json_each(?))")
    .bind(tenantRowId, JSON.stringify(list.map((t: any) => t.id)))
    .run();
  const existing = await db.prepare("SELECT table_id, token FROM cloud_tables WHERE tenant_id = ?").bind(tenantRowId).all<{ table_id: number; token: string }>();
  const tokens = new Map((existing.results || []).map((r) => [Number(r.table_id), r.token]));
  const rows = list.map((t: any) => ({ ...t, token: tokens.get(t.id) || randomToken(10) }));
  if (rows.length) {
    await db
      .prepare(
        `INSERT INTO cloud_tables (tenant_id, table_id, label, token)
         SELECT ?, json_extract(value, '$.id'), json_extract(value, '$.label'), json_extract(value, '$.token') FROM json_each(?) WHERE true
         ON CONFLICT (tenant_id, table_id) DO UPDATE SET label = excluded.label`
      )
      .bind(tenantRowId, JSON.stringify(rows))
      .run();
  }
  return {
    success: true,
    tables: rows.map((r: any) => ({ id: r.id, label: r.label, url: `${origin}/m/${slug}?t=${r.token}` })),
  };
}

/**
 * One round trip per poll: the till's status changes go up, new or changed
 * orders (seq > since) and any pending chain-menu push come down.
 */
export async function pollOrders(db: D1Database, env: CloudEnv, product: string, body: Record<string, any>) {
  const { tenantRowId, till } = await authTill(db, env, product, body.lease);

  const results = [];
  for (const u of Array.isArray(body.updates) ? body.updates.slice(0, 50) : []) {
    const id = clean(u?.id, 40);
    const to = clean(u?.status, 20);
    const row = await db
      .prepare("SELECT status, claimed_till FROM online_orders WHERE id = ? AND tenant_id = ?")
      .bind(id, tenantRowId)
      .first<{ status: string; claimed_till: string | null }>();
    if (!row) {
      results.push({ id, ok: false, message: "Unknown order." });
      continue;
    }
    if (row.claimed_till && row.claimed_till !== till) {
      results.push({ id, ok: false, status: row.status, message: "Another till has this order." });
      continue;
    }
    if (!canMove(row.status, to)) {
      results.push({ id, ok: false, status: row.status, message: `Cannot change a ${row.status} order to ${to}.` });
      continue;
    }
    if (row.status !== to) {
      await db
        .prepare("UPDATE online_orders SET status = ?, reason = COALESCE(?, reason), claimed_till = COALESCE(claimed_till, ?), updated_at = datetime('now') WHERE id = ? AND tenant_id = ? AND status = ?")
        .bind(to, clean(u?.reason, 200) || null, till, id, tenantRowId, row.status)
        .run();
    }
    results.push({ id, ok: true, status: to });
  }

  for (const d of Array.isArray(body.menuPushDecisions) ? body.menuPushDecisions.slice(0, 5) : []) {
    const status = d?.status === "applied" ? "applied" : d?.status === "declined" ? "declined" : null;
    if (!status) continue;
    await db
      .prepare("UPDATE menu_pushes SET status = ?, decided_at = datetime('now') WHERE snapshot_id = ? AND target_tenant_id = ? AND status = 'pending'")
      .bind(status, Math.trunc(Number(d.id)), tenantRowId)
      .run();
  }

  let orders: ReturnType<typeof wire>[] = [];
  const since = Math.max(0, Math.trunc(Number(body.since) || 0));
  if (body.receiveOrders !== false) {
    // Claim fresh pending orders for this till, so a second till never gets them.
    await db
      .prepare(
        `UPDATE online_orders SET claimed_till = ?
         WHERE tenant_id = ? AND claimed_till IS NULL AND status = 'pending' AND created_at > datetime('now', ?)`
      )
      .bind(till, tenantRowId, `-${LIMITS.claimHours} hours`)
      .run();
    const rows = await db
      .prepare("SELECT * FROM online_orders WHERE tenant_id = ? AND seq > ? AND claimed_till = ? ORDER BY seq LIMIT 50")
      .bind(tenantRowId, since, till)
      .all<Record<string, any>>();
    orders = (rows.results || []).map(wire);
  }

  const push = await db
    .prepare(
      `SELECT p.snapshot_id AS id, s.source_name, s.created_at FROM menu_pushes p JOIN menu_snapshots s ON s.id = p.snapshot_id
       WHERE p.target_tenant_id = ? AND p.status = 'pending' ORDER BY p.snapshot_id DESC LIMIT 1`
    )
    .bind(tenantRowId)
    .first<{ id: number; source_name: string | null; created_at: string }>();
  let menuPush = null;
  if (push) {
    menuPush = { id: Number(push.id), fromName: push.source_name, createdAt: push.created_at } as Record<string, unknown>;
    // The till says which push it already holds, so the items travel once.
    if (Math.trunc(Number(body.knownMenuPush)) !== Number(push.id)) {
      const s = await db.prepare("SELECT items FROM menu_snapshots WHERE id = ?").bind(push.id).first<{ items: string }>();
      menuPush.items = JSON.parse(s?.items || "[]");
    }
  }

  return { success: true, orders, seq: orders.length ? orders[orders.length - 1].seq : since, results, menuPush };
}

/** Delivery inbox switch: the per-outlet webhook secret and URLs. */
export async function setHookSecret(db: D1Database, env: CloudEnv, product: string, body: Record<string, any>, origin: string) {
  const { tenantRowId } = await authTill(db, env, product, body.lease);
  const slug = await outletSlug(db, tenantRowId);
  const action = ["enable", "rotate", "disable", "get"].includes(body.action) ? body.action : "get";
  const row = await db.prepare("SELECT hook_secret FROM cloud_outlets WHERE tenant_id = ?").bind(tenantRowId).first<{ hook_secret: string | null }>();
  let secret = row?.hook_secret || null;
  if (action === "disable") secret = null;
  if (action === "rotate" || (action === "enable" && !secret)) secret = `whsec_${randomToken(24)}`;
  if (secret !== (row?.hook_secret || null)) {
    await db.prepare("UPDATE cloud_outlets SET hook_secret = ?, updated_at = datetime('now') WHERE tenant_id = ?").bind(secret, tenantRowId).run();
  }
  return {
    success: true,
    enabled: Boolean(secret),
    secret,
    providers: listProviders().map((p) => ({ id: p.id, label: p.label, ready: p.ready, url: `${origin}/hooks/orders/${p.id}/${slug}` })),
  };
}

// ─── owner: central menu ─────────────────────────────────────────────────────

/**
 * Copy one outlet's menu to others of the same owner. Stores a snapshot and a
 * pending push per target; each target till applies it only after staff
 * confirm. Limits: same edition only (each edition is its own database), at
 * most 2000 items, items are matched by name on the till and never deleted.
 */
export async function ownerMenuPush(env: CloudEnv, token: string, body: Record<string, any>, dbFor: (p: string) => D1Database | null) {
  const s = await readSession(env, token);
  const fromRef = Math.trunc(Number(body.from));
  const from = s.outlets[fromRef];
  if (!from) throw new CloudError("Pick the outlet to copy the menu from.");
  const refs = [...new Set((Array.isArray(body.to) ? body.to : []).map((r: unknown) => Math.trunc(Number(r))))].filter((r) => r !== fromRef && s.outlets[r as number]) as number[];
  if (!refs.length) throw new CloudError("Pick at least one outlet to send the menu to.");
  const db = dbFor(from.p);
  if (!db) throw new CloudError("That outlet is not available.", 404);

  const rows = await db
    .prepare(
      `SELECT name, category, category_order AS categoryOrder, price, veg, is_on AS isOn, tax_rate AS taxRate
       FROM cloud_menu_items WHERE tenant_id = ? AND is_addon = 0 ORDER BY category_order, category, name LIMIT ?`
    )
    .bind(from.t, LIMITS.maxSnapshotItems + 1)
    .all<Record<string, any>>();
  const items = (rows.results || []).map((r) => ({ ...r, price: Number(r.price), veg: Boolean(r.veg), isOn: Boolean(r.isOn), taxRate: r.taxRate === null ? null : Number(r.taxRate) }));
  if (!items.length) throw new CloudError("That outlet has not synced its menu yet.", 409);
  if (items.length > LIMITS.maxSnapshotItems) throw new CloudError(`Menus over ${LIMITS.maxSnapshotItems} items cannot be copied.`);
  const source = await db.prepare("SELECT name FROM cloud_outlets WHERE tenant_id = ?").bind(from.t).first<{ name: string | null }>();

  const snap = await db
    .prepare("INSERT INTO menu_snapshots (owner_email, source_tenant_id, source_name, items) VALUES (?, ?, ?, ?) RETURNING id")
    .bind(s.email, from.t, source?.name || null, JSON.stringify(items))
    .first<{ id: number }>();
  const results = [];
  for (const ref of refs) {
    const target = s.outlets[ref];
    if (target.p !== from.p) {
      results.push({ ref, sent: false, message: "Different edition; copy menus within one edition only." });
      continue;
    }
    await db.prepare("UPDATE menu_pushes SET status = 'superseded', decided_at = datetime('now') WHERE target_tenant_id = ? AND status = 'pending'").bind(target.t).run();
    await db.prepare("INSERT INTO menu_pushes (snapshot_id, target_tenant_id) VALUES (?, ?)").bind(snap?.id, target.t).run();
    results.push({ ref, sent: true });
  }
  return { success: true, snapshotId: snap?.id, items: items.length, results };
}
