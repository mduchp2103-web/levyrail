// REAL POSTGRES, ADR-011 §2.1, §2.2, §2.6, §5 tests 9 and 10; api-spec §6.2a: `GET /v1/auth/providers`
// and `POST /v1/auth/oauth/{provider}/start`. The flow goes through the auth pool (`levyrail_auth`)
// and the per-IP counter through the tenant pool, as in production. Two-tenant data: N/A — nothing
// here belongs to an org (no account exists before a sign-in ends); the two sides that must not
// affect each other are two client addresses. What is proved: a flow stores only the hash of its
// state; the browser is bound by the cookie = the state; PKCE and the nonce are derived, never
// stored; the callback URL is the configured one whatever the request's host; a provider that is
// off is 404 and absent from the list; the magic link's per-IP bucket and human check apply.
import { createHash } from "node:crypto";
import * as schema from "@levyrail/db";
import type { Db } from "@levyrail/db";
import { flowNonce, pkceChallenge, pkceVerifier } from "@levyrail/oauth-core";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Hono } from "hono";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../../packages/db/test/pg.js";
import { FakeEmailSender } from "../../src/auth/email-sender.js";
import { fakeHumanCheck } from "../../src/auth/human-check.js";
import { type AuthDeps, registerMagicLinkRequest } from "../../src/auth/magic-link.js";
import {
  OAUTH_COOKIE,
  type OAuthLoginDeps,
  registerOAuthLoginStart,
} from "../../src/auth/oauth-login.js";
import { createApp } from "../../src/index.js";
import { awaitSafeWindow } from "./window-guard.js";

const KEY = "k".repeat(32);
const SECRET = "s".repeat(40);
const ORIGIN = "https://app.example.com";
const GOOGLE = { clientId: "g-client.apps.example", clientSecret: "g-secret" };
const BOTH: OAuthLoginDeps = {
  providers: {
    google: GOOGLE,
    github: { clientId: "gh-client", clientSecret: "gh-secret" },
  },
};
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

const authOf = (db: Db, limitDb: Db, over: Partial<AuthDeps> = {}): AuthDeps => ({
  authDb: db,
  limitDb,
  humanCheck: fakeHumanCheck(),
  emailSender: new FakeEmailSender(),
  ipHashKey: KEY,
  appOrigin: ORIGIN,
  socketAddress: () => "203.0.113.50",
  ...over,
});

describe("GET /v1/auth/providers", () => {
  const list = async (app: ReturnType<typeof createApp>) => {
    const r = await app.request("/v1/auth/providers");
    expect(r.status).toBe(200);
    expect(r.headers.get("Cache-Control")).toBe("no-store");
    return (await r.json()) as unknown;
  };
  const db = {} as never as Db;
  const base = { db, session: { sessionSecret: SECRET }, auth: authOf(db, db) };

  it("lists the providers that are on, each once, and none when sign-in is off", async () => {
    expect(await list(createApp({ ...base, oauthLogin: BOTH }))).toEqual({
      providers: ["google", "github"],
    });
    const githubOnly = { providers: { github: { clientId: "a", clientSecret: "b" } } };
    expect(await list(createApp({ ...base, oauthLogin: githubOnly }))).toEqual({
      providers: ["github"],
    });
    expect(await list(createApp(base))).toEqual({ providers: [] });
    // Sign-up switched off, or no sign-in at all: no button would work.
    expect(await list(createApp({ ...base, auth: { disabled: true }, oauthLogin: BOTH }))).toEqual({
      providers: [],
    });
    expect(await list(createApp({ db, oauthLogin: BOTH }))).toEqual({ providers: [] });
  });
});

