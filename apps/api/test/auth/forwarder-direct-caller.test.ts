// ADR-005 §13 items 2 (b) and 5: with the `forwarder` source, a caller that reaches the API directly
// (it does not hold LEVYRAIL_WEB_FORWARD_SECRET) cannot choose the address it is counted at, whatever it
// invents. Through the real app and the database counter (PGlite, all migrations). Two tenants / two
// sites: N/A (the limit runs before any key lookup, nothing of a tenant is read or written); two
// callers behind two addresses are used wherever a bucket is asserted.
import type { Db } from "@levyrail/db";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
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
let bodies: string[];
beforeEach(async () => {
  t = await setupActions();
  logged = [];
  bodies = [];
  resetAddressLogThrottle();
  await awaitSafeWindow(20);
});
afterEach(async () => {
  await t.client.close();
});

const KEY = "k".repeat(32);
const LIMIT = 2;
// Mixed case, so that "the secret in another case" is a different string.
const SECRET = "Forward-Canary-".padEnd(40, "f");
const appOf = (db: Db) =>
  createApp({
    db,
    apiKey: { pepper: PEPPER },
    now: () => T0,
    logger: { error: (...m: unknown[]) => logged.push(m.map(String).join(" ")) },
    rateLimit: {
      ipHashKey: KEY,
      ipPerMinute: LIMIT,
      trustedProxyHops: 1,
      clientAddress: forwarderSource(SECRET),
      logger: { error: (m: string) => logged.push(m) },
    },
  });
type App = ReturnType<typeof appOf>;
type HeaderList = readonly (readonly [string, string])[];

interface Answer {
  readonly status: number;
  readonly body: string;
  readonly rateLimit: Record<string, string>;
}
// `real` is the caller's own address as the proxy in front of the API appends it (hops = 1).
async function call(a: App, real: string, extra: HeaderList = [], invented = ""): Promise<Answer> {
  const headers = new Headers();
  headers.append("X-Forwarded-For", invented === "" ? real : `${invented}, ${real}`);
  for (const [name, value] of extra) headers.append(name, value);
  const r = await a.request("/v1/nothing", { headers });
  const body = await r.text();
  bodies.push(body, JSON.stringify([...r.headers.entries()]));
  const rateLimit: Record<string, string> = {};
  for (const [name, value] of r.headers.entries())
    if (/^(ratelimit|retry-after|x-ratelimit)/i.test(name)) rateLimit[name] = value;
  return { status: r.status, body, rateLimit };
}
const statuses = async (calls: readonly Promise<Answer>[]) =>
  (await Promise.all(calls)).map((r) => r.status);
/** Spends the whole bucket of `real` with plain requests and shows that it is spent. */
async function spend(a: App, real: string): Promise<Answer> {
  for (let i = 0; i < LIMIT; i += 1) expect((await call(a, real)).status).toBe(404);
  const limited = await call(a, real);
  expect(limited.status).toBe(429);
  return limited;
}
const fresh = (i: number) => `192.0.2.${String(100 + i)}`;
const forged = (secret: string | null, address: string): HeaderList => [
  ...(secret === null ? [] : ([[FORWARDER_HEADER, secret]] as const)),
  [FORWARDED_ADDRESS_HEADER, address],
];
const swapCase = (s: string) =>
  Array.from({ length: s.length }, (_, i) => s.charAt(i))
    .map((ch) => (ch === ch.toLowerCase() ? ch.toUpperCase() : ch.toLowerCase()))
    .join("");

/** Every way of presenting something that is not the secret. */
const WRONG_SECRETS: readonly (readonly [string, HeaderList])[] = [
  ["same length", [[FORWARDER_HEADER, `${SECRET.slice(0, -1)}g`]]],
  ["same length, first character", [[FORWARDER_HEADER, `x${SECRET.slice(1)}`]]],
  ["shorter (a prefix)", [[FORWARDER_HEADER, SECRET.slice(0, -1)]]],
  ["one character", [[FORWARDER_HEADER, SECRET.slice(0, 1)]]],
  ["longer (the secret and more)", [[FORWARDER_HEADER, `${SECRET}f`]]],
  ["longer (more and the secret)", [[FORWARDER_HEADER, `f${SECRET}`]]],
  ["empty", [[FORWARDER_HEADER, ""]]],
  ["upper case", [[FORWARDER_HEADER, SECRET.toUpperCase()]]],
  ["lower case", [[FORWARDER_HEADER, SECRET.toLowerCase()]]],
  ["swapped case", [[FORWARDER_HEADER, swapCase(SECRET)]]],
  [
    "doubled header (the secret twice)",
    [
      [FORWARDER_HEADER, SECRET],
      [FORWARDER_HEADER, SECRET],
    ],
  ],
  [
    "doubled header (the secret, then junk)",
    [
      [FORWARDER_HEADER, SECRET],
      [FORWARDER_HEADER, "x".repeat(40)],
    ],
  ],
  [
    "doubled header (junk, then the secret)",
    [
      [FORWARDER_HEADER, "x".repeat(40)],
      [FORWARDER_HEADER, SECRET],
    ],
  ],
  ["inside quotes", [[FORWARDER_HEADER, `"${SECRET}"`]]],
];

