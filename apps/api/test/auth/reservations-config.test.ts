// ADR-022 §4: the human check and the web origin of `POST /public/plan-reservations`, read once at
// start-up. Independent of the sign-ups switch, and never a reason to refuse the start: unconfigured
// is `null` (the route answers 503). A secret that is set must still be valid (32 bytes). The
// `fake` check follows the rule of sign-in: development and staging only.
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
const SECRET = "turnstile-canary-".padEnd(40, "t");
const load = (extra: Record<string, string> = {}, mode: "production" | "staging" = "production") =>
  loadAuthConfig({ ...deployed, ...extra }, mode, URL_).reservations;

describe("the reservation route's human check", () => {
  it("is null while sign-ups are off and nothing is configured, and the start is not refused", () => {
    expect(load()).toBeNull();
    expect(load({ LEVYRAIL_APP_ORIGIN: "https://app.example.com" })).toBeNull();
    expect(load({ LEVYRAIL_TURNSTILE_SECRET: SECRET })).toBeNull();
  });

  it("is Turnstile for the dashboard's host once the secret and the origin are set, with sign-ups still off", () => {
    expect(
      load({ LEVYRAIL_APP_ORIGIN: "https://app.example.com", LEVYRAIL_TURNSTILE_SECRET: SECRET }),
    ).toEqual({
      humanCheck: { kind: "turnstile", secret: SECRET, hostname: "app.example.com" },
      appOrigin: "https://app.example.com",
    });
  });

  it("a secret that is set but too short stops the start, naming the variable only", () => {
    let message = "";
    try {
      load({ LEVYRAIL_APP_ORIGIN: "https://app.example.com", LEVYRAIL_TURNSTILE_SECRET: "short" });
    } catch (e) {
      expect(e).toBeInstanceOf(AuthConfigError);
      message = (e as Error).message;
    }
    expect(message).toMatch(/LEVYRAIL_TURNSTILE_SECRET/);
    expect(message).not.toMatch(/canary|short/);
  });

  it("a malformed origin leaves the route unconfigured; it never stops a start that did not need it", () => {
    for (const origin of ["app.example.com", "https://app.example.com/", "http://app.example.com"])
      expect(
        load({ LEVYRAIL_APP_ORIGIN: origin, LEVYRAIL_TURNSTILE_SECRET: SECRET }),
        origin,
      ).toBeNull();
  });

  it("the fake check is for staging (with an origin); production refuses it whatever the sign-ups switch says", () => {
    expect(
      load(
        { LEVYRAIL_APP_ORIGIN: "https://app.example.com", LEVYRAIL_HUMAN_CHECK: "fake" },
        "staging",
      ),
    ).toEqual({ humanCheck: { kind: "fake" }, appOrigin: "https://app.example.com" });
    expect(() =>
      load({ LEVYRAIL_APP_ORIGIN: "https://app.example.com", LEVYRAIL_HUMAN_CHECK: "fake" }),
    ).toThrow(/only in development and staging/);
  });
});