describePg("POST /v1/auth/oauth/{provider}/start on real Postgres", () => {
  let pgx: FreshPostgres;
  let authPool: pg.Pool;
  let auth: Db;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    authPool = new pg.Pool({ ...pgx.adminPool.options, max: 5 });
    // Idle clients are terminated when the test database is dropped; that is expected.
    authPool.on("error", () => undefined);
    authPool.on("connect", (client) => {
      void client.query("set role levyrail_auth");
    });
    auth = drizzle(authPool, { schema });
    // The per-IP window is the database's clock hour: close to the hour, wait it out.
    const r: unknown = await pgx.admin.execute(
      sql`select (3600 - (extract(epoch from clock_timestamp())::bigint % 3600))::int as left`,
    );
    const left = (r as { rows: { left: number }[] }).rows[0]?.left ?? 0;
    if (left <= 15) await new Promise((done) => setTimeout(done, (left + 1) * 1000));
  }, 60_000);
  afterAll(async () => {
    await authPool.end();
    await pgx.close();
  });

  /** A fresh instance for one client address; `checked` records every human-check call. */
  const instance = (oauth: OAuthLoginDeps = BOTH, perHour = 10) => {
    const ip = `198.51.100.${String(++n)}`;
    const checked: string[] = [];
    const actions: (string | undefined)[] = [];
    const human = fakeHumanCheck();
    const deps = authOf(auth, pgx.app, {
      socketAddress: () => ip,
      magicLinkIpPerHour: perHour,
      humanCheck: {
        verify: (t, i, a) => (checked.push(t), actions.push(a), human.verify(t, i)),
      },
    });
    const app = new Hono();
    registerMagicLinkRequest(app, deps);
    registerOAuthLoginStart(app, deps, oauth, SECRET);
    return { app, checked, actions };
  };
  const start = (
    app: Hono,
    provider: string,
    body = "turnstile_token=fake-human-token",
    headers: Record<string, string> = {},
  ) =>
    app.request(`/v1/auth/oauth/${provider}/start`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", ...headers },
      body,
    });
  const flows = () =>
    queryRows<{
      purpose: string;
      provider: string;
      state_hash: string;
      consumed_at: Date | null;
      ttl: number;
    }>(
      pgx.admin,
      sql`select purpose, provider, state_hash, consumed_at,
                 extract(epoch from expires_at - created_at)::int as ttl
            from oauth_flows order by created_at`,
    );
  const cookieOf = (r: Response) => {
    const set = r.headers.get("Set-Cookie") ?? "";
    const m = new RegExp(`^${OAUTH_COOKIE}=([A-Za-z0-9_-]{43}); (.*)$`).exec(set);
    expect(m, set).not.toBeNull();
    return { state: m?.[1] ?? "", attrs: m?.[2] ?? "" };
  };

  it("Google: 303 to the provider with state, PKCE and nonce; the flow stores only the state's hash", async () => {
    const { app } = instance();
    const before = (await flows()).length;
    // The callback is the configured one, whatever Host and X-Forwarded-Host say (§5 test 10).
    const r = await start(app, "google", undefined, {
      Host: "evil.example",
      "X-Forwarded-Host": "evil.example",
    });
    expect(r.status).toBe(303);
    expect(r.headers.get("Cache-Control")).toBe("no-store");
    const { state, attrs } = cookieOf(r);
    expect(attrs).toBe("Path=/; Max-Age=600; HttpOnly; Secure; SameSite=Lax");
    const to = new URL(r.headers.get("Location") ?? "");
    expect(`${to.origin}${to.pathname}`).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(Object.fromEntries(to.searchParams)).toEqual({
      response_type: "code",
      client_id: "g-client.apps.example",
      redirect_uri: `${ORIGIN}/v1/auth/oauth/google/callback`,
      scope: "openid email",
      state,
      code_challenge: pkceChallenge(pkceVerifier(SECRET, state)),
      code_challenge_method: "S256",
      nonce: flowNonce(SECRET, state),
    });
    expect(r.headers.get("Location")).not.toContain("g-secret");
    const rows = await flows();
    expect(rows).toHaveLength(before + 1);
    expect(rows.at(-1)).toEqual({
      purpose: "login",
      provider: "google",
      state_hash: sha(state),
      consumed_at: null,
      ttl: 600,
    });
    // Nothing of the state, the verifier or the nonce is stored anywhere in the row.
    const raw = JSON.stringify(rows);
    for (const secret of [state, pkceVerifier(SECRET, state), flowNonce(SECRET, state)])
      expect(raw).not.toContain(secret);
  });

  it("GitHub: no nonce, its own scopes; two starts are two flows with two states", async () => {
    const { app } = instance();
    const a = await start(app, "github");
    const b = await start(app, "github");
    expect([a.status, b.status]).toEqual([303, 303]);
    const [sa, sb] = [cookieOf(a).state, cookieOf(b).state];
    expect(sa).not.toBe(sb);
    const to = new URL(a.headers.get("Location") ?? "");
    expect(`${to.origin}${to.pathname}`).toBe("https://github.com/login/oauth/authorize");
    expect(to.searchParams.get("scope")).toBe("read:user user:email");
    expect(to.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/v1/auth/oauth/github/callback`);
    expect(to.searchParams.has("nonce")).toBe(false);
    const hashes = (await flows()).map((f) => f.state_hash);
    expect(hashes).toContain(sha(sa));
    expect(hashes).toContain(sha(sb));
  });

  it("asks the human check for the action oauth_start (ADR-011 §2.6)", async () => {
    const { app, actions } = instance(BOTH, 50);
    expect((await start(app, "google")).status).toBe(303);
    expect(actions).toEqual(["oauth_start"]);
  });

  it("a provider that is off, or not a provider, is 404 before anything is counted or stored", async () => {
    const { app, checked } = instance({ providers: { google: GOOGLE } }, 1);
    const before = (await flows()).length;
    for (const p of ["github", "apple", "GOOGLE", "notion"]) {
      const r = await start(app, p);
      expect(r.status).toBe(404);
      expect(r.headers.get("Set-Cookie")).toBeNull();
    }
    expect(checked).toEqual([]);
    expect((await flows()).length).toBe(before);
    // The one request of this client's hour is still there.
    expect((await start(app, "google")).status).toBe(303);
  });

  it("anything but the form with the human check's token alone is 400 and stores nothing", async () => {
    const { app } = instance(BOTH, 50);
    const before = (await flows()).length;
    const bad: [string, Record<string, string>][] = [
      ["", {}],
      ["turnstile_token=fake-human-token&redirect_uri=https%3A%2F%2Fevil.example", {}],
      ["turnstile_token=a&turnstile_token=b", {}],
      ["state=x", {}],
      ['{"turnstile_token":"fake-human-token"}', { "Content-Type": "application/json" }],
      ["turnstile_token=fake-human-token", { Authorization: "Bearer lr_test_x" }],
      [`turnstile_token=${"x".repeat(5000)}`, {}],
    ];
    for (const [body, headers] of bad) {
      const r = await start(app, "google", body, headers);
      expect(r.status, body.slice(0, 40)).toBe(400);
      expect(((await r.json()) as { code: string }).code).toBe("validation_failed");
      expect(r.headers.get("Set-Cookie")).toBeNull();
    }
    expect((await flows()).length).toBe(before);
  });

  it("a failed human check is 400 turnstile_failed and stores nothing", async () => {
    const { app } = instance();
    const before = (await flows()).length;
    const r = await start(app, "google", "turnstile_token=wrong");
    expect(r.status).toBe(400);
    expect(((await r.json()) as { code: string }).code).toBe("turnstile_failed");
    expect(r.headers.get("Set-Cookie")).toBeNull();
    expect((await flows()).length).toBe(before);
  });

  it("shares the magic link's per-IP bucket, refused before the human check; another address is untouched", async () => {
    const one = instance(BOTH, 2);
    await awaitSafeWindow();
    const magic = await one.app.request("/v1/auth/magic-link", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: `m${String(n)}@one.example`,
        turnstile_token: "fake-human-token",
      }),
    });
    expect(magic.status).toBe(202);
    expect((await start(one.app, "google")).status).toBe(303);
    const checks = one.checked.length;
    const refused = await start(one.app, "github");
    expect(refused.status).toBe(429);
    expect(((await refused.json()) as { code: string }).code).toBe("rate_limited");
    expect(Number(refused.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);
    expect(refused.headers.get("Set-Cookie")).toBeNull();
    expect(one.checked.length).toBe(checks);
    expect((await start(instance(BOTH, 2).app, "github")).status).toBe(303);
  });

  it("the tenant role cannot start a flow (ADR-011 §2.4)", async () => {
    const { app } = (() => {
      const deps = authOf(pgx.app, pgx.app, { socketAddress: () => "192.0.2.77" });
      const h = new Hono();
      registerOAuthLoginStart(h, deps, BOTH, SECRET);
      return { app: h };
    })();
    const r = await start(app, "google");
    expect(r.status).toBe(503);
    expect(r.headers.get("Set-Cookie")).toBeNull();
  });
});
