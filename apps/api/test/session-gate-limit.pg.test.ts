// REAL POSTGRES, audit A14-2 (ADR-005 §2.5, docs/api-spec-v1.md §6.3b): every route that only a signed-in
// person may call counts the session's calls ONCE, after CSRF and before the role, the scope and the body:
// the gates `signedInGate` and `signedInPerson` do it for all of them. With `keyPerMinute: 2` the first two
// calls of a fresh session are answered by the route (anything but `429`), the third is `429 rate_limited`;
// a route that counted by itself as well would stop at the second. Two orgs, a session each: one session's
// limit never touches the other's.
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { confirmationWorld } from "../../../packages/db/test/confirmation-fixtures.js";
import { describePg, freshPostgres, type FreshPostgres } from "../../../packages/db/test/pg.js";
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
  // the two that counted by themselves before: still once, not twice (`clients.ts` is covered by clients.test.ts)
  ["POST", `/v1/actions/${ID}/confirmation-requests`, undefined],
  ["PUT", "/v1/client-org/confirmation-email", "{}"],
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

    beforeAll(async () => {
      pgx = await freshPostgres();
      w = await confirmationWorld(pgx, "Gl");
      app = createApp({
        db: pgx.app,
        apiKey: { pepper: PEPPER },
        session: { sessionSecret: SECRET },
        rateLimit: {
          keyPerMinute: 2,
          ipHashKey: "k".repeat(40),
          socketAddress: () => "203.0.113.9",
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
  },
);
