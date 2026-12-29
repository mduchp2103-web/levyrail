// ADR-005 §18 (the owner's page): the pure parts of the second step. A TOTP code (RFC 6238, SHA-1, 30 s,
// 6 digits) against a base32 secret of at least 160 bits, with the previous, current and next step;
// the step-up cookie value: an expiry (10 minutes, never renewed) and an HMAC bound to the owner's id
// and to one session. Two users and two sessions: a cookie of one is no cookie of the other.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  COOKIE_LIFE_SECONDS,
  base32Decode,
  issueOwnerCookie,
  matchingStep,
  ownerConfig,
  ownerCookieKey,
  totpCode,
  verifyOwnerCookie,
} from "../src/owner/step-up.js";

// RFC 6238 appendix B secret "12345678901234567890", base32.
const RFC_SECRET_B32 = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const OWNER = "0f7a1c2e-6a52-4d3b-9a77-2f1d7e5c9b10";
const OTHER = "5b1d9c44-1e0a-4f55-8c3e-aa1b2c3d4e5f";

describe("TOTP: the RFC 6238 vectors, six digits", () => {
  const secret = base32Decode(RFC_SECRET_B32);
  it("the 6-digit codes of the appendix B times", () => {
    expect(secret).not.toBeNull();
    const s = secret as Uint8Array;
    const at = (seconds: number) => totpCode(s, Math.floor(seconds / 30));
    expect(at(59)).toBe("287082");
    expect(at(1111111109)).toBe("081804");
    expect(at(1111111111)).toBe("050471");
    expect(at(1234567890)).toBe("005924");
    expect(at(2000000000)).toBe("279037");
  });
  it("the previous, current and next step match; two steps away do not; the step is returned", () => {
    const s = secret as Uint8Array;
    const now = 1111111111_000; // step 37037037
    const step = Math.floor(now / 30_000);
    expect(matchingStep(s, totpCode(s, step), now)).toBe(step);
    expect(matchingStep(s, totpCode(s, step - 1), now)).toBe(step - 1);
    expect(matchingStep(s, totpCode(s, step + 1), now)).toBe(step + 1);
    expect(matchingStep(s, totpCode(s, step - 2), now)).toBeNull();
    expect(matchingStep(s, totpCode(s, step + 2), now)).toBeNull();
  });
  it("anything that is not six digits is no code", () => {
    const s = secret as Uint8Array;
    const now = 1111111111_000;
    const good = totpCode(s, Math.floor(now / 30_000));
    for (const bad of [
      "",
      "12345",
      `${good}0`,
      ` ${good}`,
      `${good} `,
      "abcdef",
      "12345é",
      good.slice(0, 5),
    ])
      expect([bad, matchingStep(s, bad, now)]).toEqual([bad, null]);
  });
});

describe("the secret and the owner, from the environment", () => {
  it("base32: upper or lower case, spaces and = ignored; other characters refused", () => {
    expect(base32Decode("gezd gnbv gy3t qojq gezd gnbv gy3t qojq")).toEqual(
      base32Decode(RFC_SECRET_B32),
    );
    expect(base32Decode(`${RFC_SECRET_B32}====`)).toEqual(base32Decode(RFC_SECRET_B32));
    for (const bad of ["", "1", "GEZD0", "GEZD-GNBV", "GEZDGNBV!"])
      expect([bad, base32Decode(bad)]).toEqual([bad, null]);
  });
  it("the owner needs a UUID and a secret of at least 160 bits; anything else is nobody", () => {
    const ok = ownerConfig({
      LEVYRAIL_OWNER_USER_ID: OWNER,
      LEVYRAIL_OWNER_TOTP_SECRET: RFC_SECRET_B32,
    });
    expect(ok?.ownerId).toBe(OWNER);
    expect(ownerConfig({})).toBeNull();
    expect(ownerConfig({ LEVYRAIL_OWNER_USER_ID: OWNER })).toBeNull();
    expect(ownerConfig({ LEVYRAIL_OWNER_TOTP_SECRET: RFC_SECRET_B32 })).toBeNull();
    expect(
      ownerConfig({
        LEVYRAIL_OWNER_USER_ID: "not-a-uuid",
        LEVYRAIL_OWNER_TOTP_SECRET: RFC_SECRET_B32,
      }),
    ).toBeNull();
    expect(
      ownerConfig({
        LEVYRAIL_OWNER_USER_ID: OWNER,
        LEVYRAIL_OWNER_TOTP_SECRET: "GEZDGNBVGY3TQOJQ",
      }),
    ).toBeNull(); // 80 bits
    expect(
      ownerConfig({ LEVYRAIL_OWNER_USER_ID: OWNER, LEVYRAIL_OWNER_TOTP_SECRET: "GEZD0" }),
    ).toBeNull();
    expect(
      ownerConfig({
        LEVYRAIL_OWNER_USER_ID: ` ${OWNER}`,
        LEVYRAIL_OWNER_TOTP_SECRET: RFC_SECRET_B32,
      }),
    ).toBeNull();
  });
});

