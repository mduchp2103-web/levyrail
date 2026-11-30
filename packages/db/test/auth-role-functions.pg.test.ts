// AUTH_ROLE_FUNCTIONS is exactly what levyrail_auth may execute after all migrations (ADR-005a).
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  AUTH_ROLE_FUNCTIONS,
  AUTH_ROLE_FUNCTIONS_QUALIFIED,
  AUTH_ROLE_FUNCTIONS_SQL,
} from "../src/index.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

describePg("the functions of the auth role", () => {
  let pgx: FreshPostgres;
  beforeAll(async () => {
    pgx = await freshPostgres();
  });
  afterAll(async () => {
    await pgx.close();
  });
  const callable = async () =>
    (await queryRows<{ sig: string }>(pgx.admin, sql.raw(AUTH_ROLE_FUNCTIONS_SQL))).map(
      (r) => r.sig,
    );

  it("the exported list is the database's list, sorted, with no duplicate", async () => {
    expect(await callable()).toEqual([...AUTH_ROLE_FUNCTIONS]);
    expect([...AUTH_ROLE_FUNCTIONS]).toEqual([...new Set(AUTH_ROLE_FUNCTIONS)].sort());
    expect(Object.isFrozen(AUTH_ROLE_FUNCTIONS)).toBe(true);
    // The qualified form resolves, one to one, to the same functions.
    const resolved = await queryRows<{ sig: string | null }>(
      pgx.admin,
      sql`select to_regprocedure(q)::text as sig from unnest(${sql.raw(
        `array[${AUTH_ROLE_FUNCTIONS_QUALIFIED.map((q) => `'${q}'`).join(", ")}]::text[]`,
      )}) q order by 1`,
    );
    expect(resolved.map((r) => r.sig)).toEqual([...AUTH_ROLE_FUNCTIONS]);
    expect(Object.isFrozen(AUTH_ROLE_FUNCTIONS_QUALIFIED)).toBe(true);
  });

  it("one more grant, by name or through PUBLIC, makes the lists differ", async () => {
    await pgx.admin
      .transaction(async (tx) => {
        await tx.execute(
          sql`grant execute on function resolve_session(uuid, text) to levyrail_auth`,
        );
        const now = (await queryRows<{ sig: string }>(tx, sql.raw(AUTH_ROLE_FUNCTIONS_SQL))).map(
          (r) => r.sig,
        );
        expect(now).toContain("resolve_session(uuid,text)");
        expect(now).not.toEqual([...AUTH_ROLE_FUNCTIONS]);
        tx.rollback();
      })
      .catch((e: unknown) => {
        if (!(e instanceof Error) || !/rollback/i.test(e.message)) throw e;
      });
    await pgx.admin
      .transaction(async (tx) => {
        await tx.execute(sql`grant execute on function revoke_session(uuid) to public`);
        const now = (await queryRows<{ sig: string }>(tx, sql.raw(AUTH_ROLE_FUNCTIONS_SQL))).map(
          (r) => r.sig,
        );
        expect(now).toContain("revoke_session(uuid)");
        tx.rollback();
      })
      .catch((e: unknown) => {
        if (!(e instanceof Error) || !/rollback/i.test(e.message)) throw e;
      });
    expect(await callable()).toEqual([...AUTH_ROLE_FUNCTIONS]);
  });

  it("the auth role holds no table privilege in schema public", async () => {
    const tables = await queryRows<{ t: string }>(
      pgx.admin,
      sql`select c.relname as t from pg_class c
          where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p', 'v', 'm', 'S')
            and (has_table_privilege('levyrail_auth', c.oid, 'SELECT')
              or (c.relkind <> 'S' and has_table_privilege('levyrail_auth', c.oid, 'INSERT, UPDATE, DELETE, TRUNCATE')))`,
    );
    expect(tables).toEqual([]);
  });
});
