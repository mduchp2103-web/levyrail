// REAL POSTGRES, audit A14-2 (ADR-005 §2.5, docs/api-spec-v1.md §6.3b): every route behind the two shared
// session gates counts the session's calls ONCE, after CSRF and before the role, the scope and the body:
// the gates `signedInGate` and `signedInPerson` do it for all of them. (Not behind these two gates, so not
// covered here: the API-key routes, which have a gate of their own, and `/v1/session`.) With `keyPerMinute: 2` the first two
// calls of a fresh session are answered by the route (anything but `429`), the third is `429 rate_limited`;
// a route that counted by itself as well would stop at the second. Two orgs, a session each: one session's
// limit never touches the other's.
import { randomUUID } from "node:crypto";
import type { Db } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { confirmationWorld } from "../../../packages/db/test/confirmation-fixtures.js";
import { describePg, freshPostgres, type FreshPostgres } from "../../../packages/db/test/pg.js";
import {
  SESSION_COOKIE,
  csrfToken,
  newSessionSecret,
  sealSession,
} from "../src/auth/session-cookie.js";
import * as schema from "../../../packages/db/src/schema.js";
import { FakeEmailSender } from "../src/auth/email-sender.js";
import { fakeHumanCheck } from "../src/auth/human-check.js";
import { dbBrandingStore } from "../src/db-branding-store.js";
import { dbClientsStore } from "../src/db-clients-store.js";
import { createApp } from "../src/index.js";
import { PEPPER } from "./actions-harness.js";
import { awaitSafeWindow } from "./auth/window-guard.js";

const SECRET = "s".repeat(40);
const ID = "00000000-0000-4000-8000-000000000001";

/** The session-only routes behind the shared gates (method, path, and a body where one is read). */
const ROUTES: readonly (readonly [method: string, path: string, body: string | undefined])[] = [
  // behind `signedInGate`
  ["POST", `/v1/actions/${ID}/confirmations`, undefined],
  ["POST", `/v1/verifications/${ID}/confirmations`, undefined],
  ["POST", `/v1/actions/${ID}/publication`, undefined],
  ["POST", `/v1/verifications/${ID}/publication`, undefined],
  ["GET", "/v1/connectors/accounts", undefined],
  ["POST", "/v1/connectors/accounts", "{}"],
  ["DELETE", `/v1/connectors/accounts/${ID}`, undefined],
  ["GET", `/v1/connectors/accounts/${ID}/public-links`, undefined],
  ["POST", "/v1/policy/preview", "{}"],
  ["GET", "/v1/report", undefined],
  // behind `signedInPerson`
  ["GET", "/v1/onboarding", undefined],
  ["GET", "/v1/wallets/limits", undefined],
  ["GET", "/v1/agents/verified-rate", undefined],
  ["GET", "/v1/notifications/settings", undefined],
  ["PUT", "/v1/notifications/settings", "{}"],
  ["GET", "/v1/report/branding", undefined],
  ["PUT", "/v1/report/branding", "{}"],
  ["PUT", "/v1/wallets/limits", "{}"],
  ["POST", "/v1/notifications/email-checks", "{}"],
  ["POST", "/v1/notifications/email-checks/confirm", "{}"],
  ["POST", "/v1/chat/links", "{}"],
  ["GET", "/v1/chat/identities", undefined],
  ["POST", `/v1/chat/identities/${ID}/confirm`, "{}"],
  ["DELETE", `/v1/chat/identities/${ID}`, undefined],
  // the routes that counted by themselves before: still once, not twice
  ["GET", "/v1/clients", undefined],
  ["POST", "/v1/clients", "{}"],
  ["POST", "/v1/session/client", "{}"],
  ["POST", `/v1/actions/${ID}/confirmation-requests`, undefined],
  ["PUT", "/v1/client-org/confirmation-email", "{}"],
  ["POST", "/v1/client-org/confirmation-email/check", "{}"],
];

interface Person {
  cookie: string;
  csrf: string;
}

