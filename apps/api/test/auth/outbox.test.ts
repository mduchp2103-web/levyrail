// ADR-005 §8 item 1 (founder answer 6 in #278): the `outbox` e-mail sender for the end-to-end
// test. Development and staging only; production can never have one. The sender keeps at most
// 100 messages for at most 15 minutes, in memory, and gives one address only its own message.
import { checkRuntimeEnv } from "@levyrail/contracts";
import { describe, expect, it } from "vitest";
import { AuthConfigError, loadAuthConfig } from "../../src/auth/config.js";
import { OutboxEmailSender } from "../../src/auth/email-sender.js";

const URL_ = "postgres://runtime:pw-canary-77@127.0.0.1:1/none";
const AUTH_URL = "postgres://auth:pw-canary-88@127.0.0.1:1/none";
const SESSION = "session-canary-".padEnd(40, "s");
const IP_KEY = "iphash-canary-".padEnd(40, "i");
const E2E = "e2e-canary-".padEnd(40, "e");
/** A deployed environment with sign-in on and the outbox sender; `LEVYRAIL_ENV` added per case. */
const OUTBOX = {
  DATABASE_URL: URL_,
  DATABASE_URL_AUTH: AUTH_URL,
  LEVYRAIL_SESSION_SECRET: SESSION,
  LEVYRAIL_IP_HASH_KEY: IP_KEY,
  LEVYRAIL_TRUSTED_PROXY_HOPS: "1",
  LEVYRAIL_APP_ORIGIN: "https://app.example.com",
  LEVYRAIL_HUMAN_CHECK: "turnstile",
  LEVYRAIL_TURNSTILE_SECRET: "turnstile-canary-".padEnd(40, "t"),
  LEVYRAIL_EMAIL_PROVIDER: "outbox",
  LEVYRAIL_E2E_SECRET: E2E,
};
type EnvMap = Record<string, string | undefined>;
const diagnostic = (env: EnvMap): string => {
  try {
    loadAuthConfig(env, checkRuntimeEnv(env).env, env.DATABASE_URL ?? "");
    return "accepted";
  } catch (e) {
    expect(e).toBeInstanceOf(AuthConfigError);
    return (e as Error).message;
  }
};
const refused = (env: EnvMap, pattern: RegExp) => {
  const text = diagnostic(env);
  expect(text).toMatch(pattern);
  expect(text).not.toMatch(/canary/);
};

