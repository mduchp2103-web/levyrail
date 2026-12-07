import { createSign, generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  type FetchLike,
  OAuthError,
  exchangeCode,
  readIdentity,
  verifyIdToken,
} from "../src/index.js";

// A fake provider behind the injected fetch (ADR-011 §5): its own RSA key, its own JWKS.
const pair = (kid: string) => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return {
    kid,
    privateKey,
    jwk: { ...publicKey.export({ format: "jwk" }), kid, use: "sig", alg: "RS256" },
  };
};
const K1 = pair("k1");
const K2 = pair("k2");
const JWKS = { keys: [K1.jwk, K2.jwk] };
const enc = (o: unknown): string => Buffer.from(JSON.stringify(o)).toString("base64url");
const NOW = new Date("2026-12-07T12:00:00Z");
const T = Math.floor(NOW.getTime() / 1000);
const CLIENT = "client-1.apps.example";

const claims = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  iss: "https://accounts.google.com",
  aud: CLIENT,
  sub: "1090000000000000001",
  email: "ann@example.com",
  email_verified: true,
  nonce: "nonce-1",
  iat: T - 5,
  exp: T + 3600,
  ...over,
});
const sign = (
  c: Record<string, unknown>,
  key = K1,
  header: Record<string, unknown> = { alg: "RS256", typ: "JWT", kid: key.kid },
): string => {
  const input = `${enc(header)}.${enc(c)}`;
  const sig = createSign("RSA-SHA256").update(input).sign(key.privateKey).toString("base64url");
  return `${input}.${sig}`;
};
const check = {
  issuers: ["https://accounts.google.com", "accounts.google.com"],
  audience: CLIENT,
  nonce: "nonce-1",
  jwks: JWKS,
  now: NOW,
};
const codeOf = (f: () => unknown): string => {
  try {
    f();
    return "ok";
  } catch (e) {
    if (e instanceof OAuthError) return e.code;
    throw e;
  }
};
const codeOfAsync = async (f: () => Promise<unknown>): Promise<string> => {
  try {
    await f();
    return "ok";
  } catch (e) {
    if (e instanceof OAuthError) return e.code;
    throw e;
  }
};

