// REAL POSTGRES, F14-3 (ADR-005 §7, §13 item 4) on the second path that counts `signup:<ip_hmac>`:
// the six-digit code (`sign_in_with_code` calls the link's function). The link and the code share one
// sign-up bucket per client, and a client is a /64: one sign-up by link from one address of a network,
// a second by code from another address of the same network is refused; a different network is served.
import * as schema from "@levyrail/db";
import type { Db } from "@levyrail/db";
import { drizzle } from "drizzle-orm/node-postgres";
import { Hono } from "hono";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type FreshPostgres, describePg, freshPostgres } from "../../../../packages/db/test/pg.js";
import { FakeEmailSender } from "../../src/auth/email-sender.js";
import { fakeHumanCheck } from "../../src/auth/human-check.js";
import { registerMagicLinkRequest } from "../../src/auth/magic-link.js";
import { registerMagicLinkVerify } from "../../src/auth/magic-link-verify.js";
import { registerSignInCodeVerify } from "../../src/auth/sign-in-code-verify.js";
import { SignInCodeCounter } from "../../src/signin-code-counter.js";
import { awaitSafeWindow } from "./window-guard.js";

const SECRET = "s".repeat(40);
const KEY = "k".repeat(32);
const ORIGIN = "https://app.example.com";

describePg("the sign-up limit counts the /64 on the code path too (F14-3, real Postgres)", () => {
  let pgx: FreshPostgres;
  let authPool: pg.Pool;
  let auth: Db;
  const mail = new FakeEmailSender();
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    authPool = new pg.Pool({ ...pgx.adminPool.options, max: 10 });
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

  const build = (ip: string) => {
    const app = new Hono();
    const common = {
      authDb: auth,
      db: pgx.app,
      sessionSecret: SECRET,
      ipHashKey: KEY,
      signupsPerIpDay: 1,
      verifyIpPerHour: 1_000,
      freeBudgetMicros: 5_000_000n,
      socketAddress: () => ip,
      logger: { error: () => undefined },
    };
    registerMagicLinkRequest(app, {
      authDb: auth,
      limitDb: pgx.app,
      magicLinkIpPerHour: 1_000,
      humanCheck: fakeHumanCheck(),
      emailSender: mail,
      ipHashKey: KEY,
      appOrigin: ORIGIN,
      signInCodeSecret: SECRET,
      socketAddress: () => ip,
      logger: { error: () => undefined },
    });
    registerMagicLinkVerify(app, common);
    registerSignInCodeVerify(app, common, new SignInCodeCounter());
    return app;
  };
  const post = (app: Hono, route: string, body: unknown) =>
    app.request(route, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  const request = async (app: Hono, email: string) => {
    const before = mail.sent.length;
    expect(
      (await post(app, "/v1/auth/magic-link", { email, turnstile_token: "fake-human-token" }))
        .status,
    ).toBe(202);
    await expect.poll(() => mail.sent.length).toBeGreaterThan(before);
    const text = mail.sent.filter((m) => m.to === email).at(-1)?.text ?? "";
    const code = /type this code on the sign-in page: (\d{6})/.exec(text)?.[1];
    const token = /#token=([A-Za-z0-9_-]{43})/.exec(text)?.[1];
    if (code === undefined || token === undefined) throw new Error("no code or link in the e-mail");
    return { code, token };
  };

  it("a link sign-up and a code sign-up from one /64 are one client; another /64 is served", async () => {
    const first = build("2001:db8:cccc:1::1");
    const second = build("2001:db8:cccc:1::2");
    const elsewhere = build("2001:db8:dddd:1::1");
    const a = `sub-${String(++n)}@example.com`;
    const b = `sub-${String(++n)}@example.com`;
    const ca = await request(first, a);
    const cb = await request(second, b);
    await awaitSafeWindow();
    expect((await post(first, "/v1/auth/magic-link/verify", { token: ca.token })).status).toBe(200);
    const refused = await post(second, "/v1/auth/sign-in-code/verify", { email: b, code: cb.code });
    expect(refused.status).toBe(429);
    expect(refused.headers.getSetCookie()).toEqual([]);
    // The code was kept; the second tenant's network signs in with it.
    expect(
      (await post(elsewhere, "/v1/auth/sign-in-code/verify", { email: b, code: cb.code })).status,
    ).toBe(200);
  });
});
