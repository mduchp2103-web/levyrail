// C4-IDTOKEN (#1361): an unreadable clock (an invalid `Date`) made `now` NaN, so both the expiry
// test (`exp <= now`) and the issued-in-the-future test (`iat > now + skew`) were false and an
// expired token passed. The check now refuses to run on a clock it cannot read.
import { createSign, generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { OAuthError, verifyIdToken } from "../src/index.js";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwks = {
  keys: [{ ...publicKey.export({ format: "jwk" }), kid: "k1", use: "sig", alg: "RS256" }],
};
const enc = (o: unknown): string => Buffer.from(JSON.stringify(o)).toString("base64url");
const NOW = new Date("2026-12-07T12:00:00Z");
const T = Math.floor(NOW.getTime() / 1000);
const sign = (claims: Record<string, unknown>): string => {
  const input = `${enc({ alg: "RS256", typ: "JWT", kid: "k1" })}.${enc(claims)}`;
  return `${input}.${createSign("RSA-SHA256").update(input).sign(privateKey).toString("base64url")}`;
};
const claims = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  iss: "https://accounts.google.com",
  aud: "client-1",
  sub: "1090000000000000001",
  email: "ann@example.com",
  email_verified: true,
  nonce: "nonce-1",
  iat: T - 5,
  exp: T + 3600,
  ...over,
});
const check = (now: Date) => ({
  issuers: ["https://accounts.google.com"],
  audience: "client-1",
  nonce: "nonce-1",
  jwks,
  now,
});
const codeOf = (f: () => unknown): string => {
  try {
    f();
    return "ok";
  } catch (e) {
    if (e instanceof OAuthError) return e.code;
    throw e;
  }
};

describe("verifyIdToken with a clock it cannot read", () => {
  it("an invalid Date is oauth_failed, even for a token that expired long ago", () => {
    const expired = sign(claims({ iat: T - 7200, exp: T - 3600 }));
    expect(codeOf(() => verifyIdToken(expired, check(NOW)))).toBe("oauth_failed");
    expect(codeOf(() => verifyIdToken(expired, check(new Date(Number.NaN))))).toBe("oauth_failed");
  });

  it("an invalid Date is oauth_failed for a token issued in the future too", () => {
    const future = sign(claims({ iat: T + 86_400, exp: T + 90_000 }));
    expect(codeOf(() => verifyIdToken(future, check(NOW)))).toBe("oauth_failed");
    expect(codeOf(() => verifyIdToken(future, check(new Date("garbage"))))).toBe("oauth_failed");
  });

  it("a readable clock still accepts a good token", () => {
    expect(codeOf(() => verifyIdToken(sign(claims()), check(NOW)))).toBe("ok");
  });
});
