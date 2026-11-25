// LEV-003a, migration 0014 (ADR-001c §1): UNKNOWN → FAILED only by a recorded operator
// decision of a user of the action's org. Two tenants.
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { type Db, actionEvents, actions } from "../src/index.js";
import {
  T0,
  type Tenant,
  action,
  authorize,
  failure,
  queue,
  tenant,
  workflow,
} from "./action-fixtures.js";
import { freshPglite } from "./pglite.js";

let db: Db;
let A: Tenant;
let B: Tenant;
beforeEach(async () => {
  ({ db } = await freshPglite());
  A = await tenant(db, "A");
  B = await tenant(db, "B");
});

const event = (
  t: Tenant,
  actionId: string,
  from: string,
  to: string,
  over: Partial<{
    actorKind: string;
    actorId: string | null;
    source: string;
    reason: string | null;
  }> = {},
) =>
  db.insert(actionEvents).values({
    orgId: t.org,
    actionId,
    axis: "execution",
    fromStatus: from,
    toStatus: to,
    actorKind: over.actorKind ?? "system",
    actorId: over.actorId ?? null,
    source: over.source ?? "reconcile",
    reason: over.reason ?? null,
    occurredAt: T0,
  });

async function unknownAction(t: Tenant, key: string) {
  const a = await action(db, t, await workflow(db, t, key), key);
  await authorize(db, t, a);
  await queue(db, t, a);
  await event(t, a.id, "QUEUED", "DISPATCHING", { source: "dispatch" });
  await event(t, a.id, "DISPATCHING", "UNKNOWN", { source: "dispatch" });
  return a;
}

const execution = async (id: string) =>
  (await db.select().from(actions).where(eq(actions.id, id)))[0]?.executionStatus;

describe("exits from UNKNOWN (0014)", () => {
  it("reconciliation, dispatch, the system or an agent cannot conclude FAILED", async () => {
    const a = await unknownAction(A, "a");
    for (const over of [
      { source: "reconcile", reason: "not_written" },
      { source: "dispatch" },
      { source: "operator", reason: "confirmed_not_written" }, // system actor
      { source: "operator", reason: "confirmed_not_written", actorKind: "agent", actorId: A.agent },
      { source: "operator", reason: "other", actorKind: "user", actorId: A.user },
    ])
      expect(await failure(event(A, a.id, "UNKNOWN", "FAILED", over))).toMatch(/is not allowed/);
    expect(await execution(a.id)).toBe("UNKNOWN");
  });

  it("a user of another org cannot conclude it either", async () => {
    const a = await unknownAction(A, "a");
    const op = { source: "operator", reason: "confirmed_not_written", actorKind: "user" };
    expect(await failure(event(A, a.id, "UNKNOWN", "FAILED", { ...op, actorId: B.user }))).toMatch(
      /is not allowed/,
    );
    expect(await failure(event(A, a.id, "UNKNOWN", "FAILED", { ...op, actorId: A.user }))).toBe(
      "succeeded",
    );
    expect(await execution(a.id)).toBe("FAILED");
  });

  it("a read-back that proves the publish still concludes SUCCEEDED", async () => {
    const b = await unknownAction(B, "b");
    expect(
      await failure(event(B, b.id, "UNKNOWN", "SUCCEEDED", { reason: "reconciled_published" })),
    ).toBe("succeeded");
    expect(await execution(b.id)).toBe("SUCCEEDED");
  });
});
