// @vitest-environment node
import { describe, expect, it } from "vitest";
import { createFakeApi } from "../src/fake-api.js";
import {
  ACTION_A1,
  ACTION_A2,
  ACTION_B1,
  HASH_A,
  HASH_B,
  ORG_A,
  ORG_B,
  twoOrgs,
} from "./fixtures.js";

const UNKNOWN = "00000000-0000-4000-8000-00000000dead";

describe("fake API: answers like the server where the dashboard depends on it", () => {
  it("signed out is 401; each org sees only its own actions", async () => {
    const api = createFakeApi(twoOrgs());
    await expect(api.listActions()).rejects.toMatchObject({ problem: { status: 401 } });
    api.signInAs(ORG_A);
    expect((await api.listActions()).data.map((a) => a.action_id)).toEqual([ACTION_A1, ACTION_A2]);
    expect((await api.getSession()).org.name).toBe("Client A");
    api.signInAs(ORG_B);
    expect((await api.listActions()).data.map((a) => a.action_id)).toEqual([ACTION_B1]);
    await api.deleteSession();
    await expect(api.getSession()).rejects.toMatchObject({ problem: { code: "unauthorized" } });
  });

  it("another org's action answers the same generic 404 as an unknown id, on every route", async () => {
    const api = createFakeApi(twoOrgs());
    api.signInAs(ORG_A);
    const notFound = { problem: { status: 404, code: "not_found" } };
    for (const id of [ACTION_B1, UNKNOWN]) {
      await expect(api.getAction(id)).rejects.toMatchObject(notFound);
      await expect(api.getActionReceipt(id)).rejects.toMatchObject(notFound);
      await expect(api.cancelAction(id)).rejects.toMatchObject(notFound);
      await expect(
        api.decideApproval(id, { decision: "approve", snapshot_hash: HASH_B }),
      ).rejects.toMatchObject(notFound);
    }
    api.signInAs(ORG_B);
    expect((await api.getAction(ACTION_B1)).status.authorization).toBe("PENDING");
  });

  it("a decision is bound to the snapshot hash and to a pending action", async () => {
    const api = createFakeApi(twoOrgs());
    api.signInAs(ORG_A);
    await expect(
      api.decideApproval(ACTION_A1, { decision: "approve", snapshot_hash: HASH_B }),
    ).rejects.toMatchObject({ problem: { status: 409, code: "snapshot_mismatch" } });
    expect((await api.getAction(ACTION_A1)).status.authorization).toBe("PENDING");
    const done = await api.decideApproval(ACTION_A1, {
      decision: "approve",
      snapshot_hash: HASH_A,
    });
    expect(done).toMatchObject({ decision: "approve", snapshot_hash: HASH_A });
    expect((await api.getAction(ACTION_A1)).status.authorization).toBe("AUTHORIZED");
    await expect(
      api.decideApproval(ACTION_A1, { decision: "reject", snapshot_hash: HASH_A }),
    ).rejects.toMatchObject({ problem: { code: "not_pending" } });
  });

  it("a snapshot changed on the server is INVALIDATED and can no longer be approved", async () => {
    const api = createFakeApi(twoOrgs());
    api.signInAs(ORG_A);
    api.invalidate(ACTION_A1);
    expect((await api.getAction(ACTION_A1)).status.authorization).toBe("INVALIDATED");
    await expect(
      api.decideApproval(ACTION_A1, { decision: "approve", snapshot_hash: HASH_A }),
    ).rejects.toMatchObject({ problem: { code: "not_pending" } });
    await expect(api.cancelAction(ACTION_A1)).rejects.toMatchObject({
      problem: { code: "too_late" },
    });
  });

  it("lists filter by status and page with a cursor", async () => {
    const api = createFakeApi(twoOrgs());
    api.signInAs(ORG_A);
    const pending = await api.listActions({ authorization_status: "PENDING" });
    expect(pending.data.map((a) => a.action_id)).toEqual([ACTION_A1]);
    const first = await api.listActions({ limit: 1 });
    expect(first.next_cursor).toBe("1");
    const second = await api.listActions({ limit: 1, cursor: "1" });
    expect(second).toMatchObject({ data: [{ action_id: ACTION_A2 }], next_cursor: null });
    expect((await api.cancelAction(ACTION_A2)).authorization_status).toBe("CANCELLED");
  });
});
