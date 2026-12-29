// REAL POSTGRES, finding C4-F6 (ADR-037, ADR-005 §2.11): the database accepts a receipt verified by
// a connector read as public (`receipt_publishable`, 0157), but the public page does not project
// it yet. `POST /v1/actions/{id}/publication` must not hand out a link whose page is a 404: when
// the projection would be null, it is `409 not_publishable` and nothing is written; a link made
// earlier (0157 allowed it) is left as it is and can still be withdrawn. Two tenants (A, B), each with a Notion account, an action and an admin.
import { randomUUID } from "node:crypto";
import {
  actionEvents,
  actions,
  jobs,
  setReceiptPublication,
  verificationResults,
  withOrg,
} from "@levyrail/db";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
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

describePg("the publication route and the public projection (C4-F6, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: ReturnType<typeof createApp>;
  const logged: unknown[] = [];
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      session: { sessionSecret: SECRET },
      logger: { error: (...a: unknown[]) => void logged.push(a) },
    });
  });
  afterAll(async () => {
    await pgx.close();
  });

  const admin = async (t: DelegatedTenant) => {
    const [user, personId, id] = [randomUUID(), randomUUID(), randomUUID()];
    const { secret, secretHash } = newSessionSecret();
    await pgx.admin.execute(
      sql`insert into people (id, email) values (${personId}::uuid, ${`p-${id.slice(0, 8)}@example.com`})`,
    );
    await pgx.admin.execute(
      sql`insert into users (id, org_id, display_name, person_id, role) values (${user}::uuid, ${t.org}::uuid, 'admin', ${personId}::uuid, 'admin')`,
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
  const account = async (t: DelegatedTenant) => {
    const id = randomUUID();
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(
        sql`insert into connector_accounts (id, org_id, provider, label, host, credential_ref, created_by_user_id, created_at)
            values (${id}::uuid, ${t.org}::uuid, 'notion', 'Account', null, ${`connector/${id}`}, ${t.user}::uuid,
                    clock_timestamp() - interval '24 hours')`,
      );
    });
    return id;
  };
  /** A succeeded Notion action verified by one passed connector read: the database accepts it. */
  const connectorOnly = async (t: DelegatedTenant, accountId: string) => {
    const s = await startDelegated(pgx.app, t, t.keys[0], {
      plan: ["connector_read"],
      type: "notion.update_page",
    });
    await reportDelegated(pgx.app, s, "succeeded");
    await withOrg(pgx.admin, t.org, async (tx) => {
      const [job] = await tx
        .insert(jobs)
        .values({
          orgId: t.org,
          kind: "verify",
          actionId: s.action,
          runAfter: new Date(Date.now() - 48 * 3_600_000),
        })
        .returning();
      const [a] = await tx.select().from(actions).where(eq(actions.id, s.action));
      const [r] = await tx
        .insert(verificationResults)
        .values({
          orgId: t.org,
          actionId: s.action,
          jobId: job?.id ?? "",
          check: "connector_read",
          result: "pass",
          evidence: { provider: "notion", verdict: "pass", object_id: `obj-${String(++n)}` },
          checkedAt: new Date(),
          connectorAccountId: accountId,
        })
        .returning();
      await tx.insert(actionEvents).values({
        orgId: t.org,
        actionId: s.action,
        axis: "verification",
        fromStatus: a?.verificationStatus ?? "",
        toStatus: "VERIFIED",
        actorKind: "system",
        source: "verifier",
        data: { results: [r?.id] },
        occurredAt: new Date(),
      });
      await tx.execute(sql`select finish_job(${job?.id ?? ""}::uuid, 'cancelled', null)`);
    });
    return s.action;
  };
  const publish = (p: { cookie: string; csrf: string }, id: string, on = true) =>
    app.request(`/v1/actions/${id}/publication`, {
      method: "POST",
      headers: { Cookie: p.cookie, "X-CSRF-Token": p.csrf, "Content-Type": "application/json" },
      body: JSON.stringify({ public: on }),
    });
  const rows = (action: string) =>
    queryRows<{ n: string }>(
      pgx.admin,
      sql`select count(*)::text as n from receipt_publications where action_id = ${action}::uuid`,
    ).then((r) => Number(r[0]?.n));

  it("the database accepts the connector-only action; the route refuses it as 409 not_publishable and writes nothing", async () => {
    const [a, b] = [
      await delegatedTenant(pgx, `PjA${String(++n)}`, 1_000_000n),
      await delegatedTenant(pgx, `PjB${String(++n)}`, 1_000_000n),
    ];
    for (const t of [a, b]) {
      const id = await connectorOnly(t, await account(t));
      // What the database alone says: publishable (so the route's check is the only thing in the way).
      const ok = await queryRows<{ ok: boolean }>(
        pgx.admin,
        sql`select receipt_publishable(${id}::uuid) as ok`,
      );
      expect(ok[0]?.ok).toBe(true);
      const r = await publish(await admin(t), id);
      const body = (await r.json()) as { code?: string };
      expect([r.status, body.code]).toEqual([409, "not_publishable"]);
      expect(await rows(id)).toBe(0);
      // A withdrawal of what was never public is still not an error.
      expect((await publish(await admin(t), id, false)).status).toBe(200);
    }
    expect(logged).toEqual([]);
  });

  it("a link made before this check stays as it is: a repeat is a 409 that changes nothing, and the withdrawal works", async () => {
    const t = await delegatedTenant(pgx, `PjC${String(++n)}`, 1_000_000n);
    const id = await connectorOnly(t, await account(t));
    // 0157 let this through the database; the page shows a 404 for it.
    const first = await withOrg(pgx.app, t.org, (tx) =>
      setReceiptPublication(tx, { actionId: id, userId: t.user, public: true }),
    );
    expect(first.publicId).not.toBeNull();
    const p = await admin(t);
    const again = await publish(p, id);
    expect([again.status, ((await again.json()) as { code?: string }).code]).toEqual([
      409,
      "not_publishable",
    ]);
    const ids = await queryRows<{ public_id: string | null }>(
      pgx.admin,
      sql`select public_id from receipt_publications where action_id = ${id}::uuid order by occurred_at, id`,
    );
    expect(ids.map((r) => r.public_id)).toEqual([first.publicId]);
    const off = await publish(p, id, false);
    expect(off.status).toBe(200);
    expect(((await off.json()) as { public: boolean }).public).toBe(false);
  });
});
