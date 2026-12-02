// LEV-012 A6.2, API layer (docs/lev-012/spec-policy-wiring.md §3, §4, §5; issue #457): the answer
// to a proposal carries what the org's policy decided, `DENY` is a created action (201), a replay
// returns the stored decision, and a policy that moves under the proposal ends as
// `409 policy_changed` (retryable). Two tenants (A, B), each with its own version 1.
import { actions, insertPolicyVersion, withOrg } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HOUR, T0, call, setupActions } from "./actions-harness.js";

let t: Awaited<ReturnType<typeof setupActions>>;
beforeEach(async () => {
  t = await setupActions();
});
afterEach(async () => {
  await t.client.close();
});

type Org = typeof t.A;
const json = async (r: Response) => (await r.json()) as Record<string, unknown>;
const doc = (rules: unknown[]) => ({
  schema: "levyrail.policy.v1",
  default: "REQUIRE_APPROVAL",
  rules,
});
const publish = (o: Org, rules: unknown[], hash: string) =>
  withOrg(t.db, o.org, (tx) =>
    insertPolicyVersion(tx, {
      orgId: o.org,
      document: doc(rules),
      documentHash: hash,
      createdByUserId: o.user,
    }),
  );
const ALLOW = { id: "allow-cms", effect: "ALLOW", when: { action_type: ["cms.publish_post"] } };
const DENY = { id: "deny-cms", effect: "DENY", when: { action_type: ["cms.publish_post"] } };

async function propose(o: Org, key: string, site = 0) {
  const agent = await t.agentKey(o);
  const w = await json(
    await call(t.app, "POST", "/v1/workflows", agent, { site_id: o.sites[site] }, `w-${key}`),
  );
  return call(
    t.app,
    "POST",
    "/v1/actions",
    agent,
    {
      workflow_id: w.workflow_id,
      title: "Title",
      content: "Body",
      expires_at: new Date(T0.getTime() + HOUR).toISOString(),
    },
    key,
  );
}
const statusOf = async (o: Org, id: string) =>
  ((await json(await call(t.app, "GET", `/v1/actions/${id}`, await t.humanKey(o)))).status ??
    {}) as { authorization?: string; execution?: string };

describe("the decision in the answer to a proposal", () => {
  it("no policy: REQUIRE_APPROVAL with version null; another tenant's policy changes nothing", async () => {
    await publish(t.B, [ALLOW], "b".repeat(64)); // B has one, A has none
    const r = await propose(t.A, "k1");
    expect(r.status).toBe(201);
    const body = await json(r);
    expect(body.policy).toEqual({ version: null, decision: "REQUIRE_APPROVAL" });
    expect((await statusOf(t.A, String(body.action_id))).authorization).toBe("PENDING");
  });

  it("ALLOW is AUTHORIZED and queued with no person; DENY is a created, closed action (201)", async () => {
    await publish(t.A, [ALLOW], "a".repeat(64));
    await publish(t.B, [DENY], "b".repeat(64)); // both at version 1
    const allowed = await json(await propose(t.A, "k2"));
    expect(allowed.policy).toEqual({ version: 1, decision: "ALLOW" });
    expect(await statusOf(t.A, String(allowed.action_id))).toMatchObject({
      authorization: "AUTHORIZED",
      execution: "QUEUED",
    });
    const r = await propose(t.B, "k3");
    expect(r.status).toBe(201);
    const denied = await json(r);
    expect(denied.policy).toEqual({ version: 1, decision: "DENY" });
    expect((await statusOf(t.B, String(denied.action_id))).authorization).toBe("DENIED");
    // A replay of the DENY is the same created action: 200 and the same answer.
    const again = await propose(t.B, "k3");
    expect(again.status).toBe(200);
    expect(await json(again)).toEqual(denied);
  });

  it("a replay returns the stored decision, never a new one, even under a newer policy", async () => {
    await publish(t.A, [ALLOW], "a".repeat(64));
    const first = await propose(t.A, "k4");
    expect(first.status).toBe(201);
    const stored = await json(first);
    await publish(t.A, [DENY], "c".repeat(64)); // version 2 would decide DENY
    const again = await propose(t.A, "k4");
    expect(again.status).toBe(200);
    expect(await json(again)).toEqual(stored);
    expect(stored.policy).toEqual({ version: 1, decision: "ALLOW" });
  });
});

describe("a policy that moves under the proposal (spec §4)", () => {
  it("decided again once; a publisher that always wins gives 409 policy_changed, retryable, and writes nothing", async () => {
    await publish(t.A, [ALLOW], "a".repeat(64));
    // A trigger that publishes a newer version before the insert's own check (it fires first,
    // by name): every attempt finds the version it read already replaced.
    await t.db.execute(sql`
      create function zz_publish_during_propose() returns trigger language plpgsql
      security definer set search_path = public, pg_temp as $$
      begin
        insert into policies (id, org_id, document, document_hash, created_by_user_id)
          values (gen_random_uuid(), new.org_id, '{"schema":"levyrail.policy.v1","default":"REQUIRE_APPROVAL","rules":[]}'::jsonb,
                  repeat('d', 64), (select id from users where org_id = new.org_id limit 1));
        return new;
      end $$`);
    await t.db.execute(sql`
      create trigger aaa_publish_during_propose before insert on actions
        for each row execute function zz_publish_during_propose()`);
    const r = await propose(t.A, "k5");
    expect(r.status).toBe(409);
    expect(r.headers.get("content-type")).toContain("application/problem+json");
    const body = await json(r);
    expect(body).toMatchObject({ code: "policy_changed", status: 409, retryable: true });
    expect(await t.db.select().from(actions)).toEqual([]);
    // The publisher stops: the same request, sent again, creates exactly one action.
    await t.db.execute(sql`drop trigger aaa_publish_during_propose on actions`);
    const retry = await propose(t.A, "k5");
    expect(retry.status).toBe(201);
    expect(await t.db.select().from(actions)).toHaveLength(1);
  });
});
