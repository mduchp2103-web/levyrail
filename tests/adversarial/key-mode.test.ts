import { createApiKey } from "@levyrail/db";
import { expect, it } from "vitest";
import { createApp } from "../../apps/api/src/app.js";
import { apiKeyOptions } from "../../apps/api/src/main.js";
import { describePg } from "../../packages/db/test/pg.js";
import { useApiFixture } from "../critical/api-fixture.js";
import { delegatedWorld } from "../critical/delegated.js";

describePg("API startup key mode", () => {
  const fixture = useApiFixture();

  it("mints live keys in production and test keys elsewhere, with valid keys usable in their runtime", async () => {
    const f = fixture();
    await delegatedWorld(f);
    for (const [tenant, runtime, prefix] of [
      [f.A, "production", "lr_live_"],
      [f.B, "development", "lr_test_"],
    ] as const) {
      const options = apiKeyOptions(runtime, "key-mode-fixture".repeat(3));
      const { key } = await createApiKey(f.pg.admin, tenant.org, ["actions:read"], {
        ...options,
        agentId: tenant.agent,
      });
      expect(key.startsWith(prefix)).toBe(true);
      const api = createApp({ db: f.pg.app, apiKey: options });
      expect(
        (await api.request("/v1/budget", { headers: { Authorization: `Bearer ${key}` } })).status,
      ).toBe(200);
    }
  });
});
