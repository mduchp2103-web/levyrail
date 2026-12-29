// REAL POSTGRES: the per-IP limit of `POST /v1/auth/magic-link` (issue #271; ADR-005 §2.5, §7.8;
// BETA_SCOPE LEV-008: the limit holds across a restart and across replicas). The route runs as it
// does in production: tokens through the auth pool (`levyrail_auth`), the counter through the
// tenant pool (`levyrail_app`). Two client addresses and two instances. Two-tenant data: N/A —
// nothing here belongs to an org (no account exists before the link is used); the two sides that
// must not affect each other are the two client addresses.
import * as schema from "@levyrail/db";
import type { Db } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Hono } from "hono";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type FreshPostgres, describePg, freshPostgres } from "../../../../packages/db/test/pg.js";
import { FakeEmailSender } from "../../src/auth/email-sender.js";
import { fakeHumanCheck } from "../../src/auth/human-check.js";
import { registerMagicLinkRequest } from "../../src/auth/magic-link.js";
import { awaitSafeWindow } from "./window-guard.js";

const KEY = "k".repeat(32);
const IP_A = "203.0.113.7";
const IP_B = "198.51.100.9";

describePg("POST /v1/auth/magic-link per-IP limit on real Postgres", () => {
  let pgx: FreshPostgres;
  let authPool: pg.Pool;
  let auth: Db;
  const mail = new FakeEmailSender();
  const checked: string[] = [];

  beforeAll(async () => {
    pgx = await freshPostgres();
    authPool = new pg.Pool({ ...pgx.adminPool.options, max: 5 });
    // Idle clients are terminated when the test database is dropped; that is expected.
    authPool.on("error", () => undefined);
    authPool.on("connect", (client) => {
      void client.query("set role levyrail_auth");
    });
    auth = drizzle(authPool, { schema });
    // The window of `rate_limit_hit` is the clock hour of the database (floor(epoch / 3600)): a
    // run that crossed the hour would see the counts start again. Close to the hour, wait it out.
    const r: unknown = await pgx.admin.execute(
      sql`select (3600 - (extract(epoch from clock_timestamp())::bigint % 3600))::int as left`,
    );
    const left = (r as { rows: { left: number }[] }).rows[0]?.left ?? 0;
    if (left <= 15) await new Promise((done) => setTimeout(done, (left + 1) * 1000));
  }, 60_000);
  afterAll(async () => {
    await authPool.end();
    await pgx.close();
  });

  /** A new instance: its own in-memory counter state, the same database (a restart, a replica). */
  const instance = (ip: string, perHour: number): Hono => {
    const app = new Hono();
    const human = fakeHumanCheck();
    registerMagicLinkRequest(app, {
      authDb: auth,
      limitDb: pgx.app,
      magicLinkIpPerHour: perHour,
      humanCheck: { verify: (t, i) => (checked.push(t), human.verify(t, i)) },
      emailSender: mail,
      ipHashKey: KEY,
      appOrigin: "https://app.example.com",
      socketAddress: () => ip,
    });
    return app;
  };
  const post = async (app: Hono, email: string, token = "fake-human-token"): Promise<Response> =>
    await app.request("/v1/auth/magic-link", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, turnstile_token: token }),
    });
  const tokensFor = async (like: string): Promise<number> => {
    const r: unknown = await pgx.admin.execute(
      sql`select count(*)::int as n from magic_link_tokens where email like ${like}`,
    );
    return (r as { rows: { n: number }[] }).rows[0]?.n ?? -1;
  };

  it("the third request of one address is 429 before the human check; another address is untouched", async () => {
    const a = instance(IP_A, 2);
    await awaitSafeWindow();
    expect((await post(a, "p1@one.example")).status).toBe(202);
    expect((await post(a, "p2@one.example")).status).toBe(202);
    const before = checked.length;
    const refused = await post(a, "p3@one.example");
    expect(refused.status).toBe(429);
    expect(((await refused.json()) as { code: string }).code).toBe("rate_limited");
    const retry = Number(refused.headers.get("Retry-After"));
    expect(retry).toBeGreaterThanOrEqual(1);
    expect(retry).toBeLessThanOrEqual(3600);
    expect(checked.length).toBe(before); // refused before the human check ran
    expect((await post(instance(IP_B, 2), "q1@two.example")).status).toBe(202);
    await expect.poll(() => tokensFor("%@one.example")).toBe(2);
    expect(await tokensFor("p3@one.example")).toBe(0);
    await expect.poll(() => tokensFor("%@two.example")).toBe(1);
  });

  it("the count is in the database: a restarted instance and a second replica still refuse", async () => {
    // Its own addresses, so the case stands alone. Every request is a new instance: nothing of
    // an earlier one (its remembered refusals, its queue) lives in the next.
    const [first, second] = ["192.0.2.10", "192.0.2.20"];
    await awaitSafeWindow();
    expect((await post(instance(first, 2), "r0@five.example")).status).toBe(202);
    expect((await post(instance(first, 2), "r1@five.example")).status).toBe(202);
    expect((await post(instance(second, 2), "t0@five.example")).status).toBe(202);
    expect((await post(instance(first, 2), "r2@five.example")).status).toBe(429);
    expect((await post(instance(first, 2), "r3@five.example")).status).toBe(429);
    await expect.poll(() => tokensFor("r%@five.example")).toBe(2);
    expect(await tokensFor("r2@five.example")).toBe(0);
    expect(await tokensFor("r3@five.example")).toBe(0);
    // The other address still has one request left of its two, on any instance; then none.
    expect((await post(instance(second, 2), "t1@five.example")).status).toBe(202);
    expect((await post(instance(second, 2), "t2@five.example")).status).toBe(429);
  });

  it("requests that fail the human check are counted too", async () => {
    const ip = "192.0.2.44";
    await awaitSafeWindow();
    for (let i = 0; i < 2; i++)
      expect((await post(instance(ip, 2), "s@three.example", "wrong")).status).toBe(400);
    expect((await post(instance(ip, 2), "s@three.example")).status).toBe(429);
    expect(await tokensFor("s@three.example")).toBe(0);
  });

  it("twelve concurrent requests of one address over two replicas: exactly the limit pass", async () => {
    const ip = "192.0.2.77";
    const replicas = [instance(ip, 5), instance(ip, 5)];
    await awaitSafeWindow();
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        post(replicas[i % 2] ?? instance(ip, 5), `c${String(i)}@four.example`),
      ),
    );
    const statuses = results.map((r) => r.status);
    expect(statuses.filter((s) => s === 202)).toHaveLength(5);
    expect(statuses.filter((s) => s === 429)).toHaveLength(7);
    await expect.poll(() => tokensFor("%@four.example")).toBe(5);
  });
});
