// ADR-005 §2.3 and §5.3: the session cookie and the CSRF token, without a database.
import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  CSRF_COOKIE,
  SESSION_COOKIE,
  clearedCookies,
  csrfMatches,
  csrfToken,
  newSessionSecret,
  openSession,
  readCookie,
  safeEqual,
  sealSession,
  sessionCookies,
  sessionSecretHash,
} from "../../src/auth/session-cookie.js";

const KEY = "k".repeat(32);
const OTHER_KEY = "j".repeat(32);
const ID_A = "01900000-0000-7000-8000-00000000000a";
const ID_B = "01900000-0000-7000-8000-00000000000b";

describe("session cookie", () => {
  it("a sealed session opens to its id and the hash of its secret; the cookie never holds the hash", () => {
    const { secret, secretHash } = newSessionSecret();
    expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(secretHash).toBe(sessionSecretHash(secret));
    expect(secretHash).toMatch(/^[0-9a-f]{64}$/);
    const value = sealSession(KEY, ID_A, secret);
    expect(value).not.toContain(secretHash);
    expect(openSession(KEY, value)).toEqual({ sessionId: ID_A, secretHash });
    expect(newSessionSecret().secret).not.toBe(secret);
  });

  it("refuses every tampered or foreign value before any lookup", () => {
    const { secret } = newSessionSecret();
    const other = newSessionSecret().secret;
    const value = sealSession(KEY, ID_A, secret);
    const [id, sec, sig] = value.split(".") as [string, string, string];
    const bad: (string | undefined)[] = [
      undefined,
      "",
      "a.b.c",
      `${ID_B}.${sec}.${sig}`, // another session id with this signature
      `${id}.${other}.${sig}`, // another secret with this signature
      `${id}.${sec}.${sig.slice(0, -1)}${sig.endsWith("A") ? "B" : "A"}`,
      `${id}.${sec}`,
      `${id}.${sec}.${sig}.x`,
      `${id.toUpperCase()}.${sec}.${sig}`,
      sealSession(OTHER_KEY, ID_A, secret), // signed with another server secret
      `${value}${"x".repeat(200)}`,
      ` ${value}`,
    ];
    for (const v of bad) expect([v, openSession(KEY, v)]).toEqual([v, null]);
  });

  it("refuses to work with a weak server secret or a malformed session", () => {
    const { secret } = newSessionSecret();
    for (const key of ["", "short", "k".repeat(31)]) {
      expect(() => sealSession(key, ID_A, secret)).toThrow(RangeError);
      expect(() => openSession(key, "a.b.c")).toThrow(RangeError);
      expect(() => csrfToken(key, ID_A)).toThrow(RangeError);
    }
    expect(() => sealSession(KEY, "not-a-uuid", secret)).toThrow(RangeError);
    expect(() => sealSession(KEY, ID_A, "short")).toThrow(RangeError);
  });
});

describe("CSRF token (signed double submit)", () => {
  it("matches only this session's token", () => {
    const token = csrfToken(KEY, ID_A);
    expect(csrfMatches(KEY, ID_A, token)).toBe(true);
    // Another session's token (two tenants: A's token is useless for B).
    expect(csrfMatches(KEY, ID_B, token)).toBe(false);
    expect(csrfMatches(KEY, ID_A, csrfToken(KEY, ID_B))).toBe(false);
    // A token made with another key (planted by someone who cannot sign).
    expect(csrfMatches(KEY, ID_A, csrfToken(OTHER_KEY, ID_A))).toBe(false);
    for (const bad of [undefined, "", "x", `${token}x`, token.slice(1), "x".repeat(500)])
      expect(csrfMatches(KEY, ID_A, bad)).toBe(false);
  });

  it("a CSRF token cannot stand in for the session signature, nor the signature for the token", () => {
    const { secret } = newSessionSecret();
    const value = sealSession(KEY, ID_A, secret);
    const signature = value.split(".")[2] ?? "";
    expect(openSession(KEY, `${ID_A}.${secret}.${csrfToken(KEY, ID_A)}`)).toBeNull();
    expect(csrfMatches(KEY, ID_A, signature)).toBe(false);
  });

  it("the signature is HMAC-SHA256 over exactly `<id>.<secret>` (ADR-005 §2.3)", () => {
    const { secret } = newSessionSecret();
    const expected = createHmac("sha256", KEY)
      .update(`${ID_A}.${secret}`, "utf8")
      .digest("base64url");
    expect(sealSession(KEY, ID_A, secret)).toBe(`${ID_A}.${secret}.${expected}`);
    const csrf = createHmac("sha256", KEY).update(`csrf:${ID_A}`, "utf8").digest("base64url");
    expect(csrfToken(KEY, ID_A)).toBe(csrf);
  });

  it("the CSRF token is not the session signature and says nothing about the secret", () => {
    const { secret } = newSessionSecret();
    const value = sealSession(KEY, ID_A, secret);
    const token = csrfToken(KEY, ID_A);
    expect(value).not.toContain(token);
    expect(token).not.toContain(secret);
  });
});

