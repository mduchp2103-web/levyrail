// REAL POSTGRES: LEVYRAIL_FREE_DAILY_ACTIONS reaches GET /v1/usage in the wired process (#515,
// ADR-005 §2.10), and each org sees its own count. Two tenants, two sessions. The count is moved
// as the API does: `take_action_quota` as the runtime role inside the org's own transaction.
import { randomUUID } from "node:crypto";
import { UsageResponse } from "@levyrail/contracts/api";
import { takeActionQuota, withOrg } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createOrg } from "../../../packages/db/test/fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import { SESSION_COOKIE, newSessionSecret, sealSession } from "../src/auth/session-cookie.js";
import { main } from "../src/main.js";

const SESSION = "s".repeat(40);
const base = {
  LEVYRAIL_API_KEY_PEPPER: Buffer.alloc(32, 0x5a).toString("base64"),
  LEVYRAIL_SESSION_SECRET: SESSION,
  LEVYRAIL_IP_HASH_KEY: "i".repeat(40),
  LEVYRAIL_TRUSTED_PROXY_HOPS: "0",
  LEVYRAIL_ENV: "development",
  LEVYRAIL_SIGNUPS_ENABLED: "false",
  PORT: "0",
};

describePg("GET /v1/usage in the wired process (real Postgres)", () => {
  let pg: FreshPostgres;
  let url: string;
  beforeAll(async () => {
    pg = await freshPostgres();
    const r: unknown = await pg.admin.execute(sql`select current_database() as name`);
    const u = new URL(process.env.DATABASE_URL ?? "");
    u.pathname = `/${(r as { rows: { name: string }[] }).rows[0]?.name ?? ""}`;
    url = u.toString();
  });
  afterAll(async () => {
    await pg.close();
  });

  const signedIn = async (name: string) => {
    const org = await createOrg(pg.admin, `${name}-${randomUUID().slice(0, 8)}`, "seller");
    const [person, user, id] = [randomUUID(), randomUUID(), randomUUID()];
    const { secret, secretHash } = newSessionSecret();
    await pg.admin.execute(
      sql`insert into people (id, email) values (${person}::uuid, ${`${name}-${id.slice(0, 8)}@example.com`})`,
    );
    await pg.admin.execute(
      sql`insert into users (id, org_id, display_name, person_id) values (${user}::uuid, ${org}::uuid, ${name}, ${person}::uuid)`,
    );
    await pg.admin.execute(sql`
      insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
      select ${id}::uuid, ${org}::uuid, ${user}::uuid, ${person}::uuid, ${secretHash}, ${"0".repeat(64)},
             t.c, t.c + interval '8 hours'
      from (select clock_timestamp() as c) t`);
    return { org, cookie: `${SESSION_COOKIE}=${sealSession(SESSION, id, secret)}` };
  };

  it("the configured limit is what each org is shown, with its own used count", async () => {
    const [a, b] = [await signedIn("ann"), await signedIn("bob")];
    for (let i = 0; i < 3; i++)
      expect(await withOrg(pg.app, a.org, (tx) => takeActionQuota(tx, 7))).toBe(true);
    const api = await main({ ...base, DATABASE_URL: url, LEVYRAIL_FREE_DAILY_ACTIONS: "7" });
    try {
      const origin = `http://127.0.0.1:${String(api.port)}`;
      const usage = async (who: { cookie: string }) => {
        const res = await fetch(`${origin}/v1/usage`, { headers: { Cookie: who.cookie } });
        expect(res.status).toBe(200);
        return UsageResponse.parse(await res.json()).actions;
      };
      expect(await usage(a)).toMatchObject({ limit: 7, used: 3, remaining: 4 });
      expect(await usage(b)).toMatchObject({ limit: 7, used: 0, remaining: 7 });
    } finally {
      await api.close();
    }
  });
});
