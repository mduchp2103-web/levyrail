import { beginDispatch, claimJobs, publishAttempts, readReceipt, withOrg } from "@levyrail/db";
import { expect, it } from "vitest";
import { at, describePg, refusedDispatch, useFixture } from "./fixture.js";

describePg("tenant boundaries", () => {
  const get = useFixture();

  it("prevents cross-tenant receipt reads, approval and worker claim reuse", async () => {
    const f = get();
    const a = await f.prepare("A");
    const b = await f.prepare("B");
    const orgB = f.user("B").orgId;
    await expect(
      withOrg(f.pg.app, orgB, (tx) => readReceipt(tx, orgB, a.actionId)),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(f.approve("B", a.actionId, a.snapshotHash)).rejects.toMatchObject({
      code: "not_found",
    });
    await f.approve("A", a.actionId, a.snapshotHash);
    await f.approve("B", b.actionId, b.snapshotHash);
    const [claimA] = (await claimJobs(f.pg.app, at(1), 30)).filter(
      (j) => j.actionId === a.actionId,
    );
    if (!claimA) throw new Error("Tenant A claim missing");
    expect(
      await refusedDispatch(
        withOrg(f.pg.app, orgB, (tx) =>
          beginDispatch(tx, f.cms, { ...claimA, orgId: orgB, actionId: b.actionId }, at(2)),
        ),
      ),
    ).toBe(true);
    expect(await withOrg(f.pg.app, orgB, (tx) => tx.select().from(publishAttempts))).toHaveLength(
      0,
    );
  });
  it("refuses a valid dispatch claim used for another action in the same tenant", async () => {
    const f = get();
    const a = await f.prepare("A");
    const workflow = await f.open("A", "second workflow");
    const other = await f.propose("A", "second proposal", workflow.workflowId, "second content");
    await f.prepare("B");
    await f.approve("A", a.actionId, a.snapshotHash);
    await f.approve("A", other.actionId, other.snapshotHash);
    const claims = await claimJobs(f.pg.app, at(1), 30);
    const claim = claims.find((j) => j.actionId === a.actionId);
    if (!claim) throw new Error("Dispatch claim missing");
    expect(
      await refusedDispatch(
        withOrg(f.pg.app, claim.orgId, (tx) =>
          beginDispatch(tx, f.cms, { ...claim, actionId: other.actionId }, at(2)),
        ),
      ),
    ).toBe(true);
    expect(
      await withOrg(f.pg.app, claim.orgId, (tx) => tx.select().from(publishAttempts)),
    ).toHaveLength(0);
  });
});
