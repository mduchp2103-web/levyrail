// ADR-005 §2.1 (Verify), §2.2, §2.3 and §5.1–§5.3: POST /v1/auth/magic-link/verify.
// PGlite with all migrations. Two tenants: two addresses sign in and each gets its own account;
// A's session never shows B's address. The route is mounted on its own Hono app here; wiring it
// into `createApp` is a separate step (LEV-006 PR C).
import type { PGlite } from "@electric-sql/pglite";
import { VerifyResponse } from "@levyrail/contracts/api";
import { type Db, createMagicLink } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { freshPglite } from "../../../../packages/db/test/pglite.js";
import { keyedHash, newToken, normalizeEmail, tokenHash } from "../../src/auth/identity.js";
import { registerMagicLinkVerify } from "../../src/auth/magic-link-verify.js";
import { registerSessionRoutes } from "../../src/auth/session.js";
import { awaitSafeWindow } from "./window-guard.js";

const SECRET = "s".repeat(40);
const KEY = "k".repeat(32);
let client: PGlite;
let db: Db;
let logged: string[];
beforeEach(async () => {
  ({ client, db } = await freshPglite());
  logged = [];
});
afterEach(async () => {
  await client.close();
});

const build = (
  over: {
    ip?: string;
    signupsPerIpDay?: number;
    verifyIpPerHour?: number;
    db?: Db;
    authDb?: Db;
  } = {},
) => {
  const app = new Hono();
  registerMagicLinkVerify(app, {
    authDb: over.authDb ?? db,
    db: over.db ?? db,
    sessionSecret: SECRET,
    ipHashKey: KEY,
    ...(over.verifyIpPerHour === undefined ? {} : { verifyIpPerHour: over.verifyIpPerHour }),
    signupsPerIpDay: over.signupsPerIpDay ?? 5,
    freeBudgetMicros: 5_000_000n,
    socketAddress: () => over.ip ?? "203.0.113.7",
    logger: { error: (m) => logged.push(m) },
  });
  registerSessionRoutes(app, { db, sessionSecret: SECRET });
  return app;
};
/** A live token for an address, as the request route would have stored it. */
async function issue(email: string): Promise<string> {
  const token = newToken();
  const hash = tokenHash(token);
  // The request route stores the normalised address; so does this stand-in for it.
  const address = normalizeEmail(email);
  if (hash === null || address === null) throw new Error("no hash");
  const ok = await createMagicLink(db, {
    email: address,
    tokenHash: hash,
    ipHmac: keyedHash(KEY, "ip", "198.51.100.1"),
    ttlSeconds: 900,
    maxLive: 3,
  });
  expect(ok).toBe(true);
  return token;
}
const verify = (a: Hono, body: unknown, headers: Record<string, string> = {}) =>
  a.request("/v1/auth/magic-link/verify", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
const count = async (table: string): Promise<number> => {
  const r: unknown = await db.execute(sql.raw(`select count(*)::int as n from ${table}`));
  return (r as { rows: { n: number }[] }).rows[0]?.n ?? -1;
};
const cookieHeader = (res: Response): string =>
  res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");

describe("POST /v1/auth/magic-link/verify", () => {
  it("a good token creates the account and a session; the cookies carry the flags of §2.3", async () => {
    const a = build();
    const res = await verify(a, { token: await issue("Ann@Example.com") });
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const body = (await res.json()) as {
      user: { id: string; display_name: string; email: string };
      org: { id: string; name: string };
      csrf_token: string;
      expires_at: string;
    };
    expect(Object.keys(body).sort()).toEqual(["csrf_token", "expires_at", "org", "user"]);
    expect(VerifyResponse.safeParse(body).success).toBe(true); // the public contract, as published
    expect(body.user.email).toBe("ann@example.com");
    expect(body.csrf_token).toMatch(/^[A-Za-z0-9_-]{16,256}$/);
    // 8 hours, absolute.
    const ms = new Date(body.expires_at).getTime() - Date.now();
    expect(ms).toBeGreaterThan(8 * 3600_000 - 60_000);
    expect(ms).toBeLessThanOrEqual(8 * 3600_000 + 1000);
    const [session, csrf] = res.headers.getSetCookie();
    expect(session).toMatch(
      /^__Host-levyrail_session=[^;]+; Path=\/; Secure; SameSite=Strict; HttpOnly; Max-Age=\d+$/,
    );
    // Never longer than the 8 hours of the session.
    for (const cookie of [session, csrf]) {
      const age = Number(/Max-Age=(\d+)/.exec(cookie ?? "")?.[1]);
      expect(age).toBeGreaterThanOrEqual(28_790);
      expect(age).toBeLessThanOrEqual(28_800);
    }
    expect(csrf).toMatch(
      /^__Host-levyrail_csrf=[^;]+; Path=\/; Secure; SameSite=Strict; Max-Age=\d+$/,
    );
    expect(csrf).toContain(body.csrf_token);
    // The cookie is a real session: GET /v1/session answers for the same person.
    const me = await a.request("/v1/session", { headers: { Cookie: cookieHeader(res) } });
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({
      user: { id: body.user.id, email: "ann@example.com" },
      org: { id: body.org.id },
    });
  });

  it("a token works once: a reused token and two concurrent verifies give exactly one session", async () => {
    const a = build();
    const once = await issue("ann@example.com");
    expect((await verify(a, { token: once })).status).toBe(200);
    const again = await verify(a, { token: once });
    expect(again.status).toBe(400);
    expect(again.headers.getSetCookie()).toEqual([]);
    const racy = await issue("bob@example.com");
    const both = await Promise.all([verify(a, { token: racy }), verify(a, { token: racy })]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 400]);
    expect(await count("sessions")).toBe(2);
  });

  it("unknown, malformed, expired and used tokens are one byte-identical 400 invalid_token without cookies", async () => {
    const a = build();
    const used = await issue("ann@example.com");
    await verify(a, { token: used });
    const expired = await issue("old@example.com");
    await client.exec(
      "update magic_link_tokens set created_at = now() - interval '2 hours', expires_at = now() - interval '1 hour' where email = 'old@example.com'",
    );
    const answers = [];
    for (const token of [newToken(), used, expired, "short", "", "x".repeat(500), "ä".repeat(43)]) {
      const res = await verify(a, { token });
      answers.push({
        s: res.status,
        b: await res.text(),
        h: [...res.headers.entries()].sort(),
        c: res.headers.getSetCookie(),
      });
    }
    for (const x of answers) expect(x).toEqual(answers[0]);
    expect(answers[0]?.s).toBe(400);
    expect(JSON.parse(answers[0]?.b ?? "{}")).toMatchObject({ code: "invalid_token" });
    expect(answers[0]?.c).toEqual([]);
    expect(await count("sessions")).toBe(1);
  });

  it("the first verify provisions exactly one account; a second sign-in provisions nothing (§5.2)", async () => {
    const a = build();
    const tables = [
      "people",
      "organizations",
      "users",
      "budgets",
      "policies",
      "action_agents",
      "sessions",
    ];
    const counts = async () => Promise.all(tables.map(count));
    const before = await counts();
    expect((await verify(a, { token: await issue("ann@example.com") })).status).toBe(200);
    const first = await counts();
    // +1 person, +2 orgs (the account and its client), +1 user, +1 budget, +1 policy, +1 agent, +1 session.
    expect(first.map((n, i) => n - (before[i] ?? 0))).toEqual([1, 2, 1, 1, 1, 1, 1]);
    expect((await verify(a, { token: await issue("ann@example.com") })).status).toBe(200);
    const second = await counts();
    expect(second.map((n, i) => n - (first[i] ?? 0))).toEqual([0, 0, 0, 0, 0, 0, 1]);
  });

  it("the csrf_token it returns is this session's: a write with it passes, with another's it is 403", async () => {
    const a = build();
    const ann = await verify(a, { token: await issue("ann@example.com") });
    const bob = await verify(a, { token: await issue("bob@example.com") });
    const annCsrf = ((await ann.json()) as { csrf_token: string }).csrf_token;
    const bobCsrf = ((await bob.json()) as { csrf_token: string }).csrf_token;
    const del = (csrf: string) =>
      a.request("/v1/session", {
        method: "DELETE",
        headers: { Cookie: cookieHeader(ann), "X-CSRF-Token": csrf },
      });
    expect((await del(bobCsrf)).status).toBe(403);
    expect((await del(annCsrf)).status).toBe(204);
  });

  it("two addresses are two accounts; A's session never shows B's address", async () => {
    const a = build();
    const ann = await verify(a, { token: await issue("ann@example.com") });
    const bob = await verify(a, { token: await issue("bob@example.com") });
    const [annBody, bobBody] = (await Promise.all([ann.json(), bob.json()])) as {
      user: { id: string; email: string };
      org: { id: string };
    }[];
    expect(annBody?.org.id).not.toBe(bobBody?.org.id);
    const meAnn = await a.request("/v1/session", { headers: { Cookie: cookieHeader(ann) } });
    const text = await meAnn.text();
    expect(text).toContain("ann@example.com");
    expect(text).not.toContain("bob@example.com");
    expect(text).not.toContain(bobBody?.org.id ?? "?");
  });

  it("the per-IP sign-up limit answers 429 with Retry-After and keeps the token (§5.2)", async () => {
    const limited = build({ signupsPerIpDay: 1 });
    await awaitSafeWindow();
    expect((await verify(limited, { token: await issue("one@example.com") })).status).toBe(200);
    const second = await issue("two@example.com");
    const refused = await verify(limited, { token: second });
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);
    expect(Number(refused.headers.get("Retry-After"))).toBeLessThanOrEqual(86_400);
    expect(refused.headers.getSetCookie()).toEqual([]);
    // The narrowest bucket that applied: the daily sign-up limit, one answer, one limit (§2.5).
    expect(refused.headers.get("RateLimit-Limit")).toBe("1");
    expect(refused.headers.get("RateLimit-Remaining")).toBe("0");
    expect(refused.headers.get("RateLimit-Reset")).toBe(refused.headers.get("Retry-After"));
    expect(await count("sessions")).toBe(1);
    // Nothing was written for the refused one and its token is still good from another address.
    const elsewhere = build({ signupsPerIpDay: 1, ip: "203.0.113.99" });
    expect((await verify(elsewhere, { token: second })).status).toBe(200);
  });

  it("refuses a credential, another content type, extra fields and non-JSON, and sets no cookie", async () => {
    const a = build();
    const token = await issue("ann@example.com");
    const cases: Response[] = [
      await verify(a, { token }, { Authorization: "Bearer x" }),
      await verify(a, { token }, { "Content-Type": "text/plain" }),
      await verify(a, { token, org_id: "00000000-0000-0000-0000-000000000000" }),
      await verify(a, { token, email: "bob@example.com" }),
      await verify(a, "not json"),
      await verify(a, "[]"),
      await verify(a, {}),
      await verify(a, { token: 5 }),
    ];
    for (const res of cases) {
      expect(res.status).toBe(400);
      expect(res.headers.getSetCookie()).toEqual([]);
      expect(await res.text()).not.toContain("ann@example.com");
    }
    // None of them consumed the token.
    expect((await verify(a, { token })).status).toBe(200);
  });

  it("the per-IP hourly limit (§2.5) answers 429 with its own RateLimit headers before any auth work", async () => {
    const a = build({ verifyIpPerHour: 2 });
    const live = await issue("ann@example.com");
    await awaitSafeWindow();
    expect((await verify(a, { token: newToken() })).status).toBe(400);
    expect((await verify(a, { token: newToken() })).status).toBe(400);
    const refused = await verify(a, { token: live });
    expect(refused.status).toBe(429);
    expect(refused.headers.get("RateLimit-Limit")).toBe("2");
    expect(refused.headers.get("RateLimit-Remaining")).toBe("0");
    expect(Number(refused.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);
    expect(Number(refused.headers.get("Retry-After"))).toBeLessThanOrEqual(3600);
    expect(refused.headers.getSetCookie()).toEqual([]);
    // The refused request did not touch the token; another client gets in with it.
    expect(await count("sessions")).toBe(0);
    expect((await verify(build({ ip: "203.0.113.99" }), { token: live })).status).toBe(200);
  });

  it("a body over 4 KiB is refused without consuming anything", async () => {
    const a = build();
    const token = await issue("ann@example.com");
    const big = await verify(a, { token, pad: "x".repeat(5000) });
    expect(big.status).toBe(400);
    expect((await verify(a, { token })).status).toBe(200);
  });

  it("an unusable client address is a 503 that is not a refusal of the token", async () => {
    const noIp = new Hono();
    registerMagicLinkVerify(noIp, {
      authDb: db,
      db,
      sessionSecret: SECRET,
      ipHashKey: KEY,
      signupsPerIpDay: 5,
      freeBudgetMicros: 5_000_000n,
      socketAddress: () => undefined,
      logger: { error: (m) => logged.push(m) },
    });
    const token = await issue("ann@example.com");
    const res = await verify(noIp, { token });
    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).toBe("5");
    expect((await verify(build(), { token })).status).toBe(200);
  });

  it("a database failure whose detail holds the secrets is a 503 and prints none of them; the token stays good", async () => {
    // The failing insert names its row in `detail`: the IP HMAC and the session secret hash.
    await client.exec(`
      create function leak() returns trigger language plpgsql as $$
      begin
        raise exception 'boom' using errcode = 'XX001',
          detail = format('ip_hmac %s secret_hash %s', new.ip_hmac, new.secret_hash);
      end $$;
      create trigger leak before insert on sessions for each row execute function leak();`);
    const token = await issue("Ann@Example.com");
    const res = await verify(build(), { token });
    const out = `${await res.text()} ${[...res.headers.entries()].flat().join(" ")} ${logged.join(" ")}`;
    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).toBe("5");
    expect(res.headers.getSetCookie()).toEqual([]);
    for (const secret of [
      "ann@example.com",
      "ann",
      tokenHash(token) ?? "?",
      keyedHash(KEY, "ip", "203.0.113.7"),
      "secret_hash",
    ])
      expect(out).not.toContain(secret);
    expect(logged).toEqual(["magic link verify: database error XX001"]);
    await client.exec("drop trigger leak on sessions");
    expect((await verify(build(), { token })).status).toBe(200);
  });

  it("a serialization failure or deadlock is a retryable 503, not 'invalid': the link still works", async () => {
    for (const code of ["40001", "40P01"]) {
      const stub = {
        transaction: () => {
          throw Object.assign(new Error("rolled back"), { code });
        },
      } as unknown as Db;
      const token = await issue(`u${code}@example.com`);
      const res = await verify(build({ authDb: stub }), { token });
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ retryable: true });
      expect((await verify(build(), { token })).status).toBe(200);
    }
  });

  it("when the new session cannot be read after the commit: 503 not retryable, no cookie, the session is ended", async () => {
    let first = true;
    const flaky = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "transaction" && first) {
          first = false;
          return () => {
            throw new Error("tenant pool blip");
          };
        }
        return Reflect.get(target, prop, receiver) as unknown;
      },
    });
    const res = await verify(build({ db: flaky }), { token: await issue("ann@example.com") });
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: "service_unavailable", retryable: false });
    expect(res.headers.get("Retry-After")).toBeNull();
    expect(res.headers.getSetCookie()).toEqual([]);
    // The spent token's session cannot be used by anyone and is ended, not left live for 8 hours.
    expect(await count("sessions")).toBe(1);
    expect(await count("sessions where revoked_at is not null")).toBe(1);
  });

  it("refuses short secrets when it is built", () => {
    const base = {
      authDb: db,
      db,
      ipHashKey: KEY,
      signupsPerIpDay: 5,
      freeBudgetMicros: 5_000_000n,
    };
    expect(() => {
      registerMagicLinkVerify(new Hono(), { ...base, sessionSecret: "short" });
    }).toThrow(/LEVYRAIL_SESSION_SECRET/);
    expect(() => {
      registerMagicLinkVerify(new Hono(), { ...base, sessionSecret: SECRET, ipHashKey: "short" });
    }).toThrow(/LEVYRAIL_IP_HASH_KEY/);
  });
});
