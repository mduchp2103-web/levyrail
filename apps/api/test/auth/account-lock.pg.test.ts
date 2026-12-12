// REAL POSTGRES: the account lock at the API's edge (issue #516; ADR-005 §2.1, §2.4, §5.9;
// docs/api-spec-v1.md §6.1). The operator locks an account (`lock_account`, migration 0042, run
// as the owner); every session and every API key of its orgs then answers `403 account_locked`
// on every route, before the per-credential rate limit and the scope; a session may still be
// ended; a valid magic link gives no session and is kept for after the unlock.
// Two unrelated accounts X and Y, each made by a real sign-in (an account org and its
// workspace), the tenant pool as `levyrail_app` and the sign-in on the auth pool. X is locked;
// Y must not notice in any case.
import { randomUUID } from "node:crypto";
import * as schema from "@levyrail/db";
import { type Db, createMagicLink, withOrg } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Hono } from "hono";
import pg from "pg";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../../packages/db/test/pg.js";
import { keyedHash, newToken, tokenHash } from "../../src/auth/identity.js";
import { registerMagicLinkVerify } from "../../src/auth/magic-link-verify.js";
import {
  CSRF_COOKIE,
  SESSION_COOKIE,
  csrfToken,
  newSessionSecret,
  sealSession,
} from "../../src/auth/session-cookie.js";
import { createApp } from "../../src/index.js";
import { awaitSafeWindow } from "./window-guard.js";

const SECRET = "s".repeat(40);
const KEY = "k".repeat(32);
const PEPPER = "p".repeat(40);
const LABEL = "ops:on-call";
const REASON = "abuse report 4711, internal";

interface Signed {
  /** Both cookies of the session, as a browser sends them. */
  cookie: string;
  csrf: string;
  user: string;
  /** The workspace org of the session. */
  org: string;
}
interface Problem {
  code?: string;
  status?: number;
  type?: string;
}

