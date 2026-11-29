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
  /** `LEVYRAIL_RL_IP_PER_MIN` (default 120): every `/v1` and `/public` request. */
  readonly ipPerMinute?: number;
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

/** `RateLimit-*` of the narrowest bucket (seconds until the window resets, never negative). */
export function rateLimitHeaders(hit: RateLimitHit, now: Date): Record<string, string> {
  const reset = Math.max(0, Math.ceil((hit.resetAt.getTime() - now.getTime()) / 1000));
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

/**
 * The per-IP limit: the first thing a request meets, before any credential is looked up, so an
 * unauthenticated flood never reaches a key lookup (ADR-005 §2.5 order). Counted on the tenant
 * pool, outside any transaction (the rule of `rateLimitHit`).
 *
 * Fail closed: when the client address cannot be established (the proxy chain is not the
 * configured one) or the counter cannot be written, the request is refused with 503. It is never
 * let through uncounted.
 */
export function ipRateLimit(db: Db, deps: RateLimitDeps, now: () => Date): MiddlewareHandler {
  if (Buffer.byteLength(deps.ipHashKey, "utf8") < 32)
    throw new RangeError("LEVYRAIL_IP_HASH_KEY must be at least 32 bytes");
  const max = deps.ipPerMinute ?? 120;
  const hops = deps.trustedProxyHops ?? 0;
  const socketAddress = deps.socketAddress ?? nodeSocketAddress;
  return async (c, next) => {
    const ip = clientIp(c.req.header("X-Forwarded-For"), socketAddress(c), hops);
    if (ip === null) {
      deps.logger?.error("rate limit: client address unavailable");
      return refusal("service_unavailable", { "Retry-After": "5" });
    }
    let hit: RateLimitHit;
    try {
      hit = await rateLimitHit(db, `ip:${keyedHash(deps.ipHashKey, "ip", ipSubject(ip))}`, 60, max);
    } catch {
      // Never the error: it may carry a connection detail. Never "allowed".
      deps.logger?.error("rate limit: counter unavailable");
      return refusal("service_unavailable", { "Retry-After": "5" });
    }
    const headers = rateLimitHeaders(hit, now());
    if (!hit.allowed)
      return refusal("rate_limited", {
        ...headers,
        "Retry-After": headers["RateLimit-Reset"] ?? "60",
      });
    await next();
    for (const [name, value] of Object.entries(headers)) c.res.headers.set(name, value);
    return undefined;
  };
}
