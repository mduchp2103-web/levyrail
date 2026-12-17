// REAL POSTGRES: migration 0041 (issue #316, hard rule 2: default deny). The global reference
// tables that carry no org are read-only for the tenant role: a session that can run SQL as
// `levyrail_app` (every tenant route, an injected one included) can no longer add an FX rate or a
// rule pack that every tenant reads. The owner (seed, operator job) still can. Tenants A and B.
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Db, withOrg } from "../src/index.js";
import { tenant } from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const GLOBAL = [
  "fx_rates",
  "rule_packs",
  "jurisdictions",
  "price_versions",
  "price_tiers",
  "model_limits",
  "receipt_signing_keys",
  "receipt_anchor_batches",
];

describePg("global tables are read-only for the tenant role (0041, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const orgs: string[] = [];

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B"] as const) {
      const org = await createOrg(pgx.admin, k);
      await withOrg(app, org, (tx) => tenant(tx, k, 2, org));
      orgs.push(org);
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  const fxRate = sql`insert into fx_rates (id, source, base, quote, rate_date, rate_num, rate_den)
    values (gen_random_uuid(), 'ecb', 'EUR', 'USD', '2027-03-04', 11, 10)`;

  it("a tenant session cannot insert, update or delete an FX rate or a rule pack", async () => {
    for (const org of orgs) {
      for (const statement of [
        fxRate,
        sql`update fx_rates set rate_num = 1`,
        sql`delete from fx_rates`,
        sql`insert into rule_packs (id) values (gen_random_uuid())`,
        sql`update rule_packs set id = id`,
        sql`delete from rule_packs`,
      ])
        await expectDbError(
          withOrg(app, org, (tx) => tx.execute(statement)),
          /permission denied/,
        );
    }
  });

  it("the owner can still seed an FX rate, and every tenant reads it", async () => {
    await pgx.admin.execute(fxRate);
    for (const org of orgs) {
      const rows = await withOrg(app, org, (tx) =>
        queryRows<{ n: string }>(
          tx,
          sql`select count(*)::text as n from fx_rates where source = 'ecb' and rate_date = '2027-03-04'`,
        ),
      );
      expect(rows).toEqual([{ n: "1" }]);
    }
  });

  /** Every write privilege any runtime role or PUBLIC holds on a global table, however it got it. */
  const writes = () =>
    queryRows<{ role: string; table_name: string; privilege: string }>(
      pgx.admin,
      sql`select r.role, t.table_name, p.privilege
          from unnest(array['levyrail_app', 'levyrail_auth', 'public']) as r(role)
          cross join unnest(${`{${GLOBAL.join(",")}}`}::text[]) as t(table_name)
          cross join unnest(array['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) as p(privilege)
          where has_table_privilege(r.role, format('public.%I', t.table_name), p.privilege)
             or (p.privilege in ('INSERT', 'UPDATE', 'REFERENCES')
                 and has_any_column_privilege(r.role, format('public.%I', t.table_name), p.privilege))
          order by 1, 2, 3`,
    );

  it("no runtime role holds a write privilege on a global table, at table or column level, directly or through a role", async () => {
    expect(await writes()).toEqual([]);
  });

  it("the audit sees a column-level grant, so the empty answer above means something", async () => {
    await pgx.admin.execute(sql`grant update (rate_num) on fx_rates to levyrail_app`);
    try {
      expect(await writes()).toEqual([
        { role: "levyrail_app", table_name: "fx_rates", privilege: "UPDATE" },
      ]);
    } finally {
      await pgx.admin.execute(sql`revoke update (rate_num) on fx_rates from levyrail_app`);
    }
    expect(await writes()).toEqual([]);
  });

  it("the tenant role still reads every global table", async () => {
    for (const org of orgs)
      for (const table of GLOBAL)
        await withOrg(app, org, (tx) => tx.execute(sql.raw(`select 1 from ${table} limit 1`)));
  });
});
