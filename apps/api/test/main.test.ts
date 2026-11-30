// The API's real entry point (issue #176, spec LEV-005 §1.4): configuration only from the
// environment, refused before anything is opened, and no secret in what it prints.
import pg from "pg";
import { describe, expect, it } from "vitest";
import {
  ApiConfigError,
  createAuthPool,
  createPool,
  loadApiConfig,
  main,
  startupDiagnostic,
} from "../src/main.js";
import { AuthConfigError, loadAuthConfig } from "../src/auth/config.js";
import { RuntimeEnvError, checkRuntimeEnv } from "@levyrail/contracts";

// 32 random bytes, base64 (spec LEV-005 §1.4); a fixed value here.
const PEPPER = Buffer.alloc(32, 0x5a).toString("base64");
const URL_ = "postgres://runtime:pw-canary-77@127.0.0.1:1/none";
const good = { LEVYRAIL_ENV: "production", DATABASE_URL: URL_, LEVYRAIL_API_KEY_PEPPER: PEPPER };
/**
 * What a deployed API needs since the session and rate-limit code is wired (ADR-005 §2.13).
 * No e-mail provider exists yet, so a deployed API runs with sign-ups off (deploy-spec §9).
 */
const DEPLOYED = {
  LEVYRAIL_SESSION_SECRET: "session-canary-".padEnd(40, "s"),
  LEVYRAIL_IP_HASH_KEY: "iphash-canary-".padEnd(40, "i"),
  LEVYRAIL_TRUSTED_PROXY_HOPS: "1",
  LEVYRAIL_SIGNUPS_ENABLED: "false",
};
const AUTH_URL = "postgres://auth:pw-canary-88@127.0.0.1:1/none";
/** Development with sign-in on: the only place the fake sender and the fake check may run. */
const DEV = {
  ...good,
  LEVYRAIL_ENV: "development",
  LEVYRAIL_SESSION_SECRET: DEPLOYED.LEVYRAIL_SESSION_SECRET,
  LEVYRAIL_IP_HASH_KEY: DEPLOYED.LEVYRAIL_IP_HASH_KEY,
  LEVYRAIL_APP_ORIGIN: "http://localhost:5173",
  LEVYRAIL_EMAIL_PROVIDER: "fake",
  LEVYRAIL_HUMAN_CHECK: "turnstile",
  LEVYRAIL_TURNSTILE_SECRET: "turnstile-canary-".padEnd(40, "t"),
};

describe("API configuration", () => {
  it("reads defaults and bounds", () => {
    expect(loadApiConfig(good)).toMatchObject({ port: 8080, poolMax: 10, costCurrency: "USD" });
    expect(loadApiConfig({ ...good, PORT: "9000", LEVYRAIL_DB_POOL_MAX: "5" })).toMatchObject({
      port: 9000,
      poolMax: 5,
    });
  });

  it("refuses a missing or weak setting, naming the variable and never its value", () => {
    const bad: [Record<string, string | undefined>, string][] = [
      [{ ...good, DATABASE_URL: undefined }, "DATABASE_URL"],
      [{ ...good, DATABASE_URL: "" }, "DATABASE_URL"],
      [{ ...good, LEVYRAIL_API_KEY_PEPPER: undefined }, "LEVYRAIL_API_KEY_PEPPER"],
      [{ ...good, LEVYRAIL_API_KEY_PEPPER: "short-canary" }, "LEVYRAIL_API_KEY_PEPPER"],
      // Long enough as text, but not 32 bytes of base64 (independent review).
      [{ ...good, LEVYRAIL_API_KEY_PEPPER: " ".repeat(40) }, "LEVYRAIL_API_KEY_PEPPER"],
      [{ ...good, LEVYRAIL_API_KEY_PEPPER: "canary-".repeat(6) }, "LEVYRAIL_API_KEY_PEPPER"],
      [
        { ...good, LEVYRAIL_API_KEY_PEPPER: Buffer.alloc(24, 1).toString("base64") },
        "LEVYRAIL_API_KEY_PEPPER",
      ],
      [{ ...good, PORT: "70000" }, "PORT"],
      [{ ...good, PORT: "80a" }, "PORT"],
      [{ ...good, LEVYRAIL_DB_POOL_MAX: "0" }, "LEVYRAIL_DB_POOL_MAX"],
      [{ ...good, LEVYRAIL_DB_POOL_MAX: "1000" }, "LEVYRAIL_DB_POOL_MAX"],
      [{ ...good, LEVYRAIL_COST_CURRENCY: "usd" }, "LEVYRAIL_COST_CURRENCY"],
    ];
    for (const [env, name] of bad) {
      let thrown: unknown;
      try {
        loadApiConfig(env);
      } catch (e) {
        thrown = e;
      }
      expect(thrown).toBeInstanceOf(ApiConfigError);
      const text = startupDiagnostic(thrown);
      expect(text).toContain(name);
      expect(text).not.toMatch(/canary/);
    }
  });

  it("the development-variable check runs before any other setting is read", () => {
    expect(() => loadApiConfig({ LEVYRAIL_ENV: "production", ANTHROPIC_BASE_URL: "" })).toThrow(
      RuntimeEnvError,
    );
  });

  it("an unexpected error prints a fixed line", () => {
    expect(startupDiagnostic(new Error(`connect failed ${URL_}`))).toBe(
      "api stopped: unexpected error (details withheld)",
    );
  });
});

