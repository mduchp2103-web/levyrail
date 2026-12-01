// ADR-005 §2.5: `LEVYRAIL_RL_KEY_PER_MIN` (default 60) is the per-API-key and per-session limit.
import { describe, expect, it } from "vitest";
import { AuthConfigError, loadAuthConfig } from "../../src/auth/config.js";

const URL_ = "postgres://runtime:pw-canary-77@127.0.0.1:1/none";
const deployed = {
  LEVYRAIL_ENV: "production",
  DATABASE_URL: URL_,
  LEVYRAIL_SESSION_SECRET: "session-canary-".padEnd(40, "s"),
  LEVYRAIL_IP_HASH_KEY: "iphash-canary-".padEnd(40, "i"),
  LEVYRAIL_TRUSTED_PROXY_HOPS: "1",
  LEVYRAIL_SIGNUPS_ENABLED: "false",
};

describe("LEVYRAIL_RL_KEY_PER_MIN", () => {
  it("defaults to 60 and reads an explicit value", () => {
    expect(loadAuthConfig(deployed, "production", URL_).limits.keyPerMinute).toBe(60);
    expect(
      loadAuthConfig({ ...deployed, LEVYRAIL_RL_KEY_PER_MIN: "5" }, "production", URL_).limits
        .keyPerMinute,
    ).toBe(5);
  });

  it.each(["0", "-1", "x", "1.5", "100001", ""])("refuses %j, naming the variable only", (v) => {
    let message = "";
    try {
      loadAuthConfig({ ...deployed, LEVYRAIL_RL_KEY_PER_MIN: v }, "production", URL_);
    } catch (e) {
      expect(e).toBeInstanceOf(AuthConfigError);
      message = (e as Error).message;
    }
    expect(message).toMatch(/LEVYRAIL_RL_KEY_PER_MIN/);
    expect(message).not.toMatch(/canary/);
  });
});
