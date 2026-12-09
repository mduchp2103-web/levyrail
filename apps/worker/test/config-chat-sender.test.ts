// F2 spec §5 (worker wiring): the bot token and the dashboard origin come from the environment
// only; a half or wrong configuration refuses start-up and no message carries the token.
import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "../src/index.js";
import { startupDiagnostic } from "../src/main.js";

const TOKEN = "123456789:AAH0bcdefGhIJKlmNoPQRsTUVwxyZ-12345";
const thrown = (env: Record<string, string>) => {
  try {
    loadConfig(env);
  } catch (e) {
    return e;
  }
  return undefined;
};

describe("worker chat sender configuration", () => {
  it("no token (unset or empty): the sender has no bot and the origin is not read", () => {
    expect(loadConfig({}).chatSender).toBeNull();
    expect(loadConfig({ LEVYRAIL_TELEGRAM_BOT_TOKEN: "" }).chatSender).toBeNull();
    expect(loadConfig({ LEVYRAIL_APP_ORIGIN: "not a url" }).chatSender).toBeNull();
  });

  it("token and https origin: both are kept as given", () => {
    for (const origin of ["https://app.levyrail.com", "https://staging.example.co:8443"])
      expect(
        loadConfig({ LEVYRAIL_TELEGRAM_BOT_TOKEN: TOKEN, LEVYRAIL_APP_ORIGIN: origin }).chatSender,
      ).toEqual({ telegramBotToken: TOKEN, appOrigin: origin });
  });

  it("a token with no usable origin refuses start-up", () => {
    for (const origin of [
      undefined,
      "",
      "http://app.levyrail.com",
      "https://app.levyrail.com/",
      "https://app.levyrail.com/actions",
      "https://user:pw@app.levyrail.com",
      "https://App.Levyrail.com",
      "https://app.levyrail.com?x=1",
      " https://app.levyrail.com",
      "https://app.levyrail.com\nhttps://evil.example",
    ]) {
      const e = thrown({
        LEVYRAIL_TELEGRAM_BOT_TOKEN: TOKEN,
        ...(origin === undefined ? {} : { LEVYRAIL_APP_ORIGIN: origin }),
      });
      expect(e, String(origin)).toBeInstanceOf(ConfigError);
      expect(startupDiagnostic(e)).toMatch(/^ConfigError: LEVYRAIL_APP_ORIGIN is required/);
    }
  });

  it("a malformed token refuses start-up, and the diagnostic never holds its value", () => {
    for (const token of [
      "not-a-token",
      "123456789:short",
      `${TOKEN} `,
      `bot${TOKEN}`,
      `${TOKEN}/sendMessage`,
      `${TOKEN}\n`,
    ]) {
      const e = thrown({
        LEVYRAIL_TELEGRAM_BOT_TOKEN: token,
        LEVYRAIL_APP_ORIGIN: "https://app.levyrail.com",
      });
      expect(e, token).toBeInstanceOf(ConfigError);
      const line = startupDiagnostic(e);
      expect(line).toMatch(/^ConfigError: LEVYRAIL_TELEGRAM_BOT_TOKEN must be a bot token/);
      expect(line).not.toContain(token.trim());
      expect(line).not.toContain("AAH0bcdef");
    }
  });
});
