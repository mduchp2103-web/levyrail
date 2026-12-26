// F13-29 (round 3, R1) / ADR-005 §7 item 3: the address that is stored and mailed is ONE address. A character that ends
// or changes an address when a mail provider reads `to` (`< > , ; : ( ) [ ] \ "`) is refused, and so is a domain
// that is not dot-separated labels of letters, digits and hyphens. Everything a person can really have stays:
// sub-addresses, apostrophes, underscores and the other characters of RFC 5322 `atext` in the local part, and
// non-ASCII letters (NFC, as before). No tenant data (two tenants: N/A).
import { describe, expect, it } from "vitest";
import { normalizeEmail } from "../../src/auth/identity.js";

describe("normalizeEmail: one plain address, nothing a provider can read as two", () => {
  it("refuses the shapes of finding F13-29 and the other characters of an address list or a comment", () => {
    for (const bad of [
      "x<victim2@example.com>",
      "a,victim3@example.com",
      '"q"@example.com',
      "a;b@example.com",
      "a:b@example.com",
      "(c)a@example.com",
      "a@example.com>",
      "a\\b@example.com",
      "a@[203.0.113.7]",
      "a[b]@example.com",
      "a@example.com,b.org",
      "<a@example.com>",
    ])
      expect([bad, normalizeEmail(bad)]).toEqual([bad, null]);
  });

  it("refuses a domain that is not dot-separated labels of letters, digits and hyphens", () => {
    for (const bad of [
      "a@b..com",
      "a@.com",
      "a@b.com.",
      "a@b_c.com",
      "a@b%c.com",
      "a@b!.com",
      "a@b/c.com",
      "a@b.com?x",
      "a@-.com",
      "a@b.-",
      "a@b%c.com",
    ])
      expect([bad, normalizeEmail(bad)]).toEqual([bad, null]);
  });

  it("keeps what a person can have: sub-address, apostrophe, underscore, atext, non-ASCII letters, no dot in the domain", () => {
    for (const [raw, want] of [
      ["Ann+Beta@Example.COM", "ann+beta@example.com"],
      ["o'brien@example.co.uk", "o'brien@example.co.uk"],
      ["user_name@example.com", "user_name@example.com"],
      ["a.b-c@sub-domain.example.com", "a.b-c@sub-domain.example.com"],
      ["a!b#c$d%e&f*g=h?i^j`k{l|m}n~o@example.com", "a!b#c$d%e&f*g=h?i^j`k{l|m}n~o@example.com"],
      ["josé@exämple.com", "josé@exämple.com"],
      ["jose\u0301@example.com", "jos\u00e9@example.com"],
      ["a@localhost", "a@localhost"],
      ["a@bücher.example", "a@bücher.example"],
      ["a@a-b.example", "a@a-b.example"],
    ] as const)
      expect([raw, normalizeEmail(raw)]).toEqual([raw, want]);
  });

  it("an address with a refused character is refused whatever its case, padding or NFC form", () => {
    expect(normalizeEmail("  X<VICTIM2@Example.com>  ")).toBeNull();
    expect(normalizeEmail("A,B@EXAMPLE.COM")).toBeNull();
  });

  it("one mailbox is one string: an invisible mark, a compatibility form or the punycode form of a domain is refused", () => {
    const bad = [
      "a@exa\uFE0Fmple.com", // variation selector: IDNA ignores it, so it would be a new bucket for example.com
      "a@exa\u034Fmple.com", // combining grapheme joiner
      "v\uFE0F@example.com",
      "a\u3164b@example.com", // Hangul filler
      "a@\uFF45xample.com", // full-width e
      "a@\u00B2x.com", // superscript two
      "a@xn--bcher-kva.example", // the Unicode form bücher.example is the canonical one
      "a@\u0301x.com", // a label that starts with a combining mark
      `a@${"x".repeat(64)}.com`, // a label over 63 characters
      "a@b-.com",
      "a\uFF1Cb@example.com", // full-width <
      "a\uFF20b@example.com", // full-width @
      "a\uFE50b@example.com", // small comma
    ];
    for (const raw of bad) expect([raw, normalizeEmail(raw)]).toEqual([raw, null]);
  });

  it("an RFC 2047 encoded word and a dot that is not inside a name are refused in the local part", () => {
    for (const bad of [
      "=?utf-8?q?a=2cb?=@example.com",
      "x=?us-ascii?q?y?=@example.com",
      ".a@example.com",
      "a.@example.com",
      "a..b@example.com",
    ])
      expect([bad, normalizeEmail(bad)]).toEqual([bad, null]);
    expect(normalizeEmail("a=b?c@example.com")).toBe("a=b?c@example.com"); // `=` and `?` alone stay
  });
});