describe("ID token (ADR-011 §5 test 1)", () => {
  it("a good token gives the subject and the verified address", () => {
    expect(verifyIdToken(sign(claims()), check)).toEqual({
      subject: "1090000000000000001",
      email: "ann@example.com",
    });
    // Google's other issuer spelling, the second key, and `aud` as a list with `azp`.
    expect(
      verifyIdToken(
        sign(claims({ iss: "accounts.google.com", aud: [CLIENT, "x"], azp: CLIENT }), K2),
        check,
      ).subject,
    ).toBe("1090000000000000001");
  });

  it("an address is returned only when the provider says it is verified", () => {
    for (const v of [false, "true", 1, undefined, null])
      expect(verifyIdToken(sign(claims({ email_verified: v })), check).email, String(v)).toBeNull();
    expect(verifyIdToken(sign(claims({ email: undefined })), check).email).toBeNull();
  });

  it("refuses a wrong issuer, audience, nonce, signature, key, algorithm or time", () => {
    const good = sign(claims());
    const [h, p, s] = good.split(".") as [string, string, string];
    const forged = `${h}.${enc(claims({ sub: "attacker" }))}.${s}`;
    const stranger = pair("k1"); // same kid, another key
    const bad: [string, unknown][] = [
      ["issuer", sign(claims({ iss: "https://accounts.example.com" }))],
      ["audience", sign(claims({ aud: "another-client" }))],
      ["audience list without ours", sign(claims({ aud: ["x", "y"], azp: CLIENT }))],
      ["audience list, azp not ours", sign(claims({ aud: [CLIENT, "x"], azp: "x" }))],
      ["nonce", sign(claims({ nonce: "nonce-2" }))],
      ["no nonce", sign(claims({ nonce: undefined }))],
      ["expired", sign(claims({ exp: T }))],
      ["no exp", sign(claims({ exp: undefined }))],
      ["issued in the future", sign(claims({ iat: T + 600 }))],
      ["no subject", sign(claims({ sub: "" }))],
      ["payload changed after signing", forged],
      ["signed by another key with the same kid", sign(claims(), stranger)],
      ["unknown kid", sign(claims(), K1, { alg: "RS256", kid: "k9" })],
      ["alg none", `${enc({ alg: "none", kid: "k1" })}.${p}.`],
      ["alg HS256", sign(claims(), K1, { alg: "HS256", kid: "k1" })],
      ["no kid", sign(claims(), K1, { alg: "RS256" })],
      ["two parts", `${h}.${p}`],
      ["not a string", 7],
      ["not JSON", "a.b.c"],
      ["too long", good + "A".repeat(20_000)],
    ];
    for (const [name, token] of bad)
      expect(
        codeOf(() => verifyIdToken(token, check)),
        name,
      ).toBe("oauth_failed");
    expect(codeOf(() => verifyIdToken(good, { ...check, jwks: {} }))).toBe("oauth_failed");
    expect(codeOf(() => verifyIdToken(good, { ...check, jwks: null }))).toBe("oauth_failed");
    expect(codeOf(() => verifyIdToken(good, check))).toBe("ok");
  });
});

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
}
const fake = (routes: Record<string, { status?: number; body: unknown } | "throw">) => {
  const calls: Call[] = [];
  const fetch: FetchLike = (url, init) => {
    calls.push({ url, ...init });
    const r = routes[url];
    if (r === undefined || r === "throw") return Promise.reject(new Error("network"));
    const text = typeof r.body === "string" ? r.body : JSON.stringify(r.body);
    return Promise.resolve({ status: r.status ?? 200, text: () => Promise.resolve(text) });
  };
  return { fetch, calls };
};
const EX = {
  clientId: CLIENT,
  clientSecret: "client-secret",
  code: "the code",
  redirectUri: "https://app.example.com/v1/auth/oauth/google/callback",
  codeVerifier: "verifier",
};
const GOOGLE_TOKEN = "https://oauth2.googleapis.com/token";
const GOOGLE_JWKS = "https://www.googleapis.com/oauth2/v3/certs";
const GH_TOKEN = "https://github.com/login/oauth/access_token";
const GH_USER = "https://api.github.com/user";
const GH_EMAILS = "https://api.github.com/user/emails";

describe("code exchange", () => {
  it("posts the code, the verifier and the configured redirect URI as a form", async () => {
    const f = fake({
      [GOOGLE_TOKEN]: { body: { access_token: "at", id_token: "idt", expires_in: 3599 } },
    });
    expect(await exchangeCode("google", EX, f.fetch)).toEqual({
      accessToken: "at",
      idToken: "idt",
    });
    expect(f.calls).toHaveLength(1);
    const c = f.calls[0];
    expect(c?.method).toBe("POST");
    expect(c?.headers["content-type"]).toBe("application/x-www-form-urlencoded");
    expect(Object.fromEntries(new URLSearchParams(c?.body))).toEqual({
      grant_type: "authorization_code",
      code: "the code",
      redirect_uri: EX.redirectUri,
      client_id: CLIENT,
      client_secret: "client-secret",
      code_verifier: "verifier",
    });
  });

  it("maps failures to the closed list and never passes the provider's text on", async () => {
    const run = (r: { status?: number; body: unknown } | "throw") =>
      codeOfAsync(() => exchangeCode("github", EX, fake({ [GH_TOKEN]: r }).fetch));
    expect(await run({ body: { access_token: "gho_x", token_type: "bearer" } })).toBe("ok");
    // GitHub answers 200 with an error body for a bad code.
    expect(
      await run({ body: { error: "bad_verification_code", error_description: "SECRET TEXT" } }),
    ).toBe("oauth_failed");
    expect(await run({ status: 400, body: { error: "invalid_grant" } })).toBe("oauth_failed");
    expect(await run({ status: 503, body: "down" })).toBe("provider_unavailable");
    expect(await run({ body: "<html>" })).toBe("provider_unavailable");
    // An oversized body is refused even when it is good JSON with a token in it.
    expect(await run({ body: { access_token: "a".repeat(70_000) } })).toBe("provider_unavailable");
    expect(await run({ body: [] })).toBe("oauth_failed");
    expect(await run("throw")).toBe("provider_unavailable");
    try {
      await exchangeCode(
        "github",
        EX,
        fake({ [GH_TOKEN]: { body: { error: "x", error_description: "SECRET TEXT" } } }).fetch,
      );
    } catch (e) {
      expect(String(e) + JSON.stringify(e)).not.toContain("SECRET TEXT");
    }
  });
});

