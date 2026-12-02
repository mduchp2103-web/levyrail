// ADR-005 §2.10, issue #515: LEVYRAIL_FREE_DAILY_ACTIONS is read at start-up with a range check, an
// unset value is the ADR's default (never "no quota"), and a wrong one is refused before anything is
// opened, without printing the value. Counts, not money. The signed-in or signed-out mode does not
// matter: the quota is the org's, not the sign-in's.
import { checkRuntimeEnv } from "@levyrail/contracts";
import { describe, expect, it } from "vitest";
import { AuthConfigError, loadAuthConfig } from "../../src/auth/config.js";

const URL_ = "postgres://runtime:pw-canary-77@127.0.0.1:1/none";
const DEPLOYED = {
  LEVYRAIL_ENV: "production",
  DATABASE_URL: URL_,
  LEVYRAIL_SESSION_SECRET: "session-canary-".padEnd(40, "s"),
  LEVYRAIL_IP_HASH_KEY: "iphash-canary-".padEnd(40, "i"),
  LEVYRAIL_TRUSTED_PROXY_HOPS: "1",
  LEVYRAIL_SIGNUPS_ENABLED: "false",
};
const load = (extra: Record<string, string | undefined> = {}) => {
  const env = { ...DEPLOYED, ...extra };
  return loadAuthConfig(env, checkRuntimeEnv(env).env, URL_);
};

describe("LEVYRAIL_FREE_DAILY_ACTIONS (ADR-005 §2.10, #515)", () => {
  it("unset is the default of the ADR, 100: never a missing quota", () => {
    expect(load().limits.freeDailyActions).toBe(100);
  });

  it("a number in range is read as it is, 0 included (a deliberate closed setting)", () => {
    for (const [raw, n] of [
      ["20", 20],
      ["1", 1],
      ["0", 0],
      ["100000", 100000],
      ["999999", 999999],
      ["007", 7], // leading zeros are digits: read as the number, as for every other variable
      ["00", 0],
    ] as const)
      expect(load({ LEVYRAIL_FREE_DAILY_ACTIONS: raw }).limits.freeDailyActions).toBe(n);
  });

  it("anything else is refused, naming the variable and never its value", () => {
    for (const bad of [
      "",
      "-1",
      "1.5",
      "1e3",
      "abc",
      " 20",
      "20 ",
      "0x10",
      "+5",
      "1000000",
      "99999999",
    ]) {
      let message = "";
      try {
        load({ LEVYRAIL_FREE_DAILY_ACTIONS: bad });
      } catch (e) {
        expect(e).toBeInstanceOf(AuthConfigError);
        message = (e as Error).message;
      }
      expect(message, JSON.stringify(bad)).toMatch(/LEVYRAIL_FREE_DAILY_ACTIONS/);
      if (bad.trim() !== "") expect(message).not.toContain(bad);
    }
  });

  it("the same value in development with sign-in on (the quota does not depend on the mode)", () => {
    const dev = load({
      LEVYRAIL_ENV: "development",
      LEVYRAIL_SIGNUPS_ENABLED: undefined,
      LEVYRAIL_APP_ORIGIN: "http://localhost:5173",
      LEVYRAIL_EMAIL_PROVIDER: "fake",
      LEVYRAIL_HUMAN_CHECK: "fake",
      LEVYRAIL_FREE_DAILY_ACTIONS: "7",
    });
    expect(dev.limits.freeDailyActions).toBe(7);
  });
});
