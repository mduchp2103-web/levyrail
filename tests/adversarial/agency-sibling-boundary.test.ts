import { budgets } from "@levyrail/db";
import { expect, it } from "vitest";
import { action, tenant, workflow } from "../../packages/db/test/action-fixtures.js";
import { createOrg } from "../../packages/db/test/fixtures.js";
import { json, missingId, useApiFixture } from "../critical/api-fixture.js";
import { describePg } from "./fixture.js";

describePg("agency sibling client isolation (#1094, #1095)", () => {
  const get = useApiFixture();

  it("binds action and budget reads to the client of the agent key", async () => {
    const f = get();
    const siblingId = await createOrg(f.pg.admin, "Client C", "seller", f.parentOrg);
    const sibling = await tenant(f.pg.admin, "C", 2, siblingId);
    const sides = [f.A, sibling];
    const resources = await Promise.all(
      sides.map(async (client, i) => {
        const key = await f.key(client.org, ["actions:read"], { agentId: client.agent });
        const draft = await workflow(f.pg.admin, client, "agency-fixture");
        const item = await action(f.pg.admin, client, draft, "agency-fixture");
        const limit = i === 0 ? 1_000_000n : 2_000_000n;
        const [budget] = await f.pg.admin
          .insert(budgets)
          .values({ orgId: client.org, currency: "USD", limitMicros: limit })
          .returning();
        if (!budget) throw new Error("Budget fixture missing");
        return { key, actionId: item.id, budgetId: budget.id, limit };
      }),
    );
    for (const own of resources) {
      const other = resources.find((resource) => resource !== own);
      if (!other) throw new Error("Sibling client fixture missing");
      const read = (path: string) =>
        f.app.request(path, { headers: { Authorization: `Bearer ${own.key}` } });
      expect((await read(`/v1/actions/${own.actionId}`)).status).toBe(200);
      const foreign = await read(`/v1/actions/${other.actionId}`);
      const absent = await read(`/v1/actions/${missingId}`);
      expect(foreign.status).toBe(404);
      expect(absent.status).toBe(404);
      expect(await json(foreign)).toEqual(await json(absent));
      const budget = await read("/v1/budget?currency=USD");
      expect(budget.status).toBe(200);
      expect(await json(budget)).toMatchObject({
        budget_id: own.budgetId,
        limit_micros: own.limit.toString(),
      });
    }
  });
});
