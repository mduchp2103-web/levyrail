import type { NextRequest, NextResponse } from "next/server.js";
import { paymentProxy as x402PaymentProxy, withX402 as x402WithX402 } from "@x402/next";
import type {
  PaywallConfig,
  PaywallProvider,
  RoutesConfig,
  x402ResourceServer,
} from "@x402/core/server";
import { type LevyrailOptions, attachLevyrail, requestStore } from "./levyrail.js";

/**
 * `@x402/next` `withX402` (App Router route handler), plus reporting of every successful
 * settlement to Levyrail. `getCountry` receives the `NextRequest`.
 */
export function withX402<T = unknown>(
  routeHandler: (request: NextRequest) => Promise<NextResponse<T>>,
  routes: RoutesConfig,
  server: x402ResourceServer,
  levyrail: LevyrailOptions<NextRequest>,
  paywallConfig?: PaywallConfig,
  paywall?: PaywallProvider,
  syncFacilitatorOnStart?: boolean,
): (request: NextRequest) => Promise<NextResponse<T>> {
  attachLevyrail(server, levyrail);
  const inner = x402WithX402(
    routeHandler,
    routes,
    server,
    paywallConfig,
    paywall,
    syncFacilitatorOnStart,
  );
  return (request) => requestStore.run(request, () => inner(request));
}

/** `@x402/next` `paymentProxy` (Next.js proxy/middleware), plus reporting to Levyrail. */
export function paymentProxy(
  routes: RoutesConfig,
  server: x402ResourceServer,
  levyrail: LevyrailOptions<NextRequest>,
  paywallConfig?: PaywallConfig,
  paywall?: PaywallProvider,
  syncFacilitatorOnStart?: boolean,
): (req: NextRequest) => Promise<NextResponse> {
  attachLevyrail(server, levyrail);
  const inner = x402PaymentProxy(routes, server, paywallConfig, paywall, syncFacilitatorOnStart);
  return (req) => requestStore.run(req, () => inner(req));
}
