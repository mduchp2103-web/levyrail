// REAL POSTGRES: migration 0030 (issue #191 slice A2; ADR-005 §2.3, §2.8; ADR-005a).
// Two tenants (two accounts = two client orgs), one signed-in person each, two sessions each.
// No function creates a session yet (the sign-in function is a later slice): the owner inserts.
import { createHash, randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  authEvents,
  resolveSession,
  revokeSession,
  users,
  withOrg,
} from "../src/index.js";
import * as schema from "../src/schema.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const hash = (s: string) => createHash("sha256").update(s).digest("hex");

describePg("sessions and auth events (0030, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  let auth: Db;
  let authPool: pg.Pool;
  let n = 0;

  interface Account {
    org: string;
    user: string;
    person: string;
  }
  let A: Account;
  let B: Account;

  const account = async (tag: string, parent: string | null = null): Promise<Account> => {
    const org = await createOrg(pgx.admin, tag, "seller", parent);
    const person = randomUUID();
    await pgx.admin.execute(
      sql`insert into people (id, email) values (${person}::uuid, ${`${tag.toLowerCase()}-${String(++n)}@example.com`})`,
    );
    const [u] = await pgx.admin
      .insert(users)
      .values({ orgId: org, displayName: tag, personId: person })
      .returning({ id: users.id });
    if (u === undefined) throw new Error("no user");
    return { org, user: u.id, person };
  };

  /** Inserts a session as the owner. `age` and `ttl` are PostgreSQL intervals. */
  const session = async (
    a: Account,
    o: { age?: string; ttl?: string; user?: string; org?: string; person?: string } = {},
  ): Promise<{ id: string; secretHash: string }> => {
    const id = randomUUID();
    const secretHash = hash(`secret-${String(++n)}`);
    await pgx.admin.execute(sql`
      with t as (select clock_timestamp() - ${o.age ?? "0 seconds"}::interval as at)
      insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
      select ${id}::uuid, ${o.org ?? a.org}::uuid, ${o.user ?? a.user}::uuid, ${o.person ?? a.person}::uuid,
             ${secretHash}, ${hash("ip")}, t.at, t.at + ${o.ttl ?? "8 hours"}::interval
      from t`);
    return { id, secretHash };
  };

  const events = (org: string) =>
    queryRows<{ kind: string; user_id: string | null; org_id: string }>(
      pgx.admin,
      sql`select kind, user_id, org_id from auth_events where org_id = ${org}::uuid order by occurred_at`,
    );

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    authPool = new pg.Pool({ ...pgx.adminPool.options, max: 2 });
    authPool.on("connect", (client) => {
      void client.query("set role levyrail_auth");
    });
    auth = drizzle(authPool, { schema });
    A = await account("A");
    B = await account("B");
  });
  afterAll(async () => {
    await authPool.end();
    await pgx.close();
  });

  it("resolves a session only with its id and the hash of its secret, before any tenant context", async () => {
    const a = await session(A);
    const b = await session(B);
    const ra = await resolveSession(app, a.id, a.secretHash);
    expect(ra).toMatchObject({
      orgId: A.org,
      userId: A.user,
      personId: A.person,
      revokedAt: null,
      active: true,
    });
    expect(ra && ra.expiresAt.getTime() - ra.createdAt.getTime()).toBe(8 * 3600 * 1000);
    expect((await resolveSession(app, b.id, b.secretHash))?.orgId).toBe(B.org);
    // The id alone, another session's secret, or an unknown id: no row, nothing about the session.
    expect(await resolveSession(app, a.id, hash("guess"))).toBeNull();
    expect(await resolveSession(app, a.id, b.secretHash)).toBeNull();
    expect(await resolveSession(app, randomUUID(), a.secretHash)).toBeNull();
    // Being inside another tenant changes nothing: the lookup is by credential, not by context.
    expect((await withOrg(app, B.org, (tx) => resolveSession(tx, a.id, a.secretHash)))?.orgId).toBe(
      A.org,
    );
    const raw = await queryRows<Record<string, unknown>>(
      app,
      sql`select * from resolve_session(${a.id}::uuid, ${a.secretHash})`,
    );
    expect(Object.keys(raw[0] ?? {}).sort()).toEqual(
      [
        "active",
        "created_at",
        "expires_at",
        "org_id",
        "person_id",
        "revoked_at",
        "role",
        "user_id",
      ].sort(),
    );
    expect(await queryRows(app, sql`select * from resolve_session(null, null)`)).toEqual([]);
  });

  it("says a session is not active once it is expired, revoked or its person is deleted (database clock)", async () => {
    const expired = await session(A, { age: "2 hours", ttl: "1 hour" });
    expect(await resolveSession(app, expired.id, expired.secretHash)).toMatchObject({
      orgId: A.org,
      active: false,
      revokedAt: null,
    });

    const revoked = await session(A);
    expect(await withOrg(app, A.org, (tx) => revokeSession(tx, revoked.id))).toBe(true);
    const r = await resolveSession(app, revoked.id, revoked.secretHash);
    expect(r?.active).toBe(false);
    expect(r?.revokedAt).toBeInstanceOf(Date);

    const C = await account("C");
    const gone = await session(C);
    expect((await resolveSession(app, gone.id, gone.secretHash))?.active).toBe(true);
    await pgx.admin.execute(
      sql`update people set deleted_at = clock_timestamp() where id = ${C.person}::uuid`,
    );
    expect((await resolveSession(app, gone.id, gone.secretHash))?.active).toBe(false);
  });

  it("revokes a session of its own org once, with one signed_out event in the same transaction", async () => {
    const a = await session(A);
    const before = (await events(A.org)).length;

    // Rolled back: neither the revocation nor the event stays.
    await expect(
      withOrg(app, A.org, async (tx) => {
        expect(await revokeSession(tx, a.id)).toBe(true);
        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");
    expect((await resolveSession(app, a.id, a.secretHash))?.active).toBe(true);
    expect((await events(A.org)).length).toBe(before);

    expect(await withOrg(app, A.org, (tx) => revokeSession(tx, a.id))).toBe(true);
    expect(await withOrg(app, A.org, (tx) => revokeSession(tx, a.id))).toBe(false);
    expect(await withOrg(app, A.org, (tx) => revokeSession(tx, randomUUID()))).toBe(false);
    const after = await events(A.org);
    expect(after.length).toBe(before + 1);
    expect(after.at(-1)).toEqual({ kind: "signed_out", user_id: A.user, org_id: A.org });
  });

  it("two concurrent revocations of one session: exactly one wins, one event", async () => {
    const a = await session(A);
    const before = (await events(A.org)).length;
    const results = await Promise.all(
      Array.from({ length: 8 }, () => withOrg(app, A.org, (tx) => revokeSession(tx, a.id))),
    );
    expect(results.filter(Boolean).length).toBe(1);
    expect((await events(A.org)).length).toBe(before + 1);
  });

  it("a tenant cannot revoke another tenant's session, and nobody can without a tenant", async () => {
    const b = await session(B);
    const eventsB = (await events(B.org)).length;
    const eventsA = (await events(A.org)).length;
    expect(await withOrg(app, A.org, (tx) => revokeSession(tx, b.id))).toBe(false);
    expect((await resolveSession(app, b.id, b.secretHash))?.active).toBe(true);
    await expectDbError(revokeSession(app, b.id), /no organization in this session/);
    expect((await resolveSession(app, b.id, b.secretHash))?.active).toBe(true);
    expect((await events(B.org)).length).toBe(eventsB);
    expect((await events(A.org)).length).toBe(eventsA);
  });

  it("no runtime role reaches sessions directly; the auth role gets neither function", async () => {
    const a = await session(A);
    const direct = [
      sql`select id from sessions`,
      sql`insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
          values (gen_random_uuid(), ${A.org}::uuid, ${A.user}::uuid, ${A.person}::uuid, ${hash("x")}, ${hash("ip")}, now(), now() + interval '1 hour')`,
      sql`update sessions set revoked_at = now() where id = ${a.id}::uuid`,
      sql`delete from sessions where id = ${a.id}::uuid`,
    ];
    for (const q of direct) {
      await expectDbError(app.execute(q), /permission denied/);
      await expectDbError(
        withOrg(app, A.org, (tx) => tx.execute(q)),
        /permission denied/,
      );
      await expectDbError(auth.execute(q), /permission denied/);
    }
    await expectDbError(resolveSession(auth, a.id, a.secretHash), /permission denied for function/);
    await expectDbError(revokeSession(auth, a.id), /permission denied for function/);
    await expectDbError(
      app.execute(sql`select guard_sessions()`),
      /permission denied for function|trigger functions can only be called as triggers/,
    );
    const grants = await queryRows<{ grantee: string; routine_name: string }>(
      pgx.admin,
      sql`select grantee, routine_name from information_schema.routine_privileges
          where routine_schema = 'public' and routine_name in ('resolve_session', 'revoke_session', 'guard_sessions')
            and grantee in ('PUBLIC', 'levyrail_app', 'levyrail_auth') order by 1, 2`,
    );
    expect(grants).toEqual([
      { grantee: "levyrail_app", routine_name: "resolve_session" },
      { grantee: "levyrail_app", routine_name: "revoke_session" },
    ]);
  });

  it("a session row must be its user in its org as its person, live, at most 8 hours; then only one revocation", async () => {
    // Another tenant's user, another tenant's org, another person: refused even for the owner.
    await expectDbError(session(A, { user: B.user }), /not this person in this organization/);
    await expectDbError(session(A, { org: B.org }), /not this person in this organization/);
    await expectDbError(session(A, { person: B.person }), /not this person in this organization/);
    // A user without a person (an approver created through the API) cannot have a session.
    const [plain] = await pgx.admin
      .insert(users)
      .values({ orgId: A.org, displayName: "approver" })
      .returning({ id: users.id });
    await expectDbError(
      session(A, { user: plain?.id ?? "" }),
      /not this person in this organization/,
    );
    await expectDbError(session(A, { ttl: "8 hours 1 second" }), /sessions_times/);
    await expectDbError(session(A, { ttl: "0 seconds" }), /sessions_times/);

    const a = await session(A);
    const admin = pgx.admin;
    await expectDbError(
      admin.execute(sql`update sessions set org_id = ${B.org}::uuid where id = ${a.id}::uuid`),
      /only allowed change is one revocation/,
    );
    await expectDbError(
      admin.execute(
        sql`update sessions set expires_at = expires_at + interval '1 minute', revoked_at = clock_timestamp() where id = ${a.id}::uuid`,
      ),
      /only allowed change is one revocation/,
    );
    await expectDbError(
      admin.execute(sql`update sessions set secret_hash = ${hash("new")} where id = ${a.id}::uuid`),
      /only allowed change is one revocation/,
    );
    await admin.execute(
      sql`update sessions set revoked_at = clock_timestamp() where id = ${a.id}::uuid`,
    );
    for (const q of [
      sql`update sessions set revoked_at = null where id = ${a.id}::uuid`,
      sql`update sessions set revoked_at = clock_timestamp() where id = ${a.id}::uuid`,
    ]) {
      await expectDbError(admin.execute(q), /only allowed change is one revocation/);
    }
    await expectDbError(admin.execute(sql`truncate sessions`), /append-only/);
  });

  it("auth_events: a tenant reads only its own rows and writes none; nobody changes a row", async () => {
    const a = await session(A);
    const b = await session(B);
    await withOrg(app, A.org, (tx) => revokeSession(tx, a.id));
    await withOrg(app, B.org, (tx) => revokeSession(tx, b.id));

    const seenByA = await withOrg(app, A.org, (tx) => tx.select().from(authEvents));
    expect(seenByA.length).toBeGreaterThan(0);
    expect(new Set(seenByA.map((e) => e.orgId))).toEqual(new Set([A.org]));
    const seenByB = await withOrg(app, B.org, (tx) =>
      tx.select().from(authEvents).where(eq(authEvents.orgId, A.org)),
    );
    expect(seenByB).toEqual([]);
    expect(await app.select().from(authEvents)).toEqual([]);

    const writes = [
      sql`insert into auth_events (id, org_id, kind, user_id, occurred_at)
          values (gen_random_uuid(), ${A.org}::uuid, 'account_unlocked', ${A.user}::uuid, now())`,
      sql`update auth_events set kind = 'signed_in' where org_id = ${A.org}::uuid`,
      sql`delete from auth_events where org_id = ${A.org}::uuid`,
    ];
    for (const q of writes) {
      await expectDbError(
        withOrg(app, A.org, (tx) => tx.execute(q)),
        /permission denied/,
      );
      await expectDbError(auth.execute(q), /permission denied/);
    }
    // The owner too: append-only.
    await expectDbError(
      pgx.admin.execute(
        sql`update auth_events set kind = 'signed_in' where org_id = ${A.org}::uuid`,
      ),
      /append-only/,
    );
    await expectDbError(
      pgx.admin.execute(sql`delete from auth_events where org_id = ${A.org}::uuid`),
      /append-only/,
    );
    await expectDbError(pgx.admin.execute(sql`truncate auth_events`), /append-only/);
  });

  it("auth_events: unknown kinds and references into another tenant are refused", async () => {
    const insert = (org: string, kind: string, user: string | null, key: string | null) =>
      pgx.admin.execute(sql`
        insert into auth_events (id, org_id, kind, user_id, api_key_id, occurred_at)
        values (gen_random_uuid(), ${org}::uuid, ${kind}, ${user}::uuid, ${key}::uuid, clock_timestamp())`);
    await expectDbError(insert(A.org, "password_changed", A.user, null), /auth_events_kind_known/);
    await expectDbError(insert(A.org, "signed_in", B.user, null), /user_id/);
    const keyB = randomUUID();
    await pgx.admin.execute(sql`
      insert into api_keys (id, org_id, prefix, secret_hash, scopes)
      values (${keyB}::uuid, ${B.org}::uuid, 'lr_test_sess0030', ${hash("k")}, array['receipts:read'])`);
    await expectDbError(insert(A.org, "api_key_revoked", null, keyB), /api_key_id/);
    await insert(B.org, "api_key_revoked", B.user, keyB);
    await insert(A.org, "signed_in", A.user, null);
  });
  it("a session cannot be created already revoked", async () => {
    await expectDbError(
      pgx.admin.execute(sql`
        with t as (select clock_timestamp() as at)
        insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at, revoked_at)
        select gen_random_uuid(), ${A.org}::uuid, ${A.user}::uuid, ${A.person}::uuid,
               ${hash("born-dead")}, ${hash("ip")}, t.at, t.at + interval '1 hour', t.at
        from t`),
      /a session is created live/,
    );
  });

  it("expiry is decided by the clock at the call, not at the start of the caller's transaction", async () => {
    // The session outlives the start of the transaction and ends inside it (the wait is in the
    // database). With now() instead of clock_timestamp() it would still look active.
    const s = await session(A, { ttl: "300 milliseconds" });
    const active = await app.transaction(async (tx) => {
      await tx.execute(sql`select now()`);
      await tx.execute(sql`select pg_sleep(0.4)`);
      return (await resolveSession(tx, s.id, s.secretHash))?.active;
    });
    expect(active).toBe(false);
  });

  it("temporary objects of the caller named like the tables change nothing (pg_temp is last)", async () => {
    const a = await session(A);
    const b = await session(B);
    const eventsA = (await events(A.org)).length;
    const eventsB = (await events(B.org)).length;
    // A new connection: plpgsql caches plans per session, an attacker simply connects afresh.
    const client = new pg.Client(pgx.adminPool.options);
    await client.connect();
    try {
      await client.query("set role levyrail_app");
      const db: Db = drizzle(client, { schema });
      const forged = randomUUID();
      await db.execute(sql`
        create temp table sessions (id uuid, org_id uuid, user_id uuid, person_id uuid, secret_hash text,
          ip_hmac text, created_at timestamptz, expires_at timestamptz, revoked_at timestamptz)`);
      await db.execute(sql`create temp table people (id uuid, deleted_at timestamptz)`);
      await db.execute(sql`
        create temp table auth_events (id uuid, org_id uuid, kind text, user_id uuid, api_key_id uuid,
          occurred_at timestamptz)`);
      // A forged session of B's user, and B's real session re-labelled as A's.
      await db.execute(sql`
        insert into sessions values
          (${forged}::uuid, ${B.org}::uuid, ${B.user}::uuid, ${B.person}::uuid, ${hash("forged")}, ${hash("ip")},
           now(), now() + interval '1 hour', null),
          (${b.id}::uuid, ${A.org}::uuid, ${A.user}::uuid, ${A.person}::uuid, ${b.secretHash}, ${hash("ip")},
           now(), now() + interval '1 hour', null)`);
      expect(await resolveSession(db, forged, hash("forged"))).toBeNull();
      expect((await resolveSession(db, b.id, b.secretHash))?.orgId).toBe(B.org);
      expect(await withOrg(db, A.org, (tx) => revokeSession(tx, b.id))).toBe(false);
      expect(await withOrg(db, A.org, (tx) => revokeSession(tx, a.id))).toBe(true);
      expect(await queryRows(db, sql`select 1 from pg_temp.auth_events`)).toEqual([]);
    } finally {
      await client.end();
    }
    expect((await resolveSession(app, b.id, b.secretHash))?.active).toBe(true);
    expect((await resolveSession(app, a.id, a.secretHash))?.active).toBe(false);
    expect((await events(A.org)).length).toBe(eventsA + 1);
    expect((await events(B.org)).length).toBe(eventsB);
  });

  it("an event can be attributed: sign-in and sign-out need a user, key events need a key", async () => {
    const insert = (kind: string, user: string | null) =>
      pgx.admin.execute(sql`
        insert into auth_events (id, org_id, kind, user_id, occurred_at)
        values (gen_random_uuid(), ${A.org}::uuid, ${kind}, ${user}::uuid, clock_timestamp())`);
    for (const kind of ["signed_in", "signed_out"])
      await expectDbError(insert(kind, null), /auth_events_kind_refs/);
    for (const kind of ["api_key_created", "api_key_revoked"])
      await expectDbError(insert(kind, A.user), /auth_events_kind_refs/);
    await insert("account_locked", null);
  });

  it("parent and client org: the parent reads the client's events but cannot end its sessions", async () => {
    // Visibility follows app_org_visible like every tenant table (an agency sees its clients);
    // ending a session is an act of the session's own org only.
    const parent = await createOrg(pgx.admin, "P", "platform");
    const child = await account("PC", parent);
    const s = await session(child);
    expect(await withOrg(app, parent, (tx) => revokeSession(tx, s.id))).toBe(false);
    expect((await resolveSession(app, s.id, s.secretHash))?.active).toBe(true);
    expect(await withOrg(app, child.org, (tx) => revokeSession(tx, s.id))).toBe(true);
    const byParent = await withOrg(app, parent, (tx) => tx.select().from(authEvents));
    expect(byParent.map((e) => [e.orgId, e.kind])).toEqual([[child.org, "signed_out"]]);
    // A peer, and the client looking up at nothing of its parent's.
    const byPeer = await withOrg(app, A.org, (tx) =>
      tx.select().from(authEvents).where(eq(authEvents.orgId, child.org)),
    );
    expect(byPeer).toEqual([]);
  });

  it("the auth role has no privilege on any table of the schema (ADR-005a)", async () => {
    const reachable = await queryRows<{ relname: string }>(
      pgx.admin,
      sql`select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
          where n.nspname = 'public' and c.relkind in ('r', 'p', 'v', 'm')
            and has_table_privilege('levyrail_auth', c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE')`,
    );
    expect(reachable).toEqual([]);
  });
});
