import { expect, it } from "vitest";
import { describePg, useFixture } from "./fixture.js";

describePg("action idempotency", () => {
  const get = useFixture();

  it("serializes replay in PostgreSQL and rejects changed content within a tenant", async () => {
    const f = get();
    for (const side of ["A", "B"] as const) {
      const [left, right] = await Promise.all([f.open(side, "same"), f.open(side, "same")]);
      expect(right.workflowId).toBe(left.workflowId);
      expect(right.draftId).toBe(left.draftId);
      expect([left.created, right.created].filter(Boolean)).toHaveLength(1);
      const first = await f.propose(side, "same", left.workflowId, "same content");
      const replay = await f.propose(side, "same", left.workflowId, "same content");
      expect(replay.actionId).toBe(first.actionId);
      await expect(
        f.propose(side, "same", left.workflowId, "changed content"),
      ).rejects.toMatchObject({ code: "idempotency_conflict" });
    }
  });
});
