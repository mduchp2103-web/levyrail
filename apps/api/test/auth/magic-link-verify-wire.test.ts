// ADR-005 §2.1 (Verify), §2.5; LEV-006 PR C: POST /v1/auth/magic-link/verify through the full
// `createApp`, with the per-IP limiter of /v1/* in front. PGlite with all migrations. Two
// tenants: two addresses sign in from two clients; each session sees only its own account.
import type { PGlite } from "@electric-sql/pglite";
import { VerifyResponse } from "@levyrail/contracts/api";
import { type Db, createMagicLink } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { freshPglite } from "../../../../packages/db/test/pglite.js";
import { fakeHumanCheck } from "../../src/auth/human-check.js";
import { keyedHash, newToken, normalizeEmail, tokenHash } from "../../src/auth/identity.js";
import type { AuthDeps } from "../../src/auth/magic-link.js";
import { FakeEmailSender } from "../../src/auth/email-sender.js";
import { createApp } from "../../src/index.js";
import { awaitSafeWindow } from "./window-guard.js";

const SECRET = "s".repeat(40);
const KEY = "k".repeat(32);
let client: PGlite;
let db: Db;
beforeEach(async () => {
  await awaitSafeWindow();
  ({ client, db } = await freshPglite());
});
afterEach(async () => {
  await client.close();
});

const auth = (over: Partial<AuthDeps> = {}): AuthDeps => ({
  authDb: db,
  limitDb: db,
  humanCheck: fakeHumanCheck(),
  emailSender: new FakeEmailSender(),
  ipHashKey: KEY,
  appOrigin: "https://app.example.com",
  verify: { signupsPerIpDay: 5, freeBudgetMicros: 5_000_000n },
  ...over,
});
const app = (a: AuthDeps | { disabled: true } | undefined, ip = "203.0.113.7") =>
  createApp({
    db,
    apiKey: { pepper: "p".repeat(40) },
    session: { sessionSecret: SECRET },
    rateLimit: { ipHashKey: KEY, socketAddress: () => ip, ipPerMinute: 120 },
    ...(a === undefined ? {} : { auth: a }),
  });
/** An app whose sign-in routes see `ip` as the client address. */
const appFrom = (ip: string, over: Partial<AuthDeps> = {}) =>
  app(auth({ socketAddress: () => ip, ...over }), ip);

