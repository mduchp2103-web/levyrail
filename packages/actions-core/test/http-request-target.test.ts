// F12-1 (ADR-006): the rule of `httpCheckRefusal` and the inconclusive observation.
import { describe, expect, it } from "vitest";
import {
  type AdapterContext,
  HTTP_CHECK_PORT,
  type HttpCheckPort,
  actionSnapshot,
  canonicalPayload,
  httpCheckRefusal,
  httpRequestAdapter as adapter,
} from "../src/index.js";

const plain = {
  method: "POST",
  url: "https://shop.example.com/v1/orders",
  summary: "Create order",
};
const check = (url: string, expect: Record<string, unknown>) => ({
  ...plain,
  verification: { check: "http_check", url, expect },
});
const snap = (payload: unknown) =>
  actionSnapshot({
    action_type: "http.request",
    execution_mode: "delegated",
    org_id: "org-a",
    agent_id: "agent-a",
    ...adapter.prepare(canonicalPayload(payload)),
    estimate: { state: "known", amount_micros: "1", currency: "USD", basis: "customer_estimate" },
    expires_at: "2026-12-10T10:00:00.000Z",
  }).snapshot;

const ON = "https://shop.example.com/orders/1234";
const content = { status: 200, body_contains: "Order 1234" };

describe("F12-1: httpCheckRefusal", () => {
  it("the same host with a content check is allowed", () => {
    expect(httpCheckRefusal(snap(check(ON, content)))).toBeNull();
    expect(
      httpCheckRefusal(snap(check(ON, { status: 200, body_sha256: "a".repeat(64) }))),
    ).toBeNull();
    // The host name is the target's: its owner owns every port of it.
    expect(httpCheckRefusal(snap(check("https://shop.example.com:8443/o/1", content)))).toBeNull();
  });

  it.each([
    ["another host", "https://status.example.org/ok"],
    ["a subdomain of the target", "https://www.shop.example.com/orders/1234"],
    ["the parent of the target", "https://example.com/orders/1234"],
  ])("%s is off the target", (_what, url) => {
    expect(httpCheckRefusal(snap(check(url, content)))).toBe("check_off_target");
  });

  it("a check of the status alone compares nothing of the action", () => {
    expect(httpCheckRefusal(snap(check(ON, { status: 200 })))).toBe("check_status_only");
  });

  it("an action with no check has nothing to refuse", () => {
    expect(httpCheckRefusal(snap(plain))).toBeNull();
  });

  it("the proposal is accepted unchanged", () => {
    const s = snap(check("https://status.example.org/ok", { status: 200 }));
    expect(s.payload.verification).toEqual({
      check: "http_check",
      url: "https://status.example.org/ok",
      expect: { status: 200 },
    });
  });

  it("a refused check observes inconclusive, without a read", async () => {
    if (adapter.observe_result === undefined) throw new Error("no observe_result");
    for (const [payload, code] of [
      [check("https://status.example.org/ok", content), "check_off_target"],
      [check(ON, { status: 200 }), "check_status_only"],
    ] as const) {
      let asked = 0;
      const port: HttpCheckPort = () => {
        asked++;
        return Promise.resolve({ result: "pass", evidence: { error: null } });
      };
      const ctx: AdapterContext = {
        org_id: "org-a",
        action_id: "action-1",
        snapshot: snap(payload),
        credential_ref: null,
        ports: { [HTTP_CHECK_PORT]: port },
      };
      expect(await adapter.observe_result(ctx)).toEqual({ kind: "inconclusive", code });
      expect(asked).toBe(0);
    }
  });
});
