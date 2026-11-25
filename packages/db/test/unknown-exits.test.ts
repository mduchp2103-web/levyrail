// LEV-003a, migration 0014 (ADR-001c §1): UNKNOWN → FAILED only by a recorded operator
// decision of a user of the action's org. Two tenants.
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { type Db, actionEvents, actions, claimJobs, jobs } from "../src/index.js";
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
    data: Record<string, unknown>;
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
    data: over.data ?? {},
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

  it("an operator decision needs its reason, note and evidence; a NULL refuses (Codex, #92)", async () => {
    const a = await unknownAction(A, "a");
    const op = { source: "operator", actorKind: "user", actorId: A.user };
    const evidence = { note: "CMS access log: no POST for post 100", evidence: { log: "excerpt" } };
    for (const over of [
      { ...op, reason: null, data: evidence }, // NULL reason must not pass
      { ...op, reason: "confirmed_not_written" }, // no note, no evidence
      { ...op, reason: "confirmed_not_written", data: { note: "checked" } },
      { ...op, reason: "confirmed_not_written", data: { note: "", evidence: { log: "x" } } },
      { ...op, reason: "confirmed_not_written", data: { note: "checked", evidence: {} } },
      { ...op, reason: "confirmed_not_written", data: { note: "checked", evidence: null } },
    ])
      expect(await failure(event(A, a.id, "UNKNOWN", "FAILED", over))).toMatch(/is not allowed/);
    expect(await execution(a.id)).toBe("UNKNOWN");
  });

  it("SUCCEEDED from UNKNOWN only by reconciliation", async () => {
    const a = await unknownAction(B, "b2");
    for (const source of ["dispatch", "operator", "test", "claim_jobs"])
      expect(await failure(event(B, a.id, "UNKNOWN", "SUCCEEDED", { source }))).toMatch(
        /is not allowed/,
      );
    expect(await execution(a.id)).toBe("UNKNOWN");
  });

  it("a user of another org cannot conclude it either", async () => {
    const a = await unknownAction(A, "a");
    const op = {
      source: "operator",
      reason: "confirmed_not_written",
      actorKind: "user",
      data: { note: "CMS access log: no POST for post 100", evidence: { log: "excerpt" } },
    };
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

describe("claim_jobs by kind (0014)", () => {
  it("a worker that runs dispatch and reconcile never leases a verify job", async () => {
    const a = await action(db, A, await workflow(db, A, "v"), "v");
    const b = await action(db, B, await workflow(db, B, "v"), "v");
    await db.insert(jobs).values([
      { orgId: A.org, kind: "verify", actionId: a.id, runAfter: T0 },
      { orgId: B.org, kind: "verify", actionId: b.id, runAfter: T0 },
    ]);
    expect(await claimJobs(db, T0, 60, 10, ["dispatch", "reconcile"])).toEqual([]);
    expect((await claimJobs(db, T0, 60, 10, ["verify"])).map((j) => j.kind)).toEqual([
      "verify",
      "verify",
    ]);
  });
});
