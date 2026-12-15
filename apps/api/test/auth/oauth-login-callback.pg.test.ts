// REAL POSTGRES, ADR-011 §2.2, §2.3, §5 tests 2 to 6; api-spec §6.2a:
// `GET /v1/auth/oauth/{provider}/callback`, then `POST /v1/auth/magic-link/verify` with the browser
// binding. The providers are fakes behind the injected `fetch` (their own RSA key and JWKS for
// Google; `/user` and `/user/emails` for GitHub). The flow goes through the auth pool
// (`levyrail_auth`) as in production. Two tenants: every sign-in here makes or reaches an account,
// and the tests check that two addresses are two accounts that never meet, and that one person
// reached by three ways (magic link, Google, GitHub) is one account.
import { createHash, createSign, generateKeyPairSync } from "node:crypto";
import * as schema from "@levyrail/db";
import { type Db, createMagicLink } from "@levyrail/db";
import { type FetchLike, flowNonce, pkceVerifier } from "@levyrail/oauth-core";
import { type SQL, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Hono } from "hono";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../../packages/db/test/pg.js";
import { FakeEmailSender } from "../../src/auth/email-sender.js";
import { fakeHumanCheck } from "../../src/auth/human-check.js";
import { keyedHash, newToken, tokenHash } from "../../src/auth/identity.js";
import type { AuthDeps } from "../../src/auth/magic-link.js";
import { registerMagicLinkVerify } from "../../src/auth/magic-link-verify.js";
import {
  OAUTH_COOKIE,
  type OAuthLoginDeps,
  registerOAuthLoginCallback,
  registerOAuthLoginStart,
} from "../../src/auth/oauth-login.js";

const KEY = "k".repeat(32);
const SECRET = "s".repeat(40);
const ORIGIN = "https://app.example.com";
const G = { clientId: "g-client.apps.example", clientSecret: "g-secret" };
const GH = { clientId: "gh-client", clientSecret: "gh-secret" };
const CLEAR = `${OAUTH_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`;
const LABEL = "ops:on-call";
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

/** What the fake provider answers for one authorization code. */
interface Grant {
  state: string;
  subject: string;
  email: string;
  verified: boolean;
}

/** The fake Google and GitHub: one RSA key, one JWKS, codes registered by the test. */
const provider = () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwks = {
    keys: [{ ...publicKey.export({ format: "jwk" }), kid: "k1", use: "sig", alg: "RS256" }],
  };
  const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const sign = (claims: Record<string, unknown>) => {
    const input = `${enc({ alg: "RS256", typ: "JWT", kid: "k1" })}.${enc(claims)}`;
    return `${input}.${createSign("RSA-SHA256").update(input).sign(privateKey).toString("base64url")}`;
  };
  const codes = new Map<string, Grant>();
  const calls: string[] = [];
  const json = (body: unknown, status = 200) =>
    Promise.resolve({ status, text: () => Promise.resolve(JSON.stringify(body)) });
  const fetch: FetchLike = (url, init) => {
    calls.push(url);
    const form = new URLSearchParams(init.body ?? "");
    const code = form.get("code") ?? "";
    const grant = codes.get(code);
    if (
      url === "https://oauth2.googleapis.com/token" ||
      url === "https://github.com/login/oauth/access_token"
    ) {
      // The code is the provider's own, and PKCE proves this flow started it.
      if (grant === undefined || form.get("code_verifier") !== pkceVerifier(SECRET, grant.state))
        return json({ error: "invalid_grant" }, url.includes("github") ? 200 : 400);
      if (url.includes("github")) return json({ access_token: `gh-${code}`, token_type: "bearer" });
      const t = Math.floor(Date.now() / 1000);
      return json({
        access_token: "ya29.x",
        id_token: sign({
          iss: "https://accounts.google.com",
          aud: G.clientId,
          sub: grant.subject,
          email: grant.email,
          email_verified: grant.verified,
          nonce: flowNonce(SECRET, grant.state),
          iat: t - 5,
          exp: t + 3600,
        }),
      });
    }
    if (url === "https://www.googleapis.com/oauth2/v3/certs") return json(jwks);
    const bearer = init.headers.authorization?.replace(/^Bearer gh-/, "") ?? "";
    const gh = codes.get(bearer);
    if (gh === undefined) return json({ message: "Bad credentials" }, 401);
    if (url === "https://api.github.com/user")
      return json({ id: Number(gh.subject), login: "octo" });
    if (url === "https://api.github.com/user/emails")
      return json([
        { email: "noise@example.net", primary: false, verified: true },
        { email: gh.email, primary: true, verified: gh.verified },
      ]);
    return json({}, 404);
  };
  return { fetch, codes, calls };
};

