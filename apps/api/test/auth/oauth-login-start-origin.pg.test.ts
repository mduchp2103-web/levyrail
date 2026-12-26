// REAL POSTGRES, finding C4-F3 (ADR-011 §2.2, ADR-005 §7.8): `POST /v1/auth/oauth/{provider}/start`
// is a form, so a page of another site can send it with no preflight. It must be refused before the
// per-IP bucket (the magic link's own) is counted and before the human check, or any page could
// spend a visitor's budget for an hour. What is proved: a cross-site, same-site or foreign-origin
// request is 403 and counts nothing, stores nothing and sets no cookie; the sign-in page's own
// request (including `Origin: null` under its `no-referrer` policy) and a client with no browser
// headers still start a flow; another address's bucket is never touched.
import * as schema from "@levyrail/db";
import type { Db } from "@levyrail/db";
import { sql } from "drizzle-orm";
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
import type { AuthDeps } from "../../src/auth/magic-link.js";
import { registerOAuthLoginStart } from "../../src/auth/oauth-login.js";
import { awaitSafeWindow } from "./window-guard.js";

const ORIGIN = "https://app.example.com";
const PROVIDERS = {
  providers: { google: { clientId: "g-client.apps.example", clientSecret: "g" } },
};

describePg("the OAuth start refuses a form from another site (real Postgres)", () => {
  let pgx: FreshPostgres;
  let authPool: pg.Pool;
  let auth: Db;
  let n = 100;

  beforeAll(async () => {
    pgx = await freshPostgres();
    authPool = new pg.Pool({ ...pgx.adminPool.options, max: 5 });
    authPool.on("error", () => undefined);
    authPool.on("connect", (client) => {
      void client.query("set role levyrail_auth");
    });
    auth = drizzle(authPool, { schema });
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

  /** One client address with a budget of two an hour; `checked` records human-check calls. */
  const instance = () => {
    const ip = `198.51.100.${String(++n)}`;
    const checked: string[] = [];
    const human = fakeHumanCheck();
    const deps: AuthDeps = {
      authDb: auth,
      limitDb: pgx.app,
      humanCheck: { verify: (t, i) => (checked.push(t), human.verify(t, i)) },
      emailSender: new FakeEmailSender(),
      ipHashKey: "k".repeat(32),
      appOrigin: ORIGIN,
      socketAddress: () => ip,
      magicLinkIpPerHour: 2,
    };
    const app = new Hono();
    registerOAuthLoginStart(app, deps, PROVIDERS, "s".repeat(40));
    return { app, checked };
  };
  const start = (app: Hono, headers: Record<string, string> = {}) =>
    app.request("/v1/auth/oauth/google/start", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", ...headers },
      body: "turnstile_token=fake-human-token",
    });
  const flows = async () =>
    (await queryRows<{ n: number }>(pgx.admin, sql`select count(*)::int as n from oauth_flows`))[0]
      ?.n;

  it("a request from another site is a 403 that counts, checks and stores nothing; the visitor still signs in", async () => {
    const { app, checked } = instance();
    const before = await flows();
    const foreign: Record<string, string>[] = [
      { "Sec-Fetch-Site": "cross-site", Origin: "https://evil.example" },
      { "Sec-Fetch-Site": "same-site", Origin: "https://other.example.com" },
      { "Sec-Fetch-Site": "none" },
      { "Sec-Fetch-Site": "cross-site" },
      { Origin: "https://evil.example" },
      { Origin: "null" },
      { Origin: `${ORIGIN}.evil.example` },
      { Origin: "http://app.example.com" },
    ];
    // More refusals than the budget of two: none of them may be counted.
    for (const headers of [...foreign, ...foreign]) {
      const r = await start(app, headers);
      expect(r.status, JSON.stringify(headers)).toBe(403);
      expect(((await r.json()) as { code: string }).code).toBe("csrf_failed");
      expect(r.headers.get("Set-Cookie")).toBeNull();
      expect(r.headers.get("Location")).toBeNull();
    }
    expect(checked).toEqual([]);
    expect(await flows()).toBe(before);
    // The visitor's own two starts are still allowed (the budget was never spent).
    await awaitSafeWindow();
    expect((await start(app, { "Sec-Fetch-Site": "same-origin", Origin: ORIGIN })).status).toBe(
      303,
    );
    expect((await start(app, { "Sec-Fetch-Site": "same-origin", Origin: ORIGIN })).status).toBe(
      303,
    );
    expect((await start(app, { "Sec-Fetch-Site": "same-origin", Origin: ORIGIN })).status).toBe(
      429,
    );
  });

  it("the sign-in page's own request, the page's no-referrer `Origin: null`, and a client with no browser headers start a flow", async () => {
    const ok: Record<string, string>[] = [
      { "Sec-Fetch-Site": "same-origin", Origin: ORIGIN },
      // `<meta name="referrer" content="no-referrer">` makes some browsers send `Origin: null`.
      { "Sec-Fetch-Site": "same-origin", Origin: "null" },
      { Origin: ORIGIN },
      {},
    ];
    for (const headers of ok) {
      const { app, checked } = instance();
      const r = await start(app, headers);
      expect(r.status, JSON.stringify(headers)).toBe(303);
      expect(r.headers.get("Set-Cookie")).toMatch(/^__Host-/);
      expect(checked).toEqual(["fake-human-token"]);
    }
  });

  it("a refusal for one address never touches another address's budget", async () => {
    const victim = instance();
    const other = instance();
    for (let i = 0; i < 5; i++)
      expect((await start(victim.app, { "Sec-Fetch-Site": "cross-site" })).status).toBe(403);
    expect((await start(other.app, { "Sec-Fetch-Site": "same-origin" })).status).toBe(303);
    expect((await start(victim.app, { "Sec-Fetch-Site": "same-origin" })).status).toBe(303);
  });
});
