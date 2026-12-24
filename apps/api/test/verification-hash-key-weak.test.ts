// A placeholder is not a key (ADR-032 §3.5; C13's should-fix on #1993, 8010170148): an all-zero
// key, or one byte repeated 32 times, is refused at start-up, with the variable's name and never
// its value. A key with 31 equal bytes and one other, and a real random key, are accepted.
// Two-tenant data: N/A (no tenant data; the key is the deployment's).
import { describe, expect, it } from "vitest";
import { VerifyHashKeyError, verifyHashKeyFromEnv } from "../src/verification-ports.js";

const env = (v: string) => ({ LEVYRAIL_VERIFY_HASH_KEY: v });

describe("LEVYRAIL_VERIFY_HASH_KEY: a placeholder is refused", () => {
  it.each(["00", "ff", "ab", "01", "7f"])("32 bytes of %s", (byte) => {
    const bad = byte.repeat(32);
    let err: unknown;
    try {
      verifyHashKeyFromEnv(env(bad));
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(VerifyHashKeyError);
    expect(String(err)).toContain("LEVYRAIL_VERIFY_HASH_KEY");
    expect(String(err)).not.toContain(bad);
  });

  it("a key with one byte different is accepted", () => {
    expect(verifyHashKeyFromEnv(env("00".repeat(31) + "01"))).toEqual(
      Uint8Array.from([...new Array<number>(31).fill(0), 1]),
    );
    expect(verifyHashKeyFromEnv(env("0011223344556677889900112233445566778899aabbccddeeff001122334455"))).toBeInstanceOf(Uint8Array); // prettier-ignore
  });

  it("another key's material is still reported as that, not as a placeholder", () => {
    let err: unknown;
    try {
      verifyHashKeyFromEnv({
        LEVYRAIL_VERIFY_HASH_KEY: "ab".repeat(32),
        LEVYRAIL_PII_KEK: "ab".repeat(32),
      });
    } catch (e) {
      err = e;
    }
    expect(String(err)).toContain("must differ from LEVYRAIL_PII_KEK");
  });
});
