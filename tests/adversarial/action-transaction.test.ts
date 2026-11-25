import {
  actionEvents,
  approvals,
  cancelOpenJobs,
  decideApproval,
  jobs,
  readReceipt,
  transition,
  withOrg,
} from "@levyrail/db";
import { expect, it } from "vitest";
import { at, describePg, useFixture } from "./fixture.js";

describePg("atomic approval and dispatch", () => {
  const get = useFixture();

  it.each(["A", "B"] as const)(
    "rejects authorization without its approval at commit (%s)",
    async (side) => {
      const f = get();
      const action = await f.prepare(side);
      const user = f.user(side);
      let statementCompleted = false;
      await expect(
        withOrg(f.pg.app, user.orgId, async (tx) => {
          await transition(
            tx,
            user.orgId,
            action.actionId,
            "authorization",
            "PENDING",
            "AUTHORIZED",
            { kind: "user", id: user.userId },
            "test",
            at(0),
          );
          statementCompleted = true;
        }),
      ).rejects.toThrow();
      expect(statementCompleted).toBe(true);
    },
  );

  it.each(["A", "B"] as const)(
    "rejects QUEUED without a dispatch job at commit (%s)",
    async (side) => {
      const f = get();
      const action = await f.prepare(side);
      const user = f.user(side);
      let statementsCompleted = false;
      await expect(
        withOrg(f.pg.app, user.orgId, async (tx) => {
          await tx.insert(approvals).values({
            orgId: user.orgId,
            actionId: action.actionId,
            approverUserId: user.userId,
            decision: "approve",
            snapshotHash: action.snapshotHash,
            decidedAt: at(0),
          });
          const actor = { kind: "user", id: user.userId } as const;
          await transition(
            tx,
            user.orgId,
            action.actionId,
            "authorization",
            "PENDING",
            "AUTHORIZED",
            actor,
            "test",
            at(0),
          );
          await transition(
            tx,
            user.orgId,
            action.actionId,
            "execution",
            "NOT_STARTED",
            "QUEUED",
            actor,
            "test",
            at(0),
          );
          statementsCompleted = true;
        }),
      ).rejects.toThrow();
      expect(statementsCompleted).toBe(true);
    },
  );

  it("rejects a QUEUED action when its only dispatch job is cancelled before commit", async () => {
    const f = get();
    const action = await f.prepare("A");
    await f.prepare("B");
    const user = f.user("A");
    let cancelled = false;
    await expect(
      withOrg(f.pg.app, user.orgId, async (tx) => {
        await decideApproval(
          tx,
          user,
          action.actionId,
          {
            decision: "approve",
            snapshotHash: action.snapshotHash,
          },
          at(0),
        );
        cancelled = await cancelOpenJobs(tx, action.actionId);
      }),
    ).rejects.toThrow();
    expect(cancelled).toBe(true);
  });

  it("rolls back state, approval, events and dispatch job on transaction failure", async () => {
    const f = get();
    for (const side of ["A", "B"] as const) {
      const action = await f.prepare(side);
      const u = f.user(side);
      const before = await withOrg(f.pg.app, u.orgId, (tx) => tx.select().from(actionEvents));
      await expect(
        withOrg(f.pg.app, u.orgId, async (tx) => {
          await decideApproval(
            tx,
            u,
            action.actionId,
            { decision: "approve", snapshotHash: action.snapshotHash },
            at(0),
          );
          throw new Error("rollback sentinel");
        }),
      ).rejects.toThrow("rollback sentinel");
      await withOrg(f.pg.app, u.orgId, async (tx) => {
        expect(await tx.select().from(actionEvents)).toEqual(before);
        expect(await tx.select().from(approvals)).toHaveLength(0);
        expect(await tx.select().from(jobs)).toHaveLength(0);
        expect(await readReceipt(tx, u.orgId, action.actionId)).toMatchObject({
          status: { authorization: "PENDING", execution: "NOT_STARTED" },
        });
      });
    }
  });
});
