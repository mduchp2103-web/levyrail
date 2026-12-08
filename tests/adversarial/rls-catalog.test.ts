import { expect, it } from "vitest";
import { APPEND_ONLY_REVIEWED } from "../../infra/checks/rls-smoke.js";
import { delegatedWorld, proposeDelegated } from "../critical/delegated.js";
import { useApiFixture } from "../critical/api-fixture.js";
import { describePg } from "./fixture.js";

describePg("tenant visibility and runtime grants", () => {
  const fixture = useApiFixture();

  it("keeps every readable org column scoped and every reviewed append-only table immutable", async () => {
    const f = fixture();
    await delegatedWorld(f);
    await Promise.all([proposeDelegated(f, "A", "catalog"), proposeDelegated(f, "B", "catalog")]);
    const tables = await f.pg.adminPool.query<{ name: string; readable: boolean; rls: boolean }>(
      `select c.relname::text as name, c.relrowsecurity as rls,
              has_column_privilege('levyrail_app', c.oid, a.attnum, 'SELECT') as readable
         from pg_class c join pg_attribute a on a.attrelid = c.oid
        where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p')
          and a.attname = 'org_id' and not a.attisdropped`,
    );
    expect(tables.rows.length).toBeGreaterThan(0);
    expect(tables.rows.filter(({ rls }) => !rls)).toEqual([]);
    const c = await f.pg.adminPool.connect();
    try {
      await c.query("begin read only");
      await c.query("set local role levyrail_app");
      for (const own of [f.A.org, f.B.org]) {
        await c.query("select set_config('app.org_id', $1, true)", [own]);
        for (const { name, readable } of tables.rows) {
          if (!readable) continue;
          const table = `"${name.replaceAll('"', '""')}"`;
          const { rows } = await c.query<{ id: string }>(
            `select distinct org_id::text as id from public.${table} where org_id is not null`,
          );
          expect(
            rows.every(({ id }) => id === own),
            name,
          ).toBe(true);
          if (name === "actions") expect(rows).toEqual([{ id: own }]);
        }
      }
      const { rows } = await c.query<{ name: string }>(
        `select name from unnest($1::text[]) name
          where has_any_column_privilege('levyrail_app', 'public.' || quote_ident(name), 'UPDATE')
             or has_table_privilege('levyrail_app', 'public.' || quote_ident(name), 'DELETE, TRUNCATE')`,
        [[...APPEND_ONLY_REVIEWED]],
      );
      expect(rows).toEqual([]);
    } finally {
      await c.query("rollback");
      c.release();
    }
  });
});
