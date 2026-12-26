import { PROBLEM_CONTENT_TYPE, problem } from "@levyrail/contracts";
import { type Db, type RateLimitHit, rateLimitHit } from "@levyrail/db";
import type { Context, MiddlewareHandler } from "hono";
import { keyedHash } from "./identity.js";
import { requestClientIp } from "./request-address.js";
import type { ClientAddressSource } from "./client-address.js";

/** Per-IP limits (ADR-005 §2.5). Absent from `ApiDeps` → no limiting (unit tests of routes). */
export interface RateLimitDeps {
  /** `LEVYRAIL_IP_HASH_KEY` (at least 32 bytes): buckets never hold an address in clear. */
  readonly ipHashKey: string;
  /** `LEVYRAIL_TRUSTED_PROXY_HOPS` (default 0: the socket address). */
  readonly trustedProxyHops?: number;
  /** `LEVYRAIL_CLIENT_ADDRESS_SOURCE` (ADR-005 §13): which address the per-address limits count; default the chain. */
  readonly clientAddress?: ClientAddressSource;
  /** `LEVYRAIL_RL_IP_PER_MIN` (default 120): every `/v1` request. */
  readonly ipPerMinute?: number;
  /** `LEVYRAIL_RL_PUBLIC_IP_PER_MIN` (default 60): every `/public` request, its own counter. */
  readonly publicIpPerMinute?: number;
  /** `LEVYRAIL_RL_KEY_PER_MIN` (default 60): requests per API key or per session. */
  readonly keyPerMinute?: number;
  /** Budget for one counter write, ms (default 2 000). Slower → 503, the route does not run. */
  readonly hitTimeoutMs?: number;
  /** The clock `Retry-After` is computed with; default: the system clock. Tests only. */
  readonly clock?: () => Date;
  readonly logger?: { error(message: string, error?: unknown): void };
  /** The peer address of the connection; default: the Node socket behind Hono. */
  readonly socketAddress?: (c: Context) => string | undefined;
}

export const nodeSocketAddress = (c: Context): string | undefined =>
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

/**
 * The keyed hash of a client's subject (ADR-005 §7: one client is one IPv4 address or one IPv6 /64):
 * the one value that a sign-up limit counts and that a session or a sign-in record stores, so a person
 * who moves inside a /64 is one client everywhere, not one per address.
 */
export function ipSubjectHash(key: string, canonicalIp: string): string {
  return keyedHash(key, "ip", ipSubject(canonicalIp));
}

const MINUTE = 60;

/**
 * `RateLimit-*` of the bucket. The reset is the time left in the database's window as seen from
 * this process's clock, kept inside 1..window: a skewed clock can then never tell a client to
 * retry at once, or to wait longer than a window.
 */
export function rateLimitHeaders(
  hit: RateLimitHit,
  now: Date,
  windowSeconds = MINUTE,
): Record<string, string> {
  const left = Math.ceil((hit.resetAt.getTime() - now.getTime()) / 1000);
  const reset = Math.min(windowSeconds, Math.max(1, Number.isFinite(left) ? left : windowSeconds));
  return {
    "RateLimit-Limit": String(hit.limit),
    "RateLimit-Remaining": String(Math.max(0, hit.remaining)),
    "RateLimit-Reset": String(reset),
  };
}

export const refusal = (
  code: "rate_limited" | "service_unavailable",
  headers: Record<string, string>,
) => {
  const p = problem(code);
  return new Response(JSON.stringify(p), {
    status: p.status,
    headers: { "Content-Type": PROBLEM_CONTENT_TYPE, "Cache-Control": "no-store", ...headers },
  });
};

/** `429 rate_limited` with `Retry-After` and the `RateLimit-*` of the refused bucket. */
export function tooMany(hit: RateLimitHit, now: Date, windowSeconds = MINUTE): Response {
  const headers = rateLimitHeaders(hit, now, windowSeconds);
  return refusal("rate_limited", {
    ...headers,
    "Retry-After": headers["RateLimit-Reset"] ?? String(windowSeconds),
  });
}

export const positiveInt = (name: string, n: number, min = 1): number => {
  if (!Number.isSafeInteger(n) || n < min)
    throw new RangeError(`${name} must be an integer of at least ${String(min)}`);
  return n;
};

export interface CounterOptions {
  readonly windowSeconds: number;
  readonly max: number;
  /** Budget for one counted hit, waiting included, ms. */
  readonly budgetMs: number;
  readonly clock: () => Date;
}

export type Counted = RateLimitHit | "late" | "error";

/**
 * A counter over `rate_limit_hit` for one limit (one window length and one maximum), counted on
 * the tenant pool outside any transaction. It never throws; `"late"` (no answer within the
 * budget) and `"error"` (the counter could not be written) are for the caller to refuse the
 * request: fail closed, never "allowed".
 *
 * A client that is over its limit must cost no database work (review of #275: a flood from one
 * address held every pool connection on one row lock). So the counter remembers, in this process:
 * - `refused`: buckets the database has refused, until their window ends. An entry only repeats
 *   a refusal the database already gave, so it cannot admit anything, on any replica;
 * - `waiting`: hits of one bucket run one at a time (one connection per client, not one per
 *   request), and when as many as the limit are already waiting to be counted, a further request
 *   is over the limit whatever the count is: it is refused at once.
 */
