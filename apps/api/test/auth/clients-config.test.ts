// ADR-005 §12 items 10, 11, 17: `LEVYRAIL_FREE_MAX_CLIENTS` (default 3) and
// `LEVYRAIL_RL_CLIENTS_PER_HOUR` (default 30) are optional, read once at start-up, integers of at
// least 1; anything else stops the start-up (fail closed) and the message names the variable only.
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
const load = (extra: Record<string, string> = {}) =>
  loadAuthConfig({ ...deployed, ...extra }, "production", URL_).limits;

describe.each([
  ["LEVYRAIL_FREE_MAX_CLIENTS", "maxClients", 3, "1000", "1001"],
  ["LEVYRAIL_RL_CLIENTS_PER_HOUR", "clientsPerHour", 30, "100000", "100001"],
] as const)("%s", (name, field, fallback, top, overTop) => {
  it("defaults when unset and reads an explicit value", () => {
    expect(load()[field]).toBe(fallback);
    expect(load({ [name]: "1" })[field]).toBe(1);
    expect(load({ [name]: top })[field]).toBe(Number(top));
  });

  it.each(["0", "-1", "x", "1.5", " 3", "3 ", "", overTop])(
    "refuses %j, naming the variable only",
    (v) => {
      let message = "";
      try {
        load({ [name]: v });
      } catch (e) {
        expect(e).toBeInstanceOf(AuthConfigError);
        message = (e as Error).message;
      }
      expect(message).toMatch(new RegExp(name));
      expect(message).not.toMatch(/canary/);
    },
  );
});