describe("LEVYRAIL_EMAIL_PROVIDER=outbox at start-up (ADR-005 §8 item 1)", () => {
  it.each(["development", "staging"])("is accepted in %s, with its secret", (LEVYRAIL_ENV) => {
    const env = { ...OUTBOX, LEVYRAIL_ENV };
    expect(diagnostic(env)).toBe("accepted");
    expect(loadAuthConfig(env, checkRuntimeEnv(env).env, URL_).signIn?.email).toEqual({
      provider: "outbox",
      e2eSecret: E2E,
    });
  });

  it("is refused in production", () => {
    refused(
      { ...OUTBOX, LEVYRAIL_ENV: "production", LEVYRAIL_E2E_SECRET: undefined },
      /LEVYRAIL_EMAIL_PROVIDER=outbox is not allowed in production/,
    );
  });

  it.each(["development", "staging"])(
    "in %s is refused without a secret, with a short one, or with one that is another secret",
    (LEVYRAIL_ENV) => {
      const env = { ...OUTBOX, LEVYRAIL_ENV };
      refused({ ...env, LEVYRAIL_E2E_SECRET: undefined }, /LEVYRAIL_E2E_SECRET must be set/);
      refused({ ...env, LEVYRAIL_E2E_SECRET: "" }, /LEVYRAIL_E2E_SECRET must be set/);
      // 31 bytes.
      refused({ ...env, LEVYRAIL_E2E_SECRET: "canary-".padEnd(31, "x") }, /LEVYRAIL_E2E_SECRET/);
      refused({ ...env, LEVYRAIL_E2E_SECRET: SESSION }, /LEVYRAIL_E2E_SECRET must differ/);
      refused({ ...env, LEVYRAIL_E2E_SECRET: IP_KEY }, /LEVYRAIL_E2E_SECRET must differ/);
    },
  );

  it("production refuses LEVYRAIL_E2E_SECRET whenever it is present, also empty, whatever else is set", () => {
    const off = {
      DATABASE_URL: URL_,
      LEVYRAIL_ENV: "production",
      LEVYRAIL_SESSION_SECRET: SESSION,
      LEVYRAIL_IP_HASH_KEY: IP_KEY,
      LEVYRAIL_TRUSTED_PROXY_HOPS: "1",
      LEVYRAIL_SIGNUPS_ENABLED: "false",
    };
    expect(diagnostic(off)).toBe("accepted");
    const pattern = /LEVYRAIL_E2E_SECRET must not be set in production/;
    refused({ ...off, LEVYRAIL_E2E_SECRET: E2E }, pattern);
    refused({ ...off, LEVYRAIL_E2E_SECRET: "" }, pattern);
    refused({ ...OUTBOX, LEVYRAIL_ENV: "production" }, pattern);
    refused({ ...OUTBOX, LEVYRAIL_ENV: "production", LEVYRAIL_E2E_SECRET: "" }, pattern);
  });

  it("the refusals do not depend on the sign-ups switch (a variable copied from staging)", () => {
    const off = { ...OUTBOX, LEVYRAIL_SIGNUPS_ENABLED: "false" };
    refused(
      { ...off, LEVYRAIL_ENV: "production", LEVYRAIL_E2E_SECRET: undefined },
      /LEVYRAIL_EMAIL_PROVIDER=outbox is not allowed in production/,
    );
    for (const LEVYRAIL_ENV of ["development", "staging"]) {
      refused({ ...off, LEVYRAIL_ENV, LEVYRAIL_E2E_SECRET: undefined }, /LEVYRAIL_E2E_SECRET/);
      refused({ ...off, LEVYRAIL_ENV, LEVYRAIL_E2E_SECRET: SESSION }, /must differ/);
      expect(diagnostic({ ...off, LEVYRAIL_ENV })).toBe("accepted");
    }
  });

  it("the secret's length is counted in bytes", () => {
    const env = { ...OUTBOX, LEVYRAIL_ENV: "staging" };
    // 16 characters, 32 bytes.
    expect(diagnostic({ ...env, LEVYRAIL_E2E_SECRET: "é".repeat(16) })).toBe("accepted");
    // 31 bytes in 16 characters.
    refused({ ...env, LEVYRAIL_E2E_SECRET: `${"é".repeat(15)}x` }, /LEVYRAIL_E2E_SECRET/);
  });

  it("another provider carries no e2e secret, so no outbox route can be built from it", () => {
    const env = {
      ...OUTBOX,
      LEVYRAIL_ENV: "development",
      LEVYRAIL_APP_ORIGIN: "http://localhost:5173",
      LEVYRAIL_EMAIL_PROVIDER: "fake",
    };
    expect(loadAuthConfig(env, "development", URL_).signIn?.email).toEqual({ provider: "fake" });
  });
});