describe("who the provider says it is", () => {
  const deps = (fetch: FetchLike) => ({ fetch, now: NOW, clientId: CLIENT, nonce: "nonce-1" });

  it("Google: from the verified ID token, with the provider's keys", async () => {
    const f = fake({ [GOOGLE_JWKS]: { body: JWKS } });
    expect(
      await readIdentity("google", { accessToken: "at", idToken: sign(claims()) }, deps(f.fetch)),
    ).toEqual({
      subject: "1090000000000000001",
      email: "ann@example.com",
    });
    expect(f.calls.map((c) => c.url)).toEqual([GOOGLE_JWKS]);
    expect(
      await codeOfAsync(() =>
        readIdentity("google", { accessToken: "at", idToken: null }, deps(f.fetch)),
      ),
    ).toBe("oauth_failed");
    expect(
      await codeOfAsync(() =>
        readIdentity(
          "google",
          { accessToken: "at", idToken: sign(claims({ nonce: "other" })) },
          deps(f.fetch),
        ),
      ),
    ).toBe("oauth_failed");
    const down = fake({ [GOOGLE_JWKS]: { status: 500, body: "" } });
    expect(
      await codeOfAsync(() =>
        readIdentity("google", { accessToken: "at", idToken: sign(claims()) }, deps(down.fetch)),
      ),
    ).toBe("provider_unavailable");
  });

  it("GitHub: the numeric id, and only the address that is primary and verified", async () => {
    const emails = [
      { email: "old@example.com", primary: false, verified: true },
      { email: "bob@example.com", primary: true, verified: true },
    ];
    const f = fake({
      [GH_USER]: { body: { id: 4242, login: "bob", email: "public@example.com" } },
      [GH_EMAILS]: { body: emails },
    });
    expect(
      await readIdentity("github", { accessToken: "gho_x", idToken: null }, deps(f.fetch)),
    ).toEqual({
      subject: "4242",
      email: "bob@example.com",
    });
    expect(
      f.calls.every((c) => c.method === "GET" && c.headers.authorization === "Bearer gho_x"),
    ).toBe(true);

    const noVerified = async (list: unknown) =>
      (
        await readIdentity(
          "github",
          { accessToken: "gho_x", idToken: null },
          deps(fake({ [GH_USER]: { body: { id: 4242 } }, [GH_EMAILS]: { body: list } }).fetch),
        )
      ).email;
    // The public profile address is never used; an unverified primary is not an address.
    expect(
      await noVerified([{ email: "bob@example.com", primary: true, verified: false }]),
    ).toBeNull();
    expect(
      await noVerified([{ email: "bob@example.com", primary: false, verified: true }]),
    ).toBeNull();
    expect(await noVerified([])).toBeNull();
    expect(await noVerified({ message: "x" })).toBeNull();

    for (const user of [{ id: "4242" }, { id: 0 }, { id: 1.5 }, { login: "bob" }, []])
      expect(
        await codeOfAsync(() =>
          readIdentity(
            "github",
            { accessToken: "gho_x", idToken: null },
            deps(fake({ [GH_USER]: { body: user }, [GH_EMAILS]: { body: emails } }).fetch),
          ),
        ),
        JSON.stringify(user),
      ).toBe("oauth_failed");
    expect(
      await codeOfAsync(() =>
        readIdentity("github", { accessToken: null, idToken: null }, deps(f.fetch)),
      ),
    ).toBe("oauth_failed");
    expect(
      await codeOfAsync(() =>
        readIdentity(
          "github",
          { accessToken: "gho_x", idToken: null },
          deps(fake({ [GH_USER]: { status: 401, body: {} } }).fetch),
        ),
      ),
    ).toBe("oauth_failed");
  });
});