describePg("GET /v1/auth/oauth/{provider}/callback then verify, on real Postgres", () => {
  let pgx: FreshPostgres;
  let authPool: pg.Pool;
  let auth: Db;
  let n = 0;
  const fake = provider();

  beforeAll(async () => {
    pgx = await freshPostgres();
    authPool = new pg.Pool({ ...pgx.adminPool.options, max: 20 });
    // Idle clients are terminated when the test database is dropped; that is expected.
    authPool.on("error", () => undefined);
    authPool.on("connect", (client) => {
      void client.query("set role levyrail_auth");
    });
    auth = drizzle(authPool, { schema });
  });
  afterAll(async () => {
    await authPool.end();
    await pgx.close();
  });

  /** One browser's API: a fresh client address, so no test shares a per-IP bucket. */
  const build = () => {
    const ip = `198.51.100.${String(++n)}`;
    const deps: AuthDeps = {
      authDb: auth,
      limitDb: pgx.app,
      humanCheck: fakeHumanCheck(),
      emailSender: new FakeEmailSender(),
      ipHashKey: KEY,
      appOrigin: ORIGIN,
      socketAddress: () => ip,
      magicLinkIpPerHour: 1000,
    };
    const oauth: OAuthLoginDeps = { providers: { google: G, github: GH }, fetch: fake.fetch };
    const app = new Hono();
    registerOAuthLoginStart(app, deps, oauth, SECRET);
    registerOAuthLoginCallback(app, deps, oauth, SECRET);
    registerMagicLinkVerify(app, {
      authDb: auth,
      db: pgx.app,
      sessionSecret: SECRET,
      ipHashKey: KEY,
      signupsPerIpDay: 1000,
      freeBudgetMicros: 5_000_000n,
      socketAddress: () => ip,
    });
    return app;
  };
  const app = { current: undefined as Hono | undefined };
  const api = () => (app.current ??= build());

  const count = async (q: SQL) => (await queryRows<{ n: number }>(pgx.admin, q))[0]?.n ?? -1;
  const tokens = () => count(sql`select count(*)::int as n from magic_link_tokens`);
  const people = () => count(sql`select count(*)::int as n from people`);
  const identities = () => count(sql`select count(*)::int as n from user_identities`);
  const sessions = () => count(sql`select count(*)::int as n from sessions`);

  /** Starts a flow; the state is the cookie's value. */
  const start = async (p: "google" | "github", a = api()): Promise<string> => {
    const r = await a.request(`/v1/auth/oauth/${p}/start`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: "turnstile_token=fake-human-token",
    });
    expect(r.status).toBe(303);
    const m = new RegExp(`^${OAUTH_COOKIE}=([A-Za-z0-9_-]{43});`).exec(
      r.headers.get("Set-Cookie") ?? "",
    );
    return m?.[1] ?? "";
  };
  /** The provider sends the browser back; `cookie` is what that browser holds. */
  const callback = async (
    p: string,
    query: Record<string, string>,
    cookie: string | undefined,
    a = api(),
  ) =>
    await a.request(`/v1/auth/oauth/${p}/callback?${new URLSearchParams(query).toString()}`, {
      headers: cookie === undefined ? {} : { Cookie: `${OAUTH_COOKIE}=${cookie}; other=1` },
    });
  let codeN = 0;
  /** A grant at the provider for `state`, and its code. */
  const grant = (state: string, subject: string, email: string, verified = true) => {
    const code = `code-${String(++codeN)}`;
    fake.codes.set(code, { state, subject, email, verified });
    return code;
  };
  const refusedWith = (r: Response, error: string) => {
    expect(r.status).toBe(303);
    expect(r.headers.get("Location")).toBe(`${ORIGIN}/sign-in?error=${error}`);
    expect(r.headers.get("Set-Cookie")).toBe(CLEAR);
    expect(r.headers.get("Cache-Control")).toBe("no-store");
  };
  /** A full good callback: the token from the fragment and the binding cookie. */
  const signedInAtProvider = async (p: "google" | "github", subject: string, email: string) => {
    const state = await start(p);
    const r = await callback(p, { code: grant(state, subject, email), state }, state);
    expect(r.status).toBe(303);
    const to = r.headers.get("Location") ?? "";
    const m = /^https:\/\/app\.example\.com\/auth\/callback#token=([A-Za-z0-9_-]{43})$/.exec(to);
    expect(m, to).not.toBeNull();
    const set = r.headers.get("Set-Cookie") ?? "";
    const b = new RegExp(
      `^${OAUTH_COOKIE}=([A-Za-z0-9_-]{43}); Path=/; Max-Age=60; HttpOnly; Secure; SameSite=Lax$`,
    ).exec(set);
    expect(b, set).not.toBeNull();
    expect(b?.[1]).not.toBe(state);
    return { token: m?.[1] ?? "", binding: b?.[1] ?? "" };
  };
  const verify = async (token: string, binding: string | undefined, a = api()) =>
    await a.request("/v1/auth/magic-link/verify", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(binding === undefined ? {} : { Cookie: `${OAUTH_COOKIE}=${binding}` }),
      },
      body: JSON.stringify({ token }),
    });
  const orgOf = async (r: Response) => {
    expect(r.status).toBe(200);
    return (await r.clone().json()) as { org: { id: string }; user: { id: string } };
  };
  const consumed = async (token: string) =>
    (
      await queryRows<{ c: boolean }>(
        pgx.admin,
        sql`select consumed_at is not null as c from magic_link_tokens where token_hash = ${tokenHash(token)}`,
      )
    )[0]?.c;
  let addr = 0;
  const email = (name: string) => `${name}${String(++addr)}@example.com`;

  it("§5.2: no cookie, another browser's cookie, a used, expired or other provider's state: refused, no token", async () => {
    app.current = build();
    const before = await tokens();
    const s1 = await start("google");
    const s2 = await start("google");
    const code = grant(s1, "g-refused-1", email("ref"));
    fake.calls.length = 0;
    // No cookie, the cookie of another flow, a cookie that is not of the token form: refused
    // before any call to the provider.
    refusedWith(await callback("google", { code, state: s1 }, undefined), "oauth_failed");
    refusedWith(await callback("google", { code, state: s1 }, s2), "oauth_failed");
    refusedWith(await callback("google", { code, state: s1 }, `${s1}x`), "oauth_failed");
    refusedWith(await callback("google", { code }, s1), "oauth_failed");
    expect(fake.calls).toEqual([]);
    // The state of a Google flow brought to the GitHub callback: refused, and it stays good for
    // Google.
    const ghCode = grant(s1, "4242", email("ref"));
    refusedWith(await callback("github", { code: ghCode, state: s1 }, s1), "oauth_failed");
    expect(await tokens()).toBe(before);
    expect((await callback("google", { code, state: s1 }, s1)).headers.get("Location")).toMatch(
      /#token=/,
    );
    // Used: a second callback of that flow.
    refusedWith(
      await callback("google", { code: grant(s1, "g-refused-1", email("ref")), state: s1 }, s1),
      "oauth_failed",
    );
    // Expired: the flow is older than its ten minutes.
    await pgx.admin.execute(
      sql`update oauth_flows set created_at = created_at - interval '11 minutes',
             expires_at = expires_at - interval '11 minutes' where state_hash = ${sha(s2)}`,
    );
    refusedWith(
      await callback("google", { code: grant(s2, "g-refused-2", email("ref")), state: s2 }, s2),
      "oauth_failed",
    );
    expect(await tokens()).toBe(before + 1);
  });

  it("§5.2: two concurrent callbacks of one state: exactly one token", async () => {
    app.current = build();
    const before = await tokens();
    const state = await start("github");
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        callback("github", { code: grant(state, "777", email(`race${String(i)}x`)), state }, state),
      ),
    );
    const good = results.filter((r) => (r.headers.get("Location") ?? "").includes("#token="));
    expect(good).toHaveLength(1);
    for (const r of results) if (!good.includes(r)) refusedWith(r, "oauth_failed");
    expect(await tokens()).toBe(before + 1);
  });

  it("§5.3: the person says no, an unverified Google address, an unverified GitHub primary: no person, no token", async () => {
    app.current = build();
    const [t, p, i] = [await tokens(), await people(), await identities()];
    const s0 = await start("google");
    refusedWith(
      await callback("google", { error: "access_denied", state: s0 }, s0),
      "oauth_denied",
    );
    const s1 = await start("google");
    refusedWith(await callback("google", { error: "server_error", state: s1 }, s1), "oauth_failed");
    const s2 = await start("google");
    refusedWith(
      await callback(
        "google",
        { code: grant(s2, "g-unverified", email("unv"), false), state: s2 },
        s2,
      ),
      "email_not_verified",
    );
    const s3 = await start("github");
    refusedWith(
      await callback("github", { code: grant(s3, "9001", email("unv"), false), state: s3 }, s3),
      "email_not_verified",
    );
    // A code the provider does not know (or a PKCE mismatch): oauth_failed.
    const s4 = await start("github");
    refusedWith(await callback("github", { code: "nope", state: s4 }, s4), "oauth_failed");
    expect([await tokens(), await people(), await identities()]).toEqual([t, p, i]);
  });

  it("§5.4: a first sign-in makes one account and one identity; the same subject with another address is the same person", async () => {
    app.current = build();
    const [p, i, s] = [await people(), await identities(), await sessions()];
    const first = await signedInAtProvider("google", "g-sub-ann", email("ann"));
    const r = await verify(first.token, first.binding);
    const ann = await orgOf(r);
    // The binding has done its work: the cookie is cleared with the session cookies.
    expect(r.headers.getSetCookie()).toContain(CLEAR);
    expect([await people(), await identities(), await sessions()]).toEqual([p + 1, i + 1, s + 1]);
    // The address at Google changed; the subject did not.
    const again = await signedInAtProvider("google", "g-sub-ann", email("ann-new"));
    const ann2 = await orgOf(await verify(again.token, again.binding));
    expect(ann2.org.id).toBe(ann.org.id);
    expect(ann2.user.id).toBe(ann.user.id);
    expect([await people(), await identities()]).toEqual([p + 1, i + 1]);
  });

  it("§5.5: magic link, then Google, then GitHub on one address is one person; a second GitHub subject is refused", async () => {
    app.current = build();
    const bea = email("bea");
    const token = newToken();
    const hash = tokenHash(token);
    if (hash === null) throw new Error("no hash");
    expect(
      await createMagicLink(auth, {
        email: bea,
        tokenHash: hash,
        ipHmac: keyedHash(KEY, "ip", "198.51.100.250"),
        ttlSeconds: 900,
        maxLive: 3,
      }),
    ).toBe(true);
    // An e-mailed link verifies with no cookie, and a stray binding cookie does not matter to it.
    const byLink = await orgOf(await verify(token, "x".repeat(43)));
    const p = await people();
    const google = await signedInAtProvider("google", "g-sub-bea", bea);
    expect((await orgOf(await verify(google.token, google.binding))).org.id).toBe(byLink.org.id);
    const github = await signedInAtProvider("github", "5150", bea);
    expect((await orgOf(await verify(github.token, github.binding))).org.id).toBe(byLink.org.id);
    expect(await people()).toBe(p);
    const ids = () =>
      queryRows<{ provider: string; subject: string }>(
        pgx.admin,
        sql`select i.provider, i.subject from user_identities i join people pe on pe.id = i.person_id
             where pe.email = ${bea} order by i.provider`,
      );
    expect(await ids()).toEqual([
      { provider: "github", subject: "5150" },
      { provider: "google", subject: "g-sub-bea" },
    ]);
    // A second GitHub subject with the same verified address: refused at the callback.
    const t = await tokens();
    const state = await start("github");
    refusedWith(
      await callback("github", { code: grant(state, "6160", bea), state }, state),
      "oauth_failed",
    );
    expect([await tokens(), await people()]).toEqual([t, p]);
    expect(await ids()).toHaveLength(2);
    // Another address at Google is another account: it never reaches Bea's.
    const cy = await signedInAtProvider("google", "g-sub-cy", email("cy"));
    const cyOrg = await orgOf(await verify(cy.token, cy.binding));
    expect(cyOrg.org.id).not.toBe(byLink.org.id);
    expect(await people()).toBe(p + 1);
  });

  it("§5.6: no binding cookie, or another flow's: no session and the token is kept; then the right browser, once", async () => {
    app.current = build();
    const dan = email("dan");
    const a = await signedInAtProvider("google", "g-sub-dan", dan);
    const b = await signedInAtProvider("google", "g-sub-other", email("other"));
    const [p, s] = [await people(), await sessions()];
    for (const cookie of [undefined, b.binding]) {
      const r = await verify(a.token, cookie);
      expect(r.status).toBe(400);
      expect(((await r.json()) as { code: string }).code).toBe("invalid_token");
      expect(r.headers.getSetCookie()).toEqual([]);
    }
    expect(await consumed(a.token)).toBe(false);
    expect([await people(), await sessions()]).toEqual([p, s]);
    await orgOf(await verify(a.token, a.binding));
    expect((await verify(a.token, a.binding)).status).toBe(400);
    expect(await sessions()).toBe(s + 1);
  });

  it("§5.6: the one-time token dies after its 60 seconds", async () => {
    app.current = build();
    const e = await signedInAtProvider("github", "8080", email("eve"));
    await pgx.admin.execute(
      sql`update magic_link_tokens set created_at = created_at - interval '61 seconds',
             expires_at = expires_at - interval '61 seconds' where token_hash = ${tokenHash(e.token)}`,
    );
    const s = await sessions();
    expect((await verify(e.token, e.binding)).status).toBe(400);
    expect(await sessions()).toBe(s);
  });

  it("§5.6: a locked account gets 403 account_locked through the verify step, and no session", async () => {
    app.current = build();
    const fay = email("fay");
    const first = await signedInAtProvider("google", "g-sub-fay", fay);
    const { org } = await orgOf(await verify(first.token, first.binding));
    const account =
      (
        await queryRows<{ id: string }>(
          pgx.admin,
          sql`select parent_org_id as id from organizations where id = ${org.id}::uuid`,
        )
      )[0]?.id ?? "";
    await queryRows(
      pgx.admin,
      sql`select org_id from lock_account(${account}::uuid, ${LABEL}, 'test')`,
    );
    try {
      const s = await sessions();
      const again = await signedInAtProvider("google", "g-sub-fay", fay);
      const r = await verify(again.token, again.binding);
      expect(r.status).toBe(403);
      expect(((await r.json()) as { code: string }).code).toBe("account_locked");
      expect(await sessions()).toBe(s);
    } finally {
      await queryRows(
        pgx.admin,
        sql`select org_id from unlock_account(${account}::uuid, ${LABEL}, 'cleared')`,
      );
    }
  });
});
