// ADR-006 §7 (amendment A1, F12-1): the plan of an `http.request` holds its declared `http_check`
// only when that check can verify (the action's own host name, and named content). An action
// proposed after A1 with an ineligible check plans nothing; one proposed before keeps its stored
// plan (§7.2 item 6), so both shapes parse.
import { ActionReceiptV1 } from "../../packages/contracts/src/api/index.js";
import { describe, expect, it } from "vitest";

const ACTION = "01900000-0000-7000-8000-0000000000aa";
const ID = "01900000-0000-7000-8000-000000000001";
const ID2 = "01900000-0000-7000-8000-000000000002";
const T = "2026-12-10T10:00:00Z";
const T2 = "2026-12-10T10:10:00Z";
const H1 = "a".repeat(64);
const H2 = "b".repeat(64);

const actionCost = {
  currency: "USD",
  lines: [
    {
      kind: "action",
      operation_id: ID,
      cost_status: "METERED",
      amount: { state: "known", amount_micros: "8341", basis: "customer_reported" },
      estimated: { state: "known", amount_micros: "250000", basis: "customer_estimate" },
      reserved: { state: "not_applicable", note: "settled" },
      metered: { state: "known", amount_micros: "8341", basis: "customer_reported" },
      reconciled: { state: "not_applicable", note: "no_billing_source" },
    },
  ],
  total: { state: "known", amount_micros: "8341" },
};

const event = (seq: number, axis: string, from: string, to: string, kind = "system") => ({
  seq,
  axis,
  from,
  to,
  actor: { kind, id: kind === "user" ? ID : null },
  source: "policy",
  reason: null,
  occurred_at: T,
});
const approval = {
  decision: "approve",
  snapshot_hash: H1,
  approver: { user_id: ID, display_name: "Ada" },
  decided_at: T,
};

/** The stored snapshot of a generic action, as approved (ADR-006 §2.8), around this payload. */
const snapshotOf = (payload: object) => ({
  schema: "levyrail.action.v1",
  hash: H1,
  content: {
    schema: "levyrail.action.v1",
    action_type: "http.request",
    execution_mode: "delegated",
    org_id: ID,
    client_id: ID,
    agent_id: ID2,
    payload_schema: "levyrail.http_request.v1",
    payload,
    target: { host: "api.example.com", url: "https://api.example.com/v1/orders" },
    estimate: { amount_micros: "250000", currency: "USD", basis: "customer_estimate" },
    expires_at: T2,
  },
});
const request = {
  method: "POST",
  url: "https://api.example.com/v1/orders",
  summary: "Create order",
};
/** A delegated action: the customer proposed, a person approved, the customer reported. */
const delegated = {
  schema: "levyrail.receipt.v1",
  receipt_id: `rcpt_${ACTION}`,
  action_id: ACTION,
  workflow_id: null,
  type: "http.request",
  execution_mode: "delegated",
  sandbox: false,
  evidence_level: "self_reported",
  target: { kind: "generic", host: "api.example.com", url: "https://api.example.com/v1/orders" },
  snapshot: snapshotOf(request),
  policy: {
    version: 3,
    decision: "REQUIRE_APPROVAL",
    matched_rules: ["ask-for-orders"],
    document_hash: H2,
  },
  authorization: { status: "AUTHORIZED", expires_at: T2, approval },
  execution: {
    status: "SUCCEEDED",
    closed_at: T,
    reconciliation_pending: false,
    manual_check_required: false,
    attempts: [],
    report: { outcome: "succeeded", late: false, external_action_id: "ord_1234", reported_at: T },
    token: { issued_at: T, expires_at: T2, state: "redeemed" },
  },
  verification: { status: "NOT_CHECKED", planned_checks: [], results: [] },
  cost: actionCost,
  events: [
    { ...event(1, "authorization", "PENDING", "AUTHORIZED", "user"), source: "approval" },
    { ...event(2, "execution", "NOT_STARTED", "DISPATCHING"), source: "token" },
    { ...event(3, "execution", "DISPATCHING", "SUCCEEDED"), source: "report" },
  ],
};

/** A delegated `http.request` on api.example.com that declares this check, with this stored plan. */
const withCheck = (url: string, expect: object, planned_checks: string[]) => ({
  ...delegated,
  snapshot: snapshotOf({ ...request, verification: { check: "http_check", url, expect } }),
  verification: { status: "NOT_CHECKED", planned_checks, results: [] },
});
const parses = (v: unknown) => ActionReceiptV1.safeParse(v).success;
const CONTENT = { status: 200, body_contains: "Order 1234" };

describe("the plan of an http.request whose check cannot verify (ADR-006 §7.2)", () => {
  it("a check on another host plans nothing, or keeps an older stored plan", () => {
    const url = "https://shop.example.com/orders/1234";
    expect(parses(withCheck(url, CONTENT, []))).toBe(true);
    expect(parses(withCheck(url, CONTENT, ["http_check"]))).toBe(true);
  });
  it("a status-only check on the action's own host plans nothing, or keeps an older stored plan", () => {
    const url = "https://api.example.com/orders/1234";
    expect(parses(withCheck(url, { status: 200 }, []))).toBe(true);
    expect(parses(withCheck(url, { status: 200 }, ["http_check"]))).toBe(true);
  });
  it("a subdomain or a parent domain of the target is another host", () => {
    for (const url of ["https://www.api.example.com/o/1", "https://example.com/o/1"])
      expect(parses(withCheck(url, CONTENT, []))).toBe(true);
  });
  it("an eligible check is always planned: on the host name, any port, one trailing dot", () => {
    for (const url of [
      "https://api.example.com/orders/1234",
      "https://api.example.com:8443/orders/1234",
      "https://api.example.com./orders/1234",
    ]) {
      expect(parses(withCheck(url, CONTENT, ["http_check"]))).toBe(true);
      expect(parses(withCheck(url, CONTENT, []))).toBe(false);
    }
    const sha = { status: 200, body_sha256: "a".repeat(64) };
    expect(parses(withCheck("https://api.example.com/o", sha, []))).toBe(false);
  });
  it("nothing else is ever planned for a declared check", () => {
    const url = "https://shop.example.com/orders/1234";
    expect(parses(withCheck(url, CONTENT, ["http_check", "http_check"]))).toBe(false);
    expect(parses(withCheck(url, CONTENT, ["public_url"]))).toBe(false);
  });
});