describePg("account lock at the API's edge: sessions, keys, sign-in (real Postgres)", () => {
  let pgx: FreshPostgres;
  let authPool: pg.Pool;
  let auth: Db;
  let app: ReturnType<typeof createApp>;
  /** The same API with a per-credential limit of two requests a minute. */
  let limited: ReturnType<typeof createApp>;
  let verifyApp: Hono;
  let lockedNow = false;
  const X = { email: "xena@x-agency.example", account: "" };
  const Y = { email: "yuri@y-studio.example", account: "" };
  let x: Signed;
  let y: Signed;
  const keys = {} as Record<"xHuman" | "xAgent" | "yHuman" | "yAgent", string>;

  const issue = async (email: string): Promise<string> => {
    const token = newToken();
    const hash = tokenHash(token);
    if (hash === null) throw new Error("no hash");
    const ok = await createMagicLink(auth, {
      email,
      tokenHash: hash,
      ipHmac: keyedHash(KEY, "ip", "198.51.100.1"),
      ttlSeconds: 900,
      maxLive: 3,
    });
    expect(ok).toBe(true);
    return token;
  };
  const verify = async (token: string): Promise<Response> =>
    await verifyApp.request("/v1/auth/magic-link/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token }),
    });
  const signedOf = async (res: Response): Promise<Signed> => {
    expect(res.status).toBe(200);
    const pairs = res.headers.getSetCookie().map((c) => c.split(";")[0] ?? "");
    const csrf = pairs.find((c) => c.startsWith(`${CSRF_COOKIE}=`))?.slice(CSRF_COOKIE.length + 1);
    expect(pairs.some((c) => c.startsWith(`${SESSION_COOKIE}=`))).toBe(true);
    const body = (await res.json()) as { user: { id: string }; org: { id: string } };
    return { cookie: pairs.join("; "), csrf: csrf ?? "", user: body.user.id, org: body.org.id };
  };
  const signIn = async (email: string): Promise<Signed> =>
    signedOf(await verify(await issue(email)));

  /**
   * One more session of the same user, inserted by the owner (as session.pg.test.ts does): an
   * address gets three links an hour (`create_magic_link`), so not every session can be a sign-in.
   */
  const extraSession = async (s: Signed): Promise<Signed> => {
    const id = randomUUID();
    const { secret, secretHash } = newSessionSecret();
    await pgx.admin.execute(sql`
      insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
      select ${id}::uuid, u.org_id, u.id, u.person_id, ${secretHash}, ${"0".repeat(64)},
             t.c, t.c + interval '8 hours'
      from users u, (select clock_timestamp() as c) t where u.id = ${s.user}::uuid`);
    const csrf = csrfToken(SECRET, id);
    return {
      ...s,
      cookie: `${SESSION_COOKIE}=${sealSession(SECRET, id, secret)}; ${CSRF_COOKIE}=${csrf}`,
      csrf,
    };
  };

  const withSession = (s: Signed, method: string, path: string, csrf = true, body?: unknown) =>
    app.request(path, {
      method,
      headers: {
        Cookie: s.cookie,
        ...(csrf ? { "X-CSRF-Token": s.csrf } : {}),
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const withKey = (
    key: string,
    method: string,
    path: string,
    on: ReturnType<typeof createApp> = app,
  ) =>
    on.request(path, {
      method,
      headers: {
        Authorization: `Bearer ${key}`,
        ...(method === "GET" ? {} : { "Content-Type": "application/json" }),
      },
      ...(method === "GET" ? {} : { body: "{}" }),
    });
  const mintKey = async (s: Signed, body: unknown): Promise<string> => {
    const res = await withSession(s, "POST", "/v1/api-keys", true, body);
    expect(res.status).toBe(201);
    return ((await res.json()) as { key: string }).key;
  };

  /** `403 account_locked` as problem+json, with no cookie set or cleared and no operator note. */
  const expectLocked = async (res: Response) => {
    const text = await res.text();
    expect([res.status, text]).toEqual([403, expect.stringContaining('"code":"account_locked"')]);
    const body = JSON.parse(text) as Problem;
    expect(body.code).toBe("account_locked");
    expect(body.status).toBe(403);
    expect(res.headers.get("Content-Type")).toContain("application/problem+json");
    expect(res.headers.getSetCookie()).toEqual([]);
    expect(text).not.toMatch(/abuse|4711|ops:on-call|internal/);
  };
  const codeOf = async (res: Response) => [res.status, ((await res.json()) as Problem).code];

  const count = async (what: ReturnType<typeof sql>) =>
    (await queryRows<{ n: number }>(pgx.admin, sql`select count(*)::int as n from ${what}`))[0]?.n;
  const accountOf = async (org: string) =>
    (
      await queryRows<{ id: string | null }>(
        pgx.admin,
        sql`select parent_org_id as id from organizations where id = ${org}::uuid`,
      )
    )[0]?.id ?? "";
  /** Locks X as the operator does (the owner runs the function): the account and its workspace. */
  const lockX = async () => {
    const rows = await queryRows<{ org_id: string }>(
      pgx.admin,
      sql`select org_id from lock_account(${X.account}::uuid, ${LABEL}, ${REASON})`,
    );
    lockedNow = true;
    expect(rows.map((r) => r.org_id).sort()).toEqual([X.account, x.org].sort());
  };
  const unlockX = async () => {
    await queryRows(
      pgx.admin,
      sql`select org_id from unlock_account(${X.account}::uuid, ${LABEL}, 'cleared')`,
    );
    lockedNow = false;
  };

  beforeAll(async () => {
    pgx = await freshPostgres();
    // Every connection of the auth pool is a member of levyrail_auth only (ADR-005a).
    authPool = new pg.Pool({ ...pgx.adminPool.options, max: 5 });
    // Idle clients are terminated when the test database is dropped; that is expected.
    authPool.on("error", () => undefined);
    authPool.on("connect", (client) => {
      void client.query("set role levyrail_auth");
    });
    auth = drizzle(authPool, { schema });
    const deps = { db: pgx.app, apiKey: { pepper: PEPPER }, session: { sessionSecret: SECRET } };
    app = createApp(deps);
    limited = createApp({
      ...deps,
      rateLimit: {
        ipHashKey: KEY,
        socketAddress: () => "203.0.113.7",
        ipPerMinute: 10_000,
        keyPerMinute: 2,
      },
    });
    verifyApp = new Hono();
    registerMagicLinkVerify(verifyApp, {
      authDb: auth,
      db: pgx.app,
      sessionSecret: SECRET,
      ipHashKey: KEY,
      verifyIpPerHour: 1000,
      signupsPerIpDay: 50,
      freeBudgetMicros: 5_000_000n,
      socketAddress: () => "203.0.113.7",
    });

    x = await signIn(X.email);
    y = await signIn(Y.email);
    X.account = await accountOf(x.org);
    Y.account = await accountOf(y.org);
    // Two unrelated tenants: four different orgs.
    expect(new Set([x.org, y.org, X.account, Y.account]).size).toBe(4);
    keys.xHuman = await mintKey(x, { kind: "human" });
    keys.xAgent = await mintKey(x, { kind: "agent", agent_name: "writer" });
    keys.yHuman = await mintKey(y, { kind: "human" });
    keys.yAgent = await mintKey(y, { kind: "agent", agent_name: "writer" });
  }, 120_000);
  afterEach(async () => {
    if (lockedNow) await unlockX();
  });
  afterAll(async () => {
    await authPool.end();
    await pgx.close();
  });

  it("a session of the locked account answers 403 account_locked on every route, cookies untouched; the other tenant's session works", async () => {
    expect((await withSession(x, "GET", "/v1/session")).status).toBe(200); // control, before
    await lockX();

    await expectLocked(await withSession(x, "GET", "/v1/session"));
    await expectLocked(await withSession(x, "GET", "/v1/usage"));
    await expectLocked(await withSession(x, "GET", "/v1/api-keys"));
    await expectLocked(await withSession(x, "GET", "/v1/kill-switch"));
    // A write: refused as locked with the CSRF token, and no key is made.
    const live = await count(sql`api_keys where org_id = ${x.org}::uuid`);
    await expectLocked(await withSession(x, "POST", "/v1/api-keys", true, { kind: "human" }));
    expect(await count(sql`api_keys where org_id = ${x.org}::uuid`)).toBe(live);
    // The session row itself is untouched: locked, not ended.
    expect(
      await count(sql`sessions where org_id = ${x.org}::uuid and revoked_at is null`),
    ).toBeGreaterThan(0);

    const me = await withSession(y, "GET", "/v1/session");
    expect(me.status).toBe(200);
    expect(((await me.json()) as { org: { id: string }; locked: boolean }).org.id).toBe(y.org);
    expect((await withSession(y, "GET", "/v1/usage")).status).toBe(200);
    expect((await withSession(y, "GET", "/v1/api-keys")).status).toBe(200);
  });

  it("every API key of the locked account answers 403 account_locked, never 401 or forbidden_scope; the other tenant's keys work", async () => {
    // Before the lock: the keys work, and a route outside a key's scopes says forbidden_scope.
    for (const k of [keys.xHuman, keys.xAgent])
      expect((await withKey(k, "GET", "/v1/usage")).status).toBe(200);
    expect(await codeOf(await withKey(keys.xHuman, "POST", "/v1/workflows"))).toEqual([
      403,
      "forbidden_scope",
    ]);
    await lockX();

    for (const k of [keys.xHuman, keys.xAgent]) {
      await expectLocked(await withKey(k, "GET", "/v1/usage"));
      await expectLocked(await withKey(k, "GET", "/v1/kill-switch"));
      await expectLocked(await withKey(k, "GET", "/v1/policy"));
    }
    // A route whose scope the key lacks: still the lock, not the scope.
    await expectLocked(await withKey(keys.xHuman, "POST", "/v1/workflows"));
    await expectLocked(await withKey(keys.xAgent, "POST", "/v1/kill-switch"));

    for (const k of [keys.yHuman, keys.yAgent])
      expect((await withKey(k, "GET", "/v1/usage")).status).toBe(200);
    expect(await codeOf(await withKey(keys.yHuman, "POST", "/v1/workflows"))).toEqual([
      403,
      "forbidden_scope",
    ]);
    // A wrong secret is still 401, locked org or not: the lock is told to the key's holder only.
    const forged = `${keys.xHuman.slice(0, -4)}AAAA`;
    expect((await withKey(forged, "GET", "/v1/usage")).status).toBe(401);
  });

  it("the lock is answered before the per-credential rate limit: never 429 for a locked key, and nothing is counted", async () => {
    await awaitSafeWindow();
    await lockX();
    const buckets = () => count(sql`rate_limit_buckets where bucket like 'key:%'`);
    const before = await buckets();
    for (let i = 0; i < 8; i++)
      await expectLocked(await withKey(keys.xHuman, "GET", "/v1/usage", limited));
    expect(await buckets()).toBe(before);

    // Control: the limit of two a minute is on, for the other tenant's key.
    const statuses: number[] = [];
    for (let i = 0; i < 3; i++)
      statuses.push((await withKey(keys.yHuman, "GET", "/v1/usage", limited)).status);
    expect(statuses).toEqual([200, 200, 429]);
  });

  it("a locked account's session can still be ended: CSRF needed, then 204, cookies cleared, session revoked", async () => {
    const mine = await extraSession(x);
    const other = await extraSession(y);
    expect((await withSession(mine, "GET", "/v1/session")).status).toBe(200);
    const liveSessions = (org: string) =>
      count(sql`sessions where org_id = ${org}::uuid and revoked_at is null`);
    const [xLive, yLive] = [await liveSessions(x.org), await liveSessions(y.org)];
    await lockX();

    expect(await codeOf(await withSession(mine, "DELETE", "/v1/session", false))).toEqual([
      403,
      "csrf_failed",
    ]);
    expect(await liveSessions(x.org)).toBe(xLive);

    const out = await withSession(mine, "DELETE", "/v1/session");
    expect(out.status).toBe(204);
    const cleared = out.headers.getSetCookie();
    expect(cleared).toHaveLength(2);
    expect(cleared.every((c) => c.includes("Max-Age=0"))).toBe(true);
    expect(await liveSessions(x.org)).toBe((xLive ?? 0) - 1);
    expect(
      await count(sql`auth_events where org_id = ${x.org}::uuid and kind = 'signed_out'`),
    ).toBe(1);
    // The other session of X is still there and still locked; Y lost nothing.
    await expectLocked(await withSession(x, "GET", "/v1/session"));
    expect(await liveSessions(y.org)).toBe(yLive);
    expect((await withSession(other, "GET", "/v1/session")).status).toBe(200);

    // After the unlock the ended session stays ended (401), the other one works again.
    await unlockX();
    expect((await withSession(mine, "GET", "/v1/session")).status).toBe(401);
    expect((await withSession(x, "GET", "/v1/session")).status).toBe(200);
  });

  it("after unlock_account the account's sessions (old and fresh) and keys answer 200 again", async () => {
    await lockX();
    await expectLocked(await withSession(x, "GET", "/v1/usage"));
    await expectLocked(await withKey(keys.xHuman, "GET", "/v1/usage"));
    await unlockX();

    const fresh = await signIn(X.email);
    expect(fresh.org).toBe(x.org);
    for (const s of [x, fresh]) {
      const me = await withSession(s, "GET", "/v1/session");
      expect(me.status).toBe(200);
      expect(((await me.json()) as { locked: boolean }).locked).toBe(false);
      expect((await withSession(s, "GET", "/v1/usage")).status).toBe(200);
      expect((await withSession(s, "GET", "/v1/api-keys")).status).toBe(200);
    }
    for (const k of [keys.xHuman, keys.xAgent])
      expect((await withKey(k, "GET", "/v1/usage")).status).toBe(200);
    expect((await withSession(y, "GET", "/v1/session")).status).toBe(200);
  });

  it("verify: a locked account's valid link gives 403 account_locked, no cookie, and is kept for after the unlock; the other tenant signs in", async () => {
    const token = await issue(X.email);
    const unused = () =>
      count(
        sql`magic_link_tokens where token_hash = ${tokenHash(token) ?? ""} and consumed_at is null`,
      );
    const sessionsOf = (org: string) => count(sql`sessions where org_id = ${org}::uuid`);
    await lockX();
    const [xSessions, ySessions] = [await sessionsOf(x.org), await sessionsOf(y.org)];

    await expectLocked(await verify(token));
    await expectLocked(await verify(token)); // still the lock, not "invalid": nothing was used
    expect(await unused()).toBe(1);
    expect(await sessionsOf(x.org)).toBe(xSessions);

    // Y signs in meanwhile, into Y's own org.
    const other = await signIn(Y.email);
    expect(other.org).toBe(y.org);
    expect(await sessionsOf(y.org)).toBe((ySessions ?? 0) + 1);
    expect((await withSession(other, "GET", "/v1/session")).status).toBe(200);

    // After the unlock the SAME link signs in, once.
    await unlockX();
    const mine = await signedOf(await verify(token));
    expect([mine.org, mine.user]).toEqual([x.org, x.user]);
    expect((await withSession(mine, "GET", "/v1/session")).status).toBe(200);
    expect(await unused()).toBe(0);
    expect(await codeOf(await verify(token))).toEqual([400, "invalid_token"]);
  });

  it("an org kill switch set by the org's own user is not a lock: its session and keys still authenticate", async () => {
    await withOrg(pgx.app, y.org, (tx) =>
      tx.execute(
        sql`select * from set_kill_switch('org', null, 'on', ${y.user}::uuid, 'own stop')`,
      ),
    );
    try {
      expect(
        await count(
          sql`kill_switches where org_id = ${y.org}::uuid and state = 'on' and actor_kind = 'user'`,
        ),
      ).toBe(1);
      for (const s of [y, x]) {
        const me = await withSession(s, "GET", "/v1/session");
        expect(me.status).toBe(200);
        expect(((await me.json()) as { locked: boolean }).locked).toBe(false);
      }
      expect((await withSession(y, "GET", "/v1/usage")).status).toBe(200);
      expect((await withKey(keys.yHuman, "GET", "/v1/usage")).status).toBe(200);
      expect((await signIn(Y.email)).org).toBe(y.org);
    } finally {
      await withOrg(pgx.app, y.org, (tx) =>
        tx.execute(
          sql`select * from set_kill_switch('org', null, 'off', ${y.user}::uuid, 'back to work')`,
        ),
      );
    }
  });
  // Independent review of #516 (S1-S3): the lock is told only to the holder of a live credential.
  it("a locked account's ended session, revoked key and forged cookie are still 401; a cookie with a key is still 400", async () => {
    const ended = await extraSession(x);
    const minted = await withSession(x, "POST", "/v1/api-keys", true, { kind: "human" });
    const spare = (await minted.json()) as { id: string; key: string };
    expect((await withSession(x, "POST", `/v1/api-keys/${spare.id}/revoke`)).status).toBe(200);
    await lockX();
    await pgx.admin.execute(
      sql`update sessions set revoked_at = clock_timestamp()
           where id = (select id from sessions where user_id = ${x.user}::uuid order by created_at desc limit 1)`,
    );

    // An ended session of the locked org: 401 and cleared cookies, as for any ended session.
    const dead = await withSession(ended, "GET", "/v1/session");
    expect(await codeOf(dead)).toEqual([401, "unauthorized"]);
    expect(dead.headers.getSetCookie().length).toBeGreaterThan(0);
    // The revoked key: 401.
    expect((await withKey(spare.key, "GET", "/v1/usage")).status).toBe(401);
    // A cookie whose signature is wrong: 401, whatever org it names.
    const forged = { ...x, cookie: x.cookie.replace(/.(?=;)/, (ch) => (ch === "A" ? "B" : "A")) };
    expect((await withSession(forged, "GET", "/v1/session")).status).toBe(401);
    // Both credentials at once: 400 before either is looked up.
    const both = await app.request("/v1/usage", {
      headers: { Cookie: x.cookie, Authorization: `Bearer ${keys.xHuman}` },
    });
    expect(await codeOf(both)).toEqual([400, "ambiguous_credentials"]);
    // The live session and key of the same org are told about the lock.
    await expectLocked(await withSession(x, "GET", "/v1/session"));
    await expectLocked(await withKey(keys.xHuman, "GET", "/v1/usage"));
  });
});
