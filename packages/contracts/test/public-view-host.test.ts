import { describe, expect, it } from "vitest";
import { PublicVerificationV1 } from "../src/api/verification-publication.js";

// ADR-038 §2.5: the public view of a page check names its host, as plain text and unsigned; no
// other verification ever shows an address.
const page = (extra: Record<string, unknown> = {}) => ({
  schema: "levyrail.public_verification.v1",
  verification_id: "0a1b2c3d-0000-4000-8000-000000000002",
  type: "web.page_contains",
  provider: "web",
  verdict: "VERIFIED",
  since: "2026-12-28T09:00:00.000Z",
  checks: [{ check: "page_text", result: "pass", checked_at: "2026-12-28T09:00:01.000Z" }],
  tier: "lite",
  object_sha256: "b".repeat(64),
  signature: { kid: "k1", jws: "aaa.bbb.ccc" },
  published_at: "2026-12-28T10:00:00.000Z",
  ...extra,
});
const ok = (b: unknown) => PublicVerificationV1.safeParse(b).success;

describe("PublicVerificationV1 host (ADR-038 §2.5)", () => {
  it.each(["example.com", "news.example.co.uk", "xn--bcher-kva.example", "a-b.c1.org"])(
    "a page check shows its host %s",
    (host) => {
      expect(ok(page({ host }))).toBe(true);
    },
  );

  it("a page check whose address is cleared has no host", () => {
    expect(ok(page())).toBe(true);
  });

  it("no other type carries a host", () => {
    const b = {
      ...page({ host: "example.com" }),
      type: "wordpress.update_post",
      provider: "wordpress",
    };
    expect(ok(b)).toBe(false);
  });

  it.each([
    ["an upper-case letter", "Example.com"],
    ["an IP literal", "192.0.2.1"],
    ["a port", "example.com:443"],
    ["a path", "example.com/a"],
    ["a trailing dot", "example.com."],
    ["an empty label", "a..example.com"],
    ["a label that starts with a hyphen", "-a.example.com"],
    ["a single label", "localhost"],
    ["a non-ASCII name not in its xn-- form", "bücher.example"],
    ["a label over 63 characters", `${"a".repeat(64)}.com`],
    ["more than 253 characters", `${"a.".repeat(126)}com`],
    ["a hex last label, read as an IPv4 address", "1.2.3.0x7f"],
    ["a numeric last label", "example.123"],
    ["an empty string", ""],
    ["null", null],
  ])("refuses a host with %s", (_why, host) => {
    expect(ok(page({ host }))).toBe(false);
  });
});
