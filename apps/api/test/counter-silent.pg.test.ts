// REAL POSTGRES behind a relay that can go silent (F13-21): the relay keeps every open connection and
// passes nothing on, as after a network fault without a reset. A client whose hit was on its way is
// counted again once the pool has given the silent connection up, without a restart; it never holds more
// than one place, and other clients are counted meanwhile. Two clients; no tenant rows (limits only).
import { type AddressInfo, type Server, type Socket, connect, createServer } from "node:net";
import type { Db } from "@levyrail/db";
import * as schema from "@levyrail/db";
import { drizzle } from "drizzle-orm/node-postgres";
import type pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import { createCounter } from "../src/auth/rate-limit.js";
import { createPool, loadApiConfig, silentMs } from "../src/main.js";

describePg("the limiter and a connection that goes silent (real Postgres)", () => {
  let pgx: FreshPostgres;
  let relay: Server;
  let pool: pg.Pool;
  const pairs: [Socket, Socket][] = [];
  const sockets: Socket[] = [];
  /** Every connection open now: nothing passes any more, in either direction, and none is closed. */
  const freeze = () => {
    for (const [a, b] of pairs.splice(0)) {
      a.unpipe(b);
      b.unpipe(a);
      a.on("data", () => undefined);
      b.on("data", () => undefined);
    }
  };
  const config = () => ({
    ...loadApiConfig({
      LEVYRAIL_ENV: "development",
      DATABASE_URL: url(),
      LEVYRAIL_API_KEY_PEPPER: Buffer.alloc(32, 7).toString("base64"),
    }),
    requestTimeoutMs: 300,
    killSwitchWaitMs: 500,
    poolMax: 4,
  });
  const url = () => {
    const u = new URL(process.env["DATABASE_URL"] ?? "");
    u.pathname = `/${name}`;
    u.host = `127.0.0.1:${String((relay.address() as AddressInfo).port)}`;
    return u.toString();
  };
  let name = "";

  beforeAll(async () => {
    pgx = await freshPostgres();
    name = (await pgx.adminPool.query<{ d: string }>("select current_database() as d")).rows[0]?.d ?? ""; // prettier-ignore
    const real = new URL(process.env["DATABASE_URL"] ?? "");
    relay = createServer((a) => {
      const b = connect(Number(real.port || 5432), real.hostname);
      for (const [x, y] of [
        [a, b],
        [b, a],
      ] as const) {
        x.on("error", () => undefined);
        x.on("close", () => y.destroy());
      }
      a.pipe(b);
      b.pipe(a);
      pairs.push([a, b]);
      sockets.push(a, b);
    });
    await new Promise<void>((r) => relay.listen(0, "127.0.0.1", r));
    pool = createPool(config(), () => undefined);
  });
  afterAll(async () => {
    // the sockets first: a pool waits for every connection it still has, a silent one too
    for (const x of sockets) x.destroy();
    await pool.end();
    await new Promise((r) => relay.close(r));
    await pgx.close();
  });

  it("counts the client again once the silent connection is given up, and others at once", async () => {
    const db: Db = drizzle(pool, { schema });
    const hit = createCounter(db, {
      windowSeconds: 3600,
      max: 50,
      budgetMs: 200,
      clock: () => new Date(),
    });
    const [one, two] = [`silent:${"1".repeat(64)}`, `silent:${"2".repeat(64)}`];
    expect(await hit(one)).toMatchObject({ allowed: true });
    freeze();
    const from = performance.now();
    expect(await hit(one)).toBe("late");
    // the same client again and again: refused, and never a second place in the pool
    for (let i = 0; i < 5; i += 1) expect(await hit(one)).toBe("late");
    expect(pool.totalCount).toBe(1);
    expect(await hit(two)).toMatchObject({ allowed: true });
    let got: Awaited<ReturnType<typeof hit>> = "late";
    const limit = silentMs(config()) + 1_500;
    while (typeof got === "string" && performance.now() - from < limit) got = await hit(one);
    expect(got).toMatchObject({ allowed: true });
  }, 15_000);
});
