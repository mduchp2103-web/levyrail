// ADR-032 §3.5, C13's shape (levyrail-ops #4 7999910314): the key of `expected_sha256` and the
// per-org hash. The vector was computed apart from this code, in Python (hmac + a hand-written
// HKDF), so a mistake in the label, the org bytes or the canonical form shows here.
import { describe, expect, it } from "vitest";
import {
  OTHER_KEY_VARIABLES,
  VerifyHashKeyError,
  expectedSha256,
  requestSha256,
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

  it.each(OTHER_KEY_VARIABLES)(
    "the same material as %s is refused, as text, hex, base64 and base64url",
    (name) => {
      const asBytes = Buffer.from(KEY_HEX, "hex");
      for (const spelling of [
        KEY_HEX,
        KEY_HEX.toUpperCase(),
        asBytes.toString("base64"),
        asBytes.toString("base64url"),
      ]) {
        expect(() =>
          verifyHashKeyFromEnv({ LEVYRAIL_VERIFY_HASH_KEY: KEY_HEX, [name]: spelling }),
        ).toThrow(`must differ from ${name}`);
      }
    },
  );

  it("another key's own material is not refused, and an unset or empty one is skipped", () => {
    const other = Object.fromEntries(
      OTHER_KEY_VARIABLES.map((n) => [n, Buffer.alloc(32, 3).toString("base64")]),
    );
    expect(verifyHashKeyFromEnv({ LEVYRAIL_VERIFY_HASH_KEY: KEY_HEX, ...other })).toEqual(KEY);
    expect(
      verifyHashKeyFromEnv({ LEVYRAIL_VERIFY_HASH_KEY: KEY_HEX, LEVYRAIL_PII_KEK: "" }),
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

describe("request_sha256 (ADR-032 §3.5, C13's S3)", () => {
  const BODY = {
    type: "notion.create_page",
    expected: { title: "Launch notes" },
    since: "2026-12-23T09:00:00.000Z",
    tier: "lite",
    wait: "sync",
  };

  it("matches the vector computed apart, in Python, under its own label", () => {
    expect(requestSha256(KEY, ORG_A, BODY)).toBe(
      "bef36534868059dfd730d351735f75ad7eb55d4bc50b7052c2050e3574b411bf",
    );
  });

  it("is not the expected hash of the same value, differs across orgs, and ignores key order", () => {
    expect(requestSha256(KEY, ORG_A, BODY)).not.toBe(expectedSha256(KEY, ORG_A, BODY));
    expect(requestSha256(KEY, ORG_A, BODY)).not.toBe(requestSha256(KEY, ORG_B, BODY));
    const reordered = { wait: "sync", tier: "lite", since: BODY.since, expected: BODY.expected, type: BODY.type }; // prettier-ignore
    expect(requestSha256(KEY, ORG_A, reordered)).toBe(requestSha256(KEY, ORG_A, BODY));
    expect(requestSha256(KEY, ORG_A, { ...BODY, tier: "full" })).not.toBe(
      requestSha256(KEY, ORG_A, BODY),
    );
  });
});
