/**
 * Delivery-app order providers: the adapter interface.
 *
 * Every provider (a delivery app, an aggregator, or our own generic format)
 * turns its webhook into ONE normalised shape that is stored in
 * `online_orders` with `source` = provider id. The till never sees a
 * provider's own format, so adding a provider never touches the till.
 *
 * Route: POST /hooks/orders/:provider/:outletSlug
 *   1. getProvider(:provider)     unknown -> 404; `ready: false` -> 501
 *   2. the outlet's hook secret   none (delivery inbox off) -> 404
 *   3. provider.verify(...)       false -> 401 (nothing is parsed or stored)
 *   4. provider.parse(rawBody)    ProviderError -> its status (400 by default)
 *   5. store / cancel             idempotent on (outlet, provider, externalId)
 *
 * To add a provider: implement OrderProvider in its own file, register it in
 * ./index.ts, and add tests next to test/orders.test.ts. Keep `verify`
 * constant-time and reject stale timestamps so a captured request cannot be
 * replayed.
 */

export type OrderKind = "delivery" | "take-away";

export interface NormalisedItem {
  /** ViperCore menu item id (the till's FoodItem id), when the provider knows it. */
  itemId: number | null;
  /** The provider's own id for the item, kept for reference. */
  externalId: string | null;
  name: string;
  qty: number;
  /** Unit price the customer was charged on the provider. */
  price: number;
  note: string | null;
}

export interface NormalisedOrder {
  /** The provider's order id. Re-delivery of the same id is a no-op. */
  externalId: string;
  kind: OrderKind;
  customerName: string;
  customerPhone: string | null;
  address: string | null;
  note: string | null;
  items: NormalisedItem[];
  total: number;
  placedAt: string | null;
}

export type ProviderEvent =
  | { type: "order"; order: NormalisedOrder }
  | { type: "cancel"; externalId: string; reason: string | null };

export interface VerifyInput {
  headers: Headers;
  rawBody: string;
  /** The outlet's webhook secret (cloud_outlets.hook_secret). */
  secret: string;
  nowMs: number;
}

export interface OrderProvider {
  /** Stored as online_orders.source and used in the URL. Lowercase, no spaces. */
  readonly id: string;
  /** Shown to staff in the till inbox. */
  readonly label: string;
  /** false = stub awaiting the partner's API docs; the route answers 501. */
  readonly ready: boolean;
  /** Authenticate the request. Must not throw for a bad signature; return false. */
  verify(input: VerifyInput): Promise<boolean>;
  /** Turn the verified body into a normalised event. Throw ProviderError on bad input. */
  parse(rawBody: string): ProviderEvent;
}

export class ProviderError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

const enc = new TextEncoder();

export async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(message)));
  return [...sig].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Constant-time comparison of two strings (length leak only). */
export function safeEqualText(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export const clip = (v: unknown, max: number) => String(v ?? "").trim().slice(0, max);
