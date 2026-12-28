// REAL POSTGRES: a kill switch setter waits for its locks longer than any other request may wait
// (docs/lev-012/spec.md §5.1), and nothing moves on its connection meanwhile. The API's limit for a silent
// connection must leave it that time. Two tenants: A's switch is A's only.
import { readKillSwitchStatus, setKillSwitch, withOrg } from "@levyrail/db";
import * as schema from "@levyrail/db";
import { drizzle } from "drizzle-orm/node-postgres";
import type pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type DelegatedTenant,
  delegatedTenant,
} from "../../../packages/db/test/delegated-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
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
    const states = await Promise.all(
      [a.org, b.org].map((org) =>
        withOrg(db.app, org, async (tx) => (await readKillSwitchStatus(tx, org)).org.state),
      ),
    );
    expect(states).toEqual(["on", "off"]);
  }, 20_000);
});
