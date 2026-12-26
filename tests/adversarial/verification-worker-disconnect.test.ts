import { createRegistry, httpRequestAdapter } from "../../packages/actions-core/src/index.js";
import { ExecutionTokenResponse, ProposeGenericActionResponse } from "@levyrail/contracts/api";
import { claimJobs } from "@levyrail/db";
import { expect, it, vi } from "vitest";
import { runVerify } from "../../apps/worker/src/verify/index.js";
import { checkLookup, startHttpCheckSite } from "../../apps/worker/test/http-check-site.js";
import { json, useApiFixture } from "../critical/api-fixture.js";
import {
  agentKey,
  delegatedWorld,
  report,
  requestToken,
  succeeded,
} from "../critical/delegated.js";
import { describePg } from "./fixture.js";

describePg("verification worker database failure (ADR-015, #689)", () => {
  const get = useApiFixture();

  it("leaves no verification evidence after a database failure at write time", async () => {
    const f = get();
    await delegatedWorld(f, ["A", "B"], 10_000_000n, false);
    const site = await startHttpCheckSite();
    try {
      const hosts = { A: "shop-a.example", B: "shop-b.example" } as const;
      const verifiedJob = async (side: keyof typeof hosts) => {
        const host = hosts[side];
        const response = await f.post(
          "/v1/actions",
          agentKey(f, side),
          {
            type: "http.request",
            execution_mode: "delegated",
            payload: {
              method: "POST",
              url: `https://${host}/orders`,
              summary: "Create a fixture order",
              verification: {
                check: "http_check",
                url: site.url(host, "/orders/1"),
                expect: { status: 200, body_contains: "shipped" },
              },
            },
            estimate: { amount_micros: "1000", currency: "USD" },
            expires_at: new Date(Date.now() + 3_600_000).toISOString(),
          },
          "verification-disconnect",
        );
        expect(response.status).toBe(201);
        const { action_id, snapshot_hash } = ProposeGenericActionResponse.parse(
          await json(response),
        );
        const human = side === "A" ? f.keys.humanA : f.keys.humanB;
        expect((await f.decide(human, action_id, snapshot_hash)).status).toBe(201);
        const token = await requestToken(f, side, action_id, "token");
        expect(token.status).toBe(201);
        const { execution_token } = ExecutionTokenResponse.parse(await json(token));
        expect(
          (await report(f, side, action_id, succeeded(execution_token), "report")).status,
        ).toBe(201);
        return action_id;
      };

      const a = await verifiedJob("A");
      const b = await verifiedJob("B");
      const now = new Date(Date.now() + 1000);
      const claims = await claimJobs(f.pg.worker, now, 60, 10, ["verify"]);
      const jobA = claims.find((job) => job.actionId === a);
      const jobB = claims.find((job) => job.actionId === b);
      if (!jobA || !jobB) throw new Error("Missing tenant verification jobs");

      const deps = {
        db: f.pg.worker,
        registry: createRegistry([httpRequestAdapter]),
        reader: { readPost: () => Promise.reject(new Error("Unexpected CMS read")) },
        now: () => now,
        publicCheck: {
          devPrivateHosts: new Set<string>(Object.values(hosts)),
          lookup: checkLookup,
          ca: site.ca,
          env: { LEVYRAIL_ENV: "development" },
        },
      };
      const failed = new Error("worker database connection lost");
      const workerTransaction = vi.spyOn(f.pg.worker, "transaction");
      try {
        await expect(
          runVerify(
            {
              ...deps,
              publicCheck: {
                ...deps.publicCheck,
                lookup: (host) => {
                  workerTransaction.mockRejectedValueOnce(failed);
                  return checkLookup(host);
                },
              },
            },
            jobA,
          ),
        ).rejects.toBe(failed);
      } finally {
        workerTransaction.mockRestore();
      }

      expect(await runVerify(deps, jobB)).toBe("VERIFIED");
      expect(site.seen.map(({ host }) => host)).toEqual([hosts.A, hosts.B]);
      const { rows } = await f.pg.adminPool.query(
        `select a.id, a.execution_status, a.verification_status,
                (select count(*)::int from verification_results v where v.action_id = a.id)
                  as evidence,
                (select count(*)::int from action_events e
                  where e.action_id = a.id and e.axis = 'verification') as events
           from actions a where a.id = any($1::uuid[])`,
        [[a, b]],
      );
      expect(rows).toEqual(
        expect.arrayContaining([
          {
            id: a,
            execution_status: "SUCCEEDED",
            verification_status: "NOT_CHECKED",
            evidence: 0,
            events: 0,
          },
          {
            id: b,
            execution_status: "SUCCEEDED",
            verification_status: "VERIFIED",
            evidence: 1,
            events: 1,
          },
        ]),
      );
    } finally {
      await site.close();
    }
  });
});
