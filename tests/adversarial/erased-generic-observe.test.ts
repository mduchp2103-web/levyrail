import { ExecutionTokenResponse, ProposeGenericActionResponse } from "@levyrail/contracts/api";
import { claimJobs } from "@levyrail/db";
import { expect, it } from "vitest";
import { runReconcile } from "../../apps/worker/src/run.js";
import { checkLookup, startHttpCheckSite } from "../../apps/worker/test/http-check-site.js";
import { type FreshPostgres, describePg } from "../../packages/db/test/pg.js";
import { json, useApiFixture } from "../critical/api-fixture.js";
import { agentKey, delegatedWorld, report, requestToken } from "../critical/delegated.js";

// ADR-010 §2.4: erase_account refuses while work is open. Install only the marker to exercise
// the independent reader guard with an already-claimed job and a usable snapshot.
async function markErased(pg: FreshPostgres, orgId: string) {
  const c = await pg.adminPool.connect();
  try {
    await c.query("begin");
    await c.query("select erasure_lock($1::uuid)", [orgId]);
    await c.query(
      `with person as (
         insert into people (id, email)
         values (gen_random_uuid(), 'gone-' || $1 || '@example.test') returning id
       ), request as (
         insert into erasure_requests (id, person_id, org_ids, email_sha256, requested_by, reason, counts)
         select gen_random_uuid(), id, array[$1]::uuid[], $2, 'op', 'asked', '{}'::jsonb from person
         returning id
       )
       insert into org_content_erasures (org_id, erased_at, erasure_request_id)
       select $1::uuid, now(), id from request`,
      [orgId, "ef".repeat(32)],
    );
    await c.query("commit");
  } catch (error) {
    await c.query("rollback");
    throw error;
  } finally {
    c.release();
  }
}

describePg("LEV-010 L4a: observe an erased generic action", () => {
  const use = useApiFixture();

  it("ends the erased tenant's reconcile job without a read or evidence and still observes tenant B", async () => {
    const f = use();
    await delegatedWorld(f);
    const site = await startHttpCheckSite();
    try {
      const hosts = { A: "shop-a.example", B: "shop-b.example" } as const;
      const ids = {} as Record<keyof typeof hosts, string>;
      for (const side of ["A", "B"] as const) {
        const host = hosts[side];
        const proposal = await f.post(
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
          "propose-observe",
        );
        expect(proposal.status).toBe(201);
        const proposed = ProposeGenericActionResponse.parse(await json(proposal));
        const id = proposed.action_id;
        ids[side] = id;
        expect(proposed.policy.decision).toBe("REQUIRE_APPROVAL");
        const human = side === "A" ? f.keys.humanA : f.keys.humanB;
        expect((await f.decide(human, id, proposed.snapshot_hash)).status).toBe(201);
        const token = await requestToken(f, side, id, "token-observe");
        expect(token.status).toBe(201);
        const result = await report(
          f,
          side,
          id,
          {
            execution_token: ExecutionTokenResponse.parse(await json(token)).execution_token,
            outcome: "unknown",
            cost: { state: "unknown" },
          },
          "report-unknown",
        );
        expect(result.status).toBe(201);
      }

      const now = new Date(Date.now() + 1000);
      const claims = await claimJobs(f.pg.app, now, 60, 10, ["reconcile"]);
      const a = claims.find((job) => job.orgId === f.A.org && job.actionId === ids.A);
      const b = claims.find((job) => job.orgId === f.B.org && job.actionId === ids.B);
      if (!a || !b) throw new Error("Expected a reconcile claim for each tenant");
      await markErased(f.pg, f.A.org);

      const lookedUp: string[] = [];
      const deps = {
        db: f.pg.app,
        reader: { readPost: () => Promise.reject(new Error("Unexpected CMS read")) },
        now: () => now,
        publicCheck: {
          devPrivateHosts: new Set<string>(Object.values(hosts)),
          lookup: (host: string) => {
            lookedUp.push(host);
            return checkLookup(host);
          },
          ca: site.ca,
          env: { LEVYRAIL_ENV: "development" },
        },
      };
      const state = async (orgId: string, id: string) =>
        (
          await f.pg.adminPool.query<{
            execution_status: string;
            verification_status: string;
            evidence_level: string | null;
            observations: string[];
            verifications: number;
          }>(
            `select execution_status, verification_status, evidence_level,
               (select count(*)::int from verification_results v
                where v.org_id = a.org_id and v.action_id = a.id) as verifications,
               (select array(select o.result from action_observations o
                where o.org_id = a.org_id and o.action_id = a.id)) as observations
             from actions a where a.org_id = $1 and a.id = $2`,
            [orgId, id],
          )
        ).rows;
      const jobsFor = async (orgId: string, id: string) =>
        (
          await f.pg.adminPool.query<{ kind: string; status: string }>(
            `select kind, status from jobs where org_id = $1 and action_id = $2
             and kind in ('reconcile', 'verify') order by kind`,
            [orgId, id],
          )
        ).rows;

      expect(await runReconcile(deps, a)).toBe("manual_check");
      expect(lookedUp).toEqual([]);
      expect(site.seen).toEqual([]);
      expect(await state(f.A.org, ids.A)).toEqual([
        {
          execution_status: "UNKNOWN",
          verification_status: "NOT_CHECKED",
          evidence_level: "self_reported",
          observations: [],
          verifications: 0,
        },
      ]);
      expect(await jobsFor(f.A.org, ids.A)).toEqual([{ kind: "reconcile", status: "done" }]);

      expect(await runReconcile(deps, b)).toBe("succeeded");
      expect(lookedUp).toEqual([hosts.B]);
      expect(site.seen.map(({ host }) => host)).toEqual([hosts.B]);
      expect(await state(f.B.org, ids.B)).toEqual([
        {
          execution_status: "SUCCEEDED",
          verification_status: "NOT_CHECKED",
          evidence_level: "observed",
          observations: ["present"],
          verifications: 0,
        },
      ]);
      expect(await jobsFor(f.B.org, ids.B)).toEqual([
        { kind: "reconcile", status: "done" },
        { kind: "verify", status: "queued" },
      ]);
    } finally {
      await site.close();
    }
  });
});
