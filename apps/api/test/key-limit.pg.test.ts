// REAL POSTGRES, ADR-005 §2.5: `LEVYRAIL_RL_KEY_PER_MIN` reaches the action routes in the wired
// process. A session is counted in its own bucket, after authentication: one person's limit never
// spends another's (two tenants).
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createOrg } from "../../../packages/db/test/fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import {
  SESSION_COOKIE,
  csrfToken,
  newSessionSecret,
  sealSession,
} from "../src/auth/session-cookie.js";
import { main } from "../src/main.js";
import { awaitSafeWindow } from "./auth/window-guard.js";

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

describePg("the per-credential limit in the wired process (real Postgres)", () => {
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
    return {
      Cookie: `${SESSION_COOKIE}=${sealSession(SESSION, id, secret)}`,
      "X-CSRF-Token": csrfToken(SESSION, id),
    };
  };

  it("a session is limited by LEVYRAIL_RL_KEY_PER_MIN, each session in its own bucket", async () => {
    const [a, b] = [await signedIn("ann"), await signedIn("bob")];
    const api = await main({ ...base, DATABASE_URL: url, LEVYRAIL_RL_KEY_PER_MIN: "2" });
    try {
      const origin = `http://127.0.0.1:${String(api.port)}`;
      const read = (who: Record<string, string>) =>
        fetch(`${origin}/v1/actions/${randomUUID()}`, { headers: who });
      await awaitSafeWindow();
      const first = await read(a);
      expect(first.status).toBe(404);
      expect(first.headers.get("RateLimit-Limit")).toBe("2");
      expect((await read(a)).status).toBe(404);
      const over = await read(a);
      expect(over.status).toBe(429);
      expect(over.headers.get("Retry-After")).not.toBeNull();
      // The other tenant's session has its own count.
      expect((await read(b)).status).toBe(404);
    } finally {
      await api.close();
    }
  });
});
