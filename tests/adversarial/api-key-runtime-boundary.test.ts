import { BudgetStatus } from "@levyrail/contracts/api";
import { createApiKey } from "@levyrail/db";
import { expect, it } from "vitest";
import { createApp } from "../../apps/api/src/app.js";
import { apiKeyOptions } from "../../apps/api/src/main.js";
import { describePg } from "../../packages/db/test/pg.js";
import { useApiFixture } from "../critical/api-fixture.js";
import { delegatedWorld } from "../critical/delegated.js";

describePg("ADR-005 live/test key gate at the API boundary", () => {
  const fixture = useApiFixture();

  it("uses the startup mode to refuse an otherwise valid key from the other runtime", async () => {
    const f = fixture();
    await delegatedWorld(f);
    // Both apps deliberately share this fixture's key store and pepper, so the mode is the
    // only reason the second key is refused.
    const pepper = "runtime-key-fixture".repeat(3);
    const prod = apiKeyOptions("production", pepper);
    const dev = apiKeyOptions("development", pepper);
    const [live, test] = await Promise.all([
      createApiKey(f.pg.admin, f.A.org, ["actions:read"], { ...prod, agentId: f.A.agent }),
      createApiKey(f.pg.admin, f.B.org, ["actions:read"], { ...dev, agentId: f.B.agent }),
    ]);
    const production = createApp({ db: f.pg.app, apiKey: prod });
    const development = createApp({ db: f.pg.app, apiKey: dev });
    const get = (app: typeof production, key: string) =>
      app.request("/v1/budget", { headers: { Authorization: `Bearer ${key}` } });
    const [okLive, okTest, refuseTest, refuseLive] = await Promise.all([
      get(production, live.key),
      get(development, test.key),
      get(production, test.key),
      get(development, live.key),
    ]);
    expect([okLive.status, okTest.status, refuseTest.status, refuseLive.status]).toEqual([
      200, 200, 401, 401,
    ]);
    expect(BudgetStatus.parse(await okLive.json()).budget_id).not.toBe(
      BudgetStatus.parse(await okTest.json()).budget_id,
    );
    expect(await refuseTest.text()).not.toContain(test.key);
    expect(await refuseLive.text()).not.toContain(live.key);
  });
});
