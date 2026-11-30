// REAL POSTGRES: the wired process against a migrated database (ADR-005a §6.4; independent
// review of the wiring). Without a database every /v1 request ends at the rate limit (503), so
// only this file can tell a registered route from a missing one.
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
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
      { LEVYRAIL_ENV: "production", LEVYRAIL_SIGNUPS_ENABLED: "false" },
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
