// The sign-in, session and rate-limit settings (ADR-005 §2.13, ADR-005a; docs/lev-005/deploy-spec.md
// §4, §9): read once at start-up, refused before anything is opened, and no value in a message.
import { type RuntimeEnv, checkRuntimeEnv } from "@levyrail/contracts";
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
/** Development with sign-in on. */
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
      [{ ...deployed, LEVYRAIL_FREE_MAX_KEYS: "0" }, /LEVYRAIL_FREE_MAX_KEYS/],
      [{ ...deployed, LEVYRAIL_FREE_MAX_KEYS: "1001" }, /LEVYRAIL_FREE_MAX_KEYS/],
      [{ ...deployed, LEVYRAIL_FREE_MAX_KEYS: "3.5" }, /LEVYRAIL_FREE_MAX_KEYS/],
    ]);
    // ADR-005 §2.9: unrevoked keys per org, default 10.
    expect(loadAuthConfig(deployed, "production", URL_).limits.maxLiveKeys).toBe(10);
    expect(
      loadAuthConfig({ ...deployed, LEVYRAIL_FREE_MAX_KEYS: "3" }, "production", URL_).limits
        .maxLiveKeys,
    ).toBe(3);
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
    // Production refuses the fake human check whatever the switch says (ADR-005 §8 item 2; C6
    // review of #346, note 2); an unknown value is refused everywhere.
    refusedAll([
      [
        { ...deployed, LEVYRAIL_HUMAN_CHECK: "fake" },
        /LEVYRAIL_HUMAN_CHECK=fake is allowed only in development/,
      ],
      [{ ...deployed, LEVYRAIL_HUMAN_CHECK: "nope" }, /LEVYRAIL_HUMAN_CHECK/],
      [
        { ...deployed, LEVYRAIL_ENV: "staging", LEVYRAIL_HUMAN_CHECK: "nope" },
        /LEVYRAIL_HUMAN_CHECK/,
      ],
    ]);
    expect(diagnostic({ ...deployed, LEVYRAIL_ENV: "staging", LEVYRAIL_HUMAN_CHECK: "fake" })).toBe(
      "accepted",
    );
  });

  /** A deployed environment with sign-in on and everything else in order. */
  const deployedOn = (LEVYRAIL_ENV: string) => ({
    ...DEV,
    LEVYRAIL_ENV,
    LEVYRAIL_TRUSTED_PROXY_HOPS: "1",
    LEVYRAIL_APP_ORIGIN: "https://app.example.com",
    DATABASE_URL_AUTH: AUTH_URL,
  });

  it("production refuses the fake and console senders and the fake human check; staging refuses console", () => {
    const on = deployedOn("production");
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
    // ADR-005 §8 item 2: `console` prints sign-in links into the log and stays development only.
    refusedAll([
      [
        { ...deployedOn("staging"), LEVYRAIL_EMAIL_PROVIDER: "console" },
        /LEVYRAIL_EMAIL_PROVIDER=console is allowed only in development/,
      ],
    ]);
  });

  it("staging accepts the fake sender and the fake human check (ADR-005 §8 item 2)", () => {
    const staging = deployedOn("staging");
    expect(diagnostic(staging)).toBe("accepted");
    expect(
      loadAuthConfig({ ...staging, LEVYRAIL_HUMAN_CHECK: "fake" }, "staging", URL_).signIn,
    ).toMatchObject({
      email: { provider: "fake" },
      humanCheck: { kind: "fake" },
      authDatabaseUrl: AUTH_URL,
    });
    // Nothing else of a deployed environment is relaxed with them: https and the auth role stay.
    refusedAll([
      [{ ...staging, DATABASE_URL_AUTH: undefined }, /DATABASE_URL_AUTH is required/],
      [{ ...staging, DATABASE_URL_AUTH: URL_ }, /DATABASE_URL_AUTH must name another role/],
      [{ ...staging, LEVYRAIL_APP_ORIGIN: "http://localhost:5173" }, /must be https/],
      [{ ...staging, LEVYRAIL_TRUSTED_PROXY_HOPS: undefined }, /LEVYRAIL_TRUSTED_PROXY_HOPS must/],
    ]);
  });

  it("the fakes are allowed by name: an unset or unknown environment refuses them", () => {
    // Unset LEVYRAIL_ENV is production (checkRuntimeEnv).
    const unset = { ...deployedOn("production"), LEVYRAIL_ENV: undefined };
    refusedAll([
      [unset, /LEVYRAIL_EMAIL_PROVIDER=fake is allowed only in development/],
      [
        { ...unset, LEVYRAIL_EMAIL_PROVIDER: "console", LEVYRAIL_HUMAN_CHECK: "fake" },
        /LEVYRAIL_HUMAN_CHECK=fake is allowed only in development/,
      ],
    ]);
    // A mode added to RUNTIME_ENVS later gets no fake until it is named here (default deny).
    const preview = "preview" as RuntimeEnv;
    const on = deployedOn("preview");
    expect(() => loadAuthConfig(on, preview, URL_)).toThrow(/LEVYRAIL_EMAIL_PROVIDER=fake/);
    expect(() =>
      loadAuthConfig(
        { ...on, LEVYRAIL_EMAIL_PROVIDER: "console", LEVYRAIL_HUMAN_CHECK: "fake" },
        preview,
        URL_,
      ),
    ).toThrow(/LEVYRAIL_HUMAN_CHECK=fake/);
  });

  it("the end-to-end set-up of staging: outbox sender, fake human check, no Turnstile secret", () => {
    const e2e = {
      ...deployedOn("staging"),
      LEVYRAIL_EMAIL_PROVIDER: "outbox",
      LEVYRAIL_E2E_SECRET: "e2e-canary-".padEnd(40, "e"),
      LEVYRAIL_HUMAN_CHECK: "fake",
      LEVYRAIL_TURNSTILE_SECRET: undefined,
    };
    expect(loadAuthConfig(e2e, "staging", URL_).signIn).toMatchObject({
      email: { provider: "outbox" },
      humanCheck: { kind: "fake" },
    });
    refusedAll([[{ ...e2e, LEVYRAIL_ENV: "production" }, /LEVYRAIL_E2E_SECRET must not be set/]]);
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

  it("the sign-up throttle and the sample budget limit: defaults 5 and 5 USD, a bigint, refused when wrong (ADR-005 §2.2)", () => {
    expect(loadAuthConfig(DEV, "development", URL_).signIn).toMatchObject({
      signupsPerIpDay: 5,
      freeBudgetMicros: 5_000_000n,
    });
    expect(
      loadAuthConfig(
        { ...DEV, LEVYRAIL_SIGNUPS_PER_IP_DAY: "3", LEVYRAIL_FREE_BUDGET_MICROS: "2500000" },
        "development",
        URL_,
      ).signIn,
    ).toMatchObject({ signupsPerIpDay: 3, freeBudgetMicros: 2_500_000n });
    // More than a JS number holds exactly: still a bigint, never rounded.
    expect(
      loadAuthConfig(
        { ...DEV, LEVYRAIL_FREE_BUDGET_MICROS: "900719925474099" },
        "development",
        URL_,
      ).signIn?.freeBudgetMicros,
    ).toBe(900_719_925_474_099n);
    // The verify route's own per-IP hourly limit (ADR-005 §2.5): 30 unless set.
    expect(loadAuthConfig(DEV, "development", URL_).limits.verifyIpPerHour).toBe(30);
    expect(
      loadAuthConfig({ ...DEV, LEVYRAIL_RL_VERIFY_IP_PER_HOUR: "7" }, "development", URL_).limits
        .verifyIpPerHour,
    ).toBe(7);
    refusedAll([
      [{ ...DEV, LEVYRAIL_RL_VERIFY_IP_PER_HOUR: "0" }, /LEVYRAIL_RL_VERIFY_IP_PER_HOUR/],
      [{ ...DEV, LEVYRAIL_SIGNUPS_PER_IP_DAY: "0" }, /LEVYRAIL_SIGNUPS_PER_IP_DAY/],
      [{ ...DEV, LEVYRAIL_SIGNUPS_PER_IP_DAY: "-1" }, /LEVYRAIL_SIGNUPS_PER_IP_DAY/],
      [{ ...DEV, LEVYRAIL_SIGNUPS_PER_IP_DAY: "2.5" }, /LEVYRAIL_SIGNUPS_PER_IP_DAY/],
      [{ ...DEV, LEVYRAIL_FREE_BUDGET_MICROS: "0" }, /LEVYRAIL_FREE_BUDGET_MICROS/],
      [{ ...DEV, LEVYRAIL_FREE_BUDGET_MICROS: "5.0" }, /LEVYRAIL_FREE_BUDGET_MICROS/],
      [{ ...DEV, LEVYRAIL_FREE_BUDGET_MICROS: "1e6" }, /LEVYRAIL_FREE_BUDGET_MICROS/],
      [{ ...DEV, LEVYRAIL_FREE_BUDGET_MICROS: "$5" }, /LEVYRAIL_FREE_BUDGET_MICROS/],
      [{ ...DEV, LEVYRAIL_FREE_BUDGET_MICROS: "9999999999999999" }, /LEVYRAIL_FREE_BUDGET_MICROS/],
    ]);
    // With sign-ups off neither is read (nothing of sign-in is).
    expect(
      loadAuthConfig(
        {
          ...good,
          ...DEPLOYED,
          LEVYRAIL_SIGNUPS_PER_IP_DAY: "x",
          LEVYRAIL_FREE_BUDGET_MICROS: "x",
        },
        "production",
        URL_,
      ).signIn,
    ).toBeNull();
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
      // pg takes the last `user` parameter, and an empty one falls back to the userinfo
      // (independent review of the wiring, findings 1 and 2).
      [
        { ...dev, DATABASE_URL_AUTH: "postgres://x:canary@127.0.0.1/none?user=auth&user=runtime" },
        /must name another role/,
      ],
      [
        { ...dev, DATABASE_URL_AUTH: "postgres://runtime:canary@127.0.0.1/none?user=" },
        /must name another role/,
      ],
      [
        {
          ...dev,
          DATABASE_URL: "postgres://auth:canary@127.0.0.1/none?user=",
          DATABASE_URL_AUTH: AUTH_URL,
        },
        /must name another role/,
      ],
      // A role that cannot be read cannot be compared: refused, not waved through.
      [
        { ...dev, DATABASE_URL: "postgres://127.0.0.1/none", DATABASE_URL_AUTH: AUTH_URL },
        /DATABASE_URL must name its role/,
      ],
      // The development pool sets its role through `options`; pg decodes the key (finding 3).
      [
        {
          ...dev,
          DATABASE_URL: "postgres://runtime:canary@127.0.0.1/none?%6Fptions=-c%20role%3Dx",
        },
        /DATABASE_URL must not carry options/,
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
