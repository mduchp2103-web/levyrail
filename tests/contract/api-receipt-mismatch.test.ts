// LEV-021 (docs/debut/f8-verification-mismatch-spec.md §5; docs/api-spec-v1.md §3.2 rule 16): the
// receipt says "reported done, but the read-back does not see it" in one additive field,
// `verification.mismatch`, set only while the latest verification is FAILED on an execution that
// SUCCEEDED, and naming who claimed the success: the customer's report or Levyrail's dispatch.
// The fixtures are those of api-receipt.test.ts, copied; each negative case changes one thing.
import { ActionReceiptV1 } from "../../packages/contracts/src/api/index.js";
import { describe, expect, it } from "vitest";

const ACTION = "01900000-0000-7000-8000-0000000000aa";
const ID = "01900000-0000-7000-8000-000000000001";
const ID2 = "01900000-0000-7000-8000-000000000002";
const T = "2026-12-10T10:00:00Z";
const T2 = "2026-12-10T10:10:00Z";
const H1 = "a".repeat(64);
const H2 = "b".repeat(64);

const money = (micros: string, basis: string) => ({
  state: "known",
  amount_micros: micros,
  basis,
});
const na = (note: string) => ({ state: "not_applicable", note });
const actionCost = {
  currency: "USD",
  lines: [
    {
      kind: "action",
      operation_id: ID,
      cost_status: "METERED",
      amount: money("8341", "customer_reported"),
      estimated: money("250000", "customer_estimate"),
      reserved: na("settled"),
      metered: money("8341", "customer_reported"),
      reconciled: na("no_billing_source"),
    },
  ],
  total: { state: "known", amount_micros: "8341" },
};
const publishCost = {
  currency: "USD",
  lines: [
    {
      kind: "publish",
      operation_id: null,
      cost_status: "NOT_APPLICABLE",
      amount: na("no_per_publish_fee"),
    },
  ],
  total: { state: "known", amount_micros: "0" },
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

const httpEvidence = {
  fetched_at: T,
  url: "https://shop.example.com/orders/1234",
  final_url: "https://shop.example.com/orders/1234",
  redirects: [],
  http_status: 200,
  address_class: "public",
  body_bytes: 18234,
  body_sha256: H1,
  expected: { status: 200, body_contains: true, body_sha256: false },
  checks: { status: true, body_contains: true, body_sha256: null },
  error: null,
};
const httpResult = (result: string, evidence: object = httpEvidence) => ({
  result_id: ID2,
  check: "http_check",
  result,
  checked_at: T,
  evidence,
});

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
const declaredCheck = {
  check: "http_check",
  url: "https://shop.example.com/orders/1234",
  expect: { status: 200, body_contains: "Order 1234" },
};
/** A request that declares no check (its plan is empty), and one that declares the http check. */
const plainSnapshot = snapshotOf(request);
const checkedSnapshot = snapshotOf({ ...request, verification: declaredCheck });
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
  snapshot: plainSnapshot,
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

const restEvidence = {
  fetched_at: T,
  post_id: "42",
  status: "publish",
  modified_gmt: "2026-12-10T10:00:00",
  content_hash: H1,
  expected_content_hash: H1,
  checks: { post_id: true, published: true, content: true },
  link: "https://blog.example.com/p/42",
  error: null,
};
const publicEvidence = {
  fetched_at: T,
  url: "https://blog.example.com/p/42",
  final_url: "https://blog.example.com/p/42",
  redirects: [],
  http_status: 200,
  address_class: "public",
  body_bytes: 100,
  body_sha256: H1,
  markers: { postid_class: true, title: true },
  error: null,
};
/** What a managed WordPress action plans, whatever has been checked so far (0034, null plan). */
const WP_PLAN = ["rest_readback", "public_url"];
/** A managed WordPress action: a person approved, the executor published, two reads verified. */
const managed = {
  ...delegated,
  workflow_id: ID,
  type: "cms.publish_post",
  execution_mode: "managed",
  sandbox: false,
  evidence_level: "verified",
  target: { kind: "cms_post", site_id: ID2, post_id: "42", draft_version: "7" },
  policy: {
    version: null,
    decision: "REQUIRE_APPROVAL",
    matched_rules: [],
    document_hash: null,
    reason: "no_policy",
  },
  execution: {
    status: "SUCCEEDED",
    closed_at: T,
    reconciliation_pending: false,
    manual_check_required: false,
    attempts: [{ attempt_no: 1, started_at: T, outcome: "succeeded" }],
    report: null,
    token: null,
  },
  verification: {
    status: "VERIFIED",
    planned_checks: ["rest_readback", "public_url"],
    results: [
      {
        result_id: ID,
        check: "rest_readback",
        result: "pass",
        checked_at: T,
        evidence: restEvidence,
      },
      {
        result_id: ID2,
        check: "public_url",
        result: "pass",
        checked_at: T,
        evidence: publicEvidence,
      },
    ],
  },
  cost: publishCost,
  events: [
    { ...event(1, "authorization", "PENDING", "AUTHORIZED", "user"), source: "approval" },
    { ...event(2, "execution", "NOT_STARTED", "QUEUED", "user"), source: "approval" },
    { ...event(3, "execution", "QUEUED", "DISPATCHING"), source: "dispatch" },
    { ...event(4, "execution", "DISPATCHING", "SUCCEEDED"), source: "dispatch" },
    { ...event(5, "verification", "NOT_CHECKED", "VERIFIED"), source: "verifier" },
  ],
};

/** The delegated action declared an http check, and the read found another status. */
const failedDelegated = {
  ...delegated,
  snapshot: checkedSnapshot,
  verification: {
    status: "FAILED",
    planned_checks: ["http_check"],
    results: [
      httpResult("fail", {
        ...httpEvidence,
        checks: { status: true, body_contains: false, body_sha256: null },
      }),
    ],
  },
  events: [
    ...delegated.events,
    { ...event(4, "verification", "NOT_CHECKED", "FAILED"), source: "verifier" },
  ],
};
/** The executor published; the REST read-back finds the post not published. */
const failedManaged = {
  ...managed,
  evidence_level: "observed",
  verification: {
    status: "FAILED",
    planned_checks: WP_PLAN,
    results: [
      {
        result_id: ID,
        check: "rest_readback",
        result: "fail",
        checked_at: T,
        evidence: {
          ...restEvidence,
          status: "draft",
          checks: { post_id: true, published: false, content: true },
        },
      },
    ],
  },
  events: [
    ...managed.events.slice(0, 4),
    { ...event(5, "verification", "NOT_CHECKED", "FAILED"), source: "verifier" },
  ],
};
const REPORT = { claimed_by: "report", recorded_at: T2 };
const DISPATCH = { claimed_by: "dispatch", recorded_at: T2 };
const withMismatch = (r: { verification: object }, mismatch: unknown) => ({
  ...r,
  verification: { ...r.verification, mismatch },
});
const parses = (v: unknown) => ActionReceiptV1.safeParse(v).success;

describe("verification.mismatch", () => {
  it("the fixtures are valid receipts without the field", () => {
    expect(ActionReceiptV1.safeParse(failedDelegated).error?.issues).toBeUndefined();
    expect(ActionReceiptV1.safeParse(failedManaged).error?.issues).toBeUndefined();
  });

  it("names the claim of a FAILED read of a SUCCEEDED execution: the report, or the dispatch", () => {
    expect(
      ActionReceiptV1.safeParse(withMismatch(failedDelegated, REPORT)).error?.issues,
    ).toBeUndefined();
    expect(
      ActionReceiptV1.safeParse(withMismatch(failedManaged, DISPATCH)).error?.issues,
    ).toBeUndefined();
  });

  it("is additive: absent or null reads as no mismatch", () => {
    expect(parses(withMismatch(failedDelegated, null))).toBe(true);
    expect(parses(withMismatch(managed, null))).toBe(true);
    expect(parses(withMismatch(delegated, null))).toBe(true);
  });

  it("is null unless the latest verification is FAILED (a later run that passes clears it)", () => {
    expect(parses(withMismatch(managed, DISPATCH))).toBe(false);
    expect(parses(withMismatch(delegated, REPORT))).toBe(false);
    const unknown = {
      ...failedDelegated,
      verification: {
        status: "UNKNOWN",
        planned_checks: ["http_check"],
        results: [httpResult("unknown", { ...httpEvidence, error: "timeout" })],
      },
      events: [
        ...delegated.events,
        { ...event(4, "verification", "NOT_CHECKED", "UNKNOWN"), source: "verifier" },
      ],
    };
    expect(parses(unknown)).toBe(true);
    expect(parses(withMismatch(unknown, REPORT))).toBe(false);
  });

  it("names the claim the receipt shows: a report of success, or Levyrail's own dispatch", () => {
    expect(parses(withMismatch(failedDelegated, DISPATCH))).toBe(false);
    expect(parses(withMismatch(failedManaged, REPORT))).toBe(false);
    const failedReport = {
      ...failedDelegated,
      execution: {
        ...failedDelegated.execution,
        report: { ...failedDelegated.execution.report, outcome: "failed" },
      },
    };
    expect(parses(withMismatch(failedReport, REPORT))).toBe(false);
  });

  it("holds the claim and the time only, in UTC", () => {
    expect(parses(withMismatch(failedDelegated, { claimed_by: "agent", recorded_at: T2 }))).toBe(
      false,
    );
    expect(parses(withMismatch(failedDelegated, { claimed_by: "report" }))).toBe(false);
    expect(
      parses(
        withMismatch(failedDelegated, {
          claimed_by: "report",
          recorded_at: "2026-12-10T11:10:00+01:00",
        }),
      ),
    ).toBe(false);
    expect(
      parses(withMismatch(failedDelegated, { ...REPORT, failed_checks: ["http_check"] })),
    ).toBe(false);
    expect(parses(withMismatch(failedDelegated, { ...REPORT, receipt_url: "https://x" }))).toBe(
      false,
    );
  });
});
