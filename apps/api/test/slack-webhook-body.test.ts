// The Slack webhook's signed body and signing secret (C4's nits on #1130, items 2 and 3). No
// database: these requests stop at the signature or at `url_verification`.
import { createHmac } from "node:crypto";
import { signSlackBody } from "@levyrail/notify";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/index.js";
import { slackOtherSecretsOf, slackSigningSecretOf } from "../src/routes/slack-webhook.js";
import { PEPPER } from "./actions-harness.js";

const SIGN = "8f742231b10e8888abcd99yyyzzz85a5";
const PATH = "/internal/chat/slack";
const app = createApp({
  db: {} as never,
  apiKey: { pepper: PEPPER },
  chat: { codeKey: new Uint8Array(32).fill(5) },
  slack: { signingSecret: SIGN },
});
const post = (bytes: Uint8Array, signature: string, ts: string) =>
  app.request(PATH, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Slack-Request-Timestamp": ts,
      "X-Slack-Signature": signature,
    },
    body: new Blob([new Uint8Array(bytes)]),
  });
const now = () => String(Math.floor(Date.now() / 1000));
const challenge = JSON.stringify({ type: "url_verification", challenge: "abc123" });

describe("Slack webhook: the HMAC is over the body exactly as received", () => {
  it("answers url_verification signed over its bytes", async () => {
    const ts = now();
    const r = await post(Buffer.from(challenge), signSlackBody(SIGN, ts, challenge), ts);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ challenge: "abc123" });
  });

  it("a leading BOM is part of the signed bytes: kept, so the signature holds", async () => {
    const ts = now();
    const text = String.fromCharCode(0xfeff) + challenge;
    const r = await post(Buffer.from(text, "utf8"), signSlackBody(SIGN, ts, text), ts);
    // Signed and valid; not JSON once the BOM is kept, so nothing is answered or written.
    expect(r.status).toBe(200);
    expect(await r.text()).toBe("");
    // The same bytes without the BOM no longer match that signature.
    const stripped = await post(Buffer.from(challenge), signSlackBody(SIGN, ts, text), ts);
    expect(stripped.status).toBe(401);
  });

  it("bytes that are not UTF-8 are refused, even when signed over those bytes", async () => {
    const ts = now();
    const bytes = Buffer.concat([Buffer.from(challenge.slice(0, -1)), Buffer.from([0xff, 0x7d])]);
    const sig = `v0=${createHmac("sha256", SIGN).update(`v0:${ts}:`).update(bytes).digest("hex")}`;
    expect((await post(bytes, sig, ts)).status).toBe(401);
  });

  it("the decoder itself refuses bytes that are not UTF-8: signed over their lossy decoding, still 401", async () => {
    // 0xff inside the challenge. A lossy decoder would read it as U+FFFD and, with this signature
    // over that reading, answer the challenge; only `fatal` stands between these bytes and a 200.
    const ts = now();
    const bytes = Buffer.concat([
      Buffer.from('{"type":"url_verification","challenge":"abc'),
      Buffer.from([0xff]),
      Buffer.from('"}'),
    ]);
    const lossy = new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
    expect(lossy).toContain("\ufffd");
    const r = await post(bytes, signSlackBody(SIGN, ts, lossy), ts);
    expect(r.status).toBe(401);
    expect(await r.text()).not.toContain("abc");
  });
});

describe("Slack webhook: the signing secret differs from every other secret", () => {
  const others = {
    LEVYRAIL_CHAT_CODE_KEY: "k".repeat(44),
    LEVYRAIL_TELEGRAM_BOT_TOKEN: "123456:bot-token-value-0123456789abcdefghij",
    LEVYRAIL_CONNECTOR_SECRET_KEY: "c".repeat(43) + "=",
    LEVYRAIL_SLACK_CLIENT_SECRET: "slack-client-secret-1",
    LEVYRAIL_OAUTH_GOOGLE_CLIENT_SECRET: "google-client-secret",
    LEVYRAIL_OAUTH_NOTION_CLIENT_SECRET: "notion-client-secret",
    LEVYRAIL_OAUTH_NOTION_CLIENT_ID: "notion-client-id-01",
    LEVYRAIL_TURNSTILE_SECRET: "0x4AAAAAAturnstile-secret",
    LEVYRAIL_E2E_SECRET: "e".repeat(32),
    LEVYRAIL_RESEND_API_KEY: "re_resend_api_key_0123",
    LEVYRAIL_RUNTIME_ROLE_PASSWORD: "r".repeat(24),
    LEVYRAIL_AUTH_RUNTIME_ROLE_PASSWORD: "a".repeat(24),
    LEVYRAIL_TOKEN_KEYS: '{"k1":"token-signing-key"}',
  };

  it("lists the Telegram bot token, the connector key, the OAuth client secrets and the server's other secrets", () => {
    const list = slackOtherSecretsOf(others);
    for (const name of [
      "LEVYRAIL_CHAT_CODE_KEY",
      "LEVYRAIL_TELEGRAM_BOT_TOKEN",
      "LEVYRAIL_CONNECTOR_SECRET_KEY",
      "LEVYRAIL_SLACK_CLIENT_SECRET",
      "LEVYRAIL_OAUTH_GOOGLE_CLIENT_SECRET",
      "LEVYRAIL_OAUTH_NOTION_CLIENT_SECRET",
      "LEVYRAIL_TURNSTILE_SECRET",
      "LEVYRAIL_E2E_SECRET",
      "LEVYRAIL_RESEND_API_KEY",
      "LEVYRAIL_RUNTIME_ROLE_PASSWORD",
      "LEVYRAIL_AUTH_RUNTIME_ROLE_PASSWORD",
      "LEVYRAIL_TOKEN_KEYS",
    ] as const)
      expect(list).toContain(others[name]);
    expect(list).not.toContain(others.LEVYRAIL_OAUTH_NOTION_CLIENT_ID);
  });

  it("refuses a signing secret equal to an OAuth client secret, the bot token or another server secret", () => {
    for (const name of [
      "LEVYRAIL_OAUTH_NOTION_CLIENT_SECRET",
      "LEVYRAIL_TELEGRAM_BOT_TOKEN",
      "LEVYRAIL_TURNSTILE_SECRET",
      "LEVYRAIL_E2E_SECRET",
      "LEVYRAIL_RESEND_API_KEY",
      "LEVYRAIL_RUNTIME_ROLE_PASSWORD",
      "LEVYRAIL_AUTH_RUNTIME_ROLE_PASSWORD",
      "LEVYRAIL_TOKEN_KEYS",
    ]) {
      const env = { ...others, [name]: SIGN, LEVYRAIL_SLACK_SIGNING_SECRET: SIGN };
      expect(() => slackSigningSecretOf(env, slackOtherSecretsOf(env))).toThrow(/differ/);
    }
    const env = { ...others, LEVYRAIL_SLACK_SIGNING_SECRET: SIGN };
    expect(slackSigningSecretOf(env, slackOtherSecretsOf(env))).toBe(SIGN);
  });
});
