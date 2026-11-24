import { beginDispatch, claimJobs, publishAttempts, readReceipt, withOrg } from "@levyrail/db";
import { expect, it } from "vitest";
import { at, describePg, useFixture } from "./fixture.js";

describePg("dispatch lease recovery", () => {
  const get = useFixture();

  it("reissues a dispatch without an attempt and reconciles an open attempt", async () => {
    const f = get();
    const a = await f.prepare("A");
    const b = await f.prepare("B");
    await f.approve("A", a.actionId, a.snapshotHash);
    await f.approve("B", b.actionId, b.snapshotHash);
    const first = await claimJobs(f.pg.app, at(1), 5);
    const oldA = first.find((job) => job.actionId === a.actionId);
    const oldB = first.find((job) => job.actionId === b.actionId);
    if (!oldA || !oldB) throw new Error("Both dispatch claims are required");
    const begin = (job: typeof oldA, seconds: number) =>
      withOrg(f.pg.app, job.orgId, (tx) => beginDispatch(tx, f.cms, job, at(seconds)));
    expect(await begin(oldB, 2)).toMatchObject({ outcome: "dispatch" });

    const competingClaims = await Promise.all([
      claimJobs(f.pg.app, at(7), 10),
      claimJobs(f.pg.app, at(7), 10),
    ]);
    const next = competingClaims.flat();
    expect(next.filter((job) => job.actionId === a.actionId).map((job) => job.kind)).toEqual([
      "dispatch",
    ]);
    expect(next.filter((job) => job.actionId === b.actionId).map((job) => job.kind)).toEqual([
      "reconcile",
    ]);
    expect(await begin(oldA, 8)).toMatchObject({ outcome: "skipped" });
    expect(await begin(oldB, 8)).toMatchObject({ outcome: "skipped" });
    await withOrg(f.pg.app, oldB.orgId, async (tx) => {
      expect(await readReceipt(tx, oldB.orgId, b.actionId)).toMatchObject({
        status: { execution: "UNKNOWN" },
      });
      expect(await tx.select().from(publishAttempts)).toHaveLength(1);
    });
  });
});