describePg(
  "the shared session gates count the per-session limit once (A14-2, real Postgres)",
  () => {
    let pgx: FreshPostgres;
    let w: Awaited<ReturnType<typeof confirmationWorld>>;
    let app: ReturnType<typeof createApp>;
    let authPool: pg.Pool;

    beforeAll(async () => {
      pgx = await freshPostgres();
      w = await confirmationWorld(pgx, "Gl");
      authPool = new pg.Pool({ ...pgx.adminPool.options, max: 4 });
      // Idle clients are terminated when the test database is dropped; that is expected.
      authPool.on("error", () => undefined);
      authPool.on("connect", (client) => {
        void client.query("set role levyrail_auth");
      });
      const authDb = drizzle(authPool, { schema }) as unknown as Db;
      app = createApp({
        db: pgx.app,
        apiKey: { pepper: PEPPER },
        session: { sessionSecret: SECRET },
        auth: {
          authDb,
          limitDb: pgx.app,
          humanCheck: fakeHumanCheck(),
          emailSender: new FakeEmailSender(),
          ipHashKey: "k".repeat(40),
          appOrigin: "https://app.example.com",
          verify: { signupsPerIpDay: 1000, freeBudgetMicros: 1_000_000n },
        },
        clients: dbClientsStore(pgx.app, authDb),
        branding: dbBrandingStore(pgx.app),
        chat: { codeKey: new Uint8Array(32).fill(5) },
        emailChecks: { emailSender: new FakeEmailSender(), appOrigin: "https://app.example.com" },
        maxClients: 3,
        clientsPerHour: 1000,
        rateLimit: {
          keyPerMinute: 2,
          ipPerMinute: 100_000, // the per-address limit (120) must not answer for the session limit
          ipHashKey: "k".repeat(40),
          socketAddress: () => "203.0.113.9",
        },
      });
    });
    afterAll(async () => {
      await authPool.end();
      await pgx.close();
    });

    /** A fresh session (its own counter) of a person with a row in `org`. */
    const signIn = async (org: string, user: string): Promise<Person> => {
      const [personId, id] = [await w.personOf(user), randomUUID()];
      const { secret, secretHash } = newSessionSecret();
      await pgx.admin.execute(sql`
      insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
      select ${id}::uuid, ${org}::uuid, ${user}::uuid, ${personId}::uuid, ${secretHash}, ${"0".repeat(64)},
             x.c, x.c + interval '8 hours' from (select clock_timestamp() as c) x`);
      return {
        cookie: `${SESSION_COOKIE}=${sealSession(SECRET, id, secret)}`,
        csrf: csrfToken(SECRET, id),
      };
    };
    const send = (method: string, path: string, body: string | undefined, p: Person) =>
      app.request(path, {
        method,
        headers: {
          Cookie: p.cookie,
          "X-CSRF-Token": p.csrf,
          "Content-Type": "application/json",
        },
        ...(body === undefined ? {} : { body }),
      });

    it.each(ROUTES)(
      "%s %s: the third call of a fresh session is 429",
      async (method, path, body) => {
        const [A, B] = await w.clients();
        // a viewer reaches every gate; the role is asked after the limit, so it may refuse the first two
        const [va, vb] = [await w.agent(A, "viewer"), await w.agent(B, "viewer")];
        await awaitSafeWindow();
        const [sa, sb] = [await signIn(A.org, va), await signIn(B.org, vb)];
        const answers: number[] = [];
        for (let i = 0; i < 3; i++) answers.push((await send(method, path, body, sa)).status);
        expect(answers.slice(0, 2), "calls 1 and 2 are the route's own answer").not.toContain(429);
        expect(answers[2], "call 3").toBe(429);
        // the other org's session has its own counter: its first call is not limited
        expect((await send(method, path, body, sb)).status, "other org").not.toBe(429);
      },
    );
    it("a refused request is not counted: a wrong CSRF token or a stale tab, then two good calls pass", async () => {
      const [A] = await w.clients();
      const va = await w.agent(A, "viewer");
      await awaitSafeWindow();
      for (const [method, path, body] of [
        ["POST", "/v1/policy/preview", "{}"], // signedInGate
        ["PUT", "/v1/client-org/confirmation-email", "{}"], // signedInPerson
      ] as const) {
        const p = await signIn(A.org, va);
        const call = (headers: Record<string, string>) =>
          app.request(path, {
            method,
            headers: { Cookie: p.cookie, "Content-Type": "application/json", ...headers },
            body,
          });
        // no CSRF token, a wrong one, and a tab whose session is not the cookie's
        expect((await call({})).status, `${path}: no csrf`).toBe(403);
        expect((await call({ "X-CSRF-Token": "x".repeat(43) })).status, `${path}: wrong csrf`).toBe(403); // prettier-ignore
        expect(
          (await call({ "X-CSRF-Token": p.csrf, "Levyrail-Expected-Session": randomUUID() }))
            .status,
          `${path}: stale tab`,
        ).toBe(409);
        // none of the three counted: two good calls are the route's own answer, the third is 429
        const good = () => call({ "X-CSRF-Token": p.csrf });
        expect((await good()).status).not.toBe(429);
        expect((await good()).status).not.toBe(429);
        expect((await good()).status).toBe(429);
      }
    });
  },
);