describe("the step-up cookie", () => {
  const key = ownerCookieKey(base32Decode(RFC_SECRET_B32) as Uint8Array);
  const now = 1_800_000_000_000;
  const mk = (over: Partial<{ ownerId: string; sessionId: string; nowMs: number }> = {}) =>
    issueOwnerCookie({ key, ownerId: OWNER, sessionId: "session-a", nowMs: now, ...over });
  const ok = (
    value: string,
    over: Partial<{ ownerId: string; sessionId: string; nowMs: number }> = {},
  ) =>
    verifyOwnerCookie({ key, ownerId: OWNER, sessionId: "session-a", nowMs: now, value, ...over });

  it("lives 10 minutes and is bound to the owner id and to the session", () => {
    expect(COOKIE_LIFE_SECONDS).toBe(600);
    const v = mk();
    expect(ok(v)).toBe(true);
    expect(ok(v, { nowMs: now + 599_000 })).toBe(true);
    expect(ok(v, { nowMs: now + 600_000 })).toBe(false); // expired
    expect(ok(v, { sessionId: "session-b" })).toBe(false); // another session
    expect(ok(v, { ownerId: OTHER })).toBe(false); // the owner changed: old cookies end
    expect(v).not.toContain(OWNER);
    expect(v).not.toContain("session-a");
  });
  it("a cookie made for another owner or another session is refused, and so is a forged or changed one", () => {
    expect(ok(mk({ ownerId: OTHER }))).toBe(false);
    expect(ok(mk({ sessionId: "session-b" }))).toBe(false);
    const v = mk();
    const [ver, exp, mac] = v.split(".") as [string, string, string];
    expect(ok(`${ver}.${String(Number(exp) + 1000)}.${mac}`)).toBe(false); // the expiry extended
    expect(ok(`${ver}.${exp}.${mac.slice(0, -2)}AA`)).toBe(false);
    expect(ok(`v2.${exp}.${mac}`)).toBe(false);
    for (const junk of [
      "",
      "x",
      "v1..",
      "v1.abc.def",
      `${v}.extra`,
      "v1.99999999999999999999.AAAA",
    ])
      expect([junk, ok(junk)]).toEqual([junk, false]);
  });
  it("another secret makes another key: a cookie from one secret is no cookie for another", () => {
    const other = ownerCookieKey(
      base32Decode("MFRGGZDFMZTWQ2LKNNWG23TPOBYXE43UOV3HO6DZPJ4Q") as Uint8Array,
    );
    expect(
      ok(issueOwnerCookie({ key: other, ownerId: OWNER, sessionId: "session-a", nowMs: now })),
    ).toBe(false);
  });
  it("the session is hashed: the cookie does not hold the session id", () => {
    const h = createHash("sha256").update("session-a").digest("hex");
    expect(mk()).not.toContain(h);
  });
});
