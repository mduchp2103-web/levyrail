// ADR-005 §2.3, §5.3, §5.4: reading a session, GET and DELETE /v1/session. PGlite, all migrations.
// Two tenants (A, B; two sites each from the harness), one signed-in person and session each.
// No function creates a session yet (C1's single sign-in function is a later slice): the test
// inserts the rows as the owner, like packages/db/test/sessions.pg.test.ts.
import { randomUUID } from "node:crypto";
import { type Db, authEvents } from "@levyrail/db";
import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CSRF_COOKIE,
  SESSION_COOKIE,
  csrfToken,
  newSessionSecret,
  sealSession,
} from "../../src/auth/session-cookie.js";
import { createApp } from "../../src/index.js";
import { PEPPER, setupActions } from "../actions-harness.js";

const SECRET = "s".repeat(40);
let t: Awaited<ReturnType<typeof setupActions>>;
let app: ReturnType<typeof createApp>;
interface Signed {
  id: string;
  cookie: string;
  csrf: string;
  user: string;
  org: string;
}
let a: Signed;
let b: Signed;

async function signIn(
  org: string,
  name: string,
  ttl = "8 hours",
  age = "0 seconds",
): Promise<Signed> {
  const person = randomUUID();
  const user = randomUUID();
  const id = randomUUID();
  const { secret, secretHash } = newSessionSecret();
  await t.db.execute(
    sql`insert into people (id, email) values (${person}::uuid, ${`${name}@example.com`})`,
  );
  await t.db.execute(
    sql`insert into users (id, org_id, display_name, person_id) values (${user}::uuid, ${org}::uuid, ${name}, ${person}::uuid)`,
  );
  await t.db.execute(sql`
    with x as (select clock_timestamp() - ${age}::interval as at)
    insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
    select ${id}::uuid, ${org}::uuid, ${user}::uuid, ${person}::uuid, ${secretHash}, ${"0".repeat(64)},
           x.at, x.at + ${ttl}::interval from x`);
  return {
    id,
    cookie: `${SESSION_COOKIE}=${sealSession(SECRET, id, secret)}`,
    csrf: csrfToken(SECRET, id),
    user,
    org,
  };
}

beforeEach(async () => {
  t = await setupActions();
  app = createApp({ db: t.db, apiKey: { pepper: PEPPER }, session: { sessionSecret: SECRET } });
  a = await signIn(t.A.org, "ann");
  b = await signIn(t.B.org, "bob");
});
afterEach(async () => {
  await t.client.close();
});

const call = (method: string, headers: Record<string, string>) =>
  app.request("/v1/session", { method, headers });
const cleared = (res: Response) =>
  res.headers
    .getSetCookie()
    .filter((c) => /Max-Age=0/.test(c))
    .map((c) => c.split("=")[0])
    .sort();

