// REAL POSTGRES: the worker's sweep of the sign-in tables (LEV-006 housekeeping spec §4) as the
// runtime role. rate_limit_buckets holds no tenant column; the two-tenant cases of the function
// itself are packages/db/test/auth-housekeeping.pg.test.ts.
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import { afterAll, beforeAll, expect, it } from "vitest";
import { sweepAuth } from "../src/index.js";

const [OLD_A, OLD_B, NEW] = [randomUUID(), randomUUID(), randomUUID()];

describePg("worker housekeeping sweep (real Postgres)", () => {
  let pgx: FreshPostgres;
  beforeAll(async () => {
    pgx = await freshPostgres();
  });
  afterAll(async () => {
    await pgx.close();
  });

  it("deletes what is past its limit, reports the counts, and leaves no timeout on the session", async () => {
    await pgx.admin.execute(sql`
      insert into rate_limit_buckets (bucket, window_seconds, window_start, count)
      select 'key:' || id, 60, clock_timestamp() - age, 1
      from (values (${OLD_A}::uuid, interval '30 hours'), (${OLD_B}::uuid, interval '30 hours'),
                   (${NEW}::uuid, interval '1 hour')) v (id, age)`);
    expect(await sweepAuth(pgx.app, 30_000)).toEqual({
      magicLinkTokens: 0,
      rateLimitBuckets: 2,
      sessions: 0,
      authEvents: 0,
      oauthFlows: 0,
      chatLinkCodes: 0,
      emailChecks: 0,
    });
    const left = await pgx.adminPool.query<{ bucket: string }>(
      "select bucket from rate_limit_buckets order by bucket",
    );
    expect(left.rows.map((r) => r.bucket)).toEqual([`key:${NEW}`]);
    const after: unknown = await pgx.app.execute(sql`show statement_timeout`);
    const { rows } = after as { rows: { statement_timeout: string }[] };
    expect(rows[0]?.statement_timeout).not.toBe("30s");
  });

  it("the database ends a sweep that outlasts its bound, and the next one works", async () => {
    // Row locks do not stop the sweep (SKIP LOCKED); a table lock does.
    const holder = await pgx.adminPool.connect();
    try {
      await holder.query("begin; lock table rate_limit_buckets in access exclusive mode");
      const before = Date.now();
      await expect(sweepAuth(pgx.app, 300)).rejects.toMatchObject({
        cause: { code: "57014" },
      });
      expect(Date.now() - before).toBeLessThan(5_000);
    } finally {
      await holder.query("rollback");
      holder.release();
    }
    expect((await sweepAuth(pgx.app, 30_000)).rateLimitBuckets).toBe(0);
  });
});