describe("OutboxEmailSender (ADR-005 §8 item 1)", () => {
  const T0 = Date.parse("2026-11-30T08:00:00.000Z");
  const MINUTE = 60_000;
  const setup = () => {
    // `ms` drives both clocks; `wallOffset` moves only the wall clock (an NTP step).
    const clock = { ms: T0, wallOffset: 0 };
    const outbox = new OutboxEmailSender(
      () => new Date(clock.ms + clock.wallOffset),
      () => clock.ms,
    );
    return { clock, outbox };
  };
  const mail = (to: string, text: string) => ({ to, subject: "s", text });

  it("gives an address its newest message, with the time it was kept, and reading consumes nothing", async () => {
    const { clock, outbox } = setup();
    await outbox.send(mail("ann@example.com", "first"));
    clock.ms += 1000;
    await outbox.send(mail("ann@example.com", "second"));
    const expected = {
      to: "ann@example.com",
      subject: "s",
      text: "second",
      createdAt: new Date(T0 + 1000),
    };
    expect(outbox.newestFor("ann@example.com")).toEqual(expected);
    expect(outbox.newestFor("ann@example.com")).toEqual(expected);
  });

  it("never returns another address's message", async () => {
    const { outbox } = setup();
    await outbox.send(mail("ann@example.com", "for ann"));
    await outbox.send(mail("bob@example.com", "for bob"));
    expect(outbox.newestFor("ann@example.com")?.text).toBe("for ann");
    expect(outbox.newestFor("bob@example.com")?.text).toBe("for bob");
    for (const other of ["carl@example.com", "ann@example.org", "nn@example.com", "", "@", "%"])
      expect(outbox.newestFor(other)).toBeUndefined();
  });

  it("matches the address as §2.1 normalises it, and nothing looser", async () => {
    const { outbox } = setup();
    await outbox.send(mail(" Ann+Tag@Example.COM", "x"));
    expect(outbox.newestFor("ann+tag@example.com")?.text).toBe("x");
    expect(outbox.newestFor("  ANN+tag@Example.com ")?.to).toBe("ann+tag@example.com");
    expect(outbox.newestFor("ann@example.com")).toBeUndefined();
  });

  it("keeps a message for 15 minutes and not a millisecond longer", async () => {
    const { clock, outbox } = setup();
    await outbox.send(mail("ann@example.com", "x"));
    clock.ms = T0 + 15 * MINUTE - 1;
    expect(outbox.newestFor("ann@example.com")?.text).toBe("x");
    clock.ms = T0 + 15 * MINUTE;
    expect(outbox.newestFor("ann@example.com")).toBeUndefined();
    expect(outbox.size).toBe(0);
  });

  it("keeps at most 100 messages: the oldest goes first", async () => {
    const { clock, outbox } = setup();
    for (let i = 0; i < 101; i++) {
      clock.ms += 1;
      await outbox.send(mail(`u${String(i)}@example.com`, String(i)));
    }
    expect(outbox.size).toBe(100);
    expect(outbox.newestFor("u0@example.com")).toBeUndefined();
    expect(outbox.newestFor("u1@example.com")?.text).toBe("1");
    expect(outbox.newestFor("u100@example.com")?.text).toBe("100");
  });

  it("expired messages are dropped on send too, so memory does not depend on anyone reading", async () => {
    const { clock, outbox } = setup();
    for (let i = 0; i < 50; i++) await outbox.send(mail(`u${String(i)}@example.com`, "old"));
    clock.ms = T0 + 15 * MINUTE;
    await outbox.send(mail("new@example.com", "new"));
    // `size` counts what is held and drops nothing itself.
    expect(outbox.size).toBe(1);
  });

  it("the 15 minutes do not follow a wall clock that is set back", async () => {
    const { clock, outbox } = setup();
    await outbox.send(mail("ann@example.com", "x"));
    clock.ms = T0 + 15 * MINUTE;
    clock.wallOffset = -60 * MINUTE;
    expect(outbox.newestFor("ann@example.com")).toBeUndefined();
  });

  it("what a reader does to the answer does not change what is kept", async () => {
    const { clock, outbox } = setup();
    await outbox.send(mail("ann@example.com", "x"));
    outbox.newestFor("ann@example.com")?.createdAt.setTime(T0 + 365 * 24 * 60 * MINUTE);
    expect(outbox.newestFor("ann@example.com")?.createdAt).toEqual(new Date(T0));
    clock.ms = T0 + 15 * MINUTE;
    expect(outbox.newestFor("ann@example.com")).toBeUndefined();
  });

  it("a message to something that is not an address is not kept", async () => {
    const { outbox } = setup();
    await outbox.send(mail("not an address", "x"));
    expect(outbox.size).toBe(0);
  });
});
