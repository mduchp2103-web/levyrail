// REAL POSTGRES: the wired process against a migrated database (ADR-005a §6.4; independent
// review of the wiring). Without a database every /v1 request ends at the rate limit (503), so
// only this file can tell a registered route from a missing one.
import { randomUUID } from "node:crypto";
import { VerifyResponse } from "@levyrail/contracts/api";
import { createMagicLink } from "@levyrail/db";
import { sql } from "drizzle-orm";
import pg_ from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createOrg } from "../../../packages/db/test/fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import { newToken, normalizeEmail, tokenHash } from "../src/auth/identity.js";
import {
  SESSION_COOKIE,
  csrfToken,
  newSessionSecret,
  sealSession,
} from "../src/auth/session-cookie.js";
import { createAuthPool, loadApiConfig, main } from "../src/main.js";

const base = {
  LEVYRAIL_API_KEY_PEPPER: Buffer.alloc(32, 0x5a).toString("base64"),
  LEVYRAIL_SESSION_SECRET: "s".repeat(40),
  LEVYRAIL_IP_HASH_KEY: "i".repeat(40),
  LEVYRAIL_TRUSTED_PROXY_HOPS: "0",
  PORT: "0",
};

describePg("the wired API process (real Postgres)", () => {
  let pg: FreshPostgres;
  let url: string;
  // Outside development `main()` refuses a superuser login (issue #514): the cases that run as
  // production use this runtime login (member of levyrail_app only). Their assertions are unchanged.
  let runtimeUrl: string;
  const runtimeRole = `lg_mainpg_${randomUUID().slice(0, 8).replaceAll("-", "")}`;
  beforeAll(async () => {
    pg = await freshPostgres();
    const r: unknown = await pg.admin.execute(sql`select current_database() as name`);
    const u = new URL(process.env.DATABASE_URL ?? "");
    u.pathname = `/${(r as { rows: { name: string }[] }).rows[0]?.name ?? ""}`;
    url = u.toString();
    await pg.admin.execute(
      sql.raw(`create role ${runtimeRole} login password 'runtime-pw' in role levyrail_app`),
    );
    u.username = runtimeRole;
    u.password = "runtime-pw";
    runtimeUrl = u.toString();
  });
  afterAll(async () => {
    await pg.close();
    const c = new pg_.Client({ connectionString: process.env.DATABASE_URL });
    await c.connect();
    await c.query(`drop role if exists ${runtimeRole}`);
    await c.end();
  });

  const started = async (
    env: Record<string, string | undefined>,
    probe: (origin: string) => Promise<void>,
  ) => {
    const api = await main({ ...base, DATABASE_URL: url, ...env });
    try {
      await probe(`http://127.0.0.1:${String(api.port)}`);
    } finally {
      await api.close();
    }
  };
  const link = (origin: string, body: string) =>
    fetch(`${origin}/v1/auth/magic-link`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
    });

  it("production with sign-ups off: session route live and counted, magic link 503, unknown path 404", async () => {
    await started(
      { LEVYRAIL_ENV: "production", LEVYRAIL_SIGNUPS_ENABLED: "false", DATABASE_URL: runtimeUrl },
      async (origin) => {
        const session = await fetch(`${origin}/v1/session`);
        expect(session.status).toBe(401);
        expect(session.headers.get("RateLimit-Limit")).toBe("120");
        const res = await link(origin, '{"email":"ann@example.com","turnstile_token":"x"}');
        expect(res.status).toBe(503);
        expect(res.headers.get("Retry-After")).toBe("3600");
        expect((await fetch(`${origin}/v1/does-not-exist`)).status).toBe(404);
        const rows: unknown = await pg.admin.execute(
          sql`select count(*)::int as n from magic_link_tokens`,
        );
        expect((rows as { rows: { n: number }[] }).rows[0]?.n).toBe(0);
      },
    );
  });

  it("development with sign-in on: the magic-link route is registered, validates and stores through the auth pool", async () => {
    await started(
      {
        LEVYRAIL_ENV: "development",
        LEVYRAIL_APP_ORIGIN: "http://localhost:5173",
        LEVYRAIL_EMAIL_PROVIDER: "fake",
        LEVYRAIL_HUMAN_CHECK: "fake",
      },
      async (origin) => {
        const bad = await link(origin, "{}");
        expect(bad.status).toBe(400);
        expect(((await bad.json()) as { code: string }).code).toBe("validation_failed");
        expect((await fetch(`${origin}/v1/session`)).status).toBe(401);
        const ok = await link(
          origin,
          '{"email":"ann@example.com","turnstile_token":"fake-human-token"}',
        );
        expect(ok.status).toBe(202);
        // The row exists: the sign-in function ran, which only `levyrail_auth` may execute.
        const rows: unknown = await pg.admin.execute(
          sql`select count(*)::int as n from magic_link_tokens`,
        );
        expect((rows as { rows: { n: number }[] }).rows[0]?.n).toBe(1);
      },
    );
  });

  it("development with sign-in on: the verify route is registered too and answers through the auth pool", async () => {
    await started(
      {
        LEVYRAIL_ENV: "development",
        LEVYRAIL_APP_ORIGIN: "http://localhost:5173",
        LEVYRAIL_EMAIL_PROVIDER: "fake",
        LEVYRAIL_HUMAN_CHECK: "fake",
      },
      async (origin) => {
        const post = (body: string) =>
          fetch(`${origin}/v1/auth/magic-link/verify`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body,
          });
        // A body that names a tenant is refused by the route (not a 404: the route exists).
        expect((await post('{"token":"x","org_id":"o"}')).status).toBe(400);
        // A well-formed but unknown token: the sign-in function ran and found nothing.
        const unknown = await post(`{"token":"${"A".repeat(43)}"}`);
        expect(unknown.status).toBe(400);
        expect(((await unknown.json()) as { code: string }).code).toBe("invalid_token");
        expect(unknown.headers.getSetCookie()).toEqual([]);
      },
    );
  });

  it("LEVYRAIL_RL_VERIFY_IP_PER_HOUR reaches the verify route through main()", async () => {
    // The database is shared by the cases of this file and the counter is per hour: start empty.
    await pg.admin.execute(sql`delete from rate_limit_buckets where bucket like 'verify_ip:%'`);
    await started(
      {
        LEVYRAIL_ENV: "development",
        LEVYRAIL_APP_ORIGIN: "http://localhost:5173",
        LEVYRAIL_EMAIL_PROVIDER: "fake",
        LEVYRAIL_HUMAN_CHECK: "fake",
        LEVYRAIL_RL_VERIFY_IP_PER_HOUR: "1",
      },
      async (origin) => {
        const post = () =>
          fetch(`${origin}/v1/auth/magic-link/verify`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: `{"token":"${"A".repeat(43)}"}`,
          });
        expect((await post()).status).toBe(400);
        const refused = await post();
        expect(refused.status).toBe(429);
        expect(refused.headers.get("RateLimit-Limit")).toBe("1");
      },
    );
  });

  // C6 on #528 (S1): the two values of the sign-up path must come from the environment through
  // main(), not be the route's own defaults (5 accounts a day, 5 000 000 micro-USD).
  it("LEVYRAIL_FREE_BUDGET_MICROS and LEVYRAIL_SIGNUPS_PER_IP_DAY reach the new account through main()", async () => {
    await pg.admin.execute(sql`delete from rate_limit_buckets where bucket like 'signup:%'`);
    await pg.admin.execute(sql`delete from rate_limit_buckets where bucket like 'verify_ip:%'`);
    const issue = async (local: string): Promise<string> => {
      const token = newToken();
      const hash = tokenHash(token);
      const email = normalizeEmail(`${local}-${randomUUID()}@example.com`);
      if (hash === null || email === null) throw new Error("no hash");
      expect(
        await createMagicLink(pg.admin, {
          email,
          tokenHash: hash,
          ipHmac: "0".repeat(64),
          ttlSeconds: 900,
          maxLive: 3,
        }),
      ).toBe(true);
      return token;
    };
    const ann = await issue("ann");
    const bob = await issue("bob");
    await started(
      {
        LEVYRAIL_ENV: "development",
        LEVYRAIL_APP_ORIGIN: "http://localhost:5173",
        LEVYRAIL_EMAIL_PROVIDER: "fake",
        LEVYRAIL_HUMAN_CHECK: "fake",
        LEVYRAIL_FREE_BUDGET_MICROS: "2500001",
        LEVYRAIL_SIGNUPS_PER_IP_DAY: "1",
      },
      async (origin) => {
        const post = (token: string) =>
          fetch(`${origin}/v1/auth/magic-link/verify`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ token }),
          });
        const first = await post(ann);
        expect(first.status).toBe(200);
        const body = VerifyResponse.parse(await first.json());
        const r: unknown = await pg.admin.execute(
          sql`select limit_micros::bigint::text as limit_micros from budgets where org_id = ${body.org.id}`,
        );
        expect((r as { rows: { limit_micros: string }[] }).rows).toEqual([
          { limit_micros: "2500001" },
        ]);
        // One new account per client per day: the second sign-up from the same address is refused
        // with the limit of that bucket, and its token is kept.
        const second = await post(bob);
        expect(second.status).toBe(429);
        expect(second.headers.get("RateLimit-Limit")).toBe("1");
        expect(second.headers.getSetCookie()).toEqual([]);
      },
    );
  });

  it("production with sign-ups off: the verify route does not exist (404)", async () => {
    await started(
      { LEVYRAIL_ENV: "production", LEVYRAIL_SIGNUPS_ENABLED: "false", DATABASE_URL: runtimeUrl },
      async (origin) => {
        const res = await fetch(`${origin}/v1/auth/magic-link/verify`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
        });
        expect(res.status).toBe(404);
      },
    );
  });

  /** Connections of the auth pool that the server still holds on this database. */
  const authConnections = async (): Promise<number> => {
    const r: unknown = await pg.admin.execute(sql`
      select count(*)::int as n from pg_stat_activity
      where datname = current_database() and application_name = 'levyrail-api-auth'`);
    return (r as { rows: { n: number }[] }).rows[0]?.n ?? -1;
  };

  it("closing the process ends the auth pool's connections too", async () => {
    await started(
      {
        LEVYRAIL_ENV: "development",
        LEVYRAIL_APP_ORIGIN: "http://localhost:5173",
        LEVYRAIL_EMAIL_PROVIDER: "fake",
        LEVYRAIL_HUMAN_CHECK: "fake",
      },
      async (origin) => {
        const ok = await link(
          origin,
          '{"email":"cleo@example.com","turnstile_token":"fake-human-token"}',
        );
        expect(ok.status).toBe(202);
        expect(await authConnections()).toBeGreaterThan(0);
      },
    );
    // The server has let go; a backend may take a moment to leave pg_stat_activity.
    await expect.poll(authConnections, { timeout: 5_000 }).toBe(0);
  });

  it("LEVYRAIL_FREE_MAX_KEYS reaches the key routes: per org, two tenants", async () => {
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
        Cookie: `${SESSION_COOKIE}=${sealSession(base.LEVYRAIL_SESSION_SECRET, id, secret)}`,
        "X-CSRF-Token": csrfToken(base.LEVYRAIL_SESSION_SECRET, id),
        "Content-Type": "application/json",
      };
    };
    const [a, b] = [await signedIn("ann"), await signedIn("bob")];
    await started(
      {
        LEVYRAIL_ENV: "development",
        LEVYRAIL_SIGNUPS_ENABLED: "false",
        LEVYRAIL_FREE_MAX_KEYS: "1",
      },
      async (origin) => {
        const create = (headers: Record<string, string>) =>
          fetch(`${origin}/v1/api-keys`, {
            method: "POST",
            headers,
            body: '{"kind":"agent","agent_name":"writer"}',
          });
        expect((await create(a)).status).toBe(201);
        const over = await create(a);
        expect(over.status).toBe(409);
        expect(((await over.json()) as { code: string }).code).toBe("key_limit_reached");
        // Tenant B has its own count.
        expect((await create(b)).status).toBe(201);
      },
    );
  });

  it("the development auth pool runs as levyrail_auth", async () => {
    const config = loadApiConfig({ ...base, LEVYRAIL_ENV: "development", DATABASE_URL: url });
    const pool = createAuthPool(config, {
      authDatabaseUrl: null,
      appOrigin: "http://localhost:5173",
      email: { provider: "fake" },
      humanCheck: { kind: "fake" },
    });
    try {
      const r = await pool.query<{ u: string }>("select current_user::text as u");
      expect(r.rows[0]?.u).toBe("levyrail_auth");
    } finally {
      await pool.end();
    }
  });
});
