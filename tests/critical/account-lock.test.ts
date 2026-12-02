// C4 critical cases for the account lock (migration 0042, ADR-005 §2.4, docs/lev-012/spec.md §5.3):
// the operator locks an account; the account and every org directly under it get an `on` org
// switch written by the operator. Through the real API on real PostgreSQL 17, with two tenants
// (the locked one, A, is a workspace of the parent account; B has no parent) and their own sites:
// - a locked org proposes nothing (no action row), B still can;
// - work approved before the lock is not claimed for dispatch while it holds, B's is;
// - a user of the locked org cannot lift the lock through the kill switch route;
// - after the unlock, A proposes again and its waiting job is claimed once.
// A refusal is `403 kill_switch_active` today; from migration 0043 (#516, PR #628) every route of a
// locked org answers `403 account_locked` (api-spec §4.6: "not kill_switch_active"), so both codes
// are accepted here and nothing else. Every workflow is opened before the lock for the same reason.
// The exact answer of the kill switch route under a lock (`403 account_locked`, today a 500) is
// issue #626; the sign-in side (0043) is added when #628 merges.
import { claimJobs } from "@levyrail/db";
import { expect, it } from "vitest";
import { describePg } from "../../packages/db/test/pg.js";
import { at } from "../adversarial/fixture.js";
import { json, useApiFixture } from "./api-fixture.js";

const LOCK_CODES = ["kill_switch_active", "account_locked"];

describePg("account lock — C4 critical cases (0042, real Postgres)", () => {
  const fixture = useApiFixture();

  const orgsOf = async (query: string, account: string) =>
    (await fixture().pg.adminPool.query<{ org_id: string }>(query, [account])).rows
      .map((r) => r.org_id)
      .sort();
  /** Locks the parent account and checks it wrote a row for the parent and A, none for B. */
  const lockAccount = async () => {
    const f = fixture();
    const orgs = await orgsOf(
      "select org_id from lock_account($1::uuid, 'ops:on-call', 'abuse report, internal')",
      f.parentOrg,
    );
    expect(orgs).toEqual([f.parentOrg, f.A.org].sort());
  };
  const unlockAccount = async () => {
    const f = fixture();
    const orgs = await orgsOf(
      "select org_id from unlock_account($1::uuid, 'ops:on-call', 'cleared')",
      f.parentOrg,
    );
    expect(orgs).toEqual([f.parentOrg, f.A.org].sort());
  };
  const count = async (query: string, params: unknown[]) =>
    (await fixture().pg.adminPool.query<{ n: number }>(query, params)).rows[0]?.n;
  const actionsOf = (org: string) =>
    count("select count(*)::int as n from actions where org_id = $1", [org]);
  /** Opens a workflow on the side's own site (call it before a lock). */
  const workflowOf = async (side: "A" | "B", idem: string) => {
    const f = fixture();
    const w = await f.open(
      side === "A" ? f.keys.agentA : f.keys.agentB,
      side === "A" ? f.A.site : f.B.site,
      `workflow-${idem}`,
    );
    expect(w.status).toBe(201);
    return ((await json(w)) as { workflow_id: string }).workflow_id;
  };
  const propose = (side: "A" | "B", workflowId: string, idem: string) => {
    const f = fixture();
    const owner = side === "A" ? f.keys.agentA : f.keys.agentB;
    return f.post("/v1/actions", owner, f.proposalBody(workflowId), idem);
  };
  /** The refusal of a locked org: 403 with a lock code, and nothing of the operator's note. */
  const expectLockRefusal = async (response: Response) => {
    expect(response.status).toBe(403);
    const body = (await json(response)) as { code: string };
    expect(LOCK_CODES).toContain(body.code);
    expect(JSON.stringify(body)).not.toMatch(/abuse|ops:on-call|internal/);
  };
  const approve = async (side: "A" | "B") => {
    const f = fixture();
    const p = await f.prepare(side);
    const human = side === "A" ? f.keys.humanA : f.keys.humanB;
    expect((await f.decide(human, p.action_id, p.snapshot_hash)).status).toBe(201);
    return p.action_id;
  };

  it("a locked org proposes nothing; the other tenant still does", async () => {
    const f = fixture();
    const [wA, wB] = [await workflowOf("A", "1"), await workflowOf("B", "1")];
    await lockAccount();

    await expectLockRefusal(await propose("A", wA, "locked"));
    expect(await actionsOf(f.A.org)).toBe(0);

    expect((await propose("B", wB, "free")).status).toBe(201);
    expect(await actionsOf(f.B.org)).toBe(1);
  });

  it("work approved before the lock is not claimed while it holds; the other tenant's is", async () => {
    const f = fixture();
    const actionA = await approve("A");
    const actionB = await approve("B");
    await lockAccount();

    const claimed = await claimJobs(f.pg.app, at(1), 60, 10, ["dispatch"]);
    expect(claimed.map((j) => [j.orgId, j.actionId])).toEqual([[f.B.org, actionB]]);
    const jobA = await f.pg.adminPool.query<{ status: string; claims: number }>(
      "select status, claims from jobs where org_id = $1 and action_id = $2 and kind = 'dispatch'",
      [f.A.org, actionA],
    );
    expect(jobA.rows).toEqual([{ status: "queued", claims: 0 }]);
  });

  it("a user of the locked org cannot lift the lock through the kill switch route", async () => {
    const f = fixture();
    const [wA, wB] = [await workflowOf("A", "1"), await workflowOf("B", "1")];
    const adminA = await f.key(f.A.org, ["kill_switch:write"], { userId: f.A.user });
    const adminB = await f.key(f.B.org, ["kill_switch:write"], { userId: f.B.user });
    const off = { scope: "org", state: "off", reason: "we want to work" };
    await lockAccount();

    expect((await f.post("/v1/kill-switch", adminA, off)).ok).toBe(false);
    // B's own switch is B's alone and changes nothing for A.
    expect((await f.post("/v1/kill-switch", adminB, off)).ok).toBe(true);

    await expectLockRefusal(await propose("A", wA, "after-off"));
    expect(
      await count(
        "select count(*)::int as n from kill_switches where org_id = $1 and actor_kind = 'user'",
        [f.A.org],
      ),
    ).toBe(0);
    expect((await propose("B", wB, "free")).status).toBe(201);

    // Control: the same user's request is taken once the lock is lifted.
    await unlockAccount();
    expect((await f.post("/v1/kill-switch", adminA, { ...off, state: "on" })).status).toBe(201);
  });

  it("after the unlock, the org proposes again and its waiting job is claimed once", async () => {
    const f = fixture();
    const actionA = await approve("A");
    const wA = await workflowOf("A", "2");
    await lockAccount();
    await expectLockRefusal(await propose("A", wA, "locked"));
    expect(await claimJobs(f.pg.app, at(1), 60, 10, ["dispatch"])).toEqual([]);
    const actionB = await approve("B");

    await unlockAccount();
    const first = await claimJobs(f.pg.app, at(2), 60, 10, ["dispatch"]);
    expect(first.map((j) => [j.orgId, j.actionId, j.claims]).sort()).toEqual(
      [
        [f.A.org, actionA, 1],
        [f.B.org, actionB, 1],
      ].sort(),
    );
    expect((await propose("A", wA, "unlocked")).status).toBe(201);
  });
});
