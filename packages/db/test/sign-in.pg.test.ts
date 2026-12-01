// REAL POSTGRES: migration 0035 (issue #191 point 4 and the session part of point 5; ADR-005
// §2.1–§2.3, ADR-005a). The one sign-in function of the auth role. Every account is its own
// tenant (an account org and its client org), so every test here has two or more tenants.
import { createHash, randomBytes } from "node:crypto";
import { jcsSha256 } from "@levyrail/contracts";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  SIGNUP_THROTTLED,
  type SignInInput,
  actionAgents,
  authEvents,
  budgets,
  createMagicLink,
  organizations,
  policies,
  resolveSession,
  signInWithMagicLink,
  users,
  withOrg,
} from "../src/index.js";
import * as schema from "../src/schema.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const fresh = () => hash(randomBytes(16).toString("hex"));
const POLICY = { schema: "levyrail.policy.v1", default: "REQUIRE_APPROVAL", rules: [] };

describePg("sign-in with a magic link (0035, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  let auth: Db;
  let authPool: pg.Pool;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    authPool = new pg.Pool({ ...pgx.adminPool.options, max: 20 });
    authPool.on("connect", (client) => {
      void client.query("set role levyrail_auth");
    });
    auth = drizzle(authPool, { schema });
  });
  afterAll(async () => {
    await authPool.end();
    await pgx.close();
  });

  const address = (tag: string) => `${tag}-${String(++n)}@example.com`;
  /** Stores a live link for `email` and returns its token hash. */
  const link = async (email: string, ip = hash("ip-default")) => {
    const tokenHash = fresh();
    expect(
      await createMagicLink(auth, { email, tokenHash, ipHmac: ip, ttlSeconds: 900, maxLive: 3 }),
    ).toBe(true);
    return tokenHash;
  };
  const input = (tokenHash: string, over: Partial<SignInInput> = {}): SignInInput => ({
    tokenHash,
    sessionSecretHash: fresh(),
    ipHmac: hash("ip-default"),
    sessionTtlSeconds: 8 * 3600,
    signupsPerIpDay: 1000,
    budgetLimitMicros: 5_000_000n,
    budgetCurrency: "USD",
    ...over,
  });
  const signIn = (tokenHash: string, over: Partial<SignInInput> = {}) =>
    signInWithMagicLink(auth, input(tokenHash, over));
  const count = async (table: string) =>
    Number(
      (
        await queryRows<{ n: string }>(
          pgx.admin,
          sql`select count(*)::text as n from ${sql.identifier(table)}`,
        )
      )[0]?.n,
    );
  const everything = async () =>
    Promise.all(
      [
        "people",
        "organizations",
        "users",
        "budgets",
        "policies",
        "action_agents",
        "sessions",
        "auth_events",
      ].map(count),
    );
  const sqlstate = async (p: Promise<unknown>): Promise<string> => {
    try {
      await p;
    } catch (e) {
      for (let x: unknown = e; x instanceof Error; x = x.cause) {
        const code = (x as { code?: unknown }).code;
        if (typeof code === "string") return code;
      }
      return "error";
    }
    return "ok";
  };

  it("a first sign-in creates the account, its sample workspace and a session, all together", async () => {
    const email = address("Ada.Lovelace".toLowerCase());
    const secret = fresh();
    const before = Date.now();
    const s = await signIn(await link(email), {
      sessionSecretHash: secret,
      sessionTtlSeconds: 3600,
    });
    if (s === null) throw new Error("no sign-in");
    expect(s.created).toBe(true);

    const [client] = await pgx.admin
      .select()
      .from(organizations)
      .where(eq(organizations.id, s.orgId));
    expect([client?.name, client?.kind]).toEqual(["Sample workspace", "seller"]);
    const [account] = await pgx.admin
      .select()
      .from(organizations)
      .where(eq(organizations.id, client?.parentOrgId ?? ""));
    const local = email.split("@")[0] ?? "";
    expect([account?.name, account?.kind, account?.parentOrgId]).toEqual([
      `${local}'s account`,
      "platform",
      null,
    ]);

    const [user] = await pgx.admin.select().from(users).where(eq(users.id, s.userId));
    expect([user?.orgId, user?.personId, user?.displayName]).toEqual([s.orgId, s.personId, local]);
    const person = await queryRows<{ email: string; last_sign_in_at: Date | null }>(
      pgx.admin,
      sql`select email, last_sign_in_at from people where id = ${s.personId}::uuid`,
    );
    expect(person[0]?.email).toBe(email);
    expect(person[0]?.last_sign_in_at).not.toBeNull();

    const b = await pgx.admin.select().from(budgets).where(eq(budgets.orgId, s.orgId));
    expect(b.map((x) => [x.currency, x.period, x.limitMicros, x.blockedAt])).toEqual([
      ["USD", "month", 5_000_000n, null],
    ]);
    const p = await pgx.admin.select().from(policies).where(eq(policies.orgId, s.orgId));
    expect(p.map((x) => [x.version, x.document, x.documentHash, x.createdByUserId])).toEqual([
      [1, POLICY, jcsSha256(POLICY), s.userId],
    ]);
    const agents = await pgx.admin
      .select()
      .from(actionAgents)
      .where(eq(actionAgents.orgId, s.orgId));
    expect(agents.map((a) => a.name)).toEqual(["sample-agent"]);
    const events = await pgx.admin.select().from(authEvents).where(eq(authEvents.orgId, s.orgId));
    expect(events.map((e) => [e.kind, e.userId]).sort()).toEqual([
      ["account_created", s.userId],
      ["signed_in", s.userId],
    ]);
    // Nothing of the tenant is on the account org.
    for (const table of [
      "users",
      "budgets",
      "policies",
      "action_agents",
      "auth_events",
      "sessions",
    ])
      expect(
        (
          await queryRows(
            pgx.admin,
            sql`select 1 from ${sql.identifier(table)} where org_id = ${account?.id ?? ""}::uuid`,
          )
        ).length,
      ).toBe(0);

    // The session is the one the tenant pool resolves with the cookie's secret.
    const r = await resolveSession(app, s.sessionId, secret);
    expect(r).toMatchObject({
      orgId: s.orgId,
      userId: s.userId,
      personId: s.personId,
      active: true,
    });
    expect(s.expiresAt.getTime() - (r?.createdAt.getTime() ?? 0)).toBe(3600 * 1000);
    expect(s.expiresAt.getTime()).toBeGreaterThan(before + 3500 * 1000);
    expect(await resolveSession(app, s.sessionId, fresh())).toBeNull();
  });

  it("a token works once; unknown, used and expired tokens give nothing and change nothing", async () => {
    const email = address("once");
    const token = await link(email);
    expect((await signIn(token))?.created).toBe(true);
    const before = await everything();
    expect(await signIn(token)).toBeNull();
    expect(await signIn(fresh())).toBeNull();
    const expired = fresh();
    await pgx.admin.execute(sql`
      insert into magic_link_tokens (id, email, token_hash, ip_hmac, created_at, expires_at)
      values (gen_random_uuid(), ${address("late")}, ${expired}, ${hash("ip")},
              clock_timestamp() - interval '20 minutes', clock_timestamp() - interval '5 minutes')`);
    expect(await signIn(expired)).toBeNull();
    expect(await everything()).toEqual(before);
  });

  it("eight concurrent sign-ins with one token: exactly one session", async () => {
    const token = await link(address("race"));
    const before = await count("sessions");
    const results = await Promise.all(Array.from({ length: 8 }, () => signIn(token)));
    expect(results.filter((r) => r !== null)).toHaveLength(1);
    expect(await count("sessions")).toBe(before + 1);
  });

  it("a later sign-in of the same person creates nothing but a session", async () => {
    const email = address("back");
    const first = await signIn(await link(email));
    if (first === null) throw new Error("no sign-in");
    const before = await everything();
    const again = await signIn(await link(email), { budgetLimitMicros: 1n, budgetCurrency: "EUR" });
    expect(again).toMatchObject({
      created: false,
      orgId: first.orgId,
      userId: first.userId,
      personId: first.personId,
    });
    expect(again?.sessionId).not.toBe(first.sessionId);
    const after = await everything();
    // people, organizations, users, budgets, policies, action_agents unchanged; +1 session, +1 event.
    expect(after.slice(0, 6)).toEqual(before.slice(0, 6));
    expect([after[6], after[7]]).toEqual([(before[6] ?? 0) + 1, (before[7] ?? 0) + 1]);
    const b = await pgx.admin.select().from(budgets).where(eq(budgets.orgId, first.orgId));
    expect(b.map((x) => [x.currency, x.limitMicros])).toEqual([["USD", 5_000_000n]]);
  });

  it("two first sign-ins of one address at once (two tokens): one account, two sessions", async () => {
    const email = address("twins");
    const [t1, t2] = [await link(email), await link(email)];
    const before = await everything();
    const [a, b] = await Promise.all([signIn(t1), signIn(t2)]);
    if (a === null || b === null) throw new Error("a sign-in was refused");
    expect([a.created, b.created].sort()).toEqual([false, true]);
    expect([a.orgId, a.userId, a.personId]).toEqual([b.orgId, b.userId, b.personId]);
    const after = await everything();
    expect(after.map((v, i) => v - (before[i] ?? 0))).toEqual([1, 2, 1, 1, 1, 1, 2, 3]);
  });

  it("two accounts are two tenants: neither sees the other's workspace", async () => {
    const A = await signIn(await link(address("tenant-a")));
    const B = await signIn(await link(address("tenant-b")));
    if (A === null || B === null) throw new Error("no sign-in");
    expect(A.orgId).not.toBe(B.orgId);
    const seen = await withOrg(app, A.orgId, async (tx) => ({
      orgs: (await tx.select().from(organizations)).map((o) => o.id),
      policies: (await tx.select().from(policies)).map((p) => p.orgId),
      events: (await tx.select().from(authEvents)).map((e) => e.orgId),
      agents: (await tx.select().from(actionAgents)).map((a) => a.orgId),
      budgets: (await tx.select().from(budgets)).map((x) => x.orgId),
    }));
    expect(seen.orgs).toContain(A.orgId);
    for (const ids of Object.values(seen)) expect(ids).not.toContain(B.orgId);
    expect(new Set([...seen.policies, ...seen.events, ...seen.agents, ...seen.budgets])).toEqual(
      new Set([A.orgId]),
    );
  });

  it("sign-up throttle per IP and UTC day: refused with LRS01, and the token is kept", async () => {
    const ip = fresh();
    const other = fresh();
    for (let i = 0; i < 2; i++)
      expect(
        (await signIn(await link(address("ip")), { ipHmac: ip, signupsPerIpDay: 2 }))?.created,
      ).toBe(true);
    const email = address("third");
    const token = await link(email);
    const before = await everything();
    expect(await sqlstate(signIn(token, { ipHmac: ip, signupsPerIpDay: 2 }))).toBe(
      SIGNUP_THROTTLED,
    );
    expect(SIGNUP_THROTTLED).toBe("LRS01");
    expect(await everything()).toEqual(before);
    expect(
      (await queryRows(pgx.admin, sql`select 1 from people where email = ${email}`)).length,
    ).toBe(0);
    // A person who already has an account signs in from that IP: not a sign-up.
    const known = address("known");
    await signIn(await link(known), { ipHmac: other });
    expect((await signIn(await link(known), { ipHmac: ip, signupsPerIpDay: 2 }))?.created).toBe(
      false,
    );
    // Another IP is not affected; a zero limit refuses every sign-up.
    expect(
      (await signIn(await link(address("elsewhere")), { ipHmac: other, signupsPerIpDay: 2 }))
        ?.created,
    ).toBe(true);
    expect(
      await sqlstate(signIn(await link(address("zero")), { ipHmac: fresh(), signupsPerIpDay: 0 })),
    ).toBe(SIGNUP_THROTTLED);
    // The refused token was not consumed: it signs up once the limit allows it.
    expect((await signIn(token, { ipHmac: ip, signupsPerIpDay: 3 }))?.created).toBe(true);
    // A refused attempt did not count: the limit of 3 was reached exactly by the three accounts.
    expect(
      await sqlstate(signIn(await link(address("fourth")), { ipHmac: ip, signupsPerIpDay: 3 })),
    ).toBe(SIGNUP_THROTTLED);
  });

  it("ten concurrent sign-ups from one IP with a limit of three: exactly three accounts", async () => {
    const ip = fresh();
    const tokens = [];
    for (let i = 0; i < 10; i++) tokens.push(await link(address("burst")));
    const before = await count("people");
    const results = await Promise.all(
      tokens.map((t) => sqlstate(signIn(t, { ipHmac: ip, signupsPerIpDay: 3 }))),
    );
    expect(results.filter((r) => r === "ok")).toHaveLength(3);
    expect(results.filter((r) => r === SIGNUP_THROTTLED)).toHaveLength(7);
    expect(await count("people")).toBe(before + 3);
  });

  it("all or nothing: a failure in the middle of provisioning leaves no row and keeps the token", async () => {
    const email = address("broken");
    const token = await link(email);
    const ip = fresh();
    const before = await everything();
    await pgx.admin.execute(
      sql`alter table action_agents add constraint test_no_sample check (name <> 'sample-agent') not valid`,
    );
    try {
      expect(await sqlstate(signIn(token, { ipHmac: ip, signupsPerIpDay: 1 }))).toBe("23514");
    } finally {
      await pgx.admin.execute(sql`alter table action_agents drop constraint test_no_sample`);
    }
    expect(await everything()).toEqual(before);
    // The token and the IP's one sign-up of the day are both still there.
    expect((await signIn(token, { ipHmac: ip, signupsPerIpDay: 1 }))?.created).toBe(true);
    // And the caller's own rollback undoes a sign-in as a whole.
    const token2 = await link(address("rolled-back"));
    const mid = await everything();
    await expect(
      auth.transaction(async (tx) => {
        expect((await signInWithMagicLink(tx, input(token2)))?.created).toBe(true);
        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");
    expect(await everything()).toEqual(mid);
    expect((await signIn(token2))?.created).toBe(true);
  });

  it("a deleted person gets no session", async () => {
    const email = address("gone");
    const first = await signIn(await link(email));
    if (first === null) throw new Error("no sign-in");
    await pgx.admin.execute(
      sql`update people set deleted_at = clock_timestamp() where id = ${first.personId}::uuid`,
    );
    const before = await everything();
    const token = await link(email);
    expect(await signIn(token)).toBeNull();
    expect(await everything()).toEqual(before);
    expect(await signIn(token)).toBeNull();
  });

  it("only the auth role may call it; arguments are checked; READ COMMITTED only", async () => {
    const token = await link(address("guard"));
    await expectDbError(signInWithMagicLink(app, input(token)), /permission denied for function/);
    await expectDbError(
      withOrg(app, (await signIn(await link(address("some-tenant"))))?.orgId ?? "", (tx) =>
        signInWithMagicLink(tx, input(token)),
      ),
      /permission denied for function/,
    );
    const bad: Partial<SignInInput>[] = [
      { sessionTtlSeconds: 0 },
      { sessionTtlSeconds: 8 * 3600 + 1 },
      { signupsPerIpDay: -1 },
      { budgetLimitMicros: -1n },
      { budgetCurrency: "usd" },
      { budgetCurrency: "" },
      { sessionSecretHash: "abc" },
      { ipHmac: "203.0.113.7" },
      { tokenHash: "ABC" },
    ];
    for (const over of bad)
      await expectDbError(signIn(token, over), /sign_in_with_magic_link: invalid argument/);
    await expectDbError(
      auth.transaction((tx) => signInWithMagicLink(tx, input(token)), {
        isolationLevel: "repeatable read",
      }),
      /run it in READ COMMITTED/,
    );
    // None of the refusals consumed the token.
    expect((await signIn(token))?.created).toBe(true);
    const grants = await queryRows<{ grantee: string }>(
      pgx.admin,
      sql`select grantee from information_schema.routine_privileges
          where routine_schema = 'public' and routine_name = 'sign_in_with_magic_link'
            and grantee in ('PUBLIC', 'levyrail_app', 'levyrail_auth') order by 1`,
    );
    expect(grants).toEqual([{ grantee: "levyrail_auth" }]);
    // No sign-in function takes an address: the address comes only from a consumed token.
    const args = await queryRows<{ a: string }>(
      pgx.admin,
      sql`select pg_get_function_identity_arguments(p.oid) as a from pg_proc p
          where p.proname = 'sign_in_with_magic_link'`,
    );
    expect(args.map((r) => r.a).join()).not.toMatch(/email/);
  });

  it("temporary objects of the caller named like the tables change nothing", async () => {
    const client = new pg.Client(pgx.adminPool.options);
    await client.connect();
    try {
      await client.query("set role levyrail_auth");
      const db: Db = drizzle(client, { schema });
      await db.execute(
        sql`create temp table people (id uuid, email text, deleted_at timestamptz, last_sign_in_at timestamptz)`,
      );
      await db.execute(
        sql`create temp table magic_link_tokens (id uuid, email text, token_hash text, ip_hmac text, created_at timestamptz, expires_at timestamptz, consumed_at timestamptz)`,
      );
      const forged = fresh();
      await db.execute(sql`
        insert into magic_link_tokens values
          (gen_random_uuid(), 'victim@example.com', ${forged}, ${hash("ip")}, now(), now() + interval '10 minutes', null)`);
      expect(await signInWithMagicLink(db, input(forged))).toBeNull();
    } finally {
      await client.end();
    }
    expect(
      (await queryRows(pgx.admin, sql`select 1 from people where email = 'victim@example.com'`))
        .length,
    ).toBe(0);
  });
  /** Runs `second` while `first` holds its sign-in open; resolves once `second` waits on a lock. */
  const overlapped = async (email: string, finish: "commit" | "rollback") => {
    const [t1, t2] = [await link(email), await link(email)];
    let release: (() => void) | undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const state: { done: boolean; result: Awaited<ReturnType<typeof signIn>> } = {
      done: false,
      result: null,
    };
    const first = auth
      .transaction(async (tx) => {
        state.result = await signInWithMagicLink(tx, input(t1));
        state.done = true;
        await held;
        if (finish === "rollback") throw new Error("rollback");
      })
      .catch((e: unknown) => {
        if (!(e instanceof Error) || e.message !== "rollback") throw e;
      });
    // Wait until the first transaction has done its work, then start the second.
    for (let i = 0; i < 200 && !state.done; i++) await new Promise((r) => setTimeout(r, 10));
    const second = signIn(t2);
    // The second call must really be waiting on a lock before the first one ends.
    let waiting = false;
    for (let i = 0; i < 300 && !waiting; i++) {
      const rows = await queryRows<{ n: string }>(
        pgx.admin,
        sql`select count(*)::text as n from pg_stat_activity
            where datname = current_database() and wait_event_type = 'Lock'
              and query like '%sign_in_with_magic_link%'`,
      );
      waiting = Number(rows[0]?.n) > 0;
      if (!waiting) await new Promise((r) => setTimeout(r, 10));
    }
    expect(waiting).toBe(true);
    release?.();
    await first;
    return { first: state.result, second: await second };
  };
  const accountsOf = async (email: string) =>
    Number(
      (
        await queryRows<{ n: string }>(
          pgx.admin,
          sql`select count(*)::text as n from users u join people p on p.id = u.person_id where p.email = ${email}`,
        )
      )[0]?.n,
    );

  it("a second first-sign-in that waits behind the first: after its commit it joins that account", async () => {
    const email = address("overlap-commit");
    const { first, second } = await overlapped(email, "commit");
    expect([first?.created, second?.created]).toEqual([true, false]);
    expect(second?.orgId).toBe(first?.orgId);
    expect(second?.sessionId).not.toBe(first?.sessionId);
    expect(await accountsOf(email)).toBe(1);
  });

  it("a second first-sign-in that waits behind the first: after its rollback it creates the account itself", async () => {
    const email = address("overlap-rollback");
    const { second } = await overlapped(email, "rollback");
    expect(second?.created).toBe(true);
    expect(await accountsOf(email)).toBe(1);
  });

  it("the signup counters belong to the sign-in function: the tenant role cannot use up an IP's sign-ups", async () => {
    const ip = fresh();
    await expectDbError(
      app.execute(sql`select * from rate_limit_hit(${`signup:${ip}`}, 86400, 1000000)`),
      /rate_limit_hit: invalid argument/,
    );
    await expectDbError(
      app.execute(sql`select * from rate_limit_hit(${`signup:${ip}`}, 60, 5)`),
      /rate_limit_hit: invalid argument/,
    );
    // Other classes still count as before.
    const other = await queryRows<{ allowed: boolean }>(
      app,
      sql`select allowed from rate_limit_hit(${`ip:${ip}`}, 60, 1)`,
    );
    expect(other[0]?.allowed).toBe(true);
    // The IP's full allowance is still there for a real sign-up.
    expect(
      (await signIn(await link(address("untouched")), { ipHmac: ip, signupsPerIpDay: 1 }))?.created,
    ).toBe(true);
  });

  it("all or nothing at the last write too; the session row holds the hash it was given and nothing more", async () => {
    const email = address("last-write");
    const token = await link(email);
    const before = await everything();
    await pgx.admin.execute(
      sql`alter table auth_events add constraint test_no_sign_in check (kind <> 'signed_in') not valid`,
    );
    try {
      expect(await sqlstate(signIn(token))).toBe("23514");
    } finally {
      await pgx.admin.execute(sql`alter table auth_events drop constraint test_no_sign_in`);
    }
    expect(await everything()).toEqual(before);
    const secret = fresh();
    const ip = fresh();
    const s1 = await signIn(token, { sessionSecretHash: secret, ipHmac: ip });
    if (s1 === null) throw new Error("no sign-in");
    const [row] = await queryRows<Record<string, unknown>>(
      pgx.admin,
      sql`select * from sessions where id = ${s1.sessionId}::uuid`,
    );
    expect(Object.keys(row ?? {}).sort()).toEqual(
      [
        "created_at",
        "expires_at",
        "id",
        "ip_hmac",
        "org_id",
        "person_id",
        "revoked_at",
        "secret_hash",
        "user_id",
      ].sort(),
    );
    expect([row?.secret_hash, row?.ip_hmac, row?.revoked_at]).toEqual([secret, ip, null]);
  });
});
