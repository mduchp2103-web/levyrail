import { actions, claimJobs, jobs } from "@levyrail/db";
import { expect, it } from "vitest";
import { json, useApiFixture } from "./api-fixture.js";
import { at, describePg } from "./fixture.js";

describePg("API cancellation versus dispatch claim", () => {
  const get = useApiFixture();

  it("allows only cancellation or the dispatch claim to win", async () => {
    const f = get();
    const a = await f.prepare("A");
    expect((await f.decide(f.keys.humanA, a.action_id, a.snapshot_hash)).status).toBe(201);
    const [cancelled, claims] = await Promise.all([
      f.cancel(f.keys.agentA, a.action_id),
      claimJobs(f.pg.app, at(1), 30, 1),
    ]);
    const claimed = claims.some((job) => job.actionId === a.action_id);
    const state = (await f.pg.admin.select().from(actions)).find((row) => row.id === a.action_id);
    const job = (await f.pg.admin.select().from(jobs)).find((row) => row.actionId === a.action_id);
    expect(cancelled.status).toBe(claimed ? 409 : 200);
    if (claimed) {
      const after = await f.cancel(f.keys.agentA, a.action_id);
      expect(after.status).toBe(409);
      expect(await json(cancelled)).toMatchObject({ code: "too_late" });
      expect(await json(after)).toMatchObject({ code: "too_late" });
      expect(state).toMatchObject({ authorizationStatus: "AUTHORIZED", executionStatus: "QUEUED" });
      expect(job?.status).toBe("claimed");
    } else {
      expect(state).toMatchObject({
        authorizationStatus: "CANCELLED",
        executionStatus: "NOT_STARTED",
      });
      expect(job?.status).toBe("cancelled");
    }
  });
});