describe("database pool (independent review)", () => {
  it("an error on an idle connection is logged as a fixed line and does not crash the process", () => {
    const lines: string[] = [];
    const pool = createPool(loadApiConfig(good), (line) => lines.push(line));
    // Without a listener, Node turns this into an uncaught exception and prints the client.
    expect(pool.listenerCount("error")).toBeGreaterThan(0);
    const failure = Object.assign(new Error(`terminating connection ${URL_}`), {
      client: { user: "runtime", host: "db.internal", secretKey: 4242 },
    });
    expect(() => pool.emit("error", failure)).not.toThrow();
    expect(lines).toEqual(["database pool error: Error"]);
    expect(lines.join("\n")).not.toMatch(/canary|db\.internal|4242|runtime/);
  });
});

// C4 review of #238: the request budget must also free the connection, on the database side.
describe("database-side timeouts of the pool", () => {
  it("statement, lock and idle-in-transaction timeouts follow the request budget", () => {
    const pool = createPool(loadApiConfig({ ...good, LEVYRAIL_REQUEST_TIMEOUT_MS: "4000" }));
    expect(pool.options).toMatchObject({
      max: 10,
      statement_timeout: 4000,
      lock_timeout: 4000,
      idle_in_transaction_session_timeout: 8000,
    });
    expect(loadApiConfig(good).requestTimeoutMs).toBe(10_000);
    for (const bad of ["0", "999", "60001", "1e3"])
      expect(() => loadApiConfig({ ...good, LEVYRAIL_REQUEST_TIMEOUT_MS: bad })).toThrow(
        ApiConfigError,
      );
  });

  const admin = process.env.DATABASE_URL;
  it.skipIf(admin === undefined)(
    "REAL POSTGRES: more blocked requests than the pool has connections all end, and the pool works again",
    async () => {
      const locker = new pg.Client({ connectionString: admin });
      await locker.connect();
      const table = `ready_probe_${String(Date.now())}`;
      await locker.query(`create table ${table} (id int)`);
      const pool = createPool(
        loadApiConfig({
          ...good,
          DATABASE_URL: admin,
          LEVYRAIL_DB_POOL_MAX: "2",
          LEVYRAIL_REQUEST_TIMEOUT_MS: "1000",
        }),
      );
      try {
        await locker.query(`begin; lock table ${table} in access exclusive mode`);
        const started = Date.now();
        const blocked = await Promise.allSettled(
          Array.from({ length: 6 }, () => pool.query(`select count(*) from ${table}`)),
        );
        expect(blocked.map((r) => r.status)).toEqual(Array.from({ length: 6 }, () => "rejected"));
        expect(Date.now() - started).toBeLessThan(8_000); // 3 rounds of 2 connections x 1 s
        // The lock is still held, yet a request that does not touch the table answers.
        expect((await pool.query("select 1 as one")).rows).toEqual([{ one: 1 }]);
      } finally {
        await locker.query("rollback");
        await locker.query(`drop table ${table}`);
        await locker.end();
        await pool.end();
      }
    },
    30_000,
  );
});

