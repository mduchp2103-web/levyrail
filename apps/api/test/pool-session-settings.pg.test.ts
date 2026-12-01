// REAL POSTGRES, issue #374: node-postgres parses a `timestamptz` correctly only from ISO text,
// and every `::text` of a time changes with `TimeZone`. A database (or role) that sets another
// `DateStyle` or `TimeZone` must not make the API return 500 or change what it reads: both
// pools pin `DateStyle=ISO, MDY` and `TimeZone=UTC` themselves. Two tenants (two orgs).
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
import { createAuthPool, createPool, loadApiConfig, main } from "../src/main.js";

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

describePg("the pools pin DateStyle and TimeZone (real Postgres, #374)", () => {
  let pg: FreshPostgres;
  let url: string;
  beforeAll(async () => {
    pg = await freshPostgres();
    const r: unknown = await pg.admin.execute(sql`select current_database() as name`);
    const name = (r as { rows: { name: string }[] }).rows[0]?.name ?? "";
    const u = new URL(process.env.DATABASE_URL ?? "");
    u.pathname = `/${name}`;
    url = u.toString();
    // What an operator's `ALTER DATABASE … SET` does: every new connection starts like this.
    await pg.admin.execute(sql.raw(`alter database ${name} set datestyle = 'SQL, DMY'`));
    await pg.admin.execute(sql.raw(`alter database ${name} set timezone = 'Asia/Tokyo'`));
  });
  afterAll(async () => {
    await pg.close();
  });

  const show = async (pool: { query: (q: string) => Promise<{ rows: unknown[] }> }) => {
    const r = await pool.query(
      "select current_setting('datestyle') as d, current_setting('timezone') as t",
    );
    return r.rows[0] as { d: string; t: string };
  };

  it("the database really starts connections with the odd settings (the test is not vacuous)", async () => {
    const config = loadApiConfig({ ...base, DATABASE_URL: url });
    const pool = createPool(config);
    try {
      expect(await show(pool)).toEqual({ d: "ISO, MDY", t: "UTC" });
    } finally {
      await pool.end();
    }
    const raw = new (await import("pg")).default.Pool({ connectionString: url });
    try {
      expect(await show(raw)).toEqual({ d: "SQL, DMY", t: "Asia/Tokyo" });
    } finally {
      await raw.end();
    }
  });

  it("the development auth pool keeps its role and pins the same settings", async () => {
    const config = loadApiConfig({ ...base, DATABASE_URL: url });
    const pool = createAuthPool(config, {
      authDatabaseUrl: null,
      appOrigin: "http://localhost:5173",
      email: { provider: "fake" },
      humanCheck: { kind: "fake" },
    });
    try {
      expect(await show(pool)).toEqual({ d: "ISO, MDY", t: "UTC" });
      const r = await pool.query<{ u: string }>("select current_user::text as u");
      expect(r.rows[0]?.u).toBe("levyrail_auth");
    } finally {
      await pool.end();
    }
  });

  it("session and key routes answer 200 on such a database, for two tenants", async () => {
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
        "Content-Type": "application/json",
      };
    };
    const [a, b] = [await signedIn("ann"), await signedIn("bob")];
    const api = await main({ ...base, DATABASE_URL: url });
    try {
      const origin = `http://127.0.0.1:${String(api.port)}`;
      for (const who of [a, b]) {
        expect((await fetch(`${origin}/v1/session`, { headers: who })).status).toBe(200);
        const made = await fetch(`${origin}/v1/api-keys`, {
          method: "POST",
          headers: who,
          body: '{"kind":"agent","agent_name":"writer"}',
        });
        expect(made.status).toBe(201);
        const body = (await made.json()) as { created_at: string };
        // The instant is the real one, in UTC text (not shifted by Tokyo, not an invalid date).
        expect(Math.abs(Date.now() - new Date(body.created_at).getTime())).toBeLessThan(60_000);
        expect(body.created_at).toMatch(/Z$/);
      }
    } finally {
      await api.close();
    }
  });
});