describe("GET /v1/session", () => {
  it("answers who is signed in, from the session's own org only", async () => {
    const res = await call("GET", { Cookie: a.cookie });
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      user: { id: a.user, display_name: "ann" },
      org: { id: a.org },
      locked: false,
    });
    expect(typeof body.expires_at).toBe("string");
    // Nothing of tenant B, and no secret, in A's answer.
    const text = JSON.stringify(body);
    for (const leak of [b.user, b.org, "secret", "hash"]) expect(text).not.toContain(leak);
    const other = (await (await call("GET", { Cookie: b.cookie })).json()) as {
      org: { id: string };
    };
    expect(other.org.id).toBe(b.org);
  });

  it("no cookie → 401 without touching cookies; a dead or forged cookie → 401 and both cookies cleared", async () => {
    const none = await call("GET", {});
    expect(none.status).toBe(401);
    expect(cleared(none)).toEqual([]);

    const expired = await signIn(t.A.org, "old", "8 hours", "9 hours");
    const [name, value = ""] = a.cookie.split("=");
    const forged = `${String(name)}=${value.slice(0, -2)}xx`;
    const otherKey = `${SESSION_COOKIE}=${sealSession("z".repeat(40), a.id, newSessionSecret().secret)}`;
    const wrongSecret = `${SESSION_COOKIE}=${sealSession(SECRET, a.id, newSessionSecret().secret)}`;
    const unknown = `${SESSION_COOKIE}=${sealSession(SECRET, randomUUID(), newSessionSecret().secret)}`;
    const twice = `${a.cookie}; ${b.cookie}`;
    const answers: string[] = [];
    for (const cookie of [
      expired.cookie,
      forged,
      otherKey,
      wrongSecret,
      unknown,
      twice,
      `${SESSION_COOKIE}=`,
    ]) {
      const res = await call("GET", { Cookie: cookie });
      expect([cookie.slice(0, 40), res.status]).toEqual([cookie.slice(0, 40), 401]);
      expect(cleared(res)).toEqual([CSRF_COOKIE, SESSION_COOKIE]);
      answers.push(await res.text());
    }
    // One body for every reason: nothing says whether the session exists.
    expect(new Set(answers).size).toBe(1);
  });

  it("a forged cookie never reaches the database", async () => {
    let reads = 0;
    const counting = {
      execute: (q: unknown) => {
        reads += 1;
        return (t.db as unknown as { execute: (q: unknown) => Promise<unknown> }).execute(q);
      },
      transaction: () => {
        reads += 1;
        return Promise.reject(new Error("unexpected"));
      },
    } as unknown as Db;
    const guarded = createApp({
      db: counting,
      apiKey: { pepper: PEPPER },
      session: { sessionSecret: SECRET },
    });
    const res = await guarded.request("/v1/session", {
      headers: { Cookie: `${SESSION_COOKIE}=a.b.c` },
    });
    expect(res.status).toBe(401);
    expect(reads).toBe(0);
  });

  it("a cookie together with an API key is refused: one credential per request", async () => {
    const key = await t.humanKey(t.A);
    const res = await call("GET", { Cookie: a.cookie, Authorization: `Bearer ${key}` });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe("ambiguous_credentials");
  });
});

describe("DELETE /v1/session", () => {
  const events = async (org: string) =>
    (await t.db.select().from(authEvents).where(eq(authEvents.orgId, org))).map((e) => e.kind);

  it("with the CSRF token: ends the session at once, clears both cookies, records signed_out", async () => {
    const res = await call("DELETE", { Cookie: a.cookie, "X-CSRF-Token": a.csrf });
    expect(res.status).toBe(204);
    expect(cleared(res)).toEqual([CSRF_COOKIE, SESSION_COOKIE]);
    expect((await call("GET", { Cookie: a.cookie })).status).toBe(401); // revoked: refused at once
    expect(await events(a.org)).toEqual(["signed_out"]);
    // Tenant B is untouched.
    expect((await call("GET", { Cookie: b.cookie })).status).toBe(200);
    expect(await events(b.org)).toEqual([]);
  });

  it("without, with a wrong, or with another session's CSRF token → 403 csrf_failed and still signed in", async () => {
    for (const headers of [
      { Cookie: a.cookie },
      { Cookie: a.cookie, "X-CSRF-Token": "wrong" },
      { Cookie: a.cookie, "X-CSRF-Token": b.csrf }, // B's token is useless for A's session
    ] as Record<string, string>[]) {
      const res = await call("DELETE", headers);
      expect(res.status).toBe(403);
      expect(((await res.json()) as { code: string }).code).toBe("csrf_failed");
    }
    expect((await call("GET", { Cookie: a.cookie })).status).toBe(200);
    expect(await events(a.org)).toEqual([]);
  });

  it("signing out twice, or with no or a dead session, is 204 and writes nothing more", async () => {
    await call("DELETE", { Cookie: a.cookie, "X-CSRF-Token": a.csrf });
    for (const headers of [
      { Cookie: a.cookie, "X-CSRF-Token": a.csrf },
      {},
      { Cookie: `${SESSION_COOKIE}=x` },
    ]) {
      const res = await call("DELETE", headers);
      expect(res.status).toBe(204);
      expect(cleared(res)).toEqual([CSRF_COOKIE, SESSION_COOKIE]);
    }
    expect(await events(a.org)).toEqual(["signed_out"]);
  });
});

