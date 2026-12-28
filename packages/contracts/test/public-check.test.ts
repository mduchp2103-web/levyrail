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
  PublicCheckResult,
  PublicCheckSecretRequest,
  UNVERIFIABLE_CHECK_CODES,
  foldText,
  publicCheckExpectedSha256,
} from "../src/api/index.js";

const ok = (s: { safeParse: (v: unknown) => { success: boolean } }, v: unknown) =>
  s.safeParse(v).success;
const body = {
  url: "https://example.com/news/launch",
  contains: "We launched on 28 December",
  turnstile_token: "t",
};
const SECRET = "A".repeat(42) + "w";
const EXPECTED_VECTOR = "e48088f4c996826cdca81827646c8f4170df277cde5280a39d684ccc9d4215ec";

describe("ADR-038 §2.3: the address", () => {
  it.each([
    "https://example.com",
    "https://example.com/",
    "https://blog.example.co.uk/2026/12/launch",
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
    ["an IPv4 literal", "https://127.0.0.1/"],
    ["an IPv4 literal as a public address", "https://93.184.216.34/"],
    ["an IPv6 literal", "https://[::1]/"],
    ["a mapped IPv4", "https://[::ffff:7f00:1]/"],
    ["a single label", "https://localhost/"],
    ["upper-case host", "https://Example.com/"],
    ["a trailing dot", "https://example.com./"],
    ["another scheme", "ftp://example.com/"],
    ["http (C14 8138034443 point 3)", "http://example.com/launch"],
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
    ["19 characters (C14 point 4)", "1234567890123456789"],
    ["501 characters", "a".repeat(501)],
    ["only white space around 19", "   1234567890123456789   "],
    ["a control character", "We launched\u0007on 28 December"],
    ["a C1 control", "We launched\u0085on 28 December"],
  ])("refuses %s", (_, t) => {
    expect(ok(PublicCheckRequest, { ...body, contains: t })).toBe(false);
  });
  it("takes 20 and 500 characters after folding", () => {
    expect(ok(PublicCheckRequest, { ...body, contains: "12345678901234567890" })).toBe(true);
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

describe("ADR-038 §2.6: the answer, the asker's read and the withdrawal", () => {
  const answer = {
    verification_id: "0194f0c2-7b1a-7cc0-8a3e-1f2d3c4b5a69",
    public_id: "A".repeat(21) + "Q",
    state: "done",
    verdict: "VERIFIED",
    code: null,
    salt: SECRET,
    check_secret: SECRET,
    retention_until: "2027-03-28T04:00:00Z",
  };
  it("pairs each verdict with its code", () => {
    const good: [string, string | null][] = [
      ["VERIFIED", null],
      ["MISMATCH", "text"],
      ["NOT_FOUND", "page_not_found"],
      ["UNVERIFIABLE", "text_in_address"],
      ["UNVERIFIABLE", "switched_off"],
    ];
    for (const [verdict, code] of good)
      expect(ok(PublicCheckResponse, { ...answer, verdict, code }), `${verdict} ${code}`).toBe(
        true,
      );
    const bad: [string, string | null][] = [
      ["VERIFIED", "text"],
      ["MISMATCH", null],
      ["MISMATCH", "timeout"],
      ["NOT_FOUND", "text"],
      ["UNVERIFIABLE", null],
      ["UNVERIFIABLE", "text"],
      ["UNVERIFIABLE", "made_up"],
      ["PENDING", "pending"],
    ];
    for (const [verdict, code] of bad)
      expect(ok(PublicCheckResponse, { ...answer, verdict, code }), `${verdict} ${code}`).toBe(
        false,
      );
  });
  it("answers reading with no verdict and no code, and done with both (C14 8138034443 point 2)", () => {
    expect(ok(PublicCheckResponse, { ...answer, state: "reading", verdict: null })).toBe(true);
    expect(ok(PublicCheckResponse, { ...answer, state: "reading" })).toBe(false);
    expect(ok(PublicCheckResponse, { ...answer, verdict: null })).toBe(false);
    expect(
      ok(PublicCheckResponse, { ...answer, state: "reading", verdict: null, code: "timeout" }),
    ).toBe(false);
  });
  it("gives the asker the same verdict later, without the salt or the secret", () => {
    const later = Object.fromEntries(
      Object.entries(answer).filter(([k]) => k !== "salt" && k !== "check_secret"),
    );
    expect(ok(PublicCheckResult, later)).toBe(true);
    expect(ok(PublicCheckResult, { ...later, salt: SECRET })).toBe(false);
    expect(ok(PublicCheckResult, { ...later, check_secret: SECRET })).toBe(false);
  });
  it("has a closed list of reasons for UNVERIFIABLE", () => {
    expect(UNVERIFIABLE_CHECK_CODES).toContain("text_in_address");
    expect(UNVERIFIABLE_CHECK_CODES).toContain("body_end_unknown");
    expect(UNVERIFIABLE_CHECK_CODES).toContain("read_interrupted");
    expect(UNVERIFIABLE_CHECK_CODES).not.toContain("text");
  });
  it("carries each secret as exactly 32 bytes in base64url, sent in the body", () => {
    for (const bad of ["A".repeat(42) + "B", "A".repeat(43) + "=", "A".repeat(42), "A".repeat(44)])
      expect(ok(PublicCheckResponse, { ...answer, salt: bad }), bad).toBe(false);
    expect(ok(PublicCheckSecretRequest, { check_secret: SECRET })).toBe(true);
    expect(ok(PublicCheckSecretRequest, { check_secret: SECRET, public_id: "x" })).toBe(false);
    expect(ok(PublicCheckSecretRequest, { withdraw_secret: SECRET })).toBe(false);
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
    ["an .internal host", "https://metadata.google.internal/"],
    ["an .onion host", "https://abc.onion/"],
    ["a .home.arpa host", "https://nas.home.arpa/"],
    ["a .lan host", "https://router.lan/"],
    ["a .svc host", "https://kubernetes.default.svc/"],
    ["an encoded C1 control", "https://example.com/a%C2%85"],
    ["an encoded bidi override", "https://example.com/a%E2%80%AE"],
    ["an encoded zero-width space", "https://example.com/a%E2%80%8B"],
    ["an encoded line separator", "https://example.com/a%E2%80%A8"],
    ["an encoded no-break space", "https://example.com/a%C2%A0"],
    ["an encoded Hangul filler", "https://example.com/a%E3%85%A4"],
  ])("refuses %s", (_, u) => {
    expect(ok(PublicCheckUrl, u)).toBe(false);
  });
  it("takes an IDN host in its punycode form", () => {
    expect(ok(PublicCheckUrl, "https://xn--bcher-kva.de/")).toBe(true);
  });
  it.each([
    ["zero-width spaces", "\u200b".repeat(20)],
    ["a zero-width space to reach 20", "1234567890123456789\u200b"],
    ["a bidi override", "We launched\u202eon 28 December"],
    ["a soft hyphen", "We launch\u00aded on 28 December"],
    ["a lone surrogate", "\ud800abcdefghijklmnopqrst"],
    ["Hangul fillers", "\u3164".repeat(20)],
    ["variation selectors", "\ufe0f".repeat(20)],
    ["a grapheme joiner to reach 20", "1234567890123456789\u034f"],
  ])("refuses text with %s", (_, t) => {
    expect(ok(PublicCheckRequest, { ...body, contains: t })).toBe(false);
  });
  it("folds a no-break space and a line separator as white space", () => {
    expect(foldText("We\u00a0launched\u2028today")).toBe("We launched today");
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
