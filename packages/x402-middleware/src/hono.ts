import type { Context, MiddlewareHandler } from "hono";
import { paymentMiddleware as x402PaymentMiddleware } from "@x402/hono";
import type {
  PaywallConfig,
  PaywallProvider,
  RoutesConfig,
  x402ResourceServer,
} from "@x402/core/server";
import { type LevyrailOptions, attachLevyrail, requestStore } from "./levyrail.js";

/**
 * `@x402/hono` `paymentMiddleware`, plus reporting of every successful settlement to Levyrail.
 * `getCountry` receives the Hono `Context`.
 */
export function paymentMiddleware(
  routes: RoutesConfig,
  server: x402ResourceServer,
  levyrail: LevyrailOptions<Context>,
  paywallConfig?: PaywallConfig,
  paywall?: PaywallProvider,
  syncFacilitatorOnStart?: boolean,
): MiddlewareHandler {
  attachLevyrail(server, levyrail);
  const inner = x402PaymentMiddleware(
    routes,
    server,
    paywallConfig,
    paywall,
    syncFacilitatorOnStart,
  );
  return (c, next) => requestStore.run(c, () => inner(c, next));
}
