// The API's real entry point (issue #176, spec LEV-005 §1.4): configuration only from the
// environment, refused before anything is opened, and no secret in what it prints.
import { describe, expect, it } from "vitest";
import { ApiConfigError, createPool, loadApiConfig, main, startupDiagnostic } from "../src/main.js";
import { RuntimeEnvError } from "@levyrail/contracts";

// 32 random bytes, base64 (spec LEV-005 §1.4); a fixed value here.
const PEPPER = Buffer.alloc(32, 0x5a).toString("base64");
const URL_ = "postgres://runtime:pw-canary-77@127.0.0.1:1/none";
const good = { LEVYRAIL_ENV: "production", DATABASE_URL: URL_, LEVYRAIL_API_KEY_PEPPER: PEPPER };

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

describe("API process", () => {
  it("a refused configuration opens no port", async () => {
    await expect(main({ ...good, NODE_EXTRA_CA_CERTS: "" })).rejects.toBeInstanceOf(
      RuntimeEnvError,
    );
  });

  it("starts, answers /health without touching the database, and closes", async () => {
    // The database URL points nowhere: the pool connects lazily and /health never uses it.
    const api = await main({ ...good, PORT: "0" }); // 0: the system picks a free port
    try {
      const res = await fetch(`http://127.0.0.1:${String(api.port)}/health`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ status: "ok" });
    } finally {
      await api.close();
    }
  });
});
