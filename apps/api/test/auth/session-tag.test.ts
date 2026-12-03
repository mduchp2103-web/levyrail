// ADR-005 §9 (issue #340): the session tag on answers (`Levyrail-Session`) and the optional request
// header `Levyrail-Expected-Session` (`409 session_changed`). PGlite, all migrations.
// Two tenants (A and B), two sessions in one "cookie jar": every case that names a tag is tried
// with the other tenant's tag too, and a refused write is checked to have written nothing.
import { randomUUID } from "node:crypto";
import { apiKeys, approvals } from "@levyrail/db";
import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  SESSION_COOKIE,
  csrfToken,
  newSessionSecret,
  sealSession,
  sessionTag,
} from "../../src/auth/session-cookie.js";
import { createApp } from "../../src/index.js";
import { PEPPER, T0, call, setupActions } from "../actions-harness.js";
import { awaitSafeWindow } from "./window-guard.js";

const SECRET = "s".repeat(40);
const TAG = "Levyrail-Session";
const EXPECTED = "Levyrail-Expected-Session";
let t: Awaited<ReturnType<typeof setupActions>>;
let app: ReturnType<typeof createApp>;
interface Signed {
  id: string;
  cookie: string;
  csrf: string;
  tag: string;
  user: string;
  person: string;
  org: string;
}
let a: Signed;
let b: Signed;

/** A session row (and, unless given, a new user and person) in `org`, inserted as the owner. */
async function signIn(
  org: string,
  name: string,
  of?: { user: string; person: string },
): Promise<Signed> {
  const user = of?.user ?? randomUUID();
  const person = of?.person ?? randomUUID();
  const id = randomUUID();
  const { secret, secretHash } = newSessionSecret();
  if (of === undefined) {
    await t.db.execute(
      sql`insert into people (id, email) values (${person}::uuid, ${`${name}@example.com`})`,
    );
    await t.db.execute(
      sql`insert into users (id, org_id, display_name, person_id) values (${user}::uuid, ${org}::uuid, ${name}, ${person}::uuid)`,
    );
  }
  await t.db.execute(sql`
    insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
    select ${id}::uuid, ${org}::uuid, ${user}::uuid, ${person}::uuid, ${secretHash}, ${"0".repeat(64)},
           x.c, x.c + interval '8 hours' from (select clock_timestamp() as c) x`);
  return {
    id,
    cookie: `${SESSION_COOKIE}=${sealSession(SECRET, id, secret)}`,
    csrf: csrfToken(SECRET, id),
    tag: sessionTag(SECRET, id),
    user,
    person,
    org,
  };
}

const build = (rateLimit?: { keyPerMinute: number }) =>
  createApp({
    db: t.db,
    apiKey: { pepper: PEPPER },
    cmsReader: t.cms,
    now: () => T0,
    session: { sessionSecret: SECRET },
    ...(rateLimit === undefined
      ? {}
      : {
          rateLimit: {
            ipHashKey: "k".repeat(32),
            socketAddress: () => "203.0.113.7",
            ipPerMinute: 10_000,
            keyPerMinute: rateLimit.keyPerMinute,
          },
        }),
  });

beforeEach(async () => {
  t = await setupActions();
  app = build();
  a = await signIn(t.A.org, "ann");
  b = await signIn(t.B.org, "bob");
});
afterEach(async () => {
  await t.client.close();
});