export function createCounter(
  db: Db,
  options: CounterOptions,
): (bucket: string) => Promise<Counted> {
  const { windowSeconds, max, budgetMs, clock } = options;
  const refused = new Map<string, { until: number; hit: RateLimitHit }>();
  const waiting = new Map<string, { tail: Promise<unknown>; count: number }>();
  const REMEMBERED_MAX = 10_000;

  const remember = (bucket: string, hit: RateLimitHit, nowMs: number) => {
    if (refused.size >= REMEMBERED_MAX)
      for (const [k, v] of refused) if (v.until <= nowMs) refused.delete(k);
    if (refused.size >= REMEMBERED_MAX) return; // full of live entries: the database decides
    // The database's window end, kept inside (now, now + window] against clock skew.
    const until = Math.min(
      nowMs + windowSeconds * 1000,
      Math.max(nowMs + 1000, hit.resetAt.getTime()),
    );
    refused.set(bucket, { until, hit });
  };

  /** One hit of `bucket`, after the ones already waiting; never throws. */
  const inTurn = (bucket: string): Promise<RateLimitHit | "error"> => {
    const queue = waiting.get(bucket) ?? { tail: Promise.resolve(), count: 0 };
    const run = async (): Promise<RateLimitHit | "error"> => {
      const nowMs = clock().getTime();
      const known = refused.get(bucket);
      if (known !== undefined && known.until > nowMs) return known.hit;
      if (known !== undefined) refused.delete(bucket);
      try {
        const hit = await rateLimitHit(db, bucket, windowSeconds, max);
        if (!hit.allowed) remember(bucket, hit, nowMs);
        return hit;
      } catch {
        return "error";
      }
    };
    const mine = queue.tail.then(run, run);
    queue.tail = mine;
    queue.count += 1;
    waiting.set(bucket, queue);
    void mine.finally(() => {
      queue.count -= 1;
      if (queue.count === 0 && waiting.get(bucket) === queue) waiting.delete(bucket);
    });
    return mine;
  };

  return async (bucket) => {
    const nowMs = clock().getTime();
    const known = refused.get(bucket);
    if (known !== undefined && known.until > nowMs) return known.hit;
    if ((waiting.get(bucket)?.count ?? 0) >= max)
      return {
        allowed: false,
        limit: max,
        remaining: 0,
        // The database refused nothing yet: this is back-pressure, so ask to retry soon. It
        // is not remembered; the next request is judged afresh.
        resetAt: new Date(nowMs + 1000),
      };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<"late">((resolve) => {
      timer = setTimeout(() => {
        resolve("late");
      }, budgetMs);
    });
    try {
      return await Promise.race([inTurn(bucket), late]);
    } finally {
      clearTimeout(timer);
    }
  };
}

/**
 * The per-IP limit: the first thing a request meets, before any credential is looked up, so an
 * unauthenticated flood never reaches a key lookup (ADR-005 §2.5 order). `bucketClass` keeps the
 * counters of `/v1` and `/public` apart.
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
  const budgetMs = positiveInt("hitTimeoutMs", deps.hitTimeoutMs ?? 2_000);
  const socketAddress = deps.socketAddress ?? nodeSocketAddress;
  const clock = deps.clock ?? (() => new Date());
  const count = createCounter(db, { windowSeconds: MINUTE, max, budgetMs, clock });
  const unavailable = () => refusal("service_unavailable", { "Retry-After": "5" });

  return async (c, next) => {
    const ip = requestClientIp(c, {
      source: deps.clientAddress,
      hops,
      socketAddress: socketAddress(c),
      logger: deps.logger,
    });
    if (ip === null) {
      deps.logger?.error("rate limit: client address unavailable");
      return unavailable();
    }
    const hit = await count(`${bucketClass}:${keyedHash(deps.ipHashKey, "ip", ipSubject(ip))}`);
    if (hit === "error" || hit === "late") {
      // Never the error (it may carry a connection detail), never "allowed". When late, the
      // client is answered now; running the route afterwards would do work nobody waits for.
      deps.logger?.error(
        hit === "late" ? "rate limit: counter too slow" : "rate limit: counter unavailable",
      );
      return unavailable();
    }
    if (!hit.allowed) return tooMany(hit, clock());
    await next();
    // A narrower limit inside the route (the magic-link request's hourly one) has already
    // stated its bucket: the answer names one limit, the narrowest that applied (ADR-005 §2.5).
    if (c.res.headers.has("RateLimit-Limit")) return undefined;
    const headers = rateLimitHeaders(hit, clock());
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
