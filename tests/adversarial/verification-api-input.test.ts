import { expect, it } from "vitest";
import { useApiFixture } from "../critical/api-fixture.js";
import { agentKey, delegatedWorld, report, succeeded, withToken } from "../critical/delegated.js";
import { describePg } from "./fixture.js";

describePg("verification state is server-owned (ADR-015, #689)", () => {
  const get = useApiFixture();

  it("keeps execution reports separate from verification evidence", async () => {
    const f = get();
    await delegatedWorld(f);
    for (const [index, side] of (["A", "B"] as const).entries()) {
      const { id, token } = await withToken(f, side, "server-owned-status");
      const body = succeeded(token, index);
      expect(
        (await report(f, side, id, { ...body, verification_status: "VERIFIED" }, "body")).status,
      ).toBe(400);

      const response = await f.app.request(
        `/v1/actions/${id}/result?verification_status=VERIFIED`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${agentKey(f, side)}`,
            "Content-Type": "application/json",
            "Idempotency-Key": "result",
            "X-Verification-Status": "VERIFIED",
          },
          body: JSON.stringify(body),
        },
      );
      expect([201, 400]).toContain(response.status);
      if (response.status === 400) {
        expect(await response.json()).toMatchObject({ code: "validation_failed" });
        const control = await report(f, side, id, body, "control");
        expect(control.status, await control.text()).toBe(201);
      }

      const { rows } = await f.pg.adminPool.query(
        `select a.execution_status, a.verification_status,
                (select count(*)::int from verification_results v where v.action_id = a.id)
                  as evidence
           from actions a where a.id = $1::uuid`,
        [id],
      );
      expect(rows).toEqual([
        { execution_status: "SUCCEEDED", verification_status: "NOT_CHECKED", evidence: 0 },
      ]);
    }
  });
});
