// LEV-014: the receipt, `levyrail.receipt.v1` (docs/api-spec-v1.md §3.2, §4.9). Two whole valid
// receipts (a delegated action the customer reported, a managed WordPress action that two
// independent reads verified) and, for every rule, one change that breaks only that rule.
import { ActionReceiptV1 } from "../../packages/contracts/src/api/index.js";
import { describe, expect, it } from "vitest";

const ACTION = "01900000-0000-7000-8000-0000000000aa";
const ID = "01900000-0000-7000-8000-000000000001";
const ID2 = "01900000-0000-7000-8000-000000000002";
const T = "2026-12-10T10:00:00Z";
const T2 = "2026-12-10T10:10:00Z";
const H1 = "a".repeat(64);
const H2 = "b".repeat(64);

interface Parser {
  safeParse(value: unknown): { success: boolean };
}
const ok = (schema: Parser, value: unknown) => schema.safeParse(value).success;
const without = (o: object, field: string) =>
  Object.fromEntries(Object.entries(o).filter(([k]) => k !== field));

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

/** A delegated action: the customer proposed, a person approved, the customer reported. */
const delegated = {
  schema: "levyrail.receipt.v1",
  receipt_id: `rcpt_${ACTION}`,
  action_id: ACTION,
  workflow_id: null,
  type: "http.request",
  execution_mode: "delegated",
  evidence_level: "self_reported",
  target: { kind: "generic", host: "api.example.com", url: "https://api.example.com/v1/orders" },
  snapshot: {
    schema: "levyrail.action.v1",
    hash: H1,
    content: { method: "POST", url: "https://api.example.com/v1/orders", summary: "Create order" },
  },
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
  verification: { status: "NOT_CHECKED", results: [] },
  cost: actionCost,
  events: [
    event(1, "authorization", "PENDING", "AUTHORIZED", "user"),
    event(2, "execution", "NOT_STARTED", "DISPATCHING"),
    event(3, "execution", "DISPATCHING", "SUCCEEDED"),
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
/** A managed WordPress action: a person approved, the executor published, two reads verified. */
const managed = {
  ...delegated,
  workflow_id: ID,
  type: "cms.publish_post",
  execution_mode: "managed",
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
};

const rec = (over: object) => ok(ActionReceiptV1, { ...delegated, ...over });
const man = (over: object) => ok(ActionReceiptV1, { ...managed, ...over });
const part = (name: string, over: object) => ({
  [name]: { ...(delegated as unknown as Record<string, object>)[name], ...over },
});

describe("a receipt", () => {
  it("accepts a delegated action the customer reported and a managed one that was verified", () => {
    expect(ok(ActionReceiptV1, delegated)).toBe(true);
    expect(ok(ActionReceiptV1, managed)).toBe(true);
  });

  it("is complete, strict and names no principal", () => {
    for (const field of Object.keys(delegated))
      expect(ok(ActionReceiptV1, without(delegated, field)), `without ${field}`).toBe(false);
    for (const field of ["org_id", "client_id", "agent_id", "user_id", "key_id", "extra"])
      expect(rec({ [field]: ID }), field).toBe(false);
    expect(rec({ schema: "levyrail.receipt.v2" })).toBe(false);
  });

  it("has one id, `rcpt_` and the action's", () => {
    expect(rec({ receipt_id: `rcpt_${ID}` })).toBe(false);
    expect(rec({ receipt_id: ACTION })).toBe(false);
    expect(rec({ receipt_id: `RCPT_${ACTION}` })).toBe(false);
  });

  it("states a snapshot by schema, hash and content, the content being JSON and nothing else", () => {
    for (const content of [
      undefined,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      () => 1,
      1n,
      { a: undefined },
      new Date(0),
    ])
      expect(rec({ snapshot: { ...delegated.snapshot, content } }), typeof content).toBe(false);
    for (const content of [null, 1, "x", [], {}, { a: [{ b: null }] }])
      expect(rec({ snapshot: { ...delegated.snapshot, content } }), JSON.stringify(content)).toBe(
        true,
      );
    expect(rec({ snapshot: without(delegated.snapshot, "content") })).toBe(false);
    expect(rec({ snapshot: { ...delegated.snapshot, hash: "A".repeat(64) } })).toBe(false);
    expect(rec({ snapshot: { ...delegated.snapshot, extra: 1 } })).toBe(false);
  });
});

describe("the action and its target", () => {
  it("is a CMS post only when managed, and a delegated action has no workflow", () => {
    // a delegated receipt in every other respect, with a CMS target: only the target is wrong
    expect(rec({ target: managed.target })).toBe(false);
    expect(man({ execution_mode: "delegated" })).toBe(false);
    expect(rec({ workflow_id: ID })).toBe(false);
    expect(man({ workflow_id: ID2 })).toBe(true);
  });

  it("names a generic target's host and URL together, or neither", () => {
    expect(rec({ target: { kind: "generic" } })).toBe(true);
    expect(rec({ target: { kind: "generic", host: "api.example.com" } })).toBe(false);
    expect(rec({ target: { kind: "generic", url: "https://api.example.com/x" } })).toBe(false);
    expect(
      rec({
        target: {
          kind: "generic",
          host: "api.example.com:8443",
          url: "https://api.example.com:8443/x/y",
        },
      }),
    ).toBe(true);
    for (const bad of [
      { host: "API.example.com", url: "https://api.example.com/x" },
      { host: "api.example.com/x", url: "https://api.example.com/x" },
      { host: "a b", url: "https://api.example.com/x" },
      { host: "api.example.com", url: "http://api.example.com/x" },
      { host: "api.example.com", url: "https://user@api.example.com/x" },
      { host: "api.example.com", url: "https://api.example.com/x#frag" },
      // docs/lev-013/spec.md §4 (issue #298): a query is where keys and tokens travel
      { host: "api.example.com", url: "https://api.example.com/x?key=1" },
      { host: "api.example.com", url: "https://api.example.com/x y" },
      { host: "api.example.com", url: `https://api.example.com/${"x".repeat(2048)}` },
      { host: "api.example.com", url: "https://api.example.com/x", org_id: ID },
    ])
      expect(rec({ target: { kind: "generic", ...bad } }), JSON.stringify(bad)).toBe(false);
  });

  it("names a CMS target by site, post and draft version", () => {
    const target = managed.target;
    for (const field of ["site_id", "post_id", "draft_version"])
      expect(man({ target: without(target, field) }), field).toBe(false);
    for (const bad of [
      { site_id: "x" },
      { post_id: "" },
      { draft_version: "" },
      { extra: 1 },
      { post_id: "x".repeat(256) },
    ])
      expect(man({ target: { ...target, ...bad } }), JSON.stringify(bad)).toBe(false);
    expect(rec({ target: { kind: "other" } })).toBe(false);
  });

  it("keeps the dispatch of a managed action and the report of a delegated one apart", () => {
    const attempt = { attempt_no: 1, started_at: T, outcome: "succeeded" };
    expect(rec(part("execution", { attempts: [attempt] }))).toBe(false);
    expect(
      man(part("execution", { ...managed.execution, report: delegated.execution.report })),
    ).toBe(false);
    expect(man(part("execution", { ...managed.execution, token: delegated.execution.token }))).toBe(
      false,
    );
    expect(man(part("execution", { ...managed.execution, attempts: [] }))).toBe(true);
    expect(rec(part("execution", { report: null, token: null }))).toBe(true);
  });
});

describe("the policy", () => {
  const policy = (over: object) => rec({ policy: { ...delegated.policy, ...over } });

  it("says no policy with a null version, a null hash and no rule; or names version, hash and rules", () => {
    expect(ok(ActionReceiptV1, managed)).toBe(true);
    expect(man({ policy: { ...managed.policy, version: 1 } })).toBe(false);
    expect(man({ policy: { ...managed.policy, document_hash: H1 } })).toBe(false);
    expect(man({ policy: { ...managed.policy, matched_rules: ["r"] } })).toBe(false);
    expect(man({ policy: { ...managed.policy, reason: "other" } })).toBe(false);
    expect(man({ policy: without(managed.policy, "reason") })).toBe(false);
    expect(man({ policy: { ...managed.policy, decision: "ALLOW" } })).toBe(false); // no policy asks a person
    const noPerson = { ...managed.authorization, approval: null };
    for (const decision of ["ALLOW", "DENY"])
      expect(
        man({ policy: { ...managed.policy, decision }, authorization: noPerson }),
        decision,
      ).toBe(false);
    expect(man({ policy: managed.policy, authorization: noPerson })).toBe(true);
    expect(policy({ reason: "no_policy" })).toBe(false);
    expect(policy({ version: null })).toBe(false);
    expect(policy({ document_hash: null })).toBe(false);
  });

  it("holds the version, the hash and the matched rules to their shape", () => {
    for (const version of [0, -1, 1.5, "3"])
      expect(policy({ version }), String(version)).toBe(false);
    expect(policy({ document_hash: "A".repeat(64) })).toBe(false);
    for (const matched_rules of [
      ["a", "a"],
      ["A"],
      [""],
      [1],
      "a",
      Array.from({ length: 101 }, (_, i) => `r${String(i)}`),
    ])
      expect(policy({ matched_rules }), JSON.stringify(matched_rules)).toBe(false);
    expect(policy({ matched_rules: [] })).toBe(true);
    expect(policy({ matched_rules: Array.from({ length: 100 }, (_, i) => `r${String(i)}`) })).toBe(
      true,
    );
    for (const decision of ["allow", "MAYBE", null])
      expect(policy({ decision }), String(decision)).toBe(false);
  });

  it("is DENIED exactly when the policy said DENY, and an ALLOW or a DENY needs no person", () => {
    const denied = { policy: { ...delegated.policy, decision: "DENY" } };
    const auth = (status: string, approvalValue: object | null) => ({
      authorization: { status, expires_at: T2, approval: approvalValue },
    });
    expect(
      rec({
        ...denied,
        ...auth("DENIED", null),
        execution: {
          ...delegated.execution,
          status: "NOT_STARTED",
          report: null,
          token: null,
          closed_at: T,
        },
        evidence_level: null,
      }),
    ).toBe(true);
    expect(rec({ ...denied, ...auth("AUTHORIZED", null) })).toBe(false); // DENY that was authorized
    expect(rec(auth("DENIED", null))).toBe(false); // DENIED without a DENY
    expect(rec({ ...denied, ...auth("DENIED", approval) })).toBe(false);
    const allow = { policy: { ...delegated.policy, decision: "ALLOW" } };
    expect(rec({ ...allow, ...auth("AUTHORIZED", null) })).toBe(true);
    expect(rec({ ...allow, ...auth("AUTHORIZED", approval) })).toBe(false); // ALLOW decided without a person
  });

  it("binds the approval to this snapshot (rule 4)", () => {
    expect(rec(part("authorization", { approval: { ...approval, snapshot_hash: H2 } }))).toBe(
      false,
    );
    expect(rec(part("authorization", { approval: { ...approval, decision: "reject" } }))).toBe(
      true,
    );
    for (const bad of [
      { decision: "maybe" },
      { approver: { user_id: "x", display_name: "A" } },
      { approver: { user_id: ID } },
      { extra: 1 },
      { decided_at: "2026-12-10" },
    ])
      expect(
        rec(part("authorization", { approval: { ...approval, ...bad } })),
        JSON.stringify(bad),
      ).toBe(false);
  });
});

describe("the execution", () => {
  it("bounds the attempts of a managed action", () => {
    const attempt = (n: number) => ({ attempt_no: n, started_at: T, outcome: null });
    const attempts = (n: number) => Array.from({ length: n }, (_, i) => attempt(i + 1));
    expect(man(part("execution", { ...managed.execution, attempts: attempts(100) }))).toBe(true);
    expect(man(part("execution", { ...managed.execution, attempts: attempts(101) }))).toBe(false);
    expect(man(part("execution", { ...managed.execution, attempts: [attempt(0)] }))).toBe(false);
    expect(
      man(part("execution", { ...managed.execution, attempts: [{ ...attempt(1), extra: 1 }] })),
    ).toBe(false);
  });

  it("shows a customer's report and a token with their own fields", () => {
    const exec = delegated.execution;
    for (const bad of [
      { outcome: "done" },
      { late: "no" },
      { external_action_id: "a b" },
      { external_action_id: "" },
      { reported_at: "yesterday" },
      { extra: 1 },
    ])
      expect(
        rec(part("execution", { report: { ...exec.report, ...bad } })),
        JSON.stringify(bad),
      ).toBe(false);
    expect(
      rec(part("execution", { report: { ...exec.report, external_action_id: null, late: true } })),
    ).toBe(true);
    for (const state of ["live", "redeemed", "expired", "revoked"])
      expect(rec(part("execution", { token: { ...exec.token, state } })), state).toBe(true);
    for (const bad of [{ state: "used" }, { issued_at: null }, { extra: 1 }])
      expect(
        rec(part("execution", { token: { ...exec.token, ...bad } })),
        JSON.stringify(bad),
      ).toBe(false);
  });

  it("takes the statuses of the three axes from their lists", () => {
    expect(rec(part("authorization", { status: "authorized" }))).toBe(false);
    expect(rec(part("execution", { status: "RUNNING" }))).toBe(false);
    expect(rec({ verification: { status: "CHECKED", results: [] } })).toBe(false);
  });
});

describe("the evidence level", () => {
  it("follows the axes as the status does: verified only for a VERIFIED action that succeeded", () => {
    expect(man({ evidence_level: "self_reported" })).toBe(false);
    expect(man({ evidence_level: null })).toBe(false);
    expect(rec({ evidence_level: "verified" })).toBe(false);
    expect(rec({ evidence_level: "observed" })).toBe(true);
    expect(rec({ evidence_level: null })).toBe(true);
    // a verification status other than NOT_CHECKED needs execution SUCCEEDED
    const failedExec = part("execution", { status: "UNKNOWN" });
    expect(rec({ ...failedExec, verification: { status: "UNKNOWN", results: [] } })).toBe(false);
    expect(rec({ ...failedExec, evidence_level: "observed" })).toBe(false);
    expect(rec({ ...failedExec })).toBe(true);
    const queued = part("execution", { status: "QUEUED", report: null, token: null });
    expect(rec({ ...queued, evidence_level: "self_reported" })).toBe(false);
    expect(rec({ ...queued, evidence_level: null })).toBe(true);
  });
});

describe("the verification", () => {
  const verification = (status: string, results: object[]) => ({
    verification: { status, results },
  });
  const pass = managed.verification.results as unknown as [
    Record<string, unknown>,
    Record<string, unknown>,
  ];
  const failing = [
    {
      ...pass[0],
      result: "fail",
      evidence: { ...restEvidence, checks: { post_id: true, published: false, content: true } },
    },
  ];

  it("rests VERIFIED on stored evidence that all passed (rule 6)", () => {
    expect(man(verification("VERIFIED", pass))).toBe(true);
    expect(man(verification("VERIFIED", []))).toBe(false); // HTTP 200 from an executor is not verification
    expect(man(verification("VERIFIED", [pass[0], { ...pass[1], result: "unknown" }]))).toBe(false);
    expect(man(verification("VERIFIED", [pass[0], { ...pass[1], result: "fail" }]))).toBe(false);
    expect(man(verification("VERIFIED", [pass[0]]))).toBe(true);
  });

  it("has nothing to show before a check, a failing result when it failed, and none when unknown", () => {
    expect(rec(verification("NOT_CHECKED", [httpResult("pass")]))).toBe(false);
    expect(man({ ...verification("FAILED", failing), evidence_level: "self_reported" })).toBe(true);
    expect(man({ ...verification("FAILED", pass), evidence_level: "self_reported" })).toBe(false);
    expect(man({ ...verification("FAILED", []), evidence_level: "self_reported" })).toBe(false);
    expect(
      man({
        ...verification("UNKNOWN", [{ ...pass[0], result: "unknown" }]),
        evidence_level: "self_reported",
      }),
    ).toBe(true);
    expect(man({ ...verification("UNKNOWN", []), evidence_level: "self_reported" })).toBe(true);
    expect(man({ ...verification("UNKNOWN", failing), evidence_level: "self_reported" })).toBe(
      false,
    );
  });

  it("types the evidence of each check, and refuses an unknown check or a mixed-up one", () => {
    const bad = (r: object) => man(verification("VERIFIED", [r]));
    expect(bad({ ...pass[0], evidence: publicEvidence })).toBe(false);
    expect(bad({ ...pass[1], check: "rest_readback" })).toBe(false);
    expect(bad({ ...pass[0], check: "dns_txt" })).toBe(false);
    expect(bad({ ...pass[0], evidence: { ...restEvidence, extra: 1 } })).toBe(false);
    expect(bad({ ...pass[0], result: "passed" })).toBe(false);
    expect(bad({ ...pass[0], result_id: "x" })).toBe(false);
    expect(bad({ ...pass[0], extra: 1 })).toBe(false);
    expect(
      man(
        verification(
          "VERIFIED",
          Array.from({ length: 51 }, () => pass[0]),
        ),
      ),
    ).toBe(false);
  });

  it("verifies a delegated action by the http check, whose pass and fail follow its evidence", () => {
    const delegatedVerified = (r: object, status = "VERIFIED") => ({
      evidence_level: status === "VERIFIED" ? "verified" : "self_reported",
      ...verification(status, [r]),
    });
    expect(rec(delegatedVerified(httpResult("pass")))).toBe(true);
    // a pass has no error and no failed expectation
    expect(rec(delegatedVerified(httpResult("pass", { ...httpEvidence, error: "timeout" })))).toBe(
      false,
    );
    expect(
      rec(
        delegatedVerified(
          httpResult("pass", {
            ...httpEvidence,
            checks: { ...httpEvidence.checks, body_contains: false },
          }),
        ),
      ),
    ).toBe(false);
    expect(
      rec(
        delegatedVerified(
          httpResult("pass", {
            ...httpEvidence,
            checks: { status: false, body_contains: null, body_sha256: null },
          }),
        ),
      ),
    ).toBe(false);
    expect(
      rec(
        delegatedVerified(
          httpResult("pass", {
            ...httpEvidence,
            checks: { ...httpEvidence.checks, body_sha256: false },
          }),
        ),
      ),
    ).toBe(false);
    // a fail is positive evidence: the expected status and a body check that did not match
    const mismatch = {
      ...httpEvidence,
      checks: { status: true, body_contains: false, body_sha256: null },
    };
    expect(rec(delegatedVerified(httpResult("fail", mismatch), "FAILED"))).toBe(true);
    expect(
      rec(
        delegatedVerified(
          httpResult("fail", {
            ...mismatch,
            checks: { status: true, body_contains: null, body_sha256: false },
          }),
          "FAILED",
        ),
      ),
    ).toBe(true);
    expect(rec(delegatedVerified(httpResult("fail", httpEvidence), "FAILED"))).toBe(false); // nothing failed
    expect(
      rec(delegatedVerified(httpResult("fail", { ...mismatch, error: "timeout" }), "FAILED")),
    ).toBe(false);
    expect(
      rec(
        delegatedVerified(
          httpResult("fail", {
            ...mismatch,
            checks: { status: false, body_contains: false, body_sha256: null },
          }),
          "FAILED",
        ),
      ),
    ).toBe(false);
    expect(
      rec(
        delegatedVerified(
          httpResult("fail", {
            ...mismatch,
            checks: { status: null, body_contains: false, body_sha256: null },
          }),
          "FAILED",
        ),
      ),
    ).toBe(false);
    // everything else is unknown
    expect(
      rec(
        delegatedVerified(httpResult("unknown", { ...httpEvidence, error: "timeout" }), "UNKNOWN"),
      ),
    ).toBe(true);
    expect(
      rec(
        delegatedVerified(
          httpResult("unknown", {
            ...httpEvidence,
            http_status: 503,
            checks: { status: false, body_contains: null, body_sha256: null },
          }),
          "UNKNOWN",
        ),
      ),
    ).toBe(true);
  });

  it("shows no body and no URL with a query, a fragment or userinfo, and a closed list of errors", () => {
    const v = (evidence: object) =>
      rec({
        evidence_level: "verified",
        ...verification("VERIFIED", [httpResult("pass", evidence)]),
      });
    expect(v({ ...httpEvidence, body: "<html>" })).toBe(false);
    for (const url of [
      "https://a.example.com/x?q=1",
      "https://a.example.com/x#f",
      "https://u:p@a.example.com/x",
      "ftp://a.example.com/x",
      "https://a.example.com/x y",
      `https://a.example.com/${"x".repeat(2048)}`,
    ])
      expect(v({ ...httpEvidence, url }), url).toBe(false);
    expect(
      v({
        ...httpEvidence,
        redirects: Array.from({ length: 6 }, () => ({ status: 301, location: null })),
      }),
    ).toBe(false);
    expect(
      v({ ...httpEvidence, redirects: [{ status: 301, location: "https://b.example.com/y" }] }),
    ).toBe(true);
    for (const bad of [
      { http_status: 99 },
      { http_status: 600 },
      { body_bytes: -1 },
      { body_sha256: "A".repeat(64) },
      { address_class: "private" },
      { error: "boom" },
      { expected: { status: 200, body_contains: "yes", body_sha256: false } },
    ])
      expect(v({ ...httpEvidence, ...bad }), JSON.stringify(bad)).toBe(false);
    expect(v({ ...httpEvidence, address_class: "dev_allowed" })).toBe(true); // never publishable, but a real answer
    // each error the read can end in makes the result unknown, and no other word is an error
    const unknownWith = (error: string) =>
      rec({
        evidence_level: "self_reported",
        verification: {
          status: "UNKNOWN",
          results: [httpResult("unknown", { ...httpEvidence, error })],
        },
      });
    for (const error of [
      "blocked_host",
      "blocked_address",
      "redirect_limit",
      "timeout",
      "too_large",
      "http_error",
      "transport",
      "invalid_url",
    ])
      expect(unknownWith(error), error).toBe(true);
    for (const error of ["boom", "", "Timeout", "unrecognised"])
      expect(unknownWith(error), error).toBe(false);
  });
});

describe("every part is strict", () => {
  it("refuses a member that no part of the receipt has", () => {
    const evidence = (extra: object) => ({ ...httpEvidence, ...extra });
    const verified = (r: object) => ({
      evidence_level: "verified",
      verification: { status: "VERIFIED", results: [r] },
    });
    expect(rec(verified(httpResult("pass")))).toBe(true);
    for (const [name, over] of Object.entries({
      "a redirect": evidence({ redirects: [{ status: 301, location: null, extra: 1 }] }),
      "the expected": evidence({ expected: { ...httpEvidence.expected, extra: 1 } }),
      "the checks": evidence({ checks: { ...httpEvidence.checks, extra: 1 } }),
    }))
      expect(rec(verified(httpResult("pass", over))), name).toBe(false);
    expect(man({ policy: { ...managed.policy, extra: 1 } })).toBe(false);
    expect(rec({ policy: { ...delegated.policy, extra: 1 } })).toBe(false);
    expect(rec(part("authorization", { extra: 1 }))).toBe(false);
    expect(
      rec(
        part("authorization", {
          approval: { ...approval, approver: { ...approval.approver, extra: 1 } },
        }),
      ),
    ).toBe(false);
    expect(rec(part("execution", { extra: 1 }))).toBe(false);
    expect(rec(part("execution", { report: { ...delegated.execution.report, extra: 1 } }))).toBe(
      false,
    );
    expect(rec({ verification: { status: "NOT_CHECKED", results: [], extra: 1 } })).toBe(false);
    expect(
      rec({
        events: [
          { ...event(1, "execution", "A", "B"), actor: { kind: "system", id: null, extra: 1 } },
        ],
      }),
    ).toBe(false);
    expect(man({ target: { ...managed.target, extra: 1 } })).toBe(false);
    expect(rec({ target: { kind: "generic", extra: 1 } })).toBe(false);
  });
});

describe("the cost and the events", () => {
  it("holds the cost to the schema of its own: a line the cost schema refuses refuses the receipt", () => {
    expect(rec({ cost: { ...actionCost, total: { state: "known", amount_micros: "1" } } })).toBe(
      false,
    );
    expect(
      rec({ cost: { ...actionCost, lines: [{ ...actionCost.lines[0], cost_status: "PENDING" }] } }),
    ).toBe(false);
    expect(rec({ cost: publishCost })).toBe(true);
  });

  it("lists the events in seq order, each with an actor of a known kind", () => {
    const [e1, e2, e3] = delegated.events as [object, object, object];
    expect(rec({ events: [] })).toBe(true);
    expect(rec({ events: [e1, e2, e3] })).toBe(true);
    expect(rec({ events: [e2, e1] })).toBe(false);
    expect(rec({ events: [e1, e1] })).toBe(false); // seq repeats
    expect(
      rec({
        events: [
          { ...e1, seq: 5 },
          { ...e2, seq: 9 },
        ],
      }),
    ).toBe(true); // gaps are fine
    expect(rec({ events: [{ ...e1, seq: 0 }] })).toBe(false);
    expect(rec({ events: [{ ...e1, seq: 1.5 }] })).toBe(false);
    for (const bad of [
      { axis: "cost" },
      { actor: { kind: "robot", id: null } },
      { actor: { kind: "user", id: "x" } },
      { from: "" },
      { occurred_at: "2026-12-10" },
      { reason: 1 },
      { extra: 1 },
    ])
      expect(rec({ events: [{ ...e1, ...bad }] }), JSON.stringify(bad)).toBe(false);
    expect(rec({ events: Array.from({ length: 1001 }, (_, i) => ({ ...e1, seq: i + 1 })) })).toBe(
      false,
    );
  });
});
