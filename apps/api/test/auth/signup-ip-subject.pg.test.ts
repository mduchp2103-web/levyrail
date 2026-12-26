// REAL POSTGRES, F14-3 (ADR-005 §7: one client is one IPv4 address or one IPv6 /64): the daily sign-up
// limit counts the /64, not the full address, and the session stores the same subject hash. Two accounts
// from two different /64 networks never meet; a second address of the first network is refused.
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
import { ipSubjectHash } from "../../src/auth/rate-limit.js";
import { awaitSafeWindow } from "./window-guard.js";

const SECRET = "s".repeat(40);
const KEY = "k".repeat(32);

describePg("the sign-up limit counts the /64 (F14-3, real Postgres)", () => {
  let pgx: FreshPostgres;
  let authPool: pg.Pool;
  let auth: Db;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    authPool = new pg.Pool({ ...pgx.adminPool.options, max: 10 });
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

  const build = (ip: string) => {
    const app = new Hono();
    registerMagicLinkVerify(app, {
      authDb: auth,
      db: pgx.app,
      sessionSecret: SECRET,
      ipHashKey: KEY,
      signupsPerIpDay: 1,
      freeBudgetMicros: 5_000_000n,
      socketAddress: () => ip,
      logger: { error: () => undefined },
    });
    return app;
  };
  const issue = async (): Promise<string> => {
    const token = newToken();
    const hash = tokenHash(token);
    if (hash === null) throw new Error("no hash");
    const ok = await createMagicLink(auth, {
      email: `p64-${String(++n)}@example.com`,
      tokenHash: hash,
      ipHmac: keyedHash(KEY, "ip", "198.51.100.1"),
      ttlSeconds: 900,
      maxLive: 3,
    });
    expect(ok).toBe(true);
    return token;
  };
  const verify = async (ip: string, token: string) =>
    await build(ip).request("/v1/auth/magic-link/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token }),
    });
  const stored = async () => {
    const r: unknown = await pgx.admin.execute(
      sql`select ip_hmac from sessions order by created_at`,
    );
    return (r as { rows: { ip_hmac: string }[] }).rows.map((x) => x.ip_hmac);
  };

  it("addresses of one /64 are one client: the second sign-up is 429 and the session stores the subject; another /64 is not", async () => {
    await awaitSafeWindow();
    const first = "2001:db8:aaaa:1::1";
    expect((await verify(first, await issue())).status).toBe(200);
    const kept = await issue();
    for (const same of [
      "2001:db8:aaaa:1::2",
      "2001:db8:aaaa:1:ffff::7",
      "2001:db8:aaaa:1:0:0:0:99",
    ])
      expect((await verify(same, kept)).status).toBe(429);
    // The token was kept by the refusals; a different network (the second tenant) signs up with it.
    const other = "2001:db8:bbbb:1::1";
    expect((await verify(other, kept)).status).toBe(200);
    // The IPv4 control: one address, the second sign-up refused, a neighbouring address allowed.
    expect((await verify("203.0.113.50", await issue())).status).toBe(200);
    expect((await verify("203.0.113.50", await issue())).status).toBe(429);
    expect((await verify("203.0.113.51", await issue())).status).toBe(200);
    // The session stores the hash of the subject: one value for the whole /64.
    expect(await stored()).toEqual(
      expect.arrayContaining([
        ipSubjectHash(KEY, "2001:db8:aaaa:1::1"),
        ipSubjectHash(KEY, "2001:db8:bbbb:1::1"),
        ipSubjectHash(KEY, "203.0.113.50"),
      ]),
    );
    // The /64's value does not depend on which address of it was used.
    expect(ipSubjectHash(KEY, "2001:db8:aaaa:1::1")).toBe(
      ipSubjectHash(KEY, "2001:db8:aaaa:1:ffff::7"),
    );
    expect(ipSubjectHash(KEY, "2001:db8:aaaa:1::1")).not.toBe(
      keyedHash(KEY, "ip", "2001:db8:aaaa:1::1"),
    );
  });
});
