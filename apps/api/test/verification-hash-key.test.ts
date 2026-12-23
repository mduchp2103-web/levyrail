// ADR-032 §3.5, C13's shape (levyrail-ops #4 7999910314): the key of `expected_sha256` and the
// per-org hash. The vector was computed apart from this code, in Python (hmac + a hand-written
// HKDF), so a mistake in the label, the org bytes or the canonical form shows here.
import { describe, expect, it } from "vitest";
import {
  VerifyHashKeyError,
  expectedSha256,
  verifyHashKeyFromEnv,
} from "../src/verification-ports.js";

const KEY_HEX = "00112233445566778899aabbccddeeff".repeat(2);
const KEY = new Uint8Array(Buffer.from(KEY_HEX, "hex"));
const ORG_A = "0190a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a2b";
const ORG_B = "0190a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a2c";
const EXPECTED = { title: "Launch notes", parent: { id: "p1", kind: "page" } };

describe("expected_sha256 (ADR-032 §3.5)", () => {
  it("matches the vector computed apart, in Python", () => {
    expect(expectedSha256(KEY, ORG_A, EXPECTED)).toBe(
      "c792b1b13dbd379d8fdebf0b7e1dd22505bcc0b6e260a56a60f99543ff41b451",
    );
    expect(expectedSha256(KEY, ORG_B, EXPECTED)).toBe(
      "e755001505b3196007b38ac21f5db95f618a0d36840c6da056402cbb6c905cff",
    );
  });

  it("is equal within one org, different across orgs and keys, and ignores key order", () => {
    const reordered = { parent: { kind: "page", id: "p1" }, title: "Launch notes" };
    expect(expectedSha256(KEY, ORG_A, reordered)).toBe(expectedSha256(KEY, ORG_A, EXPECTED));
    expect(expectedSha256(KEY, ORG_A, EXPECTED)).not.toBe(expectedSha256(KEY, ORG_B, EXPECTED));
    expect(expectedSha256(new Uint8Array(32).fill(1), ORG_A, EXPECTED)).not.toBe(
      expectedSha256(KEY, ORG_A, EXPECTED),
    );
    expect(expectedSha256(KEY, ORG_A, { ...EXPECTED, title: "Launch note" })).not.toBe(
      expectedSha256(KEY, ORG_A, EXPECTED),
    );
  });

  it("refuses an org id that is not a UUID", () => {
    expect(() => expectedSha256(KEY, "org-1", EXPECTED)).toThrow(RangeError);
  });
});

describe("LEVYRAIL_VERIFY_HASH_KEY", () => {
  it("unset or empty is no key (the route answers 503), a good value is 32 bytes", () => {
    expect(verifyHashKeyFromEnv({})).toBeUndefined();
    expect(verifyHashKeyFromEnv({ LEVYRAIL_VERIFY_HASH_KEY: "" })).toBeUndefined();
    expect(verifyHashKeyFromEnv({ LEVYRAIL_VERIFY_HASH_KEY: KEY_HEX })).toEqual(KEY);
  });

  it.each([
    ["too short", "ab".repeat(31)],
    ["too long", "ab".repeat(33)],
    ["upper case", "AB".repeat(32)],
    ["not hex", "zz".repeat(32)],
    ["with spaces", ` ${KEY_HEX}`],
  ])("a value that is %s is refused at start-up", (_n, v) => {
    expect(() => verifyHashKeyFromEnv({ LEVYRAIL_VERIFY_HASH_KEY: v })).toThrow(VerifyHashKeyError);
  });

  it("the vault's key is refused, as text and as its base64 bytes", () => {
    const asBase64 = Buffer.from(KEY_HEX, "hex").toString("base64");
    expect(() =>
      verifyHashKeyFromEnv({ LEVYRAIL_VERIFY_HASH_KEY: KEY_HEX, LEVYRAIL_PII_KEK: KEY_HEX }),
    ).toThrow(VerifyHashKeyError);
    expect(() =>
      verifyHashKeyFromEnv({ LEVYRAIL_VERIFY_HASH_KEY: KEY_HEX, LEVYRAIL_PII_KEK: asBase64 }),
    ).toThrow(VerifyHashKeyError);
    expect(() =>
      verifyHashKeyFromEnv({
        LEVYRAIL_VERIFY_HASH_KEY: KEY_HEX,
        LEVYRAIL_PII_KEK: KEY_HEX.toUpperCase(),
      }),
    ).toThrow(VerifyHashKeyError);
    expect(
      verifyHashKeyFromEnv({
        LEVYRAIL_VERIFY_HASH_KEY: KEY_HEX,
        LEVYRAIL_PII_KEK: Buffer.alloc(32, 3).toString("base64"),
      }),
    ).toEqual(KEY);
  });

  it("the error never carries the value", () => {
    try {
      verifyHashKeyFromEnv({ LEVYRAIL_VERIFY_HASH_KEY: "AB".repeat(32) });
      expect.unreachable();
    } catch (e) {
      expect(String(e)).not.toContain("ABAB");
    }
  });
});
