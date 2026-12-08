import { BudgetStatus } from "@levyrail/contracts/api";
import { expect, it } from "vitest";
import { useApiFixture } from "../critical/api-fixture.js";
import { delegatedWorld, postDelegated } from "../critical/delegated.js";
import { describePg } from "./fixture.js";

describePg("period budget reservations", () => {
  const fixture = useApiFixture();

  it("counts concurrent reservations once per tenant at the exact micro-unit limit", async () => {
    const f = fixture();
    const limit = 9_007_199_254_740_993n;
    await delegatedWorld(f, ["A", "B"], limit);
    const responses = await Promise.all([
      postDelegated(f, "A", "reservation", { estimate: limit }),
      postDelegated(f, "A", "extra-unit", { estimate: 1n }),
      postDelegated(f, "B", "reservation", { estimate: limit }),
    ]);
    const [first, second, peer] = responses;
    expect([first.status, second.status].sort()).toEqual([201, 409]);
    expect(peer.status).toBe(201);
    const rejected = first.status === 409 ? first : second;
    expect(await rejected.json()).toMatchObject({ code: "budget_exceeded" });

    const budget = async (side: "A" | "B") => {
      const t = f[side];
      const key = await f.key(t.org, ["actions:read"], { agentId: t.agent });
      const res = await f.app.request("/v1/budget", {
        headers: { Authorization: `Bearer ${key}` },
      });
      expect(res.status).toBe(200);
      return BudgetStatus.parse(await res.json());
    };
    const [a, b] = await Promise.all([budget("A"), budget("B")]);
    const heldA = first.status === 201 ? limit : 1n;
    expect(a.budget_id).not.toBe(b.budget_id);
    expect(a.period).toEqual(b.period);
    expect(a).toMatchObject({
      held_micros: String(heldA),
      available_micros: String(limit - heldA),
    });
    expect(b).toMatchObject({ held_micros: String(limit), available_micros: "0" });
  });
});
