// REAL POSTGRES: the verify route with the sign-in on the auth pool (`levyrail_auth`) and every
// other statement on the tenant pool (`levyrail_app`, row-level security applies). ADR-005 §5.1–§5.2,
// ADR-005a §6. Two accounts; truly concurrent verifies; the sign-up throttle through node-postgres
// errors; and a configuration with the two pools swapped, which must not work.
import * as schema from "@levyrail/db";
import { type Db, createMagicLink } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Hono } from "hono";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type FreshPostgres, describePg, freshPostgres } from "../../../../packages/db/test/pg.js";
import { keyedHash, newToken, tokenHash } from "../../src/auth/identity.js";
import { registerMagicLinkVerify } from "../../src/auth/magic-link-verify.js";
import { registerSessionRoutes } from "../../src/auth/session.js";
import { awaitSafeWindow } from "./window-guard.js";

const SECRET = "s".repeat(40);
const KEY = "k".repeat(32);

describePg("POST /v1/auth/magic-link/verify on real Postgres", () => {
  let pgx: FreshPostgres;
  let authPool: pg.Pool;
  let auth: Db;
  const logged: string[] = [];

  beforeAll(async () => {
    pgx = await freshPostgres();
    // Every connection of the auth pool is a member of levyrail_auth only (ADR-005a).
    authPool = new pg.Pool({ ...pgx.adminPool.options, max: 20 });
    // Idle clients are terminated when the test database is dropped; that is expected.
    authPool.on("error", () => undefined);
    authPool.on("connect", (client) => {
      void client.query("set role levyrail_auth");
    });
    auth = drizzle(authPool, { schema });
  });
  afterAll(async () => {
    await authPool.end();
    await pgx.close();
  });

  const build = (over: { authDb?: Db; signupsPerIpDay?: number; ip?: string } = {}) => {
    const app = new Hono();
    registerMagicLinkVerify(app, {
      authDb: over.authDb ?? auth,
      db: pgx.app,
      sessionSecret: SECRET,
      ipHashKey: KEY,
      signupsPerIpDay: over.signupsPerIpDay ?? 50,
      freeBudgetMicros: 5_000_000n,
      socketAddress: () => over.ip ?? "203.0.113.7",
      logger: { error: (m) => logged.push(m) },
    });
    registerSessionRoutes(app, { db: pgx.app, sessionSecret: SECRET });
    return app;
  };
  let n = 0;
  const issue = async (name: string): Promise<{ token: string; email: string }> => {
    const token = newToken();
    const hash = tokenHash(token);
    const email = `${name}${String(++n)}@example.com`;
    if (hash === null) throw new Error("no hash");
    const ok = await createMagicLink(auth, {
      email,
      tokenHash: hash,
      ipHmac: keyedHash(KEY, "ip", "198.51.100.1"),
      ttlSeconds: 900,
      maxLive: 3,
    });
    expect(ok).toBe(true);
    return { token, email };
  };
  const verify = async (a: Hono, token: string): Promise<Response> =>
    await a.request("/v1/auth/magic-link/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token }),
    });
  const sessions = async (): Promise<number> => {
    const r: unknown = await pgx.admin.execute(sql`select count(*)::int as n from sessions`);
    return (r as { rows: { n: number }[] }).rows[0]?.n ?? -1;
  };
  const cookies = (res: Response): string =>
    res.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");

  it("two accounts: each session sees its own address and org, never the other's (RLS applies)", async () => {
    const app = build();
    const ann = await issue("ann");
    const bob = await issue("bob");
    const a = await verify(app, ann.token);
    const b = await verify(app, bob.token);
    expect([a.status, b.status]).toEqual([200, 200]);
    const bBody = (await b.clone().json()) as { org: { id: string } };
    const me = await app.request("/v1/session", { headers: { Cookie: cookies(a) } });
    const text = await me.text();
    expect(me.status).toBe(200);
    expect(text).toContain(ann.email);
    expect(text).not.toContain(bob.email);
    expect(text).not.toContain(bBody.org.id);
  });

  it("eight truly concurrent verifies of one token: exactly one 200, one session, the rest 400", async () => {
    const app = build();
    const { token } = await issue("race");
    const before = await sessions();
    const results = await Promise.all(Array.from({ length: 8 }, () => verify(app, token)));
    expect(results.map((r) => r.status).sort()).toEqual([200, 400, 400, 400, 400, 400, 400, 400]);
    expect(await sessions()).toBe(before + 1);
    const cookied = results.filter((r) => r.headers.getSetCookie().length > 0);
    expect(cookied).toHaveLength(1);
  });

  it("the per-IP sign-up limit comes through node-postgres as 429 and keeps the token", async () => {
    // A distinct address of its own, so the daily counter of the other tests is not shared.
    const app = build({ signupsPerIpDay: 1, ip: "203.0.113.200" });
    await awaitSafeWindow();
    expect((await verify(app, (await issue("one")).token)).status).toBe(200);
    const second = await issue("two");
    const refused = await verify(app, second.token);
    expect(refused.status).toBe(429);
    expect(refused.headers.getSetCookie()).toEqual([]);
    expect((await verify(build({ ip: "203.0.113.201" }), second.token)).status).toBe(200);
  });

  it("with the two pools swapped (sign-in on the tenant role) nothing signs in: 503, no cookie", async () => {
    const swapped = build({ authDb: pgx.app });
    const { token } = await issue("swap");
    const before = await sessions();
    const res = await verify(swapped, token);
    expect(res.status).toBe(503);
    expect(res.headers.getSetCookie()).toEqual([]);
    expect(await sessions()).toBe(before);
    expect((await verify(build(), token)).status).toBe(200);
  });
});
