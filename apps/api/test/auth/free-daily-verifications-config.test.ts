// ADR-032 §3.8: LEVYRAIL_FREE_VERIFICATIONS_PER_DAY is read at start-up with a range check, an unset
// value is the default of 20 (never "no quota"), and a wrong one is refused before anything is
// opened, without printing the value. Counts, not money. Two-tenant data: N/A (deployment config).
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

describe("LEVYRAIL_FREE_VERIFICATIONS_PER_DAY (ADR-032 §3.8)", () => {
  it("unset is the default of the ADR, 20: never a missing quota", () => {
    expect(load().limits.freeDailyVerifications).toBe(20);
  });

  it("a number in range is read as it is, 0 included (a deliberate closed setting)", () => {
    for (const [raw, n] of [
      ["5", 5],
      ["0", 0],
      ["999999", 999999],
    ] as const)
      expect(load({ LEVYRAIL_FREE_VERIFICATIONS_PER_DAY: raw }).limits.freeDailyVerifications).toBe(
        n,
      );
  });

  it("is counted apart from the actions limit", () => {
    const l = load({ LEVYRAIL_FREE_DAILY_ACTIONS: "7", LEVYRAIL_FREE_VERIFICATIONS_PER_DAY: "3" });
    expect([l.limits.freeDailyActions, l.limits.freeDailyVerifications]).toEqual([7, 3]);
  });

  it("anything else is refused, naming the variable and never its value", () => {
    for (const bad of ["-1", "1.5", "1e3", "twenty", "1000000", " 5", "5 "]) {
      let err: unknown;
      try {
        load({ LEVYRAIL_FREE_VERIFICATIONS_PER_DAY: bad });
      } catch (e) {
        err = e;
      }
      expect(err, bad).toBeInstanceOf(AuthConfigError);
      expect(String(err), bad).toContain("LEVYRAIL_FREE_VERIFICATIONS_PER_DAY");
      expect(String(err), bad).not.toContain(`"${bad}"`);
    }
  });
});
