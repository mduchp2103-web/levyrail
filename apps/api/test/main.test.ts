// The API's real entry point (issue #176, spec LEV-005 §1.4): configuration only from the
// environment, refused before anything is opened, and no secret in what it prints.
import { describe, expect, it } from "vitest";
import { ApiConfigError, loadApiConfig, main, startupDiagnostic } from "../src/main.js";
import { RuntimeEnvError } from "@levyrail/contracts";

const PEPPER = "pepper-canary-0123456789abcdef0123456789";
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
      [{ ...good, PORT: "0" }, "PORT"],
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

describe("API process", () => {
  it("a refused configuration opens no port", async () => {
    await expect(main({ ...good, NODE_EXTRA_CA_CERTS: "" })).rejects.toBeInstanceOf(
      RuntimeEnvError,
    );
  });

  it("starts, answers /health without touching the database, and closes", async () => {
    // The database URL points nowhere: the pool connects lazily and /health never uses it.
    const api = await main({ ...good, PORT: String(20000 + Math.floor(Math.random() * 20000)) });
    try {
      const res = await fetch(`http://127.0.0.1:${String(api.port)}/health`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ status: "ok" });
    } finally {
      await api.close();
    }
  });
});
