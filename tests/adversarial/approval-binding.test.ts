import { beginDispatch, claimJobs, publishAttempts, withOrg } from "@levyrail/db";
import { expect, it } from "vitest";
import { at, describePg, useFixture } from "./fixture.js";

describePg("approval binding", () => {
  const get = useFixture();

  it("rejects a source edit with the same modification second and preserves the other site", async () => {
    const f = get();
    const a = await f.prepare("A");
    const b = await f.prepare("B");
    await f.approve("A", a.actionId, a.snapshotHash);
    await f.approve("B", b.actionId, b.snapshotHash);
    f.source.set(f.tenants.A.site, "edited within the same second");
    const jobs = await claimJobs(f.pg.app, at(1), 30);
    for (const [action, result, attempts] of [
      [a, "stopped", 0],
      [b, "dispatch", 1],
    ] as const) {
      const job = jobs.find((j) => j.actionId === action.actionId);
      if (!job) throw new Error("Dispatch claim missing");
      await withOrg(f.pg.app, job.orgId, async (tx) => {
        expect(await beginDispatch(tx, f.cms, job, at(2))).toMatchObject({ outcome: result });
        expect(await tx.select().from(publishAttempts)).toHaveLength(attempts);
      });
    }
  });
});
