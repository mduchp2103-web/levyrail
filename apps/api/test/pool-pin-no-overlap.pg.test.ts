// REAL POSTGRES, issue #572: `pinSession` must not leave a query running on a connection that the
// pool hands out at once (node-postgres 9 removes the queueing that made that work: it prints a
// DeprecationWarning on pg 8). The pools pin DateStyle and TimeZone before the connection is given
// to the first caller. A new file: the warning is printed once per process, so any earlier test
// in the same process would use it up.
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import { createAuthPool, createPool, loadApiConfig } from "../src/main.js";

describePg("the pools pin the session without overlapping queries (#572)", () => {
  let pg: FreshPostgres;
  let url: string;
  beforeAll(async () => {
    pg = await freshPostgres();
    const r: unknown = await pg.admin.execute(sql`select current_database() as name`);
    const name = (r as { rows: { name: string }[] }).rows[0]?.name ?? "";
    const u = new URL(process.env.DATABASE_URL ?? "");
    u.pathname = `/${name}`;
    url = u.toString();
    await pg.admin.execute(sql.raw(`alter database ${name} set datestyle = 'SQL, DMY'`));
    await pg.admin.execute(sql.raw(`alter database ${name} set timezone = 'Asia/Tokyo'`));
  });
  afterAll(async () => {
    await pg.close();
  });

  it("the first query on a new connection runs after the pinning, and nothing warns", async () => {
    const warnings: string[] = [];
    const onWarning = (w: Error) => warnings.push(`${w.name}: ${w.message}`);
    process.on("warning", onWarning);
    const base = {
      LEVYRAIL_API_KEY_PEPPER: Buffer.alloc(32, 0x5a).toString("base64"),
      LEVYRAIL_ENV: "development",
      DATABASE_URL: url,
    };
    const config = loadApiConfig(base);
    const app = createPool(config);
    const auth = createAuthPool(config, {
      authDatabaseUrl: null,
      appOrigin: "http://localhost:5173",
      email: { provider: "fake" },
      humanCheck: { kind: "fake" },
    });
    // Independent review (opus): a pin that was started but not awaited would pass the checks
    // below on pg 8 (it queues). At the moment a connection is handed out it must be idle: nothing
    // active, nothing queued.
    const handedOut: boolean[] = [];
    for (const pool of [app, auth])
      pool.on("acquire", (c) => {
        const internals = c as unknown as { activeQuery: unknown; _queryQueue: unknown[] };
        handedOut.push(internals.activeQuery == null && internals._queryQueue.length === 0);
      });
    try {
      // The very first statement of each pool, and several at once: each needs its own connection.
      for (const pool of [app, auth]) {
        const answers = await Promise.all(
          Array.from({ length: 4 }, () =>
            pool.query<{ d: string; t: string }>(
              "select current_setting('datestyle') as d, current_setting('timezone') as t",
            ),
          ),
        );
        for (const a of answers) expect(a.rows[0]).toEqual({ d: "ISO, MDY", t: "UTC" });
      }
      expect(handedOut.length).toBeGreaterThanOrEqual(8);
      expect(handedOut.every(Boolean)).toBe(true);
      await new Promise((r) => setTimeout(r, 100)); // emitWarning is asynchronous
      expect(warnings.filter((w) => /already executing a query/.test(w))).toEqual([]);
    } finally {
      process.off("warning", onWarning);
      await Promise.all([app.end(), auth.end()]);
    }
  });
});
