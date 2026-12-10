/** Registered order providers. See ./types.ts for the adapter interface. */
import { genericProvider } from "./generic";
import { swiggyProvider } from "./swiggy";
import { zomatoProvider } from "./zomato";
import type { OrderProvider } from "./types";

const PROVIDERS: Record<string, OrderProvider> = {
  [genericProvider.id]: genericProvider,
  [swiggyProvider.id]: swiggyProvider,
  [zomatoProvider.id]: zomatoProvider,
};

export function getProvider(id: string): OrderProvider | null {
  return Object.prototype.hasOwnProperty.call(PROVIDERS, id) ? PROVIDERS[id] : null;
}

export function listProviders(): OrderProvider[] {
  return Object.values(PROVIDERS);
}

export * from "./types";
