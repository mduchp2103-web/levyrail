// REAL POSTGRES: a connection that ends while it is checked out gives its place in the pool back, at
// whatever statement it ended. drizzle sends `begin` before the block that releases the client, so a
// connection lost there stayed counted for ever, and a pool that had lost all of them served nobody on
// a healthy database. Two tenants share the pool, as in production.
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

describePg("a pool of Levyrail, when a connection ends under a transaction (real Postgres)", () => {
  let pgx: FreshPostgres;
  let orgs: string[];
  let pool: pg.Pool;
  let close: () => void;
  /** Ends every connection of the pool. */
  let drop: () => void;
  /** The connection that sends this text is ended before the server sees it, `times` times. */
  let cut: { text: string; times: number };

  beforeAll(async () => {
    pgx = await freshPostgres();
    orgs = [await createOrg(pgx.admin, "A"), await createOrg(pgx.admin, "B")];
  });
  afterAll(async () => {
    await pgx.close();
  });
  beforeEach(async () => {
    cut = { text: "", times: 0 };
    const target = new URL(pgx.adminPool.options.connectionString ?? "");
    const open = new Set<Socket>();
    const server = createServer((down) => {
      const up = connect(Number(target.port || 5432), target.hostname);
      for (const s of [down, up]) {
        open.add(s);
        s.on("error", () => undefined);
      }
      down.on("data", (b) => {
        if (cut.times > 0 && b.includes(cut.text)) {
          cut.times--;
          down.destroy();
        } else up.write(b);
      });
      up.on("data", (b) => down.write(b));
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
      connectionTimeoutMillis: 1_000,
    });
    // As the API and the worker do: an ended connection emits `error`, idle or not.
    pool.on("error", () => undefined);
    pool.on("connect", (c) => c.on("error", () => undefined));
    drop = () => {
      for (const s of open) s.destroy();
      open.clear();
    };
    close = () => {
      server.close();
      drop();
    };
  });
  afterEach(() => {
    close();
  });

  const read = (org: string) =>
    withOrg(drizzle(pool, { schema }), org, async (tx) => {
      const r = await tx.execute<{ org: string }>(
        sql`select current_setting('app.org_id') as org, 'the read' as what`,
      );
      return (r as { rows: { org: string }[] }).rows[0]?.org;
    });
  const counts = () => ({
    held: pool.totalCount - pool.idleCount,
    waiting: pool.waitingCount,
  });

  it.each(["begin", "app.org_id', $1", "the read", "commit"])(
    "lost at `%s`, more often than the pool is large: the error is said and no place is lost",
    async (text) => {
      expect(await Promise.all(orgs.map(read))).toEqual(orgs);
      for (let i = 0; i <= MAX; i++) {
        cut = { text, times: 1 };
        await expect(read(orgs[i % 2] ?? "")).rejects.toThrow(/^Failed query/);
        expect(cut.times).toBe(0);
      }
      expect(await Promise.all([...orgs, ...orgs].map(read))).toEqual([...orgs, ...orgs]);
      expect(counts()).toEqual({ held: 0, waiting: 0 });
      await pool.end(); // and nothing is left that the end of the process would wait for
    },
  );

  it("both lost at once while others wait: the waiting ones are served", async () => {
    cut = { text: "begin", times: MAX };
    const all = await Promise.allSettled([...orgs, ...orgs].map(read));
    expect(all.map((r) => r.status).sort()).toEqual([
      "fulfilled",
      "fulfilled",
      "rejected",
      "rejected",
    ]);
    expect(counts()).toEqual({ held: 0, waiting: 0 });
  });

  it("a client given back and lost while idle takes no place either, and a double release is still a fault", async () => {
    const c = await pool.connect();
    c.release();
    expect(() => {
      c.release();
    }).toThrow(/already been released/);
    const gone = new Promise((r) => c.once("end", r));
    drop();
    await gone;
    expect(await Promise.all(orgs.map(read))).toEqual(orgs);
    expect(counts()).toEqual({ held: 0, waiting: 0 });
  });

  it("whoever holds the client may still release it, once or twice: nothing is thrown", async () => {
    const c = await pool.connect();
    const gone = new Promise((r) => c.once("end", r));
    drop();
    await gone;
    await new Promise((r) => setImmediate(r));
    expect(pool.totalCount).toBe(0);
    c.release();
    c.release(true);
    expect(await Promise.all(orgs.map(read))).toEqual(orgs);
    expect(counts()).toEqual({ held: 0, waiting: 0 });
  });
});
