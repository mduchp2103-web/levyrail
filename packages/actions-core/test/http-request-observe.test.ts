// docs/lev-013/spec.md §5c item 7: `observe_result` of `http.request` — the read of `http_check`
// through the port the worker supplies; this package has no network code.
import { describe, expect, it } from "vitest";
import type { Json } from "@levyrail/contracts";
import {
  type AdapterContext,
  HTTP_CHECK_PORT,
  type HttpCheckPort,
  actionSnapshot,
  canonicalPayload,
  effectiveCapabilities,
  httpRequestAdapter as adapter,
} from "../src/index.js";

const plain = {
  method: "POST",
  url: "https://shop.example.com/v1/orders",
  summary: "Create order",
};
const check = {
  check: "http_check",
  url: "https://shop.example.com/orders/1234",
  expect: { status: 200, body_contains: "Order 1234" },
};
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
const ctx = (payload: unknown, ports: AdapterContext["ports"]): AdapterContext => ({
  org_id: "org-a",
  action_id: "action-1",
  snapshot: snap(payload),
  credential_ref: null,
  ports,
});
const observe = (payload: unknown, ports: AdapterContext["ports"]) => {
  if (adapter.observe_result === undefined) throw new Error("no observe_result");
  return adapter.observe_result(ctx(payload, ports));
};
const evidence = (error: string | null): Json => ({
  url: check.url,
  http_status: error === null ? 200 : null,
  error,
});

describe("http.request: observe_result", () => {
  it("runs the approved check through the port, with the parameters of the plan only", async () => {
    const asked: Json[] = [];
    const port: HttpCheckPort = (params) => {
      asked.push(params);
      return Promise.resolve({ result: "pass", evidence: evidence(null) });
    };
    const seen = await observe({ ...plain, verification: check }, { [HTTP_CHECK_PORT]: port });
    expect(seen).toEqual({ kind: "present", evidence: evidence(null) });
    expect(asked).toEqual([check]);
  });

  it("only a passing read is `present`; a mismatch proves nothing; an error is inconclusive", async () => {
    const cases: [HttpCheckPort, unknown][] = [
      // A proven mismatch, and a 2xx status other than the expected one: nothing was seen.
      [
        () => Promise.resolve({ result: "fail", evidence: evidence(null) }),
        { kind: "not_seen", evidence: evidence(null) },
      ],
      [
        () => Promise.resolve({ result: "unknown", evidence: evidence(null) }),
        { kind: "not_seen", evidence: evidence(null) },
      ],
      // An error of the read keeps its closed code.
      [
        () => Promise.resolve({ result: "unknown", evidence: evidence("timeout") }),
        { kind: "inconclusive", code: "timeout" },
      ],
      [
        () => Promise.resolve({ result: "fail", evidence: evidence("too_large") }),
        { kind: "inconclusive", code: "too_large" },
      ],
      // A port that answers something else is never `present`.
      [() => Promise.resolve(null as never), { kind: "inconclusive", code: "invalid_read" }],
      [
        () => Promise.resolve({ result: "pass", evidence: "ok" }),
        { kind: "inconclusive", code: "invalid_read" },
      ],
      [
        () => Promise.resolve({ result: "seen" as never, evidence: evidence(null) }),
        { kind: "inconclusive", code: "invalid_read" },
      ],
    ];
    for (const [port, expected] of cases)
      expect(await observe({ ...plain, verification: check }, { [HTTP_CHECK_PORT]: port })).toEqual(
        expected,
      );
  });

  it("no plan or no port: inconclusive, and the port is not called without a plan", async () => {
    let calls = 0;
    const port: HttpCheckPort = () => {
      calls += 1;
      return Promise.resolve({ result: "pass", evidence: evidence(null) });
    };
    expect(await observe(plain, { [HTTP_CHECK_PORT]: port })).toEqual({
      kind: "inconclusive",
      code: "no_plan",
    });
    expect(calls).toBe(0);
    expect(await observe({ ...plain, verification: check }, {})).toEqual({
      kind: "inconclusive",
      code: "no_port",
    });
    expect(await observe({ ...plain, verification: check }, { [HTTP_CHECK_PORT]: "x" })).toEqual({
      kind: "inconclusive",
      code: "no_port",
    });
  });

  it("the receipt shows observe only for a snapshot with a plan", () => {
    expect(effectiveCapabilities(adapter, snap(plain)).observe).toBe(false);
    expect(effectiveCapabilities(adapter, snap({ ...plain, verification: check })).observe).toBe(
      true,
    );
  });
});
