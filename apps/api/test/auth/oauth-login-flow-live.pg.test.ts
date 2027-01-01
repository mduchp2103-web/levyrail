// REAL POSTGRES, F14-4 / ADR-011 §2.2: the sign-in callback reads whether the flow is live BEFORE it
// calls the provider. An unknown, used, expired or other provider's flow is refused with the one
// `oauth_failed` answer and the provider is not called; a live flow still reaches the provider. The
// consuming step stays the decider (the existing callback tests). Two tenants: two flows of two
// different people, and ending one flow changes nothing for the other.
import * as schema from "@levyrail/db";
import { type Db } from "@levyrail/db";
import type { FetchLike } from "@levyrail/oauth-core";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Hono } from "hono";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createHash } from "node:crypto";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../../packages/db/test/pg.js";
import { FakeEmailSender } from "../../src/auth/email-sender.js";
import { fakeHumanCheck } from "../../src/auth/human-check.js";
import type { AuthDeps } from "../../src/auth/magic-link.js";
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
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

describePg("the sign-in callback reads the flow before it calls the provider (F14-4)", () => {
  let pgx: FreshPostgres;
  let authPool: pg.Pool;
  let auth: Db;
  const calls: string[] = [];
  // The provider refuses every code, so a call that reaches it ends in `oauth_failed` too:
  // the difference between the two cases is only whether it was called.
  let answer: ((url: string) => Promise<unknown>) | null = null;
  const fetch: FetchLike = async (url) => {
    calls.push(url);
    if (answer !== null) {
      const body = JSON.stringify(await answer(url));
      return { status: 200, text: () => Promise.resolve(body) };
    }
    return {
      status: 400,
      text: () => Promise.resolve(JSON.stringify({ error: "invalid_grant" })),
    };
  };

  beforeAll(async () => {
    pgx = await freshPostgres();
    authPool = new pg.Pool({ ...pgx.adminPool.options, max: 5 });
    authPool.on("error", () => undefined);
    authPool.on("connect", (client) => {
      void client.query("set role levyrail_auth");
    });
    auth = drizzle(authPool, { schema });
    app = build();
  });
  afterAll(async () => {
    await authPool.end();
    await pgx.close();
  });

  const build = (db: Db = auth) => {
    const deps: AuthDeps = {
      authDb: db,
      limitDb: pgx.app,
      humanCheck: fakeHumanCheck(),
      emailSender: new FakeEmailSender(),
      ipHashKey: KEY,
      appOrigin: ORIGIN,
      socketAddress: () => "198.51.100.7",
      magicLinkIpPerHour: 1000,
    };
    const oauth: OAuthLoginDeps = { providers: { google: G, github: GH }, fetch };
    const app = new Hono();
    registerOAuthLoginStart(app, deps, oauth, SECRET);
    registerOAuthLoginCallback(app, deps, oauth, SECRET);
    return app;
  };
  let app: Hono;

  const start = async (p: "google" | "github"): Promise<string> => {
    const r = await app.request(`/v1/auth/oauth/${p}/start`, {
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
  const callback = async (p: string, state: string, cookie = state, a = app) =>
    await a.request(
      `/v1/auth/oauth/${p}/callback?${new URLSearchParams({ code: "any", state }).toString()}`,
      { headers: { Cookie: `${OAUTH_COOKIE}=${cookie}` } },
    );
  const refused = (r: Response) => {
    expect(r.status).toBe(303);
    expect(r.headers.get("Location")).toBe(`${ORIGIN}/sign-in?error=oauth_failed`);
  };

  it("a live flow reaches the provider; a used, expired, other provider's or unknown one does not", async () => {
    const live = await start("google");
    const other = await start("google"); // the second person's flow, untouched throughout
    const expired = await start("google");
    const wrongProvider = await start("github");
    await pgx.admin.execute(
      sql`update oauth_flows set created_at = created_at - interval '11 minutes',
             expires_at = expires_at - interval '11 minutes' where state_hash = ${sha(expired)}`,
    );

    // Live: the provider is called (and refuses the made-up code).
    calls.length = 0;
    refused(await callback("google", live));
    expect(calls.length).toBeGreaterThan(0);

    // Used: that flow was consumed by the call above only if the exchange had succeeded, so use
    // it as the real consuming step does, then ask again.
    await pgx.admin.execute(
      sql`update oauth_flows set consumed_at = now() where state_hash = ${sha(live)}`,
    );
    calls.length = 0;
    refused(await callback("google", live));
    refused(await callback("google", expired));
    refused(await callback("google", wrongProvider)); // a GitHub flow at the Google callback
    refused(await callback("github", "A".repeat(43))); // no such flow, though the cookie matches
    expect(calls).toEqual([]);

    // The other person's flow was not touched by any of it.
    refused(await callback("google", other));
    expect(calls.length).toBeGreaterThan(0);
  });

  it("a flow that ends between the read and the consume is refused, and nobody is signed in", async () => {
    const written = () =>
      queryRows(
        pgx.admin,
        sql`select (select count(*)::int from people) as people,
                   (select count(*)::int from magic_link_tokens) as tokens`,
      );
    /** A GitHub that knows the person; `during` runs while the code is exchanged. */
    const github = (during: () => Promise<unknown>) => async (url: string) => {
      if (url.includes("access_token")) {
        await during();
        return { access_token: "gho_x", token_type: "bearer", scope: "read:user,user:email" };
      }
      if (url.endsWith("/user")) return { id: 4242, login: "someone" };
      return [{ email: "someone@example.com", primary: true, verified: true }];
    };
    const before = await written();
    const state = await start("github");
    answer = github(() =>
      pgx.admin.execute(
        sql`update oauth_flows set consumed_at = now() where state_hash = ${sha(state)}`,
      ),
    );
    calls.length = 0;
    refused(await callback("github", state));
    expect(calls.length).toBeGreaterThan(1);
    expect(await written()).toEqual(before);

    // the control: the same answers sign in through a flow that nobody ended
    answer = github(() => Promise.resolve());
    const ok = await callback("github", await start("github"));
    answer = null;
    expect(ok.headers.get("Location")).not.toContain("error=");
  });

  it("a database error in the read ends in oauth_failed and the provider is not called", async () => {
    const state = await start("github");
    const broken = new Proxy(auth, {
      get(target, prop, receiver) {
        if (prop === "execute") return () => Promise.reject(new Error("db down"));
        return Reflect.get(target, prop, receiver) as unknown;
      },
    });
    calls.length = 0;
    refused(await callback("github", state, state, build(broken)));
    expect(calls).toEqual([]);
  });
});
