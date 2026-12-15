// @vitest-environment node
import { describe, expect, it } from "vitest";
import { createFakeApi, type FakeOrg } from "../src/fake-api.js";
import type { ActionStatus } from "../src/levyrail-api.js";
import { ACTION_A1, ACTION_A2, ACTION_B1, HASH_A, HASH_B, ORG_A, ORG_B } from "./fixtures.js";
import { SITE_A, USER_A, USER_B, action, twoOrgs } from "./fixtures.js";

const UNKNOWN = "00000000-0000-4000-8000-00000000dead";
const approve = (hash: string) => ({ decision: "approve" as const, snapshot_hash: hash });
const reject = (hash: string) => ({ decision: "reject" as const, snapshot_hash: hash });
const is = (status: number, code: string) => ({ problem: { status, code } });

function asA(orgs: FakeOrg[] = twoOrgs(), now?: () => Date) {
  const api = createFakeApi(orgs, now ? { now } : {});
  api.signInAs(ORG_A);
  return api;
}
/** Org A with one more action in the given state. */
function withAction(
  id: string,
  authorization: ActionStatus["status"]["authorization"],
  execution: ActionStatus["status"]["execution"],
): FakeOrg[] {
  const orgs = twoOrgs();
  const extra = action(id, SITE_A, HASH_A, authorization);
  extra.status.status.execution = execution;
  orgs[0]?.actions.push(extra);
  return orgs;
}
const X = "00000000-0000-4000-8000-000000000a09";

describe("fake API: tenants", () => {
  it("signed out is 401; each org sees only its own actions and its own user", async () => {
    const api = createFakeApi(twoOrgs());
    await expect(api.listActions()).rejects.toMatchObject(is(401, "unauthorized"));
    api.signInAs(ORG_A);
    expect((await api.listActions()).data.map((a) => a.action_id)).toEqual([ACTION_A1, ACTION_A2]);
    expect((await api.getSession()).user.id).toBe(USER_A);
    api.signInAs(ORG_B);
    expect((await api.listActions()).data.map((a) => a.action_id)).toEqual([ACTION_B1]);
    expect((await api.getSession()).user.id).toBe(USER_B);
    await api.deleteSession();
    await expect(api.getSession()).rejects.toMatchObject(is(401, "unauthorized"));
  });

  it("another org's action answers the same generic 404 as an unknown id, on every route", async () => {
    const api = asA();
    for (const id of [ACTION_B1, UNKNOWN]) {
      await expect(api.getAction(id)).rejects.toMatchObject(is(404, "not_found"));
      await expect(api.getActionReceipt(id)).rejects.toMatchObject(is(404, "not_found"));
      await expect(api.cancelAction(id)).rejects.toMatchObject(is(404, "not_found"));
      await expect(api.decideApproval(id, approve(HASH_B))).rejects.toMatchObject(
        is(404, "not_found"),
      );
    }
    // The 404 above is the tenant check: the owner reads the same action and its receipt.
    api.signInAs(ORG_B);
    expect((await api.getAction(ACTION_B1)).status.authorization).toBe("PENDING");
    expect((await api.getActionReceipt(ACTION_B1)).snapshot.hash).toBe(HASH_B);
    await expect(api.getActionReceipt(ACTION_A1)).rejects.toMatchObject(is(404, "not_found"));
  });

  it("does not change the fixtures it was given", async () => {
    const orgs = twoOrgs();
    await asA(orgs).decideApproval(ACTION_A1, approve(HASH_A));
    expect(orgs[0]?.actions[0]?.status.status.authorization).toBe("PENDING");
    expect((await asA(orgs).getAction(ACTION_A1)).status.authorization).toBe("PENDING");
  });
});

describe("fake API: a decision follows the server's order of checks", () => {
  it("wrong hash on a pending action: snapshot_mismatch, nothing written", async () => {
    const api = asA();
    await expect(api.decideApproval(ACTION_A1, approve(HASH_B))).rejects.toMatchObject(
      is(409, "snapshot_mismatch"),
    );
    expect((await api.getAction(ACTION_A1)).status.authorization).toBe("PENDING");
    expect((await api.getActionReceipt(ACTION_A1)).authorization.approval).toBeNull();
  });

  it("approve queues the execution and records the approver on the receipt", async () => {
    const api = asA();
    const done = await api.decideApproval(ACTION_A1, approve(HASH_A));
    expect(done.approver).toEqual({ user_id: USER_A, display_name: "Anna" });
    const { status, closed_at } = await api.getAction(ACTION_A1);
    expect([status.authorization, status.execution, closed_at]).toEqual([
      "AUTHORIZED",
      "QUEUED",
      null,
    ]);
    expect((await api.getActionReceipt(ACTION_A1)).authorization.approval).toEqual(done);
  });

  it("reject closes the action", async () => {
    const api = asA();
    await api.decideApproval(ACTION_A1, reject(HASH_A));
    const { status, closed_at } = await api.getAction(ACTION_A1);
    expect([status.authorization, status.execution]).toEqual(["REJECTED", "NOT_STARTED"]);
    expect(closed_at).toBe("2026-12-01T00:00:00.000Z");
  });

  it("the same decision again is a replay of the stored answer, even after a cancel", async () => {
    const api = asA();
    const first = await api.decideApproval(ACTION_A1, approve(HASH_A));
    await api.cancelAction(ACTION_A1);
    expect(await api.decideApproval(ACTION_A1, approve(HASH_A))).toEqual(first);
    expect((await api.getAction(ACTION_A1)).status.authorization).toBe("CANCELLED");
  });

  it("once decided, another decision or another hash is not_pending (never snapshot_mismatch)", async () => {
    const api = asA();
    await api.decideApproval(ACTION_A1, approve(HASH_A));
    for (const body of [approve(HASH_B), reject(HASH_A)])
      await expect(api.decideApproval(ACTION_A1, body)).rejects.toMatchObject(
        is(409, "not_pending"),
      );
  });

  it("an action authorized by policy (no approval record) cannot be approved by a person", async () => {
    const api = asA();
    await expect(api.decideApproval(ACTION_A2, approve(HASH_A))).rejects.toMatchObject(
      is(409, "not_pending"),
    );
  });

  it("an expired offer is action_expired before the hash is looked at, and EXPIRED is stored", async () => {
    const api = asA(twoOrgs(), () => new Date("2026-12-24T00:00:00Z"));
    await expect(api.decideApproval(ACTION_A1, approve(HASH_B))).rejects.toMatchObject(
      is(409, "action_expired"),
    );
    const { status, closed_at } = await api.getAction(ACTION_A1);
    expect([status.authorization, closed_at]).toEqual(["EXPIRED", "2026-12-24T00:00:00.000Z"]);
    await expect(api.decideApproval(ACTION_A1, approve(HASH_A))).rejects.toMatchObject(
      is(409, "not_pending"),
    );
  });
});

