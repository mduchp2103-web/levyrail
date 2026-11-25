// LEV-002b-1: write routes (docs/lev-002/api-spec.md §2.1, §2.2, §2.5, §2.6). Two tenants,
// two sites each, two agents in one org, and an agency (parent) org.
import { actionEvents, actions, approvals, claimJobs, withOrg } from "@levyrail/db";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GENERIC_NOT_FOUND } from "../src/routes/actions.js";
import { HOUR, T0, call, setupActions } from "./actions-harness.js";

let t: Awaited<ReturnType<typeof setupActions>>;
beforeEach(async () => {
  t = await setupActions();
});
afterEach(async () => {
  await t.client.close();
});

const json = async (r: Response) => (await r.json()) as Record<string, unknown>;
const RANDOM = "01900000-0000-7000-8000-000000000000";

/** Agent `agentKey` of org `o` opens a workflow on site `site` and proposes an action. */
async function propose(
  agentKey: string,
  site: string,
  key = "k1",
  over: Record<string, unknown> = {},
) {
  const w = await json(
    await call(t.app, "POST", "/v1/workflows", agentKey, { site_id: site }, `w-${key}`),
  );
  const res = await call(
    t.app,
    "POST",
    "/v1/actions",
    agentKey,
    {
      workflow_id: w.workflow_id,
      title: "Title",
      content: "Body",
      expires_at: new Date(T0.getTime() + HOUR).toISOString(),
      ...over,
    },
    key,
  );
  return { res, body: await json(res), workflow: w };
}

const stateOf = async (id: string) => {
  const [a] = await t.db.select().from(actions).where(eq(actions.id, id));
  return [a?.authorizationStatus, a?.executionStatus];
};

describe("keys and scopes", () => {
  it("missing scope or wrong key kind → 403; a body naming a principal → 400", async () => {
    const readOnly = await t.key(t.A.org, ["actions:read"], { agentId: t.A.agent });
    expect(
      (await call(t.app, "POST", "/v1/workflows", readOnly, { site_id: t.A.sites[0] }, "x")).status,
    ).toBe(403);
    // A human key with workflows:write is the wrong kind for an agent route.
    const human = await t.key(t.A.org, ["workflows:write"], { userId: t.A.user });
    const r = await call(t.app, "POST", "/v1/workflows", human, { site_id: t.A.sites[0] }, "x");
    expect([r.status, (await json(r)).code]).toEqual([403, "wrong_principal_kind"]);
    // Agent keys cannot hold approvals:decide, so an agent key on decision is a scope failure.
    const agent = await t.agentKey(t.A);
    const d = await call(t.app, "POST", `/v1/approvals/${RANDOM}/decision`, agent, {
      decision: "approve",
      snapshot_hash: "0".repeat(64),
    });
    expect([d.status, (await json(d)).code]).toEqual([403, "forbidden_scope"]);
    // A tax-era key (no principal) cannot cancel.
    const tax = await t.key(t.A.org, ["actions:write"]);
    expect((await call(t.app, "POST", `/v1/actions/${RANDOM}/cancel`, tax, {})).status).toBe(403);
    const bad = await call(
      t.app,
      "POST",
      "/v1/workflows",
      agent,
      { site_id: t.A.sites[0], org_id: t.B.org },
      "y",
    );
    expect(bad.status).toBe(400);
  });
});

describe("tenant and ownership", () => {
  it("other tenant, other agent, agency key and random id all get the same 404; nothing changes", async () => {
    const { body } = await propose(await t.agentKey(t.A), t.A.sites[0]);
    const id = body.action_id as string;
    const decide = (key: string, action: string) =>
      call(t.app, "POST", `/v1/approvals/${action}/decision`, key, {
        decision: "approve",
        snapshot_hash: body.snapshot_hash,
      });
    const random = await json(await decide(await t.humanKey(t.A), RANDOM));
    expect(random).toEqual(GENERIC_NOT_FOUND);
    for (const r of [
      await decide(await t.humanKey(t.B), id),
      await decide(await t.humanKey(t.P), id), // agency org P is A's parent
      await call(t.app, "POST", `/v1/actions/${id}/cancel`, await t.agentKey(t.B), {}),
      await call(t.app, "POST", `/v1/actions/${id}/cancel`, await t.agentKey(t.A, t.A.agent2), {}),
      await call(t.app, "POST", `/v1/actions/${id}/cancel`, await t.humanKey(t.P), {}),
    ]) {
      expect(r.status).toBe(404);
      expect(await json(r)).toEqual(random);
    }
    expect(await stateOf(id)).toEqual(["PENDING", "NOT_STARTED"]);
    expect(await t.db.select().from(approvals)).toEqual([]);
    // B's site or A2's workflow in a body → 404 as well.
    const w = await call(
      t.app,
      "POST",
      "/v1/workflows",
      await t.agentKey(t.A),
      { site_id: t.B.sites[0] },
      "wb",
    );
    expect(await json(w)).toEqual(random);
  });
});

