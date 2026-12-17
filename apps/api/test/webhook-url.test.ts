// ADR-028 §2.1 (api-spec §4.19): the form of a webhook URL. Refusals never echo the input.
import { describe, expect, it } from "vitest";
import { WEBHOOK_URL_MAX, checkWebhookUrl, webhookUrlOrigin } from "../src/webhook-url.js";

const ok = (raw: string) => {
  const r = checkWebhookUrl(raw);
  if (!r.ok) throw new Error(`refused: ${raw}`);
  return r.href;
};

describe("accepted", () => {
  it("is stored as the serialised href, with its query (a secret) kept", () => {
    expect(ok("https://Hooks.Example.com/in?token=abc")).toBe(
      "https://hooks.example.com/in?token=abc",
    );
    expect(ok("https://hooks.customer.io")).toBe("https://hooks.customer.io/");
  });
  it("takes the default port written out", () => {
    expect(ok("https://hooks.customer.io:443/x")).toBe("https://hooks.customer.io/x");
  });
});

describe("refused", () => {
  const refused = [
    ["not https", "http://hooks.customer.io/x"],
    ["no scheme", "hooks.customer.io/x"],
    ["empty", ""],
    ["userinfo", "https://user:pw@hooks.customer.io/x"],
    ["user only", "https://user@hooks.customer.io/x"],
    ["a fragment", "https://hooks.customer.io/x#a"],
    ["an empty fragment", "https://hooks.customer.io/x#"],
    ["another port", "https://hooks.customer.io:8443/x"],
    ["one label", "https://intranet/x"],
    ["an IPv4 literal", "https://203.0.113.9/x"],
    ["IPv4 short form 127.1", "https://127.1/"],
    ["IPv4 hex 0x7f.1", "https://0x7f.1/"],
    ["IPv4 as one number", "https://2130706433/"],
    ["an IPv6 literal", "https://[2001:db8::1]/x"],
    ["a trailing dot", "https://hooks.customer.io./x"],
    ["a space in the host", "https://hooks customer.io/x"],
    ...[".localhost", ".local", ".internal", ".arpa", ".invalid", ".test", ".example"].map(
      (s) => [`under ${s}`, `https://a.b${s}/x`] as const,
    ),
    ["a javascript URL", "javascript:alert(1)"],
  ] as const;
  it.each(refused)("%s", (_, raw) => {
    expect(checkWebhookUrl(raw)).toEqual({ ok: false });
  });

  it("over 2048 characters in the request, and in the serialised href", () => {
    expect(checkWebhookUrl(`https://hooks.customer.io/${"a".repeat(WEBHOOK_URL_MAX)}`).ok).toBe(
      false,
    );
    // 700 non-ASCII characters are short raw and three bytes each once percent-encoded
    const raw = `https://hooks.customer.io/${"é".repeat(700)}`;
    expect(raw.length).toBeLessThan(WEBHOOK_URL_MAX);
    expect(checkWebhookUrl(raw).ok).toBe(false);
  });
});

it("shows the scheme and host only to a person who may not read the whole URL", () => {
  expect(webhookUrlOrigin("https://hooks.customer.io/in?token=abc")).toBe(
    "https://hooks.customer.io",
  );
});
