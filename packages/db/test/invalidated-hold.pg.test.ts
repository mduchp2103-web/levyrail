// R5-7 (spec LEV-012 §6.1, ADR-007 §2.2): an approval that becomes INVALIDATED before any token releases
// its hold in the same transaction, as every other ending does. Two orgs, real Postgres.
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Db, actionEvents, actions, approvals, budgets, costReservations, modelOperations, releaseHold, withOrg } from "../src/index.js"; // prettier-ignore
import { T0, type Tenant, hex, tenant } from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres } from "./pg.js";

describePg("an INVALIDATED action holds no money (R5-7, real Postgres)", () => {
  let pgx: FreshPostgres;
  const orgs: (Tenant & { budget: string })[] = [];
  beforeAll(async () => {
    pgx = await freshPostgres();
    for (const label of ["A", "B"]) {
      const org = await createOrg(pgx.admin, label);
      const t = await withOrg(pgx.app, org, (tx) => tenant(tx, label, 2, org));
      const [b] = await pgx.admin.insert(budgets).values({ orgId: org, currency: "USD", limitMicros: 1_000_000n }).returning(); // prettier-ignore
      orgs.push({ ...t, budget: b?.id ?? "" });
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  /** A delegated action with its hold, approved by a person, no token yet. */
  const approved = (t: Tenant & { budget: string }) =>
    withOrg(pgx.app, t.org, async (tx) => {
      const [a] = await tx.insert(actions).values({
        orgId: t.org, type: "http.request", agentId: t.agent, idempotencyKey: "k", fingerprint: hex("k"),
        targetKind: "generic", executionMode: "delegated", snapshotSchema: "levyrail.action.v1",
        snapshotHash: hex("snap"), expiresAt: new Date(T0.getTime() + 3_600_000),
      }).returning(); // prettier-ignore
      const action = a?.id ?? "";
      const [op] = await tx.insert(modelOperations).values({ orgId: t.org, kind: "action", actionId: action, currency: "USD", costCapMicros: 1_500n }).returning(); // prettier-ignore
      await tx.insert(costReservations).values({ orgId: t.org, budgetId: t.budget, operationId: op?.id ?? "", amountMicros: 1_500n, expiresAt: new Date(Date.now() + 3_600_000) }); // prettier-ignore
      await tx.insert(approvals).values({ orgId: t.org, actionId: action, decision: "approve", approverUserId: t.user, snapshotHash: hex("snap"), decidedAt: T0 }); // prettier-ignore
      await move(tx, t, action, "PENDING", "AUTHORIZED");
      return { action, op: op?.id ?? "" };
    });
  const move = (tx: Db, t: Tenant, actionId: string, fromStatus: string, toStatus: string) =>
    tx.insert(actionEvents).values({
      orgId: t.org, actionId, axis: "authorization", fromStatus, toStatus, source: "test", occurredAt: T0,
      ...(toStatus === "AUTHORIZED" ? { actorKind: "user", actorId: t.user } : { actorKind: "system" }),
    }); // prettier-ignore
  const state = async (x: { action: string; op: string }) => {
    const [a] = await pgx.admin.select().from(actions).where(eq(actions.id, x.action));
    const [r] = await pgx.admin.select().from(costReservations).where(eq(costReservations.operationId, x.op)); // prettier-ignore
    return [a?.authorizationStatus, r?.status];
  };

  it("is refused at commit while its hold is RESERVED, and commits with the release", async () => {
    const held = [];
    for (const t of orgs) held.push({ t, x: await approved(t) });
    for (const { t, x } of held) {
      await expectDbError(
        withOrg(pgx.app, t.org, (tx) => move(tx, t, x.action, "AUTHORIZED", "INVALIDATED")),
        /it is INVALIDATED and its hold is still RESERVED/,
      );
      expect(await state(x)).toEqual(["AUTHORIZED", "RESERVED"]);
    }
    const [a, b] = held;
    if (a === undefined || b === undefined) throw new Error("two orgs");
    await withOrg(pgx.app, a.t.org, async (tx) => {
      await move(tx, a.t, a.x.action, "AUTHORIZED", "INVALIDATED");
      expect(await releaseHold(tx, a.x.op, "action invalidated")).toBe(true);
    });
    expect(await state(a.x)).toEqual(["INVALIDATED", "RELEASED"]);
    expect(await state(b.x)).toEqual(["AUTHORIZED", "RESERVED"]);
  });
});