async function issue(email: string): Promise<string> {
  const token = newToken();
  const hash = tokenHash(token);
  const address = normalizeEmail(email);
  if (hash === null || address === null) throw new Error("no hash");
  expect(
    await createMagicLink(db, {
      email: address,
      tokenHash: hash,
      ipHmac: keyedHash(KEY, "ip", "198.51.100.1"),
      ttlSeconds: 900,
      maxLive: 3,
    }),
  ).toBe(true);
  return token;
}
const verify = (a: ReturnType<typeof app>, body: unknown, headers: Record<string, string> = {}) =>
  a.request("/v1/auth/magic-link/verify", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
const cookieHeader = (res: Response): string =>
  res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");

describe("verify route wired into createApp", () => {
  it("a good token signs in through the full app: 200, VerifyResponse, a cookie that GET /v1/session accepts", async () => {
    const a = appFrom("203.0.113.7");
    const res = await verify(a, { token: await issue("ann@example.com") });
    expect(res.status).toBe(200);
    const body = VerifyResponse.parse(await res.json());
    expect(body.user.email).toBe("ann@example.com");
    // The /v1/* limiter in front states its bucket on a success (the route set none).
    expect(res.headers.get("RateLimit-Limit")).toBe("120");
    const me = await a.request("/v1/session", { headers: { Cookie: cookieHeader(res) } });
    expect(me.status).toBe(200);
  });

  it("two tenants: each address gets its own org and a session that shows only its own address", async () => {
    const ann = await verify(appFrom("203.0.113.7"), { token: await issue("ann@example.com") });
    const bob = await verify(appFrom("198.51.100.9"), { token: await issue("bob@example.com") });
    expect(ann.status).toBe(200);
    expect(bob.status).toBe(200);
    const a = VerifyResponse.parse(await ann.json());
    const b = VerifyResponse.parse(await bob.json());
    expect(a.org.id).not.toBe(b.org.id);
    const app2 = appFrom("203.0.113.7");
    const seenByAnn = (await (
      await app2.request("/v1/session", { headers: { Cookie: cookieHeader(ann) } })
    ).json()) as { user: { email: string }; org: { id: string } };
    expect(seenByAnn.user.email).toBe("ann@example.com");
    expect(seenByAnn.org.id).toBe(a.org.id);
    const seenByBob = (await (
      await app2.request("/v1/session", { headers: { Cookie: cookieHeader(bob) } })
    ).json()) as { user: { email: string }; org: { id: string } };
    expect(seenByBob.user.email).toBe("bob@example.com");
    expect(seenByBob.org.id).toBe(b.org.id);
  });

  it("a 429 of the sign-ups-per-IP-day limit keeps its own headers; the outer limiter adds none", async () => {
    const a = appFrom("203.0.113.7", {
      verify: { signupsPerIpDay: 1, freeBudgetMicros: 5_000_000n },
    });
    expect((await verify(a, { token: await issue("ann@example.com") })).status).toBe(200);
    const refused = await verify(a, { token: await issue("bob@example.com") });
    expect(refused.status).toBe(429);
    expect(refused.headers.get("RateLimit-Limit")).toBe("1"); // not the outer 120
    expect(refused.headers.get("RateLimit-Remaining")).toBe("0");
    expect(refused.headers.getSetCookie()).toEqual([]);
  });

  it("the hourly verify limit of the route is enforced inside the full app", async () => {
    const a = appFrom("203.0.113.7", {
      verify: { signupsPerIpDay: 5, freeBudgetMicros: 5_000_000n, verifyIpPerHour: 2 },
    });
    for (let i = 0; i < 2; i++)
      expect((await verify(a, { token: "x".repeat(43) })).status).toBe(400);
    const refused = await verify(a, { token: "x".repeat(43) });
    expect(refused.status).toBe(429);
    expect(refused.headers.get("RateLimit-Limit")).toBe("2");
  });

  // Independent review (opus): the settings must reach the route, not a default of its own.
  it("LEVYRAIL_FREE_BUDGET_MICROS reaches the new account: the stored limit is the configured bigint", async () => {
    const a = appFrom("203.0.113.7", {
      verify: { signupsPerIpDay: 5, freeBudgetMicros: 2_500_000n },
    });
    const res = await verify(a, { token: await issue("ann@example.com") });
    expect(res.status).toBe(200);
    const body = VerifyResponse.parse(await res.json());
    const r: unknown = await db.execute(
      sql`select limit_micros::bigint::text as limit_micros from budgets where org_id = ${body.org.id}`,
    );
    expect((r as { rows: { limit_micros: string }[] }).rows).toEqual([{ limit_micros: "2500000" }]);
  });

  describe("trusted proxy hops reach the per-IP limits (ADR-005 §2.5)", () => {
    const oneSignUpPerDay = { signupsPerIpDay: 1, freeBudgetMicros: 5_000_000n };
    const xff = (value: string) => ({ "X-Forwarded-For": value });

    it("0 hops: X-Forwarded-For is ignored, two forwarded addresses behind one socket share a bucket", async () => {
      const a = appFrom("203.0.113.7", { verify: oneSignUpPerDay });
      const first = await verify(a, { token: await issue("ann@example.com") }, xff("198.51.100.1"));
      expect(first.status).toBe(200);
      const second = await verify(
        a,
        { token: await issue("bob@example.com") },
        xff("198.51.100.2"),
      );
      expect(second.status).toBe(429);
    });

    it("1 hop: the address the proxy appended counts, what the client wrote before it does not", async () => {
      const a = appFrom("203.0.113.7", { verify: oneSignUpPerDay, trustedProxyHops: 1 });
      // Different spoofed first entries, the same real client: one bucket.
      expect(
        (await verify(a, { token: await issue("ann@example.com") }, xff("9.9.9.9, 198.51.100.1")))
          .status,
      ).toBe(200);
      expect(
        (await verify(a, { token: await issue("bob@example.com") }, xff("8.8.8.8, 198.51.100.1")))
          .status,
      ).toBe(429);
      // A different real client behind the same socket: its own bucket.
      expect(
        (await verify(a, { token: await issue("eve@example.com") }, xff("9.9.9.9, 198.51.100.2")))
          .status,
      ).toBe(200);
    });
  });

  it("the route does not exist without the verify settings, with sign-in off, or without auth", async () => {
    const withoutVerify: { verify?: unknown } & AuthDeps = auth();
    delete withoutVerify.verify;
    expect((await verify(app(withoutVerify), { token: "t" })).status).toBe(404);
    expect((await verify(app({ disabled: true }), { token: "t" })).status).toBe(404);
    expect((await verify(app(undefined), { token: "t" })).status).toBe(404);
  });

  it("verify settings without the session secret are refused at start-up, not silently ignored", () => {
    expect(() => createApp({ db, apiKey: { pepper: "p".repeat(40) }, auth: auth() })).toThrow(
      /session/i,
    );
  });
});
