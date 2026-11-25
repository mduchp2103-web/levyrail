// REAL POSTGRES group: route helpers under concurrency (docs/lev-002/api-spec.md §2.5, §2.6).
// Role levyrail_app, two tenants with their own site, two agents in tenant A.
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  actionAgents,
  actionEvents,
  approvals,
  cancelActionOutcome,
  claimJobs,
  jobs,
  decideApprovalOutcome,
  findOwnedAction,
  withOrg,
} from "../src/index.js";
import { T0, type Tenant, action, authorize, queue, tenant, workflow } from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "./pg.js";
import { first } from "./pglite.js";

describePg("route helpers under concurrency (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<"A" | "B", Tenant>;
  let agent2: string;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B"] as const) {
      const org = await createOrg(pgx.admin, k);
      ten[k] = await withOrg(app, org, (tx) => tenant(tx, k, 20, org));
    }
    agent2 = first(
      await withOrg(app, ten.A.org, (tx) =>
        tx.insert(actionAgents).values({ orgId: ten.A.org, name: "second" }).returning(),
      ),
    ).id;
  });

  afterAll(async () => {
    await pgx.close();
  });

  const newAction = (t: Tenant, key: string) =>
    withOrg(app, t.org, async (tx) => action(tx, t, await workflow(tx, t, key), key, key));

  it("two identical decisions at once: one approval, one AUTHORIZED event, both answers agree", async () => {
    const a = await newAction(ten.A, "dup");
    const decide = () =>
      withOrg(app, ten.A.org, (tx) =>
        decideApprovalOutcome(
          tx,
          { orgId: ten.A.org, userId: ten.A.user },
          a.id,
          { decision: "approve", snapshotHash: a.snapshotHash },
          T0,
        ),
      );
    const results = await Promise.all([decide(), decide()]);
    expect(results.map((r) => r.outcome).sort()).toEqual(["recorded", "replayed"]);
    const approvalsSeen = results.map((r) => ("approval" in r ? r.approval : null));
    expect(approvalsSeen[0]).not.toBeNull();
    expect(approvalsSeen[1]).toEqual(approvalsSeen[0]);
    await withOrg(app, ten.A.org, async (tx) => {
      expect(await tx.select().from(approvals).where(eq(approvals.actionId, a.id))).toHaveLength(1);
      const ev = await tx
        .select()
        .from(actionEvents)
        .where(and(eq(actionEvents.actionId, a.id), eq(actionEvents.toStatus, "AUTHORIZED")));
      expect(ev).toHaveLength(1);
    });
  });

  it("two cancels at once: one CANCELLED event; another agent and another tenant see nothing", async () => {
    const a = await newAction(ten.A, "cancel");
    const cancel = () =>
      withOrg(app, ten.A.org, (tx) =>
        cancelActionOutcome(tx, { orgId: ten.A.org, agentId: ten.A.agent }, a.id, T0, null),
      );
    const results = await Promise.all([cancel(), cancel()]);
    expect(results.map((r) => r.outcome).sort()).toEqual(["cancelled", "replayed"]);
    const ev = await withOrg(app, ten.A.org, (tx) =>
      tx
        .select()
        .from(actionEvents)
        .where(and(eq(actionEvents.actionId, a.id), eq(actionEvents.toStatus, "CANCELLED"))),
    );
    expect(ev).toHaveLength(1);

    const b = await newAction(ten.A, "owned");
    const other = await withOrg(app, ten.A.org, (tx) =>
      cancelActionOutcome(tx, { orgId: ten.A.org, agentId: agent2 }, b.id, T0, null),
    );
    expect(other.outcome).toBe("not_found");
    const fromB = await withOrg(app, ten.B.org, (tx) =>
      findOwnedAction(tx, { orgId: ten.B.org, userId: ten.B.user }, b.id),
    );
    expect(fromB).toBeUndefined();
    const still = await withOrg(app, ten.A.org, (tx) =>
      findOwnedAction(tx, { orgId: ten.A.org, agentId: ten.A.agent }, b.id),
    );
    expect(still?.authorizationStatus).toBe("PENDING");
  });
  it("cancel racing the dispatch claim: never CANCELLED with a claimed job (Codex, #91)", async () => {
    for (let i = 0; i < 25; i++) {
      const t = i % 2 === 0 ? ten.A : ten.B;
      const a = await newAction(t, `race-${String(i)}`);
      await withOrg(app, t.org, async (tx) => {
        await authorize(tx, t, a);
        await queue(tx, t, a);
      });
      const at = new Date(T0.getTime() + 60_000 * (i + 1));
      const [cancel] = await Promise.all([
        withOrg(app, t.org, (tx) =>
          cancelActionOutcome(tx, { orgId: t.org, userId: t.user }, a.id, at, null),
        ),
        claimJobs(app, at, 60, 50),
      ]);
      const state = await withOrg(app, t.org, async (tx) => ({
        action: await findOwnedAction(tx, { orgId: t.org, userId: t.user }, a.id),
        jobs: await tx.select().from(jobs).where(eq(jobs.actionId, a.id)),
      }));
      const claimed = state.jobs.some((j) => j.status === "claimed");
      if (cancel.outcome === "cancelled") {
        expect(claimed).toBe(false);
        expect(state.action?.authorizationStatus).toBe("CANCELLED");
      } else {
        expect(cancel.outcome).toBe("too_late");
        expect(claimed).toBe(true);
        expect(state.action?.authorizationStatus).toBe("AUTHORIZED");
      }
    }
  });
});
