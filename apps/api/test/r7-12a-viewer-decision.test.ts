// R7-12a (round 7, low): a person whose role is below `approver` may not decide (ADR-017 §2.2:
// the decision route needs `approver`). Before, the database's approvals trigger refused with
// 42501 and the route answered `500 internal`; now it is `403 insufficient_role` with
// `required_role: "approver"`, read before the body (spec §6.3b), and nothing is written. A role
// lowered between that read and the decision's own write meets the trigger, which answers the
// same 403, never a 500. Two tenants: B's approver still decides.
import { actions, approvals, decideApprovalOutcome, users, withOrg } from "@levyrail/db";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HOUR, T0, call, setupActions } from "./actions-harness.js";

let t: Awaited<ReturnType<typeof setupActions>>;
beforeEach(async () => {
  t = await setupActions();
});
afterEach(async () => {
  await t.client.close();
});

const json = async (r: Response) => (await r.json()) as Record<string, unknown>;

async function proposed(o: typeof t.A, key: string) {
  const agent = await t.agentKey(o);
  const w = await json(
    await call(t.app, "POST", "/v1/workflows", agent, { site_id: o.sites[0] }, `w-${key}`),
  );
  return json(
    await call(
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
    ),
  );
}
const stateOf = async (id: string) => {
  const [a] = await t.db.select().from(actions).where(eq(actions.id, id));
  return `${String(a?.authorizationStatus)}/${String(a?.executionStatus)}`;
};
const setRole = (user: string, role: string) =>
  t.db.update(users).set({ role }).where(eq(users.id, user));

describe("R7-12a: a viewer's decision", () => {
  it("a viewer is 403 insufficient_role (required_role approver), nothing written; B decides", async () => {
    const a = await proposed(t.A, "ka");
    const b = await proposed(t.B, "kb");
    await setRole(t.A.user, "viewer");
    const human = await t.humanKey(t.A);
    for (const decision of ["approve", "reject"]) {
      const r = await call(t.app, "POST", `/v1/approvals/${String(a.action_id)}/decision`, human, {
        decision,
        snapshot_hash: a.snapshot_hash,
      });
      const body = await json(r);
      expect([r.status, body.code, body.required_role]).toEqual([
        403,
        "insufficient_role",
        "approver",
      ]);
    }
    // The role is read before the body: a body that is not valid is still the 403.
    const bad = await call(t.app, "POST", `/v1/approvals/${String(a.action_id)}/decision`, human, {
      nope: 1,
    });
    expect([bad.status, (await json(bad)).code]).toEqual([403, "insufficient_role"]);
    expect(await t.db.select().from(approvals)).toEqual([]);
    expect(await stateOf(String(a.action_id))).toBe("PENDING/NOT_STARTED");

    // Org B is untouched: its approver decides.
    const rb = await call(
      t.app,
      "POST",
      `/v1/approvals/${String(b.action_id)}/decision`,
      await t.humanKey(t.B),
      { decision: "approve", snapshot_hash: b.snapshot_hash },
    );
    expect(rb.status).toBe(201);
    // An `approver` of A decides again once the role is back.
    await setRole(t.A.user, "approver");
    const ok = await call(t.app, "POST", `/v1/approvals/${String(a.action_id)}/decision`, human, {
      decision: "approve",
      snapshot_hash: a.snapshot_hash,
    });
    expect(ok.status).toBe(201);
  });

  it("a viewer's cancel as a person is 403 insufficient_role too; the action stays PENDING; B's approver cancels", async () => {
    const a = await proposed(t.A, "kd");
    const b = await proposed(t.B, "ke");
    await setRole(t.A.user, "viewer");
    const human = await t.humanKey(t.A);
    const r = await call(t.app, "POST", `/v1/actions/${String(a.action_id)}/cancel`, human, {});
    const body = await json(r);
    expect([r.status, body.code, body.required_role]).toEqual([
      403,
      "insufficient_role",
      "approver",
    ]);
    expect(await stateOf(String(a.action_id))).toBe("PENDING/NOT_STARTED");
    const rb = await call(
      t.app,
      "POST",
      `/v1/actions/${String(b.action_id)}/cancel`,
      await t.humanKey(t.B),
      {},
    );
    expect(rb.status).toBe(200);
    // An agent key keeps cancelling its own action: no role applies to it.
    const ra = await call(
      t.app,
      "POST",
      `/v1/actions/${String(a.action_id)}/cancel`,
      await t.agentKey(t.A),
      {},
    );
    expect(ra.status).toBe(200);
  });

  it("a role lowered after the route's read meets the trigger: role_refused, never an error", async () => {
    const a = await proposed(t.A, "kc");
    await setRole(t.A.user, "viewer");
    const r = await withOrg(t.db, t.A.org, (tx) =>
      decideApprovalOutcome(
        tx,
        { orgId: t.A.org, userId: t.A.user },
        String(a.action_id),
        { decision: "approve", snapshotHash: String(a.snapshot_hash) },
        T0,
      ),
    );
    expect(r).toEqual({ outcome: "role_refused" });
    expect(await t.db.select().from(approvals)).toEqual([]);
  });
});
