import { NextResponse, type NextRequest } from "next/server.js";
import { paymentProxyFromHTTPServer, withX402FromHTTPServer } from "@x402/next";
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

function setup(
  routes: RoutesConfig,
  server: x402ResourceServer,
  levyrail: LevyrailOptions<NextRequest>,
) {
  attachLevyrail(server, levyrail);
  const http = new x402HTTPResourceServer(server, routes);
  levyrail.tax?.install(server, http);
  const blocked = (state: RequestState): NextResponse | undefined => {
    if (state.tax?.kind !== "blocked" || levyrail.tax === undefined) return undefined;
    const b = levyrail.tax.blockedResponse(state.tax);
    return new NextResponse(b.body, { status: b.status, headers: b.headers });
  };
  return { http, blocked };
}

/**
 * `@x402/next` `withX402` (App Router route handler), plus reporting of every successful
 * settlement to Levyrail and, with `levyrail.tax`, a tax quote before every 402.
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
  const { http, blocked } = setup(routes, server, levyrail);
  const guarded = async (request: NextRequest): Promise<NextResponse<T>> => {
    const st = requestStore.getStore() as RequestState | undefined;
    const b = st === undefined ? undefined : blocked(st);
    return b === undefined ? routeHandler(request) : (b as NextResponse<T>);
  };
  const inner = withX402FromHTTPServer(
    guarded,
    http,
    paywallConfig,
    paywall,
    syncFacilitatorOnStart,
  );
  return (request) =>
    requestStore.run({ req: request, wrapped: true } satisfies RequestState, () => inner(request));
}

/** `@x402/next` `paymentProxy` (Next.js proxy/middleware), plus reporting and tax quotes. */
export function paymentProxy(
  routes: RoutesConfig,
  server: x402ResourceServer,
  levyrail: LevyrailOptions<NextRequest>,
  paywallConfig?: PaywallConfig,
  paywall?: PaywallProvider,
  syncFacilitatorOnStart?: boolean,
): (req: NextRequest) => Promise<NextResponse> {
  const { http, blocked } = setup(routes, server, levyrail);
  const inner = paymentProxyFromHTTPServer(http, paywallConfig, paywall, syncFacilitatorOnStart);
  return (req) => {
    const state: RequestState = { req, wrapped: true };
    return requestStore.run(state, async () => {
      // @x402/next's types name `next/server` without an extension; pin the type here.
      const res = (await inner(req)) as NextResponse;
      return blocked(state) ?? res;
    });
  };
}
