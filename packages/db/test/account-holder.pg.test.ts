// REAL POSTGRES: organizations.holder_person_id (ADR-017 §2.5): the backfill, the guard, the sign-in
// that provisions an account, and the operator's set_account_holder. Two or more accounts throughout.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  MIGRATIONS_FOLDER,
  createMagicLink,
  signInWithMagicLink,
  withOrg,
} from "../src/index.js";
import * as schema from "../src/schema.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const fresh = () => hash(randomBytes(16).toString("hex"));
const REFUSED = /holder_person_id is set only by the table owner/;

const person = async (db: Db, deleted = false) => {
  const id = randomUUID();
  await queryRows(
    db,
    sql`insert into people (id, email, deleted_at)
        values (${id}::uuid, ${`p-${id}@example.test`}, ${deleted ? new Date().toISOString() : null}::timestamptz)`,
  );
  return id;
};
const enter = (db: Db, org: string, who: string | null, role = "owner") =>
  queryRows(
    db,
    sql`insert into users (id, org_id, display_name, person_id, role)
        values (gen_random_uuid(), ${org}::uuid, 'P', ${who}::uuid, ${role})`,
  );
/** An account org with `clients` client orgs. */
const account = async (db: Db, name: string, clients = 1) => {
  const org = await createOrg(db, name, "platform");
  const of: string[] = [];
  for (let i = 0; i < clients; i++)
    of.push(await createOrg(db, `${name} ${String(i)}`, "seller", org));
  return { org, clients: of as [string, ...string[]] };
};
const holder = async (db: Db, org: string) =>
  (
    await queryRows<{ h: string | null }>(
      db,
      sql`select holder_person_id as h from organizations where id = ${org}::uuid`,
    )
  )[0]?.h;

/** Runs `fn` on a new database that stops before this migration; `up` applies it. */
const before = async (fn: (db: Db, up: () => Promise<void>) => Promise<void>) => {
  const dir = mkdtempSync(join(tmpdir(), "mig-"));
  cpSync(MIGRATIONS_FOLDER, dir, { recursive: true });
  const file = join(dir, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(file, "utf8")) as { entries: { tag: string }[] };
  const at = journal.entries.findIndex((e) => e.tag.endsWith("account_holder"));
  expect(at).toBeGreaterThan(0);
  writeFileSync(file, JSON.stringify({ ...journal, entries: journal.entries.slice(0, at) }));

  const name = `levyrail_test_${randomBytes(6).toString("hex")}`;
  const url = new URL(process.env.DATABASE_URL ?? "");
  const root = new pg.Client({ connectionString: url.toString() });
  await root.connect();
  await root.query(`create database ${name}`);
  url.pathname = `/${name}`;
  const pool = new pg.Pool({ connectionString: url.toString(), max: 3 });
  pool.on("error", () => undefined);
  try {
    const db = drizzle(pool, { schema }) as unknown as Db;
    await migrate(db as never, { migrationsFolder: dir });
    await fn(db, () => migrate(db as never, { migrationsFolder: MIGRATIONS_FOLDER }));
  } finally {
    await pool.end();
    await root.query(`drop database ${name} with (force)`);
    await root.end();
  }
};

