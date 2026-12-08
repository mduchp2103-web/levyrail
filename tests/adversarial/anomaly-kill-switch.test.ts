import { createApiKey } from "@levyrail/db";
import { expect, it } from "vitest";
import { createApp } from "../../apps/api/src/app.js";
import { scanForAnomalies } from "../../apps/worker/src/index.js";
import {
  delegatedTenant,
  reportDelegated,
  startDelegated,
} from "../../packages/db/test/delegated-fixtures.js";
import { describePg, expectDbError, freshPostgres } from "../../packages/db/test/pg.js";

describePg("anomaly scans and kill switch", () => {
  it("deduplicates parallel scans, attributes the switch to the system and keeps it local to the org", async () => {
    const pg = await freshPostgres();
    try {
      const A = await delegatedTenant(pg, "Anomaly A", 1_000_000n);
      const B = await delegatedTenant(pg, "Anomaly B", 1_000_000n);
      for (let i = 0; i < 5; i++)
        await reportDelegated(pg.app, await startDelegated(pg.app, A, A.keys[0]), "failed");
      await reportDelegated(pg.app, await startDelegated(pg.app, B, B.keys[0]), "succeeded");
      const scans = await Promise.all([
        scanForAnomalies(pg.app, 30_000),
        scanForAnomalies(pg.app, 30_000),
      ]);
      expect(scans.flatMap((scan) => scan.failedOrgs)).toEqual([]);
      expect(scans.map((scan) => scan.alerts).sort()).toEqual([0, 1]);

      const pepper = "anomaly-fixture".repeat(3);
      const app = createApp({ db: pg.app, apiKey: { pepper } });
      const readKey = async (t: typeof A) =>
        (await createApiKey(pg.admin, t.org, ["actions:read"], { pepper, agentId: t.agent })).key;
      const [aKey, bKey] = await Promise.all([readKey(A), readKey(B)]);
      const read = async (key: string) => {
        const res = await app.request("/v1/kill-switch", {
          headers: { Authorization: `Bearer ${key}` },
        });
        expect(res.status).toBe(200);
        return res.json() as Promise<unknown>;
      };
      const before = await read(aKey);
      expect(before).toMatchObject({
        org: { state: "off" },
        api_keys: [{ api_key_id: A.keys[0], state: "on", set_by: "system", rule: "failure_burst" }],
      });
      expect(await read(bKey)).toMatchObject({ org: { state: "off" }, api_keys: [] });
      for (const tenant of [A, B]) {
        await expectDbError(
          createApiKey(pg.admin, tenant.org, ["kill_switch:write"], {
            pepper,
            agentId: tenant.agent,
          }),
          /api_keys_person_scopes_need_user/,
        );
      }
      const refused = await app.request("/v1/kill-switch", {
        method: "POST",
        headers: { Authorization: `Bearer ${aKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          scope: "api_key",
          api_key_id: A.keys[0],
          state: "off",
          reason: "fixture",
        }),
      });
      expect(refused.status).toBe(403);
      expect(await read(aKey)).toEqual(before);
    } finally {
      await pg.close();
    }
  });
});
