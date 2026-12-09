import { PolicyPreviewResponse } from "@levyrail/contracts/api";
import { expect, it } from "vitest";
import { createApp } from "../../apps/api/src/app.js";
import { describePg } from "../../packages/db/test/pg.js";
import { useApiFixture } from "../critical/api-fixture.js";
import { delegatedWorld, proposeDelegated } from "../critical/delegated.js";
import { auditSessionSecret, personSession } from "./person-session-fixture.js";

describePg("policy preview time windows and write footprint", () => {
  const fixture = useApiFixture();

  it("straddles both cutoffs under two sessions without storing the policy or rewriting the actions", async () => {
    const f = fixture();
    await delegatedWorld(f);
    const app = createApp({ db: f.pg.app, session: { sessionSecret: auditSessionSecret } });
    const day = 86_400;
    const ages = [7 * day - 60, 7 * day + 60, 30 * day - 60, 30 * day + 60];
    const seed = async (side: "A" | "B") => {
      const session = await personSession(f.pg, f[side].org);
      const ids = await Promise.all(ages.map((_, i) => proposeDelegated(f, side, `window-${i}`)));
      const conn = await f.pg.adminPool.connect();
      try {
        await conn.query("begin");
        await conn.query("set local session_replication_role = replica");
        const got = await conn.query(
          `update actions a set created_at = now() - make_interval(secs => age.seconds)
             from unnest($2::uuid[], $3::integer[]) as age(id, seconds)
            where a.org_id = $1 and a.id = age.id`,
          [f[side].org, ids, ages],
        );
        expect(got.rowCount).toBe(4);
        await conn.query("commit");
      } catch (error) {
        await conn.query("rollback");
        throw error;
      } finally {
        conn.release();
      }
      return { session, ids };
    };
    const [a, b] = await Promise.all([seed("A"), seed("B")]);
    const footprint = async () =>
      (
        await f.pg.adminPool.query<{ audit: unknown }>(
          `select jsonb_build_object(
          'actions', (select jsonb_agg(to_jsonb(a) order by a.id) from actions a where a.org_id = any($1::uuid[])),
          'policies', (select jsonb_agg(to_jsonb(p) order by p.org_id, p.version) from policies p where p.org_id = any($1::uuid[])),
          'events', (select count(*) from action_events where org_id = any($1::uuid[])),
          'jobs', (select count(*) from jobs where org_id = any($1::uuid[])),
          'holds', (select count(*) from cost_reservations where org_id = any($1::uuid[]))) as audit`,
          [[f.A.org, f.B.org]],
        )
      ).rows;
    const before = await footprint();
    for (const { session, ids } of [a, b]) {
      for (const [period_days, count] of [
        [7, 1],
        [30, 3],
      ] as const) {
        const reply = await app.request("/v1/policy/preview", {
          method: "POST",
          headers: { ...session.headers, "Content-Type": "application/json" },
          body: JSON.stringify({
            period_days,
            document: { schema: "levyrail.policy.v1", default: "REQUIRE_APPROVAL", rules: [] },
          }),
        });
        expect(reply.status).toBe(200);
        const body = PolicyPreviewResponse.parse(await reply.json());
        expect(body.data.map((row) => row.action_id)).toEqual(ids.slice(0, count));
        for (const row of body.data) expect(row.decision_draft).toBe("REQUIRE_APPROVAL");
      }
    }
    expect(await footprint()).toEqual(before);
  });
});
