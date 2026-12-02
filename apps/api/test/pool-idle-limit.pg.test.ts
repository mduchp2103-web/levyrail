// REAL POSTGRES, issue #458: what a connection of each API pool really runs with. The runtime
// login roles carry `idle_in_transaction_session_timeout = 15s` (issue #435), and a value sent at
// connect time replaces a role default: the pools must not raise it. Shown on a role that has the
// default, at the default request budget (was 20 s) and at the largest one (was 120 s), and a
// transaction left idle is really ended. Two-tenant data: N/A (settings of a session, no row).
import { randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import { createAuthPool, createPool, loadApiConfig } from "../src/main.js";

const PASSWORD = "idle-limit-test-password";

describePg(
  "the API pools keep the runtime role's idle-in-transaction limit (real Postgres, #458)",
  () => {
    let db: FreshPostgres;
    let dbName: string;
    const role = `levyrail_idle_${randomBytes(4).toString("hex")}`;
    const pools: pg.Pool[] = [];

    const config = (budget?: string) => {
      const u = new URL(process.env.DATABASE_URL ?? "");
      u.pathname = `/${dbName}`;
      u.username = role;
      u.password = PASSWORD;
      return loadApiConfig({
        LEVYRAIL_ENV: "development",
        DATABASE_URL: u.toString(),
        LEVYRAIL_API_KEY_PEPPER: Buffer.alloc(32, 0x5a).toString("base64"),
        ...(budget === undefined ? {} : { LEVYRAIL_REQUEST_TIMEOUT_MS: budget }),
      });
    };
    const both = (budget?: string): pg.Pool[] => {
      const c = config(budget);
      const made = [
        createPool(c),
        // its own URL, as outside development: no `options`, the login's own defaults apply
        createAuthPool(c, {
          authDatabaseUrl: c.databaseUrl,
          appOrigin: "https://app.example.com",
          email: { provider: "fake" },
          humanCheck: { kind: "fake" },
        }),
      ];
      pools.push(...made);
      return made;
    };
    const show = async (pool: pg.Pool): Promise<string> => {
      const r = await pool.query<{ v: string }>(
        "select current_setting('idle_in_transaction_session_timeout') as v",
      );
      return r.rows[0]?.v ?? "";
    };

    beforeAll(async () => {
      db = await freshPostgres();
      const r: unknown = await db.admin.execute(sql`select current_database() as name`);
      dbName = (r as { rows: { name: string }[] }).rows[0]?.name ?? "";
      // The runtime login as the release job makes it (apps/migrate RUNTIME_LIMITS).
      await db.admin.execute(
        sql.raw(`create role ${role} login password '${PASSWORD}' in role levyrail_app`),
      );
      await db.admin.execute(
        sql.raw(`alter role ${role} set idle_in_transaction_session_timeout = '15s'`),
      );
    });
    afterAll(async () => {
      await Promise.all(pools.map((p) => p.end().catch(() => undefined)));
      await db.close();
      // Roles are cluster-wide: dropped after the test database.
      const admin = new pg.Client({ connectionString: process.env.DATABASE_URL });
      await admin.connect();
      await admin.query(`drop role if exists ${role}`);
      await admin.end();
    });

    it("at the default budget a session of either pool has 15 s, not 20 s", async () => {
      for (const pool of both()) expect(await show(pool)).toBe("15s");
    });

    it("at the largest budget it is still 15 s, not 120 s", async () => {
      for (const pool of both("60000")) expect(await show(pool)).toBe("15s");
    });

    // C6's review of #617 (adversarial cases 1 and 2): `options` in the URL, or PGOPTIONS, asks for
    // a longer limit; PostgreSQL applies the start-up parameter the pool sends after `options`, so
    // the pool's value stays in force. Locked here because `urlSetsPoolLimit` does not refuse it.
    it("an `options=-c idle_in_transaction_session_timeout=…` in the URL does not raise it", async () => {
      const c = config();
      const u = new URL(c.databaseUrl);
      u.searchParams.set("options", "-c idle_in_transaction_session_timeout=120000");
      const pool = createPool({ ...c, databaseUrl: u.toString() });
      pools.push(pool);
      expect(await show(pool)).toBe("15s");
    });

    it("PGOPTIONS in the environment does not raise it either", async () => {
      const before = process.env.PGOPTIONS;
      process.env.PGOPTIONS = "-c idle_in_transaction_session_timeout=120000";
      try {
        const pool = createPool(config());
        pools.push(pool);
        expect(await show(pool)).toBe("15s");
      } finally {
        if (before === undefined) delete process.env.PGOPTIONS;
        else process.env.PGOPTIONS = before;
      }
    });

    it("a short budget keeps its shorter limit, and a transaction left idle past it is ended by the database", async () => {
      const [pool] = both("1000");
      if (pool === undefined) throw new Error("no pool");
      expect(await show(pool)).toBe("2s");
      const client = await pool.connect();
      let ended: unknown = null;
      client.on("error", (e) => {
        ended = e;
      });
      try {
        await client.query("begin");
        await client.query("select 1");
        await new Promise((resolve) => setTimeout(resolve, 3_000));
        // PostgreSQL closed the session (25P03): the next statement cannot run in it.
        await expect(client.query("select 1")).rejects.toThrow();
        expect(ended).not.toBeNull();
      } finally {
        client.release(true);
      }
    });
  },
);
