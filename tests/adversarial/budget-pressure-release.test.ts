import { cancelActionOutcome, readBudget, withOrg } from "@levyrail/db";
import { expect, it } from "vitest";
import {
  delegatedTenant,
  startDelegated,
  type DelegatedTenant,
} from "../../packages/db/test/delegated-fixtures.js";
import { describePg, freshPostgres } from "../../packages/db/test/pg.js";

describePg("0096 budget pressure after a reservation is released", () => {
  it("counts a hold at exactly 80 percent and stops counting it after cancellation releases it", async () => {
    const pg = await freshPostgres();
    try {
      const a = await delegatedTenant(pg, "Pressure A", 1_000_000n);
      const b = await delegatedTenant(pg, "Pressure B", 1_000_000n);
      const count = async () => {
        const { rows } = await pg.adminPool.query<{ over: number }>(
          "select budgets_over_80pct as over from ops_snapshot()",
        );
        return rows[0]?.over;
      };
      const reading = async (org: DelegatedTenant) => {
        const r = await withOrg(pg.app, org.org, (tx) => readBudget(tx));
        if (typeof r === "string") throw new Error(r);
        return { spent: r.spentMicros, held: r.heldMicros };
      };

      expect(await count()).toBe(0);
      const [actionA] = await Promise.all([
        startDelegated(pg.app, a, a.keys[0], { cap: 800_000n, token: false }),
        startDelegated(pg.app, b, b.keys[0], { cap: 799_999n }),
      ]);
      expect(await count()).toBe(1);
      expect(await reading(a)).toEqual({ spent: 0n, held: 800_000n });
      expect(await reading(b)).toEqual({ spent: 0n, held: 799_999n });

      const cancelled = await withOrg(pg.app, a.org, (tx) =>
        cancelActionOutcome(tx, { orgId: a.org, userId: a.user }, actionA.action, new Date(), null),
      );
      expect(cancelled.outcome).toBe("cancelled");
      const { rows } = await pg.adminPool.query<{ status: string }>(
        "select status from cost_reservations where operation_id = $1",
        [actionA.op],
      );
      expect(rows).toEqual([{ status: "RELEASED" }]);
      expect(await count()).toBe(0);
      expect(await reading(a)).toEqual({ spent: 0n, held: 0n });
      expect(await reading(b)).toEqual({ spent: 0n, held: 799_999n });
      await startDelegated(pg.app, b, b.keys[1], { cap: 1n, token: false });
      expect(await count()).toBe(1);
      expect(await reading(b)).toEqual({ spent: 0n, held: 800_000n });
    } finally {
      await pg.close();
    }
  });
});
