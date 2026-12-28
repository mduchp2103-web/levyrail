// ADR-005 §16 (review of L2-1): `main()` gives the app the ceiling it read, and the pool stops waiting
// for a connection when the request budget ends. The wiring is seen where it happens: the options
// `createApp` is called with. Development: no database needed. Two tenants: not applicable.
import { afterEach, describe, expect, it, vi } from "vitest";

const seen: Record<string, unknown>[] = [];
vi.mock("../src/app.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/app.js")>();
  return {
    ...real,
    createApp: (deps: Record<string, unknown>) => {
      seen.push(deps);
      return real.createApp(deps as unknown as Parameters<typeof real.createApp>[0]);
    },
  };
});
const { createPool, loadApiConfig, main } = await import("../src/main.js");

const env = {
  LEVYRAIL_ENV: "development",
  DATABASE_URL: "postgres://runtime:pw-canary-77@127.0.0.1:1/none",
  LEVYRAIL_API_KEY_PEPPER: Buffer.alloc(32, 0x5a).toString("base64"),
  LEVYRAIL_SESSION_SECRET: "session-canary-".padEnd(40, "s"),
  LEVYRAIL_IP_HASH_KEY: "iphash-canary-".padEnd(40, "i"),
  LEVYRAIL_TRUSTED_PROXY_HOPS: "0",
  LEVYRAIL_SIGNUPS_ENABLED: "false",
  PORT: "0",
};
afterEach(() => {
  seen.length = 0;
});

describe("main() wires the ceiling on requests in flight (ADR-005 §16)", () => {
  const started = async (extra: Record<string, string>) => {
    const api = await main({ ...env, ...extra });
    await api.close();
    expect(seen).toHaveLength(1);
    return seen[0] ?? {};
  };
  it("LEVYRAIL_MAX_IN_FLIGHT reaches createApp as maxInFlight; unset is 200, never absent", async () => {
    expect((await started({ LEVYRAIL_MAX_IN_FLIGHT: "37" })).maxInFlight).toBe(37);
    seen.length = 0;
    expect((await started({})).maxInFlight).toBe(200);
  });
});

describe("the pool's wait for a connection ends with the request budget (ADR-005 §16)", () => {
  it("connectionTimeoutMillis is LEVYRAIL_REQUEST_TIMEOUT_MS", async () => {
    for (const ms of [undefined, "3000"]) {
      const config = loadApiConfig({
        ...env,
        ...(ms === undefined ? {} : { LEVYRAIL_REQUEST_TIMEOUT_MS: ms }),
      });
      const pool = createPool(config, () => undefined);
      expect((pool.options as { connectionTimeoutMillis?: number }).connectionTimeoutMillis).toBe(
        config.requestTimeoutMs,
      );
      await pool.end();
    }
  });
});
