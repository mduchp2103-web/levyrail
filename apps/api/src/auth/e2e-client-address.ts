import type { Context, Hono } from "hono";
import type { Env } from "../auth.js";
import { problemResponse } from "../problems.js";
import { canonicalIp, clientIp, keyedHash } from "./identity.js";
import { nodeSocketAddress } from "./rate-limit.js";
import { safeEqual } from "./session-cookie.js";

export interface E2eClientAddressDeps {
  /** `LEVYRAIL_E2E_SECRET`, the same one as the outbox route. */
  readonly secret: string;
  /** `LEVYRAIL_IP_HASH_KEY`: the tags below are keyed, so they say "same" or "different" and nothing else. */
  readonly ipHashKey: string;
  /** `LEVYRAIL_TRUSTED_PROXY_HOPS` as the per-IP limits read it. */
  readonly trustedProxyHops: number;
  readonly socketAddress?: (c: Context) => string | undefined;
}

const BEARER = /^Bearer (.+)$/s;

/** A short keyed tag of one address: equal tags are equal addresses; the address cannot be read back. */
const tag = (key: string, ip: string | null): string | null =>
  ip === null ? null : keyedHash(key, "ip", `e2e-client-address\n${ip}`).slice(0, 8);

/**
 * `GET /internal/e2e/client-address` (ADR-005 §11, issue #871): what the per-IP limits of §2.5
 * would count for this very request, so the founder's check W ("how many proxies are in front of
 * the API, and is the socket address stable") is a few requests, not a log edit. Same secret, same
 * 404 for anything else, same environments and same registration rule as the outbox route
 * (§8 item 1); not in API v1, not in the OpenAPI document.
 *
 * It answers `socket` (the peer address of the connection: the proxy's, or the caller's),
 * `forwarded_for_count`, one keyed tag per `X-Forwarded-For` entry in order, and `counted_tag`
 * (the tag of the address the limits count with the configured hops, or null when the chain is
 * shorter than the hops). The `X-Forwarded-For` entries themselves are never returned.
 */
export function registerE2eClientAddressRoute(app: Hono<Env>, deps: E2eClientAddressDeps): void {
  const socketAddress = deps.socketAddress ?? nodeSocketAddress;
  app.get("/internal/e2e/client-address", (c) => {
    const given = BEARER.exec(c.req.header("Authorization") ?? "")?.[1] ?? "";
    if (!safeEqual(given, deps.secret)) return problemResponse(c, "not_found");
    const forwarded = c.req.header("X-Forwarded-For");
    const entries = (forwarded ?? "")
      .split(",")
      .map((p) => p.trim())
      .filter((p) => p !== "");
    const socket = canonicalIp(socketAddress(c));
    return c.json(
      {
        hops: deps.trustedProxyHops,
        socket,
        forwarded_for_count: entries.length,
        forwarded_for_tags: entries.map((e) => tag(deps.ipHashKey, canonicalIp(e))),
        counted_tag: tag(
          deps.ipHashKey,
          clientIp(forwarded, socketAddress(c), deps.trustedProxyHops),
        ),
      },
      200,
      { "Cache-Control": "no-store" },
    );
  });
}
