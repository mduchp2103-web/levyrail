// ADR-020 §3.6: the action object always carries `undoes`, `undo` and `undone_by`, as null when
// there is none. The API fills them on every read since ADR-020 §6 item 2 merged (#1821), so the
// contract requires them, and the mock sends them as the API does.
import { describe, expect, it } from "vitest";
import * as api from "../../packages/contracts/src/api/index.js";
import { MockLevyrail, mockKey } from "./mock/server.js";

const ID = "01900000-0000-7000-8000-000000000001";
const base = {
  action_id: ID,
  type: "http.request",
  execution_mode: "delegated",
  sandbox: false,
  workflow_id: null,
  site_id: null,
  post_id: null,
  status: { authorization: "AUTHORIZED", execution: "DISPATCHING", verification: "NOT_CHECKED" },
  evidence_level: null,
  snapshot_hash: "c".repeat(64),
  expires_at: "2026-12-19T10:00:00.000Z",
  closed_at: null,
  undoes: null,
  undo: null,
  undone_by: null,
};
const without = (k: string) => Object.fromEntries(Object.entries(base).filter(([f]) => f !== k));

describe("the action's undo fields are required (ADR-020 §3.6)", () => {
  it("accepts the three as null", () => {
    expect(api.ActionStatusV1.safeParse(base).error?.issues).toBeUndefined();
  });

  it("refuses an action that leaves any of them out", () => {
    for (const k of ["undoes", "undo", "undone_by"])
      expect(api.ActionStatusV1.safeParse(without(k)).success, k).toBe(false);
  });

  it("the mock sends all three, as null, on the single read and in the list", async () => {
    const key = mockKey("agent", 1);
    const mock = new MockLevyrail({ decision: "ALLOW" });
    const url = await mock.start();
    try {
      const auth = { Authorization: `Bearer ${key}`, "Content-Type": "application/json" };
      const proposed = (await (
        await fetch(`${url}/v1/actions`, {
          method: "POST",
          headers: { ...auth, "Idempotency-Key": '"undo-fields-1"' },
          body: JSON.stringify({
            type: "http.request",
            payload: { method: "POST", url: "https://api.example.com/v1/orders", summary: "x" },
            estimate: { amount_micros: "0", currency: "USD" },
            expires_at: new Date(Date.now() + 86_400_000).toISOString(),
          }),
        })
      ).json()) as { action_id: string };
      const one = (await (
        await fetch(`${url}/v1/actions/${proposed.action_id}`, { headers: auth })
      ).json()) as Record<string, unknown>;
      const page = (await (await fetch(`${url}/v1/actions`, { headers: auth })).json()) as {
        data: Record<string, unknown>[];
      };
      for (const a of [one, ...page.data]) {
        expect([a.undoes, a.undo, a.undone_by]).toEqual([null, null, null]);
        expect(api.ActionStatusV1.safeParse(a).success).toBe(true);
      }
      expect(page.data.length).toBeGreaterThan(0);
    } finally {
      await mock.stop();
    }
  });
});
