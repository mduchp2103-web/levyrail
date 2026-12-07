import { describe, expect, it } from "vitest";
import {
  authorizeUrl,
  flowNonce,
  isLoginProvider,
  isShopifyShop,
  isToken,
  newState,
  pkceChallenge,
  pkceVerifier,
  randomToken,
  sameToken,
  sha256Hex,
  verifyShopifyHmac,
} from "../src/index.js";
import { createHmac } from "node:crypto";

const SECRET = "s".repeat(32);

describe("state, PKCE and nonce (ADR-011 §2.1)", () => {
  it("a state is 32 random bytes in base64url and only its SHA-256 is for the database", () => {
    const a = newState();
    const b = newState();
    expect(a.state).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a.stateHash).toBe(sha256Hex(a.state));
    expect(a.stateHash).toMatch(/^[0-9a-f]{64}$/);
    expect(a.state).not.toBe(b.state);
    expect(isToken(a.state)).toBe(true);
    for (const bad of ["", a.state + "x", a.state.slice(1), a.state.replace(/.$/, "="), 5, null])
      expect(isToken(bad), String(bad)).toBe(false);
  });

  it("the binding compare is true only for the same token", () => {
    const { state } = newState();
    expect(sameToken(state, state)).toBe(true);
    expect(sameToken(state, randomToken())).toBe(false);
    expect(sameToken(state, undefined)).toBe(false);
    expect(sameToken("", "")).toBe(false);
    expect(sameToken(state, state + "x")).toBe(false);
  });

  it("the PKCE challenge is RFC 7636's (appendix B)", () => {
    expect(pkceChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe(
      "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    );
  });

  it("verifier and nonce are derived from the state: stable, different per state, secret and label", () => {
    const s1 = newState().state;
    const s2 = newState().state;
    const v = pkceVerifier(SECRET, s1);
    expect(v).toMatch(/^[A-Za-z0-9_-]{43}$/); // RFC 7636 §4.1: 43 to 128 unreserved characters
    expect(pkceVerifier(SECRET, s1)).toBe(v);
    expect(pkceVerifier(SECRET, s2)).not.toBe(v);
    expect(pkceVerifier("t".repeat(32), s1)).not.toBe(v);
    expect(flowNonce(SECRET, s1)).not.toBe(v);
    expect(flowNonce(SECRET, s1)).toBe(flowNonce(SECRET, s1));
    expect(v).toBe(
      createHmac("sha256", SECRET).update(`oauth-pkce:${s1}`).digest().toString("base64url"),
    );
    expect(() => pkceVerifier("short", s1)).toThrow();
    expect(() => pkceVerifier(SECRET, "not a state")).toThrow();
    expect(() => flowNonce(SECRET, "")).toThrow();
  });
});

describe("the authorize URL", () => {
  const input = {
    clientId: "client-1",
    redirectUri: "https://app.example.com/v1/auth/oauth/google/callback",
    state: newState().state,
    codeChallenge: "challenge",
  };
  it("Google: code flow, least scopes, state, S256 and the nonce", () => {
    const u = new URL(authorizeUrl("google", { ...input, nonce: "n-1" }));
    expect(u.origin + u.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(Object.fromEntries(u.searchParams)).toEqual({
      response_type: "code",
      client_id: "client-1",
      redirect_uri: input.redirectUri,
      scope: "openid email",
      state: input.state,
      code_challenge: "challenge",
      code_challenge_method: "S256",
      nonce: "n-1",
    });
    expect(() => authorizeUrl("google", input)).toThrow();
  });
  it("GitHub: no nonce, read-only identity scopes", () => {
    const u = new URL(authorizeUrl("github", { ...input, nonce: "ignored" }));
    expect(u.origin + u.pathname).toBe("https://github.com/login/oauth/authorize");
    expect(u.searchParams.get("scope")).toBe("read:user user:email");
    expect(u.searchParams.get("code_challenge_method")).toBe("S256");
    expect(u.searchParams.has("nonce")).toBe(false);
  });
  it("only the debut's providers are providers", () => {
    expect(["google", "github"].every(isLoginProvider)).toBe(true);
    for (const bad of ["apple", "Google", "", "__proto__", "toString", 1, null])
      expect(isLoginProvider(bad), String(bad)).toBe(false);
  });
});

describe("Shopify (ADR-011 §2.5)", () => {
  const secret = "shpss_test";
  const signed = (params: Record<string, string>): URLSearchParams => {
    const msg = Object.keys(params)
      .sort()
      .map((k) => `${k}=${params[k] ?? ""}`)
      .join("&");
    const q = new URLSearchParams(params);
    q.set("hmac", createHmac("sha256", secret).update(msg).digest("hex"));
    return q;
  };
  const params = { code: "c0de", shop: "acme.myshopify.com", state: "st", timestamp: "1337178173" };

  it("accepts the signature over the sorted other parameters, and nothing else", () => {
    expect(verifyShopifyHmac(signed(params), secret)).toBe(true);
    expect(verifyShopifyHmac(signed(params), "another secret")).toBe(false);
    const changed = signed(params);
    changed.set("shop", "evil.myshopify.com");
    expect(verifyShopifyHmac(changed, secret)).toBe(false);
    const extra = signed(params);
    extra.append("host", "x");
    expect(verifyShopifyHmac(extra, secret)).toBe(false);
    const twice = signed(params);
    twice.append("shop", "acme.myshopify.com");
    expect(verifyShopifyHmac(twice, secret)).toBe(false);
    const twoHmacs = signed(params);
    twoHmacs.append("hmac", twoHmacs.get("hmac") ?? "");
    expect(verifyShopifyHmac(twoHmacs, secret)).toBe(false);
    const none = new URLSearchParams(params);
    expect(verifyShopifyHmac(none, secret)).toBe(false);
    const upper = signed(params);
    upper.set("hmac", (upper.get("hmac") ?? "").toUpperCase());
    expect(verifyShopifyHmac(upper, secret)).toBe(false);
    const short = signed(params);
    short.set("hmac", "ab");
    expect(verifyShopifyHmac(short, secret)).toBe(false);
  });

  it("a shop host is a myshopify.com name and nothing that could redirect elsewhere", () => {
    expect(isShopifyShop("acme.myshopify.com")).toBe(true);
    expect(isShopifyShop("a-1.myshopify.com")).toBe(true);
    for (const bad of [
      "acme.myshopify.com.evil.com",
      "evil.com/acme.myshopify.com",
      "acme.myshopify.com/",
      "ACME.myshopify.com",
      "-acme.myshopify.com",
      "a.b.myshopify.com",
      "myshopify.com",
      "acme.myshopify.com:443",
      "acme@x.myshopify.com",
      "a".repeat(62) + ".myshopify.com",
      "",
      7,
    ])
      expect(isShopifyShop(bad), String(bad)).toBe(false);
  });
});
