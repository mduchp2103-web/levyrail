import type { NextFunction, Request, Response } from "express";
import { paymentMiddlewareFromHTTPServer } from "@x402/express";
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
 * `@x402/express` `paymentMiddleware`, plus reporting of every successful settlement to Levyrail
 * and, with `levyrail.tax`, a tax quote before every 402. Same arguments as the official one,
 * with Levyrail options third.
 */
export function paymentMiddleware(
  routes: RoutesConfig,
  server: x402ResourceServer,
  levyrail: LevyrailOptions<Request>,
  paywallConfig?: PaywallConfig,
  paywall?: PaywallProvider,
  syncFacilitatorOnStart?: boolean,
): (req: Request, res: Response, next: NextFunction) => Promise<void> {
  attachLevyrail(server, levyrail);
  const http = new x402HTTPResourceServer(server, routes);
  levyrail.tax?.install(server, http);
  const inner = paymentMiddlewareFromHTTPServer(
    http,
    paywallConfig,
    paywall,
    syncFacilitatorOnStart,
  );
  return (req, res, next) => {
    const state: RequestState = { req, wrapped: true };
    return requestStore.run(state, () =>
      inner(req, res, (err?: unknown) => {
        if (err !== undefined) {
          next(err);
          return;
        }
        if (state.tax?.kind === "blocked" && levyrail.tax !== undefined) {
          const b = levyrail.tax.blockedResponse(state.tax);
          res.status(b.status).set(b.headers).send(b.body);
          return;
        }
        next();
      }),
    );
  };
}
