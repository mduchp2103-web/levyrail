// The API's real entry point (issue #176, spec LEV-005 §1.4): configuration only from the
// environment, refused before anything is opened, and no secret in what it prints.
import pg from "pg";
import { describe, expect, it } from "vitest";
import {
  ApiConfigError,
  createAuthPool,
  createPool,
  emailSender,
  loadApiConfig,
  main,
  startupDiagnostic,
} from "../src/main.js";
import { AuthConfigError } from "../src/auth/config.js";
import { OutboxEmailSender } from "../src/auth/email-sender.js";
import { RuntimeEnvError } from "@levyrail/contracts";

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

describe("the e-mail sender of a running server", () => {
  const message = { to: "Ann@Example.com", subject: "s", text: "link-canary" };

  it("outbox keeps the message for the end-to-end test (ADR-005 §8 item 1)", async () => {
    const sender = emailSender({ provider: "outbox", e2eSecret: "e".repeat(40) }, () => {
      throw new Error("outbox prints nothing");
    });
    if (!(sender instanceof OutboxEmailSender)) throw new Error("not an outbox");
    await sender.send(message);
    expect(sender.newestFor("ann@example.com")?.text).toBe("link-canary");
  });

  it("fake keeps and prints nothing; console prints", async () => {
    const lines: string[] = [];
    const print = (line: string) => lines.push(line);
    const fake = emailSender({ provider: "fake" }, print);
    expect(fake).not.toBeInstanceOf(OutboxEmailSender);
    await fake.send(message);
    expect(lines).toEqual([]);
    await emailSender({ provider: "console" }, print).send(message);
    expect(lines.join("\n")).toContain("link-canary");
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
