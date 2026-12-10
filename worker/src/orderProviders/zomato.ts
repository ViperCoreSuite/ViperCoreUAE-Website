/**
 * Zomato — STUB, awaiting partner API docs.
 *
 * Zomato only connects approved POS integration partners, and the webhook
 * format, signature scheme and status call-backs are shared under that
 * agreement. Until then this adapter refuses everything (the route answers
 * 501), and staff enter Zomato orders with the till's "Add order" form.
 *
 * When the docs arrive: implement verify() with Zomato's signature scheme,
 * map their payload to NormalisedOrder in parse(), flip `ready` to true, and
 * add fixtures from their sandbox to test/orders.test.ts.
 */
import { ProviderError, type OrderProvider, type ProviderEvent } from "./types";

export const zomatoProvider: OrderProvider = {
  id: "zomato",
  label: "Zomato",
  ready: false,
  async verify() {
    return false;
  },
  parse(): ProviderEvent {
    throw new ProviderError("Zomato integration is awaiting partner API access.", 501);
  },
};
