import { describe, expect, it } from "vitest";
import {
  SLACK_WINDOW_SECONDS,
  signSlackBody,
  verifySlackSignature,
  verifyTelegramSecret,
} from "../src/index.js";

describe("Telegram secret header", () => {
  it("accepts only the exact secret", () => {
    expect(verifyTelegramSecret("s3cret-token", "s3cret-token")).toBe(true);
    for (const h of ["s3cret-token ", "S3cret-token", "s3cret", "", undefined])
      expect(verifyTelegramSecret(h, "s3cret-token")).toBe(false);
  });
  it("an unset secret on our side never matches, even an empty header", () => {
    expect(verifyTelegramSecret("", "")).toBe(false);
    expect(verifyTelegramSecret("x", "")).toBe(false);
  });
});

describe("Slack v0 signature", () => {
  const secret = "signing-secret";
  const now = 1_800_000_000;
  const body = "payload=%7B%22type%22%3A%22block_actions%22%7D";
  const ok = (over: Partial<Parameters<typeof verifySlackSignature>[0]> = {}): boolean =>
    verifySlackSignature({
      signingSecret: secret,
      timestamp: String(now),
      signature: signSlackBody(secret, String(now), body),
      rawBody: body,
      nowSeconds: now,
      ...over,
    });
  it("accepts a good signature", () => {
    expect(ok()).toBe(true);
  });
  it("Slack's documented example verifies (so the format is Slack's, not ours)", () => {
    // from api.slack.com/authentication/verifying-requests-from-slack
    const sig = "v0=a2114d57b48eac39b9ad189dd8316235a7b4a8d21a10bd27519666489c69b503";
    const raw =
      "token=xyzz0WbapA4vBCDEFasx0q6G&team_id=T1DC2JH3J&team_domain=testteamnow&channel_id=G8PSS9T3V&channel_name=foobar&user_id=U2CERLKJA&user_name=roadrunner&command=%2Fwebhook-collect&text=&response_url=https%3A%2F%2Fhooks.slack.com%2Fcommands%2FT1DC2JH3J%2F397700885554%2F96rGlfmibIGlgcZRskXaIFfN&trigger_id=398738663015.47445629121.803a0bc887a14d10d2c447fce8b6703c";
    expect(
      verifySlackSignature({
        signingSecret: "8f742231b10e8888abcd99yyyzzz85a5",
        timestamp: "1531420618",
        signature: sig,
        rawBody: raw,
        nowSeconds: 1531420618,
      }),
    ).toBe(true);
  });
  it("refuses a changed body, secret, timestamp or signature", () => {
    expect(ok({ rawBody: body + "x" })).toBe(false);
    expect(ok({ signingSecret: "other" })).toBe(false);
    expect(ok({ timestamp: String(now + 1) })).toBe(false);
    expect(ok({ signature: signSlackBody(secret, String(now), body).replace(/.$/, "0") })).toBe(
      false,
    );
  });
  it("refuses a missing or malformed header or an empty secret", () => {
    expect(ok({ timestamp: undefined })).toBe(false);
    expect(ok({ signature: undefined })).toBe(false);
    expect(ok({ signature: "v1=" + "a".repeat(64) })).toBe(false);
    expect(ok({ signature: "v0=" + "A".repeat(64) })).toBe(false);
    expect(ok({ timestamp: "12abc" })).toBe(false);
    expect(ok({ timestamp: "-5" })).toBe(false);
    expect(ok({ signingSecret: "", signature: signSlackBody("", String(now), body) })).toBe(false);
  });
  it("the window is five minutes either side, edge included, nothing beyond", () => {
    const at = (t: number): boolean =>
      ok({ timestamp: String(t), signature: signSlackBody(secret, String(t), body) });
    expect(at(now - SLACK_WINDOW_SECONDS)).toBe(true);
    expect(at(now + SLACK_WINDOW_SECONDS)).toBe(true);
    expect(at(now - SLACK_WINDOW_SECONDS - 1)).toBe(false);
    expect(at(now + SLACK_WINDOW_SECONDS + 1)).toBe(false);
  });
});