/** A request with `s`'s cookie and CSRF token (writes), and any extra headers. */
const withSession = (
  s: Signed,
  method: string,
  path: string,
  body?: unknown,
  extra: Record<string, string> = {},
  server: ReturnType<typeof createApp> = app,
) =>
  server.request(path, {
    method,
    headers: {
      Cookie: s.cookie,
      "Content-Type": "application/json",
      "X-CSRF-Token": s.csrf, // GET /v1/api-keys needs it too (ADR-005 §2.9); other GETs ignore it
      ...extra,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const code = async (r: Response) => ((await r.json()) as { code?: string }).code;
const keyRows = async (org: string) =>
  (await t.db.select({ id: apiKeys.id }).from(apiKeys).where(eq(apiKeys.orgId, org))).length;
const humanKey = { kind: "human" };

/** Tenant A's agent proposes one action; returns its id and snapshot hash. */
async function proposed(): Promise<{ id: string; hash: string }> {
  const agent = await t.agentKey(t.A);
  const w = (await (
    await call(app, "POST", "/v1/workflows", agent, { site_id: t.A.sites[0] }, "w-1")
  ).json()) as { workflow_id: string };
  const res = await call(
    app,
    "POST",
    "/v1/actions",
    agent,
    {
      workflow_id: w.workflow_id,
      title: "Title",
      content: "Body",
      expires_at: new Date(T0.getTime() + 3_600_000).toISOString(),
    },
    "a-1",
  );
  const body = (await res.json()) as { action_id: string; snapshot_hash: string };
  return { id: body.action_id, hash: body.snapshot_hash };
}

describe("sessionTag (ADR-005 §9 item 1)", () => {
  it("is 43 base64url characters, the same for one session, different between sessions", async () => {
    const second = await signIn(a.org, "ann", a); // the same user, a second session
    expect(a.tag).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(sessionTag(SECRET, a.id)).toBe(a.tag);
    expect(new Set([a.tag, b.tag, second.tag]).size).toBe(3);
    expect(second.user).toBe(a.user);
  });

  it("is not the CSRF token, does not hold the session id, and depends on the server secret", () => {
    expect(a.tag).not.toBe(a.csrf);
    expect(a.tag).not.toContain(a.id);
    expect(a.tag).not.toContain(a.id.replaceAll("-", ""));
    expect(sessionTag("t".repeat(40), a.id)).not.toBe(a.tag);
  });

  it("refuses a secret shorter than 32 bytes", () => {
    expect(() => sessionTag("short", a.id)).toThrow(RangeError);
  });
});

describe("the tag on answers (item 2, test a)", () => {
  it("every session route names the session that was used, whatever the status", async () => {
    const act = randomUUID();
    const cases: [string, string, number, unknown?][] = [
      ["GET", "/v1/session", 200],
      ["GET", "/v1/api-keys", 200],
      ["GET", "/v1/usage", 200],
      ["GET", "/v1/policy", 200],
      ["GET", "/v1/kill-switch", 200],
      ["GET", `/v1/actions/${act}`, 404],
      ["GET", `/v1/actions/${act}/receipt`, 404],
      // a person has no agent scope: 403 forbidden_scope
      ["POST", "/v1/actions", 403, {}],
      ["POST", "/v1/api-keys", 400, {}],
    ];
    for (const s of [a, b])
      for (const [method, path, status, body] of cases) {
        const r = await withSession(s, method, path, body);
        expect(r.status, `${method} ${path}`).toBe(status);
        expect(r.headers.get(TAG), `${method} ${path}`).toBe(s.tag);
      }
  });

  it("the other tenant's action is a 404 that names the reader's session; HEAD names it too", async () => {
    const act = await proposed();
    const mine = await withSession(a, "GET", `/v1/actions/${act.id}`);
    expect([mine.status, mine.headers.get(TAG)]).toEqual([200, a.tag]);
    const foreign = await withSession(b, "GET", `/v1/actions/${act.id}`);
    expect([foreign.status, foreign.headers.get(TAG)]).toEqual([404, b.tag]);
    const head = await withSession(a, "HEAD", `/v1/actions/${act.id}`);
    expect(head.headers.get(TAG)).toBe(a.tag);
  });

  it("a request that runs out of time still names its session (the 503 of the time budget)", async () => {
    // The session is read with a plain statement; the route's own work is a transaction, which
    // here never ends: the request is past its budget after the session was named.
    const hung = new Proxy(t.db, {
      get(target, prop) {
        if (prop === "transaction") return () => new Promise(() => undefined);
        const v: unknown = Reflect.get(target, prop, target);
        return typeof v === "function" ? (v as (...x: unknown[]) => unknown).bind(target) : v;
      },
    });
    const slow = createApp({
      db: hung,
      apiKey: { pepper: PEPPER },
      now: () => T0,
      timeoutMs: 300,
      session: { sessionSecret: SECRET },
    });
    const r = await withSession(a, "GET", "/v1/usage", undefined, {}, slow);
    expect([r.status, await code(r), r.headers.get(TAG)]).toEqual([
      503,
      "service_unavailable",
      a.tag,
    ]);
  });

  it("also on a 403 csrf_failed", async () => {
    const bad = await withSession(a, "POST", "/v1/api-keys", humanKey, { "X-CSRF-Token": "no" });
    expect([bad.status, await code(bad), bad.headers.get(TAG)]).toEqual([
      403,
      "csrf_failed",
      a.tag,
    ]);
  });

  it("DELETE /v1/session names the session it ended", async () => {
    const r = await withSession(a, "DELETE", "/v1/session");
    expect([r.status, r.headers.get(TAG)]).toEqual([204, a.tag]);
    // the session is gone: asking again is not a live session, so no tag
    const again = await withSession(a, "GET", "/v1/session");
    expect([again.status, again.headers.get(TAG)]).toEqual([401, null]);
  });

  it("a key's answer has none, nor one with no cookie or an invalid cookie", async () => {
    const key = await t.agentKey(t.A);
    const keyed = await call(app, "GET", "/v1/usage", key);
    expect([keyed.status, keyed.headers.get(TAG)]).toEqual([200, null]);
    // a cookie together with a key is two credentials: 400, and no session was read, so no tag
    const both = await app.request("/v1/usage", {
      headers: { Cookie: a.cookie, Authorization: `Bearer ${key}` },
    });
    expect([both.status, await code(both), both.headers.get(TAG)]).toEqual([
      400,
      "ambiguous_credentials",
      null,
    ]);
    const none = await app.request("/v1/session");
    expect([none.status, none.headers.get(TAG)]).toEqual([401, null]);
    for (const cookie of [`${SESSION_COOKIE}=nonsense`, `${a.cookie}x`]) {
      const r = await app.request("/v1/session", { headers: { Cookie: cookie } });
      expect([r.status, r.headers.get(TAG)], cookie).toEqual([401, null]);
    }
  });

  it("two sessions of one user in one jar answer each with its own tag", async () => {
    const second = await signIn(a.org, "ann", a);
    const [r1, r2] = [
      await withSession(a, "GET", "/v1/session"),
      await withSession(second, "GET", "/v1/session"),
    ];
    expect([r1.headers.get(TAG), r2.headers.get(TAG)]).toEqual([a.tag, second.tag]);
  });

  it("a locked org's session answers 403 account_locked with its tag (test e)", async () => {
    await t.db.execute(
      sql`select org_id from lock_account(${t.A.org}::uuid, 'ops:on-call', 'abuse report 77, internal')`,
    );
    const r = await withSession(a, "GET", "/v1/usage");
    expect([r.status, await code(r), r.headers.get(TAG)]).toEqual([403, "account_locked", a.tag]);
    // the other tenant's session is not locked and names its own
    const other = await withSession(b, "GET", "/v1/usage");
    expect([other.status, other.headers.get(TAG)]).toEqual([200, b.tag]);
    // a locked person may still sign out
    const out = await withSession(a, "DELETE", "/v1/session");
    expect([out.status, out.headers.get(TAG)]).toEqual([204, a.tag]);
  });
});

describe("Levyrail-Expected-Session on writes (item 4, tests c and d)", () => {
  it("A's tag on B's cookie: 409 session_changed, nothing written in A or B, B's tag in the answer", async () => {
    const before = [await keyRows(a.org), await keyRows(b.org)];
    const r = await withSession(b, "POST", "/v1/api-keys", humanKey, { [EXPECTED]: a.tag });
    expect(r.status).toBe(409);
    expect(await r.json()).toMatchObject({
      code: "session_changed",
      status: 409,
      retryable: false,
    });
    expect(r.headers.get(TAG)).toBe(b.tag);
    expect([await keyRows(a.org), await keyRows(b.org)]).toEqual(before);
  });

  it("the same write with the cookie's own tag, or with no header, is taken", async () => {
    const own = await withSession(b, "POST", "/v1/api-keys", humanKey, { [EXPECTED]: b.tag });
    expect([own.status, own.headers.get(TAG)]).toEqual([201, b.tag]);
    const none = await withSession(b, "POST", "/v1/api-keys", humanKey);
    expect([none.status, none.headers.get(TAG)]).toEqual([201, b.tag]);
    expect([await keyRows(a.org), await keyRows(b.org)]).toEqual([0, 2]);
  });

  it("a malformed, empty or truncated value is a mismatch", async () => {
    for (const value of ["", "x", `${b.tag}x`, b.tag.slice(1), `${b.tag}=`, a.tag]) {
      const r = await withSession(b, "POST", "/v1/api-keys", humanKey, { [EXPECTED]: value });
      expect([r.status, await code(r)], JSON.stringify(value)).toEqual([409, "session_changed"]);
    }
    expect(await keyRows(b.org)).toBe(0);
  });

  it("is checked before the CSRF token, the scope and the route", async () => {
    // a wrong CSRF token with a wrong tag: the tag is what is said
    const csrf = await withSession(b, "POST", "/v1/api-keys", humanKey, {
      [EXPECTED]: a.tag,
      "X-CSRF-Token": "wrong",
    });
    expect([csrf.status, await code(csrf)]).toEqual([409, "session_changed"]);
    // a route a person has no scope for (agent only): still 409 rather than 403 forbidden_scope
    const scope = await withSession(b, "POST", "/v1/actions", {}, { [EXPECTED]: a.tag });
    expect([scope.status, await code(scope)]).toEqual([409, "session_changed"]);
    // a bad body is not read at all
    const body = await withSession(
      b,
      "POST",
      "/v1/api-keys",
      { nonsense: 1 },
      { [EXPECTED]: a.tag },
    );
    expect(await code(body)).toBe("session_changed");
  });

  it("covers the writes of the action routes: a decision with the other tenant's tag decides nothing", async () => {
    const act = await proposed();
    const path = `/v1/approvals/${act.id}/decision`;
    const body = { decision: "approve", snapshot_hash: act.hash };
    const rows = async () => (await t.db.select({ id: approvals.id }).from(approvals)).length;
    const before = await rows();

    const stale = await withSession(a, "POST", path, body, { [EXPECTED]: b.tag });
    expect([stale.status, await code(stale), stale.headers.get(TAG)]).toEqual([
      409,
      "session_changed",
      a.tag,
    ]);
    expect(await rows()).toBe(before);

    const right = await withSession(a, "POST", path, body, { [EXPECTED]: a.tag });
    expect(right.status).toBe(201);
    expect(right.headers.get(TAG)).toBe(a.tag);
  });

  it("DELETE /v1/session with another session's tag signs nobody out", async () => {
    const stale = await withSession(a, "DELETE", "/v1/session", undefined, { [EXPECTED]: b.tag });
    expect([stale.status, await code(stale), stale.headers.get(TAG)]).toEqual([
      409,
      "session_changed",
      a.tag,
    ]);
    expect((await withSession(a, "GET", "/v1/session")).status).toBe(200);
    const own = await withSession(a, "DELETE", "/v1/session", undefined, { [EXPECTED]: a.tag });
    expect(own.status).toBe(204);
  });

  it("a read ignores the header: reads are guarded by the tag on the answer", async () => {
    const r = await withSession(b, "GET", "/v1/session", undefined, { [EXPECTED]: a.tag });
    expect([r.status, r.headers.get(TAG)]).toEqual([200, b.tag]);
  });

  it("with an API key the header is ignored and the answer has no tag", async () => {
    const key = await t.agentKey(t.A);
    const r = await app.request("/v1/workflows", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
        "Idempotency-Key": '"w-key"',
        [EXPECTED]: a.tag,
      },
      body: JSON.stringify({ site_id: t.A.sites[0] }),
    });
    expect([r.status, r.headers.get(TAG)]).toEqual([201, null]);
  });

  it("the tenant still comes from the cookie: the header can fail a write, never redirect it", async () => {
    // B's cookie with A's tag fails; it never acts for A
    const r = await withSession(b, "POST", "/v1/api-keys", humanKey, { [EXPECTED]: a.tag });
    expect(r.status).toBe(409);
    const ok = await withSession(b, "POST", "/v1/api-keys", humanKey, { [EXPECTED]: b.tag });
    const created = (await ok.json()) as { id: string };
    expect(created.id).toBeDefined();
    expect([await keyRows(a.org), await keyRows(b.org)]).toEqual([0, 1]);
  });
});

describe("with the per-credential limit (fixed minutes: start away from a minute's end)", () => {
  beforeEach(async () => {
    await awaitSafeWindow();
  }, 30_000);

  it("a 429 names the session that was refused (item 2: whatever the status)", async () => {
    const limited = build({ keyPerMinute: 1 });
    expect((await withSession(b, "GET", "/v1/usage", undefined, {}, limited)).status).toBe(200);
    const second = await withSession(b, "GET", "/v1/usage", undefined, {}, limited);
    expect([second.status, second.headers.get(TAG)]).toEqual([429, b.tag]);
  });

  it("the expected-session check comes before the limit: a refused write does not count against it", async () => {
    const limited = build({ keyPerMinute: 1 });
    const refused = await withSession(
      b,
      "POST",
      "/v1/api-keys",
      humanKey,
      { [EXPECTED]: a.tag },
      limited,
    );
    expect(refused.status).toBe(409);
    // the one request of the minute is still there
    const ok = await withSession(b, "GET", "/v1/usage", undefined, {}, limited);
    expect(ok.status).toBe(200);
  });
});
