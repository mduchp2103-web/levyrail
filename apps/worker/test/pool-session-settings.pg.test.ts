// REAL POSTGRES, issue #374 (worker part): node-postgres parses a `timestamptz` correctly only
// from ISO text. A database whose connections start with another DateStyle or TimeZone must not
// change what the worker reads: its pool pins both. worker_heartbeats holds no tenant data, so
// the two-tenant rule does not apply to this file.
import { type Db, createPinnedPool, latestWorkerHeartbeat, workerHeartbeat } from "@levyrail/db";
import * as schema from "@levyrail/db";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import { createWorkerPool } from "../src/main.js";

describePg("the worker pool pins DateStyle and TimeZone (real Postgres, #374)", () => {
  let pgx: FreshPostgres;
  let url: string;
  beforeAll(async () => {
    pgx = await freshPostgres();
    const r: unknown = await pgx.admin.execute(sql`select current_database() as name`);
    const name = (r as { rows: { name: string }[] }).rows[0]?.name ?? "";
    const u = new URL(process.env.DATABASE_URL ?? "");
    u.pathname = `/${name}`;
    url = u.toString();
    // What an operator's `ALTER DATABASE … SET` does: every new connection starts like this.
    await pgx.admin.execute(sql.raw(`alter database ${name} set datestyle = 'SQL, DMY'`));
    await pgx.admin.execute(sql.raw(`alter database ${name} set timezone = 'Asia/Tokyo'`));
    await workerHeartbeat(pgx.admin, "worker-1", "dev");
  });
  afterAll(async () => {
    await pgx.close();
  });

  const show = async (pool: pg.Pool) =>
    (
      await pool.query<{ d: string; t: string; now: string; pid: number }>(
        "select current_setting('datestyle') as d, current_setting('timezone') as t, now()::text as now, pg_backend_pid() as pid, pg_sleep(0.2)",
      )
    ).rows[0];
  const asDb = (pool: pg.Pool) => drizzle(pool, { schema }) as unknown as Db;

  it("a plain pool on this database reads times wrongly (the test is not vacuous)", async () => {
    const raw = new pg.Pool({ connectionString: url });
    try {
      expect(await show(raw)).toMatchObject({ d: "SQL, DMY", t: "Asia/Tokyo" });
      await expect(latestWorkerHeartbeat(asDb(raw))).rejects.toThrow(/unreadable row/);
    } finally {
      await raw.end();
    }
  });

  it("every connection of the worker's pool is pinned, and times are read correctly", async () => {
    const pool = createWorkerPool(url);
    try {
      // Several connections at once: each one is pinned, not only the first.
      const all = await Promise.all(Array.from({ length: 5 }, () => show(pool)));
      for (const s of all) {
        expect(s).toMatchObject({ d: "ISO, MDY", t: "UTC" });
        expect(s?.now).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?\+00$/);
      }
      expect(new Set(all.map((s) => s?.pid)).size).toBe(5);
      const hb = await latestWorkerHeartbeat(asDb(pool));
      expect(hb?.workerId).toBe("worker-1");
      expect(Math.abs(Date.now() - (hb?.seenAt.getTime() ?? 0))).toBeLessThan(60_000);
    } finally {
      await pool.end();
    }
  });

  it("a connection whose pin fails is never used: the caller's query is rejected", async () => {
    const pool = createPinnedPool({ connectionString: url }, "set TimeZone = 'No/Such_Zone'");
    try {
      await expect(pool.query("select now()")).rejects.toThrow(/No\/Such_Zone/);
      await expect(latestWorkerHeartbeat(asDb(pool))).rejects.toThrow();
      expect(pool.totalCount).toBe(0);
    } finally {
      await pool.end();
    }
  });
});
