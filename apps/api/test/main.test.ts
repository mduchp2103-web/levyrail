// The API's real entry point (issue #176, spec LEV-005 §1.4): configuration only from the
// environment, refused before anything is opened, and no secret in what it prints.
import pg from "pg";
import { describe, expect, it } from "vitest";
import { ApiConfigError, createPool, loadApiConfig, main, startupDiagnostic } from "../src/main.js";
import { RuntimeEnvError } from "@levyrail/contracts";

// 32 random bytes, base64 (spec LEV-005 §1.4); a fixed value here.
const PEPPER = Buffer.alloc(32, 0x5a).toString("base64");
const URL_ = "postgres://runtime:pw-canary-77@127.0.0.1:1/none";
const good = { LEVYRAIL_ENV: "production", DATABASE_URL: URL_, LEVYRAIL_API_KEY_PEPPER: PEPPER };
/** The sign-in settings production needs since the auth routes are wired (ADR-005 §2.13). */
const AUTH = {
  DATABASE_URL_AUTH: "postgres://auth:pw-canary-88@127.0.0.1:1/none",
  LEVYRAIL_SESSION_SECRET: "session-canary-".padEnd(40, "s"),
  LEVYRAIL_IP_HASH_KEY: "iphash-canary-".padEnd(40, "i"),
  LEVYRAIL_APP_ORIGIN: "https://app.example.com",
  LEVYRAIL_EMAIL_PROVIDER: "fake",
  LEVYRAIL_HUMAN_CHECK: "turnstile",
  LEVYRAIL_TURNSTILE_SECRET: "turnstile-canary-0123456789",
  LEVYRAIL_ENV: "staging",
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
    const api = await main({ ...good, ...AUTH, PORT: "0" }); // 0: the system picks a free port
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
  const staging = { ...good, ...AUTH };
  const refused = (env: Record<string, string | undefined>): Promise<string> =>
    main(env).then(
      async (api) => {
        await api.close();
        return "started";
      },
      (e: unknown) => startupDiagnostic(e),
    );

  it("refuses to start, before any port, on each missing or unsafe setting; never prints a value", async () => {
    const cases: [Record<string, string | undefined>, RegExp][] = [
      [{ ...staging, DATABASE_URL_AUTH: undefined }, /DATABASE_URL_AUTH is required/],
      [{ ...staging, DATABASE_URL_AUTH: URL_ }, /DATABASE_URL_AUTH must differ/],
      [{ ...staging, LEVYRAIL_SESSION_SECRET: undefined }, /LEVYRAIL_SESSION_SECRET/],
      [{ ...staging, LEVYRAIL_SESSION_SECRET: "canary-short" }, /LEVYRAIL_SESSION_SECRET/],
      [{ ...staging, LEVYRAIL_IP_HASH_KEY: undefined }, /LEVYRAIL_IP_HASH_KEY/],
      [{ ...staging, LEVYRAIL_IP_HASH_KEY: AUTH.LEVYRAIL_SESSION_SECRET }, /must differ/],
      [{ ...staging, LEVYRAIL_APP_ORIGIN: undefined }, /LEVYRAIL_APP_ORIGIN/],
      [{ ...staging, LEVYRAIL_APP_ORIGIN: "https://app.example.com/" }, /LEVYRAIL_APP_ORIGIN/],
      [
        { ...staging, LEVYRAIL_APP_ORIGIN: "https://u:canary@app.example.com" },
        /LEVYRAIL_APP_ORIGIN/,
      ],
      [{ ...staging, LEVYRAIL_APP_ORIGIN: "http://app.example.com" }, /must be https/],
      [{ ...staging, LEVYRAIL_EMAIL_PROVIDER: undefined }, /LEVYRAIL_EMAIL_PROVIDER/],
      [{ ...staging, LEVYRAIL_EMAIL_PROVIDER: "console" }, /only in development/],
      [{ ...staging, LEVYRAIL_ENV: "production" }, /fake is not allowed in production/],
      [
        { ...staging, LEVYRAIL_ENV: "production", LEVYRAIL_EMAIL_PROVIDER: "console" },
        /only in development/,
      ],
      [{ ...staging, LEVYRAIL_HUMAN_CHECK: "nope" }, /LEVYRAIL_HUMAN_CHECK/],
      [{ ...staging, LEVYRAIL_TURNSTILE_SECRET: undefined }, /LEVYRAIL_TURNSTILE_SECRET/],
      [{ ...staging, LEVYRAIL_TRUSTED_PROXY_HOPS: "9" }, /LEVYRAIL_TRUSTED_PROXY_HOPS/],
      [{ ...staging, LEVYRAIL_RL_IP_PER_MIN: "0" }, /LEVYRAIL_RL_IP_PER_MIN/],
      [{ ...staging, LEVYRAIL_RL_MAGIC_IP_PER_HOUR: "x" }, /LEVYRAIL_RL_MAGIC_IP_PER_HOUR/],
    ];
    for (const [env, pattern] of cases) {
      const text = await refused(env);
      expect(text).toMatch(pattern);
      expect(text).not.toMatch(/canary/);
    }
  });

  it("the fake human check is refused in production and allowed in staging", async () => {
    const fake = { ...staging, LEVYRAIL_HUMAN_CHECK: "fake", LEVYRAIL_TURNSTILE_SECRET: undefined };
    expect(await refused({ ...fake, PORT: "0" })).toBe("started");
    // In production the e-mail sender is refused first; with that out of the way, so is the check.
    expect(await refused({ ...fake, LEVYRAIL_ENV: "production" })).toMatch(
      /not allowed in production/,
    );
  });

  it("development may use one database URL, the console sender and http", async () => {
    const dev = {
      ...staging,
      LEVYRAIL_ENV: "development",
      DATABASE_URL_AUTH: undefined,
      LEVYRAIL_EMAIL_PROVIDER: "console",
      LEVYRAIL_APP_ORIGIN: "http://localhost:5173",
      LEVYRAIL_HUMAN_CHECK: "fake",
      PORT: "0",
    };
    expect(await refused(dev)).toBe("started");
  });

  it("with everything wired the sign-in and session routes exist and /v1 is rate limited", async () => {
    const api = await main({ ...staging, LEVYRAIL_HUMAN_CHECK: "fake", PORT: "0" });
    try {
      const base = `http://127.0.0.1:${String(api.port)}`;
      // The database URL points nowhere: the limiter fails closed (503), which also shows that
      // the request never reached the route without being counted.
      const session = await fetch(`${base}/v1/session`);
      expect(session.status).toBe(503);
      const link = await fetch(`${base}/v1/auth/magic-link`, { method: "POST" });
      expect(link.status).toBe(503);
      expect((await fetch(`${base}/health`)).status).toBe(200);
    } finally {
      await api.close();
    }
  });
});
