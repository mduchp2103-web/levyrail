// ADR-005b: the six-digit code and its verify route are one switch, `LEVYRAIL_SIGNIN_CODE_ENABLED`,
// off unless it is exactly `true`, so a deploy from `main` never asks for a code that the sign-in
// page cannot take. Read at start-up, a wrong value is refused without printing it.
import { describe, expect, it } from "vitest";
import { AuthConfigError, loadAuthConfig } from "../../src/auth/config.js";

const URL_ = "postgres://runtime:pw-canary-77@127.0.0.1:1/none";
const DEV = {
  LEVYRAIL_ENV: "development",
  DATABASE_URL: URL_,
  LEVYRAIL_SESSION_SECRET: "session-canary-".padEnd(40, "s"),
  LEVYRAIL_IP_HASH_KEY: "iphash-canary-".padEnd(40, "i"),
  LEVYRAIL_TRUSTED_PROXY_HOPS: "1",
  LEVYRAIL_APP_ORIGIN: "http://localhost:5173",
  LEVYRAIL_EMAIL_PROVIDER: "fake",
  LEVYRAIL_HUMAN_CHECK: "turnstile",
  LEVYRAIL_TURNSTILE_SECRET: "turnstile-canary-".padEnd(40, "t"),
};
const load = (extra: Record<string, string | undefined> = {}) =>
  loadAuthConfig({ ...DEV, ...extra }, "development", URL_).signIn;

describe("LEVYRAIL_SIGNIN_CODE_ENABLED (ADR-005b)", () => {
  it("unset and `false` are off", () => {
    expect(load()?.signInCodeEnabled).toBe(false);
    expect(load({ LEVYRAIL_SIGNIN_CODE_ENABLED: "false" })?.signInCodeEnabled).toBe(false);
  });

  it("`true` is on, and nothing else about the sign-in settings changes", () => {
    const off = load();
    const on = load({ LEVYRAIL_SIGNIN_CODE_ENABLED: "true" });
    expect(on?.signInCodeEnabled).toBe(true);
    expect({ ...on, signInCodeEnabled: false }).toEqual(off);
  });

  it.each(["1", "yes", "TRUE", "on", "", " true"])(
    "%j is refused, and the message holds no value",
    (raw) => {
      let message = "";
      try {
        load({ LEVYRAIL_SIGNIN_CODE_ENABLED: raw });
      } catch (e) {
        expect(e).toBeInstanceOf(AuthConfigError);
        message = (e as Error).message;
      }
      expect(message).toBe("LEVYRAIL_SIGNIN_CODE_ENABLED must be true or false");
    },
  );

  it("a wrong value is refused even while sign-ups are off", () => {
    expect(() =>
      load({ LEVYRAIL_SIGNUPS_ENABLED: "false", LEVYRAIL_SIGNIN_CODE_ENABLED: "yes" }),
    ).toThrow("LEVYRAIL_SIGNIN_CODE_ENABLED must be true or false");
    expect(load({ LEVYRAIL_SIGNUPS_ENABLED: "false" })).toBeNull();
  });
});