describe("fake API: cancel and invalidation only before dispatch", () => {
  it("cancel takes a queued action back to NOT_STARTED, closes it, and repeats with the same answer", async () => {
    const api = asA();
    const first = await api.cancelAction(ACTION_A2);
    const { status, closed_at } = await api.getAction(ACTION_A2);
    expect([status.authorization, status.execution]).toEqual(["CANCELLED", "NOT_STARTED"]);
    expect(closed_at).toBe(first.cancelled_at);
    expect(await api.cancelAction(ACTION_A2)).toEqual(first);
  });

  it.each(["DISPATCHING", "SUCCEEDED", "FAILED", "UNKNOWN"] as const)(
    "an action whose execution is %s can be neither cancelled nor invalidated",
    async (execution) => {
      const api = asA(withAction(X, "AUTHORIZED", execution));
      await expect(api.cancelAction(X)).rejects.toMatchObject(is(409, "too_late"));
      expect(api.invalidate(X)).toBe(false);
      expect((await api.getAction(X)).status).toMatchObject({
        authorization: "AUTHORIZED",
        execution,
      });
    },
  );

  it("a changed snapshot is INVALIDATED: no decision, no cancel; an unknown id is a test error", async () => {
    const api = asA();
    expect(api.invalidate(ACTION_A1)).toBe(true);
    const { status, closed_at } = await api.getAction(ACTION_A1);
    expect([status.authorization, closed_at === null]).toEqual(["INVALIDATED", false]);
    await expect(api.decideApproval(ACTION_A1, approve(HASH_A))).rejects.toMatchObject(
      is(409, "not_pending"),
    );
    await expect(api.cancelAction(ACTION_A1)).rejects.toMatchObject(is(409, "too_late"));
    expect(() => api.invalidate(UNKNOWN)).toThrow("fake: no action");
  });
});

describe("fake API: list (api-spec §1.9, §4.8)", () => {
  it("filters by status and pages with a cursor", async () => {
    const api = asA();
    const pending = await api.listActions({ authorization_status: "PENDING" });
    expect(pending.data.map((a) => a.action_id)).toEqual([ACTION_A1]);
    expect((await api.listActions({ limit: 1 })).next_cursor).toBe("1");
    expect(await api.listActions({ limit: 1, cursor: "1" })).toMatchObject({
      data: [{ action_id: ACTION_A2 }],
      next_cursor: null,
    });
  });

  it.each([
    { limit: 0 },
    { limit: 101 },
    { limit: 2.5 },
    { cursor: "-1" },
    { cursor: "abc" },
    { authorization_status: "pending" },
    { execution_status: "DONE" },
  ])("refuses %j with 400 validation_failed", async (query) => {
    await expect(asA().listActions(query)).rejects.toMatchObject(is(400, "validation_failed"));
  });
});

describe("fake API: delegated actions (ADR-007 §2.2)", () => {
  function withDelegated() {
    const orgs = twoOrgs();
    const extra = action(X, SITE_A, HASH_A);
    Object.assign(extra.status, { execution_mode: "delegated", evidence_level: null });
    orgs[0]?.actions.push(extra);
    return asA(orgs);
  }

  it("an approval authorizes a delegated action without queueing anything", async () => {
    const api = withDelegated();
    await api.decideApproval(X, approve(HASH_A));
    expect((await api.getAction(X)).status).toMatchObject({
      authorization: "AUTHORIZED",
      execution: "NOT_STARTED",
    });
    await api.decideApproval(ACTION_A1, approve(HASH_A));
    expect((await api.getAction(ACTION_A1)).status.execution).toBe("QUEUED"); // managed
  });

  it("the list filters by execution mode; an action without the field is managed", async () => {
    const api = withDelegated();
    const ids = async (mode: string) =>
      (await api.listActions({ execution_mode: mode })).data.map((a) => a.action_id);
    expect(await ids("delegated")).toEqual([X]);
    expect(await ids("managed")).toEqual([ACTION_A1, ACTION_A2]);
    await expect(api.listActions({ execution_mode: "Delegated" })).rejects.toMatchObject(
      is(400, "validation_failed"),
    );
  });
});
