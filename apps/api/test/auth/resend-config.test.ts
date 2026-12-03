// The real e-mail provider at start-up (ADR-005 §8 item 6): `LEVYRAIL_EMAIL_PROVIDER=resend` needs
// a well-formed key and sender address, refuses to start otherwise, never prints a value, and the
// running server's sender is the Resend one. No test here reaches the network: `fetch` is replaced.
import { type RuntimeEnv, checkRuntimeEnv } from "@levyrail/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuthConfigError, loadAuthConfig } from "../../src/auth/config.js";
import { EmailSendError, RESEND_ENDPOINT } from "../../src/auth/resend-sender.js";
import { emailSender } from "../../src/main.js";

const URL_ = "postgres://runtime:pw-canary-77@127.0.0.1:1/none";
const AUTH_URL = "postgres://auth:pw-canary-88@127.0.0.1:1/none";
const KEY = "re_canary_".padEnd(36, "k");
const FROM = "login@mail.example.com";
const BASE = {
  DATABASE_URL: URL_,
  DATABASE_URL_AUTH: AUTH_URL,
  LEVYRAIL_SESSION_SECRET: "session-canary-".padEnd(40, "s"),
  LEVYRAIL_IP_HASH_KEY: "iphash-canary-".padEnd(40, "i"),
  LEVYRAIL_TRUSTED_PROXY_HOPS: "1",
  LEVYRAIL_APP_ORIGIN: "https://app.example.com",
  LEVYRAIL_HUMAN_CHECK: "turnstile",
  LEVYRAIL_TURNSTILE_SECRET: "turnstile-canary-".padEnd(40, "t"),
  LEVYRAIL_EMAIL_PROVIDER: "resend",
  LEVYRAIL_RESEND_API_KEY: KEY,
  LEVYRAIL_EMAIL_FROM: FROM,
};
type TestEnv = Record<string, string | undefined>;
const inMode = (mode: RuntimeEnv, extra: TestEnv = {}): TestEnv => ({
  ...BASE,
  LEVYRAIL_ENV: mode,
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
const MODES: readonly RuntimeEnv[] = ["development", "staging", "production"];

describe("LEVYRAIL_EMAIL_PROVIDER=resend at start-up (ADR-005 §8 item 6)", () => {
  it("is accepted in every environment and carries the key and the address", () => {
    for (const mode of MODES)
      expect(load(inMode(mode)).signIn?.email).toEqual({
        provider: "resend",
        apiKey: KEY,
        from: FROM,
      });
    expect(
      load(inMode("production", { LEVYRAIL_EMAIL_FROM: "Levyrail <login@mail.example.com>" }))
        .signIn?.email,
    ).toMatchObject({ from: "Levyrail <login@mail.example.com>" });
  });

  it("a missing or malformed key refuses the start, in every environment, without its value", () => {
    const bad: (string | undefined)[] = [
      undefined,
      "",
      "re_canary_short",
      `${KEY} `,
      ` ${KEY}`,
      `re_canary ${"k".repeat(30)}`,
      `${KEY}\n`,
      `${KEY}\r\nX-Canary: 1`,
      `"${KEY}"`.replace(/"/g, "“"),
      `re_canary_${"é".repeat(30)}`,
      `re_canary_${"k".repeat(300)}`,
    ];
    for (const mode of MODES)
      for (const key of bad) {
        const text = diagnostic(inMode(mode, { LEVYRAIL_RESEND_API_KEY: key }));
        expect(text, JSON.stringify(key)).toMatch(/^LEVYRAIL_RESEND_API_KEY must be set/);
        expect(text).not.toMatch(/canary/);
      }
  });

  it("the key is its own value: not the session, IP hash or Turnstile secret", () => {
    for (const name of [
      "LEVYRAIL_SESSION_SECRET",
      "LEVYRAIL_IP_HASH_KEY",
      "LEVYRAIL_TURNSTILE_SECRET",
    ] as const) {
      const text = diagnostic(inMode("production", { LEVYRAIL_RESEND_API_KEY: BASE[name] }));
      expect(text).toMatch(/^LEVYRAIL_RESEND_API_KEY must differ/);
      expect(text).not.toMatch(/canary/);
    }
    // Staging may also hold the outbox secret (ADR-005 §8 item 1), read or not.
    const e2e = "e2e-canary-".padEnd(40, "e");
    const text = diagnostic(
      inMode("staging", { LEVYRAIL_E2E_SECRET: e2e, LEVYRAIL_RESEND_API_KEY: e2e }),
    );
    expect(text).toMatch(/^LEVYRAIL_RESEND_API_KEY must differ/);
    expect(text).not.toMatch(/canary/);
  });

  it("a missing or malformed sender address refuses the start, without its value", () => {
    const bad: (string | undefined)[] = [
      undefined,
      "",
      "canary",
      "canary@localhost",
      "@mail.example.com",
      "login@mail.example.com ",
      " login@mail.example.com",
      "login@mail.example.com\r\nBcc: canary@evil.example",
      "login@mail.example.com, canary@evil.example",
      "Canary <login@mail.example.com>, canary@evil.example",
      "Canary <login@mail.example.com",
      "Canary login@mail.example.com>",
      "<login@mail.example.com>",
      'Canary "x" <login@mail.example.com>',
      "Canary <a@b.example> <login@mail.example.com>",
      "Canary\t<login@mail.example.com>",
      `${"c".repeat(64)} <login@mail.example.com>`,
      `login@${"canary.".repeat(40)}example.com`,
      // 203 characters of a well-formed address: over the cap of 200.
      `${"x".repeat(64)}@${"d".repeat(63)}.${"e".repeat(63)}.${"f".repeat(10)}`,
      // Shapes no mail server has: refused here, not as a failed send after the first sign-in.
      "..@-.-",
      "login.@mail.example.com",
      ".login@mail.example.com",
      "lo..gin@mail.example.com",
      "login@-mail.example.com",
      "login@mail-.example.com",
      "login@mail.example.c",
      "login@mail.example.123",
    ];
    for (const from of bad) {
      const text = diagnostic(inMode("staging", { LEVYRAIL_EMAIL_FROM: from }));
      expect(text, JSON.stringify(from)).toMatch(/^LEVYRAIL_EMAIL_FROM must be set/);
      expect(text).not.toMatch(/canary/i);
    }
  });

  it("with sign-ups off neither is read; with another provider neither is needed", () => {
    expect(
      diagnostic(
        inMode("production", {
          LEVYRAIL_SIGNUPS_ENABLED: "false",
          LEVYRAIL_RESEND_API_KEY: undefined,
          LEVYRAIL_EMAIL_FROM: undefined,
        }),
      ),
    ).toBe("accepted");
    expect(
      load(
        inMode("staging", {
          LEVYRAIL_EMAIL_PROVIDER: "fake",
          LEVYRAIL_RESEND_API_KEY: undefined,
          LEVYRAIL_EMAIL_FROM: undefined,
        }),
      ).signIn?.email,
    ).toEqual({ provider: "fake" });
  });

  it("the rules of every provider still hold: Turnstile secret, origin and auth URL", () => {
    const prod = (extra: TestEnv) => diagnostic(inMode("production", extra));
    expect(prod({ LEVYRAIL_TURNSTILE_SECRET: undefined })).toMatch(/LEVYRAIL_TURNSTILE_SECRET/);
    expect(prod({ LEVYRAIL_HUMAN_CHECK: "fake" })).toMatch(/LEVYRAIL_HUMAN_CHECK=fake/);
    expect(prod({ LEVYRAIL_APP_ORIGIN: "http://app.example.com" })).toMatch(/must be https/);
    expect(prod({ DATABASE_URL_AUTH: undefined })).toMatch(/DATABASE_URL_AUTH is required/);
  });
});

describe("the e-mail sender of a running server with resend", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });
  const message = { to: "ann@example.com", subject: "s", text: "link-canary" };
  const email = { provider: "resend", apiKey: KEY, from: FROM } as const;

  it("posts once to Resend with the configured key and address, and prints nothing", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return Promise.resolve(new Response(null, { status: 200 }));
    });
    const sender = emailSender(email, () => {
      throw new Error("resend prints nothing");
    });
    await sender.send(message);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(RESEND_ENDPOINT);
    expect(new Headers(calls[0]?.init.headers).get("authorization")).toBe(`Bearer ${KEY}`);
    expect(JSON.parse(calls[0]?.init.body as string)).toEqual({
      from: FROM,
      to: ["ann@example.com"],
      subject: "s",
      text: "link-canary",
    });
  });

  it("a failed send is not sent again and says nothing of the key (hard rule 5)", async () => {
    let n = 0;
    vi.stubGlobal("fetch", () => {
      n += 1;
      return Promise.resolve(new Response("canary", { status: 500 }));
    });
    const error = await emailSender(email)
      .send(message)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(EmailSendError);
    expect((error as Error).message).toBe("resend: answered 500");
    expect(n).toBe(1);
  });
});
