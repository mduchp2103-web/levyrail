// ADR-038: the contract of a check of a public page without an account. The address refuses
// everything C14's list names (8137569597, 8137607035 points 6, 7 and 9); the answer carries its
// one-time secrets in their exact form; no field can name a tenant (hard rule 2).
import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  PUBLIC_CHECK_TYPE,
  PublicCheckRequest,
  PublicCheckResponse,
  PublicCheckUrl,
  PublicCheckWithdrawalRequest,
  foldText,
  publicCheckExpectedSha256,
} from "../src/api/index.js";

const ok = (s: { safeParse: (v: unknown) => { success: boolean } }, v: unknown) =>
  s.safeParse(v).success;
const body = {
  url: "https://example.com/news/launch",
  contains: "We launched today",
  turnstile_token: "t",
};
const SECRET = "A".repeat(42) + "w";
const EXPECTED_VECTOR = "e48088f4c996826cdca81827646c8f4170df277cde5280a39d684ccc9d4215ec";

describe("ADR-038 §2.3: the address", () => {
  it.each([
    "https://example.com",
    "https://example.com/",
    "http://blog.example.co.uk/2026/12/launch",
    "https://example.com/caf%C3%A9",
    "https://example.com/a-b_c.d~e!$&'()*+,=:@",
  ])("takes %s", (u) => {
    expect(ok(PublicCheckUrl, u)).toBe(true);
  });

  it.each([
    ["a query", "https://example.com/a?token=x"],
    ["an empty query", "https://example.com/a?"],
    ["a fragment", "https://example.com/a#x"],
    ["a user", "https://user@example.com/"],
    ["a user and password", "https://u:p@example.com/"],
    ["a port", "https://example.com:8443/"],
    ["the default port written", "https://example.com:443/"],
    ["an IPv4 literal", "http://127.0.0.1/"],
    ["an IPv4 literal as a public address", "http://93.184.216.34/"],
    ["an IPv6 literal", "http://[::1]/"],
    ["a mapped IPv4", "http://[::ffff:7f00:1]/"],
    ["a single label", "http://localhost/"],
    ["upper-case host", "https://Example.com/"],
    ["a trailing dot", "https://example.com./"],
    ["another scheme", "ftp://example.com/"],
    ["file", "file:///etc/passwd"],
    ["a semicolon", "https://example.com/a;b"],
    ["an encoded dot", "https://example.com/%2e%2e/admin"],
    ["an encoded slash", "https://example.com/a%2Fb"],
    ["an encoded backslash", "https://example.com/a%5cb"],
    ["an encoded percent", "https://example.com/%2561"],
    ["a lone percent", "https://example.com/a%zz"],
    ["an escaped NUL", "https://example.com/a%00"],
    ["an escaped control", "https://example.com/a%1F"],
    ["an escaped DEL", "https://example.com/a%7f"],
    ["escapes that are not UTF-8", "https://example.com/caf%e9"],
    ["an overlong dot", "https://example.com/%c0%ae"],
    ["a dot segment", "https://example.com/a/../b"],
    ["an empty segment", "https://example.com//a"],
    ["a backslash", "https://example.com/a\\b"],
    ["a space", "https://example.com/a b"],
    ["too long", "https://example.com/" + "a".repeat(2048)],
  ])("refuses %s", (_, u) => {
    expect(ok(PublicCheckUrl, u)).toBe(false);
  });
});

describe("ADR-038 §2.3: the text and the body", () => {
  it("folds white space and applies NFC", () => {
    expect(foldText("  Cafe\u0301\n\t launched  ")).toBe("Café launched");
  });
  it.each([
    ["7 characters", "1234567"],
    ["501 characters", "a".repeat(501)],
    ["only white space around 7", "   1234567   "],
    ["a control character", "launched\u0007today"],
    ["a C1 control", "launched\u0085today"],
  ])("refuses %s", (_, t) => {
    expect(ok(PublicCheckRequest, { ...body, contains: t })).toBe(false);
  });
  it("takes 8 and 500 characters after folding", () => {
    expect(ok(PublicCheckRequest, { ...body, contains: "12345678" })).toBe(true);
    expect(ok(PublicCheckRequest, { ...body, contains: "a".repeat(500) })).toBe(true);
  });
  it("is closed: no field can name an organization, client, agent, user or key (hard rule 2)", () => {
    expect(ok(PublicCheckRequest, body)).toBe(true);
    for (const f of ["org_id", "client_id", "agent_id", "user_id", "api_key", "since", "type"])
      expect(ok(PublicCheckRequest, { ...body, [f]: "x" }), f).toBe(false);
    for (const f of ["url", "contains", "turnstile_token"]) {
      const rest = Object.fromEntries(Object.entries(body).filter(([k]) => k !== f));
      expect(ok(PublicCheckRequest, rest), f).toBe(false);
    }
  });
  it("names its type", () => {
    expect(PUBLIC_CHECK_TYPE).toBe("web.page_contains");
  });
});