describe("idempotency", () => {
  it("replay returns the original body, also after expiry and with another valid expires_at", async () => {
    const agent = await t.agentKey(t.A);
    const first = await propose(agent, t.A.sites[1]);
    expect(first.res.status).toBe(201);
    t.setNow(new Date(T0.getTime() + 2 * HOUR)); // past the original offer
    const again = await call(
      t.app,
      "POST",
      "/v1/actions",
      agent,
      {
        workflow_id: first.workflow.workflow_id,
        title: "Title",
        content: "Body",
        expires_at: new Date(T0.getTime() + 5 * HOUR).toISOString(),
      },
      "k1",
    );
    expect(again.status).toBe(200);
    expect(await json(again)).toEqual(first.body);
    const w = await call(t.app, "POST", "/v1/workflows", agent, { site_id: t.A.sites[1] }, "w-k1");
    expect([w.status, await json(w)]).toEqual([200, first.workflow]);
    expect(await t.db.select().from(actions)).toHaveLength(1);
    const other = await call(
      t.app,
      "POST",
      "/v1/actions",
      agent,
      {
        workflow_id: first.workflow.workflow_id,
        title: "Other",
        content: "Body",
        expires_at: new Date(T0.getTime() + 5 * HOUR).toISOString(),
      },
      "k1",
    );
    expect([other.status, (await json(other)).code]).toEqual([409, "idempotency_key_mismatch"]);
  });

  it("a new proposal checks the offer window (422) and the CMS (502)", async () => {
    const agent = await t.agentKey(t.A);
    const far = await propose(agent, t.A.sites[0], "far", {
      expires_at: new Date(T0.getTime() + 8 * 24 * HOUR).toISOString(),
    });
    expect([far.res.status, far.body.code]).toEqual([422, "invalid_expiry"]);
    t.cms.fail = true;
    const down = await propose(agent, t.A.sites[1], "down");
    expect([down.res.status, down.body.code]).toEqual([502, "cms_unavailable"]);
  });
});

describe("decision", () => {
  it("stale hash → 409 and no approval; same decision replays; another decision → not_pending", async () => {
    const { body } = await propose(await t.agentKey(t.A), t.A.sites[0]);
    const human = await t.humanKey(t.A);
    const path = `/v1/approvals/${String(body.action_id)}/decision`;
    const stale = await call(t.app, "POST", path, human, {
      decision: "approve",
      snapshot_hash: "a".repeat(64),
    });
    expect([stale.status, (await json(stale)).code]).toEqual([409, "snapshot_mismatch"]);
    expect(await t.db.select().from(approvals)).toEqual([]);
    const ok = await call(t.app, "POST", path, human, {
      decision: "approve",
      snapshot_hash: body.snapshot_hash,
    });
    const okBody = await json(ok);
    expect(ok.status).toBe(201);
    expect(okBody.approver).toEqual({ user_id: t.A.user, display_name: "Approver A" });
    const replay = await call(t.app, "POST", path, human, {
      decision: "approve",
      snapshot_hash: body.snapshot_hash,
    });
    expect([replay.status, await json(replay)]).toEqual([200, okBody]);
    const other = await call(t.app, "POST", path, human, {
      decision: "reject",
      snapshot_hash: body.snapshot_hash,
    });
    expect([other.status, (await json(other)).code]).toEqual([409, "not_pending"]);
    const events = await t.db
      .select()
      .from(actionEvents)
      .where(eq(actionEvents.toStatus, "AUTHORIZED"));
    expect(events).toHaveLength(1);
  });

  it("after expiry → 409 action_expired, and EXPIRED is committed", async () => {
    const { body } = await propose(await t.agentKey(t.A), t.A.sites[0]);
    t.setNow(new Date(T0.getTime() + 2 * HOUR));
    const r = await call(
      t.app,
      "POST",
      `/v1/approvals/${String(body.action_id)}/decision`,
      await t.humanKey(t.A),
      {
        decision: "approve",
        snapshot_hash: body.snapshot_hash,
      },
    );
    expect([r.status, (await json(r)).code]).toEqual([409, "action_expired"]);
    expect(await stateOf(body.action_id as string)).toEqual(["EXPIRED", "NOT_STARTED"]);
  });
});

describe("cancel", () => {
  it("repeat cancel replays one event; after the dispatch claim → 409 too_late", async () => {
    const agent = await t.agentKey(t.A);
    const one = (await propose(agent, t.A.sites[0], "c1")).body;
    const path = `/v1/actions/${String(one.action_id)}/cancel`;
    const a = await call(t.app, "POST", path, agent, { reason: "changed my mind" });
    const b = await call(t.app, "POST", path, agent);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(await json(b)).toEqual(await json(a));
    const cancelled = await t.db
      .select()
      .from(actionEvents)
      .where(eq(actionEvents.toStatus, "CANCELLED"));
    expect(cancelled).toHaveLength(1);

    const two = (await propose(agent, t.A.sites[1], "c2")).body;
    const human = await t.humanKey(t.A);
    await call(t.app, "POST", `/v1/approvals/${String(two.action_id)}/decision`, human, {
      decision: "approve",
      snapshot_hash: two.snapshot_hash,
    });
    await withOrg(t.db, t.A.org, (tx) => claimJobs(tx, T0, 60));
    const late = await call(
      t.app,
      "POST",
      `/v1/actions/${String(two.action_id)}/cancel`,
      human,
      {},
    );
    expect([late.status, (await json(late)).code]).toEqual([409, "too_late"]);
    expect(await stateOf(two.action_id as string)).toEqual(["AUTHORIZED", "QUEUED"]);
  });
});
