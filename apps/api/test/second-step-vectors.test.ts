// ADR-041 §2.2 and §2.5 (Proposed, #2853): fixed values the customers' second step must agree with,
// computed here from the ADR's own words with node:crypto, so the code C2 writes is checked against
// an independent reading and not against itself.
//
// 1. Runs now: the pure TOTP functions that ADR-041 moves "without a change of behaviour" decode
//    every secret that an RFC 4648 encoder writes (the new encoder must write what the old decoder
//    reads), and the window is the previous, current and next step at every boundary.
// 2. Pinned for C2's module: the stored form of a recovery code, HMAC-SHA256(key, person id ‖ 0x00 ‖
//    code) with key = HKDF-SHA256(session secret, label "second-step-recovery-v1"). The value is
//    computed below; the module, when it exists, must give the same bytes.
import { createHmac, hkdfSync, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { STEP_SECONDS, base32Decode, matchingStep, totpCode } from "../src/owner/step-up.js";

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
/** RFC 4648 §6 base32 without padding: an independent encoder, written from the RFC. */
function rfcBase32(bytes: Uint8Array): string {
  let out = "";
  let bits = 0;
  let value = 0;
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += ALPHABET.charAt((value >> bits) & 31);
    }
    value &= (1 << bits) - 1;
  }
  if (bits > 0) out += ALPHABET.charAt((value << (5 - bits)) & 31);
  return out;
}

describe("ADR-041 §2.2: the secret and its code", () => {
  it("the RFC 4648 test vectors encode as the RFC says (the reference encoder is right)", () => {
    const enc = (s: string) => rfcBase32(Buffer.from(s, "utf8"));
    expect(enc("f")).toBe("MY");
    expect(enc("fo")).toBe("MZXQ");
    expect(enc("foo")).toBe("MZXW6");
    expect(enc("foob")).toBe("MZXW6YQ");
    expect(enc("fooba")).toBe("MZXW6YTB");
    expect(enc("foobar")).toBe("MZXW6YTBOI");
  });

  it("a 160-bit secret is 32 base32 characters, and the decoder gives back its 20 bytes, 200 times", () => {
    for (let i = 0; i < 200; i += 1) {
      const secret = randomBytes(20);
      const text = rfcBase32(secret);
      expect(text).toMatch(/^[A-Z2-7]{32}$/);
      expect(Buffer.from(base32Decode(text) ?? [])).toEqual(secret);
      // An authenticator app may show it in groups of four, in lower case.
      const grouped = text
        .toLowerCase()
        .replace(/(.{4})/g, "$1 ")
        .trim();
      expect(Buffer.from(base32Decode(grouped) ?? [])).toEqual(secret);
    }
  });

  it("at every second of three steps, the previous, current and next codes match and the one two away does not", () => {
    const secret = randomBytes(20);
    const base = 1_798_000_000; // a step boundary in 2026, seconds
    for (let s = base - STEP_SECONDS; s < base + 2 * STEP_SECONDS; s += 1) {
      const step = Math.floor(s / STEP_SECONDS);
      const now = s * 1000;
      for (const d of [-1, 0, 1])
        expect(matchingStep(secret, totpCode(secret, step + d), now)).toBe(step + d);
      for (const d of [-2, 2]) {
        const code = totpCode(secret, step + d);
        // A code two steps away can equal one inside the window by chance (1 in 10^6): skip that.
        const inside = [-1, 0, 1].some((k) => totpCode(secret, step + k) === code);
        if (!inside) expect(matchingStep(secret, code, now)).toBeNull();
      }
    }
  });
});

describe("ADR-041 §2.5: the stored form of a recovery code", () => {
  const SESSION_SECRET = "test-session-secret-of-at-least-32-bytes!!";
  const PERSON_P = "0f7a1c2e-6a52-4d3b-9a77-2f1d7e5c9b10";
  const PERSON_Q = "5b1d9c44-1e0a-4f55-8c3e-aa1b2c3d4e5f";
  const CODE = "ABCD2345EFGH";
  const key = Buffer.from(
    hkdfSync(
      "sha256",
      Buffer.from(SESSION_SECRET, "utf8"),
      Buffer.alloc(0),
      "second-step-recovery-v1",
      32,
    ),
  );
  const stored = (person: string, code: string) =>
    createHmac("sha256", key)
      .update(
        Buffer.concat([Buffer.from(person, "utf8"), Buffer.from([0]), Buffer.from(code, "utf8")]),
      )
      .digest("hex");

  it("is 64 hex characters and binds the person: one code of P and of Q are stored differently", () => {
    expect(stored(PERSON_P, CODE)).toMatch(/^[0-9a-f]{64}$/);
    expect(stored(PERSON_P, CODE)).not.toBe(stored(PERSON_Q, CODE));
  });

  it("the 0x00 separator matters: person ‖ code cannot be shifted into another pair", () => {
    // Without the separator "…10" + "ABCD…" and "…1" + "0ABCD…" would give one input.
    const p = PERSON_P.slice(0, -1);
    const shifted = `${PERSON_P.slice(-1)}${CODE}`;
    const bare = (person: string, code: string) =>
      createHmac("sha256", key).update(`${person}${code}`).digest("hex");
    expect(bare(PERSON_P, CODE)).toBe(bare(p, shifted)); // the collision the separator prevents
    expect(stored(PERSON_P, CODE)).not.toBe(stored(p, shifted));
  });

  it("a recovery code is 12 base32 characters, 60 bits: 2^60 values, never a 6-digit app code", () => {
    expect(CODE).toMatch(/^[A-Z2-7]{12}$/);
    expect(32 ** 12).toBe(2 ** 60);
    expect(/^[0-9]{6}$/.test(CODE)).toBe(false);
  });

  it.todo(
    "C2's module gives the same 64 hex characters as `stored` above for P, Q and CODE (import it here when it exists)",
  );
});
