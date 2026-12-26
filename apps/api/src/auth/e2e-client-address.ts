import type { Context, Hono } from "hono";
import type { Env } from "../auth.js";
import { problemResponse } from "../problems.js";
import { type ClientAddressSource, CHAIN_SOURCE, countedClientAddress } from "./client-address.js";
import { canonicalIp, keyedHash } from "./identity.js";
import { nodeSocketAddress } from "./rate-limit.js";
import { safeEqual } from "./session-cookie.js";

export interface E2eClientAddressDeps {
  /** `LEVYRAIL_E2E_SECRET`, the same one as the outbox route. */
  readonly secret: string;
  /** `LEVYRAIL_IP_HASH_KEY`: the tags below are keyed, so they say "same" or "different" and nothing else. */
  readonly ipHashKey: string;
  /** `LEVYRAIL_TRUSTED_PROXY_HOPS` as the per-IP limits read it. */
  readonly trustedProxyHops: number;
  /** `LEVYRAIL_CLIENT_ADDRESS_SOURCE`: `counted_tag` is the address that this source counts (default the chain). */
  readonly clientAddress?: ClientAddressSource;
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
 * (the tag of the address the limits count with the configured source and hops, or null when the chain is
 * shorter than the hops or the trusted front named an address that is none). The `X-Forwarded-For` entries themselves are never returned.
 */
export function registerE2eClientAddressRoute(app: Hono<Env>, deps: E2eClientAddressDeps): void {
  app.get("/internal/e2e/client-address", (c) => answer(c, deps, false));
}

/**
 * `GET /public/diag/client-address` (ADR-005 §13): the same answer as above, plus the tag of each
 * of `True-Client-IP`, `CF-Connecting-IP` and `X-Real-IP` (or null when the header is absent or
 * not an address), so the founder can see which entry or header carries the visitor on a path (the
 * direct host, or the web's rewrite). It sits under `/public/*` only so that the web's rewrite
 * reaches it. Same secret, same `404` for anything else; the caller registers it only with
 * `LEVYRAIL_CLIENT_ADDRESS_DIAG=true` outside production. No header value is ever returned.
 */
export function registerClientAddressDiagRoute(app: Hono<Env>, deps: E2eClientAddressDeps): void {
  app.get("/public/diag/client-address", (c) => answer(c, deps, true));
}

function answer(c: Context<Env>, deps: E2eClientAddressDeps, withHeaders: boolean): Response {
  const socketAddress = deps.socketAddress ?? nodeSocketAddress;
  const given = BEARER.exec(c.req.header("Authorization") ?? "")?.[1] ?? "";
  if (!safeEqual(given, deps.secret)) return problemResponse(c, "not_found");
  const forwarded = c.req.header("X-Forwarded-For");
  const entries = (forwarded ?? "")
    .split(",")
    .map((p) => p.trim())
    .filter((p) => p !== "");
  const socket = canonicalIp(socketAddress(c));
  const result = countedClientAddress({
    source: deps.clientAddress ?? CHAIN_SOURCE,
    hops: deps.trustedProxyHops,
    forwardedFor: forwarded,
    socketAddress: socketAddress(c),
    header: (name) => c.req.header(name),
  });
  const counted = result.ok ? result.ip : null;
  const base = {
    hops: deps.trustedProxyHops,
    socket,
    forwarded_for_count: entries.length,
    forwarded_for_tags: entries.map((e) => tag(deps.ipHashKey, canonicalIp(e))),
    counted_tag: tag(deps.ipHashKey, counted),
  };
  const body = withHeaders
    ? {
        ...base,
        header_tags: Object.fromEntries(
          ADDRESS_HEADERS.map((h) => [h, tag(deps.ipHashKey, canonicalIp(c.req.header(h)))]),
        ),
      }
    : base;
  return c.json(body, 200, { "Cache-Control": "no-store" });
}

const ADDRESS_HEADERS = ["True-Client-IP", "CF-Connecting-IP", "X-Real-IP"] as const;
