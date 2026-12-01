// @vitest-environment node
import { readFileSync } from "node:fs";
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
  // A route the fake does not have is not mistaken for the API's 404.
  await expect(client.request("GET", "/v1/unknown")).rejects.toMatchObject({
    problem: { status: 501, code: "fake_not_implemented" },
  });
  // The query is parsed once: an encoded "&" stays inside its value (here an invalid cursor).
  await expect(client.request("GET", "/v1/actions?cursor=a%26limit%3D1")).rejects.toMatchObject({
    problem: { code: "validation_failed" },
  });
  await expect(planned.listActions({ limit: 1, cursor: "1" })).resolves.toMatchObject({
    data: [{ action_id: "00000000-0000-4000-8000-000000000a02" }],
  });
  await expect(client.request("GET", "/v1/actions/%E0%A4%A")).rejects.toBeInstanceOf(URIError);
  const queued = pending.data.length;
  expect(queued).toBe(1);
  expect(
    (await api.cancelAction("00000000-0000-4000-8000-000000000a02")).authorization_status,
  ).toBe("CANCELLED");
  await planned.deleteSession();
  await expect(planned.getSession()).rejects.toMatchObject({ problem: { status: 401 } });
});

it("the entry point passes the fake client and the notice together, or neither", () => {
  const main = readFileSync(new URL("../src/main.tsx", import.meta.url), "utf8");
  expect(main).toContain("return { client: createFakeClient(), notice: FAKE_NOTICE };");
  expect(main).toContain("<Root {...(fake ?? {})} />");
  expect(main).toContain('import.meta.env.VITE_LEVYRAIL_FAKE_API !== "1"');
});
