// The sign-in, session and rate-limit settings (ADR-005 §2.13, ADR-005a; docs/lev-005/deploy-spec.md
// §4, §9): read once at start-up, refused before anything is opened, and no value in a message.
import { checkRuntimeEnv } from "@levyrail/contracts";
import { describe, expect, it } from "vitest";
import { AuthConfigError, loadAuthConfig } from "../../src/auth/config.js";

const URL_ = "postgres://runtime:pw-canary-77@127.0.0.1:1/none";
const good = { LEVYRAIL_ENV: "production", DATABASE_URL: URL_ };
/** No e-mail provider exists yet, so a deployed API runs with sign-ups off (deploy-spec §9). */
const DEPLOYED = {
  LEVYRAIL_SESSION_SECRET: "session-canary-".padEnd(40, "s"),
  LEVYRAIL_IP_HASH_KEY: "iphash-canary-".padEnd(40, "i"),
  LEVYRAIL_TRUSTED_PROXY_HOPS: "1",
  LEVYRAIL_SIGNUPS_ENABLED: "false",
};
const AUTH_URL = "postgres://auth:pw-canary-88@127.0.0.1:1/none";
/** Development with sign-in on: the only place the fake sender and the fake check may run. */
const DEV = {
  ...good,
  LEVYRAIL_ENV: "development",
  LEVYRAIL_SESSION_SECRET: DEPLOYED.LEVYRAIL_SESSION_SECRET,
  LEVYRAIL_IP_HASH_KEY: DEPLOYED.LEVYRAIL_IP_HASH_KEY,
  LEVYRAIL_APP_ORIGIN: "http://localhost:5173",
  LEVYRAIL_EMAIL_PROVIDER: "fake",
  LEVYRAIL_HUMAN_CHECK: "turnstile",
  LEVYRAIL_TURNSTILE_SECRET: "turnstile-canary-".padEnd(40, "t"),
};