describe("forwarder source: a direct caller cannot choose its address", () => {
  it("an invented long X-Forwarded-For buys no bucket: only the entry the proxy appended counts", async () => {
    const a = appOf(t.db);
    await spend(a, "198.51.100.7");
    for (let i = 0; i < 10; i += 1) {
      // Ten entries; the nine invented ones are new on every request, at every position a longer
      // hops value or a "visitor's place on the web path" would read.
      const invented = Array.from({ length: 9 }, (_, j) => `203.0.${String(i)}.${String(j + 1)}`);
      expect((await call(a, "198.51.100.7", [], invented.join(", "))).status).toBe(429);
      // The same invented chain with an invented forwarded address and no secret.
      expect(
        (await call(a, "198.51.100.7", forged(null, fresh(i)), invented.join(","))).status,
      ).toBe(429);
    }
    // Another caller, with the first caller's address invented on the left, has its own bucket.
    expect((await call(a, "198.51.100.8", [], "198.51.100.7")).status).toBe(404);
  });

  it("X-Levyrail-Client-Address with no forwarder header is ignored", async () => {
    const a = appOf(t.db);
    await spend(a, "198.51.100.7");
    for (let i = 0; i < 10; i += 1)
      expect((await call(a, "198.51.100.7", forged(null, fresh(i)))).status).toBe(429);
    // It cannot spend another caller's bucket either: B is still served its full limit.
    for (let i = 0; i < 5; i += 1) await call(a, "198.51.100.7", forged(null, "203.0.113.9"));
    expect(await statuses([call(a, "203.0.113.9")])).toEqual([404]);
    expect((await call(a, "203.0.113.9")).status).toBe(404);
    expect((await call(a, "203.0.113.9")).status).toBe(429);
    expect(logged.filter((m) => m.startsWith("client address:"))).toHaveLength(0);
  });

  it.each(WRONG_SECRETS)("a wrong secret (%s) is not believed", async (_name, secretHeaders) => {
    const a = appOf(t.db);
    await spend(a, "198.51.100.7");
    for (let i = 0; i < 10; i += 1) {
      const r = await call(a, "198.51.100.7", [
        ...secretHeaders,
        [FORWARDED_ADDRESS_HEADER, fresh(i)],
      ]);
      expect(r.status).toBe(429);
    }
    // Nor does it spend the bucket of the address it names.
    expect((await call(a, fresh(0))).status).toBe(404);
    expect((await call(a, fresh(0))).status).toBe(404);
    expect((await call(a, fresh(0))).status).toBe(429);
  });

  it.each(["True-Client-IP", "CF-Connecting-IP", "X-Real-IP", "Forwarded"])(
    "an invented %s is ignored, with and without a wrong secret",
    async (name) => {
      const a = appOf(t.db);
      await spend(a, "198.51.100.7");
      for (let i = 0; i < 10; i += 1) {
        const value = name === "Forwarded" ? `for=${fresh(i)}` : fresh(i);
        expect((await call(a, "198.51.100.7", [[name, value]])).status).toBe(429);
        expect(
          (
            await call(a, "198.51.100.7", [
              [name, value],
              [FORWARDER_HEADER, "x".repeat(40)],
              [FORWARDED_ADDRESS_HEADER, value],
            ])
          ).status,
        ).toBe(429);
      }
      expect((await call(a, fresh(0))).status).toBe(404);
    },
  );

  it("the forms of one address are one bucket, in the chain and from the forwarder", async () => {
    const a = appOf(t.db);
    // Chain (direct caller): IPv4 and its IPv4-mapped IPv6 forms.
    const v4 = ["198.51.100.7", "::ffff:198.51.100.7", "::FFFF:198.51.100.7", "::ffff:c633:6407"];
    expect(await statuses([call(a, v4[0] ?? "")])).toEqual([404]);
    expect((await call(a, v4[1] ?? "")).status).toBe(404);
    for (const form of v4) expect((await call(a, form)).status).toBe(429);
    expect((await call(a, "0:0:0:0:0:ffff:c633:6407")).status).toBe(429);
    // Chain: the spellings of one IPv6 address, and the other addresses of its /64 (ADR-005 §7).
    const v6 = [
      "2001:db8:1:2::1",
      "2001:0db8:0001:0002:0000:0000:0000:0001",
      "2001:DB8:1:2::1",
      "2001:db8:1:2:0:0:0:1",
      "2001:db8:1:2::2",
      "2001:db8:1:2:ffff:ffff:ffff:ffff",
    ];
    expect((await call(a, v6[0] ?? "")).status).toBe(404);
    expect((await call(a, v6[1] ?? "")).status).toBe(404);
    for (const form of v6) expect((await call(a, form)).status).toBe(429);
    expect((await call(a, "2001:db8:1:3::1")).status).toBe(404); // another /64 is another caller

    // From the trusted front (the right secret), behind one proxy address: the same rule.
    const front = (address: string) => call(a, "10.0.0.9", forged(SECRET, address));
    const named4 = ["203.0.113.9", "::ffff:203.0.113.9", "::FFFF:CB00:7109", " 203.0.113.9 "];
    expect((await front(named4[0] ?? "")).status).toBe(404);
    expect((await front(named4[1] ?? "")).status).toBe(404);
    for (const form of named4) expect((await front(form)).status).toBe(429);
    const named6 = ["2001:db8:9:9::1", "2001:0DB8:0009:0009:0:0:0:1", "2001:db8:9:9::beef"];
    expect((await front(named6[0] ?? "")).status).toBe(404);
    expect((await front(named6[1] ?? "")).status).toBe(404);
    for (const form of named6) expect((await front(form)).status).toBe(429);
    // The front's visitor and a direct caller at the same address are one client, one bucket.
    expect((await call(a, "203.0.113.9")).status).toBe(429);
    expect((await call(a, "::ffff:203.0.113.9")).status).toBe(429);
    expect(logged).toEqual([]);
  });

  it("a wrong secret is answered exactly as no headers: status, body, RateLimit headers", async () => {
    const a = appOf(t.db);
    // Two callers, A with forged headers and B without, walk the same steps of their own buckets.
    const A = "198.51.100.7";
    const B = "203.0.113.9";
    for (let step = 0; step < LIMIT + 10; step += 1) {
      const [, wrong] = WRONG_SECRETS[step % WRONG_SECRETS.length] ?? ["", []];
      const withForged = await call(a, A, [...wrong, [FORWARDED_ADDRESS_HEADER, fresh(step)]]);
      const plain = await call(a, B);
      expect(withForged).toEqual(plain);
      expect(withForged.status).toBe(step < LIMIT ? 404 : 429);
    }
    // At its limit the caller stayed at 429 across ten invented values (the loop above), and the
    // refused header is one fixed log line, however many were sent.
    expect(logged.filter((m) => m.startsWith("client address:"))).toHaveLength(1);
  });

  it("the right secret with an address that is none is 503, never the chain", async () => {
    const a = appOf(t.db);
    const none = [
      "not-an-address",
      "",
      " ",
      "198.51.100",
      "198.51.100.7:443",
      "[2001:db8::1]",
      "fe80::1%eth0",
      "198.51.100.7, 203.0.113.9",
      "198.51.100.7/32",
      "unknown",
    ];
    for (const address of none) {
      const r = await call(a, "198.51.100.7", forged(SECRET, address));
      expect([address, r.status]).toEqual([address, 503]);
    }
    // No address header at all, and a doubled one (two addresses in one value).
    expect((await call(a, "198.51.100.7", [[FORWARDER_HEADER, SECRET]])).status).toBe(503);
    expect(
      (
        await call(a, "198.51.100.7", [
          [FORWARDER_HEADER, SECRET],
          [FORWARDED_ADDRESS_HEADER, "198.51.100.7"],
          [FORWARDED_ADDRESS_HEADER, "198.51.100.7"],
        ])
      ).status,
    ).toBe(503);
    // None of those was counted at the chain address: its bucket is still whole.
    await spend(a, "198.51.100.7");
    // And at a spent chain address the answer is still the refusal, not the chain's 429.
    expect((await call(a, "198.51.100.7", forged(SECRET, "not-an-address"))).status).toBe(503);
  });

  it("the secret and the addresses never appear in a response or a log line", async () => {
    const a = appOf(t.db);
    const canaries = ["192.0.2.201", "192.0.2.202", "192.0.2.203", "2001:db8:ca:ca::1"];
    const real = "198.51.100.7";
    for (let round = 0; round < LIMIT + 1; round += 1) {
      await call(a, real, forged(null, canaries[0] ?? ""));
      for (const [, wrong] of WRONG_SECRETS)
        await call(a, real, [...wrong, [FORWARDED_ADDRESS_HEADER, canaries[1] ?? ""]]);
      await call(a, real, forged(SECRET, canaries[2] ?? "")); // believed: 404, then 429
      await call(a, real, forged(SECRET, canaries[3] ?? ""));
      await call(a, real, forged(SECRET, "canary-not-an-address")); // 503
      await call(a, real, [["True-Client-IP", canaries[0] ?? ""]], "192.0.2.204, 192.0.2.205");
    }
    const seen = [...bodies, ...logged].join("\n").toLowerCase();
    expect(bodies.length).toBeGreaterThan(0);
    expect(logged.length).toBeGreaterThan(0);
    const forbidden = [
      SECRET,
      SECRET.slice(0, 12),
      SECRET.slice(-12),
      "x".repeat(12),
      "canary",
      real,
      "192.0.2.",
      "2001:db8",
      "10.0.0.9",
    ];
    for (const value of forbidden) expect(seen).not.toContain(value.toLowerCase());
  });
});
