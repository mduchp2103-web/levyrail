// @vitest-environment node
import { expect, it } from "vitest";
import { createFakeClient } from "../src/dev/fake-client.js";
import { createLevyrailApi } from "../src/levyrail-api.js";
import { createAccountApi } from "../src/planned-account.js";
import { createPlannedApi } from "../src/planned.js";

it("the development client answers every path the real clients ask for", async () => {
  const client = createFakeClient();
  const planned = createPlannedApi(client);
  const api = createLevyrailApi(client);
  const account = createAccountApi(client);
  expect((await planned.getSession()).org.name).toContain("fake data");
  const pending = await planned.listActions({ authorization_status: "PENDING", limit: 25 });
  const first = pending.data[0];
  if (first === undefined) throw new Error("no sample action");
  expect((await api.getActionReceipt(first.action_id)).snapshot.hash).toBe(first.snapshot_hash);
  await api.decideApproval(first.action_id, {
    decision: "approve",
    snapshot_hash: first.snapshot_hash,
  });
  expect((await api.getAction(first.action_id)).status.authorization).toBe("AUTHORIZED");
  const key = await account.createApiKey({ kind: "agent", agent_name: "sample-agent" });
  expect((await account.revokeApiKey(key.id)).revoked_at).not.toBeNull();
  expect((await account.getUsage()).actions.limit).toBe(100);
  await account.setKillSwitch({ scope: "org", state: "on", reason: "test" });
  expect((await account.getKillSwitch()).org.state).toBe("on");
  await expect(client.request("GET", "/v1/unknown")).rejects.toMatchObject({
    problem: { status: 404 },
  });
  await planned.deleteSession();
  await expect(planned.getSession()).rejects.toMatchObject({ problem: { status: 401 } });
});
