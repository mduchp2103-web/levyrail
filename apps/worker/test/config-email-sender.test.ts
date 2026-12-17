// ADR-027 §2.5 (worker wiring): the weekly e-mail sender is opt-in (`LEVYRAIL_EMAIL_PROVIDER=resend`)
// and a half or wrong configuration refuses start-up; no message carries the key.
import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "../src/index.js";

const KEY = "re_abcdefghijklmnop1234";
const ok = {
  LEVYRAIL_EMAIL_PROVIDER: "resend",
  LEVYRAIL_RESEND_API_KEY: KEY,
  LEVYRAIL_EMAIL_FROM: "Levyrail <login@mail.example.com>",
  LEVYRAIL_APP_ORIGIN: "https://app.example.com",
};
const thrown = (env: Record<string, string>) => {
  try {
    loadConfig(env);
  } catch (e) {
    return e;
  }
  return undefined;
};

describe("config: the weekly e-mail sender", () => {
  it("is off unless the provider is resend, and then reads nothing else", () => {
    for (const p of [undefined, "", "outbox", "fake", "console"])
      expect(
        loadConfig({ ...(p === undefined ? {} : { LEVYRAIL_EMAIL_PROVIDER: p }) }).emailSender,
      ).toBeNull();
  });
  it("refuses an unknown provider and a key or sender set without resend, naming the variable only", () => {
    for (const env of [
      { LEVYRAIL_EMAIL_PROVIDER: "Resend" },
      { LEVYRAIL_EMAIL_PROVIDER: "resend " },
      { LEVYRAIL_RESEND_API_KEY: KEY },
      { LEVYRAIL_EMAIL_PROVIDER: "fake", LEVYRAIL_EMAIL_FROM: "login@mail.example.com" },
    ]) {
      const e = thrown(env);
      expect(e).toBeInstanceOf(ConfigError);
      expect((e as Error).message).not.toContain(KEY);
    }
  });
  it("with resend, takes the key, the sender and the dashboard origin", () => {
    expect(loadConfig(ok).emailSender).toEqual({
      apiKey: KEY,
      from: "Levyrail <login@mail.example.com>",
      appOrigin: "https://app.example.com",
    });
    expect(
      loadConfig({ ...ok, LEVYRAIL_EMAIL_FROM: "login@mail.example.com" }).emailSender?.from,
    ).toBe("login@mail.example.com");
  });
  it("refuses start-up when one is missing or wrong, and the message never holds the key", () => {
    for (const bad of [
      { LEVYRAIL_RESEND_API_KEY: "" },
      { LEVYRAIL_RESEND_API_KEY: "short" },
      { LEVYRAIL_RESEND_API_KEY: "has a space in it, long enough" },
      { LEVYRAIL_EMAIL_FROM: "" },
      { LEVYRAIL_EMAIL_FROM: "not an address" },
      { LEVYRAIL_APP_ORIGIN: "" },
      { LEVYRAIL_APP_ORIGIN: "http://app.example.com" },
      { LEVYRAIL_APP_ORIGIN: "https://app.example.com/" },
    ]) {
      const e = thrown({ ...ok, ...bad });
      expect(e).toBeInstanceOf(ConfigError);
      expect((e as Error).message).not.toContain(KEY);
    }
  });
});
