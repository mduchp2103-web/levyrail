// REAL POSTGRES: migration 0108 (#1297, R5): `erase_account` also erases the person's account
// org. Sign-up puts the user in a client org under the account org, named "<local part>'s
// account"; 0068 erased only the orgs with the person's user and their children, so that name
// survived. Two accounts (A, B), each made by a real first sign-in as levyrail_auth.
import { createHash, randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Db, createMagicLink, signInWithMagicLink } from "../src/index.js";
import * as schema from "../src/schema.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const fresh = () => hash(randomBytes(16).toString("hex"));
const IP = hash("ip-default");

interface Account {
  local: string;
  person: string;
  /** The account org (parent, kind platform). */
  account: string;
  /** The sample workspace (child, kind seller), where the person's user is. */
  client: string;
}

describePg("erase_account erases the account org (0108, real Postgres)", () => {
  let pgx: FreshPostgres;
  let auth: Db;
  let authPool: pg.Pool;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    authPool = new pg.Pool({ ...pgx.adminPool.options, max: 5 });
    authPool.on("connect", (client) => {
      void client.query("set role levyrail_auth");
    });
    auth = drizzle(authPool, { schema });
  });
  afterAll(async () => {
    await authPool.end();
    await pgx.close();
  });

  const admin = <T>(q: ReturnType<typeof sql>) => queryRows<T>(pgx.admin, q);
  /** A first sign-in: it makes the account org and the sample workspace. */
  const signUp = async (tag: string): Promise<Account> => {
    const local = `${tag}-${String(++n)}-${randomBytes(4).toString("hex")}`;
    const tokenHash = fresh();
    expect(await createMagicLink(auth, { email: `${local}@example.com`, tokenHash, ipHmac: IP, ttlSeconds: 900, maxLive: 3 })).toBe(true); // prettier-ignore
    const got = await signInWithMagicLink(auth, {
      tokenHash,
      sessionSecretHash: fresh(),
      ipHmac: IP,
      sessionTtlSeconds: 3600,
      signupsPerIpDay: 1000,
      budgetLimitMicros: 5_000_000n,
      budgetCurrency: "USD",
    });
    if (got === null) throw new Error("no sign-up");
    const [o] = await admin<{ parent: string }>(
      sql`select parent_org_id as parent from organizations where id = ${got.orgId}::uuid`,
    );
    if (o === undefined) throw new Error("no account org");
    return { local, person: got.personId, account: o.parent, client: got.orgId };
  };
  const lock = (org: string) =>
    pgx.adminPool.query("select lock_account($1::uuid, 'operator one', 'erasure request')", [org]);
  const erase = async (person: string, dryRun: boolean) =>
    (
      await pgx.adminPool.query<{ class: string; rows: string }>(
        "select class, rows from erase_account($1::uuid, 'operator one', 'customer request #1', $2)",
        [person, dryRun],
      )
    ).rows;
  const name = async (org: string) =>
    (await admin<{ name: string }>(sql`select name from organizations where id = ${org}::uuid`))[0]
      ?.name;
  /** The roots the operator locks (erasure_roots, 0108). */
  const roots = async (person: string) =>
    (
      await admin<{ org_id: string }>(
        sql`select org_id from erasure_roots(${person}::uuid) order by org_id`,
      )
    ).map((r) => r.org_id);
  /** A user in `org`, of a new person or of none. Separate statements: a trigger on users must see the org. */
  const member = (org: string, withPerson: boolean) =>
    withPerson
      ? admin(
          sql`with p as (insert into people (id, email) values (gen_random_uuid(), ${`guest-${String(++n)}@example.com`}) returning id)
              insert into users (id, org_id, display_name, person_id)
              select gen_random_uuid(), ${org}::uuid, 'Guest', p.id from p`,
        )
      : admin(
          sql`insert into users (id, org_id, display_name) values (gen_random_uuid(), ${org}::uuid, 'Robot')`,
        );
  const sibling = async (account: string) => {
    const [o] = await admin<{ id: string }>(
      sql`insert into organizations (id, kind, parent_org_id, name)
          values (gen_random_uuid(), 'seller', ${account}::uuid, 'Sibling') returning id`,
    );
    if (o === undefined) throw new Error("no sibling");
    return o.id;
  };
  /** Every org and user name that still carries the address' local part. */
  const traces = async (local: string) =>
    admin<{ name: string }>(
      sql`select name from organizations where position(${local} in name) > 0
          union all select display_name from users where position(${local} in display_name) > 0`,
    );

  it("a signed-up person's erasure renames the account org too; the other account is untouched", async () => {
    const a = await signUp("alpha");
    const b = await signUp("bravo");
    expect(await name(a.account)).toBe(`${a.local}'s account`);
    // The operator's flow: lock exactly the roots, then erase.
    expect(await roots(a.person)).toEqual([a.account, a.client].sort());
    for (const o of await roots(a.person)) await lock(o);
    await erase(a.person, false);
    expect(await name(a.account)).toBe("Erased account");
    expect(await name(a.client)).toBe("Erased account");
    expect(await traces(a.local)).toEqual([]);
    const erased = await admin<{ org_id: string }>(
      sql`select org_id from org_content_erasures
           where org_id in (${a.account}::uuid, ${a.client}::uuid, ${b.account}::uuid, ${b.client}::uuid)
           order by org_id`,
    );
    expect(erased.map((r) => r.org_id)).toEqual([a.account, a.client].sort());
    expect(await name(b.account)).toBe(`${b.local}'s account`);
    expect((await traces(b.local)).length).toBeGreaterThan(0);
  });

  it("a dry run counts the account org and changes nothing", async () => {
    const a = await signUp("charlie");
    const b = await signUp("delta");
    await lock(a.account);
    await lock(b.account);
    const counts = Object.fromEntries((await erase(a.person, true)).map((r) => [r.class, r.rows]));
    expect(counts.organizations).toBe("2");
    expect(await name(a.account)).toBe(`${a.local}'s account`);
    expect(await name(b.account)).toBe(`${b.local}'s account`);
  });

  it("an account org that is not locked refuses the erasure, even when the client is locked", async () => {
    const a = await signUp("echo");
    const b = await signUp("foxtrot");
    await lock(a.client);
    await lock(b.account);
    await expectDbError(erase(a.person, false), /account_not_locked/);
    expect(await name(a.account)).toBe(`${a.local}'s account`);
    expect(await name(a.client)).toBe("Sample workspace");
  });

  for (const where of ["a sibling client", "the account org itself"] as const)
    it(`another person in ${where} makes the account shared: the account org is left out`, async () => {
      const a = await signUp("golf");
      const b = await signUp("hotel");
      const sib = await sibling(a.account);
      await member(where === "a sibling client" ? sib : a.account, true);
      expect(await roots(a.person)).toEqual([a.client]);
      for (const o of await roots(a.person)) await lock(o);
      await lock(b.account);
      await erase(a.person, false);
      expect(await name(a.client)).toBe("Erased account");
      expect(await name(a.account)).toBe(`${a.local}'s account`);
      expect(await name(sib)).toBe("Sibling");
      expect(await name(b.account)).toBe(`${b.local}'s account`);
      // The other person is untouched: their user keeps its name, their address is not erased.
      const [guest] = await admin<{
        display_name: string;
        email: string;
        deleted_at: string | null;
      }>(
        sql`select u.display_name, p.email, p.deleted_at from users u join people p on p.id = u.person_id
             where u.org_id = ${where === "a sibling client" ? sib : a.account}::uuid`,
      );
      expect(guest?.display_name).toBe("Guest");
      expect(guest?.email).toMatch(/^guest-\d+@example\.com$/);
      expect(guest?.deleted_at).toBeNull();
    });

  it("no runtime role can run erasure_roots", async () => {
    const rows = await admin<{ n: string }>(
      sql`select count(*) as n from pg_proc p, (values ('levyrail_app'), ('levyrail_auth'), ('levyrail_ops'), ('levyrail_worker'), ('public')) r(name)
          where p.proname = 'erasure_roots' and has_function_privilege(r.name, p.oid, 'execute')`,
    );
    expect(rows[0]?.n).toBe("0");
  });

  it("a user with no person in a sibling client does not make the account shared", async () => {
    const a = await signUp("india");
    const b = await signUp("juliet");
    const sib = await sibling(a.account);
    await member(sib, false);
    expect(await roots(a.person)).toEqual([a.account, a.client].sort());
    for (const o of await roots(a.person)) await lock(o);
    await lock(b.account);
    await erase(a.person, false);
    expect(await name(a.account)).toBe("Erased account");
    expect(await name(sib)).toBe("Erased account");
    expect(await name(b.account)).toBe(`${b.local}'s account`);
  });
});