describe("API process", () => {
  it("a refused configuration opens no port", async () => {
    await expect(main({ ...good, NODE_EXTRA_CA_CERTS: "" })).rejects.toBeInstanceOf(
      RuntimeEnvError,
    );
  });

  it("starts, answers /health without touching the database, and closes", async () => {
    // The database URL points nowhere: the pool connects lazily and /health never uses it.
    const api = await main({ ...good, ...DEPLOYED, PORT: "0" }); // 0: the system picks a free port
    try {
      const res = await fetch(`http://127.0.0.1:${String(api.port)}/health`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ status: "ok" });
    } finally {
      await api.close();
    }
  });
});

describe("sign-in settings at start-up (ADR-005 §2.13, ADR-005a)", () => {
  const deployed = { ...good, ...DEPLOYED };
  const diagnostic = (env: Record<string, string | undefined>): string => {
    try {
      loadAuthConfig(env, checkRuntimeEnv(env).env, env.DATABASE_URL ?? "");
      return "accepted";
    } catch (e) {
      expect(e).toBeInstanceOf(AuthConfigError);
      return startupDiagnostic(e);
    }
  };
  const refusedAll = (cases: [Record<string, string | undefined>, RegExp][]) => {
    for (const [env, pattern] of cases) {
      const text = diagnostic(env);
      expect(text).toMatch(pattern);
      expect(text).not.toMatch(/canary/);
    }
  };

  it("secrets, hops and limits are refused in every environment; a value is never printed", () => {
    expect(diagnostic(deployed)).toBe("accepted");
    refusedAll([
      [{ ...deployed, LEVYRAIL_SESSION_SECRET: undefined }, /LEVYRAIL_SESSION_SECRET/],
      [{ ...deployed, LEVYRAIL_SESSION_SECRET: "canary-short" }, /LEVYRAIL_SESSION_SECRET/],
      [{ ...deployed, LEVYRAIL_IP_HASH_KEY: undefined }, /LEVYRAIL_IP_HASH_KEY/],
      [{ ...deployed, LEVYRAIL_IP_HASH_KEY: DEPLOYED.LEVYRAIL_SESSION_SECRET }, /must differ/],
      // Behind a proxy the default 0 would make every client one bucket: the operator says it.
      [{ ...deployed, LEVYRAIL_TRUSTED_PROXY_HOPS: undefined }, /LEVYRAIL_TRUSTED_PROXY_HOPS must/],
      [{ ...deployed, LEVYRAIL_TRUSTED_PROXY_HOPS: "" }, /LEVYRAIL_TRUSTED_PROXY_HOPS/],
      [{ ...deployed, LEVYRAIL_TRUSTED_PROXY_HOPS: "9" }, /LEVYRAIL_TRUSTED_PROXY_HOPS/],
      [{ ...deployed, LEVYRAIL_RL_IP_PER_MIN: "0" }, /LEVYRAIL_RL_IP_PER_MIN/],
      [{ ...deployed, LEVYRAIL_RL_PUBLIC_IP_PER_MIN: "100001" }, /LEVYRAIL_RL_PUBLIC_IP_PER_MIN/],
      [{ ...deployed, LEVYRAIL_RL_MAGIC_IP_PER_HOUR: "x" }, /LEVYRAIL_RL_MAGIC_IP_PER_HOUR/],
      [{ ...deployed, LEVYRAIL_SIGNUPS_ENABLED: "no" }, /LEVYRAIL_SIGNUPS_ENABLED/],
    ]);
    expect(
      loadAuthConfig({ ...DEV, LEVYRAIL_TRUSTED_PROXY_HOPS: undefined }, "development", URL_),
    ).toMatchObject({ trustedProxyHops: 0 });
  });

  it("with sign-ups off nothing of sign-in is read: no provider, origin or auth pool", () => {
    const off = loadAuthConfig(
      { ...deployed, LEVYRAIL_EMAIL_PROVIDER: "fake", LEVYRAIL_APP_ORIGIN: "REPLACE_ME" },
      "production",
      URL_,
    );
    expect(off.signIn).toBeNull();
  });

  it("outside development the fake and console senders and the fake human check are refused", () => {
    for (const LEVYRAIL_ENV of ["staging", "production"]) {
      const on = {
        ...DEV,
        LEVYRAIL_ENV,
        LEVYRAIL_TRUSTED_PROXY_HOPS: "1",
        LEVYRAIL_APP_ORIGIN: "https://app.example.com",
        DATABASE_URL_AUTH: AUTH_URL,
      };
      refusedAll([
        [on, /LEVYRAIL_EMAIL_PROVIDER=fake is allowed only in development/],
        [
          { ...on, LEVYRAIL_EMAIL_PROVIDER: "console" },
          /LEVYRAIL_EMAIL_PROVIDER=console is allowed only in development/,
        ],
        [
          { ...on, LEVYRAIL_HUMAN_CHECK: "fake" },
          /LEVYRAIL_HUMAN_CHECK=fake is allowed only in development/,
        ],
      ]);
    }
    // No real provider exists yet: the auth-URL refusals cannot be reached outside development
    // through an accepted provider; they are shown in development below.
  });

  it("with sign-in on: origin, provider, human check and Turnstile secret", () => {
    expect(diagnostic(DEV)).toBe("accepted");
    refusedAll([
      [{ ...DEV, LEVYRAIL_APP_ORIGIN: undefined }, /LEVYRAIL_APP_ORIGIN/],
      [{ ...DEV, LEVYRAIL_APP_ORIGIN: "http://localhost:5173/" }, /LEVYRAIL_APP_ORIGIN/],
      [{ ...DEV, LEVYRAIL_APP_ORIGIN: "http://localhost:5173/app" }, /LEVYRAIL_APP_ORIGIN/],
      [{ ...DEV, LEVYRAIL_APP_ORIGIN: "http://LOCALHOST:5173" }, /LEVYRAIL_APP_ORIGIN/],
      [{ ...DEV, LEVYRAIL_APP_ORIGIN: "https://app.example.com:443" }, /LEVYRAIL_APP_ORIGIN/],
      [{ ...DEV, LEVYRAIL_APP_ORIGIN: "https://u:canary@app.example.com" }, /LEVYRAIL_APP_ORIGIN/],
      [{ ...DEV, LEVYRAIL_APP_ORIGIN: "ftp://app.example.com" }, /must be https/],
      [{ ...DEV, LEVYRAIL_EMAIL_PROVIDER: undefined }, /LEVYRAIL_EMAIL_PROVIDER/],
      [{ ...DEV, LEVYRAIL_EMAIL_PROVIDER: "smtp" }, /LEVYRAIL_EMAIL_PROVIDER/],
      [{ ...DEV, LEVYRAIL_HUMAN_CHECK: "nope" }, /LEVYRAIL_HUMAN_CHECK/],
      [{ ...DEV, LEVYRAIL_TURNSTILE_SECRET: undefined }, /LEVYRAIL_TURNSTILE_SECRET/],
      // ADR-005 §2.13: a secret shorter than 32 bytes.
      [
        { ...DEV, LEVYRAIL_TURNSTILE_SECRET: "turnstile-canary-0123456789" },
        /LEVYRAIL_TURNSTILE_SECRET/,
      ],
    ]);
    expect(
      loadAuthConfig({ ...DEV, LEVYRAIL_HUMAN_CHECK: "fake" }, "development", URL_).signIn,
    ).toMatchObject({ humanCheck: { kind: "fake" }, authDatabaseUrl: null });
    expect(loadAuthConfig(DEV, "development", URL_).signIn).toMatchObject({
      humanCheck: { kind: "turnstile", hostname: "localhost" },
    });
  });

  it("the auth URL must name another login role than DATABASE_URL, however it is spelled", () => {
    const dev = { ...DEV, LEVYRAIL_HUMAN_CHECK: "fake" };
    expect(
      loadAuthConfig({ ...dev, DATABASE_URL_AUTH: AUTH_URL }, "development", URL_).signIn,
    ).toMatchObject({ authDatabaseUrl: AUTH_URL });
    refusedAll([
      // The same role as DATABASE_URL (`runtime`), spelled differently.
      [
        { ...dev, DATABASE_URL_AUTH: "postgresql://runtime:pw-canary-77@127.0.0.1:1/none" },
        /DATABASE_URL_AUTH must name another role/,
      ],
      [
        { ...dev, DATABASE_URL_AUTH: `${URL_}?sslmode=require` },
        /DATABASE_URL_AUTH must name another role/,
      ],
      [{ ...dev, DATABASE_URL_AUTH: "postgres://runtime:x@other/d" }, /must name another role/],
      [{ ...dev, DATABASE_URL_AUTH: " " }, /DATABASE_URL_AUTH must be a postgres/],
      [{ ...dev, DATABASE_URL_AUTH: "https://auth:canary@h/d" }, /DATABASE_URL_AUTH must be/],
      [{ ...dev, DATABASE_URL_AUTH: "postgres://127.0.0.1/none" }, /DATABASE_URL_AUTH must be/],
      // One URL in development: an `options` in it would replace the pool's `role=`.
      [
        { ...dev, DATABASE_URL: `${URL_}?options=-c%20search_path%3Dx` },
        /DATABASE_URL must not carry options/,
      ],
    ]);
    // Equal URLs in development are the one-URL case: the pool sets the role itself.
    expect(
      loadAuthConfig({ ...dev, DATABASE_URL_AUTH: URL_ }, "development", URL_).signIn,
    ).toMatchObject({ authDatabaseUrl: null });
  });
});

