/**
 * The generic provider: ViperCore's own webhook format. Use it for any
 * integration we control (an aggregator middleware, a website, a test rig).
 *
 * Signature header (Stripe-style, so a replay is refused):
 *   X-ViperCore-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, `${t}.${rawBody}`)>
 * Requests more than 5 minutes old (or ahead) are refused.
 *
 * Body:
 *   { "event": "order.created",
 *     "order": { "id": "A-1001", "type": "delivery" | "take-away",
 *                "customer": { "name": "Asha", "phone": "+91 98765 43210" },
 *                "address": "12 MG Road", "note": "No onion",
 *                "items": [ { "id": 12, "ref": "sku-12", "name": "Masala Dosa", "qty": 2, "price": 90, "note": "" } ],
 *                "total": 180, "placedAt": "2026-12-11T12:00:00Z" } }
 *   { "event": "order.cancelled", "order": { "id": "A-1001" }, "reason": "Customer cancelled" }
 *
 * items[].id is the ViperCore menu item id when the sender knows it; otherwise
 * the till matches the item by name.
 */
import { clip, hmacSha256Hex, ProviderError, safeEqualText, type NormalisedItem, type OrderProvider, type ProviderEvent } from "./types";

export const SIGNATURE_HEADER = "X-ViperCore-Signature";
export const TOLERANCE_SECONDS = 300;
const MAX_LINES = 60;

/** Build the header value a sender must attach (used by tests and docs). */
export async function signGeneric(secret: string, rawBody: string, unixSeconds: number): Promise<string> {
  return `t=${unixSeconds},v1=${await hmacSha256Hex(secret, `${unixSeconds}.${rawBody}`)}`;
}

function parseHeader(value: string): { t: number; v1: string } | null {
  const parts = Object.fromEntries(
    value.split(",").map((kv) => {
      const i = kv.indexOf("=");
      return i < 0 ? [kv.trim(), ""] : [kv.slice(0, i).trim(), kv.slice(i + 1).trim()];
    })
  );
  const t = Number(parts.t);
  if (!Number.isInteger(t) || !/^[0-9a-f]{64}$/.test(parts.v1 || "")) return null;
  return { t, v1: parts.v1 };
}

function money(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : NaN;
}

export const genericProvider: OrderProvider = {
  id: "generic",
  label: "Online",
  ready: true,

  async verify({ headers, rawBody, secret, nowMs }) {
    const h = parseHeader(headers.get(SIGNATURE_HEADER) || "");
    if (!h || !secret) return false;
    if (Math.abs(nowMs / 1000 - h.t) > TOLERANCE_SECONDS) return false;
    const expected = await hmacSha256Hex(secret, `${h.t}.${rawBody}`);
    return safeEqualText(expected, h.v1);
  },

  parse(rawBody): ProviderEvent {
    let body: any;
    try {
      body = JSON.parse(rawBody);
    } catch {
      throw new ProviderError("Body is not JSON.");
    }
    const o = body?.order;
    const externalId = clip(o?.id, 64);
    if (!externalId) throw new ProviderError("order.id is required.");

    if (body?.event === "order.cancelled") {
      return { type: "cancel", externalId, reason: clip(body.reason, 200) || null };
    }
    if (body?.event !== "order.created") throw new ProviderError("Unknown event.");

    const kind = o.type === "take-away" ? "take-away" : o.type === "delivery" ? "delivery" : null;
    if (!kind) throw new ProviderError("order.type must be delivery or take-away.");
    const raw = Array.isArray(o.items) ? o.items : [];
    if (!raw.length || raw.length > MAX_LINES) throw new ProviderError(`An order needs 1 to ${MAX_LINES} items.`);
    const items: NormalisedItem[] = raw.map((it: any) => {
      const qty = Number(it?.qty);
      const price = money(it?.price);
      const name = clip(it?.name, 80);
      const itemId = Number.isInteger(Number(it?.id)) && Number(it.id) > 0 ? Number(it.id) : null;
      if (!name || !Number.isInteger(qty) || qty < 1 || qty > 99 || !Number.isFinite(price)) {
        throw new ProviderError("Each item needs a name, a whole qty from 1 to 99 and a price.");
      }
      return { itemId, externalId: clip(it?.ref, 64) || null, name, qty, price, note: clip(it?.note, 120) || null };
    });
    const computed = Math.round(items.reduce((a, i) => a + i.qty * i.price, 0) * 100) / 100;
    const total = o.total === undefined ? computed : money(o.total);
    if (!Number.isFinite(total)) throw new ProviderError("order.total is not a number.");

    return {
      type: "order",
      order: {
        externalId,
        kind,
        customerName: clip(o.customer?.name, 60) || "Online customer",
        customerPhone: clip(o.customer?.phone, 20) || null,
        address: clip(o.address, 240) || null,
        note: clip(o.note, 240) || null,
        items,
        total,
        placedAt: clip(o.placedAt, 30) || null,
      },
    };
  },
};
