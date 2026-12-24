// ADR-032 §3.5/§3.8: `main()` gives the verify route the setting it read
// (`LEVYRAIL_FREE_VERIFICATIONS_PER_DAY`), the way main-wiring.test.ts does for the actions limit.
// The field is optional in the app's options, so a dropped line would still compile: an operator
// who sets 0 to close the route would find 20 a day still open. New file: no merged test is edited.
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

describe("main() wires the daily verification limit to the app", () => {
  const started = async (extra: Record<string, string>) => {
    const api = await main({ ...env, ...extra });
    await api.close();
    expect(seen).toHaveLength(1);
    return seen[0] ?? {};
  };

  it("LEVYRAIL_FREE_VERIFICATIONS_PER_DAY reaches createApp as dailyVerificationLimit, apart from the actions limit", async () => {
    const deps = await started({
      LEVYRAIL_FREE_VERIFICATIONS_PER_DAY: "7",
      LEVYRAIL_FREE_DAILY_ACTIONS: "9",
    });
    expect(deps.dailyVerificationLimit).toBe(7);
    expect(deps.dailyActionLimit).toBe(9);
  });

  it("unset: 20, never an absent limit", async () => {
    expect((await started({})).dailyVerificationLimit).toBe(20);
  });

  it("0 is passed as 0 (closed), not as a default", async () => {
    expect(
      (await started({ LEVYRAIL_FREE_VERIFICATIONS_PER_DAY: "0" })).dailyVerificationLimit,
    ).toBe(0);
  });
});
