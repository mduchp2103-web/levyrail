// REAL POSTGRES, audit A14-2 (C14, ops #2 8086476746; C4 8086537723 and 8086766807), at the audit
// SHA b7848d90: `POST /v1/actions/{id}/publication` when the action's row is locked by another
// transaction longer than the database lets the call wait. `set_receipt_publication` takes the row
// `FOR UPDATE` (0097); a wait the database ends (`55P03` lock timeout, `57014` statement timeout)
// must be the retryable `503 service_unavailable` with `Retry-After`, nothing written, never a
// `500`. Two tenants: B's own action is published while A's row is held, and A's call goes through
// once it is free.
//
// What this pins and what it does not: production sets `lock_timeout` and `statement_timeout` both to
// the request budget (`main.ts`), so PostgreSQL ends a long wait with `57014`, and the app's own time
// budget, which starts earlier, usually answers first (its `503` has no `Retry-After`). This file
// sets the database's timeouts well under the app's budget to reach the route's own mapping, which
// production meets for `57014`, a deadlock (`40P01`) or a serialisation failure (`40001`).
import { randomUUID } from "node:crypto";
import { actionEvents, actions, jobs, verificationResults, withOrg } from "@levyrail/db";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { T0 } from "../../../packages/db/test/action-fixtures.js";
import {
  type DelegatedTenant,
  delegatedTenant,
  reportDelegated,
  startDelegated,
} from "../../../packages/db/test/delegated-fixtures.js";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import {
  SESSION_COOKIE,
  csrfToken,
  newSessionSecret,
  sealSession,
} from "../src/auth/session-cookie.js";
import { createApp } from "../src/index.js";
import { PEPPER } from "./actions-harness.js";

const SECRET = "s".repeat(40);
type Timeout = "lock_timeout" | "statement_timeout";

