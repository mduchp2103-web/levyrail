import { PROBLEM_CONTENT_TYPE, problem } from "@levyrail/contracts";
import { type Db, type RateLimitHit, rateLimitHit } from "@levyrail/db";
import type { Context, MiddlewareHandler } from "hono";
import { clientIp, keyedHash } from "./identity.js";

/** Per-IP limits (ADR-005 §2.5). Absent from `ApiDeps` → no limiting (unit tests of routes). */
export interface RateLimitDeps {
  /** `LEVYRAIL_IP_HASH_KEY` (at least 32 bytes): buckets never hold an address in clear. */
  readonly ipHashKey: string;
  /** `LEVYRAIL_TRUSTED_PROXY_HOPS` (default 0: the socket address). */
  readonly trustedProxyHops?: number;
  /** `LEVYRAIL_RL_IP_PER_MIN` (default 120): every `/v1` request. */
  readonly ipPerMinute?: number;
  /** `LEVYRAIL_RL_PUBLIC_IP_PER_MIN` (default 60): every `/public` request, its own counter. */
  readonly publicIpPerMinute?: number;
  /** Budget for one counter write, ms (default 2 000). Slower → 503, the route does not run. */
  readonly hitTimeoutMs?: number;
  /** The clock `Retry-After` is computed with; default: the system clock. Tests only. */
  readonly clock?: () => Date;
  readonly logger?: { error(message: string, error?: unknown): void };
  /** The peer address of the connection; default: the Node socket behind Hono. */
  readonly socketAddress?: (c: Context) => string | undefined;
}

const nodeSocketAddress = (c: Context): string | undefined =>
  (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming?.socket
    ?.remoteAddress;

/**
 * What one client is, for counting. An IPv4 address is itself. An IPv6 client usually holds a
 * whole /64 and can use any address in it, so IPv6 is counted per /64: the first four groups of
 * the expanded address.
 */
export function ipSubject(canonicalIp: string): string {
  if (!canonicalIp.includes(":")) return canonicalIp;
  const [head = "", tail] = canonicalIp.split("::");
  const left = head === "" ? [] : head.split(":");
  const right = tail === undefined || tail === "" ? [] : tail.split(":");
  const zeros: string[] = Array.from(
    { length: tail === undefined ? 0 : 8 - left.length - right.length },
    () => "0",
  );
  return `${[...left, ...zeros, ...right].slice(0, 4).join(":")}::/64`;
}

const WINDOW_SECONDS = 60;

/**
 * `RateLimit-*` of the bucket. The reset is the time left in the database's window as seen from
 * this process's clock, kept inside 1..window: a skewed clock can then never tell a client to
 * retry at once, or to wait an hour.
 */
export function rateLimitHeaders(hit: RateLimitHit, now: Date): Record<string, string> {
  const left = Math.ceil((hit.resetAt.getTime() - now.getTime()) / 1000);
  const reset = Math.min(
    WINDOW_SECONDS,
    Math.max(1, Number.isFinite(left) ? left : WINDOW_SECONDS),
  );
  return {
    "RateLimit-Limit": String(hit.limit),
    "RateLimit-Remaining": String(Math.max(0, hit.remaining)),
    "RateLimit-Reset": String(reset),
  };
}

const refusal = (code: "rate_limited" | "service_unavailable", headers: Record<string, string>) => {
  const p = problem(code);
  return new Response(JSON.stringify(p), {
    status: p.status,
    headers: { "Content-Type": PROBLEM_CONTENT_TYPE, "Cache-Control": "no-store", ...headers },
  });
};

const positiveInt = (name: string, n: number, min = 1): number => {
  if (!Number.isSafeInteger(n) || n < min)
    throw new RangeError(`${name} must be an integer of at least ${String(min)}`);
  return n;
};

/**
 * The per-IP limit: the first thing a request meets, before any credential is looked up, so an
 * unauthenticated flood never reaches a key lookup (ADR-005 §2.5 order). Counted on the tenant
 * pool, outside any transaction (the rule of `rateLimitHit`). `bucketClass` keeps the counters
 * of `/v1` and `/public` apart.
 *
 * Fail closed: when the client address cannot be established (the proxy chain is not the
 * configured one), or the counter cannot be written or is slower than its budget, the request
 * is refused with 503 and the route does not run. It is never let through uncounted.
 */
export function ipRateLimit(
  db: Db,
  deps: RateLimitDeps,
  bucketClass: "ip" | "ip_public" = "ip",
): MiddlewareHandler {
  if (Buffer.byteLength(deps.ipHashKey, "utf8") < 32)
    throw new RangeError("LEVYRAIL_IP_HASH_KEY must be at least 32 bytes");
  const max =
    bucketClass === "ip"
      ? positiveInt("ipPerMinute", deps.ipPerMinute ?? 120)
      : positiveInt("publicIpPerMinute", deps.publicIpPerMinute ?? 60);
  const hops = positiveInt("trustedProxyHops", deps.trustedProxyHops ?? 0, 0);
  const budget = positiveInt("hitTimeoutMs", deps.hitTimeoutMs ?? 2_000);
  const socketAddress = deps.socketAddress ?? nodeSocketAddress;
  const clock = deps.clock ?? (() => new Date());
  const unavailable = () => refusal("service_unavailable", { "Retry-After": "5" });

  return async (c, next) => {
    const ip = clientIp(c.req.header("X-Forwarded-For"), socketAddress(c), hops);
    if (ip === null) {
      deps.logger?.error("rate limit: client address unavailable");
      return unavailable();
    }
    const bucket = `${bucketClass}:${keyedHash(deps.ipHashKey, "ip", ipSubject(ip))}`;
    const counted = rateLimitHit(db, bucket, WINDOW_SECONDS, max);
    // A hit that loses the race must not become an unhandled rejection later.
    counted.catch(() => undefined);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<"late">((resolve) => {
      timer = setTimeout(() => {
        resolve("late");
      }, budget);
    });
    let hit: RateLimitHit | "late";
    try {
      hit = await Promise.race([counted, late]);
    } catch {
      // Never the error: it may carry a connection detail. Never "allowed".
      deps.logger?.error("rate limit: counter unavailable");
      return unavailable();
    } finally {
      clearTimeout(timer);
    }
    if (hit === "late") {
      // The client is answered now; running the route afterwards would do work nobody waits for.
      deps.logger?.error("rate limit: counter too slow");
      return unavailable();
    }
    const headers = rateLimitHeaders(hit, clock());
    if (!hit.allowed)
      return refusal("rate_limited", {
        ...headers,
        "Retry-After": headers["RateLimit-Reset"] ?? String(WINDOW_SECONDS),
      });
    await next();
    try {
      for (const [name, value] of Object.entries(headers)) c.res.headers.set(name, value);
    } catch {
      // The route returned a Response with immutable headers (a redirect, a passed-through
      // fetch): copy it rather than fail a request whose work is already done.
      const copy = new Response(c.res.body, c.res);
      for (const [name, value] of Object.entries(headers)) copy.headers.set(name, value);
      c.res = copy;
    }
    return undefined;
  };
}
