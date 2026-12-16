// REAL POSTGRES, ADR-005 §8 item 3 (`LEVYRAIL_SIGNUPS_ENABLED=existing`): sign-in stays on for an
// address that already has an account, by magic link and by GitHub, and an address with none gets no
// account: the verify route answers 503 with `Retry-After: 3600`, nothing is written (no person, no
// org, no session) and the token is kept. The setting reaches the route as `signupsOpen: false`,
// which the route turns into a limit of 0 for `sign_in_with_magic_link`. Two tenants: two addresses,
// two accounts that never meet. Providers are fakes behind the injected `fetch`.
import * as schema from "@levyrail/db";
import { type Db, createMagicLink } from "@levyrail/db";
import { type FetchLike, pkceVerifier } from "@levyrail/oauth-core";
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
const GH = { clientId: "gh-client", clientSecret: "gh-secret" };

/** The fake GitHub: a code registered by the test names the flow's state, the subject and the address. */
const githubFake = () => {
  const codes = new Map<string, { state: string; subject: string; email: string }>();
  const json = (body: unknown, status = 200) =>
    Promise.resolve({ status, text: () => Promise.resolve(JSON.stringify(body)) });
  const fetch: FetchLike = (url, init) => {
    const form = new URLSearchParams(init.body ?? "");
    if (url === "https://github.com/login/oauth/access_token") {
      const code = form.get("code") ?? "";
      const g = codes.get(code);
      if (g === undefined || form.get("code_verifier") !== pkceVerifier(SECRET, g.state))
        return json({ error: "invalid_grant" });
      return json({ access_token: `gh-${code}`, token_type: "bearer" });
    }
    const g = codes.get(init.headers.authorization?.replace(/^Bearer gh-/, "") ?? "");
    if (g === undefined) return json({ message: "Bad credentials" }, 401);
    if (url === "https://api.github.com/user")
      return json({ id: Number(g.subject), login: "octo" });
    if (url === "https://api.github.com/user/emails")
      return json([{ email: g.email, primary: true, verified: true }]);
    return json({}, 404);
  };
  return { fetch, codes };
};

