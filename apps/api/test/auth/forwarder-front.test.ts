// ADR-005 §13 item 2 (b): the trusted forwarder in front of the real app and the database counter (PGlite,
// all migrations). Two visitors through it are counted apart; a direct caller with invented headers is
// not believed. Two tenants / two sites: N/A (the limit runs before any key lookup, as in
// client-address-wired.test.ts).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { forward } from "../../../../infra/forwarder/src/forwarder.js";
import {
  FORWARDED_ADDRESS_HEADER,
  FORWARDER_HEADER,
  forwarderSource,
} from "../../src/auth/client-address.js";
import { resetAddressLogThrottle } from "../../src/auth/request-address.js";
import { createApp } from "../../src/index.js";
import { PEPPER, T0, setupActions } from "../actions-harness.js";
import { awaitSafeWindow } from "./window-guard.js";

const SECRET = "forward-canary-".padEnd(40, "f");
const PROXY = "10.0.0.9";
const A = "198.51.100.7";
const B = "203.0.113.9";

let t: Awaited<ReturnType<typeof setupActions>>;
let app: ReturnType<typeof createApp>;
let logged: string[];
beforeEach(async () => {
  t = await setupActions();
  logged = [];
  resetAddressLogThrottle();
  await awaitSafeWindow();
  app = createApp({
    db: t.db,
    apiKey: { pepper: PEPPER },
    now: () => T0,
    logger: { error: () => undefined },
    rateLimit: {
      ipHashKey: "k".repeat(32),
      ipPerMinute: 2,
      trustedProxyHops: 1,
      clientAddress: forwarderSource(SECRET),
      logger: { error: (m: string) => logged.push(m) },
    },
  });
});
afterEach(async () => {
  await t.client.close();
});

/** Browser -> edge (sets CF-Connecting-IP) -> forwarder -> the API's own proxy (sets the chain) -> app. */
const throughFront = async (visitor: string, extra: Record<string, string> = {}) => {
  const request = new Request("https://app.example.test/v1/nothing", {
    headers: { ...extra, "CF-Connecting-IP": visitor },
  });
  const env = { UPSTREAM_ORIGIN: "https://api.example.test", FORWARD_SECRET: SECRET };
  const r = await forward(request, env, async (up) => {
    const headers = new Headers(up.headers);
    headers.append("X-Forwarded-For", PROXY);
    return app.request(new Request(up, { headers }));
  });
  return r.status;
};
/** A caller of the API's own host: the proxy adds the caller's address after what the caller invented. */
const direct = async (caller: string, invented: Record<string, string> = {}, chain = "") =>
  (
    await app.request("/v1/nothing", {
      headers: { ...invented, "X-Forwarded-For": `${chain}${caller}` },
    })
  ).status;

describe("the trusted forwarder in front of the API", () => {
  it("visitors A and B are counted apart: A at its limit gets 429, B is served", async () => {
    expect([await throughFront(A), await throughFront(A)]).toEqual([404, 404]);
    expect(await throughFront(A)).toBe(429);
    expect([await throughFront(B), await throughFront(B)]).toEqual([404, 404]);
    expect(await throughFront(B)).toBe(429);
    expect(logged.filter((m) => m.startsWith("client address:"))).toEqual([]); // the secret matched
  });

  it("a visitor's invented headers through the front buy no new bucket", async () => {
    const results: number[] = [];
    for (const n of [1, 2, 3, 4])
      results.push(
        await throughFront(A, {
          "X-Forwarded-For": `192.0.2.${n}`,
          "True-Client-IP": `192.0.2.${n}`,
          [FORWARDER_HEADER]: "x".repeat(40),
          [FORWARDED_ADDRESS_HEADER]: `192.0.2.${n}`,
        }),
      );
    expect(results).toEqual([404, 404, 429, 429]);
  });

  it("a direct caller with invented headers is counted at the chain address", async () => {
    const invented = (n: number) => ({
      [FORWARDER_HEADER]: "x".repeat(40),
      [FORWARDED_ADDRESS_HEADER]: `192.0.2.${n}`,
    });
    const forged: number[] = [];
    for (const n of [1, 2, 3, 4])
      forged.push(await direct(A, invented(n), `192.0.2.${n}, 192.0.2.${n + 100}, `));
    // The same answers as another caller gets with no such header.
    const plain: number[] = [];
    for (let i = 0; i < 4; i += 1) plain.push(await direct(B));
    expect(forged).toEqual([404, 404, 429, 429]);
    expect(forged).toEqual(plain);
    // It was A's own bucket that was spent: A without the headers is over the limit too.
    expect(await direct(A)).toBe(429);
    expect(logged.join("\n")).not.toMatch(/192\.0\.2|198\.51|x{10}|canary/);
  });

  it("a direct caller that names a visitor does not spend that visitor's bucket", async () => {
    const named = { [FORWARDER_HEADER]: "x".repeat(40), [FORWARDED_ADDRESS_HEADER]: B };
    for (let i = 0; i < 3; i += 1) await direct(A, named);
    expect(await throughFront(B)).toBe(404);
  });
});
