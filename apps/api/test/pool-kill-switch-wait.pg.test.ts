// REAL POSTGRES: a kill switch setter waits for its locks longer than any other request may wait
// (docs/lev-012/spec.md §5.1), and nothing moves on its connection meanwhile. The API's limit for a silent
// connection must leave it that time. Two tenants: B's switch is not touched by A's.
import { setKillSwitch } from "@levyrail/db";
import * as schema from "@levyrail/db";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type DelegatedTenant,
  delegatedTenant,
} from "../../../packages/db/test/delegated-fixtures.js";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import { createPool, loadApiConfig } from "../src/main.js";

describePg("a kill switch setter that waits for its locks (real Postgres)", () => {
  let db: FreshPostgres;
  let a: DelegatedTenant;
  let b: DelegatedTenant;
  let pool: pg.Pool;

  beforeAll(async () => {
    db = await freshPostgres();
    a = await delegatedTenant(db, "A", 1_000_000n);
    b = await delegatedTenant(db, "B", 1_000_000n);
    const config = loadApiConfig({
      LEVYRAIL_ENV: "development",
      DATABASE_URL: db.adminPool.options.connectionString ?? "",
      LEVYRAIL_API_KEY_PEPPER: Buffer.alloc(32, 7).toString("base64"),
      LEVYRAIL_REQUEST_TIMEOUT_MS: "1000",
      LEVYRAIL_KILL_SWITCH_WAIT_MS: "8000",
    });
    pool = createPool(config, () => undefined);
  });
  afterAll(async () => {
    await pool.end();
    await db.close();
  });

  it("gets its lock after 5 s, far over the request budget and the idle limit, and switches", async () => {
    const holder = await db.adminPool.connect();
    await holder.query("begin; lock table kill_switches in access exclusive mode");
    const freed = new Promise((r) => setTimeout(r, 5_000)).then(() => holder.query("commit"));
    const from = performance.now();
    const switched = setKillSwitch(drizzle(pool, { schema }), a.org, {
      userId: a.user,
      scope: "org",
      apiKeyId: null,
      state: "on",
      reason: "an incident",
      waitMs: 8_000,
    });
    const [done] = await Promise.allSettled([switched, freed]);
    holder.release();
    expect(done).toMatchObject({ status: "fulfilled", value: { scope: "org", state: "on" } });
    expect(performance.now() - from).toBeGreaterThan(4_500);
    const rows = await queryRows<{ org_id: string }>(
      db.admin,
      sql`select org_id from kill_switches`,
    );
    expect(rows.map((r) => r.org_id)).toEqual([a.org]);
    expect(rows.map((r) => r.org_id)).not.toContain(b.org);
  }, 20_000);
});
