import {
  ActionReceiptV1,
  ExecutionTokenResponse,
  ProposeGenericActionResponse,
} from "@levyrail/contracts/api";
import { claimJobs, runActionExpiry, runTokenExpiry, withOrg } from "@levyrail/db";
import { expect, it } from "vitest";
import { createRegistry, httpRequestAdapter } from "../../packages/actions-core/src/index.js";
import { runVerify } from "../../apps/worker/src/verify/run.js";
import { checkLookup, startHttpCheckSite } from "../../apps/worker/test/http-check-site.js";
import { describePg } from "../../packages/db/test/pg.js";
import { useApiFixture } from "../critical/api-fixture.js";
import {
  agentKey,
  delegatedWorld,
  report,
  requestToken,
  type Side,
} from "../critical/delegated.js";
import { personSession } from "./person-session-fixture.js";

describePg("LEV-010 real account erasure and verified receipts", () => {
  const fixture = useApiFixture();

  it("keeps the approved hash and verification ledger, revokes A's access and preserves B's receipt", async () => {
    const f = fixture();
    await delegatedWorld(f);
    const people = {
      A: await personSession(f.pg, f.A.org, f.A.user),
      B: await personSession(f.pg, f.B.org, f.B.user),
    };
    const site = await startHttpCheckSite();
    try {
      const hosts = { A: "shop-a.example", B: "shop-b.example" } as const;
      const summary = "Private summary for the erasure fixture";
      const create = async (side: Side) => {
        const proposal = await f.post(
          "/v1/actions",
          agentKey(f, side),
          {
            type: "http.request",
            payload: {
              method: "POST",
              url: `https://${hosts[side]}/orders`,
              summary,
              verification: {
                check: "http_check",
                url: site.url(hosts[side], "/orders/1"),
                expect: { status: 200, body_contains: "shipped" },
              },
            },
            estimate: { amount_micros: "1000", currency: "USD" },
            expires_at: new Date(Date.now() + 3_600_000).toISOString(),
          },
          "erasure-proposal",
        );
        expect(proposal.status).toBe(201);
        const { action_id: id, snapshot_hash: hash } = ProposeGenericActionResponse.parse(
          await proposal.json(),
        );
        expect((await f.decide(f.keys[`human${side}`], id, hash)).status).toBe(201);
        const issued = await requestToken(f, side, id, "erasure-token");
        expect(issued.status).toBe(201);
        const { execution_token } = ExecutionTokenResponse.parse(await issued.json());
        const reported = await report(
          f,
          side,
          id,
          { execution_token, outcome: "succeeded", cost: { state: "unknown" } },
          "erasure-result",
        );
        expect(reported.status).toBe(201);
        const key = await f.key(f[side].org, ["receipts:read"], { userId: f[side].user });
        return { id, hash, key };
      };
      const a = await create("A");
      const b = await create("B");
      const now = new Date(Date.now() + 1_000);
      const verify = await claimJobs(f.pg.app, now, 600, 10, ["verify"]);
      expect(verify.map((job) => job.actionId).sort()).toEqual([a.id, b.id].sort());
      for (const job of verify) {
        expect(
          await runVerify(
            {
              db: f.pg.worker,
              now: () => now,
              registry: createRegistry([httpRequestAdapter]),
              reader: { readPost: () => Promise.reject(new Error("Unexpected CMS read")) },
              publicCheck: {
                ca: site.ca,
                devPrivateHosts: new Set<string>(Object.values(hosts)),
                env: { LEVYRAIL_ENV: "development" },
                lookup: checkLookup,
              },
            },
            job,
          ),
        ).toBe("VERIFIED");
      }
      const later = new Date(now.getTime() + 2 * 3_600_000);
      for (const [kind, run] of [
        ["expire", runActionExpiry],
        ["token_expiry", runTokenExpiry],
      ] as const) {
        const due = await claimJobs(f.pg.app, later, 600, 10, [kind]);
        expect(due.map((job) => job.actionId).sort()).toEqual([a.id, b.id].sort());
        for (const job of due) {
          expect(await withOrg(f.pg.app, job.orgId, (tx) => run(tx, job, later))).toBe("noop");
        }
      }

      const receipt = (id: string, key: string) =>
        f.app.request(`/v1/actions/${id}/receipt`, {
          headers: { Authorization: `Bearer ${key}` },
        });
      const readOwn = async (action: typeof a) => {
        const response = await receipt(action.id, action.key);
        expect(response.status).toBe(200);
        return ActionReceiptV1.parse(await response.json());
      };
      const beforeA = await readOwn(a);
      const beforeB = await readOwn(b);
      for (const [action, before] of [
        [a, beforeA],
        [b, beforeB],
      ] as const) {
        expect(before.snapshot.hash).toBe(action.hash);
        expect(before.authorization.approval?.snapshot_hash).toBe(action.hash);
        expect(before.verification.status).toBe("VERIFIED");
        expect(JSON.stringify(before.snapshot.content)).toContain(summary);
      }

      await f.pg.adminPool.query(
        "select lock_account($1::uuid, 'fixture operator', 'fixture erasure')",
        [f.A.org],
      );
      await f.pg.adminPool.query(
        "select * from erase_account($1::uuid, 'fixture operator', 'fixture erasure', false)",
        [people.A.personId],
      );
      expect((await receipt(a.id, a.key)).status).toBe(401);
      expect((await receipt(a.id, b.key)).status).toBe(404);
      expect((await receipt(b.id, a.key)).status).toBe(401);
      const afterB = await readOwn(b);
      expect(afterB.snapshot).toEqual(beforeB.snapshot);
      expect(afterB.authorization).toEqual(beforeB.authorization);
      expect(afterB.verification).toEqual(beforeB.verification);

      // The revoked account has no usable receipt credential. Check its retained record via the owner fixture.
      const { rows } = await f.pg.adminPool.query<{
        marker: boolean;
        hash: string;
        approval_hash: string;
        content: unknown;
        evidence: unknown;
        status: string;
        result: string;
      }>(
        `select e.erased_at is not null as marker, s.hash, p.snapshot_hash as approval_hash,
                 s.content, v.evidence, a.verification_status as status, v.result
            from actions a
            join action_snapshots s on s.action_id = a.id and s.org_id = a.org_id
            join approvals p on p.action_id = a.id and p.org_id = a.org_id
            join verification_results v on v.action_id = a.id and v.org_id = a.org_id
            join org_content_erasures e on e.org_id = a.org_id
           where a.org_id = $1 and a.id = $2`,
        [f.A.org, a.id],
      );
      expect(rows).toEqual([
        {
          marker: true,
          hash: a.hash,
          approval_hash: a.hash,
          content: { erased: true },
          evidence: { erased: true },
          status: "VERIFIED",
          result: "pass",
        },
      ]);
      const untouched = await f.pg.adminPool.query<{ erased: boolean }>(
        "select deleted_at is not null as erased from people where id = $1",
        [people.B.personId],
      );
      expect(untouched.rows).toEqual([{ erased: false }]);
    } finally {
      await site.close();
    }
  });
});