describe("sign-in settings at start-up (ADR-005 §2.13, ADR-005a)", () => {
  const deployed = { ...good, ...DEPLOYED };
  const diagnostic = (env: Record<string, string | undefined>): string => {
    try {
      loadAuthConfig(env, checkRuntimeEnv(env).env, env.DATABASE_URL ?? "");
      return "accepted";
    } catch (e) {
      expect(e).toBeInstanceOf(AuthConfigError);
      return (e as Error).message;
    }
  };
  const refusedAll = (cases: [Record<string, string | undefined>, RegExp][]) => {
    for (const [env, pattern] of cases) {
      const text = diagnostic(env);
      expect(text).toMatch(pattern);
      expect(text).not.toMatch(/canary/);
    }
  };

  it("secrets, hops and limits are refused in every environment; a value is never printed", () => {
    expect(diagnostic(deployed)).toBe("accepted");
    refusedAll([
      [{ ...deployed, LEVYRAIL_SESSION_SECRET: undefined }, /LEVYRAIL_SESSION_SECRET/],
      [{ ...deployed, LEVYRAIL_SESSION_SECRET: "canary-short" }, /LEVYRAIL_SESSION_SECRET/],
      [{ ...deployed, LEVYRAIL_IP_HASH_KEY: undefined }, /LEVYRAIL_IP_HASH_KEY/],
      [{ ...deployed, LEVYRAIL_IP_HASH_KEY: DEPLOYED.LEVYRAIL_SESSION_SECRET }, /must differ/],
      // Behind a proxy the default 0 would make every client one bucket: the operator says it.
      [{ ...deployed, LEVYRAIL_TRUSTED_PROXY_HOPS: undefined }, /LEVYRAIL_TRUSTED_PROXY_HOPS must/],
      [{ ...deployed, LEVYRAIL_TRUSTED_PROXY_HOPS: "" }, /LEVYRAIL_TRUSTED_PROXY_HOPS/],
      [{ ...deployed, LEVYRAIL_TRUSTED_PROXY_HOPS: "9" }, /LEVYRAIL_TRUSTED_PROXY_HOPS/],
      [{ ...deployed, LEVYRAIL_RL_IP_PER_MIN: "0" }, /LEVYRAIL_RL_IP_PER_MIN/],
      [{ ...deployed, LEVYRAIL_RL_PUBLIC_IP_PER_MIN: "100001" }, /LEVYRAIL_RL_PUBLIC_IP_PER_MIN/],
      [{ ...deployed, LEVYRAIL_RL_MAGIC_IP_PER_HOUR: "x" }, /LEVYRAIL_RL_MAGIC_IP_PER_HOUR/],
      [{ ...deployed, LEVYRAIL_SIGNUPS_ENABLED: "no" }, /LEVYRAIL_SIGNUPS_ENABLED/],
    ]);
    expect(
      loadAuthConfig({ ...DEV, LEVYRAIL_TRUSTED_PROXY_HOPS: undefined }, "development", URL_),
    ).toMatchObject({ trustedProxyHops: 0 });
  });

  it("with sign-ups off nothing of sign-in is read: no provider, origin or auth pool", () => {
    const off = loadAuthConfig(
      { ...deployed, LEVYRAIL_EMAIL_PROVIDER: "fake", LEVYRAIL_APP_ORIGIN: "REPLACE_ME" },
      "production",
      URL_,
    );
    expect(off.signIn).toBeNull();
    // The fake human check is a development tool whatever the switch says (ADR-005 §2.6; C6
    // review of #346, note 2).
    for (const LEVYRAIL_ENV of ["staging", "production"])
      refusedAll([
        [
          { ...deployed, LEVYRAIL_ENV, LEVYRAIL_HUMAN_CHECK: "fake" },
          /LEVYRAIL_HUMAN_CHECK=fake is allowed only in development/,
        ],
        [{ ...deployed, LEVYRAIL_ENV, LEVYRAIL_HUMAN_CHECK: "nope" }, /LEVYRAIL_HUMAN_CHECK/],
      ]);
  });

  it("outside development the fake and console senders and the fake human check are refused", () => {
    for (const LEVYRAIL_ENV of ["staging", "production"]) {
      const on = {
        ...DEV,
        LEVYRAIL_ENV,
        LEVYRAIL_TRUSTED_PROXY_HOPS: "1",
        LEVYRAIL_APP_ORIGIN: "https://app.example.com",
        DATABASE_URL_AUTH: AUTH_URL,
      };
      refusedAll([
        [on, /LEVYRAIL_EMAIL_PROVIDER=fake is allowed only in development/],
        [
          { ...on, LEVYRAIL_EMAIL_PROVIDER: "console" },
          /LEVYRAIL_EMAIL_PROVIDER=console is allowed only in development/,
        ],
        [
          { ...on, LEVYRAIL_HUMAN_CHECK: "fake" },
          /LEVYRAIL_HUMAN_CHECK=fake is allowed only in development/,
        ],
      ]);
    }
    // No real provider exists yet: the auth-URL refusals cannot be reached outside development
    // through an accepted provider; they are shown in development below.
  });

  it("with sign-in on: origin, provider, human check and Turnstile secret", () => {
    expect(diagnostic(DEV)).toBe("accepted");
    refusedAll([
      [{ ...DEV, LEVYRAIL_APP_ORIGIN: undefined }, /LEVYRAIL_APP_ORIGIN/],
      [{ ...DEV, LEVYRAIL_APP_ORIGIN: "http://localhost:5173/" }, /LEVYRAIL_APP_ORIGIN/],
      [{ ...DEV, LEVYRAIL_APP_ORIGIN: "http://localhost:5173/app" }, /LEVYRAIL_APP_ORIGIN/],
      [{ ...DEV, LEVYRAIL_APP_ORIGIN: "http://LOCALHOST:5173" }, /LEVYRAIL_APP_ORIGIN/],
      [{ ...DEV, LEVYRAIL_APP_ORIGIN: "https://app.example.com:443" }, /LEVYRAIL_APP_ORIGIN/],
      [{ ...DEV, LEVYRAIL_APP_ORIGIN: "https://u:canary@app.example.com" }, /LEVYRAIL_APP_ORIGIN/],
      [{ ...DEV, LEVYRAIL_APP_ORIGIN: "ftp://app.example.com" }, /must be https/],
      [{ ...DEV, LEVYRAIL_EMAIL_PROVIDER: undefined }, /LEVYRAIL_EMAIL_PROVIDER/],
      [{ ...DEV, LEVYRAIL_EMAIL_PROVIDER: "smtp" }, /LEVYRAIL_EMAIL_PROVIDER/],
      [{ ...DEV, LEVYRAIL_HUMAN_CHECK: "nope" }, /LEVYRAIL_HUMAN_CHECK/],
      [{ ...DEV, LEVYRAIL_TURNSTILE_SECRET: undefined }, /LEVYRAIL_TURNSTILE_SECRET/],
      // ADR-005 §2.13: a secret shorter than 32 bytes.
      [
        { ...DEV, LEVYRAIL_TURNSTILE_SECRET: "turnstile-canary-0123456789" },
        /LEVYRAIL_TURNSTILE_SECRET/,
      ],
    ]);
    expect(
      loadAuthConfig({ ...DEV, LEVYRAIL_HUMAN_CHECK: "fake" }, "development", URL_).signIn,
    ).toMatchObject({ humanCheck: { kind: "fake" }, authDatabaseUrl: null });
    expect(loadAuthConfig(DEV, "development", URL_).signIn).toMatchObject({
      humanCheck: { kind: "turnstile", hostname: "localhost" },
    });
  });

  it("the auth URL must name another login role than DATABASE_URL, however it is spelled", () => {
    const dev = { ...DEV, LEVYRAIL_HUMAN_CHECK: "fake" };
    expect(
      loadAuthConfig({ ...dev, DATABASE_URL_AUTH: AUTH_URL }, "development", URL_).signIn,
    ).toMatchObject({ authDatabaseUrl: AUTH_URL });
    refusedAll([
      // The same role as DATABASE_URL (`runtime`), spelled differently.
      [
        { ...dev, DATABASE_URL_AUTH: "postgresql://runtime:pw-canary-77@127.0.0.1:1/none" },
        /DATABASE_URL_AUTH must name another role/,
      ],
      [
        { ...dev, DATABASE_URL_AUTH: `${URL_}?sslmode=require` },
        /DATABASE_URL_AUTH must name another role/,
      ],
      [{ ...dev, DATABASE_URL_AUTH: "postgres://runtime:x@other/d" }, /must name another role/],
      // The role given as a parameter, on either URL (C6 review of #346, note 1).
      [
        { ...dev, DATABASE_URL_AUTH: "postgres://127.0.0.1/none?user=runtime&password=canary" },
        /must name another role/,
      ],
      [
        { ...dev, DATABASE_URL_AUTH: "postgres://auth:canary@127.0.0.1/none?user=runtime" },
        /must name another role/,
      ],
      [
        {
          ...dev,
          DATABASE_URL: "postgres://127.0.0.1/none?user=auth&password=canary",
          DATABASE_URL_AUTH: AUTH_URL,
        },
        /must name another role/,
      ],
      [{ ...dev, DATABASE_URL_AUTH: " " }, /DATABASE_URL_AUTH must be a postgres/],
      [{ ...dev, DATABASE_URL_AUTH: "https://auth:canary@h/d" }, /DATABASE_URL_AUTH must be/],
      [{ ...dev, DATABASE_URL_AUTH: "postgres://127.0.0.1/none" }, /DATABASE_URL_AUTH must be/],
      // One URL in development: an `options` in it would replace the pool's `role=`.
      [
        { ...dev, DATABASE_URL: `${URL_}?options=-c%20search_path%3Dx` },
        /DATABASE_URL must not carry options/,
      ],
    ]);
    // Equal URLs in development are the one-URL case: the pool sets the role itself.
    expect(
      loadAuthConfig({ ...dev, DATABASE_URL_AUTH: URL_ }, "development", URL_).signIn,
    ).toMatchObject({ authDatabaseUrl: null });
  });
});
