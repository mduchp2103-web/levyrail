// REAL POSTGRES, ADR-005 §18: the owner's page of totals, `POST /v1/owner/step-up` and
// `GET /v1/owner/totals`. Two organizations, each with a user and a session: A's user is the owner.
// What is proved: a right code with the owner's session earns the cookie; everyone else, and every
// refusal, gets the router's own 404 (same status, body and headers) and does not touch the owner's
// count; the count is per owner (the sixth try is 429 even with a right code); a used step is
// refused; the cookie is bound to its session, expires after 10 minutes and ends with the session.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type RateLimitHit } from "@levyrail/db";
import { delegatedTenant } from "../../../packages/db/test/delegated-fixtures.js";
import {
  describePg,
  freshPostgres,
  queryRows,
  type FreshPostgres,
} from "../../../packages/db/test/pg.js";
import {
  CSRF_HEADER,
  SESSION_COOKIE,
  csrfToken,
  newSessionSecret,
  sessionTag,
  sealSession,
} from "../src/auth/session-cookie.js";
import { OWNER_COOKIE } from "../src/routes/owner.js";
import { base32Decode, ownerConfig, totpCode } from "../src/owner/step-up.js";
import { createApp } from "../src/index.js";
import { PEPPER } from "./actions-harness.js";

const SECRET = "s".repeat(40);
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
/** A new 160-bit secret for each world: used steps are global, as the secret is one in production. */
function newSecretBase32(): string {
  const bytes = randomBytes(20);
  let bits = 0;
  let value = 0;
  let out = "";
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += ALPHABET.charAt((value >> bits) & 31);
    }
    value &= (1 << bits) - 1;
  }
  return out;
}

interface Person {
  readonly user: string;
  readonly session: string;
  readonly cookie: string;
  readonly csrf: string;
}

