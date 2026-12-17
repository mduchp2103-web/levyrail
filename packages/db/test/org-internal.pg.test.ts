// REAL POSTGRES: migration 0131, `organizations.internal` (ADR-022 §2.4, PR 2a; §5 item 2 without
// its erased-org half, which needs the snapshot of PR 2c). Only the table owner (or a superuser)
// sets the flag; the app role, the worker role (which inherits the app role) and any other role are
// refused, on insert and on update; an insert with the default `false` and every other update keep
// working. Orgs A and B, each with its own site.
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Db, organizations, withOrg } from "../src/index.js";
import { type Tenant, tenant } from "./action-fixtures.js";
import { type FreshPostgres, describePg, expectDbError, queryRows, freshPostgres } from "./pg.js";

const REFUSED = /internal is set only by the table owner/;

describePg("organizations.internal (0131, real Postgres)", () => {
  let pgx: FreshPostgres;
  const ten = {} as Record<"A" | "B", Tenant>;

  beforeAll(async () => {
    pgx = await freshPostgres();
    ten.A = await tenant(pgx.admin, "A");
    ten.B = await tenant(pgx.admin, "B");
  });
  afterAll(async () => {
    await pgx.close();
  });

  const flag = async (org: string) =>
    (
      await queryRows<{ internal: boolean }>(
        pgx.admin,
        sql`select internal from organizations where id = ${org}::uuid`,
      )
    )[0]?.internal;
  /** A client org under `parent`, inserted by `db` (no RETURNING: the new row is not yet visible). */
  const child = async (db: Db, parent: string, internal?: boolean) => {
    const id = crypto.randomUUID();
    await withOrg(db, parent, (tx) =>
      tx.insert(organizations).values({
        id,
        name: "client",
        kind: "seller",
        parentOrgId: parent,
        ...(internal === undefined ? {} : { internal }),
      }),
    );
    return id;
  };

  it("the column defaults to false for every org, existing and new", async () => {
    expect(await flag(ten.A.org)).toBe(false);
    expect(await flag(ten.B.org)).toBe(false);
    const rows = await queryRows<{ n: number }>(
      pgx.admin,
      sql`select count(*)::int as n from organizations where internal`,
    );
    expect(rows[0]?.n).toBe(0);
  });

  it("the app and worker roles may insert with the default, never with true, in each tenant", async () => {
    for (const k of ["A", "B"] as const)
      for (const db of [pgx.app, pgx.worker]) {
        const id = await child(db, ten[k].org);
        expect(await flag(id)).toBe(false);
        // An explicit false is the default, also accepted.
        expect(await flag(await child(db, ten[k].org, false))).toBe(false);
        await expectDbError(child(db, ten[k].org, true), REFUSED);
      }
  });

  it("the app and worker roles may not change the flag of their own org, but may change other columns", async () => {
    for (const k of ["A", "B"] as const)
      for (const db of [pgx.app, pgx.worker]) {
        await expectDbError(
          withOrg(db, ten[k].org, (tx) =>
            tx
              .update(organizations)
              .set({ internal: true })
              .where(eq(organizations.id, ten[k].org)),
          ),
          REFUSED,
        );
        await withOrg(db, ten[k].org, (tx) =>
          tx
            .update(organizations)
            .set({ name: `org ${k}` })
            .where(eq(organizations.id, ten[k].org)),
        );
      }
    expect([await flag(ten.A.org), await flag(ten.B.org)]).toEqual([false, false]);
  });

  it("an upsert that falls back to UPDATE cannot set the flag either", async () => {
    for (const db of [pgx.app, pgx.worker])
      await expectDbError(
        withOrg(db, ten.A.org, (tx) =>
          tx.execute(
            sql`insert into organizations (id, name, kind) values (${ten.A.org}::uuid, 'x', 'seller')
                on conflict (id) do update set internal = true`,
          ),
        ),
        REFUSED,
      );
    expect(await flag(ten.A.org)).toBe(false);
  });

  it("another non-owner role is refused too; the table owner (not a superuser) may set and clear it", async () => {
    // One transaction, rolled back: a plain role with the app's grants, and a non-superuser owner.
    // Random names: the roles are cluster-wide.
    const tag = crypto.randomUUID().slice(0, 8);
    const other = `lr_t_other_${tag}`;
    const owner = `lr_t_owner_${tag}`;
    const client = await pgx.adminPool.connect();
    try {
      await client.query("begin");
      await client.query(`create role ${other} nologin`);
      await client.query(`grant select, insert, update on organizations to ${other}`);
      await client.query("alter table organizations disable row level security");
      await client.query(`set local role ${other}`);
      const refused = await client
        .query("update organizations set internal = true where id = $1", [ten.A.org])
        .then(
          () => "accepted",
          (e: unknown) => (e as Error).message,
        );
      expect(refused).toMatch(REFUSED);
      await client.query("rollback");

      await client.query("begin");
      await client.query(`create role ${owner} nologin`);
      await client.query(`alter table organizations owner to ${owner}`);
      await client.query(`set local role ${owner}`);
      await client.query("update organizations set internal = true where id = $1", [ten.A.org]);
      const set = await client.query<{ internal: boolean }>(
        "select internal from organizations where id = $1",
        [ten.A.org],
      );
      expect(set.rows[0]?.internal).toBe(true);
      await client.query("update organizations set internal = false where id = $1", [ten.A.org]);
      await client.query("rollback");
    } finally {
      client.release();
    }
    expect(await flag(ten.A.org)).toBe(false);
  });

  it("the superuser (migrations and the ops script's fallback) may set it, and only for the org named", async () => {
    await pgx.admin
      .update(organizations)
      .set({ internal: true })
      .where(eq(organizations.id, ten.B.org));
    expect([await flag(ten.A.org), await flag(ten.B.org)]).toEqual([false, true]);
    await pgx.admin
      .update(organizations)
      .set({ internal: false })
      .where(eq(organizations.id, ten.B.org));
    expect(await flag(ten.B.org)).toBe(false);
  });

  it("the guard is the only BEFORE row trigger on organizations (a later one could change internal unseen)", async () => {
    const rows = await queryRows<{ name: string }>(
      pgx.admin,
      sql`select tgname::text as name from pg_trigger
           where tgrelid = 'organizations'::regclass and not tgisinternal
             and (tgtype & 1) = 1 and (tgtype & 2) = 2
           order by 1`,
    );
    expect(rows.map((r) => r.name)).toEqual(["organizations_internal_guard"]);
  });

  it("the guard is INVOKER, no runtime role may call it, and its search_path is pinned", async () => {
    const [f] = await queryRows<{ definer: boolean; config: string[] | null }>(
      pgx.admin,
      sql`select prosecdef as definer, proconfig as config from pg_proc where proname = 'guard_organizations_internal'`,
    );
    expect(f).toEqual({ definer: false, config: ["search_path=pg_catalog, public, pg_temp"] });
    const rows = await queryRows<{ role: string; run: boolean }>(
      pgx.admin,
      sql`select r.rolname::text as role,
                 has_function_privilege(r.oid, 'guard_organizations_internal()', 'EXECUTE') as run
            from pg_roles r
           where r.rolname in ('levyrail_app', 'levyrail_auth', 'levyrail_ops', 'levyrail_worker')`,
    );
    expect(rows).toHaveLength(4);
    expect(rows.filter((r) => r.run)).toEqual([]);
  });
});
