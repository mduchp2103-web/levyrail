import { actions, approvals, jobs } from "@levyrail/db";
import { expect, it } from "vitest";
import { json, useApiFixture } from "./api-fixture.js";
import { at, describePg } from "./fixture.js";

describePg("API approval binding and expiry", () => {
  const get = useApiFixture();

  it("rejects a stale snapshot without recording a decision or job", async () => {
    const f = get();
    const a = await f.prepare("A");
    const stale = await f.prepare("B");
    const rejected = await f.decide(f.keys.humanA, a.action_id, stale.snapshot_hash);
    expect(rejected.status).toBe(409);
    expect(await json(rejected)).toMatchObject({ code: "snapshot_mismatch" });
    expect(await f.pg.admin.select().from(approvals)).toEqual([]);
    expect(await f.pg.admin.select().from(jobs)).toEqual([]);
    expect(
      (await f.pg.admin.select().from(actions)).find((row) => row.id === a.action_id),
    ).toMatchObject({ authorizationStatus: "PENDING", executionStatus: "NOT_STARTED" });
  });

  it("commits EXPIRED before returning action_expired", async () => {
    const f = get();
    const a = await f.prepare("A");
    f.setNow(at(61));
    const expired = await f.decide(f.keys.humanA, a.action_id, a.snapshot_hash);
    expect(expired.status).toBe(409);
    expect(await json(expired)).toMatchObject({ code: "action_expired" });
    const rows = await f.pg.admin.select().from(actions);
    expect(rows.find((row) => row.id === a.action_id)).toMatchObject({
      authorizationStatus: "EXPIRED",
      executionStatus: "NOT_STARTED",
    });
    expect(await f.pg.admin.select().from(approvals)).toEqual([]);
    expect(await f.pg.admin.select().from(jobs)).toEqual([]);
  });
});
