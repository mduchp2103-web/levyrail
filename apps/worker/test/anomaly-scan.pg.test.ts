// REAL POSTGRES: the worker's anomaly scan (LEV-019 spec §6, migration 0058) as the runtime
// role, two tenants with two keys each. The rules themselves are covered in
// packages/db/test/anomaly.pg.test.ts; here: the worker's own call, its bound and its report.
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { withOrg } from "@levyrail/db";
import {
  type DelegatedTenant,
  delegatedTenant,
  reportDelegated,
  startDelegated,
} from "../../../packages/db/test/delegated-fixtures.js";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import { scanForAnomalies } from "../src/index.js";

describePg("worker anomaly scan (real Postgres)", () => {
  let pgx: FreshPostgres;
  let a: DelegatedTenant;
  let b: DelegatedTenant;
  beforeAll(async () => {
    pgx = await freshPostgres();
    a = await delegatedTenant(pgx, "WkA", 1_000_000n);
    b = await delegatedTenant(pgx, "WkB", 1_000_000n);
  });
  afterAll(async () => {
    await pgx.close();
  });
  const covers = async (t: DelegatedTenant, key: string) =>
    (
      await withOrg(pgx.app, t.org, (tx) =>
        queryRows<{ c: string | null }>(
          tx,
          sql`select kill_switch_covers(${t.org}::uuid, ${key}::uuid) as c`,
        ),
      )
    )[0]?.c ?? null;

  it("a burst on one key of A: one alert, that key switched off, B untouched, and no timeout left on the session", async () => {
    for (let i = 0; i < 5; i++)
      await reportDelegated(pgx.app, await startDelegated(pgx.app, a, a.keys[0]), "failed");
    for (let i = 0; i < 4; i++)
      await reportDelegated(pgx.app, await startDelegated(pgx.app, b, b.keys[0]), "failed");
    expect(await scanForAnomalies(pgx.app, 30_000)).toEqual({ alerts: 1, failedOrgs: [] });
    expect(await scanForAnomalies(pgx.app, 30_000)).toEqual({ alerts: 0, failedOrgs: [] });
    expect(await covers(a, a.keys[0])).toBe("api_key");
    expect(await covers(a, a.keys[1])).toBeNull();
    expect(await covers(b, b.keys[0])).toBeNull();
    const after = await queryRows<{ statement_timeout: string }>(
      pgx.app,
      sql`show statement_timeout`,
    );
    expect(after[0]?.statement_timeout).not.toBe("30s");
  });

  it("the database ends a scan that outlasts its bound, and the next one works", async () => {
    await reportDelegated(pgx.app, await startDelegated(pgx.app, b, b.keys[0]), "failed");
    const holder = await pgx.adminPool.connect();
    try {
      await holder.query("begin; lock table anomaly_alerts in access exclusive mode");
      await expect(scanForAnomalies(pgx.app, 300)).rejects.toMatchObject({
        cause: { code: "57014" },
      });
    } finally {
      await holder.query("rollback");
      holder.release();
    }
    expect(await scanForAnomalies(pgx.app, 30_000)).toEqual({ alerts: 1, failedOrgs: [] });
    expect(await covers(b, b.keys[0])).toBe("api_key");
    expect(await covers(b, b.keys[1])).toBeNull();
  });
});
