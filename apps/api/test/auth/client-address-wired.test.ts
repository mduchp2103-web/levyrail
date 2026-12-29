// ADR-005 §13: the per-address limit counts the address that LEVYRAIL_CLIENT_ADDRESS_SOURCE names. Through the
// real app and the database counter (PGlite, all migrations): two visitors (A, B) arrive behind one proxy
// chain, so the chain alone gives them one bucket; with the forwarder or the edge header they get two. Two
// tenants / two sites: N/A (the limit runs before any key lookup, nothing of a tenant is read or written).
import type { Db } from "@levyrail/db";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type ClientAddressSource,
  CHAIN_SOURCE,
  FORWARDER_HEADER,
  FORWARDED_ADDRESS_HEADER,
  forwarderSource,
} from "../../src/auth/client-address.js";
import { resetAddressLogThrottle } from "../../src/auth/request-address.js";
import { createApp } from "../../src/index.js";
import { PEPPER, T0, setupActions } from "../actions-harness.js";
import { awaitSafeWindow } from "./window-guard.js";

let t: Awaited<ReturnType<typeof setupActions>>;
let logged: string[];
beforeEach(async () => {
  t = await setupActions();
  logged = [];
  resetAddressLogThrottle();
  await awaitSafeWindow();
});
afterEach(async () => {
  await t.client.close();
});

const KEY = "k".repeat(32);
const SECRET = "forward-canary-".padEnd(40, "f");
const appWith = (db: Db, clientAddress: ClientAddressSource | undefined) =>
  createApp({
    db,
    apiKey: { pepper: PEPPER },
    now: () => T0,
    logger: { error: () => undefined },
    rateLimit: {
      ipHashKey: KEY,
      ipPerMinute: 2,
      trustedProxyHops: 1,
      ...(clientAddress === undefined ? {} : { clientAddress }),
      logger: { error: (m: string) => logged.push(m) },
    },
  });
// The web's rewrite: the API sees the proxy's address in X-Forwarded-For for every visitor.
const via = (a: ReturnType<typeof appWith>, extra: Record<string, string> = {}) =>
  a.request("/v1/nothing", { headers: { "X-Forwarded-For": "10.0.0.9", ...extra } });
const status = async (r: Response | Promise<Response>) => (await r).status;
const asVisitor = (secret: string | null, address: string) => ({
  ...(secret === null ? {} : { [FORWARDER_HEADER]: secret }),
  [FORWARDED_ADDRESS_HEADER]: address,
});

describe("per-address limit: the counted address follows the source", () => {
  it("chain (default): visitors A and B behind one proxy share one bucket", async () => {
    // Each source gets its own proxy address, so the two runs do not share a counter.
    const sources = [undefined, CHAIN_SOURCE] as const;
    for (const [i, source] of sources.entries()) {
      const a = appWith(t.db, source);
      const chain = { "X-Forwarded-For": `10.0.1.${i + 1}` };
      const visitorA = { ...chain, "True-Client-IP": "198.51.100.7" };
      const visitorB = { ...chain, "True-Client-IP": "203.0.113.9" };
      expect([await status(via(a, visitorA)), await status(via(a, visitorB))]).toEqual([404, 404]);
      expect(await status(via(a, visitorA))).toBe(429);
    }
  });

  it("forwarder: A and B are counted apart; a wrong or missing secret changes nothing", async () => {
    const a = appWith(t.db, forwarderSource(SECRET));
    const A = asVisitor(SECRET, "198.51.100.7");
    const B = asVisitor(SECRET, "203.0.113.9");
    expect([await status(via(a, A)), await status(via(a, A))]).toEqual([404, 404]);
    expect(await status(via(a, A))).toBe(429);
    expect(await status(via(a, B))).toBe(404); // B has its own bucket
    // A caller that names an address without the secret, or with a wrong one, is counted at the chain
    // address: it cannot pick a fresh bucket, nor spend another visitor's.
    const forged = [asVisitor(null, "192.0.2.77"), asVisitor("x".repeat(40), "192.0.2.78")];
    const results: number[] = [];
    for (const h of [...forged, ...forged]) results.push(await status(via(a, h)));
    expect(results).toEqual([404, 404, 429, 429]);
    expect(logged.filter((m) => m.startsWith("client address:"))).toHaveLength(1); // throttled, no value
    expect(logged.join("\n")).not.toMatch(/192\.0\.2|198\.51|x{10}|canary/);
  });

  it("forwarder: the secret with an address that is none is 503, never the chain", async () => {
    const a = appWith(t.db, forwarderSource(SECRET));
    expect(await status(via(a, asVisitor(SECRET, "not-an-address")))).toBe(503);
  });

  it("header source: the edge's header splits A and B; a junk value counts the chain", async () => {
    const a = appWith(t.db, { kind: "header", header: "true-client-ip" });
    const at = (v: string) => via(a, { "True-Client-IP": v });
    expect([await status(at("198.51.100.7")), await status(at("198.51.100.7"))]).toEqual([
      404, 404,
    ]);
    expect(await status(at("198.51.100.7"))).toBe(429);
    expect(await status(at("203.0.113.9"))).toBe(404);
    // The other header name is not read by this source.
    expect(await status(via(a, { "CF-Connecting-IP": "203.0.113.50" }))).toBe(404); // chain bucket, first
    expect(await status(via(a, { "CF-Connecting-IP": "203.0.113.51" }))).toBe(404);
    expect(await status(via(a, { "CF-Connecting-IP": "203.0.113.52" }))).toBe(429);
  });

  it("direct host (no proxy in front): the socket-side chain entry is counted as today", async () => {
    const a = appWith(t.db, forwarderSource(SECRET));
    const direct = (ip: string) => a.request("/v1/nothing", { headers: { "X-Forwarded-For": ip } });
    expect([await status(direct("198.51.100.7")), await status(direct("198.51.100.7"))]).toEqual([
      404, 404,
    ]);
    expect(await status(direct("198.51.100.7"))).toBe(429);
    expect(await status(direct("203.0.113.9"))).toBe(404);
  });
});
