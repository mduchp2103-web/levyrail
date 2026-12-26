// REAL POSTGRES, audit A14-2 follow-up (ADR-005 §2.5, §2.9; docs/api-spec-v1.md §6.3b): the API-key routes
// have a session gate of their own (`auth/api-keys.ts`); like the shared gates it counts the per-session
// limit once, after CSRF and before the body. With `keyPerMinute: 2` the first two calls of a fresh session
// are the route's own answer, the third is `429 rate_limited`; a refused request (no or wrong CSRF token,
// a stale tab) is not counted. Two orgs, a fresh session per case: one session's limit never touches the other's.
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { confirmationWorld } from "../../../packages/db/test/confirmation-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import {
  SESSION_COOKIE,
  csrfToken,
  newSessionSecret,
  sealSession,
} from "../src/auth/session-cookie.js";
import { createApp } from "../src/index.js";
import { PEPPER } from "./actions-harness.js";
import { awaitSafeWindow } from "./auth/window-guard.js";

const SECRET = "s".repeat(40);
const ID = "00000000-0000-4000-8000-000000000001";
const ROUTES: readonly (readonly [method: string, path: string, body: string | undefined])[] = [
  ["GET", "/v1/api-keys", undefined],
  ["POST", "/v1/api-keys", "{}"],
  ["POST", `/v1/api-keys/${ID}/revoke`, "{}"],
];

interface Person {
  cookie: string;
  csrf: string;
}

describePg(
  "the API-key routes count the per-session limit once (A14-2 follow-up, real Postgres)",
  () => {
    let pgx: FreshPostgres;
    let w: Awaited<ReturnType<typeof confirmationWorld>>;
    let app: ReturnType<typeof createApp>;

    beforeAll(async () => {
      pgx = await freshPostgres();
      w = await confirmationWorld(pgx, "Ak");
      app = createApp({
        db: pgx.app,
        apiKey: { pepper: PEPPER },
        session: { sessionSecret: SECRET },
        rateLimit: {
          keyPerMinute: 2,
          ipPerMinute: 100_000, // the per-address limit (120) must not answer for the session limit
          ipHashKey: "k".repeat(40),
          socketAddress: () => "203.0.113.11",
        },
      });
    });
    afterAll(async () => {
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
    const send = (
      method: string,
      path: string,
      body: string | undefined,
      p: Person,
      extra: Record<string, string> = {},
    ) =>
      app.request(path, {
        method,
        headers: {
          Cookie: p.cookie,
          "Content-Type": "application/json",
          ...("X-CSRF-Token" in extra ? {} : { "X-CSRF-Token": p.csrf }),
          ...extra,
        },
        ...(body === undefined ? {} : { body }),
      });

    it.each(ROUTES)(
      "%s %s: the third call of a fresh session is 429",
      async (method, path, body) => {
        const [A, B] = await w.clients();
        const [va, vb] = [await w.agent(A, "viewer"), await w.agent(B, "viewer")];
        await awaitSafeWindow();
        const [sa, sb] = [await signIn(A.org, va), await signIn(B.org, vb)];
        const answers: number[] = [];
        for (let i = 0; i < 3; i++) answers.push((await send(method, path, body, sa)).status);
        expect(answers.slice(0, 2), "calls 1 and 2 are the route's own answer").not.toContain(429);
        expect(answers[2], "call 3").toBe(429);
        // the other org's session has its own counter
        expect((await send(method, path, body, sb)).status, "other org").not.toBe(429);
      },
    );

    it("a refused request is not counted: no or wrong CSRF token or a stale tab, then two good calls pass", async () => {
      const [A] = await w.clients();
      const va = await w.agent(A, "viewer");
      await awaitSafeWindow();
      const p = await signIn(A.org, va);
      const noToken = await app.request("/v1/api-keys", {
        method: "POST",
        headers: { Cookie: p.cookie, "Content-Type": "application/json" },
        body: "{}",
      });
      expect(noToken.status).toBe(403);
      expect((await send("POST", "/v1/api-keys", "{}", p, { "X-CSRF-Token": "x".repeat(43) })).status).toBe(403); // prettier-ignore
      // a tab whose session is not the cookie's: `409 session_changed` (the header is read on writes only)
      const stale = await send("POST", "/v1/api-keys", "{}", p, {
        "Levyrail-Expected-Session": randomUUID(),
      });
      expect(stale.status, "stale tab").toBe(409);
      expect((await send("GET", "/v1/api-keys", undefined, p)).status).not.toBe(429);
      expect((await send("GET", "/v1/api-keys", undefined, p)).status).not.toBe(429);
      expect((await send("GET", "/v1/api-keys", undefined, p)).status).toBe(429);
    });
  },
);
