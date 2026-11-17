import type { NextFunction, Request, Response } from "express";
import { paymentMiddleware as x402PaymentMiddleware } from "@x402/express";
import type {
  PaywallConfig,
  PaywallProvider,
  RoutesConfig,
  x402ResourceServer,
} from "@x402/core/server";
import { type LevyrailOptions, attachLevyrail, requestStore } from "./levyrail.js";

/**
 * `@x402/express` `paymentMiddleware`, plus reporting of every successful settlement to Levyrail.
 * Same arguments as the official one, with Levyrail options third.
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
  const inner = x402PaymentMiddleware(
    routes,
    server,
    paywallConfig,
    paywall,
    syncFacilitatorOnStart,
  );
  return (req, res, next) => requestStore.run(req, () => inner(req, res, next));
}
