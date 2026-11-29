// REAL POSTGRES: migration 0028 (issue #193, ADR-007 §2.8, ADR-001c §3 as amended). A verification
// event is accepted only for an action whose execution is SUCCEEDED, whoever inserts it and
// however: through the application's insert, or with SQL sent straight to the database, as the
// runtime role and as the owner. Two tenants, two sites.
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  actionEvents,
  actions,
  jobs,
  verificationResults,
  withOrg,
} from "../src/index.js";
import {
  T0,
  type Tenant,
  action,
  authorize,
  hex,
  queue,
  tenant,
  workflow,
} from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

describePg("a verification event needs execution SUCCEEDED (0028, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<"A" | "B", Tenant>;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B"] as const) {
      const org = await createOrg(pgx.admin, k);
      ten[k] = await withOrg(app, org, (tx) => tenant(tx, k, 12, org));
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  const exec = (k: "A" | "B", id: string, from: string, to: string, over: object = {}) =>
    withOrg(app, ten[k].org, (tx) =>
      tx.insert(actionEvents).values({
        orgId: ten[k].org,
        actionId: id,
        axis: "execution",
        fromStatus: from,
        toStatus: to,
        actorKind: "system",
        source: "dispatch",
        occurredAt: T0,
        ...over,
      }),
    );
  /** A cms_post action of tenant `k` brought to the named execution status. */
  const actionAt = async (k: "A" | "B", status: string) => {
    const key = `v${String(++n)}`;
    const a = await withOrg(app, ten[k].org, async (tx) =>
      action(tx, ten[k], await workflow(tx, ten[k], key), key),
    );
    if (status === "NOT_STARTED") return a;
    await withOrg(app, ten[k].org, async (tx) => {
      await authorize(tx, ten[k], a);
      await queue(tx, ten[k], a);
    });
    if (status === "QUEUED") return a;
    await exec(k, a.id, "QUEUED", "DISPATCHING");
    if (status === "DISPATCHING") return a;
    if (status === "FAILED_BY_OPERATOR") {
      await exec(k, a.id, "DISPATCHING", "UNKNOWN");
      await exec(k, a.id, "UNKNOWN", "FAILED", {
        source: "operator",
        actorKind: "user",
        actorId: ten[k].user,
        reason: "confirmed_not_written",
        data: { note: "no write in the CMS log", evidence: { log: "excerpt" } },
      });
      return a;
    }
    await exec(k, a.id, "DISPATCHING", status);
    return a;
  };
  /** A complete, passing verifier run for the action, written by `db` in one transaction. */
  const verifierRun = (db: Db, k: "A" | "B", actionId: string, to: string) =>
    db.transaction(async (tx) => {
      await tx.execute(sql`select set_config('app.org_id', ${ten[k].org}, true)`);
      const [job] = await tx
        .insert(jobs)
        .values({ orgId: ten[k].org, kind: "verify", actionId, runAfter: T0 })
        .returning({ id: jobs.id });
      const result = to === "VERIFIED" ? "pass" : to === "FAILED" ? "fail" : "unknown";
      const rows = await tx
        .insert(verificationResults)
        .values(
          ["rest_readback", "public_url"].map((check) => ({
            orgId: ten[k].org,
            actionId,
            jobId: job?.id ?? "",
            check,
            result,
            addressClass: check === "public_url" && result === "pass" ? "public" : null,
            evidence: { test: true },
            checkedAt: T0,
          })),
        )
        .returning({ id: verificationResults.id });
      // The event itself is raw SQL: nothing of the application's insert code is involved.
      await tx.execute(
        sql`insert into action_events (id, org_id, action_id, axis, from_status, to_status, actor_kind, source, data, occurred_at)
            values (gen_random_uuid(), ${ten[k].org}, ${actionId}, 'verification', 'NOT_CHECKED', ${to}, 'system', 'verifier',
                    ${JSON.stringify({ results: rows.map((r) => r.id) })}::jsonb, ${T0.toISOString()}::timestamptz)`,
      );
    });
  const state = async (id: string) => {
    const [a] = await pgx.admin.select().from(actions).where(eq(actions.id, id));
    const [e] = await queryRows<{ n: string }>(
      pgx.admin,
      sql`select count(*)::text as n from action_events where action_id = ${id} and axis = 'verification'`,
    );
    return {
      execution: a?.executionStatus,
      verification: a?.verificationStatus,
      level: a?.evidenceLevel,
      verificationEvents: Number(e?.n),
    };
  };

  it("an action that has not executed refuses VERIFIED, FAILED and UNKNOWN, from the runtime role and from the owner", async () => {
    for (const status of [
      "NOT_STARTED",
      "QUEUED",
      "DISPATCHING",
      "UNKNOWN",
      "FAILED",
      "FAILED_BY_OPERATOR",
    ])
      for (const k of ["A", "B"] as const) {
        const a = await actionAt(k, status);
        const before = await state(a.id);
        for (const to of ["VERIFIED", "FAILED", "UNKNOWN"])
          for (const db of [app, pgx.admin])
            await expectDbError(
              verifierRun(db, k, a.id, to),
              new RegExp(`verification NOT_CHECKED → ${to} is not allowed`),
            );
        // Nothing moved and nothing was stored: the refused run rolled back as a whole.
        expect(await state(a.id)).toEqual(before);
        expect(before.verification).toBe("NOT_CHECKED");
        expect(before.verificationEvents).toBe(0);
        const leftovers = await queryRows<{ n: string }>(
          pgx.admin,
          sql`select count(*)::text as n from verification_results where action_id = ${a.id}`,
        );
        expect(leftovers[0]?.n).toBe("0");
      }
  });

  it("a generic action, which cannot execute yet, never accepts a verification event", async () => {
    const key = `g${String(++n)}`;
    const [g] = await withOrg(app, ten.A.org, (tx) =>
      tx
        .insert(actions)
        .values({
          orgId: ten.A.org,
          type: "http.request",
          agentId: ten.A.agent,
          idempotencyKey: key,
          fingerprint: hex(key),
          targetKind: "generic",
          executionMode: "delegated",
          snapshotSchema: "levyrail.action.v1",
          snapshotHash: hex(`snap:${key}`),
          expiresAt: new Date(T0.getTime() + 3_600_000),
        })
        .returning(),
    );
    if (g === undefined) throw new Error("no row");
    for (const db of [app, pgx.admin])
      await expectDbError(verifierRun(db, "A", g.id, "VERIFIED"), /is not allowed/);
    expect(await state(g.id)).toEqual({
      execution: "NOT_STARTED",
      verification: "NOT_CHECKED",
      level: null,
      verificationEvents: 0,
    });
  });

  it("an executed action is verified as before, and a later run may change the result", async () => {
    for (const k of ["A", "B"] as const) {
      const a = await actionAt(k, "SUCCEEDED");
      await verifierRun(app, k, a.id, "VERIFIED");
      expect(await state(a.id)).toEqual({
        execution: "SUCCEEDED",
        verification: "VERIFIED",
        level: "verified",
        verificationEvents: 1,
      });
    }
    // Reconciliation's SUCCEEDED counts the same.
    const u = await actionAt("A", "UNKNOWN");
    await exec("A", u.id, "UNKNOWN", "SUCCEEDED", { source: "reconcile" });
    await verifierRun(app, "A", u.id, "FAILED");
    expect((await state(u.id)).verification).toBe("FAILED");
  });

  it("tenant A cannot verify tenant B's executed action", async () => {
    const b = await actionAt("B", "SUCCEEDED");
    await expectDbError(
      app.transaction(async (tx) => {
        await tx.execute(sql`select set_config('app.org_id', ${ten.A.org}, true)`);
        await tx.execute(
          sql`insert into action_events (id, org_id, action_id, axis, from_status, to_status, actor_kind, source, data, occurred_at)
              values (gen_random_uuid(), ${ten.B.org}, ${b.id}, 'verification', 'NOT_CHECKED', 'VERIFIED', 'system', 'verifier', '{"results":[]}'::jsonb, now())`,
        );
      }),
      /row-level security/,
    );
    expect((await state(b.id)).verification).toBe("NOT_CHECKED");
  });
});
