// ADR-020 §2.1, api-spec §1.6: the mock refuses an agent's Idempotency-Key that starts with `user:`
// on every route that takes one, as the API does (apps/api/test/idempotency-user-prefix.test.ts).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MockLevyrail, mockKey } from "./mock/server.js";

const A = mockKey("agent", 1);
const B = mockKey("agent", 2);
const PROPOSAL = {
  type: "http.request",
  payload: { method: "POST", url: "https://api.example.com/v1/orders", summary: "user prefix" },
  estimate: { amount_micros: "250000", currency: "USD" },
  expires_at: new Date(Date.now() + 86_400_000).toISOString(),
};

let mock: MockLevyrail;
let url: string;
beforeAll(async () => {
  mock = new MockLevyrail({ decision: "ALLOW" });
  url = await mock.start();
});
afterAll(async () => {
  await mock.stop();
});

const post = async (key: string, path: string, idem: string, body: unknown) => {
  const res = await fetch(`${url}${path}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
      "Idempotency-Key": `"${idem}"`,
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
};

describe("mock: an agent's Idempotency-Key that starts with user: (ADR-020 §2.1)", () => {
  it("is 400 validation_failed on POST /v1/actions and writes nothing, for each agent", async () => {
    for (const key of [A, B])
      for (const idem of ["user:", "user:x", "user:0190a7c2-1111-7000-8000-000000000001:k"]) {
        const r = await post(key, "/v1/actions", idem, PROPOSAL);
        expect([r.status, r.body.code], idem).toEqual([400, "validation_failed"]);
      }
    const list = await fetch(`${url}/v1/actions`, { headers: { Authorization: `Bearer ${A}` } });
    expect(((await list.json()) as { data: unknown[] }).data).toEqual([]);
  });

  it("is 400 on the execution token and the result routes too; other keys pass", async () => {
    const ok = await post(A, "/v1/actions", "User:x", PROPOSAL);
    expect(ok.status).toBe(201);
    const id = ok.body.action_id as string;
    for (const path of [`/v1/actions/${id}/execution-token`, `/v1/actions/${id}/result`]) {
      const r = await post(A, path, "user:t", {});
      expect([r.status, r.body.code], path).toEqual([400, "validation_failed"]);
    }
    const tok = await post(A, `/v1/actions/${id}/execution-token`, "xuser:t", {});
    expect(tok.status).toBe(201);
  });
});