// Independent review (opus) at d711e17.
describe("review fixes", () => {
  it("an API key alone on a session-only route is 403 session_required, not 'ambiguous'", async () => {
    const key = await t.humanKey(t.A);
    for (const method of ["GET", "DELETE"]) {
      const res = await call(method, { Authorization: `Bearer ${key}` });
      expect([method, res.status]).toEqual([method, 403]);
      expect(((await res.json()) as { code: string }).code).toBe("session_required");
    }
    // Both credentials together stay 400 ambiguous_credentials, also with an empty header.
    for (const authorization of [`Bearer ${key}`, ""]) {
      const res = await call("GET", { Cookie: a.cookie, Authorization: authorization });
      expect(res.status).toBe(400);
    }
  });

  it("every answer of these routes is Cache-Control: no-store", async () => {
    const key = await t.humanKey(t.A);
    const answers = [
      await call("GET", { Cookie: a.cookie }), // 200
      await call("GET", {}), // 401
      await call("GET", { Cookie: `${SESSION_COOKIE}=x` }), // 401, cleared
      await call("GET", { Authorization: `Bearer ${key}` }), // 403
      await call("GET", { Cookie: a.cookie, Authorization: `Bearer ${key}` }), // 400
      await call("DELETE", { Cookie: a.cookie }), // 403 csrf
      await call("DELETE", {}), // 204
      await call("DELETE", { Cookie: a.cookie, "X-CSRF-Token": a.csrf }), // 204
    ];
    expect(answers.map((r) => r.status)).toEqual([200, 401, 401, 403, 400, 403, 204, 204]);
    for (const r of answers) expect(r.headers.get("Cache-Control")).toBe("no-store");
  });

  it("a session whose person was deleted is not a live session: 401 and cleared cookies", async () => {
    await t.db.execute(
      sql`update people set deleted_at = clock_timestamp() where id = (select person_id from users where id = ${a.user}::uuid)`,
    );
    const res = await call("GET", { Cookie: a.cookie });
    expect(res.status).toBe(401);
    expect(cleared(res)).toEqual([CSRF_COOKIE, SESSION_COOKIE]);
    expect((await call("GET", { Cookie: b.cookie })).status).toBe(200);
  });
});

describe("user.email (#321, ADR-005 §2.3)", () => {
  const email = async (cookie: string) =>
    ((await (await call("GET", { Cookie: cookie })).json()) as { user: { email?: string } }).user
      .email;

  it("each session answers the address of its own person, never another tenant's", async () => {
    expect(await email(a.cookie)).toBe("ann@example.com");
    expect(await email(b.cookie)).toBe("bob@example.com");
    const text = await (await call("GET", { Cookie: a.cookie })).text();
    expect(text).not.toContain("bob@example.com");
  });

  // The session can end between `resolve_session` and `session_email` (a sign-out in another
  // tab, the person deleted): the address is then null and the answer is the 401 of a dead
  // session, never a 200 without or with a stale address (independent review).
  for (const [what, end] of [
    [
      "revoked",
      () => sql`update sessions set revoked_at = clock_timestamp() where id = ${a.id}::uuid`,
    ],
    [
      "person deleted",
      () =>
        sql`update people set deleted_at = clock_timestamp() where id = (select person_id from users where id = ${a.user}::uuid)`,
    ],
  ] as const)
    it(`a session that ends before its address is read (${what}) → 401, cookies cleared, no address`, async () => {
      let ended = 0;
      const racing = new Proxy(t.db, {
        get(target, prop, receiver) {
          if (prop !== "execute") return Reflect.get(target, prop, receiver) as unknown;
          return async (query: unknown) => {
            if (JSON.stringify(query).includes("session_email(") && ended++ === 0)
              await t.db.execute(end());
            return (target.execute as (q: unknown) => Promise<unknown>)(query);
          };
        },
      });
      app = createApp({
        db: racing,
        apiKey: { pepper: PEPPER },
        session: { sessionSecret: SECRET },
      });
      const res = await call("GET", { Cookie: a.cookie });
      expect(ended).toBe(1);
      expect(res.status).toBe(401);
      expect(cleared(res)).toEqual([CSRF_COOKIE, SESSION_COOKIE]);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      expect(await res.text()).not.toMatch(/example\.com/);
      // Tenant B is not affected.
      expect(await email(b.cookie)).toBe("bob@example.com");
    });
});

describe("wiring", () => {
  it("the routes do not exist without the session secret, and refuse a weak one", async () => {
    expect((await t.app.request("/v1/session")).status).toBe(404);
    expect(() =>
      createApp({ db: t.db, apiKey: { pepper: PEPPER }, session: { sessionSecret: "short" } }),
    ).toThrow(/LEVYRAIL_SESSION_SECRET/);
  });
});
