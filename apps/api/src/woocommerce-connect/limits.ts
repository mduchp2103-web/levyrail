// The two limits of the WooCommerce connect (spec docs/connectors/woocommerce.md §5), each in its own
// bucket so that neither can use up the budget of another route: `start` per person and hour (it
// reads the store and writes a flow row), the store's `callback` per address and minute (it has no
// session; the global `/v1` per-IP limit comes first, this is the tighter one). Both fail closed:
// a counter that cannot be written or is late refuses (503), it never lets the request through.
import type { MiddlewareHandler } from "hono";
import type { Db } from "@levyrail/db";
import { keyedHash } from "../auth/identity.js";
import {
  type RateLimitDeps,
  createCounter,
  ipSubject,
  nodeSocketAddress,
  positiveInt,
  refusal,
  tooMany,
} from "../auth/rate-limit.js";
import type { WoocommerceRoutesDeps } from "./routes.js";
import { requestClientIp } from "../auth/request-address.js";

const MINUTE = 60;
const HOUR = 3600;

export interface WoocommerceLimitOptions {
  /** Starts per person and hour; default 20. */
  readonly startPerHour?: number;
  /** Callbacks per address and minute; default 30. */
  readonly callbackPerMinute?: number;
}

export function woocommerceLimits(
  db: Db,
  rate: RateLimitDeps,
  options: WoocommerceLimitOptions = {},
): WoocommerceRoutesDeps["limits"] {
  if (Buffer.byteLength(rate.ipHashKey, "utf8") < 32)
    throw new RangeError("LEVYRAIL_IP_HASH_KEY must be at least 32 bytes");
  const clock = rate.clock ?? (() => new Date());
  const budgetMs = positiveInt("hitTimeoutMs", rate.hitTimeoutMs ?? 2_000);
  const hops = positiveInt("trustedProxyHops", rate.trustedProxyHops ?? 0, 0);
  const socketAddress = rate.socketAddress ?? nodeSocketAddress;
  const countStart = createCounter(db, {
    windowSeconds: HOUR,
    max: positiveInt("startPerHour", options.startPerHour ?? 20),
    budgetMs,
    clock,
  });
  const countCallback = createCounter(db, {
    windowSeconds: MINUTE,
    max: positiveInt("callbackPerMinute", options.callbackPerMinute ?? 30),
    budgetMs,
    clock,
  });
  const unavailable = () => refusal("service_unavailable", { "Retry-After": "5" });

  const callback: MiddlewareHandler = async (c, next) => {
    const ip = requestClientIp(c, {
      source: rate.clientAddress,
      hops,
      socketAddress: socketAddress(c),
      logger: rate.logger,
    });
    if (ip === null) {
      rate.logger?.error("woocommerce callback limit: client address unavailable");
      return unavailable();
    }
    const hit = await countCallback(`woo_cb:${keyedHash(rate.ipHashKey, "ip", ipSubject(ip))}`);
    if (hit === "error" || hit === "late") {
      rate.logger?.error("woocommerce callback limit: counter unavailable");
      return unavailable();
    }
    if (!hit.allowed) return tooMany(hit, clock(), MINUTE);
    await next();
    return undefined;
  };

  return {
    start: async (_c, who) => {
      const hit = await countStart(`woo_start:${who.userId}`);
      if (hit === "error" || hit === "late") {
        rate.logger?.error("woocommerce start limit: counter unavailable");
        return unavailable();
      }
      if (!hit.allowed) return tooMany(hit, clock(), HOUR);
      return null;
    },
    callback,
  };
}
