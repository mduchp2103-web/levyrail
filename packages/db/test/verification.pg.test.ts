// REAL POSTGRES: verification_results (migration 0015) under role levyrail_app. Two tenants.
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
import { T0, type Tenant, action, authorize, queue, tenant, workflow } from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres } from "./pg.js";

describePg("verification_results (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<"A" | "B", Tenant>;
  const act = {} as Record<"A" | "B", { id: string }>;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B"] as const) {
      const org = await createOrg(pgx.admin, k);
      ten[k] = await withOrg(app, org, (tx) => tenant(tx, k, 2, org));
      act[k] = await withOrg(app, org, async (tx) =>
        action(tx, ten[k], await workflow(tx, ten[k], "w"), "a"),
      );
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  const row = (k: "A" | "B", over: Record<string, unknown> = {}) => ({
    orgId: ten[k].org,
    actionId: act[k].id,
    check: "rest_readback",
    result: "pass",
    evidence: { status: "publish" },
    checkedAt: T0,
    ...over,
  });

  it("each tenant sees only its rows; another tenant's action cannot be referenced", async () => {
    for (const k of ["A", "B"] as const)
      await withOrg(pgx.admin, ten[k].org, (tx) => tx.insert(verificationResults).values(row(k)));
    for (const k of ["A", "B"] as const) {
      const rows = await withOrg(app, ten[k].org, (tx) => tx.select().from(verificationResults));
      expect(rows.map((r) => r.orgId)).toEqual([ten[k].org]);
    }
    await expectDbError(
      withOrg(pgx.admin, ten.A.org, (tx) =>
        tx.insert(verificationResults).values(row("A", { actionId: act.B.id })),
      ),
      /.+/,
    );
  });

  it("append-only, and a passing public check must say its address class", async () => {
    await expectDbError(
      withOrg(app, ten.A.org, (tx) =>
        tx
          .update(verificationResults)
          .set({ result: "fail" })
          .where(eq(verificationResults.orgId, ten.A.org)),
      ),
      /.+/,
    );
    await expectDbError(
      withOrg(app, ten.A.org, (tx) => tx.execute(sql`delete from verification_results`)),
      /.+/,
    );
    await expectDbError(
      withOrg(pgx.admin, ten.A.org, (tx) =>
        tx.insert(verificationResults).values(row("A", { check: "public_url" })),
      ),
      /verification_results_public_pass_has_address/,
    );
  });
  it("a verification event must cite one verify job's evidence of the same action (0015 trigger)", async () => {
    const a = await withOrg(app, ten.A.org, async (tx) =>
      action(tx, ten.A, await workflow(tx, ten.A, "ev"), "ev"),
    );
    // Issue #193: a verification event is accepted only for an executed action, so the action
    // is first brought to SUCCEEDED as the worker's dispatch does.
    await withOrg(app, ten.A.org, async (tx) => {
      await authorize(tx, ten.A, a);
      await queue(tx, ten.A, a);
      for (const [from, to] of [
        ["QUEUED", "DISPATCHING"],
        ["DISPATCHING", "SUCCEEDED"],
      ] as const)
        await tx.insert(actionEvents).values({
          orgId: ten.A.org,
          actionId: a.id,
          axis: "execution",
          fromStatus: from,
          toStatus: to,
          actorKind: "system",
          source: "dispatch",
          occurredAt: T0,
        });
    });
    const job = async (actionId: string) =>
      (
        await withOrg(app, ten.A.org, (tx) =>
          tx
            .insert(jobs)
            .values({ orgId: ten.A.org, kind: "verify", actionId, runAfter: T0 })
            .returning(),
        )
      )[0]?.id ?? "";
    const rows = async (jobId: string, results: [string, string][]) =>
      (
        await withOrg(pgx.admin, ten.A.org, (tx) =>
          tx
            .insert(verificationResults)
            .values(
              results.map(([check, result]) => ({
                orgId: ten.A.org,
                actionId: a.id,
                jobId,
                check,
                result,
                addressClass: check === "public_url" ? "public" : null,
                evidence: {},
                checkedAt: T0,
              })),
            )
            .returning(),
        )
      ).map((r) => r.id);
    const event = (to: string, results: string[]) =>
      withOrg(pgx.admin, ten.A.org, (tx) =>
        tx.insert(actionEvents).values({
          orgId: ten.A.org,
          actionId: a.id,
          axis: "verification",
          fromStatus: "NOT_CHECKED",
          toStatus: to,
          actorKind: "system",
          source: "verifier",
          data: { results },
          occurredAt: T0,
        }),
      );
    const j1 = await job(a.id);
    const restOnly = await rows(j1, [["rest_readback", "pass"]]);
    // One open verify job per action: end the first before the second exists.
    await withOrg(app, ten.A.org, (tx) =>
      tx.execute(sql`select finish_job(${j1}::uuid, 'cancelled', null)`),
    );
    const j2 = await job(a.id);
    const pubOther = await rows(j2, [["public_url", "pass"]]);
    const otherAction = await withOrg(app, ten.A.org, (tx) =>
      tx
        .select()
        .from(verificationResults)
        .where(sql`${verificationResults.actionId} <> ${a.id}`),
    );
    await expectDbError(event("VERIFIED", []), /not supported by its evidence/);
    await expectDbError(event("VERIFIED", restOnly), /not supported by its evidence/); // one pass only
    await expectDbError(event("VERIFIED", [...restOnly, ...pubOther]), /not supported/); // two jobs
    if (otherAction[0] !== undefined)
      await expectDbError(event("UNKNOWN", [otherAction[0].id]), /not supported/); // other action
    const failed = await rows(j1, [["public_url", "fail"]]);
    await expectDbError(event("UNKNOWN", [...restOnly, ...failed]), /not supported/); // a fail is FAILED
    const both = await rows(j1, [["public_url", "pass"]]);
    await event("VERIFIED", [...restOnly, ...both]);
    const [row] = await withOrg(app, ten.A.org, (tx) =>
      tx.select().from(actions).where(eq(actions.id, a.id)),
    );
    expect(row?.verificationStatus).toBe("VERIFIED");
    // Changed with issue #193 (founder decision a1, ADR-007 §2.8): VERIFIED needs an executed
    // action, so the execution status beside it is SUCCEEDED, no longer NOT_STARTED.
    expect(row?.executionStatus).toBe("SUCCEEDED");
  });
});
