// @vitest-environment node
import { readFileSync } from "node:fs";
import openapiTS, { astToString } from "openapi-typescript";
import { describe, expect, it } from "vitest";
import type { ApiClient } from "../src/api.js";
import { createLevyrailApi, fillPath } from "../src/levyrail-api.js";
import { createPlannedApi } from "../src/planned.js";

const ACTION_A1 = "00000000-0000-4000-8000-000000000a01";
const HASH_A = "a".repeat(64);

type Call = [method: string, path: string, body: unknown];
function recorder(): { client: ApiClient; calls: Call[] } {
  const calls: Call[] = [];
  const client: ApiClient = {
    resetScope: () => undefined,
    request: <T>(method: string, path: string, body?: unknown) => {
      calls.push([method, path, body]);
      return Promise.resolve({} as T);
    },
  };
  return { client, calls };
}

describe("client generated from OpenAPI (ADR-002)", () => {
  it("src/generated/openapi.ts is what `pnpm generate` writes from apps/api/openapi.json", async () => {
    const ast = await openapiTS(new URL("../../api/openapi.json", import.meta.url));
    const checkedIn = readFileSync(new URL("../src/generated/openapi.ts", import.meta.url), "utf8");
    expect(checkedIn).toContain(astToString(ast));
  });

  it("calls the path and method of each operation of the OpenAPI document", async () => {
    const { client, calls } = recorder();
    const api = createLevyrailApi(client);
    await api.getAction(ACTION_A1);
    await api.getActionReceipt(ACTION_A1);
    await api.decideApproval(ACTION_A1, { decision: "approve", snapshot_hash: HASH_A });
    await api.cancelAction(ACTION_A1);
    await api.cancelAction(ACTION_A1, "duplicate");
    expect(calls).toEqual([
      ["GET", `/v1/actions/${ACTION_A1}`, undefined],
      ["GET", `/v1/actions/${ACTION_A1}/receipt`, undefined],
      [
        "POST",
        `/v1/approvals/${ACTION_A1}/decision`,
        { decision: "approve", snapshot_hash: HASH_A },
      ],
      ["POST", `/v1/actions/${ACTION_A1}/cancel`, undefined],
      ["POST", `/v1/actions/${ACTION_A1}/cancel`, { reason: "duplicate" }],
    ]);
  });

  it("keeps an id inside its own path segment and refuses an empty one", async () => {
    const { client, calls } = recorder();
    await createLevyrailApi(client).getAction("../session?x=1#y");
    expect(calls[0]?.[1]).toBe("/v1/actions/..%2Fsession%3Fx%3D1%23y");
    expect(() => fillPath("/v1/actions/{id}", { id: "" })).toThrow("missing path parameter id");
    expect(() => fillPath("/v1/actions/{id}", {})).toThrow("missing path parameter id");
  });

  it("planned operations use the paths of api-spec-v1 and never send a tenant id", async () => {
    const { client, calls } = recorder();
    const planned = createPlannedApi(client);
    await planned.getSession();
    await planned.deleteSession();
    await planned.listActions();
    await planned.listActions({ authorization_status: "PENDING", limit: 10, cursor: "a&b" });
    expect(calls).toEqual([
      ["GET", "/v1/session", undefined],
      ["DELETE", "/v1/session", undefined],
      ["GET", "/v1/actions", undefined],
      ["GET", "/v1/actions?authorization_status=PENDING&limit=10&cursor=a%26b", undefined],
    ]);
    expect(calls.some(([, path]) => /org|client_id|site_id/.test(path))).toBe(false);
  });
});