describe("the auth pool (ADR-005a)", () => {
  const config = loadApiConfig({ ...good, LEVYRAIL_REQUEST_TIMEOUT_MS: "4000" });
  const signIn = (authDatabaseUrl: string | null) =>
    ({
      authDatabaseUrl,
      appOrigin: "http://localhost:5173",
      email: { provider: "fake" },
      humanCheck: { kind: "fake" },
    }) as const;

  it("uses its own URL when there is one; in development it takes the role per connection", async () => {
    const own = createAuthPool(config, signIn(AUTH_URL));
    expect(own.options).toMatchObject({
      connectionString: AUTH_URL,
      max: 3,
      statement_timeout: 4000,
      lock_timeout: 4000,
      idle_in_transaction_session_timeout: 8000,
    });
    expect((own.options as { options?: string }).options).toBeUndefined();
    const dev = createAuthPool(config, signIn(null));
    expect(dev.options).toMatchObject({
      connectionString: URL_,
      options: "-c role=levyrail_auth",
    });
    await Promise.all([own.end(), dev.end()]);
  });

  it("an error on an idle connection is one fixed line", async () => {
    const lines: string[] = [];
    const pool = createAuthPool(config, signIn(AUTH_URL), (line) => lines.push(line));
    expect(() => pool.emit("error", new Error(`terminating ${AUTH_URL}`))).not.toThrow();
    expect(lines).toEqual(["auth database pool error: Error"]);
    await pool.end();
  });
});

describe("the wired process", () => {
  const started = async (
    env: Record<string, string | undefined>,
    probe: (base: string) => Promise<void>,
  ) => {
    const api = await main({ ...env, PORT: "0" });
    try {
      await probe(`http://127.0.0.1:${String(api.port)}`);
    } finally {
      await api.close();
    }
  };

  it("a refused sign-in setting stops the start", async () => {
    await expect(
      main({ ...good, ...DEPLOYED, LEVYRAIL_SIGNUPS_ENABLED: "true", PORT: "0" }),
    ).rejects.toBeInstanceOf(AuthConfigError);
  });

  it("the database being away: /v1 fails closed at the rate limit, /health answers", async () => {
    await started({ ...good, ...DEPLOYED }, async (base) => {
      expect((await fetch(`${base}/v1/session`)).status).toBe(503);
      expect((await fetch(`${base}/health`)).status).toBe(200);
    });
  });
});
