// F2 §2 / spec §6: `LEVYRAIL_TELEGRAM_WEBHOOK_SECRET` is the value Telegram sends back in
// `X-Telegram-Bot-Api-Secret-Token` (it is set with `setWebhook(secret_token)`). Absent: the
// webhook route is not registered. Present: the characters Telegram allows (A-Z a-z 0-9 _ -, 1 to
// 256) and at least 32 of them, never equal to another secret of the process, never echoed.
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
const hex32 = "ab".repeat(32); // `openssl rand -hex 32`
const chatKey = Buffer.alloc(32, 7).toString("base64");
// The webhook redeems link codes with the chat key, so the two are given together.
const load = (extra: Record<string, string>) =>
  loadAuthConfig({ ...deployed, LEVYRAIL_CHAT_CODE_KEY: chatKey, ...extra }, "production", URL_);

describe("LEVYRAIL_TELEGRAM_WEBHOOK_SECRET", () => {
  it("is absent by default: no webhook secret, so the webhook route is not registered", () => {
    expect(load({}).telegramWebhookSecret).toBeNull();
  });

  it("is read as typed", () => {
    expect(load({ LEVYRAIL_TELEGRAM_WEBHOOK_SECRET: hex32 }).telegramWebhookSecret).toBe(hex32);
  });

  it("accepts letters, digits, underscore and hyphen, 32 to 256 of them", () => {
    for (const ok of ["A".repeat(32), "a_B-9".repeat(10), "x".repeat(256)])
      expect(load({ LEVYRAIL_TELEGRAM_WEBHOOK_SECRET: ok }).telegramWebhookSecret).toBe(ok);
  });

  it.each([
    ["empty", ""],
    ["blank", "   "],
    ["31 characters", "t".repeat(31)],
    ["257 characters", "t".repeat(257)],
    // Render's generator makes base64, which Telegram's setWebhook refuses: `+`, `/` and `=`.
    ["base64 with a plus", `tg-canary-${"+".repeat(30)}`],
    ["base64 padding", `${"t".repeat(43)}=`],
    ["a space inside", `tg-canary ${"t".repeat(30)}`],
    ["a line break", `${"t".repeat(40)}\n`],
  ])("refuses %s, naming the variable and never the value", (_n, v) => {
    let message = "";
    try {
      load({ LEVYRAIL_TELEGRAM_WEBHOOK_SECRET: v });
    } catch (e) {
      expect(e).toBeInstanceOf(AuthConfigError);
      message = (e as Error).message;
    }
    expect(message).toMatch(/LEVYRAIL_TELEGRAM_WEBHOOK_SECRET/);
    expect(message).not.toMatch(/canary/);
  });

  it("refuses a secret without the chat key: the webhook would never be registered", () => {
    expect(() =>
      loadAuthConfig({ ...deployed, LEVYRAIL_TELEGRAM_WEBHOOK_SECRET: hex32 }, "production", URL_),
    ).toThrow(/LEVYRAIL_TELEGRAM_WEBHOOK_SECRET needs LEVYRAIL_CHAT_CODE_KEY/);
  });

  it("refuses a value equal to another secret of the process, without echoing it", () => {
    const pepper = "p".repeat(40);
    for (const env of [
      { LEVYRAIL_SESSION_SECRET: hex32 },
      { LEVYRAIL_IP_HASH_KEY: hex32 },
      { LEVYRAIL_API_KEY_PEPPER: hex32 },
      { LEVYRAIL_CHAT_CODE_KEY: hex32 },
    ]) {
      let message = "";
      try {
        load({ LEVYRAIL_API_KEY_PEPPER: pepper, ...env, LEVYRAIL_TELEGRAM_WEBHOOK_SECRET: hex32 });
      } catch (e) {
        expect(e).toBeInstanceOf(AuthConfigError);
        message = (e as Error).message;
      }
      expect(message, JSON.stringify(Object.keys(env))).toMatch(
        /LEVYRAIL_TELEGRAM_WEBHOOK_SECRET must differ/,
      );
      expect(message).not.toContain(hex32);
    }
  });
});
