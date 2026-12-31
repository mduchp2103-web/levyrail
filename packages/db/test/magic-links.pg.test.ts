// REAL POSTGRES: migration 0027 (issue #191 slice A1a; ADR-005 §2.1, §2.2, §2.8).
// people and magic_link_tokens have no org_id (an e-mail address is global), so "two tenants"
// here means: two client orgs' sessions get the same answers and reach neither table, and one
// address' limits never depend on another address or on who asks.
import { createHash, randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Db, createMagicLink, signInWithMagicLink, users, withOrg } from "../src/index.js";
import * as schema from "../src/schema.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const hex = (s: string) => createHash("sha256").update(s).digest("hex");
const token = () => hex(randomBytes(32).toString("hex"));
const IP = hex("ip");

describePg("people and magic links (0027, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  let auth: Db;
  let authPool: pg.Pool;
  let A: string;
  let B: string;
  const link = (email: string, over: Partial<Parameters<typeof createMagicLink>[1]> = {}) => ({
    email,
    tokenHash: token(),
    ipHmac: IP,
    ttlSeconds: 900,
    maxLive: 3,
    ...over,
  });

  /**
   * Spends a token the way the verify route does and returns the address of the person signed
   * in, or null. 0105 (#385): `consume_magic_link` is the owner's only, so "a token works once",
   * its expiry and its races are asked of `sign_in_with_magic_link`.
   */
  const spend = async (db: Db, tokenHash: string): Promise<string | null> => {
    const s = await signInWithMagicLink(db, {
      tokenHash,
      sessionSecretHash: token(),
      ipHmac: IP,
      sessionTtlSeconds: 3600,
      signupsPerIpDay: 1000,
      budgetLimitMicros: 1_000_000n,
      budgetCurrency: "USD",
    });
    if (s === null) return null;
    const [p] = await queryRows<{ email: string }>(
      pgx.admin,
      sql`select email from people where id = ${s.personId}`,
    );
    return p?.email ?? null;
  };

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    // The auth routes' own pool (ADR-005a): every session runs as levyrail_auth.
    authPool = new pg.Pool({ ...pgx.adminPool.options, max: 25 });
    authPool.on("connect", (client) => {
      void client.query("set role levyrail_auth");
    });
    auth = drizzle(authPool, { schema });
    A = await createOrg(pgx.admin, "A");
    B = await createOrg(pgx.admin, "B");
  });
  afterAll(async () => {
    await authPool.end();
    await pgx.close();
  });

  it("the runtime role reaches neither table, with or without a tenant", async () => {
    const attempts = [
      sql`select * from people`,
      sql`insert into people (id, email) values (gen_random_uuid(), 'x@example.com')`,
      sql`update people set deleted_at = now()`,
      sql`delete from people`,
      sql`select * from magic_link_tokens`,
      sql`insert into magic_link_tokens (id, email, token_hash, ip_hmac, created_at, expires_at)
          values (gen_random_uuid(), 'x@example.com', ${token()}, ${IP}, now(), now() + interval '1 minute')`,
      sql`update magic_link_tokens set consumed_at = null`,
      sql`delete from magic_link_tokens`,
    ];
    for (const q of attempts) {
      await expectDbError(app.execute(q), /permission denied/);
      for (const org of [A, B])
        await expectDbError(
          withOrg(app, org, (tx) => tx.execute(q)),
          /permission denied/,
        );
    }
  });

  it("a token works once: the address comes back, then never again", async () => {
    const l = link("once@example.com");
    expect(await createMagicLink(auth, l)).toBe(true);
    expect(await spend(auth, l.tokenHash)).toBe("once@example.com");
    expect(await spend(auth, l.tokenHash)).toBeNull();
    // An unknown hash gives the same answer as a used one; a malformed one is refused as an
    // argument before any token is looked at (the route checks the shape first).
    expect(await spend(auth, token())).toBeNull();
    for (const bad of ["not-a-hash", ""])
      await expectDbError(spend(auth, bad), /sign_in_with_magic_link: invalid argument/);
  });

  it("twenty concurrent verifies of one token: exactly one gets the address", async () => {
    const l = link("race@example.com");
    await createMagicLink(auth, l);
    const results = await Promise.all(Array.from({ length: 20 }, () => spend(auth, l.tokenHash)));
    expect(results.filter((r) => r === "race@example.com")).toHaveLength(1);
    expect(results.filter((r) => r === null)).toHaveLength(19);
  });

  it("an expired token is refused; the database clock decides, not the caller", async () => {
    const l = link("expired@example.com");
    await createMagicLink(auth, l);
    await pgx.admin.execute(
      sql`update magic_link_tokens set created_at = created_at - interval '20 minutes',
            expires_at = expires_at - interval '20 minutes' where token_hash = ${l.tokenHash}`,
    );
    expect(await spend(auth, l.tokenHash)).toBeNull();
    const [row] = await queryRows<{ consumed_at: string | null }>(
      pgx.admin,
      sql`select consumed_at from magic_link_tokens where token_hash = ${l.tokenHash}`,
    );
    expect(row?.consumed_at).toBeNull();
  });

  it("at most max_live live tokens per address; a consumed one frees a place", async () => {
    const email = "live@example.com";
    const first = link(email, { maxLive: 2 });
    expect(await createMagicLink(auth, first)).toBe(true);
    expect(await createMagicLink(auth, link(email, { maxLive: 2 }))).toBe(true);
    expect(await createMagicLink(auth, link(email, { maxLive: 2 }))).toBe(false);
    // Another address is not affected.
    expect(await createMagicLink(auth, link("other@example.com", { maxLive: 2 }))).toBe(true);
    await spend(auth, first.tokenHash);
    expect(await createMagicLink(auth, link(email, { maxLive: 2 }))).toBe(true);
  });

  it("three per hour and ten per day per address, however many are still live", async () => {
    const email = "hour@example.com";
    for (let i = 0; i < 3; i++)
      expect(await createMagicLink(auth, link(email, { maxLive: 99 }))).toBe(true);
    expect(await createMagicLink(auth, link(email, { maxLive: 99 }))).toBe(false);
    // Two hours later the hour limit is free again; seven more reach ten for the day.
    const age = (interval: string) =>
      pgx.admin.execute(
        sql`update magic_link_tokens set created_at = created_at - ${interval}::interval,
              expires_at = expires_at - ${interval}::interval where email = ${email}`,
      );
    for (let round = 0; round < 3; round++) {
      await age("2 hours");
      const want = round < 2 ? [true, true, true] : [true, false, false];
      for (const w of want)
        expect(await createMagicLink(auth, link(email, { maxLive: 99 }))).toBe(w);
    }
    const [n] = await queryRows<{ n: string }>(
      pgx.admin,
      sql`select count(*)::text as n from magic_link_tokens where email = ${email}`,
    );
    expect(n?.n).toBe("10");
    await age("25 hours");
    expect(await createMagicLink(auth, link(email, { maxLive: 99 }))).toBe(true);
  });

  it("twelve concurrent requests for one address: exactly three tokens", async () => {
    const email = "burst@example.com";
    const results = await Promise.all(
      Array.from({ length: 12 }, () => createMagicLink(auth, link(email, { maxLive: 99 }))),
    );
    expect(results.filter(Boolean)).toHaveLength(3);
    const [n] = await queryRows<{ n: string }>(
      pgx.admin,
      sql`select count(*)::text as n from magic_link_tokens where email = ${email}`,
    );
    expect(n?.n).toBe("3");
  });

  it("the answer does not depend on whether the address has an account", async () => {
    await pgx.admin.execute(
      sql`insert into people (id, email) values (gen_random_uuid(), 'known@example.com')`,
    );
    expect(await createMagicLink(auth, link("known@example.com"))).toBe(true);
    expect(await createMagicLink(auth, link("unknown@example.com"))).toBe(true);
  });

  it("the tenant role cannot mint or consume a sign-in link; only levyrail_auth can (ADR-005a)", async () => {
    const l = link("victim-link@example.com");
    const calls: ((db: Db) => Promise<unknown>)[] = [
      (db) => createMagicLink(db, l),
      (db) => spend(db, l.tokenHash),
      (db) => db.execute(sql`select email from consume_magic_link(${l.tokenHash})`),
    ];
    for (const run of calls) {
      await expectDbError(run(app), /permission denied for function/);
      for (const org of [A, B])
        await expectDbError(
          withOrg(app, org, (tx) => run(tx)),
          /permission denied for function/,
        );
    }
    expect(await createMagicLink(auth, l)).toBe(true);
    // 0105: the sign-in role cannot spend a link without signing its owner in.
    const refused = await auth
      .execute(sql`select email from consume_magic_link(${l.tokenHash})`)
      .then(
        () => null,
        (e: unknown) => {
          for (let x = e; x instanceof Error; x = x.cause)
            if ("code" in x) return [(x as { code?: string }).code, x.message];
          return null;
        },
      );
    expect(refused).toEqual(["42501", "permission denied for function consume_magic_link"]);
    expect(await spend(auth, l.tokenHash)).toBe("victim-link@example.com");
  });

  it("levyrail_auth can do nothing else: no table, and only the reviewed functions", async () => {
    for (const table of [
      "people",
      "magic_link_tokens",
      "users",
      "actions",
      "api_keys",
      "organizations",
      "worker_heartbeats",
    ])
      for (const q of [
        `select 1 from ${table} limit 1`,
        `delete from ${table}`,
        `truncate ${table}`,
      ])
        await expectDbError(auth.execute(sql.raw(q)), /permission denied/);
    await expectDbError(
      auth.execute(sql`insert into people (id, email) values (gen_random_uuid(), 'x@example.com')`),
      /permission denied/,
    );
    // Every function of schema public that levyrail_auth may execute, by explicit grant or
    // through PUBLIC, and that reads or writes data (SECURITY DEFINER).
    const callable = (
      await queryRows<{ sig: string }>(
        pgx.admin,
        sql`select p.oid::regprocedure::text as sig from pg_proc p
            where p.pronamespace = 'public'::regnamespace and p.prosecdef
              and p.prorettype <> 'trigger'::regtype
              and has_function_privilege('levyrail_auth', p.oid, 'EXECUTE') order by 1`,
      )
    ).map((r) => r.sig);
    expect(callable).toEqual([
      // ADR-005a §8 (migration 0089): the client add and the client switch.
      "add_client_org(uuid,text,text,integer,text,numeric,text,text)",
      "create_magic_link(text,text,text,interval,integer)",
      // ADR-005b §4 (migration 0166): the code HMAC overload and the code's verify.
      "create_magic_link(text,text,text,interval,integer,bytea)",
      "oauth_begin_login(text,text,text,interval)",
      "oauth_complete_login(text,text,text,text,text,text,text,interval)",
      "oauth_login_flow_live(text,text)",
      "sign_in_with_magic_link(text,text,text,interval,integer,numeric,text,text)",
      "switch_session_client(uuid,text,uuid,text,text)",
      "verify_sign_in_code(text,bytea,text,text,text,interval,integer,numeric,text)",
    ]);
    const role = await queryRows<{ s: boolean; b: boolean; l: boolean; member: string[] }>(
      pgx.admin,
      sql`select r.rolsuper as s, r.rolbypassrls as b, r.rolcanlogin as l,
                 array(select g.rolname from pg_auth_members m join pg_roles g on g.oid = m.roleid
                       where m.member = r.oid)::text[] as member
          from pg_roles r where r.rolname = 'levyrail_auth'`,
    );
    expect(role).toEqual([{ s: false, b: false, l: false, member: [] }]);
  });

  it("only a normalised address, a SHA-256 token hash and a bounded lifetime are accepted", async () => {
    for (const email of [
      "Upper@example.com",
      " space@example.com",
      "two@@example.com",
      "a@b@c.example",
      "no-at.example.com",
      "sp ace@example.com",
      "tab\t@example.com",
      "@example.com",
      "x@",
      `${"a".repeat(250)}@example.com`,
    ])
      await expectDbError(createMagicLink(auth, link(email)), /email_format/);
    await expectDbError(
      createMagicLink(auth, link("a@example.com", { tokenHash: "abc" })),
      /token_hash/,
    );
    await expectDbError(
      createMagicLink(auth, link("a@example.com", { ipHmac: "1.2.3.4" })),
      /ip_hmac/,
    );
    for (const over of [{ ttlSeconds: 0 }, { ttlSeconds: 3601 }, { maxLive: 0 }])
      await expectDbError(createMagicLink(auth, link("a@example.com", over)), /invalid argument/);
    // The same token hash cannot be stored twice, for any address.
    const l = link("dup@example.com");
    await createMagicLink(auth, l);
    await expectDbError(
      createMagicLink(auth, link("dup2@example.com", { tokenHash: l.tokenHash })),
      /token_hash_unique/,
    );
  });

  it("a tenant cannot attach a person to a user: only the owner's provisioning may", async () => {
    const [p] = await queryRows<{ id: string }>(
      pgx.admin,
      sql`insert into people (id, email) values (gen_random_uuid(), 'victim@example.com') returning id`,
    );
    const person = p?.id ?? "";
    for (const org of [A, B])
      await expectDbError(
        withOrg(app, org, (tx) =>
          tx.insert(users).values({ orgId: org, displayName: "me", personId: person }),
        ),
        /person_id is set only by account provisioning/,
      );
    // Without a person the existing insert works as before.
    await withOrg(app, A, (tx) => tx.insert(users).values({ orgId: A, displayName: "approver" }));
    // The owner may attach, once per org.
    await pgx.admin.insert(users).values({ orgId: A, displayName: "p", personId: person });
    await expectDbError(
      pgx.admin.insert(users).values({ orgId: A, displayName: "p2", personId: person }),
      /users_person_id_org_id_key/,
    );
    await pgx.admin.insert(users).values({ orgId: B, displayName: "p", personId: person });
  });

  it("create_magic_link is executable by levyrail_auth only, consume_magic_link by no role (0105)", async () => {
    const fns = await queryRows<{ name: string; grantees: string[] }>(
      pgx.admin,
      sql`select p.proname as name,
                 array(select coalesce(r.rolname, 'PUBLIC') from aclexplode(p.proacl) a
                       left join pg_roles r on r.oid = a.grantee
                       where a.privilege_type = 'EXECUTE' and a.grantee <> p.proowner order by 1)::text[] as grantees
          from pg_proc p where p.proname in ('create_magic_link', 'consume_magic_link') order by 1`,
    );
    expect(fns).toEqual([
      { name: "consume_magic_link", grantees: [] },
      { name: "create_magic_link", grantees: ["levyrail_auth"] },
      { name: "create_magic_link", grantees: ["levyrail_auth"] },
    ]);
  });

  /** A new session as the runtime role (plpgsql caches plans per session). */
  const fresh = async <T>(run: (c: pg.Client) => Promise<T>) => {
    const c = new pg.Client(pgx.adminPool.options);
    await c.connect();
    await c.query("set role levyrail_auth");
    try {
      return await run(c);
    } finally {
      await c.end();
    }
  };
  const call = "select create_magic_link($1, $2, $3, interval '15 minutes', 99) as ok";
  const countOf = async (email: string) =>
    Number(
      (
        await queryRows<{ n: string }>(
          pgx.admin,
          sql`select count(*)::text as n from magic_link_tokens where email = ${email}`,
        )
      )[0]?.n,
    );

  it("a caller whose snapshot predates the lock cannot exceed the limit: only READ COMMITTED may call", async () => {
    const email = "snapshot@example.com";
    for (const level of ["repeatable read", "serializable"]) {
      await fresh(async (c) => {
        await c.query(`begin isolation level ${level}`);
        await c.query("select 1"); // the snapshot is taken here
        // Three tokens are committed by others after that snapshot.
        while ((await countOf(email)) < 3)
          await createMagicLink(auth, link(email, { maxLive: 99 }));
        await expect(c.query(call, [email, token(), IP])).rejects.toThrow(/read committed/i);
        await c.query("rollback");
      });
      // A session whose default is the stricter level is refused as well.
      await fresh(async (c) => {
        await c.query(`set default_transaction_isolation = '${level}'`);
        await expect(c.query(call, [email, token(), IP])).rejects.toThrow(/read committed/i);
      });
    }
    expect(await countOf(email)).toBe(3);
  });

  it("a session holding the address lock cannot hang sign-in: the wait is bounded", async () => {
    const email = "held@example.com";
    await fresh(async (holder) => {
      // Advisory-lock functions are open to every role; the holder needs nothing else.
      await holder.query("select pg_advisory_lock(hashtextextended('magic_link:' || $1, 0))", [
        email,
      ]);
      const started = Date.now();
      await expectDbError(createMagicLink(auth, link(email)), /magic_link_busy/);
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(await countOf(email)).toBe(0);
      // Another address is not held up.
      expect(await createMagicLink(auth, link("free@example.com"))).toBe(true);
    });
    // Released with the holder's session.
    expect(await createMagicLink(auth, link(email))).toBe(true);
  });

  it("temporary objects named like the tables do not redirect the functions", async () => {
    const real = link("temp@example.com");
    await createMagicLink(auth, real);
    const got = await fresh(async (c) => {
      await c.query(
        `create temp table magic_link_tokens as
           select gen_random_uuid() as id, 'forged@example.com'::text as email, $1::text as token_hash,
                  $2::text as ip_hmac, now() as created_at, now() + interval '1 hour' as expires_at,
                  null::timestamptz as consumed_at`,
        [real.tokenHash, IP],
      );
      await c.query("create temp table people (id uuid, email text)");
      return (
        await c.query<{ person_id: string }>(
          `select person_id from sign_in_with_magic_link($1, $2, $3, interval '1 hour', 1000, 1000000, 'USD', null)`,
          [real.tokenHash, token(), IP],
        )
      ).rows;
    });
    // The person signed in is the real token's, not the address of the forged temporary row.
    expect(
      await queryRows(
        pgx.admin,
        sql`select email from people where id = ${got[0]?.person_id ?? null}::uuid`,
      ),
    ).toEqual([{ email: "temp@example.com" }]);
    expect(await spend(auth, real.tokenHash)).toBeNull();
  });

  it("an address is refused when it holds invisible, control or non-breaking characters, or is over 254 bytes", async () => {
    const bad = [
      "a\u00a0b@example.com",
      "a\u0085b@example.com",
      "a\u200bb@example.com",
      "a\u200db@example.com",
      "\ufeffa@example.com",
      "a\u202eb@example.com",
      "a\u0001b@example.com",
      "a\u007fb@example.com",
      "a\u2003b@example.com",
      "a\u3000b@example.com",
    ];
    for (const email of bad)
      await expectDbError(createMagicLink(auth, link(email)), /email_format/);
    const at254 = `${"a".repeat(254 - "@example.com".length)}@example.com`;
    expect(at254).toHaveLength(254);
    expect(await createMagicLink(auth, link(at254))).toBe(true);
    await expectDbError(createMagicLink(auth, link(`a${at254}`)), /email_format/);
    // 254 characters but more than 254 bytes.
    const wide = `${"é".repeat(200)}@example.com`;
    await expectDbError(createMagicLink(auth, link(wide)), /email_format/);
    // Ordinary non-ASCII letters stay valid.
    expect(await createMagicLink(auth, link("đức@example.com"))).toBe(true);
  });
});
