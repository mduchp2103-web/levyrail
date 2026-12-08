import { ActionReceiptV1, ProposeGenericActionResponse } from "@levyrail/contracts/api";
import { expect, it } from "vitest";
import { useApiFixture } from "../critical/api-fixture.js";
import {
  delegatedWorld,
  postDelegated,
  report,
  requestToken,
  type Side,
} from "../critical/delegated.js";
import { describePg } from "./fixture.js";

describePg("approved snapshots and receipts", () => {
  const fixture = useApiFixture();

  it("preserves each approved fingerprint while reporting success without independent evidence", async () => {
    const f = fixture();
    await delegatedWorld(f);
    async function approveAndReport(side: Side) {
      const t = f[side];
      const human = side === "A" ? f.keys.humanA : f.keys.humanB;
      const proposed = await postDelegated(f, side, `review-${side}`, {
        type: "custom.review_post",
      });
      expect(proposed.status).toBe(201);
      const action = ProposeGenericActionResponse.parse(await proposed.json());
      const key = await f.key(t.org, ["receipts:read"], { agentId: t.agent });
      const receipt = async () => {
        const res = await f.app.request(`/v1/actions/${action.action_id}/receipt`, {
          headers: { Authorization: `Bearer ${key}` },
        });
        expect(res.status).toBe(200);
        return ActionReceiptV1.parse(await res.json());
      };
      const before = await receipt();
      expect(before.authorization).toMatchObject({ status: "PENDING", approval: null });
      expect((await f.decide(human, action.action_id, action.snapshot_hash)).status).toBe(201);
      const issued = await requestToken(f, side, action.action_id, "approve-token");
      expect(issued.status).toBe(201);
      const { execution_token } = (await issued.json()) as { execution_token: string };
      expect(
        (
          await report(
            f,
            side,
            action.action_id,
            {
              execution_token,
              outcome: "succeeded",
              cost: { state: "unknown" },
            },
            "settle",
          )
        ).status,
      ).toBe(201);
      const after = await receipt();
      expect(after.snapshot).toEqual(before.snapshot);
      expect(after.snapshot.hash).toBe(action.snapshot_hash);
      expect(after.authorization.approval).toMatchObject({ snapshot_hash: action.snapshot_hash });
      expect(after.execution.status).toBe("SUCCEEDED");
      expect(after.evidence_level).toBe("self_reported");
      expect(after.verification.status).not.toBe("VERIFIED");
      return after.snapshot.hash;
    }
    const [a, b] = await Promise.all([approveAndReport("A"), approveAndReport("B")]);
    expect(a).not.toBe(b);
  });
});
