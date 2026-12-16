// `LEVYRAIL_SIGNUPS_ENABLED` and its third value `existing` at start-up (ADR-005 §8 item 3):
// `true` opens sign-in and sign-up, `false` closes sign-in altogether (nothing else is read),
// `existing` is sign-in fully configured (provider, human check, origin, auth pool: the same
// requirements as `true`) with `signupsOpen: false`, so a new address gets no account. Anything
// else stops the start-up with a message that names the variable and no value.
// Configuration only. Two-tenant data: N/A.
import { type RuntimeEnv, checkRuntimeEnv } from "@levyrail/contracts";
import { describe, expect, it } from "vitest";
import { AuthConfigError, loadAuthConfig } from "../../src/auth/config.js";

const URL_ = "postgres://runtime:pw-canary-77@127.0.0.1:1/none";
const BASE = {
  DATABASE_URL: URL_,
  DATABASE_URL_AUTH: "postgres://auth:pw-canary-88@127.0.0.1:1/none",
  LEVYRAIL_SESSION_SECRET: "session-canary-".padEnd(40, "s"),
  LEVYRAIL_IP_HASH_KEY: "iphash-canary-".padEnd(40, "i"),
  LEVYRAIL_TRUSTED_PROXY_HOPS: "1",
  LEVYRAIL_APP_ORIGIN: "https://app.example.com",
  LEVYRAIL_HUMAN_CHECK: "turnstile",
  LEVYRAIL_TURNSTILE_SECRET: "turnstile-canary-".padEnd(40, "t"),
  LEVYRAIL_EMAIL_PROVIDER: "resend",
  LEVYRAIL_RESEND_API_KEY: "re_canary_".padEnd(36, "k"),
  LEVYRAIL_EMAIL_FROM: "login@mail.example.com",
};
type TestEnv = Record<string, string | undefined>;
const inProduction = (extra: TestEnv = {}): TestEnv => ({
  ...BASE,
  LEVYRAIL_ENV: "production" satisfies RuntimeEnv,
  ...extra,
});
const load = (env: TestEnv) =>
  loadAuthConfig(env, checkRuntimeEnv(env).env, env.DATABASE_URL ?? "");
const diagnostic = (env: TestEnv): string => {
  try {
    load(env);
    return "accepted";
  } catch (e) {
    expect(e).toBeInstanceOf(AuthConfigError);
    return (e as Error).message;
  }
};

describe("LEVYRAIL_SIGNUPS_ENABLED=existing", () => {
  it("true or unset: sign-in on, sign-ups open", () => {
    expect(load(inProduction()).signIn?.signupsOpen).toBe(true);
    expect(load(inProduction({ LEVYRAIL_SIGNUPS_ENABLED: "true" })).signIn?.signupsOpen).toBe(true);
  });

  it("existing: the same sign-in configuration as true, with sign-ups closed", () => {
    const open = load(inProduction({ LEVYRAIL_SIGNUPS_ENABLED: "true" })).signIn;
    const existing = load(inProduction({ LEVYRAIL_SIGNUPS_ENABLED: "existing" })).signIn;
    expect(existing).not.toBeNull();
    expect({ ...existing, signupsOpen: true }).toEqual(open);
    expect(existing?.signupsOpen).toBe(false);
  });

  it("false: no sign-in configuration at all, and nothing about it is read (as before)", () => {
    expect(
      load(
        inProduction({
          LEVYRAIL_SIGNUPS_ENABLED: "false",
          LEVYRAIL_EMAIL_PROVIDER: undefined,
          LEVYRAIL_TURNSTILE_SECRET: undefined,
        }),
      ).signIn,
    ).toBeNull();
  });

  it("existing needs everything true needs: a missing provider, secret, origin or auth URL stops the start", () => {
    const existing = (extra: TestEnv) =>
      diagnostic(inProduction({ LEVYRAIL_SIGNUPS_ENABLED: "existing", ...extra }));
    expect(existing({})).toBe("accepted");
    expect(existing({ LEVYRAIL_EMAIL_PROVIDER: undefined })).toMatch(/LEVYRAIL_EMAIL_PROVIDER/);
    expect(existing({ LEVYRAIL_TURNSTILE_SECRET: undefined })).toMatch(/LEVYRAIL_TURNSTILE_SECRET/);
    expect(existing({ LEVYRAIL_APP_ORIGIN: undefined })).toMatch(/LEVYRAIL_APP_ORIGIN/);
    expect(existing({ DATABASE_URL_AUTH: undefined })).toMatch(/DATABASE_URL_AUTH is required/);
    // A fake human check stays refused in production, whatever the switch says.
    expect(existing({ LEVYRAIL_HUMAN_CHECK: "fake" })).toMatch(/LEVYRAIL_HUMAN_CHECK=fake/);
  });

  it("another value stops the start-up; the message names the variable and no value", () => {
    for (const bad of ["yes", "1", "EXISTING", "", "existing "]) {
      const text = diagnostic(inProduction({ LEVYRAIL_SIGNUPS_ENABLED: bad }));
      expect(text, JSON.stringify(bad)).toBe(
        "LEVYRAIL_SIGNUPS_ENABLED must be true, false or existing",
      );
    }
  });
});
