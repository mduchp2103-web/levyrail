import { actions, approvals } from "@levyrail/db";
import { expect, it } from "vitest";
import { json, missingId, useApiFixture } from "./api-fixture.js";
import { describePg } from "./fixture.js";

describePg("action write route ownership", () => {
  const get = useApiFixture();

  it("uses the generic 404 consistently and leaves both tenants' actions pending", async () => {
    const f = get();
    const a = await f.prepare("A");
    const b = await f.prepare("B");
    const absent = await f.cancel(f.keys.agentA, missingId);
    expect(absent.status).toBe(404);
    const expected = await json(absent);

    for (const r of [
      await f.cancel(f.keys.agentA, b.action_id),
      await f.cancel(f.keys.secondAgentA, a.action_id),
      await f.cancel(f.keys.parent, a.action_id),
      await f.decide(f.keys.humanB, a.action_id, a.snapshot_hash),
      await f.decide(f.keys.parent, a.action_id, a.snapshot_hash),
      await f.open(f.keys.agentB, f.A.site, "other site"),
      await f.post(
        "/v1/actions",
        f.keys.secondAgentA,
        f.proposalBody(a.workflow_id),
        "another agent",
      ),
    ]) {
      expect(r.status).toBe(404);
      expect(await json(r)).toEqual(expected);
    }
    expect((await f.decide(f.keys.secondAgentA, a.action_id, a.snapshot_hash)).status).toBe(403);
    const rows = await f.pg.admin.select().from(actions);
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.authorizationStatus)).toEqual(["PENDING", "PENDING"]);
    expect(await f.pg.admin.select().from(approvals)).toEqual([]);
  });

  it("rejects a body that supplies the principal and a key without the workflow scope", async () => {
    const f = get();
    const key = await f.key(f.A.org, ["actions:write"], { agentId: f.A.agent });
    expect((await f.open(key, f.A.site, "missing scope")).status).toBe(403);
    expect(
      (
        await f.post(
          "/v1/workflows",
          f.keys.agentA,
          { site_id: f.A.site, org_id: f.B.org },
          "strict body",
        )
      ).status,
    ).toBe(400);
  });
});
