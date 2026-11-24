import { beginDispatch, claimJobs, readReceipt, withOrg } from "@levyrail/db";
import { expect, it } from "vitest";
import { at, describePg, useFixture } from "./fixture.js";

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
    await expect(
      withOrg(f.pg.app, orgB, (tx) =>
        beginDispatch(tx, f.cms, { ...claimA, orgId: orgB, actionId: b.actionId }, at(2)),
      ),
    ).resolves.toMatchObject({ outcome: "skipped" });
  });
});
