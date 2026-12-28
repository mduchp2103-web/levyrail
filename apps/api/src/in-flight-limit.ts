import type { Context, MiddlewareHandler } from "hono";
import { problemResponse } from "./problems.js";

/** ADR-005 §16: the paths a busy process still answers, so that the probe and the platform can ask. */
const NEVER_REFUSED = new Set(["/health", "/ready"]);

export interface InFlightLimitOptions {
  readonly max: number;
  /** One line a minute at most when requests were refused: the count and the ceiling, no address, key or path. */
  readonly log?: (message: string) => void;
  readonly now?: () => number;
}

/**
 * At most `max` requests are handled at once by this process (ADR-005 §16, L2-1). A request over
 * the ceiling is refused at once with `503` and `Retry-After: 1`, before its body is read, before
 * any database call and before the per-address counter. A request counts from its arrival until its
 * answer is ready (the 503 of the time budget included; the handler of a request that ran out of time may
 * still wait for a connection, which the pool's own timeout ends). It is not an error of the service: the caller
 * sends it again, and `/ready`'s error count does not move.
 */
export function inFlightLimit(opts: InFlightLimitOptions): MiddlewareHandler {
  const now = opts.now ?? Date.now;
  let inFlight = 0;
  let refused = 0;
  let lastLog = 0;
  return async (c: Context, next) => {
    if (NEVER_REFUSED.has(c.req.path)) {
      await next();
      return;
    }
    if (inFlight >= opts.max) {
      refused += 1;
      const t = now();
      if (opts.log !== undefined && t - lastLog >= 60_000) {
        lastLog = t;
        opts.log(
          `in-flight ceiling reached: ${String(refused)} refused since the last line, ceiling ${String(opts.max)}`,
        );
        refused = 0;
      }
      c.res = problemResponse(
        c,
        "service_unavailable",
        { detail: "the service is busy, try again" },
        { "Retry-After": "1" },
      );
      return;
    }
    inFlight += 1;
    try {
      await next();
    } finally {
      inFlight -= 1;
    }
  };
}
