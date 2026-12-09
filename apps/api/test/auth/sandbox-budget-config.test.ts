// ADR-014 §2.2: `LEVYRAIL_SANDBOX_BUDGET_MICROS` is the limit of the sandbox budget an org gets on
// its first sandbox hold. Money is never a JS number (hard rule 1): the setting is a bigint of
// micro-units, optional (default 1 000 000 = 1 unit of the currency), read once at start-up, a
// whole number of 1 to 1e15; anything else stops the start-up and the message names the variable
// only. It is the server's setting, never a request field (hard rules 2 and 16).
import { describe, expect, it } from "vitest";
import { AuthConfigError, loadAuthConfig } from "../../src/auth/config.js";

const URL_ = "postgres://runtime:pw-canary-77@127.0.0.1:1/none";
const NAME = "LEVYRAIL_SANDBOX_BUDGET_MICROS";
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

describe(NAME, () => {
  it("defaults to 1 000 000 micro-units and is a bigint, never a number", () => {
    expect(load().sandboxBudgetMicros).toBe(1_000_000n);
    expect(typeof load().sandboxBudgetMicros).toBe("bigint");
  });

  it("reads an explicit value exactly, up to 1e15, beyond what a double holds exactly", () => {
    expect(load({ [NAME]: "1" }).sandboxBudgetMicros).toBe(1n);
    expect(load({ [NAME]: "250000" }).sandboxBudgetMicros).toBe(250_000n);
    expect(load({ [NAME]: "1000000000000000" }).sandboxBudgetMicros).toBe(1_000_000_000_000_000n);
  });

  it.each([
    "0",
    "-1",
    "x",
    "1.5",
    "1e6",
    " 5",
    "5 ",
    "",
    "1000000000000001",
    "9007199254740993999",
  ])("refuses %j, naming the variable only", (v) => {
    let message = "";
    try {
      load({ [NAME]: v });
    } catch (e) {
      expect(e).toBeInstanceOf(AuthConfigError);
      message = (e as Error).message;
    }
    expect(message).toMatch(new RegExp(NAME));
    expect(message).not.toMatch(/canary/);
  });
});
