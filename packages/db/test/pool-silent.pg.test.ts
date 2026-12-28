// REAL POSTGRES (F13-21): a path that goes silent under a connection in use, with no close, must not hold the
// query and its place in the pool for ever. A relay in front of the database stops passing bytes without
// closing anything, as a path that drops packets does. Two tenants share the pool, as in production.
import { type AddressInfo, type Socket, connect, createServer } from "node:net";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import * as schema from "../src/index.js";
import { createPinnedPool, withOrg } from "../src/index.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "./pg.js";

const MAX = 2;
const SILENT_MS = 600;

describePg("a pool of Levyrail, when a path goes silent (real Postgres)", () => {
  let pgx: FreshPostgres;
  let orgs: string[];
  let pool: pg.Pool;
  let close: () => Promise<void>;
  /** The connection that sends this text carries nothing any more, for the next `times` connections. */
  let mute: { text: string; times: number };

  beforeAll(async () => {
    pgx = await freshPostgres();
    orgs = [await createOrg(pgx.admin, "A"), await createOrg(pgx.admin, "B")];
  });
  afterAll(async () => {
    await pgx.close();
  });
  beforeEach(async () => {
    mute = { text: "", times: 0 };
    const target = new URL(pgx.adminPool.options.connectionString ?? "");
    const open = new Set<Socket>();
    const server = createServer((down) => {
      const up = connect(Number(target.port || 5432), target.hostname);
      let silent = false;
      for (const s of [down, up]) {
        open.add(s);
        s.on("error", () => undefined);
      }
      down.on("data", (b) => {
        if (!silent && mute.times > 0 && b.includes(mute.text)) {
          mute.times--;
          silent = true;
        }
        if (!silent) up.write(b);
      });
      up.on("data", (b) => {
        if (!silent) down.write(b);
      });
      down.on("close", () => up.destroy());
      up.on("close", () => down.destroy());
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const url = new URL(target);
    url.hostname = "127.0.0.1";
    url.port = String((server.address() as AddressInfo).port);
    pool = createPinnedPool({
      connectionString: url.toString(),
      max: MAX,
      connectionTimeoutMillis: 2_000,
      silentMs: SILENT_MS,
    });
    pool.on("error", () => undefined);
    pool.on("connect", (c) => c.on("error", () => undefined));
    close = async () => {
      for (const s of open) s.destroy();
      await new Promise((r) => server.close(r));
    };
  });
  afterEach(async () => {
    await close();
    await pool.end();
  });

  /** Each tenant's own setting, as `withOrg` puts it, read back in its transaction. */
  const read = (org: string) =>
    withOrg(drizzle(pool, { schema }), org, async (tx) => {
      const r = await tx.execute(sql`select current_setting('app.org_id') as org -- the read`);
      return (r as { rows: { org: string }[] }).rows[0]?.org;
    });
  const both = async () => {
    expect(await Promise.all(orgs.map(read))).toEqual(orgs);
  };

  it.each([
    ["at begin", "begin"],
    ["inside the transaction", "the read"],
    ["at commit", "commit"],
  ])(
    "%s: the call ends, and every place serves both tenants again",
    async (_name, text) => {
      await both();
      for (let round = 0; round < MAX; round++) {
        mute = { text, times: MAX };
        const ended = await Promise.allSettled(orgs.map(read));
        expect(ended.map((r) => r.status)).toEqual(["rejected", "rejected"]);
        mute.times = 0;
      }
      await both();
      expect([pool.waitingCount, pool.totalCount - pool.idleCount]).toEqual([0, 0]);
    },
    20_000,
  );

  it("the connections that waited beside a lost one are gone by then: a path costs one wait, not one each", async () => {
    pool.options.idleTimeoutMillis = SILENT_MS / 2; // in production 10 s, under every silence limit
    await both();
    expect(pool.totalCount).toBe(MAX);
    mute = { text: "begin", times: MAX };
    const from = performance.now();
    await expect(read(orgs[0] ?? "")).rejects.toThrow();
    expect(performance.now() - from).toBeLessThan(1.8 * SILENT_MS);
    // The one that was never used is gone; the lost one gives its place back as its socket closes.
    expect(pool.idleCount).toBe(0);
    await expect.poll(() => pool.totalCount).toBe(0);
  });

  it("right after the login, before the pool hands it out", async () => {
    mute = { text: "set DateStyle", times: 1 };
    await expect(read(orgs[0] ?? "")).rejects.toThrow();
    await both();
  });

  it("a connection that waits in the pool may be silent, and is the same one afterwards", async () => {
    const pid = async () =>
      (await pool.query<{ p: number }>("select pg_backend_pid() p")).rows[0]?.p;
    const first = await pid();
    await new Promise((r) => setTimeout(r, 2 * SILENT_MS));
    expect(await pid()).toBe(first);
  });

  it("the limit counts silence, not the length of a transaction", async () => {
    await withOrg(drizzle(pool, { schema }), orgs[0] ?? "", async (tx) => {
      for (let i = 0; i < 4; i++) await tx.execute(sql`select pg_sleep(${SILENT_MS / 2_000})`);
    });
  });
});
