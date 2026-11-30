// REAL POSTGRES: migration 0038 (issue #292, for `/ready` of #279): the runtime role may ask
// whether one migration hash it already holds was applied to this database, and nothing else
// about schema `drizzle`. No tenant data is involved.
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Db, schemaHas, schemaVersion, withOrg } from "../src/index.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

describePg("levyrail_schema_has (0038, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  let hashes: string[];

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    hashes = (
      await queryRows<{ hash: string }>(
        pgx.admin,
        sql`select hash from drizzle.__drizzle_migrations order by created_at, id`,
      )
    ).map((r) => r.hash);
  });
  afterAll(async () => {
    await pgx.close();
  });

  const raw = async (db: Db, arg: ReturnType<typeof sql>) =>
    (
      await queryRows<{ has: boolean | null }>(db, sql`select levyrail_schema_has(${arg}) as has`)
    )[0]?.has;

  it("is true for every applied migration, the newest and the oldest included", async () => {
    expect(hashes.length).toBeGreaterThan(30);
    expect(await schemaHas(app, hashes.at(-1) ?? "")).toBe(true);
    expect(await schemaHas(app, hashes[0] ?? "")).toBe(true);
    expect((await schemaVersion(app))?.hash).toBe(hashes.at(-1));
    for (const h of hashes) expect(await raw(app, sql`${h}`)).toBe(true);
    // The same answer inside a tenant session.
    const org = await createOrg(pgx.admin, "A");
    expect(await withOrg(app, org, (tx) => schemaHas(tx, hashes[3] ?? ""))).toBe(true);
  });

  it("is false, never an error and never null, for anything that is not an applied hash", async () => {
    const known = hashes[5] ?? "";
    for (const h of [
      "f".repeat(64),
      known.slice(0, 63),
      `${known}0`,
      known.toUpperCase(),
      ` ${known}`,
      `${known}\n`,
      "",
      "%",
      "' or true --",
    ]) {
      expect(await schemaHas(app, h)).toBe(false);
      expect(await raw(app, sql`${h}`)).toBe(false);
    }
    expect(await raw(app, sql`null`)).toBe(false);
    // Only a migration hash is ever looked up: a row that is not one (written by something
    // else than the migrator) is not found, whatever it holds.
    await pgx.admin.execute(
      sql`insert into drizzle.__drizzle_migrations (hash, created_at) values ('not-a-hash', 1), (${known.toUpperCase()}, 2)`,
    );
    expect(await schemaHas(app, "not-a-hash")).toBe(false);
    expect(await schemaHas(app, known.toUpperCase())).toBe(false);
    // A hash that was applied, then removed from the history (another history): false.
    await pgx.admin.execute(sql`delete from drizzle.__drizzle_migrations where hash = ${known}`);
    expect(await schemaHas(app, known)).toBe(false);
  });

  it("gives the runtime role nothing else of schema drizzle, and the auth role nothing at all", async () => {
    for (const q of [
      sql`select hash from drizzle.__drizzle_migrations`,
      sql`delete from drizzle.__drizzle_migrations`,
      sql`drop function levyrail_schema_has(text)`,
    ])
      await expectDbError(app.execute(q), /permission denied|must be owner/);
    await expectDbError(
      pgx.admin.transaction(async (tx) => {
        await tx.execute(sql`set local role levyrail_auth`);
        await tx.execute(sql`select levyrail_schema_has(${hashes[0] ?? ""})`);
      }),
      /permission denied for function levyrail_schema_has/,
    );
    // A temporary table of the runtime role named like the history does not answer (#208).
    const fake = "a".repeat(64);
    await app.transaction(async (tx) => {
      await tx.execute(sql`create temp table __drizzle_migrations (hash text) on commit drop`);
      await tx.execute(sql`insert into __drizzle_migrations values (${fake})`);
      expect(await schemaHas(tx, fake)).toBe(false);
      expect(await schemaHas(tx, hashes[0] ?? "")).toBe(true);
    });
    const grants = await queryRows<{ g: string[] }>(
      pgx.admin,
      sql`select array(select coalesce(r.rolname, 'PUBLIC') from aclexplode(p.proacl) a
                       left join pg_roles r on r.oid = a.grantee
                       where a.privilege_type = 'EXECUTE' and a.grantee <> p.proowner order by 1)::text[] as g
          from pg_proc p where p.proname = 'levyrail_schema_has'`,
    );
    expect(grants.map((r) => r.g)).toEqual([["levyrail_app"]]);
  });
});
