import type { Context, MiddlewareHandler } from "hono";
import { paymentMiddlewareFromHTTPServer } from "@x402/hono";
import {
  type PaywallConfig,
  type PaywallProvider,
  type RoutesConfig,
  x402HTTPResourceServer,
  type x402ResourceServer,
} from "@x402/core/server";
import { type LevyrailOptions, attachLevyrail } from "./levyrail.js";
import { requestStore } from "./store.js";
import type { RequestState } from "./tax.js";

/**
 * `@x402/hono` `paymentMiddleware`, plus reporting of every successful settlement to Levyrail
 * and, with `levyrail.tax`, a tax quote before every 402. `getCountry` receives the Hono `Context`.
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
  const http = new x402HTTPResourceServer(server, routes);
  levyrail.tax?.install(server, http);
  const inner = paymentMiddlewareFromHTTPServer(
    http,
    paywallConfig,
    paywall,
    syncFacilitatorOnStart,
  );
  return (c, next) => {
    const state: RequestState = { req: c, wrapped: true };
    return requestStore.run(state, () =>
      inner(c, async () => {
        if (state.tax?.kind === "blocked" && levyrail.tax !== undefined) {
          const b = levyrail.tax.blockedResponse(state.tax);
          c.res = new Response(b.body, { status: b.status, headers: b.headers });
          return;
        }
        await next();
      }),
    );
  };
}