describePg("receipt publication: a busy row is 503, not 500 (A14-2, real Postgres)", () => {
  let pgx: FreshPostgres;
  const apps = new Map<Timeout, ReturnType<typeof createApp>>();
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    // The app's transactions give up after 1 s, by one setting or the other, far under the app's
    // own time budget (see the head of this file).
    for (const setting of ["lock_timeout", "statement_timeout"] as const) {
      const quick = (f: unknown, c?: unknown) =>
        (
          pgx.app as unknown as { transaction: (f: unknown, c?: unknown) => Promise<unknown> }
        ).transaction(async (tx: { execute: (q: unknown) => Promise<unknown> }) => {
          await tx.execute(sql.raw(`set local ${setting} = '1s'`));
          return (f as (t: unknown) => Promise<unknown>)(tx);
        }, c);
      apps.set(
        setting,
        createApp({
          db: new Proxy(pgx.app, {
            get: (target, prop, receiver) =>
              prop === "transaction" ? quick : (Reflect.get(target, prop, receiver) as unknown),
          }),
          apiKey: { pepper: PEPPER },
          session: { sessionSecret: SECRET },
        }),
      );
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  /** A signed-in admin of the tenant's org. */
  const signIn = async (t: DelegatedTenant) => {
    const [user, personId, id] = [randomUUID(), randomUUID(), randomUUID()];
    const { secret, secretHash } = newSessionSecret();
    await pgx.admin.execute(
      sql`insert into people (id, email) values (${personId}::uuid, ${`p-${id.slice(0, 8)}@example.com`})`,
    );
    await pgx.admin.execute(
      sql`insert into users (id, org_id, display_name, person_id, role)
          values (${user}::uuid, ${t.org}::uuid, 'ann', ${personId}::uuid, 'admin')`,
    );
    await pgx.admin.execute(sql`
      insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
      select ${id}::uuid, ${t.org}::uuid, ${user}::uuid, ${personId}::uuid, ${secretHash}, ${"0".repeat(64)},
             x.c, x.c + interval '8 hours' from (select clock_timestamp() as c) x`);
    return {
      cookie: `${SESSION_COOKIE}=${sealSession(SECRET, id, secret)}`,
      csrf: csrfToken(SECRET, id),
    };
  };
  const send = (p: { cookie: string; csrf: string }, id: string, on: boolean, via: Timeout) =>
    (apps.get(via) as ReturnType<typeof createApp>).request(`/v1/actions/${id}/publication`, {
      method: "POST",
      headers: { Cookie: p.cookie, "X-CSRF-Token": p.csrf, "Content-Type": "application/json" },
      body: JSON.stringify({ public: on }),
    });
  const count = (table: string, id: string) =>
    queryRows<{ n: string }>(
      pgx.admin,
      sql`select count(*)::text as n from ${sql.raw(table)} where action_id = ${id}::uuid`,
    ).then((r) => Number(r[0]?.n));

  /** A delegated action reported `succeeded` and verified by one public page check: publishable. */
  const publishable = async (t: DelegatedTenant) => {
    const s = await startDelegated(pgx.app, t, t.keys[0], { plan: ["http_check"] });
    await reportDelegated(pgx.app, s, "succeeded");
    await withOrg(pgx.admin, t.org, async (tx) => {
      const [job] = await tx
        .insert(jobs)
        .values({ orgId: t.org, kind: "verify", actionId: s.action, runAfter: T0 })
        .returning();
      const [row] = await tx
        .insert(verificationResults)
        .values({
          orgId: t.org,
          actionId: s.action,
          jobId: job?.id ?? "",
          check: "http_check",
          result: "pass",
          addressClass: "public",
          evidence: {},
          checkedAt: T0,
        })
        .returning();
      const [a] = await tx.select().from(actions).where(eq(actions.id, s.action));
      await tx.insert(actionEvents).values({
        orgId: t.org,
        actionId: s.action,
        axis: "verification",
        fromStatus: a?.verificationStatus ?? "",
        toStatus: "VERIFIED",
        actorKind: "system",
        source: "verifier",
        data: { results: [row?.id ?? ""] },
        occurredAt: T0,
      });
      await tx.execute(sql`select finish_job(${job?.id ?? ""}::uuid, 'cancelled', null)`);
    });
    return s.action;
  };

  it.each([
    ["lock_timeout", true],
    ["lock_timeout", false],
    ["statement_timeout", true],
    ["statement_timeout", false],
  ] as const)(
    "%s, public: %s on a row another transaction holds: 503 with Retry-After 1, nothing written; B is not held; free again, it goes through",
    async (via, on) => {
      const k = String(++n);
      const [a, b] = [
        await delegatedTenant(pgx, `PbA${k}`, 1_000_000n),
        await delegatedTenant(pgx, `PbB${k}`, 1_000_000n),
      ];
      const [pa, pb] = [await signIn(a), await signIn(b)];
      const [xa, xb] = [await publishable(a), await publishable(b)];
      // Withdrawing needs a page that stands.
      let standing = "";
      if (!on) {
        const first = await send(pa, xa, true, via);
        expect(first.status).toBe(200);
        standing = ((await first.json()) as { public_id: string }).public_id;
      }
      const before = [
        await count("receipt_publications", xa),
        await count("evidence_pack_sign_jobs", xa),
      ];

      let held: Response | undefined;
      let other: Response | undefined;
      await pgx.admin.transaction(async (tx) => {
        await tx.execute(sql`select 1 from actions where id = ${xa}::uuid for update`);
        held = await send(pa, xa, on, via);
        other = await send(pb, xb, true, via);
      });

      expect(held?.status).toBe(503);
      expect(held?.headers.get("Retry-After")).toBe("1");
      const text = (await held?.text()) ?? "";
      expect((JSON.parse(text) as { code?: string }).code).toBe("service_unavailable");
      // The problem echoes only the path (`instance`); no public id is in it.
      expect(Object.keys(JSON.parse(text) as object)).not.toContain("public_id");
      if (standing !== "") expect(text).not.toContain(standing);
      expect([
        await count("receipt_publications", xa),
        await count("evidence_pack_sign_jobs", xa),
      ]).toEqual(before);
      // B's own action is another row: it is not held by A's lock.
      expect(other?.status).toBe(200);
      // Once the lock is free, the same call goes through.
      expect((await send(pa, xa, on, via)).status).toBe(200);
      expect(await count("receipt_publications", xa)).toBe((before[0] ?? 0) + 1);
    },
  );
});
