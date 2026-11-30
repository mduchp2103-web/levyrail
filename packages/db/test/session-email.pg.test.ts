// session_email (migration 0032, #191): the address of the person of an active session, by the
// session's credential only. Tenants A and B; the function reveals nothing for an ended session.
import { createHash, randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  resolveSession,
  revokeSession,
  sessionEmail,
  users,
  withOrg,
} from "../src/index.js";
import * as schema from "../src/schema.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const hash = (s: string) => createHash("sha256").update(s).digest("hex");

describePg("session_email (0032)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  let auth: Db;
  let authPool: pg.Pool;
  let n = 0;
  interface Account {
    org: string;
    user: string;
    person: string;
    email: string;
  }
  let A: Account;
  let B: Account;

  const account = async (tag: string): Promise<Account> => {
    const org = await createOrg(pgx.admin, tag, "seller", null);
    const person = randomUUID();
    const email = `${tag.toLowerCase()}-${String(++n)}@example.com`;
    await pgx.admin.execute(sql`insert into people (id, email) values (${person}::uuid, ${email})`);
    const [u] = await pgx.admin
      .insert(users)
      .values({ orgId: org, displayName: tag, personId: person })
      .returning({ id: users.id });
    if (u === undefined) throw new Error("no user");
    return { org, user: u.id, person, email };
  };
  const session = async (a: Account, o: { age?: string; ttl?: string } = {}) => {
    const id = randomUUID();
    const secretHash = hash(`secret-${String(++n)}`);
    await pgx.admin.execute(sql`
      with t as (select clock_timestamp() - ${o.age ?? "0 seconds"}::interval as at)
      insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
      select ${id}::uuid, ${a.org}::uuid, ${a.user}::uuid, ${a.person}::uuid,
             ${secretHash}, ${hash("ip")}, t.at, t.at + ${o.ttl ?? "8 hours"}::interval
      from t`);
    return { id, secretHash };
  };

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

  it("returns the address of the session's own person, by id and secret hash only", async () => {
    const a = await session(A);
    const b = await session(B);
    expect(await sessionEmail(app, a.id, a.secretHash)).toBe(A.email);
    expect(await sessionEmail(app, b.id, b.secretHash)).toBe(B.email);
    // The id alone, another session's secret or an unknown id: nothing.
    expect(await sessionEmail(app, a.id, hash("guess"))).toBeNull();
    expect(await sessionEmail(app, a.id, b.secretHash)).toBeNull();
    expect(await sessionEmail(app, randomUUID(), a.secretHash)).toBeNull();
    expect(await queryRows(app, sql`select session_email(null, null) as email`)).toEqual([
      { email: null },
    ]);
    // The tenant context of the caller changes nothing: the lookup is by credential.
    expect(await withOrg(app, B.org, (tx) => sessionEmail(tx, a.id, a.secretHash))).toBe(A.email);
    // Two sessions of one person give the same address.
    const a2 = await session(A);
    expect(await sessionEmail(app, a2.id, a2.secretHash)).toBe(A.email);
  });

  it("gives no address for an expired or revoked session or a deleted person (database clock)", async () => {
    const expired = await session(A, { age: "2 hours", ttl: "1 hour" });
    expect(await resolveSession(app, expired.id, expired.secretHash)).toMatchObject({
      active: false,
    });
    expect(await sessionEmail(app, expired.id, expired.secretHash)).toBeNull();

    const revoked = await session(A);
    expect(await sessionEmail(app, revoked.id, revoked.secretHash)).toBe(A.email);
    expect(await withOrg(app, A.org, (tx) => revokeSession(tx, revoked.id))).toBe(true);
    expect(await sessionEmail(app, revoked.id, revoked.secretHash)).toBeNull();

    const C = await account("C");
    const gone = await session(C);
    expect(await sessionEmail(app, gone.id, gone.secretHash)).toBe(C.email);
    await pgx.admin.execute(
      sql`update people set deleted_at = clock_timestamp() where id = ${C.person}::uuid`,
    );
    expect(await sessionEmail(app, gone.id, gone.secretHash)).toBeNull();
    // Tenant B's session is untouched by all of the above.
    const b = await session(B);
    expect(await sessionEmail(app, b.id, b.secretHash)).toBe(B.email);
  });

  it("expiry is decided by the clock at the call, not at the start of the caller's transaction", async () => {
    const a = await session(A, { ttl: "1 second" });
    const got = await app.transaction(async (tx) => {
      const before = await sessionEmail(tx, a.id, a.secretHash);
      await tx.execute(sql`select pg_sleep(1.3)`);
      return [before, await sessionEmail(tx, a.id, a.secretHash)];
    });
    expect(got).toEqual([A.email, null]);
  });

  it("only levyrail_app may call it; people stays unreadable; the function is pinned", async () => {
    const a = await session(A);
    await expectDbError(sessionEmail(auth, a.id, a.secretHash), /permission denied for function/);
    await expectDbError(app.execute(sql`select email from people`), /permission denied/);
    // Every grantee except the owner, PUBLIC included (grantee 0), whatever roles exist later.
    const grants = await queryRows<{ grantee: string }>(
      pgx.admin,
      sql`select case when a.grantee = 0 then 'PUBLIC' else pg_get_userbyid(a.grantee) end as grantee
          from pg_proc p, aclexplode(p.proacl) a
          where p.oid = 'public.session_email(uuid, text)'::regprocedure
            and a.privilege_type = 'EXECUTE' and a.grantee <> p.proowner order by 1`,
    );
    expect(grants).toEqual([{ grantee: "levyrail_app" }]);
    const def = await queryRows<{ secdef: boolean; config: string[] | null }>(
      pgx.admin,
      sql`select prosecdef as secdef, proconfig as config from pg_proc
          where oid = 'public.session_email(uuid, text)'::regprocedure`,
    );
    expect(def).toEqual([{ secdef: true, config: ["search_path=pg_catalog, public, pg_temp"] }]);
  });

  it("temporary objects of the caller named like the tables change nothing", async () => {
    const a = await session(A);
    const client = new pg.Client(pgx.adminPool.options);
    await client.connect();
    try {
      await client.query("set role levyrail_app");
      await client.query("create temp table people (id uuid, email text, deleted_at timestamptz)");
      await client.query(
        "create temp table sessions (id uuid, person_id uuid, secret_hash text, revoked_at timestamptz, expires_at timestamptz)",
      );
      await client.query("insert into people values ($1, 'attacker@example.com', null)", [
        A.person,
      ]);
      await client.query(
        "insert into sessions values ($1, $2, $3, null, now() + interval '1 hour')",
        [a.id, A.person, hash("forged")],
      );
      const forged = await client.query<{ email: string | null }>(
        "select session_email($1::uuid, $2) as email",
        [a.id, hash("forged")],
      );
      expect(forged.rows).toEqual([{ email: null }]);
      const real = await client.query<{ email: string | null }>(
        "select session_email($1::uuid, $2) as email",
        [a.id, a.secretHash],
      );
      expect(real.rows).toEqual([{ email: A.email }]);
    } finally {
      await client.end();
    }
  });
});