describePg("sign-ups closed to new addresses (existing): magic link and GitHub", () => {
  let pgx: FreshPostgres;
  let authPool: pg.Pool;
  let auth: Db;
  let n = 0;
  const fake = githubFake();

  beforeAll(async () => {
    pgx = await freshPostgres();
    authPool = new pg.Pool({ ...pgx.adminPool.options, max: 20 });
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

  /** One browser's API with the setting as the route gets it; a fresh client address each time. */
  const build = (signupsOpen?: boolean) => {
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
    const oauth: OAuthLoginDeps = { providers: { github: GH }, fetch: fake.fetch };
    const app = new Hono();
    registerOAuthLoginStart(app, deps, oauth, SECRET);
    registerOAuthLoginCallback(app, deps, oauth, SECRET);
    registerMagicLinkVerify(app, {
      authDb: auth,
      db: pgx.app,
      sessionSecret: SECRET,
      ipHashKey: KEY,
      signupsPerIpDay: 1000,
      ...(signupsOpen === undefined ? {} : { signupsOpen }),
      freeBudgetMicros: 5_000_000n,
      socketAddress: () => ip,
    });
    return app;
  };

  const count = async (q: SQL) => (await queryRows<{ n: number }>(pgx.admin, q))[0]?.n ?? -1;
  const rowsOf = async () => ({
    people: await count(sql`select count(*)::int as n from people`),
    orgs: await count(sql`select count(*)::int as n from organizations`),
    users: await count(sql`select count(*)::int as n from users`),
    sessions: await count(sql`select count(*)::int as n from sessions`),
  });
  const consumed = async (token: string) =>
    (
      await queryRows<{ c: boolean }>(
        pgx.admin,
        sql`select consumed_at is not null as c from magic_link_tokens where token_hash = ${tokenHash(token)}`,
      )
    )[0]?.c;
  let addr = 0;
  const email = (name: string) => `${name}${String(++addr)}@example.com`;

  const issue = async (address: string): Promise<string> => {
    const token = newToken();
    const hash = tokenHash(token);
    if (hash === null) throw new Error("no hash");
    expect(
      await createMagicLink(auth, {
        email: address,
        tokenHash: hash,
        ipHmac: keyedHash(KEY, "ip", "198.51.100.250"),
        ttlSeconds: 900,
        maxLive: 5,
      }),
    ).toBe(true);
    return token;
  };
  const verify = async (a: Hono, token: string, binding?: string) =>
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
    return ((await r.clone().json()) as { org: { id: string } }).org.id;
  };
  const closed = (r: Response) => {
    expect(r.status).toBe(503);
    expect(r.headers.get("Retry-After")).toBe("3600");
    expect(r.headers.getSetCookie()).toEqual([]);
  };

  /** The whole GitHub round trip up to the one-time token: what the callback hands the web page. */
  const githubToken = async (a: Hono, subject: string, address: string) => {
    const s = await a.request("/v1/auth/oauth/github/start", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: "turnstile_token=fake-human-token",
    });
    expect(s.status).toBe(303);
    const state = /^__Host-levyrail_oauth=([A-Za-z0-9_-]{43});/.exec(
      s.headers.get("Set-Cookie") ?? "",
    )?.[1] as string;
    const code = `code-${String(++n)}`;
    fake.codes.set(code, { state, subject, email: address });
    const r = await a.request(`/v1/auth/oauth/github/callback?code=${code}&state=${state}`, {
      headers: { Cookie: `${OAUTH_COOKIE}=${state}` },
    });
    const token = /#token=([A-Za-z0-9_-]{43})$/.exec(r.headers.get("Location") ?? "")?.[1] ?? "";
    const binding =
      /^__Host-levyrail_oauth=([A-Za-z0-9_-]{43});/.exec(r.headers.get("Set-Cookie") ?? "")?.[1] ??
      "";
    expect(token, r.headers.get("Location") ?? "").not.toBe("");
    return { token, binding };
  };

  it("magic link: a known address signs in to its own account, a new one gets 503 and nothing is written", async () => {
    const open = build();
    const shut = build(false);
    const ann = email("ann");
    const annOrg = await orgOf(await verify(open, await issue(ann)));

    const before = await rowsOf();
    // Ann again, with sign-ups closed: the same account, no new row but a session.
    expect(await orgOf(await verify(shut, await issue(ann)))).toBe(annOrg);
    expect(await rowsOf()).toEqual({ ...before, sessions: before.sessions + 1 });

    // Bob has no account: refused, nothing written, his token kept.
    const bob = email("bob");
    const bobToken = await issue(bob);
    const mid = await rowsOf();
    closed(await verify(shut, bobToken));
    expect(await rowsOf()).toEqual(mid);
    expect(await consumed(bobToken)).toBe(false);

    // Sign-ups open again (launch): the same token now makes Bob's own, different account.
    const bobOrg = await orgOf(await verify(open, bobToken));
    expect(bobOrg).not.toBe(annOrg);
    expect(await consumed(bobToken)).toBe(true);
  });

  it("GitHub: a known person signs in, a new subject and address is refused at verify, no account, token kept", async () => {
    const open = build();
    const shut = build(false);
    const cy = email("cy");
    const cyFirst = await githubToken(open, "9001", cy);
    const cyOrg = await orgOf(await verify(open, cyFirst.token, cyFirst.binding));

    const before = await rowsOf();
    const cyAgain = await githubToken(shut, "9001", cy);
    expect(await orgOf(await verify(shut, cyAgain.token, cyAgain.binding))).toBe(cyOrg);
    expect(await rowsOf()).toEqual({ ...before, sessions: before.sessions + 1 });

    const dee = await githubToken(shut, "9002", email("dee"));
    const mid = await rowsOf();
    closed(await verify(shut, dee.token, dee.binding));
    expect(await rowsOf()).toEqual(mid);
    expect(await consumed(dee.token)).toBe(false);
    // And again: the refusal is the same every time, still nothing created.
    closed(await verify(shut, dee.token, dee.binding));
    expect(await rowsOf()).toEqual(mid);
  });

  it("GitHub: a new subject carrying an existing person's address links to that account; no new account", async () => {
    const open = build();
    const shut = build(false);
    const fay = email("fay");
    const fayOrg = await orgOf(await verify(open, await issue(fay)));
    const ids = () => count(sql`select count(*)::int as n from user_identities`);
    const before = await rowsOf();
    const identitiesBefore = await ids();
    const viaGithub = await githubToken(shut, "9100", fay);
    expect(await orgOf(await verify(shut, viaGithub.token, viaGithub.binding))).toBe(fayOrg);
    expect(await rowsOf()).toEqual({ ...before, sessions: before.sessions + 1 });
    expect(await ids()).toBe(identitiesBefore + 1);
  });

  it("the setting left out or true is the old behaviour: a new address gets an account", async () => {
    for (const a of [build(), build(true)]) {
      const before = await rowsOf();
      expect(await orgOf(await verify(a, await issue(email("new"))))).toBeTruthy();
      const after = await rowsOf();
      expect(after.people).toBe(before.people + 1);
      expect(after.orgs).toBeGreaterThan(before.orgs);
    }
  });

  it("a closed sign-up is not the daily limit: no 429, no RateLimit headers", async () => {
    const shut = build(false);
    const r = await verify(shut, await issue(email("eve")));
    closed(r);
    expect(r.headers.get("RateLimit-Limit")).toBeNull();
  });
});