describe("ADR-038 §2.6: the answer and the withdrawal", () => {
  const answer = {
    verification_id: "0194f0c2-7b1a-7cc0-8a3e-1f2d3c4b5a69",
    public_id: "A".repeat(21) + "Q",
    verdict: "VERIFIED",
    salt: SECRET,
    withdraw_secret: SECRET,
    retention_until: "2027-03-28T04:00:00Z",
  };
  it("has only the verdicts a page read can give", () => {
    for (const v of ["VERIFIED", "MISMATCH", "UNVERIFIABLE"])
      expect(ok(PublicCheckResponse, { ...answer, verdict: v }), v).toBe(true);
    for (const v of ["NOT_FOUND", "PENDING", "valid"])
      expect(ok(PublicCheckResponse, { ...answer, verdict: v }), v).toBe(false);
  });
  it("carries each secret as exactly 32 bytes in base64url", () => {
    for (const bad of ["A".repeat(42) + "B", "A".repeat(43) + "=", "A".repeat(42), "A".repeat(44)])
      expect(ok(PublicCheckResponse, { ...answer, salt: bad }), bad).toBe(false);
    expect(ok(PublicCheckWithdrawalRequest, { withdraw_secret: SECRET })).toBe(true);
    expect(ok(PublicCheckWithdrawalRequest, { withdraw_secret: SECRET, public_id: "x" })).toBe(
      false,
    );
  });
  it("never carries the text, the page or an address", () => {
    for (const f of ["contains", "text", "url", "page", "ip"])
      expect(ok(PublicCheckResponse, { ...answer, [f]: "x" }), f).toBe(false);
  });
});

// Review of 74087aa4 (findings 1, 5, 8, 9, 11).
describe("ADR-038 review: hosts, text, the answer and the keyed hash", () => {
  it.each([
    [
      "a host over 253 characters",
      `https://${"a".repeat(63)}.${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(60)}.com/`,
    ],
    ["a .local host", "https://printer.local/"],
    ["a .localhost host", "https://foo.localhost/"],
    ["a .test host", "https://shop.test/"],
    ["an .example host", "https://shop.example/"],
    ["a .invalid host", "https://a.invalid/"],
    ["an .internal host", "http://metadata.google.internal/"],
    ["an .onion host", "https://abc.onion/"],
    ["a .home.arpa host", "https://nas.home.arpa/"],
    ["a .lan host", "https://router.lan/"],
    ["a .svc host", "http://kubernetes.default.svc/"],
    ["an encoded C1 control", "https://example.com/a%C2%85"],
    ["an encoded bidi override", "https://example.com/a%E2%80%AE"],
    ["an encoded zero-width space", "https://example.com/a%E2%80%8B"],
  ])("refuses %s", (_, u) => {
    expect(ok(PublicCheckUrl, u)).toBe(false);
  });
  it("takes an IDN host in its punycode form", () => {
    expect(ok(PublicCheckUrl, "https://xn--bcher-kva.de/")).toBe(true);
  });
  it.each([
    ["zero-width spaces", "\u200b".repeat(8)],
    ["a zero-width space to reach 8", "1234567\u200b"],
    ["a bidi override", "launched\u202etoday"],
    ["a soft hyphen", "launch\u00aded today"],
    ["a lone surrogate", "\ud800abcdefg"],
    ["Hangul fillers", "\u3164".repeat(8)],
  ])("refuses text with %s", (_, t) => {
    expect(ok(PublicCheckRequest, { ...body, contains: t })).toBe(false);
  });
  it("folds a no-break space and a line separator as white space", () => {
    expect(foldText("We\u00a0launched\u2028today")).toBe("We launched today");
  });
  it("answers once, done, with its verdict and verification_id (no 202)", () => {
    const a = {
      verification_id: "0194f0c2-7b1a-7cc0-8a3e-1f2d3c4b5a69",
      public_id: "A".repeat(21) + "Q",
      verdict: "MISMATCH",
      salt: SECRET,
      withdraw_secret: SECRET,
      retention_until: "2027-03-28T04:00:00Z",
    };
    expect(ok(PublicCheckResponse, a)).toBe(true);
    expect(ok(PublicCheckResponse, { ...a, verdict: null })).toBe(false);
    expect(ok(PublicCheckResponse, { ...a, state: "done" })).toBe(false);
    const noId = Object.fromEntries(Object.entries(a).filter(([k]) => k !== "verification_id"));
    expect(ok(PublicCheckResponse, noId)).toBe(false);
  });
  it("keys expected_sha256 by the salt over the folded text (a fixed vector)", () => {
    const salt = Buffer.alloc(32, 7).toString("base64url");
    expect(publicCheckExpectedSha256(salt, "  We launched\non 28 December ")).toBe(
      createHmac("sha256", Buffer.alloc(32, 7))
        .update("We launched on 28 December", "utf8")
        .digest("hex"),
    );
    expect(publicCheckExpectedSha256(salt, "We launched on 28 December")).toBe(EXPECTED_VECTOR);
  });
});