describePg("the account's holder (real Postgres)", () => {
  let pgx: FreshPostgres;
  beforeAll(async () => {
    pgx = await freshPostgres();
  });
  afterAll(async () => {
    await pgx.close();
  });
  const set = (org: string, who: string, db: Db = pgx.admin) =>
    queryRows(db, sql`select set_account_holder(${org}::uuid, ${who}::uuid)`);

  it("the sign-in that makes an account sets its holder; a later sign-in and other accounts do not", async () => {
    const pool = new pg.Pool({ ...pgx.adminPool.options, max: 2 });
    pool.on("connect", (c) => {
      void c.query("set role levyrail_auth");
    });
    try {
      const auth = drizzle(pool, { schema }) as unknown as Db;
      const signIn = async (email: string) => {
        const tokenHash = fresh();
        const ipHmac = hash("ip");
        await createMagicLink(auth, { email, tokenHash, ipHmac, ttlSeconds: 900, maxLive: 3 });
        const r = await signInWithMagicLink(auth, {
          tokenHash,
          sessionSecretHash: fresh(),
          ipHmac,
          sessionTtlSeconds: 3600,
          signupsPerIpDay: 1000,
          budgetLimitMicros: 5_000_000n,
          budgetCurrency: "USD",
        });
        const [o] = await queryRows<{ account: string; own: string | null }>(
          pgx.admin,
          sql`select parent_org_id as account, holder_person_id as own from organizations where id = ${r?.orgId ?? ""}::uuid`,
        );
        expect(o?.own).toBeNull();
        return { person: r?.personId, account: o?.account ?? "" };
      };
      const a = await signIn("a@example.test");
      const b = await signIn("b@example.test");
      expect(a.person).not.toBe(b.person);
      expect(await holder(pgx.admin, a.account)).toBe(a.person);
      expect(await holder(pgx.admin, b.account)).toBe(b.person);
      expect((await signIn("a@example.test")).account).toBe(a.account);
      expect(await holder(pgx.admin, a.account)).toBe(a.person);
    } finally {
      await pool.end();
    }
  });

  it("no runtime role sets, changes or clears it, in either tenant; the rest of the row stays theirs", async () => {
    for (const name of ["A", "B"]) {
      const t = await account(pgx.admin, name);
      const who = await person(pgx.admin);
      await enter(pgx.admin, t.clients[0], who);
      await set(t.org, who);
      const other = await person(pgx.admin);
      for (const db of [pgx.app, pgx.worker]) {
        const run = (q: ReturnType<typeof sql>) => withOrg(db, t.org, (tx) => queryRows(tx, q));
        await expectDbError(run(sql`update organizations set holder_person_id = ${other}::uuid where id = ${t.org}::uuid`), REFUSED); // prettier-ignore
        await expectDbError(run(sql`update organizations set holder_person_id = null where id = ${t.org}::uuid`), REFUSED); // prettier-ignore
        await expectDbError(run(sql`insert into organizations (id, name, kind, parent_org_id, holder_person_id) values (gen_random_uuid(), 'x', 'platform', ${t.org}::uuid, ${other}::uuid)`), REFUSED); // prettier-ignore
        await run(sql`update organizations set name = 'renamed' where id = ${t.org}::uuid`);
      }
      expect(await holder(pgx.admin, t.org)).toBe(who);
    }
  });

  it("a session of one account reads its own holder and never another account's", async () => {
    const [a, b] = [await account(pgx.admin, "RA"), await account(pgx.admin, "RB")];
    for (const t of [a, b]) {
      const who = await person(pgx.admin);
      await enter(pgx.admin, t.clients[0], who);
      await set(t.org, who);
    }
    for (const [own, other] of [
      [a, b],
      [b, a],
    ] as const)
      for (const db of [pgx.app, pgx.worker]) {
        const seen = (session: string, org: string) =>
          withOrg(db, session, (tx) =>
            queryRows<{ h: string | null }>(
              tx,
              sql`select holder_person_id as h from organizations where id = ${org}::uuid`,
            ),
          );
        expect(await seen(own.org, own.org)).toEqual([{ h: await holder(pgx.admin, own.org) }]);
        expect(await seen(own.org, other.org)).toEqual([]);
        // a client's session sees neither account
        for (const org of [own.org, other.org]) expect(await seen(own.clients[0], org)).toEqual([]);
      }
  });

  it("an erased person stays named: a reader of the holder checks that the person is live", async () => {
    const t = await account(pgx.admin, "X");
    const who = await person(pgx.admin);
    await enter(pgx.admin, t.clients[0], who);
    await set(t.org, who);
    await queryRows(pgx.admin, sql`update people set deleted_at = now() where id = ${who}::uuid`);
    expect(await holder(pgx.admin, t.org)).toBe(who);
    await expectDbError(set(t.org, who), /not an active owner in a client of this account/);
  });

  it("the runbook's query lists an account with no holder and one live owner, and only that", async () => {
    const text = readFileSync(join(import.meta.dirname, "../../../docs/runbook/account-holder.md"), "utf8"); // prettier-ignore
    const [list, left] = [...text.matchAll(/```sql\n(select a\.id[\s\S]*?);\n```/g)].map((m) => m[1]); // prettier-ignore
    if (list === undefined || left === undefined)
      throw new Error("the runbook has not both queries");
    const [one, two, gone, admin] = [
      await account(pgx.admin, "one", 2),
      await account(pgx.admin, "two"),
      await account(pgx.admin, "gone"),
      await account(pgx.admin, "admin"),
    ];
    const who = await person(pgx.admin);
    for (const c of one.clients) await enter(pgx.admin, c, who);
    await enter(pgx.admin, one.clients[0], await person(pgx.admin), "viewer");
    for (let i = 0; i < 2; i++) await enter(pgx.admin, two.clients[0], await person(pgx.admin));
    await enter(pgx.admin, gone.clients[0], await person(pgx.admin, true));
    await enter(pgx.admin, admin.clients[0], await person(pgx.admin), "admin");
    const listed = async () => {
      const rows = await queryRows<{ account_id: string; person_id: string; holds_another: boolean }>(pgx.admin, sql.raw(list)); // prettier-ignore
      const mine = new Set([one, two, gone, admin].map((t) => t.org));
      return rows.filter((r) => mine.has(r.account_id));
    };
    expect(await listed()).toEqual([{ account_id: one.org, person_id: who, holds_another: false }]);
    await set(one.org, who);
    expect(await listed()).toEqual([]);
    // the step after it says who is still without a holder, which the first query never lists
    const still = async () =>
      (await queryRows<{ account_id: string; live_owners: number }>(pgx.admin, sql.raw(left)))
        .filter((r) => [one, two, gone, admin].some((t) => t.org === r.account_id))
        .map((r) => [r.account_id, r.live_owners]);
    expect((await still()).sort()).toEqual([[two.org, 2], [gone.org, 0], [admin.org, 0]].sort()); // prettier-ignore
    // one who holds an account already is flagged: a second is not named without asking
    const again = await account(pgx.admin, "again");
    await enter(pgx.admin, again.clients[0], who);
    const rows = await queryRows<{ account_id: string; holds_another: boolean }>(pgx.admin, sql.raw(list)); // prettier-ignore
    expect(rows.find((r) => r.account_id === again.org)?.holds_another).toBe(true);
  });

  it("no runtime role may call the operator's command or the guard", async () => {
    const rows = await queryRows<{ role: string; run: boolean }>(
      pgx.admin,
      sql`select r.rolname::text as role,
                 has_function_privilege(r.oid, 'set_account_holder(uuid,uuid)', 'EXECUTE')
                   or has_function_privilege(r.oid, 'guard_organizations_holder()', 'EXECUTE') as run
            from pg_roles r
           where r.rolname in ('levyrail_app', 'levyrail_auth', 'levyrail_ops', 'levyrail_worker')`,
    );
    expect(rows).toHaveLength(4);
    expect(rows.filter((r) => r.run)).toEqual([]);
  });

  it("the operator names an active owner of one of the account's clients, and nobody else", async () => {
    const [a, b] = [await account(pgx.admin, "A", 2), await account(pgx.admin, "B")];
    const [first, second, foreign, admin, gone] = [
      await person(pgx.admin),
      await person(pgx.admin),
      await person(pgx.admin),
      await person(pgx.admin),
      await person(pgx.admin, true),
    ];
    await enter(pgx.admin, a.clients[0], first);
    await enter(pgx.admin, a.clients[1] ?? "", second);
    await enter(pgx.admin, a.clients[0], admin, "admin");
    await enter(pgx.admin, a.clients[0], gone);
    await enter(pgx.admin, b.clients[0], foreign);
    const no = /not an active owner in a client of this account/;
    for (const who of [foreign, admin, gone, randomUUID()])
      await expectDbError(set(a.org, who), no);
    await expectDbError(set(a.clients[0], first), /no such account org/);
    await expectDbError(set(randomUUID(), first), /no such account org/);
    expect(await holder(pgx.admin, a.org)).toBeNull();
    await set(a.org, first);
    await set(a.org, second);
    expect(await holder(pgx.admin, a.org)).toBe(second);
    expect(await holder(pgx.admin, b.org)).toBeNull();
    // a client org never has one
    await expectDbError(
      queryRows(pgx.admin, sql`update organizations set holder_person_id = ${first}::uuid where id = ${a.clients[0]}::uuid`), // prettier-ignore
      /organizations_holder_of_account/,
    );
  });

  it("the backfill takes the one person of an account's clients, and leaves every other account null", async () => {
    await before(async (db, up) => {
      const [one, two, gone] = [await person(db), await person(db), await person(db, true)];
      const single = await account(db, "single", 2); // one person in both clients, and a user without one
      await enter(db, single.clients[0], one);
      await enter(db, single.clients[1] ?? "", one);
      await enter(db, single.clients[0], null);
      const shared = await account(db, "shared", 2);
      await enter(db, shared.clients[0], one);
      await enter(db, shared.clients[1] ?? "", two);
      const erased = await account(db, "erased");
      await enter(db, erased.clients[0], gone);
      const nobody = await account(db, "nobody");
      await enter(db, nobody.clients[0], null);
      await up();
      expect(await holder(db, single.org)).toBe(one);
      for (const t of [shared, erased, nobody]) expect(await holder(db, t.org)).toBeNull();
      const [n] = await queryRows<{ n: number }>(
        db,
        sql`select count(*)::int as n from organizations where holder_person_id is not null`,
      );
      expect(n?.n).toBe(1);
    });
  });

  it.each([
    ["writes people, then organizations", 200],
    ["writes people, then organizations", 1_500],
    ["locks a person's row, then writes organizations", 1_500],
  ])("the migration and a session that %s after %i ms both finish", async (what, ms) => {
    await before(async (db, up) => {
      const who = await person(db);
      const t = await account(db, "live");
      await enter(db, t.clients[0], who);
      let migrated: Promise<unknown> = Promise.resolve();
      const org = await db.transaction(async (tx) => {
        if (what.startsWith("writes")) await person(tx);
        else await tx.execute(sql`select 1 from people where id = ${who}::uuid for update`);
        migrated = up();
        migrated.catch(() => undefined);
        await new Promise((r) => setTimeout(r, ms));
        return createOrg(tx, "signed up meanwhile", "platform");
      });
      await migrated;
      expect(await holder(db, t.org)).toBe(who);
      expect(await holder(db, org)).toBeNull();
    });
  });

  it("set_account_holder takes its locks in the order of an erasure, so neither is a deadlock's victim", async () => {
    const t = await account(pgx.admin, "E");
    const who = await person(pgx.admin);
    await enter(pgx.admin, t.clients[0], who);
    // the steps of erase_account, in its order, with set_account_holder arriving after each
    const steps = [
      sql`select erasure_lock(${t.org}::uuid)`,
      sql`select 1 from people where id = ${who}::uuid for no key update`,
      sql`select 1 from organizations where id = ${t.org}::uuid for no key update`,
    ];
    for (let at = 1; at <= steps.length; at++) {
      let late: Promise<unknown> = Promise.resolve();
      let settled = false;
      await pgx.admin.transaction(async (tx) => {
        await tx.execute(sql`set local lock_timeout = '500ms'`);
        for (const q of steps.slice(at - 1, at)) await tx.execute(q);
        late = set(t.org, who).finally(() => (settled = true));
        late.catch(() => undefined);
        await new Promise((r) => setTimeout(r, 200));
        expect(settled).toBe(false);
        for (const q of steps.slice(at)) await tx.execute(q);
        await tx.execute(sql`select 1 from users where person_id = ${who}::uuid for update`);
      });
      await late;
      expect(await holder(pgx.admin, t.org)).toBe(who);
    }
  });
});
