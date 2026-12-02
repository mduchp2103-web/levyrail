// Issue #515 (review): `main()` gives the app the settings it read. Nothing reads `dailyActionLimit`
// yet (the propose route and GET /v1/usage will), so the wiring is seen where it happens: the
// options `createApp` is called with. Development: no role gate, a lazy pool, no database needed.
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
const { main } = await import("../src/main.js");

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

describe("main() wires the daily quota and the key limit to the app (#515)", () => {
  const started = async (extra: Record<string, string>) => {
    const api = await main({ ...env, ...extra });
    await api.close();
    expect(seen).toHaveLength(1);
    return seen[0] ?? {};
  };

  it("LEVYRAIL_FREE_DAILY_ACTIONS reaches createApp as dailyActionLimit, apart from the key limit", async () => {
    const deps = await started({ LEVYRAIL_FREE_DAILY_ACTIONS: "7", LEVYRAIL_FREE_MAX_KEYS: "3" });
    expect(deps.dailyActionLimit).toBe(7);
    expect(deps.maxLiveKeys).toBe(3);
  });

  it("unset: the ADR's 100, never an absent limit", async () => {
    expect((await started({})).dailyActionLimit).toBe(100);
  });

  it("0 is passed as 0 (closed), not as a default", async () => {
    expect((await started({ LEVYRAIL_FREE_DAILY_ACTIONS: "0" })).dailyActionLimit).toBe(0);
  });
});