describe("cookies on the wire", () => {
  it("the session cookie is __Host-, HttpOnly, Secure, SameSite=Strict, Path=/, no Domain", () => {
    const { secret } = newSessionSecret();
    const [session, csrf] = sessionCookies(KEY, ID_A, secret, 28_800);
    expect(session.startsWith(`${SESSION_COOKIE}=${sealSession(KEY, ID_A, secret)}; `)).toBe(true);
    for (const attr of ["Path=/", "Secure", "SameSite=Strict", "HttpOnly", "Max-Age=28800"])
      expect(session.split("; ")).toContain(attr);
    expect(session).not.toMatch(/Domain=/i);
    // The CSRF cookie must be readable by the page: same attributes, but not HttpOnly.
    expect(csrf.startsWith(`${CSRF_COOKIE}=${csrfToken(KEY, ID_A)}; `)).toBe(true);
    for (const attr of ["Path=/", "Secure", "SameSite=Strict", "Max-Age=28800"])
      expect(csrf.split("; ")).toContain(attr);
    expect(csrf).not.toMatch(/HttpOnly|Domain=/i);
    for (const age of [0, -1, 1.5, Number.NaN])
      expect(() => sessionCookies(KEY, ID_A, secret, age)).toThrow(RangeError);
  });

  it("sign-out clears both cookies with the same attributes", () => {
    const [session, csrf] = clearedCookies();
    expect(session).toBe(
      `${SESSION_COOKIE}=; Path=/; Secure; SameSite=Strict; HttpOnly; Max-Age=0`,
    );
    expect(csrf).toBe(`${CSRF_COOKIE}=; Path=/; Secure; SameSite=Strict; Max-Age=0`);
  });

  it("readCookie finds the exact name, and refuses a name sent twice", () => {
    const header = `a=1; ${SESSION_COOKIE}=VALUE.with=equals; ${CSRF_COOKIE}=T; z=9`;
    expect(readCookie(header, SESSION_COOKIE)).toBe("VALUE.with=equals");
    expect(readCookie(header, CSRF_COOKIE)).toBe("T");
    expect(readCookie(header, "levyrail_session")).toBeNull(); // not a suffix match
    expect(readCookie(`x${SESSION_COOKIE}=1`, SESSION_COOKIE)).toBeNull();
    expect(readCookie(`${SESSION_COOKIE}=good; ${SESSION_COOKIE}=evil`, SESSION_COOKIE)).toBeNull();
    expect(readCookie(undefined, SESSION_COOKIE)).toBeNull();
    expect(readCookie("garbage", SESSION_COOKIE)).toBeNull();
  });

  it("safeEqual compares strings of any length without throwing", () => {
    expect(safeEqual("abc", "abc")).toBe(true);
    expect(safeEqual("abc", "abd")).toBe(false);
    expect(safeEqual("abc", "abcd")).toBe(false);
    expect(safeEqual("", "")).toBe(true);
  });
});