describePg("the owner's page of totals (ADR-005 §18, real Postgres)", () => {
  let pgx: FreshPostgres;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
  });
  afterAll(async () => {
    await pgx.close();
  });

  const signIn = async (org: string): Promise<Person> => {
    const [user, personId, id] = [randomUUID(), randomUUID(), randomUUID()];
    const { secret, secretHash } = newSessionSecret();
    await pgx.admin.execute(
      sql`insert into people (id, email) values (${personId}::uuid, ${`p-${id.slice(0, 8)}@example.com`})`,
    );
    await pgx.admin.execute(
      sql`insert into users (id, org_id, display_name, person_id) values (${user}::uuid, ${org}::uuid, 'ann', ${personId}::uuid)`,
    );
    await pgx.admin.execute(sql`
      insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
      select ${id}::uuid, ${org}::uuid, ${user}::uuid, ${personId}::uuid, ${secretHash}, ${"0".repeat(64)},
             x.c, x.c + interval '8 hours' from (select clock_timestamp() as c) x`);
    return {
      user,
      session: id,
      cookie: `${SESSION_COOKIE}=${sealSession(SECRET, id, secret)}`,
      csrf: csrfToken(SECRET, id),
    };
  };

  /** Another live session of the same user (a new sign-in on another device). */
  const anotherSession = async (p: Person, org: string): Promise<Person> => {
    const id = randomUUID();
    const { secret, secretHash } = newSessionSecret();
    await pgx.admin.execute(sql`
      insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
      select ${id}::uuid, ${org}::uuid, ${p.user}::uuid, u.person_id, ${secretHash}, ${"0".repeat(64)},
             x.c, x.c + interval '8 hours' from users u, (select clock_timestamp() as c) x where u.id = ${p.user}::uuid`);
    return {
      user: p.user,
      session: id,
      cookie: `${SESSION_COOKIE}=${sealSession(SECRET, id, secret)}`,
      csrf: csrfToken(SECRET, id),
    };
  };

  /** Two tenants; A's user is the owner. `clock.t` is the owner routes' clock. */
  const world = async (
    totals: () => Promise<string> = () => Promise.resolve('{"accounts":3}'),
    hit?: (bucket: string, windowSeconds: number, max: number) => Promise<RateLimitHit>,
  ) => {
    const k = String(++n);
    const a = await delegatedTenant(pgx, `OwA${k}`, 1_000_000n);
    const b = await delegatedTenant(pgx, `OwB${k}`, 1_000_000n);
    const owner = await signIn(a.org);
    const stranger = await signIn(b.org);
    const b32 = newSecretBase32();
    const totp = base32Decode(b32) as Uint8Array;
    const config = ownerConfig({
      LEVYRAIL_OWNER_USER_ID: owner.user,
      LEVYRAIL_OWNER_TOTP_SECRET: b32,
    });
    if (config === null) throw new Error("owner config");
    const clock = { t: Date.now() };
    const logs: string[] = [];
    const app = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      session: { sessionSecret: SECRET },
      owner: {
        config,
        readTotals: totals,
        ...(hit === undefined ? {} : { hit }),
        now: () => clock.t,
        budgetMs: 400,
        logger: { info: (m) => logs.push(m), error: (m) => logs.push(m) },
      },
    });
    const code = (offset = 0) => totpCode(totp, Math.floor(clock.t / 30_000) + offset);
    const step = (p: Person, body: unknown, extra: Record<string, string> = {}) =>
      app.request("/v1/owner/step-up", {
        method: "POST",
        headers: {
          Cookie: p.cookie,
          [CSRF_HEADER]: p.csrf,
          "Content-Type": "application/json",
          ...extra,
        },
        body: typeof body === "string" ? body : JSON.stringify(body),
      });
    const totalsOf = (p: Person, ownerCookie?: string) =>
      app.request("/v1/owner/totals", {
        headers: { Cookie: ownerCookie === undefined ? p.cookie : `${p.cookie}; ${ownerCookie}` },
      });
    const earn = async (p: Person, offset = 0): Promise<string> => {
      const r = await step(p, { code: code(offset) });
      expect(r.status).toBe(204);
      const set = r.headers.get("Set-Cookie") ?? "";
      return set.split(";")[0] as string;
    };
    const count = async (): Promise<number> => {
      const [row] = await queryRows<{ c: string }>(
        pgx.admin,
        sql`select coalesce(sum(count), 0)::text as c from rate_limit_buckets where bucket = ${`owner_code:${owner.user}`}`,
      );
      return Number(row?.c ?? "0");
    };
    return { app, owner, stranger, clock, logs, code, step, totalsOf, earn, count, orgA: a.org };
  };

  /** What must be equal between two 404s: status, body (the path aside) and headers (the limiter's aside). */
  const shape = async (r: Response) => {
    const headers = [...r.headers.entries()]
      .filter(([k]) => !k.toLowerCase().startsWith("ratelimit"))
      .sort(([x], [y]) => x.localeCompare(y));
    const body = (await r.text()).replace(/"instance":"[^"]*"/, '"instance":"-"');
    return { status: r.status, headers, body };
  };

  it("a right code with the owner's session earns the cookie; the totals need it; the answer is no-store", async () => {
    const w = await world();
    const r = await w.step(w.owner, { code: w.code() });
    expect(r.status).toBe(204);
    const set = r.headers.get("Set-Cookie") ?? "";
    expect(set).toMatch(
      new RegExp(
        `^${OWNER_COOKIE}=v1\\.\\d+\\.[A-Za-z0-9_-]+; Path=/v1/owner; Max-Age=600; HttpOnly; Secure; SameSite=Strict$`,
      ),
    );
    expect(set).not.toContain(w.owner.session);
    expect(r.headers.get("Levyrail-Session")).toBeNull();
    const ok = await w.totalsOf(w.owner, set.split(";")[0]);
    expect(ok.status).toBe(200);
    expect(ok.headers.get("Cache-Control")).toBe("no-store");
    expect(await ok.json()).toEqual({ accounts: 3 });
    expect(w.logs).toEqual(["owner totals read"]);
    expect((await w.totalsOf(w.owner)).status).toBe(404); // no step-up cookie
  });

  it("every refusal is the router's own 404, and only the owner's wrong code touches the count", async () => {
    const w = await world();
    const unknown = await shape(
      await w.app.request("/v1/owner/nothing", { headers: { Cookie: w.owner.cookie } }),
    );
    expect(unknown.status).toBe(404);
    const refusals: Array<[string, Response]> = [
      [
        "no session",
        await w.app.request("/v1/owner/step-up", {
          method: "POST",
          body: JSON.stringify({ code: w.code() }),
        }),
      ],
      ["another user, right code", await w.step(w.stranger, { code: w.code() })],
      [
        "the owner without the CSRF header",
        await w.app.request("/v1/owner/step-up", {
          method: "POST",
          headers: { Cookie: w.owner.cookie },
          body: JSON.stringify({ code: w.code() }),
        }),
      ],
      [
        "cookie with an Authorization header",
        await w.step(w.owner, { code: w.code() }, { Authorization: "Bearer x" }),
      ],
      ["totals, no session", await w.app.request("/v1/owner/totals")],
      ["totals, another user", await w.totalsOf(w.stranger)],
    ];
    for (const [label, r] of refusals)
      expect([label, await shape(r)]).toEqual([label, { ...unknown, body: unknown.body }]);
    expect(await w.count()).toBe(0); // none of them reached the count
    const wrong = await w.step(w.owner, { code: w.code() === "000000" ? "000001" : "000000" });
    expect(await shape(wrong)).toEqual(unknown);
    expect(await w.count()).toBe(1); // the owner's wrong code counts
    expect(await shape(await w.step(w.owner, "not json"))).toEqual(unknown);
    expect(await shape(await w.step(w.owner, { code: 123456 }))).toEqual(unknown);
    expect(await w.count()).toBe(3);
  });

  it("the sixth try is refused with 429 even with the right code, and a new session does not reset it", async () => {
    const w = await world();
    for (let i = 0; i < 5; i++)
      expect(
        (await w.step(w.owner, { code: "000000" === w.code() ? "000001" : "000000" })).status,
      ).toBe(404);
    const sixth = await w.step(w.owner, { code: w.code() });
    expect(sixth.status).toBe(429);
    expect(sixth.headers.get("Retry-After")).not.toBeNull();
    // the count is the owner's, not the session's: a new session of the owner is refused the same
    const second = await anotherSession(w.owner, w.orgA);
    expect((await w.step(second, { code: w.code() })).status).toBe(429);
    expect((await w.step(w.owner, { code: w.code() })).status).toBe(429);
  });

  it("a code is used once, in two buckets; the next step's code is a new use", async () => {
    const w = await world();
    expect((await w.step(w.owner, { code: w.code() })).status).toBe(204);
    expect((await w.step(w.owner, { code: w.code() })).status).toBe(404); // the same step again
    const bucket = `owner_used:${createHash("sha256")
      .update(`${w.owner.user}|${String(Math.floor(w.clock.t / 30_000))}`)
      .digest("hex")}`;
    const used = await queryRows<{ window_seconds: number }>(
      pgx.admin,
      sql`select window_seconds from rate_limit_buckets where bucket = ${bucket} order by window_seconds`,
    );
    expect(used.map((u) => u.window_seconds)).toEqual([86_399, 86_400]);
    expect((await w.step(w.owner, { code: w.code(1) })).status).toBe(204); // the next step: unused
  });

  it("the cookie is bound to its session, lasts 10 minutes, and ends with the session", async () => {
    const w = await world();
    const cookie = await w.earn(w.owner);
    expect((await w.totalsOf(w.owner, cookie)).status).toBe(200);
    expect((await w.totalsOf(w.stranger, cookie)).status).toBe(404); // another user, the owner's cookie
    w.clock.t += 599_000;
    expect((await w.totalsOf(w.owner, cookie)).status).toBe(200);
    w.clock.t += 2_000;
    expect((await w.totalsOf(w.owner, cookie)).status).toBe(404); // expired
    const fresh = await w.earn(w.owner, 1);
    expect((await w.totalsOf(w.owner, fresh)).status).toBe(200);
    await pgx.admin.execute(
      sql`update sessions set revoked_at = clock_timestamp() where id = ${w.owner.session}::uuid`,
    );
    expect((await w.totalsOf(w.owner, fresh)).status).toBe(404); // the session ended
  });

  it("the totals failing or slow: 503 with no detail, no cached failure; a good answer is kept", async () => {
    let calls = 0;
    let mode: "ok" | "fail" | "hang" = "fail";
    const w = await world(() => {
      calls += 1;
      if (mode === "fail") return Promise.reject(new Error("canary-77 table x"));
      if (mode === "hang") return new Promise<string>(() => undefined);
      return Promise.resolve('{"accounts":9}');
    });
    const cookie = await w.earn(w.owner);
    for (const m of ["fail", "hang"] as const) {
      mode = m;
      const r = await w.totalsOf(w.owner, cookie);
      expect(r.status).toBe(503);
      expect(await r.text()).not.toContain("canary-77");
    }
    mode = "ok";
    expect((await w.totalsOf(w.owner, cookie)).status).toBe(200);
    const before = calls;
    expect((await w.totalsOf(w.owner, cookie)).status).toBe(200);
    expect(calls).toBe(before); // kept for a minute
    expect(w.logs.join(" ")).not.toMatch(/\d{3}/);
  });

  it("a revoked session, a locked organization and a client switch are the same 404, and count nothing", async () => {
    const w = await world();
    const unknown = await shape(
      await w.app.request("/v1/owner/nothing", { headers: { Cookie: w.owner.cookie } }),
    );
    const gone = await anotherSession(w.owner, w.orgA);
    await pgx.admin.execute(
      sql`update sessions set revoked_at = clock_timestamp() where id = ${gone.session}::uuid`,
    );
    expect(await shape(await w.step(gone, { code: w.code() }))).toEqual(unknown);
    // another user's session with the right code: a client switch gives the session another user id
    expect(await shape(await w.step(w.stranger, { code: w.code() }))).toEqual(unknown);
    await pgx.admin.execute(
      sql`select * from set_account_lock(${w.orgA}::uuid, 'on', 'ops', 'test')`,
    );
    expect(await shape(await w.step(w.owner, { code: w.code() }))).toEqual(unknown);
    expect(await shape(await w.totalsOf(w.owner))).toEqual(unknown);
    expect(await w.count()).toBe(0);
  });

  it("two requests with one right code: one wins; a counter window turning over does not free a used step", async () => {
    const w = await world();
    const [r1, r2] = await Promise.all([
      w.step(w.owner, { code: w.code() }),
      w.step(w.owner, { code: w.code() }),
    ]);
    expect([r1.status, r2.status].sort()).toEqual([204, 404]);
    // The seam: a counter that forgets one window of every bucket after the first use (a window
    // that turned over). The other window still refuses, whichever turned.
    for (const forgotten of [86_400, 86_399]) {
      const seen = new Map<string, number>();
      const x = await world(undefined, (bucket, windowSeconds, max) => {
        const k = `${bucket}|${String(windowSeconds)}`;
        const n = (seen.get(k) ?? 0) + 1;
        seen.set(k, windowSeconds === forgotten ? 0 : n); // this window "turns over" at every hit
        return Promise.resolve({
          allowed: n <= max,
          limit: max,
          remaining: 0,
          resetAt: new Date(),
        });
      });
      expect((await x.step(x.owner, { code: x.code() })).status).toBe(204);
      expect((await x.step(x.owner, { code: x.code() })).status).toBe(404);
    }
  });

  it("a right code with another session's tag (Levyrail-Expected-Session) is the 404 and counts nothing", async () => {
    const w = await world();
    const unknown = await shape(
      await w.app.request("/v1/owner/nothing", { headers: { Cookie: w.owner.cookie } }),
    );
    const other = sessionTag(SECRET, w.stranger.session);
    const r = await w.step(w.owner, { code: w.code() }, { "Levyrail-Expected-Session": other });
    expect(await shape(r)).toEqual(unknown);
    expect(await w.count()).toBe(0);
    const own = sessionTag(SECRET, w.owner.session);
    expect(
      (await w.step(w.owner, { code: w.code() }, { "Levyrail-Expected-Session": own })).status,
    ).toBe(204);
  });

  it("a counter that throws or never answers is 503, no-store, no cookie, for the tries and for the used step", async () => {
    for (const failing of ["owner_code", "owner_used"] as const) {
      for (const how of ["throw", "hang"] as const) {
        const x = await world(undefined, (bucket, windowSeconds, max) => {
          if (!bucket.startsWith(`${failing}:`))
            return Promise.resolve({
              allowed: true,
              limit: max,
              remaining: max,
              resetAt: new Date(Date.now() + windowSeconds * 1000),
            });
          return how === "throw"
            ? Promise.reject(new Error("canary-77"))
            : new Promise<RateLimitHit>(() => undefined);
        });
        const r = await x.step(x.owner, { code: x.code() });
        expect([failing, how, r.status]).toEqual([failing, how, 503]);
        expect(r.headers.get("Cache-Control")).toBe("no-store");
        expect(r.headers.get("Set-Cookie")).toBeNull();
        expect(await r.text()).not.toContain("canary-77");
      }
    }
  });
});
