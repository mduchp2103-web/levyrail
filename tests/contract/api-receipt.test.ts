// LEV-014: the receipt, `levyrail.receipt.v1` (docs/api-spec-v1.md §3.2, §4.9). Two whole valid
// receipts (a delegated action the customer reported, a managed WordPress action that two
// independent reads verified) and, for every rule, one change that breaks only that rule.
import { ActionReceiptV1 } from "../../packages/contracts/src/api/index.js";
import { describe, expect, it } from "vitest";

const ACTION = "01900000-0000-7000-8000-0000000000aa";
const ID = "01900000-0000-7000-8000-000000000001";
const ID2 = "01900000-0000-7000-8000-000000000002";
const ID3 = "01900000-0000-7000-8000-000000000003";
const T = "2026-12-10T10:00:00Z";
const T2 = "2026-12-10T10:10:00Z";
const H1 = "a".repeat(64);
const H2 = "b".repeat(64);

interface Parser {
  safeParse(value: unknown): { success: boolean };
}
const ok = (schema: Parser, value: unknown) =>
  schema.safeParse(schema === ActionReceiptV1 ? withChain(value) : value).success;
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

/**
 * The events a receipt with these statuses has behind it, as the database writes them (migration
 * 0028: each axis from its first status to the one it shows, one status after the other; the
 * source of the last execution event says who saw the outcome, migration 0024). Receipts of the
 * tests below that do not name their `events` get these, so a test changes one thing at a time.
 */
interface Shell {
  execution_mode: string;
  evidence_level: string | null;
  authorization: { status: string; approval: { decision: string } | null };
  policy: { decision: string };
  execution: {
    status: string;
    report: { outcome: string; late: boolean } | null;
    attempts: { outcome: string | null }[];
  };
  verification: { status: string };
}
function chainFor(r: Shell): object[] {
  const delegatedMode = r.execution_mode === "delegated";
  const out: object[] = [];
  const push = (
    axis: string,
    from: string,
    to: string,
    source: string,
    kind = "system",
    reason: string | null = null,
  ) => out.push({ ...event(out.length + 1, axis, from, to, kind), source, reason });
  const authz = r.authorization.status;
  const exec = r.execution.status;
  const person = r.policy.decision === "REQUIRE_APPROVAL";
  const withdrawn = ["INVALIDATED", "CANCELLED", "EXPIRED"].includes(authz);
  // authorized first: by the policy's ALLOW, or by the person whose approve row the receipt shows
  const wasAuthorized =
    authz === "AUTHORIZED" ||
    authz === "INVALIDATED" ||
    (withdrawn && (!person || r.authorization.approval?.decision === "approve"));
  if (wasAuthorized)
    push(
      "authorization",
      "PENDING",
      "AUTHORIZED",
      person ? "approval" : "policy",
      person ? "user" : "system",
    );
  else if (authz !== "PENDING")
    push(
      "authorization",
      "PENDING",
      authz,
      authz === "DENIED" ? "policy" : "approval",
      authz === "REJECTED" ? "user" : "system",
    );
  // a withdrawal comes after the action was queued, and before it could be dispatched
  const withdraw = () => {
    if (wasAuthorized && withdrawn) push("authorization", "AUTHORIZED", authz, "snapshot");
  };
  if (exec === "NOT_STARTED") withdraw();
  else if (delegatedMode) push("execution", "NOT_STARTED", "DISPATCHING", "token");
  else {
    push("execution", "NOT_STARTED", "QUEUED", "approval", person ? "user" : "system");
    withdraw();
    if (exec !== "QUEUED") push("execution", "QUEUED", "DISPATCHING", "dispatch");
  }
  if (["SUCCEEDED", "FAILED", "UNKNOWN"].includes(exec)) {
    const level = r.evidence_level;
    const report = r.execution.report;
    // how the dispatch itself ended: as the report on time or the attempt says, else nobody said
    const said = delegatedMode
      ? report != null && !report.late
        ? report.outcome
        : null
      : ((r.execution.attempts as Shell["execution"]["attempts"] | undefined)?.[0]?.outcome ??
        null);
    const first = said === null ? "UNKNOWN" : said.toUpperCase();
    push(
      "execution",
      "DISPATCHING",
      first,
      said === null
        ? delegatedMode
          ? "token_expiry"
          : "claim_jobs"
        : delegatedMode
          ? "report"
          : "dispatch",
      "system",
      said === null ? (delegatedMode ? "token_expired" : "lease_expired") : null,
    );
    // an outcome that was unknown first was settled by a read-back or by a person
    if (first === "UNKNOWN" && exec !== "UNKNOWN") {
      if (exec === "SUCCEEDED" && (level === "observed" || level === "verified" || !delegatedMode))
        push("execution", "UNKNOWN", "SUCCEEDED", "reconcile");
      else
        push(
          "execution",
          "UNKNOWN",
          exec,
          "operator",
          "user",
          exec === "FAILED" ? "confirmed_not_written" : "confirmed_executed",
        );
    }
  }
  const ver = r.verification.status;
  if (ver !== "NOT_CHECKED") push("verification", "NOT_CHECKED", ver, "verifier");
  return out;
}
/**
 * Gives a receipt the chain of its statuses unless the test wrote its own `events`, and a generic
 * action the snapshot that declares the check it plans unless the test wrote its own `snapshot`
 * (a plan is what the approved snapshot declares, so the two change together).
 */
function withChain(value: unknown): unknown {
  let v = value as Partial<Shell> & {
    events?: unknown;
    snapshot?: unknown;
    verification?: { planned_checks?: unknown };
  };
  const planned = v.verification?.planned_checks;
  if (v.snapshot === plainSnapshot && Array.isArray(planned) && planned.includes("http_check"))
    v = { ...v, snapshot: checkedSnapshot };
  if (v.events !== delegated.events && v.events !== managed.events) return v;
  if (!v.authorization || !v.execution || !v.policy || !v.verification) return v;
  return { ...v, events: chainFor(v as Shell) };
}

/** An event with its own source (what the database keeps of who moved the status). */
const ev = (
  seq: number,
  axis: string,
  from: string,
  to: string,
  source: string,
  kind = "system",
) => ({
  ...event(seq, axis, from, to, kind),
  source,
});
/** The customer reported the outcome: the last execution event is the report's. */
type Ev = ReturnType<typeof ev>;
const reportedEvents: [Ev, Ev, Ev] = [
  ev(1, "authorization", "PENDING", "AUTHORIZED", "approval", "user"),
  ev(2, "execution", "NOT_STARTED", "DISPATCHING", "token"),
  ev(3, "execution", "DISPATCHING", "SUCCEEDED", "report"),
];
/** The customer reported `unknown`, and Levyrail's read-back then found the effect (ADR-007 §2.4). */
const reconciledEvents: [Ev, Ev, Ev, Ev] = [
  ev(1, "authorization", "PENDING", "AUTHORIZED", "approval", "user"),
  ev(2, "execution", "NOT_STARTED", "DISPATCHING", "token"),
  ev(3, "execution", "DISPATCHING", "UNKNOWN", "report"),
  ev(4, "execution", "UNKNOWN", "SUCCEEDED", "reconcile"),
];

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
    // Reversal of an expectation of this unmerged branch (C4 review of 30/11, F1): a managed
    // action that was dispatched has its attempt, recorded before the call (hard rule 5).
    expect(man(part("execution", { ...managed.execution, attempts: [] }))).toBe(false);
    // (a delegated action that has not started has neither; one that has started has its token,
    // the review of 30/11: ADR-007 §2.3)
    expect(
      rec({
        ...part("execution", { status: "NOT_STARTED", closed_at: null, report: null, token: null }),
        evidence_level: null,
      }),
    ).toBe(true);
    expect(rec(part("execution", { report: null, token: null }))).toBe(false);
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
    // (AUTHORIZED rests on an approve row or on a recorded ALLOW: no policy has neither)
    expect(man({ policy: managed.policy, authorization: noPerson })).toBe(false);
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
    // a rejection is not what authorizes an action (the review of 30/11)
    expect(rec(part("authorization", { approval: { ...approval, decision: "reject" } }))).toBe(
      false,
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

  // F2, D3 (docs/api-spec-v1.md §3.2 item 5): where the person decided. Added, nothing above changed.
  it("may say where the approval was decided: an optional, open, lower-case word", () => {
    const decided = (over: object) =>
      rec(part("authorization", { approval: { ...approval, ...over } }));
    expect(decided({})).toBe(true); // a receipt that predates the field
    for (const channel of ["dashboard", "telegram", "slack", "a_channel_added_later"])
      expect(decided({ channel }), channel).toBe(true);
    for (const channel of ["", "Telegram", "tele gram", "1x", null, 3, "a".repeat(33)])
      expect(decided({ channel }), String(channel)).toBe(false);
  });
});

describe("the execution", () => {
  it("bounds the attempts of a managed action", () => {
    const attempt = (n: number) => ({ attempt_no: n, started_at: T, outcome: "succeeded" });
    const attempts = (n: number) => Array.from({ length: n }, (_, i) => attempt(i + 1));
    expect(man(part("execution", { ...managed.execution, attempts: attempts(1) }))).toBe(true);
    // Reversal of an expectation of this unmerged branch (C4 review of 30/11, F1; it accepted
    // up to 100 attempts): execution enters DISPATCHING once, so a second attempt would be an
    // automatic resend (hard rule 5).
    expect(man(part("execution", { ...managed.execution, attempts: attempts(2) }))).toBe(false);
    expect(man(part("execution", { ...managed.execution, attempts: attempts(100) }))).toBe(false);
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
    // Reversal of an expectation of this unmerged branch (all four states valid beside a report):
    // a report redeems the token (ADR-007 §2.5), so `live` is refused (independent review 2).
    for (const state of ["redeemed", "expired", "revoked"])
      expect(rec(part("execution", { token: { ...exec.token, state } })), state).toBe(true);
    expect(rec(part("execution", { token: { ...exec.token, state: "live" } }))).toBe(false);
    for (const bad of [{ state: "used" }, { issued_at: null }, { extra: 1 }])
      expect(
        rec(part("execution", { token: { ...exec.token, ...bad } })),
        JSON.stringify(bad),
      ).toBe(false);
  });

  it("takes the statuses of the three axes from their lists", () => {
    expect(rec(part("authorization", { status: "authorized" }))).toBe(false);
    expect(rec(part("execution", { status: "RUNNING" }))).toBe(false);
    expect(rec({ verification: { status: "CHECKED", planned_checks: [], results: [] } })).toBe(
      false,
    );
  });
});

describe("the evidence level", () => {
  it("follows the axes as the status does: verified only for a VERIFIED action that succeeded", () => {
    expect(man({ evidence_level: "self_reported" })).toBe(false);
    expect(man({ evidence_level: null })).toBe(false);
    expect(rec({ evidence_level: "verified" })).toBe(false);
    // `observed` is what Levyrail saw: the last execution event is its own. A customer's report is
    // not (independent review 2 changed the test: an `observed` after a report is honest when a
    // read-back settled an unknown outcome, ADR-007 §2.4, so the report alone no longer decides).
    expect(rec({ evidence_level: "observed", events: reportedEvents })).toBe(false);
    expect(
      rec({
        evidence_level: "observed",
        events: reconciledEvents,
        // (the report that the events show: `unknown`, settled by the read-back)
        execution: {
          ...delegated.execution,
          report: { ...delegated.execution.report, outcome: "unknown" },
        },
      }),
    ).toBe(true);
    expect(rec({ evidence_level: "self_reported" })).toBe(true);
    // Reversal of an expectation of this unmerged branch (a reported action may have no level): the
    // report is the customer's word, which is `self_reported` at least (ADR-007 §2.8, review 2).
    expect(rec({ evidence_level: null })).toBe(false);
    expect(rec({ evidence_level: null, execution: { ...delegated.execution, report: null } })).toBe(
      false, // an outcome has an evidence level: the last event is Levyrail's own, or the customer's
    );
    // a verification status other than NOT_CHECKED needs execution SUCCEEDED
    const unknownReport = { ...delegated.execution.report, outcome: "unknown" };
    const failedExec = part("execution", {
      status: "UNKNOWN",
      report: unknownReport,
      closed_at: null, // an unknown outcome is open
      manual_check_required: true, // and waits for a person
    });
    expect(
      rec({ ...failedExec, verification: { status: "UNKNOWN", planned_checks: [], results: [] } }),
    ).toBe(false);
    expect(rec({ ...failedExec, evidence_level: "observed" })).toBe(false);
    expect(rec({ ...failedExec })).toBe(true);
    // (an open action has no close time: the review of 30/11)
    // (only a managed action is queued: independent review 2)
    const queued = {
      execution: { ...managed.execution, status: "QUEUED", closed_at: null, attempts: [] },
      verification: { status: "NOT_CHECKED", planned_checks: WP_PLAN, results: [] },
    };
    expect(man({ ...queued, evidence_level: "self_reported" })).toBe(false);
    expect(man({ ...queued, evidence_level: null })).toBe(true);
  });
});

describe("the verification", () => {
  const verification = (status: string, results: object[]) => ({
    verification: {
      status,
      // the plan of a test is the checks it shows: one of each (a real plan is the adapter's)
      planned_checks: [...new Set(results.map((r) => (r as { check: string }).check))],
      results,
    },
  });
  /** The same for a managed WordPress action, whose plan is always its two checks. */
  const wp = (status: string, results: object[]) => ({
    verification: { status, planned_checks: WP_PLAN, results },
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
    expect(man(wp("VERIFIED", pass))).toBe(true);
    expect(man(wp("VERIFIED", []))).toBe(false); // HTTP 200 from an executor is not verification
    expect(man(wp("VERIFIED", [pass[0], { ...pass[1], result: "unknown" }]))).toBe(false);
    expect(man(wp("VERIFIED", [pass[0], { ...pass[1], result: "fail" }]))).toBe(false);
    // Reversal of an expectation of this unmerged branch (C4 review of 30/11, F3): a managed
    // WordPress action plans both reads, so the read-back alone is not VERIFIED (hard rule 6).
    expect(man(wp("VERIFIED", [pass[0]]))).toBe(false);
  });

  it("has nothing to show before a check, a failing result when it failed, and none when unknown", () => {
    expect(rec(verification("NOT_CHECKED", [httpResult("pass")]))).toBe(false);
    // (a managed action that SUCCEEDED by its dispatch is `observed`, as the database says: 0024)
    expect(man({ ...wp("FAILED", failing), evidence_level: "observed" })).toBe(true);
    expect(man({ ...wp("FAILED", pass), evidence_level: "observed" })).toBe(false);
    expect(man({ ...wp("FAILED", []), evidence_level: "observed" })).toBe(false);
    expect(
      man({
        ...wp("UNKNOWN", [{ ...pass[0], result: "unknown" }]),
        evidence_level: "observed",
      }),
    ).toBe(true);
    // a verification cites at least one stored row (0015): UNKNOWN with none is no verification
    expect(man({ ...wp("UNKNOWN", []), evidence_level: "observed" })).toBe(false);
    expect(man({ ...wp("UNKNOWN", failing), evidence_level: "observed" })).toBe(false);
  });

  it("types the evidence of each check, and refuses an unknown check or a mixed-up one", () => {
    const bad = (r: object) => man(wp("VERIFIED", [r]));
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
          planned_checks: ["http_check"],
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
      "unrecognised", // a stored value this contract does not know (review of 30/11)
    ])
      expect(unknownWith(error), error).toBe(true);
    for (const error of ["boom", "", "Timeout"]) expect(unknownWith(error), error).toBe(false);
  });
});

describe("every part is strict", () => {
  it("refuses a member that no part of the receipt has", () => {
    const evidence = (extra: object) => ({ ...httpEvidence, ...extra });
    const verified = (r: object) => ({
      evidence_level: "verified",
      verification: { status: "VERIFIED", planned_checks: ["http_check"], results: [r] },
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
    expect(
      rec({ verification: { status: "NOT_CHECKED", planned_checks: [], results: [], extra: 1 } }),
    ).toBe(false);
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

  it("lists the events 1, 2, 3 with none missing, each with an actor of a known kind", () => {
    const [e1, e2, e3] = reportedEvents as [object, object, object];
    expect(rec({ events: [e1, e2, e3] })).toBe(true);
    expect(rec({ events: [e2, e1] })).toBe(false);
    expect(rec({ events: [e1, e1] })).toBe(false); // seq repeats
    // Reversal of an expectation of this unmerged branch (gaps in seq are fine): a gap hides an
    // event that was removed (spec rule 3: a later receipt is the earlier one plus events), and the
    // database numbers them max + 1 (independent review 2).
    expect(rec({ events: [{ ...e1, seq: 5 }, { ...e2, seq: 9 }, e3] })).toBe(false);
    expect(rec({ events: [e1, { ...e2, seq: 3 }, { ...e3, seq: 4 }] })).toBe(false);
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
      expect(rec({ events: [{ ...e1, ...bad }, e2, e3] }), JSON.stringify(bad)).toBe(false);
    expect(rec({ events: Array.from({ length: 1001 }, (_, i) => ({ ...e1, seq: i + 1 })) })).toBe(
      false,
    );
  });
});

// ---------------------------------------------------------------------------------------------
// The independent review of 30/11 (opus, fresh context): three blocking findings, five should-fix.
// Each case below was accepted by the schema before the fix.
// ---------------------------------------------------------------------------------------------

const withParts = (
  base: object,
  over: Record<string, object | null | string | number | boolean>,
) => ({
  ...base,
  ...over,
});
const auth = (status: string, approvalOver: object | null = approval) => ({
  authorization: { status, expires_at: T2, approval: approvalOver },
});
const notStarted = {
  status: "NOT_STARTED",
  closed_at: null,
  reconciliation_pending: false,
  manual_check_required: false,
  attempts: [],
  report: null,
  token: null,
};
const closedNotStarted = { ...notStarted, closed_at: T };
const releasedCost = {
  currency: "USD",
  lines: [
    {
      kind: "action",
      operation_id: ID,
      cost_status: "RELEASED",
      amount: money("0", "server_cap"),
      estimated: money("250000", "customer_estimate"),
      reserved: na("released"),
      metered: na("released"),
      reconciled: na("released"),
    },
  ],
  total: { state: "known", amount_micros: "0" },
};
const holdingCost = {
  currency: "USD",
  lines: [
    {
      kind: "action",
      operation_id: ID,
      cost_status: "RESERVED",
      amount: { state: "pending", reserved_micros: "250000" },
      estimated: money("250000", "customer_estimate"),
      reserved: money("250000", "customer_estimate"),
      metered: { state: "pending" },
      reconciled: na("later"),
    },
  ],
  total: { state: "pending", known_micros: "0" },
};
const allowPolicy = {
  version: 3,
  decision: "ALLOW",
  matched_rules: ["allow-orders"],
  document_hash: H2,
};
/** A person rejected it: nothing ran, nothing is held. */
const rejected = withParts(delegated, {
  evidence_level: null,
  ...auth("REJECTED", { ...approval, decision: "reject" }),
  execution: closedNotStarted,
  cost: releasedCost,
  events: delegated.events,
});
/** The policy allowed it, no person: authorized in the propose transaction. */
const allowed = withParts(delegated, { policy: allowPolicy, ...auth("AUTHORIZED", null) });
/** The policy denied it: final, nothing ran. */
const denied = withParts(delegated, {
  evidence_level: null,
  policy: { version: 3, decision: "DENY", matched_rules: ["no-admin"], document_hash: H2 },
  ...auth("DENIED", null),
  execution: closedNotStarted,
  cost: releasedCost,
  events: delegated.events,
});
/** Waiting for a person. */
const waiting = withParts(delegated, {
  evidence_level: null,
  ...auth("PENDING", null),
  execution: notStarted,
  cost: holdingCost,
  events: delegated.events,
});

describe("review: the authorization follows the decision, the approval and the execution (blocking 1)", () => {
  it("accepts the whole receipts of each way an action can stand", () => {
    for (const [name, r] of Object.entries({ rejected, allowed, denied, waiting }))
      expect(ok(ActionReceiptV1, r), name).toBe(true);
  });

  it("needs an approve row on this snapshot for an authorization that asked for one", () => {
    expect(rec(auth("AUTHORIZED", null))).toBe(false); // REQUIRE_APPROVAL, AUTHORIZED, nobody approved
    expect(rec(auth("AUTHORIZED", { ...approval, decision: "reject" }))).toBe(false);
    expect(rec(auth("INVALIDATED", null))).toBe(false);
  });

  it("is REJECTED exactly when the person rejected", () => {
    expect(ok(ActionReceiptV1, withParts(rejected, auth("REJECTED", approval)))).toBe(false); // approve row
    expect(ok(ActionReceiptV1, withParts(rejected, auth("REJECTED", null)))).toBe(false); // no row
    expect(
      ok(
        ActionReceiptV1,
        withParts(rejected, auth("CANCELLED", { ...approval, decision: "reject" })),
      ),
    ).toBe(false);
  });

  it("is PENDING only for a REQUIRE_APPROVAL that nobody has answered", () => {
    expect(ok(ActionReceiptV1, withParts(waiting, auth("PENDING", approval)))).toBe(false);
    expect(ok(ActionReceiptV1, withParts(waiting, { policy: allowPolicy }))).toBe(false);
  });

  it("is never PENDING or REJECTED when the policy allowed it", () => {
    expect(ok(ActionReceiptV1, withParts(allowed, auth("PENDING", null)))).toBe(false);
    expect(ok(ActionReceiptV1, withParts(allowed, auth("REJECTED", null)))).toBe(false);
    // withdrawn before it ran
    const withdrawn = {
      ...auth("CANCELLED", null),
      evidence_level: null,
      execution: closedNotStarted,
      cost: releasedCost,
      events: delegated.events,
    };
    expect(ok(ActionReceiptV1, withParts(allowed, withdrawn))).toBe(true);
  });

  it("starts to execute only once AUTHORIZED (migration 0028)", () => {
    for (const status of ["PENDING", "DENIED", "REJECTED", "EXPIRED", "CANCELLED", "INVALIDATED"]) {
      const approved = status === "PENDING" ? null : approval;
      for (const execution of ["DISPATCHING", "SUCCEEDED", "FAILED", "UNKNOWN"]) {
        expect(
          rec({
            ...auth(status, approved),
            execution: { ...delegated.execution, status: execution },
          }),
          `${status} then ${execution}`,
        ).toBe(false);
      }
    }
    expect(ok(ActionReceiptV1, withParts(denied, { execution: delegated.execution }))).toBe(false);
  });
});

describe("review: an http_check pass needs the status it expected (blocking 2)", () => {
  const pass = (evidence: object) =>
    ok(ActionReceiptV1, delegatedVerified({ results: [httpResult("pass", evidence)] }));
  const e = (over: object) => ({ ...httpEvidence, ...over });

  it("accepts the pass of the evidence of the spec", () => {
    expect(pass(httpEvidence)).toBe(true);
    // a body check that was not declared is null, and only then
    // (the approved snapshot of this one declares the status only: the evidence says what was
    // declared, independent review 4, finding 3)
    expect(
      ok(ActionReceiptV1, {
        ...delegatedVerified({
          results: [
            httpResult(
              "pass",
              e({
                expected: { status: 200, body_contains: false, body_sha256: false },
                checks: { status: true, body_contains: null, body_sha256: null },
              }),
            ),
          ],
        }),
        snapshot: snapshotOf({
          ...request,
          verification: { ...declaredCheck, expect: { status: 200 } },
        }),
      }),
    ).toBe(true);
    // (and the snapshot of this one declares both body checks)
    expect(
      ok(ActionReceiptV1, {
        ...delegatedVerified({
          results: [
            httpResult(
              "pass",
              e({
                expected: { status: 200, body_contains: true, body_sha256: true },
                checks: { status: true, body_contains: true, body_sha256: true },
              }),
            ),
          ],
        }),
        snapshot: snapshotOf({
          ...request,
          verification: {
            ...declaredCheck,
            expect: { status: 200, body_contains: "Order 1234", body_sha256: H1 },
          },
        }),
      }),
    ).toBe(true);
  });

  it("refuses a pass with no status check, or that did not see the status", () => {
    expect(
      pass(
        e({
          checks: { status: null, body_contains: null, body_sha256: null },
          expected: { status: 200, body_contains: false, body_sha256: false },
        }),
      ),
    ).toBe(false);
    expect(pass(e({ checks: { status: false, body_contains: true, body_sha256: null } }))).toBe(
      false,
    );
    expect(pass(e({ http_status: null }))).toBe(false);
    expect(pass(e({ final_url: null }))).toBe(false);
    expect(pass(e({ address_class: null }))).toBe(false);
    // 500 is not the 200 that was expected, whatever the check says
    expect(pass(e({ http_status: 500 }))).toBe(false);
  });

  it("refuses a pass that skipped a body check it declared, or invented one it did not", () => {
    expect(pass(e({ checks: { status: true, body_contains: null, body_sha256: null } }))).toBe(
      false,
    );
    expect(pass(e({ checks: { status: true, body_contains: true, body_sha256: true } }))).toBe(
      false,
    ); // sha256 not declared
  });

  it("keeps the status check honest in an unknown too: it is true only for the expected status", () => {
    expect(
      ok(
        ActionReceiptV1,
        delegatedVerified({
          status: "UNKNOWN",
          results: [
            httpResult(
              "unknown",
              e({
                http_status: 404,
                checks: { status: true, body_contains: null, body_sha256: null },
              }),
            ),
          ],
        }),
      ),
    ).toBe(false);
    expect(
      ok(
        ActionReceiptV1,
        delegatedVerified({
          status: "UNKNOWN",
          results: [
            httpResult(
              "unknown",
              e({
                http_status: 404,
                checks: { status: false, body_contains: null, body_sha256: null },
              }),
            ),
          ],
        }),
      ),
    ).toBe(true);
  });
});

/** A delegated action that ran and whose verification is `over` (a `VERIFIED` one by default). */
function delegatedVerified(over: { status?: string; results: object[]; planned?: string[] }) {
  const status = over.status ?? "VERIFIED";
  return {
    ...delegated,
    evidence_level: status === "VERIFIED" ? "verified" : "self_reported",
    verification: {
      status,
      planned_checks: over.planned ?? ["http_check"],
      results: over.results,
    },
  };
}

describe("review: a WordPress check passes only on its own evidence (blocking 3)", () => {
  const rest = (evidence: object, result = "pass") => ({
    result_id: ID,
    check: "rest_readback",
    result,
    checked_at: T,
    evidence,
  });
  const pub = (evidence: object, result = "pass") => ({
    result_id: ID2,
    check: "public_url",
    result,
    checked_at: T,
    evidence,
  });
  const verified = (r: object, p: object) =>
    ok(ActionReceiptV1, {
      ...managed,
      verification: {
        status: "VERIFIED",
        planned_checks: ["rest_readback", "public_url"],
        results: [r, p],
      },
    });

  it("accepts the two passes of the managed receipt", () => {
    expect(verified(rest(restEvidence), pub(publicEvidence))).toBe(true);
  });

  it("refuses a rest_readback pass with an error, no checks, or a check that failed", () => {
    expect(
      verified(rest({ ...restEvidence, error: "read_failed", checks: null }), pub(publicEvidence)),
    ).toBe(false);
    expect(verified(rest({ ...restEvidence, checks: null }), pub(publicEvidence))).toBe(false);
    for (const check of ["post_id", "published", "content"])
      expect(
        verified(
          rest({ ...restEvidence, checks: { ...restEvidence.checks, [check]: false } }),
          pub(publicEvidence),
        ),
        check,
      ).toBe(false);
    expect(verified(rest({ ...restEvidence, error: "read_failed" }), pub(publicEvidence))).toBe(
      false,
    );
  });

  it("refuses a public_url pass with an error, an error status, or a marker that is not true", () => {
    expect(
      verified(rest(restEvidence), pub({ ...publicEvidence, error: "timeout", http_status: null })),
    ).toBe(false);
    expect(verified(rest(restEvidence), pub({ ...publicEvidence, http_status: 404 }))).toBe(false);
    expect(verified(rest(restEvidence), pub({ ...publicEvidence, http_status: null }))).toBe(false);
    expect(verified(rest(restEvidence), pub({ ...publicEvidence, markers: null }))).toBe(false);
    for (const marker of [
      { postid_class: false, title: true },
      { postid_class: "other", title: true },
      { postid_class: true, title: false },
    ])
      expect(
        verified(rest(restEvidence), pub({ ...publicEvidence, markers: marker })),
        JSON.stringify(marker),
      ).toBe(false);
    // the database refuses a pass with no address class (migration 0015)
    expect(verified(rest(restEvidence), pub({ ...publicEvidence, address_class: null }))).toBe(
      false,
    );
  });
});

describe("review: VERIFIED is every planned check passing, as the database says (should-fix 4)", () => {
  const one = (result: object, planned: string[]) =>
    ok(ActionReceiptV1, delegatedVerified({ results: [result], planned }));

  it("carries the plan, a list of check names with no repeat, at most eight", () => {
    expect(ok(ActionReceiptV1, without(delegated.verification, "planned_checks"))).toBe(false);
    const withPlan = (planned_checks: unknown) =>
      rec({ verification: { ...delegated.verification, planned_checks } });
    expect(withPlan([])).toBe(true); // "this action cannot be verified"
    expect(withPlan(["http_check"])).toBe(true);
    expect(withPlan(["http_check", "http_check"])).toBe(false);
    expect(withPlan(["Http"])).toBe(false);
    expect(withPlan(Array.from({ length: 9 }, (_, i) => `c${String(i)}`))).toBe(false);
    expect(withPlan("http_check")).toBe(false);
  });

  it("needs every planned check to have a passing result, and a plan that is not empty", () => {
    expect(one(httpResult("pass"), ["http_check"])).toBe(true);
    expect(one(httpResult("pass"), [])).toBe(false); // nothing was planned: it cannot be VERIFIED
    expect(one(httpResult("pass"), ["http_check", "rest_readback"])).toBe(false); // one of two
    expect(one(httpResult("pass"), ["rest_readback"])).toBe(false); // the pass is not of a planned check
    // the managed plan is both WordPress checks: a public_url pass alone is not VERIFIED
    expect(
      ok(ActionReceiptV1, {
        ...managed,
        verification: {
          status: "VERIFIED",
          planned_checks: ["rest_readback", "public_url"],
          results: [managed.verification.results[1]],
        },
      }),
    ).toBe(false);
  });

  it("shows each result once", () => {
    const [a, b] = managed.verification.results;
    expect(
      ok(ActionReceiptV1, {
        ...managed,
        verification: {
          status: "VERIFIED",
          planned_checks: ["rest_readback", "public_url"],
          results: [a, { ...b, result_id: a?.result_id }],
        },
      }),
    ).toBe(false);
  });
});

describe("review: the rows of a verification are read as the database reads them (0015, 0034)", () => {
  // docs/lev-013/spec.md §5a: VERIFIED is every planned check with a pass, no row of a planned
  // check that is not a pass, and no `fail` anywhere; a row of a check that was not planned does
  // not count towards VERIFIED. An action with an empty plan takes no verification event at all,
  // and every verification event cites at least one row.
  /** A second row of the planned `http_check`. */
  const again = (result: string) => ({ ...httpResult(result), result_id: ID3 });
  /** An `http_check` that failed on a body check: positive evidence of a fail. */
  const httpFail = (id = ID2) => ({
    ...httpResult("fail", {
      ...httpEvidence,
      checks: { status: true, body_contains: false, body_sha256: null },
    }),
    result_id: id,
  });
  // rows of checks that a plan of `http_check` does not name
  const publicRow = (result: string) => ({
    ...managed.verification.results[1],
    result_id: ID3,
    result,
  });
  const restFail = {
    ...managed.verification.results[0],
    result_id: ID3,
    result: "fail",
    evidence: { ...restEvidence, checks: { post_id: true, published: false, content: true } },
  };
  const withStatus = (status: string, results: object[], planned = ["http_check"]) =>
    ok(ActionReceiptV1, delegatedVerified({ status, results, planned }));
  const verified = (results: object[], planned = ["http_check"]) =>
    withStatus("VERIFIED", results, planned);
  const unknown = (results: object[], planned = ["http_check"]) =>
    withStatus("UNKNOWN", results, planned);

  it("never shows an action with nothing planned as checked, failed or undecided", () => {
    for (const [status, row] of [
      ["VERIFIED", httpResult("pass")],
      ["FAILED", httpFail()],
      ["UNKNOWN", httpResult("unknown")],
    ] as const) {
      expect(withStatus(status, [row]), `${status} with a plan`).toBe(true); // the row is fine
      expect(withStatus(status, [row], []), `${status} with none`).toBe(false);
    }
    expect(withStatus("NOT_CHECKED", [], [])).toBe(true);
  });

  it("cites at least one row for every status but NOT_CHECKED", () => {
    for (const status of ["VERIFIED", "FAILED", "UNKNOWN"])
      expect(withStatus(status, []), status).toBe(false);
    expect(withStatus("NOT_CHECKED", [])).toBe(true);
  });

  it("does not let a pass hide another row of the same planned check", () => {
    expect(verified([httpResult("pass")])).toBe(true);
    expect(verified([httpResult("pass"), again("unknown")])).toBe(false);
    expect(verified([httpResult("pass"), httpFail(ID3)])).toBe(false);
    expect(verified([httpResult("pass"), again("pass")])).toBe(true); // two passes are two passes
  });

  it("does not count a row of a check that was not planned, and still refuses its failure", () => {
    expect(verified([httpResult("pass"), publicRow("unknown")])).toBe(true);
    expect(verified([httpResult("pass"), publicRow("pass")])).toBe(true);
    expect(verified([httpResult("pass"), restFail])).toBe(false);
  });

  it("has UNKNOWN only where VERIFIED is not supported, and a fail only as FAILED", () => {
    expect(unknown([httpResult("unknown")])).toBe(true);
    expect(unknown([httpResult("pass"), again("unknown")])).toBe(true); // a pass and an unknown
    expect(unknown([httpResult("pass")])).toBe(false); // every planned check passed: VERIFIED
    expect(unknown([httpResult("pass"), publicRow("unknown")])).toBe(false); // the same, a row outside the plan
    expect(unknown([httpFail()])).toBe(false);
    expect(withStatus("FAILED", [httpFail()])).toBe(true);
    // two planned checks, one of them passed: not VERIFIED, so UNKNOWN is honest
    const both = ["http_check", "public_url"];
    // Reversal of an expectation of this unmerged branch (independent review 4, finding 2): a
    // generic action plans the one http_check its snapshot declares; a WordPress read is never
    // in its plan, so this receipt is refused whatever its status.
    expect(unknown([httpResult("pass"), publicRow("unknown")], both)).toBe(false);
    expect(unknown([httpResult("pass"), publicRow("pass")], both)).toBe(false);
  });
});

describe("review: money is not held for an action that was refused or withdrawn (should-fix 5)", () => {
  it("shows no open line on a denied, rejected, expired, cancelled or invalidated action that never ran", () => {
    for (const status of ["DENIED", "REJECTED", "EXPIRED", "CANCELLED", "INVALIDATED"]) {
      const base =
        status === "DENIED"
          ? denied
          : status === "REJECTED"
            ? rejected
            : withParts(rejected, auth(status, status === "EXPIRED" ? null : approval));
      const policy = status === "DENIED" ? denied.policy : delegated.policy;
      const approvalFor =
        status === "REJECTED"
          ? { ...approval, decision: "reject" }
          : status === "DENIED" || status === "EXPIRED"
            ? null
            : approval;
      const shell = { ...base, policy, ...auth(status, approvalFor), evidence_level: null };
      if (status === "EXPIRED") (shell as { policy: object }).policy = delegated.policy;
      expect(ok(ActionReceiptV1, { ...shell, cost: releasedCost }), `${status} released`).toBe(
        true,
      );
      expect(ok(ActionReceiptV1, { ...shell, cost: holdingCost }), `${status} still holding`).toBe(
        false,
      );
    }
  });

  it("allows the hold of an action that waits or is authorized and has not run", () => {
    expect(ok(ActionReceiptV1, waiting)).toBe(true);
    expect(
      ok(
        ActionReceiptV1,
        withParts(delegated, {
          evidence_level: null,
          execution: notStarted,
          cost: holdingCost,
          events: delegated.events,
        }),
      ),
    ).toBe(true);
  });
});

describe("review: the customer's report and the token agree with the execution (should-fix 6)", () => {
  const exec = (over: object) => ({ ...delegated.execution, ...over });
  const reported = (outcome: string, extra: object = {}) => ({
    outcome,
    late: false,
    external_action_id: null,
    reported_at: T,
    ...extra,
  });

  it("shows the outcome that was reported as the status, and never as observed", () => {
    expect(rec({ execution: exec({ report: reported("succeeded") }) })).toBe(true);
    expect(
      rec({
        execution: exec({ status: "FAILED", report: reported("failed") }),
        evidence_level: "self_reported",
      }),
    ).toBe(true);
    expect(rec({ execution: exec({ status: "FAILED", report: reported("succeeded") }) })).toBe(
      false,
    );
    expect(rec({ execution: exec({ report: reported("failed") }) })).toBe(false);
    expect(
      rec({
        execution: exec({ status: "UNKNOWN", report: reported("succeeded") }),
        evidence_level: "self_reported",
      }),
    ).toBe(false);
    expect(rec({ evidence_level: "observed", events: reportedEvents })).toBe(false); // the customer's word is not what Levyrail saw
  });

  it("lets a late report differ: the action had already left DISPATCHING", () => {
    expect(
      rec({
        execution: exec({
          status: "UNKNOWN",
          closed_at: null,
          manual_check_required: true,
          report: reported("succeeded", { late: true }),
        }),
        evidence_level: "self_reported",
      }),
    ).toBe(true);
  });

  it("has a token once the action is past NOT_STARTED, and a report only with a token", () => {
    for (const status of ["DISPATCHING", "SUCCEEDED", "FAILED", "UNKNOWN"])
      expect(
        rec({ execution: exec({ status, token: null, report: null }), evidence_level: null }),
        status,
      ).toBe(false);
    expect(rec({ execution: exec({ report: reported("succeeded"), token: null }) })).toBe(false);
    // a token is issued as the action starts: NOT_STARTED has none
    expect(
      rec({ execution: exec({ status: "NOT_STARTED", report: null }), evidence_level: null }),
    ).toBe(false);
  });
});

describe("review: the rest of the shape (should-fix 7 and 8, notes 9 to 12)", () => {
  it("has a closed list of http_check errors with a catch-all, like the other two checks", () => {
    const failing = (error: string) =>
      ok(
        ActionReceiptV1,
        delegatedVerified({
          status: "UNKNOWN",
          results: [
            httpResult("unknown", {
              ...httpEvidence,
              error,
              http_status: null,
              checks: { status: null, body_contains: null, body_sha256: null },
            }),
          ],
        }),
      );
    expect(failing("unrecognised")).toBe(true);
    expect(failing("tls_failed")).toBe(false);
  });

  it("says why a policy denied what it could not read, and has an ALLOW cite a rule", () => {
    const unreadable = {
      version: 3,
      decision: "DENY",
      reason: "policy_unreadable",
      matched_rules: [],
      document_hash: H2,
    };
    expect(ok(ActionReceiptV1, withParts(denied, { policy: unreadable }))).toBe(true);
    expect(
      ok(ActionReceiptV1, withParts(denied, { policy: { ...unreadable, reason: "other" } })),
    ).toBe(false);
    // a reason belongs to the unreadable DENY only
    expect(rec({ policy: { ...delegated.policy, reason: "policy_unreadable" } })).toBe(false);
    expect(
      ok(ActionReceiptV1, withParts(allowed, { policy: { ...allowPolicy, matched_rules: [] } })),
    ).toBe(false);
  });

  it("has no close time before an outcome, and none for what is still open", () => {
    expect(
      ok(ActionReceiptV1, withParts(waiting, { execution: { ...notStarted, closed_at: T } })),
    ).toBe(false);
    expect(
      rec({
        execution: {
          ...delegated.execution,
          status: "DISPATCHING",
          closed_at: T,
          report: null,
          token: delegated.execution.token,
        },
        evidence_level: null,
      }),
    ).toBe(false);
  });

  it("puts the problem of an evidence level where the receipt has it", () => {
    // verification UNKNOWN on an action that did not succeed: the problem is in `verification`
    const r = ActionReceiptV1.safeParse({
      ...delegated,
      execution: {
        ...delegated.execution,
        status: "FAILED",
        report: { ...delegated.execution.report, outcome: "failed" },
      },
      verification: { status: "UNKNOWN", planned_checks: ["http_check"], results: [] },
    });
    expect(r.success).toBe(false);
    const paths = (r.success ? [] : r.error.issues).map((i) => i.path.join("."));
    expect(paths.some((p) => p.startsWith("status"))).toBe(false); // a receipt has no `status`
    expect(paths).toContain("verification.status");
  });

  it("states every time of an answer in UTC, the evidence's included", () => {
    const plus = "2026-12-10T12:00:00+02:00";
    expect(
      man({
        verification: {
          ...managed.verification,
          results: [
            { ...managed.verification.results[0], evidence: { ...restEvidence, fetched_at: plus } },
            managed.verification.results[1],
          ],
        },
      }),
    ).toBe(false);
    expect(
      man({
        verification: {
          ...managed.verification,
          results: [
            managed.verification.results[0],
            {
              ...managed.verification.results[1],
              evidence: { ...publicEvidence, fetched_at: plus },
            },
          ],
        },
      }),
    ).toBe(false);
    for (const [name, over] of Object.entries({
      "authorization.expires_at": {
        authorization: { ...delegated.authorization, expires_at: "tomorrow" },
      },
      "execution.closed_at": { execution: { ...delegated.execution, closed_at: "yesterday" } },
      "report.reported_at": {
        execution: {
          ...delegated.execution,
          report: { ...delegated.execution.report, reported_at: "x" },
        },
      },
      "token.expires_at": {
        execution: {
          ...delegated.execution,
          token: { ...delegated.execution.token, expires_at: plus },
        },
      },
    }))
      expect(rec(over), name).toBe(false);
  });

  it("matches the kind of target to the type of action, and bounds the free text of an event", () => {
    expect(rec({ type: "cms.publish_post" })).toBe(false); // a generic target of a CMS action
    expect(man({ type: "http.request" })).toBe(false); // a CMS target of another action
    const ev = delegated.events;
    expect(rec({ events: [{ ...ev[0], source: "" }] })).toBe(false);
    expect(rec({ events: [{ ...ev[0], source: "x".repeat(65) }] })).toBe(false);
    expect(rec({ events: [{ ...ev[0], reason: "x".repeat(501) }] })).toBe(false);
    expect(rec({ events: [{ ...ev[0], reason: undefined }] })).toBe(false);
    expect(rec({ events: [{ ...ev[0], actor: { kind: "user", id: null } }] })).toBe(false);
    expect(
      rec({
        authorization: {
          ...delegated.authorization,
          approval: { ...approval, approver: { user_id: ID, display_name: "" } },
        },
      }),
    ).toBe(false);
    expect(
      rec({
        authorization: {
          ...delegated.authorization,
          approval: { ...approval, approver: { user_id: ID, display_name: "x".repeat(201) } },
        },
      }),
    ).toBe(false);
  });

  it("holds the parts that no test held (found by mutation)", () => {
    expect(
      man({
        execution: {
          ...managed.execution,
          attempts: [{ attempt_no: 1, started_at: T, outcome: "maybe" }],
        },
      }),
    ).toBe(false);
    expect(rec({ execution: without(delegated.execution, "report") })).toBe(false);
    expect(
      rec({
        execution: { ...delegated.execution, report: without(delegated.execution.report, "late") },
      }),
    ).toBe(false);
    expect(rec({ snapshot: { ...delegated.snapshot, schema: "" } })).toBe(false);
    expect(rec({ snapshot: { ...delegated.snapshot, schema: "x".repeat(65) } })).toBe(false);
    expect(
      rec({
        target: { kind: "generic", host: "a".repeat(261), url: "https://api.example.com/x" },
      }),
    ).toBe(false);
    expect(
      man({
        verification: {
          ...managed.verification,
          results: [
            { ...managed.verification.results[0], checked_at: "yesterday" },
            managed.verification.results[1],
          ],
        },
      }),
    ).toBe(false);
    expect(
      ok(
        ActionReceiptV1,
        delegatedVerified({
          results: [{ ...httpResult("pass"), evidence: { ...httpEvidence, fetched_at: "now" } }],
        }),
      ),
    ).toBe(false);
  });
});

describe("review: the cases that mutation showed no test held", () => {
  // A queued action can still be withdrawn (0028); it is not closed until it is back at NOT_STARTED.
  // Reversal of an expectation of this unmerged branch: it was a delegated action, closed, which
  // the database never makes (only a managed action is queued; `closed_at` waits for NOT_STARTED).
  const queuedAndWithdrawn = {
    ...managed,
    ...auth("CANCELLED", approval),
    evidence_level: null,
    execution: { ...notStarted, status: "QUEUED", closed_at: null },
    verification: { status: "NOT_CHECKED", planned_checks: WP_PLAN, results: [] },
    events: delegated.events,
  };

  it("grounds INVALIDATED in the same decision as AUTHORIZED", () => {
    const invalidated = {
      ...waiting,
      ...auth("INVALIDATED", null),
      execution: closedNotStarted,
      cost: releasedCost,
    };
    expect(ok(ActionReceiptV1, invalidated)).toBe(false); // REQUIRE_APPROVAL, nobody approved
    expect(ok(ActionReceiptV1, { ...invalidated, ...auth("INVALIDATED", approval) })).toBe(true);
    expect(ok(ActionReceiptV1, { ...invalidated, policy: allowPolicy })).toBe(true);
  });

  it("lets a withdrawn action be queued, and holds nothing for it", () => {
    expect(ok(ActionReceiptV1, { ...queuedAndWithdrawn, cost: releasedCost })).toBe(true);
    for (const cost_status of ["RESERVED", "PENDING"])
      expect(
        ok(ActionReceiptV1, {
          ...queuedAndWithdrawn,
          cost: { ...holdingCost, lines: [{ ...holdingCost.lines[0], cost_status }] },
        }),
        cost_status,
      ).toBe(false);
  });

  it("has no token before the action starts, a late report only with one, and a report of unknown settled by a person", () => {
    const exec = delegated.execution;
    expect(
      rec({
        evidence_level: null,
        execution: { ...exec, status: "NOT_STARTED", closed_at: null, report: null },
      }),
    ).toBe(false); // a token before it started
    expect(
      rec({
        evidence_level: null,
        execution: { ...notStarted, report: { ...exec.report, late: true, outcome: "unknown" } },
      }),
    ).toBe(false); // a report of an action that never got a token
    for (const status of ["SUCCEEDED", "FAILED"])
      expect(
        rec({
          execution: { ...exec, status, report: { ...exec.report, outcome: "unknown" } },
          evidence_level: "self_reported",
        }),
        status,
      ).toBe(true); // a person settled it (§4.7)
  });

  it("takes the page of a public_url pass between 200 and 299, with no error", () => {
    const verified = (evidence: object) =>
      ok(ActionReceiptV1, {
        ...managed,
        verification: {
          ...managed.verification,
          results: [
            managed.verification.results[0],
            { ...managed.verification.results[1], evidence },
          ],
        },
      });
    expect(verified({ ...publicEvidence, http_status: 200 })).toBe(true);
    expect(verified({ ...publicEvidence, http_status: 299 })).toBe(true);
    expect(verified({ ...publicEvidence, http_status: 199 })).toBe(false);
    expect(verified({ ...publicEvidence, http_status: 300 })).toBe(false);
    expect(verified({ ...publicEvidence, error: "timeout" })).toBe(false); // an error alone
  });

  it("names no rule for a policy that could not be read", () => {
    const unreadable = {
      version: 3,
      decision: "DENY",
      reason: "policy_unreadable",
      matched_rules: [],
      document_hash: H2,
    };
    expect(
      ok(ActionReceiptV1, { ...denied, policy: { ...unreadable, matched_rules: ["r"] } }),
    ).toBe(false);
    expect(
      ok(ActionReceiptV1, { ...denied, policy: { ...unreadable, decision: "REQUIRE_APPROVAL" } }),
    ).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------
// The second independent review of 30/11 (opus, at 30076fd): one blocking finding, ten should-fix.
// Each case below was accepted by the schema before the fix (except the ones that say otherwise).
// ---------------------------------------------------------------------------------------------

describe("review 3: who saw the outcome (blocking 1, should-fix 5)", () => {
  const unknownReport = {
    outcome: "unknown",
    late: false,
    external_action_id: null,
    reported_at: T,
  };
  const afterReport = (over: object = {}, events: object[] = reconciledEvents) =>
    rec({
      execution: { ...delegated.execution, report: unknownReport, ...over },
      evidence_level: "observed",
      events,
    });

  it("accepts an observed result after a customer's report when a read-back settled it (ADR-007 §2.4)", () => {
    expect(afterReport()).toBe(true);
    // a late report: the token had expired, the action sat UNKNOWN, a read-back found the effect
    expect(
      afterReport(
        {
          report: { ...unknownReport, late: true },
          token: { ...delegated.execution.token, state: "expired" },
        },
        // (a late report moves nothing: the expiry of the token left DISPATCHING, ADR-007 §2.4)
        [
          reconciledEvents[0],
          reconciledEvents[1],
          {
            ...ev(3, "execution", "DISPATCHING", "UNKNOWN", "token_expiry"),
            reason: "token_expired",
          },
          reconciledEvents[3],
        ],
      ),
    ).toBe(true);
  });

  it("refuses observed when the last execution event is the customer's or an operator's", () => {
    expect(afterReport({}, reportedEvents)).toBe(false);
    const operator = [
      ...reconciledEvents.slice(0, 3),
      ev(4, "execution", "UNKNOWN", "SUCCEEDED", "operator", "user"),
    ];
    expect(afterReport({}, operator)).toBe(false);
    // and self_reported when Levyrail saw it is as wrong as observed when it did not
    expect(rec({ evidence_level: "self_reported", events: reconciledEvents })).toBe(false);
  });

  it("never lets a delegated action be observed as FAILED, or as SUCCEEDED by a dispatch", () => {
    const failed = { ...delegated.execution, status: "FAILED", report: null };
    const failedEvents = [
      ev(1, "authorization", "PENDING", "AUTHORIZED", "approval", "user"),
      ev(2, "execution", "NOT_STARTED", "DISPATCHING", "token"),
    ];
    for (const source of ["dispatch", "reconcile"])
      expect(
        rec({
          execution: failed,
          evidence_level: "observed",
          events: [...failedEvents, ev(3, "execution", "DISPATCHING", "FAILED", source)],
        }),
        source,
      ).toBe(false);
    const dispatched = [
      ...failedEvents,
      ev(3, "execution", "DISPATCHING", "SUCCEEDED", "dispatch"),
    ];
    expect(
      rec({
        execution: { ...delegated.execution, report: null },
        evidence_level: "observed",
        events: dispatched,
      }),
    ).toBe(false);
  });

  it("holds a FAILED managed action to the same rule", () => {
    const events = [
      ev(1, "authorization", "PENDING", "AUTHORIZED", "approval", "user"),
      ev(2, "execution", "NOT_STARTED", "QUEUED", "approval"),
      ev(3, "execution", "QUEUED", "DISPATCHING", "dispatch"),
      ev(4, "execution", "DISPATCHING", "FAILED", "dispatch"),
    ];
    const failed = {
      execution: {
        ...managed.execution,
        status: "FAILED",
        attempts: [{ attempt_no: 1, started_at: T, outcome: "failed" }],
      },
      verification: { status: "NOT_CHECKED", planned_checks: WP_PLAN, results: [] },
    };
    expect(man({ ...failed, evidence_level: "observed", events })).toBe(true);
    expect(man({ ...failed, evidence_level: "self_reported", events })).toBe(false);
  });

  it("keeps a managed dispatch observed", () => {
    const events = [
      ev(1, "authorization", "PENDING", "AUTHORIZED", "approval", "user"),
      ev(2, "execution", "NOT_STARTED", "QUEUED", "approval"),
      ev(3, "execution", "QUEUED", "DISPATCHING", "dispatch"),
      ev(4, "execution", "DISPATCHING", "SUCCEEDED", "dispatch"),
    ];
    const base = {
      verification: { status: "NOT_CHECKED", planned_checks: WP_PLAN, results: [] },
    };
    expect(man({ ...base, evidence_level: "observed", events })).toBe(true);
    expect(man({ ...base, evidence_level: "self_reported", events })).toBe(false);
  });
});

describe("review 3: closing, the flags of an unknown outcome and queueing (should-fix 1, 2, 4)", () => {
  const unknownManaged = (over: object) => ({
    execution: {
      ...managed.execution,
      status: "UNKNOWN",
      closed_at: null,
      manual_check_required: true,
      attempts: [{ attempt_no: 1, started_at: T, outcome: "unknown" }],
    },
    verification: { status: "NOT_CHECKED", planned_checks: WP_PLAN, results: [] },
    evidence_level: null,
    ...over,
  });
  const exec = (over: object) => ({ ...unknownManaged({}).execution, ...over });

  it("closes an action exactly when its execution concluded or it ended before it started", () => {
    expect(man(unknownManaged({}))).toBe(true);
    // an unknown outcome is never closed
    expect(man(unknownManaged({ execution: exec({ closed_at: T }) }))).toBe(false);
    // a concluded one always is
    expect(man({ execution: { ...managed.execution, closed_at: null } })).toBe(false);
    expect(
      rec({
        execution: {
          ...delegated.execution,
          status: "FAILED",
          closed_at: null,
          report: { ...delegated.execution.report, outcome: "failed" },
        },
      }),
    ).toBe(false);
    // one that ended before it started, too
    expect(
      ok(ActionReceiptV1, { ...rejected, execution: { ...closedNotStarted, closed_at: null } }),
    ).toBe(false);
    expect(
      ok(ActionReceiptV1, { ...denied, execution: { ...closedNotStarted, closed_at: null } }),
    ).toBe(false);
    expect(ok(ActionReceiptV1, rejected)).toBe(true);
    // a queued action that was withdrawn is not closed yet; a waiting one is not either
    expect(ok(ActionReceiptV1, { ...waiting, execution: { ...notStarted, closed_at: T } })).toBe(
      false,
    );
  });

  it("says exactly one of reconciliation or manual check when the outcome is unknown, and neither otherwise", () => {
    expect(
      man(
        unknownManaged({
          execution: exec({ reconciliation_pending: true, manual_check_required: false }),
        }),
      ),
    ).toBe(true);
    expect(
      man(
        unknownManaged({
          execution: exec({ reconciliation_pending: false, manual_check_required: false }),
        }),
      ),
    ).toBe(false);
    expect(
      man(
        unknownManaged({
          execution: exec({ reconciliation_pending: true, manual_check_required: true }),
        }),
      ),
    ).toBe(false);
    for (const flag of ["reconciliation_pending", "manual_check_required"])
      expect(man({ execution: { ...managed.execution, [flag]: true } }), flag).toBe(false);
  });

  it("queues only an authorized, managed action, and lets a withdrawn one stay queued", () => {
    const queued = (authz: object, over: object = {}) => ({
      ...auth("AUTHORIZED", approval),
      ...authz,
      execution: { ...notStarted, status: "QUEUED" },
      verification: { status: "NOT_CHECKED", planned_checks: WP_PLAN, results: [] },
      evidence_level: null,
      ...over,
    });
    expect(man(queued({}))).toBe(true);
    for (const status of ["CANCELLED", "EXPIRED", "INVALIDATED"])
      expect(man(queued(auth(status, approval))), status).toBe(true);
    for (const status of ["PENDING", "DENIED", "REJECTED"])
      expect(
        man(
          queued(auth(status, status === "REJECTED" ? { ...approval, decision: "reject" } : null)),
        ),
        status,
      ).toBe(false);
    // a delegated action is never queued (events that say so, or it is refused for its chain alone)
    const delegatedQueue = [
      ev(1, "authorization", "PENDING", "AUTHORIZED", "approval", "user"),
      ev(2, "execution", "NOT_STARTED", "QUEUED", "approval"),
    ];
    expect(rec({ ...queued({}), events: delegatedQueue })).toBe(false);
    expect(man({ ...queued({}), events: delegatedQueue })).toBe(true);
  });
});

describe("review 3: the events are the chain behind the statuses (should-fix 3)", () => {
  const chain = reportedEvents;
  it("takes the events as they are: 1, 2, 3 and each axis from its first status to where it is", () => {
    expect(rec({ events: chain })).toBe(true);
    // a hole where an event was removed, or a list that does not start at 1
    expect(rec({ events: [chain[0], { ...chain[1], seq: 3 }, { ...chain[2], seq: 4 }] })).toBe(
      false,
    );
    expect(rec({ events: chain.map((e, i) => ({ ...e, seq: i + 9 })) })).toBe(false);
    // no events for an action that executed, or fewer than the statuses need
    expect(rec({ events: [] })).toBe(false);
    expect(rec({ events: chain.slice(0, 2) })).toBe(false);
    // events that contradict the statuses
    expect(
      rec({ events: [ev(1, "authorization", "PENDING", "DENIED", "policy"), chain[1], chain[2]] }),
    ).toBe(false);
    expect(
      rec({ events: [chain[0], chain[1], ev(3, "execution", "DISPATCHING", "FAILED", "report")] }),
    ).toBe(false);
    expect(
      rec({ events: [...chain, ev(4, "verification", "NOT_CHECKED", "VERIFIED", "verifier")] }),
    ).toBe(false);
    // an event that does not leave where its axis was
    expect(
      rec({ events: [chain[0], ev(2, "execution", "QUEUED", "DISPATCHING", "token"), chain[2]] }),
    ).toBe(false);
    // a status that is none of the axis' own, passed through by two events that agree
    expect(
      rec({
        events: [
          ev(1, "authorization", "PENDING", "BOGUS", "approval", "user"),
          ev(2, "authorization", "BOGUS", "AUTHORIZED", "approval", "user"),
          chain[1],
          chain[2],
        ].map((e, i) => ({ ...e, seq: i + 1 })),
      }),
    ).toBe(false);
    // a status of another axis, or none
    expect(
      rec({ events: [chain[0], ev(2, "execution", "NOT_STARTED", "VERIFIED", "token"), chain[2]] }),
    ).toBe(false);
    expect(
      rec({ events: [{ ...chain[0], from: "x".repeat(5_000_000) }, chain[1], chain[2]] }),
    ).toBe(false);
  });

  it("starts a waiting action with no event, and ends each axis where the receipt shows it", () => {
    expect(ok(ActionReceiptV1, waiting)).toBe(true);
    expect(ok(ActionReceiptV1, { ...waiting, events: reportedEvents })).toBe(false);
  });
});

describe("review 3: the customer's report, the token and the attempts agree (should-fix 7, notes)", () => {
  const report = delegated.execution.report;
  it("redeems the token at a report, and never leaves a late report DISPATCHING", () => {
    expect(
      rec({
        execution: {
          ...delegated.execution,
          token: { ...delegated.execution.token, state: "live" },
        },
      }),
    ).toBe(false);
    const lateWhileDispatching = {
      ...delegated.execution,
      status: "DISPATCHING",
      closed_at: null,
      report: { ...report, late: true },
      token: { ...delegated.execution.token, state: "expired" },
    };
    // (a report is the customer's word, so a level; an action that has not concluded has none)
    expect(rec({ execution: lateWhileDispatching, evidence_level: "self_reported" })).toBe(false);
    expect(rec({ execution: lateWhileDispatching, evidence_level: null })).toBe(false);
    // an unknown outcome that was reported on, without a level
    const unknownAfterReport = {
      ...delegated.execution,
      status: "UNKNOWN",
      closed_at: null,
      manual_check_required: true,
      report: { ...report, late: true },
      token: { ...delegated.execution.token, state: "expired" },
    };
    expect(rec({ execution: unknownAfterReport, evidence_level: "self_reported" })).toBe(true);
    expect(rec({ execution: unknownAfterReport, evidence_level: null })).toBe(false);
  });

  it("issues a token before it expires", () => {
    const token = (issued_at: string, expires_at: string) => ({
      ...delegated.execution.token,
      issued_at,
      expires_at,
    });
    expect(rec({ execution: { ...delegated.execution, token: token(T2, T) } })).toBe(false);
    expect(rec({ execution: { ...delegated.execution, token: token(T, T) } })).toBe(false);
    expect(rec({ execution: { ...delegated.execution, token: token(T, T2) } })).toBe(true);
  });

  it("numbers the attempts of a managed action in order", () => {
    const attempts = (...nos: number[]) =>
      nos.map((attempt_no) => ({ attempt_no, started_at: T, outcome: "succeeded" }));
    expect(man({ execution: { ...managed.execution, attempts: attempts(1) } })).toBe(true);
    // Reversal of an expectation of this unmerged branch (C4 review of 30/11, F1; `1, 2` was
    // accepted): the one attempt is number 1, and there is never a second (hard rule 5).
    expect(man({ execution: { ...managed.execution, attempts: attempts(2) } })).toBe(false);
    expect(man({ execution: { ...managed.execution, attempts: attempts(1, 2) } })).toBe(false);
    expect(man({ execution: { ...managed.execution, attempts: attempts(2, 2) } })).toBe(false);
    expect(man({ execution: { ...managed.execution, attempts: attempts(3, 1) } })).toBe(false);
  });

  it("shows no name or reason that a reader would see other than as it is stored", () => {
    const person = (display_name: string) => ({
      ...approval,
      approver: { ...approval.approver, display_name },
    });
    for (const bad of ["Ada\u0000", "Ada\u202eEvil", " ", "", "x".repeat(201)])
      expect(rec(auth("AUTHORIZED", person(bad))), JSON.stringify(bad)).toBe(false);
    expect(rec(auth("AUTHORIZED", person("Ada Łukasiewicz")))).toBe(true);
    const [e1, e2, e3] = reportedEvents as [object, object, object];
    for (const reason of ["a\u0000b", "\u202e", "x".repeat(501)])
      expect(rec({ events: [{ ...e1, reason }, e2, e3] }), JSON.stringify(reason)).toBe(false);
    expect(rec({ events: [{ ...e1, reason: "confirmed_not_written" }, e2, e3] })).toBe(true);
  });
});

describe("review 3: a WordPress check passes and fails on its own evidence (should-fix 6)", () => {
  const withResults = (
    rest: object,
    publicRow: object = managed.verification.results[1] as object,
  ) =>
    man({
      verification: {
        ...managed.verification,
        results: [{ ...managed.verification.results[0], ...rest }, publicRow],
      },
    });
  const evidence = (over: object) => ({ evidence: { ...restEvidence, ...over } });

  it("passes only for this post, published, with the content that was approved", () => {
    expect(withResults({})).toBe(true);
    expect(withResults(evidence({ status: "draft" }))).toBe(false);
    expect(withResults(evidence({ status: null }))).toBe(false);
    expect(withResults(evidence({ post_id: "43" }))).toBe(false); // another post than the target's "42"
    expect(withResults(evidence({ post_id: null }))).toBe(false);
    expect(withResults(evidence({ content_hash: H2 }))).toBe(false); // not the approved content
    expect(withResults(evidence({ expected_content_hash: null, content_hash: null }))).toBe(false);
    expect(withResults(evidence({ expected_content_hash: H2 }))).toBe(false);
  });

  it("fails only as positive evidence: a read with no error and a check that is false", () => {
    const failing = (over: object) => ({
      result: "fail",
      evidence: { ...restEvidence, ...over },
    });
    const wrongContent = {
      content_hash: H2,
      checks: { post_id: true, published: true, content: false },
    };
    expect(failing(wrongContent).result).toBe("fail");
    const planned = { planned_checks: ["rest_readback", "public_url"] };
    const rest = (r: object) =>
      ok(ActionReceiptV1, {
        ...managed,
        verification: {
          ...managed.verification,
          ...planned,
          status: "FAILED",
          results: [{ ...managed.verification.results[0], ...r }],
        },
        evidence_level: "observed",
      });
    expect(rest(failing(wrongContent))).toBe(true);
    expect(rest(failing({}))).toBe(false); // every check true: that is a pass
    expect(rest(failing({ ...wrongContent, error: "read_failed" }))).toBe(false);
    expect(rest(failing({ ...wrongContent, checks: null }))).toBe(false);
  });

  it("fails a public_url only on the markers of another post, from a 2xx page, with no error", () => {
    const publicFail = (over: object) => ({
      ...managed.verification.results[1],
      result: "fail",
      evidence: { ...publicEvidence, ...over },
    });
    const run = (row: object) =>
      ok(ActionReceiptV1, {
        ...managed,
        verification: { ...managed.verification, status: "FAILED", results: [row] },
        evidence_level: "observed",
      });
    const other = { markers: { postid_class: "other", title: true } };
    expect(run(publicFail(other))).toBe(true);
    expect(run(publicFail({}))).toBe(false); // both markers true is a pass
    expect(run(publicFail({ markers: { postid_class: false, title: true } }))).toBe(false); // unknown, not a fail
    expect(run(publicFail({ ...other, http_status: 404 }))).toBe(false);
    expect(run(publicFail({ ...other, http_status: null }))).toBe(false);
    expect(run(publicFail({ ...other, error: "timeout" }))).toBe(false);
    expect(run(publicFail({ markers: null }))).toBe(false);
  });
});

describe("review 3: what the contract does not know yet, and what is too deep", () => {
  it("refuses a check it has no evidence type for, rather than showing it unverified (fail closed)", () => {
    const dns = {
      result_id: ID,
      check: "dns_check",
      result: "pass",
      checked_at: T,
      evidence: { ok: true },
    };
    expect(
      rec({
        verification: { status: "VERIFIED", planned_checks: ["dns_check"], results: [dns] },
        evidence_level: "verified",
      }),
    ).toBe(false);
  });

  it("never throws on a snapshot content that is too deep, too big or not JSON", () => {
    const nested = (depth: number): unknown => {
      let v: unknown = "leaf";
      for (let i = 0; i < depth; i++) v = { a: v };
      return v;
    };
    const content = (c: unknown) => ({ snapshot: { ...delegated.snapshot, content: c } });
    expect(rec(content(nested(30)))).toBe(true);
    expect(rec(content(nested(31)))).toBe(true); // 32 levels with the leaf: the limit
    expect(rec(content(nested(32)))).toBe(false);
    expect(rec(content(nested(40)))).toBe(false);
    expect(() =>
      ActionReceiptV1.safeParse({ ...delegated, ...content(nested(100_000)) }),
    ).not.toThrow();
    expect(rec(content(nested(100_000)))).toBe(false);
    let array: unknown = [];
    for (let i = 0; i < 100_000; i++) array = [array];
    expect(() => ActionReceiptV1.safeParse({ ...delegated, ...content(array) })).not.toThrow();
    expect(rec(content(array))).toBe(false);
    expect(rec(content("x".repeat(1_048_577)))).toBe(false);
    expect(rec(content(Array.from({ length: 100_001 }, () => 1)))).toBe(false);
    for (const bad of [
      undefined,
      () => 1,
      Number.NaN,
      Infinity,
      1n,
      new Date(),
      Symbol("x"),
      new Map(),
    ])
      expect(rec(content(bad)), typeof bad).toBe(false);
    for (const good of [null, true, 0, -1.5, "text", [], {}, { a: [1, { b: null }] }])
      expect(rec(content(good)), JSON.stringify(good)).toBe(true);
  });
});

// C4's review of #394 at a79bd88 (30/11): the receipt is audit evidence, so a receipt whose events
// tell a history the database refuses is not a receipt. Each case below was accepted before.
describe("review 4: the events are a history the database accepted (C4 F1, F2; hard rules 4, 5, 6)", () => {
  const approved = ev(1, "authorization", "PENDING", "AUTHORIZED", "approval", "user");
  const queued = ev(2, "execution", "NOT_STARTED", "QUEUED", "approval", "user");
  const dispatching = ev(3, "execution", "QUEUED", "DISPATCHING", "dispatch");
  const attempt = (outcome: string | null, attempt_no = 1) => ({
    attempt_no,
    started_at: T,
    outcome,
  });
  const unchecked = { status: "NOT_CHECKED", planned_checks: WP_PLAN, results: [] };
  /** A managed action in `status`, with these attempts and events. */
  const run = (status: string, attempts: object[], events: object[], over: object = {}) =>
    man({
      evidence_level: status === "SUCCEEDED" || status === "FAILED" ? "observed" : null,
      execution: {
        ...managed.execution,
        status,
        closed_at: status === "SUCCEEDED" || status === "FAILED" ? T : null,
        reconciliation_pending: status === "UNKNOWN",
        attempts,
      },
      verification: unchecked,
      events,
      ...over,
    });
  const to = (seq: number, from: string, status: string, source: string) =>
    ev(seq, "execution", from, status, source);
  const person = (seq: number, from: string, status: string, reason: string | null) => ({
    ...ev(seq, "execution", from, status, "operator", "user"),
    reason,
  });

  it("accepts the histories the database writes", () => {
    const start = [approved, queued, dispatching];
    expect(run("DISPATCHING", [attempt(null)], start)).toBe(true);
    expect(
      run(
        "SUCCEEDED",
        [attempt("succeeded")],
        [...start, to(4, "DISPATCHING", "SUCCEEDED", "dispatch")],
      ),
    ).toBe(true);
    expect(
      run("FAILED", [attempt("failed")], [...start, to(4, "DISPATCHING", "FAILED", "dispatch")]),
    ).toBe(true);
    expect(
      run("UNKNOWN", [attempt("unknown")], [...start, to(4, "DISPATCHING", "UNKNOWN", "dispatch")]),
    ).toBe(true);
    // the worker was lost: nobody recorded an outcome for the attempt (`claim_jobs`, 0014)
    const lost = [...start, to(4, "DISPATCHING", "UNKNOWN", "claim_jobs")];
    expect(run("UNKNOWN", [attempt(null)], lost)).toBe(true);
    // a read-back found the effect; a person recorded that nothing was written
    expect(
      run("SUCCEEDED", [attempt(null)], [...lost, to(5, "UNKNOWN", "SUCCEEDED", "reconcile")]),
    ).toBe(true);
    expect(
      run(
        "FAILED",
        [attempt("unknown")],
        [
          ...start,
          to(4, "DISPATCHING", "UNKNOWN", "dispatch"),
          person(5, "UNKNOWN", "FAILED", "confirmed_not_written"),
        ],
        { evidence_level: "self_reported" },
      ),
    ).toBe(true);
    // queued, invalidated, taken off the queue
    expect(
      man({
        ...auth("INVALIDATED", approval),
        evidence_level: null,
        execution: { ...notStarted, closed_at: T },
        verification: unchecked,
        events: [
          approved,
          queued,
          ev(3, "authorization", "AUTHORIZED", "INVALIDATED", "snapshot"),
          ev(4, "execution", "QUEUED", "NOT_STARTED", "snapshot"),
        ],
      }),
    ).toBe(true);
    // verified, then a later read could not decide
    expect(
      man({
        evidence_level: "observed",
        verification: {
          ...managed.verification,
          status: "UNKNOWN",
          results: [
            managed.verification.results[0],
            { ...managed.verification.results[1], result: "unknown" },
          ],
        },
        events: [
          ...start,
          to(4, "DISPATCHING", "SUCCEEDED", "dispatch"),
          ev(5, "verification", "NOT_CHECKED", "VERIFIED", "verifier"),
          ev(6, "verification", "VERIFIED", "UNKNOWN", "verifier"),
        ],
      }),
    ).toBe(true);
  });

  it("never shows a second attempt, or an UNKNOWN outcome settled by a resend (hard rule 5)", () => {
    const start = [approved, queued, dispatching];
    const unknown = [...start, to(4, "DISPATCHING", "UNKNOWN", "dispatch")];
    // the shape of an automatic resend: attempt 2 succeeded after attempt 1 was unknown
    expect(
      run(
        "SUCCEEDED",
        [attempt("unknown"), attempt("succeeded", 2)],
        [...unknown, to(5, "UNKNOWN", "SUCCEEDED", "dispatch")],
      ),
    ).toBe(false);
    // UNKNOWN is left only by a read-back that found the effect, or by a person's decision
    for (const source of ["dispatch", "report", "token", "claim_jobs", "operator", "timer"])
      expect(
        run("SUCCEEDED", [attempt("unknown")], [...unknown, to(5, "UNKNOWN", "SUCCEEDED", source)]),
        source,
      ).toBe(false);
    expect(
      run(
        "SUCCEEDED",
        [attempt("unknown")],
        [...unknown, to(5, "UNKNOWN", "SUCCEEDED", "reconcile")],
      ),
    ).toBe(true);
    // a read-back never concludes FAILED (0014), and a person's FAILED names the person and why
    const failed = (last: object) =>
      run("FAILED", [attempt("unknown")], [...unknown, last], { evidence_level: "self_reported" });
    expect(failed(person(5, "UNKNOWN", "FAILED", "confirmed_not_written"))).toBe(true);
    expect(failed(to(5, "UNKNOWN", "FAILED", "reconcile"))).toBe(false);
    expect(failed(to(5, "UNKNOWN", "FAILED", "operator"))).toBe(false); // the system is no person
    expect(failed(person(5, "UNKNOWN", "FAILED", null))).toBe(false);
    expect(failed(person(5, "UNKNOWN", "FAILED", "confirmed_executed"))).toBe(false);
    // a managed action is not settled SUCCEEDED by a person's word (ADR-007 §2.4: delegated only)
    expect(
      run(
        "SUCCEEDED",
        [attempt("unknown")],
        [...unknown, person(5, "UNKNOWN", "SUCCEEDED", "confirmed_executed")],
        {
          evidence_level: "self_reported",
        },
      ),
    ).toBe(false);
    // back into the queue or the dispatch after an outcome
    expect(
      run(
        "DISPATCHING",
        [attempt("unknown")],
        [...unknown, to(5, "UNKNOWN", "DISPATCHING", "dispatch")],
      ),
    ).toBe(false);
    expect(
      run("QUEUED", [attempt("unknown")], [...unknown, to(5, "UNKNOWN", "QUEUED", "dispatch")]),
    ).toBe(false);
  });

  it("holds the attempt to the dispatch: one, numbered 1, recorded before the call, with its outcome", () => {
    const start = [approved, queued, dispatching];
    const done = [...start, to(4, "DISPATCHING", "SUCCEEDED", "dispatch")];
    expect(run("SUCCEEDED", [attempt("succeeded", 3), attempt("succeeded", 7)], done)).toBe(false);
    expect(run("SUCCEEDED", [attempt("succeeded", 3)], done)).toBe(false);
    expect(run("SUCCEEDED", [], done)).toBe(false); // dispatched with no attempt on record
    expect(run("SUCCEEDED", [attempt("failed")], done)).toBe(false);
    expect(run("SUCCEEDED", [attempt(null)], done)).toBe(false);
    expect(run("DISPATCHING", [], start)).toBe(false);
    expect(run("DISPATCHING", [attempt("succeeded")], start)).toBe(false);
    // an attempt before the dispatch
    expect(run("QUEUED", [attempt(null)], [approved, queued])).toBe(false);
    expect(run("QUEUED", [], [approved, queued])).toBe(true);
    // a lost worker recorded nothing; a dispatch that ended says how
    const lost = [...start, to(4, "DISPATCHING", "UNKNOWN", "claim_jobs")];
    expect(run("UNKNOWN", [attempt("unknown")], lost)).toBe(false);
    expect(
      run("UNKNOWN", [attempt(null)], [...start, to(4, "DISPATCHING", "UNKNOWN", "dispatch")]),
    ).toBe(false);
    // only the dispatch concludes a managed dispatch; a lost worker never guesses an outcome
    expect(
      run(
        "SUCCEEDED",
        [attempt(null)],
        [...start, to(4, "DISPATCHING", "SUCCEEDED", "claim_jobs")],
      ),
    ).toBe(false);
    expect(
      run(
        "SUCCEEDED",
        [attempt("succeeded")],
        [...start, to(4, "DISPATCHING", "SUCCEEDED", "report")],
      ),
    ).toBe(false);
  });

  it("refuses a step the execution axis does not have", () => {
    expect(run("SUCCEEDED", [], [approved, to(2, "NOT_STARTED", "SUCCEEDED", "dispatch")])).toBe(
      false,
    );
    expect(
      run(
        "DISPATCHING",
        [attempt(null)],
        [approved, to(2, "NOT_STARTED", "DISPATCHING", "dispatch")],
      ),
    ).toBe(false);
    expect(
      run(
        "SUCCEEDED",
        [attempt("succeeded")],
        [approved, queued, to(3, "QUEUED", "SUCCEEDED", "dispatch")],
      ),
    ).toBe(false);
    // a delegated action is never queued, and starts only by its token
    expect(
      rec({
        events: [
          reportedEvents[0],
          ev(2, "execution", "NOT_STARTED", "DISPATCHING", "dispatch"),
          reportedEvents[2],
        ],
      }),
    ).toBe(false);
  });

  it("executes nothing before it is authorized, and withdraws nothing after dispatch (hard rule 4)", () => {
    const done = to(0, "DISPATCHING", "SUCCEEDED", "dispatch");
    const renumber = (events: object[]) => events.map((e, i) => ({ ...e, seq: i + 1 }));
    const story = (events: object[], over: object = {}) =>
      run("SUCCEEDED", [attempt("succeeded")], renumber(events), over);
    expect(story([approved, queued, dispatching, done])).toBe(true);
    // the same events, executed first and approved last
    expect(story([queued, dispatching, done, approved])).toBe(false);
    expect(story([queued, approved, dispatching, done])).toBe(false);
    // authorized, back to PENDING, authorized again
    expect(
      story([
        approved,
        ev(0, "authorization", "AUTHORIZED", "PENDING", "approval", "user"),
        ev(0, "authorization", "PENDING", "AUTHORIZED", "approval", "user"),
        queued,
        dispatching,
        done,
      ]),
    ).toBe(false);
    // dispatched while the authorization was withdrawn
    expect(
      run(
        "DISPATCHING",
        [attempt(null)],
        renumber([
          approved,
          queued,
          ev(0, "authorization", "AUTHORIZED", "CANCELLED", "api", "user"),
          dispatching,
        ]),
        auth("CANCELLED", approval),
      ),
    ).toBe(false);
    // withdrawn after the dispatch began
    expect(
      run(
        "DISPATCHING",
        [attempt(null)],
        renumber([
          approved,
          queued,
          dispatching,
          ev(0, "authorization", "AUTHORIZED", "CANCELLED", "api", "user"),
        ]),
        auth("CANCELLED", approval),
      ),
    ).toBe(false);
    // nothing but a verification follows a closed action
    expect(
      ok(ActionReceiptV1, {
        ...rejected,
        events: [
          ev(1, "authorization", "PENDING", "REJECTED", "approval", "user"),
          ev(2, "authorization", "REJECTED", "REJECTED", "approval", "user"),
        ],
      }),
    ).toBe(false);
  });

  it("lets only the policy decide its own ALLOW and DENY, and only a person the rest", () => {
    const start = ev(2, "execution", "NOT_STARTED", "DISPATCHING", "token");
    const reported = ev(3, "execution", "DISPATCHING", "SUCCEEDED", "report");
    const by = (first: object, over: object) =>
      ok(ActionReceiptV1, { ...over, events: [first, start, reported] });
    const byPolicy = ev(1, "authorization", "PENDING", "AUTHORIZED", "policy");
    const byPerson = ev(1, "authorization", "PENDING", "AUTHORIZED", "approval", "user");
    expect(by(byPolicy, allowed)).toBe(true);
    expect(by(byPerson, delegated)).toBe(true);
    // an ALLOW that a person's approval event authorized; a policy event as a person
    expect(by(byPerson, allowed)).toBe(false);
    expect(by(ev(1, "authorization", "PENDING", "AUTHORIZED", "policy", "user"), allowed)).toBe(
      false,
    );
    // a REQUIRE_APPROVAL the policy authorized, or the system approved
    expect(by(byPolicy, delegated)).toBe(false);
    expect(by(ev(1, "authorization", "PENDING", "AUTHORIZED", "approval"), delegated)).toBe(false);
    // a DENY by anything but the policy, as the system
    const deny = (first: object) => ok(ActionReceiptV1, { ...denied, events: [first] });
    expect(deny(ev(1, "authorization", "PENDING", "DENIED", "policy"))).toBe(true);
    expect(deny(ev(1, "authorization", "PENDING", "DENIED", "approval", "user"))).toBe(false);
    expect(deny(ev(1, "authorization", "PENDING", "DENIED", "policy", "user"))).toBe(false);
    // an ALLOW ends CANCELLED only after its AUTHORIZED, never in place of it
    const cancelledAllow = {
      ...allowed,
      ...auth("CANCELLED", null),
      execution: closedNotStarted,
      evidence_level: null,
      cost: releasedCost,
    };
    expect(
      ok(ActionReceiptV1, {
        ...cancelledAllow,
        events: [byPolicy, ev(2, "authorization", "AUTHORIZED", "CANCELLED", "api", "agent")],
      }),
    ).toBe(true);
    expect(
      ok(ActionReceiptV1, {
        ...cancelledAllow,
        events: [ev(1, "authorization", "PENDING", "CANCELLED", "api", "agent")],
      }),
    ).toBe(false);
  });

  it("verifies nothing before the execution SUCCEEDED (hard rule 6)", () => {
    const start = [approved, queued, dispatching];
    const done = to(0, "DISPATCHING", "SUCCEEDED", "dispatch");
    const verified = ev(0, "verification", "NOT_CHECKED", "VERIFIED", "verifier");
    const renumber = (events: object[]) => events.map((e, i) => ({ ...e, seq: i + 1 }));
    expect(man({ events: renumber([...start, done, verified]) })).toBe(true);
    expect(man({ events: renumber([...start, verified, done]) })).toBe(false);
    expect(man({ events: renumber([verified, ...start, done]) })).toBe(false);
    // not a status a verification event sets
    expect(
      man({
        events: renumber([
          ...start,
          done,
          verified,
          ev(0, "verification", "VERIFIED", "NOT_CHECKED", "verifier"),
        ]),
        verification: unchecked,
        evidence_level: "observed",
      }),
    ).toBe(false);
  });

  it("leaves a delegated dispatch by the report or the expiry of the token, and UNKNOWN by a read-back or a person", () => {
    const start = [reportedEvents[0], reportedEvents[1]];
    const expired = {
      ...ev(3, "execution", "DISPATCHING", "UNKNOWN", "token_expiry"),
      reason: "token_expired",
    };
    const unknown = (over: object, events: object[], level: string | null = null) =>
      rec({
        evidence_level: level,
        execution: {
          ...delegated.execution,
          status: "UNKNOWN",
          closed_at: null,
          manual_check_required: true,
          report: null,
          token: { ...delegated.execution.token, state: "expired" },
          ...over,
        },
        events,
      });
    expect(unknown({}, [...start, expired])).toBe(true);
    // the expiry of a token never concludes an outcome
    for (const status of ["SUCCEEDED", "FAILED"])
      expect(
        unknown({ status, closed_at: T, manual_check_required: false }, [
          ...start,
          ev(3, "execution", "DISPATCHING", status, "token_expiry"),
        ]),
        status,
      ).toBe(false);
    // a person settles it either way, with the reason of the decision (ADR-007 §2.4)
    const settled = (status: string, last: object) =>
      unknown(
        { status, closed_at: T, manual_check_required: false },
        [...start, expired, last],
        "self_reported",
      );
    const decision = (status: string, reason: string | null) => ({
      ...ev(4, "execution", "UNKNOWN", status, "operator", "user"),
      reason,
    });
    expect(settled("SUCCEEDED", decision("SUCCEEDED", "confirmed_executed"))).toBe(true);
    expect(settled("FAILED", decision("FAILED", "confirmed_not_written"))).toBe(true);
    expect(settled("SUCCEEDED", decision("SUCCEEDED", "confirmed_not_written"))).toBe(false);
    expect(settled("SUCCEEDED", ev(4, "execution", "UNKNOWN", "SUCCEEDED", "operator"))).toBe(
      false,
    );
    // not a late report, not a new token
    expect(settled("SUCCEEDED", ev(4, "execution", "UNKNOWN", "SUCCEEDED", "report"))).toBe(false);
    expect(settled("SUCCEEDED", ev(4, "execution", "UNKNOWN", "SUCCEEDED", "token"))).toBe(false);
    // a report on time is the event that left DISPATCHING, with its outcome
    expect(
      rec({ events: [...start, ev(3, "execution", "DISPATCHING", "SUCCEEDED", "report")] }),
    ).toBe(true);
    expect(
      rec({
        execution: {
          ...delegated.execution,
          report: null,
          token: { ...delegated.execution.token, state: "live" },
        },
        events: [...start, ev(3, "execution", "DISPATCHING", "SUCCEEDED", "report")],
      }),
    ).toBe(false);
  });
});

describe("review 4: the evidence level is the database's (C4 F4; migration 0024, ADR-007 §2.8)", () => {
  const start = [reportedEvents[0], reportedEvents[1]];
  it("claims no success without a report, a person's decision or Levyrail's own sight", () => {
    // SUCCEEDED with no report, a live token and nothing but the token event behind it
    expect(
      rec({
        execution: {
          ...delegated.execution,
          report: null,
          token: { ...delegated.execution.token, state: "live" },
        },
        events: [...start, ev(3, "execution", "DISPATCHING", "SUCCEEDED", "token")],
      }),
    ).toBe(false);
    // FAILED by the expiry of the token
    expect(
      rec({
        execution: {
          ...delegated.execution,
          status: "FAILED",
          report: null,
          token: { ...delegated.execution.token, state: "expired" },
        },
        events: [...start, ev(3, "execution", "DISPATCHING", "FAILED", "token_expiry")],
      }),
    ).toBe(false);
  });

  it("has no level for an UNKNOWN outcome nobody reported, and self_reported beside a report", () => {
    const expired = {
      ...ev(3, "execution", "DISPATCHING", "UNKNOWN", "token_expiry"),
      reason: "token_expired",
    };
    const unknown = (level: string | null, report: object | null) =>
      rec({
        evidence_level: level,
        execution: {
          ...delegated.execution,
          status: "UNKNOWN",
          closed_at: null,
          manual_check_required: true,
          report,
          token: { ...delegated.execution.token, state: "expired" },
        },
        events: [...start, expired],
      });
    const late = { ...delegated.execution.report, late: true };
    expect(unknown(null, null)).toBe(true);
    expect(unknown("self_reported", null)).toBe(false);
    expect(unknown("self_reported", late)).toBe(true);
    expect(unknown(null, late)).toBe(false);
    expect(unknown("observed", late)).toBe(false);
  });

  it("has no level for a managed outcome that is UNKNOWN (the database says NULL)", () => {
    const managedUnknown = (level: string | null) =>
      man({
        evidence_level: level,
        execution: {
          ...managed.execution,
          status: "UNKNOWN",
          closed_at: null,
          reconciliation_pending: true,
          attempts: [{ attempt_no: 1, started_at: T, outcome: "unknown" }],
        },
        verification: { status: "NOT_CHECKED", planned_checks: WP_PLAN, results: [] },
      });
    expect(managedUnknown(null)).toBe(true);
    expect(managedUnknown("self_reported")).toBe(false);
    expect(managedUnknown("observed")).toBe(false);
  });
});

describe("review 4: what is verified is what was planned and declared (C4 F3; hard rule 6)", () => {
  const results = managed.verification.results as [object, object];
  it("plans the two WordPress reads for a managed WordPress action, and nothing else", () => {
    const planned = (planned_checks: string[], shown: object[] = results) =>
      man({ verification: { status: "VERIFIED", planned_checks, results: shown } });
    expect(planned(["rest_readback", "public_url"])).toBe(true);
    expect(planned(["public_url", "rest_readback"])).toBe(true);
    // VERIFIED without the read-back of the post
    expect(planned(["public_url"], [results[1]])).toBe(false);
    expect(planned(["rest_readback"], [results[0]])).toBe(false);
    // VERIFIED by a read of any page
    expect(planned(["http_check"], [httpResult("pass")])).toBe(false);
    expect(
      planned(
        ["rest_readback", "public_url", "http_check"],
        [...results, { ...httpResult("pass"), result_id: ID3 }],
      ),
    ).toBe(false);
    expect(planned([])).toBe(false);
  });

  it("passes an http_check only on the URL the approved snapshot declared", () => {
    const checked = (evidence: object, snapshot: object = delegated.snapshot) =>
      rec({
        evidence_level: "verified",
        snapshot,
        verification: {
          status: "VERIFIED",
          planned_checks: ["http_check"],
          results: [httpResult("pass", evidence)],
        },
        events: [...reportedEvents, ev(4, "verification", "NOT_CHECKED", "VERIFIED", "verifier")],
      });
    expect(checked(httpEvidence)).toBe(true);
    // a passing read of another page
    expect(checked({ ...httpEvidence, url: "https://evil.example.net/ok" })).toBe(false);
    expect(checked({ ...httpEvidence, url: null })).toBe(false);
    // a snapshot that declared no check, or not where and as the stored snapshot does
    const content = checkedSnapshot.content;
    const payload = content.payload;
    const stored = (over: object) => ({ ...checkedSnapshot, content: { ...content, ...over } });
    expect(checked(httpEvidence, stored({}))).toBe(true);
    expect(checked(httpEvidence, { ...plainSnapshot })).toBe(false);
    expect(checked(httpEvidence, { ...checkedSnapshot, content: payload })).toBe(false); // the bare payload
    expect(checked(httpEvidence, { ...checkedSnapshot, content: [content] })).toBe(false);
    expect(checked(httpEvidence, { ...checkedSnapshot, schema: "levyrail.other.v1" })).toBe(false);
    expect(checked(httpEvidence, stored({ payload_schema: "levyrail.custom.v1" }))).toBe(false);
    for (const verification of [
      "https://shop.example.com/orders/1234",
      { ...declaredCheck, url: 7 },
      { ...declaredCheck, check: "public_url" },
      { ...declaredCheck, expect: { status: "200" } },
      { ...declaredCheck, expect: null },
    ])
      expect(
        checked(httpEvidence, stored({ payload: { ...payload, verification } })),
        JSON.stringify(verification),
      ).toBe(false);
    // the expectations are the approved ones, not those of the row (independent review 4, 3)
    const declares = (expect: object) =>
      stored({ payload: { ...payload, verification: { ...declaredCheck, expect } } });
    expect(checked(httpEvidence, declares({ status: 204, body_contains: "Order 1234" }))).toBe(
      false,
    );
    expect(checked(httpEvidence, declares({ status: 200 }))).toBe(false);
    expect(
      checked(
        httpEvidence,
        declares({ status: 200, body_contains: "Order 1234", body_sha256: H1 }),
      ),
    ).toBe(false);
    const unchecked = {
      ...httpEvidence,
      expected: { status: 200, body_contains: false, body_sha256: false },
      checks: { status: true, body_contains: null, body_sha256: null },
    };
    expect(checked(unchecked)).toBe(false); // the approved text was never looked for
    expect(checked(unchecked, declares({ status: 200 }))).toBe(true);
    // a row that did not pass shows what it read, whatever that was
    expect(
      rec({
        verification: {
          status: "UNKNOWN",
          planned_checks: ["http_check"],
          results: [
            httpResult("unknown", {
              ...httpEvidence,
              url: null,
              final_url: null,
              http_status: null,
              address_class: null,
              body_bytes: null,
              body_sha256: null,
              checks: { status: null, body_contains: null, body_sha256: null },
              error: "timeout",
            }),
          ],
        },
        events: [...reportedEvents, ev(4, "verification", "NOT_CHECKED", "UNKNOWN", "verifier")],
      }),
    ).toBe(true);
  });
});

describe("review 4: names the server gives are names, and a name it cannot show is null (C4 F5, N1)", () => {
  it("shows a person whose stored name is not readable text as null, never as the text", () => {
    const person = (display_name: string | null) =>
      rec(auth("AUTHORIZED", { ...approval, approver: { ...approval.approver, display_name } }));
    expect(person(null)).toBe(true);
    expect(person("")).toBe(false);
    expect(person("   ")).toBe(false);
  });

  it("takes a source, a snapshot schema and the ids of a post only as plain names", () => {
    for (const source of [
      "dis\u0000patch",
      "dispatch\u202e",
      "Dispatch",
      "",
      "a b",
      "x".repeat(65),
    ])
      expect(
        rec({ events: [reportedEvents[0], reportedEvents[1], { ...reportedEvents[2], source }] }),
        JSON.stringify(source),
      ).toBe(false);
    for (const schema of ["levyrail.action\u0000.v1", "levyrail\u202e.v1", "", "a b"])
      expect(rec({ snapshot: { ...delegated.snapshot, schema } }), JSON.stringify(schema)).toBe(
        false,
      );
    expect(rec({ snapshot: { ...delegated.snapshot, schema: "levyrail.http_request.v1" } })).toBe(
      true,
    );
    const target = (over: object) => man({ target: { ...managed.target, ...over } });
    for (const bad of ["42\u0000", "\u202e42", "", "x".repeat(256)]) {
      expect(target({ post_id: bad }), JSON.stringify(bad)).toBe(false);
      expect(target({ draft_version: bad }), JSON.stringify(bad)).toBe(false);
    }
    // the version is the site's own text (a modification time may have a space); an id has none
    expect(target({ post_id: "4 2" })).toBe(false);
    expect(target({ draft_version: "2026-12-10 10:00:00" })).toBe(true);
    expect(target({ post_id: "42", draft_version: "2026-12-10T10:00:00" })).toBe(true);
  });
});

// The independent review of the fix of review 4 (opus, at 7f4fe9e): 2 blocking, 4 should-fix.
describe("review 5: the plan of a generic action is what its snapshot declares (hard rule 6)", () => {
  const verifiedBy = (planned_checks: string[], results: object[], snapshot: object) =>
    rec({
      evidence_level: "verified",
      snapshot,
      verification: { status: "VERIFIED", planned_checks, results },
      events: [...reportedEvents, ev(4, "verification", "NOT_CHECKED", "VERIFIED", "verifier")],
    });
  const publicPass = {
    result_id: ID2,
    check: "public_url",
    result: "pass",
    checked_at: T,
    evidence: {
      ...publicEvidence,
      url: "https://evil.example.net/",
      final_url: "https://evil.example.net/",
    },
  };
  it("never verifies a generic action by a WordPress read of any page", () => {
    expect(verifiedBy(["http_check"], [httpResult("pass")], checkedSnapshot)).toBe(true);
    expect(verifiedBy(["public_url"], [publicPass], checkedSnapshot)).toBe(false);
    expect(verifiedBy(["public_url"], [publicPass], { ...plainSnapshot })).toBe(false);
    expect(
      verifiedBy(
        ["http_check", "public_url"],
        [httpResult("pass"), { ...publicPass, result_id: ID3 }],
        checkedSnapshot,
      ),
    ).toBe(false);
  });

  it("plans the declared check even before it ran, and nothing when none is declared", () => {
    const planned = (planned_checks: string[], snapshot: object) =>
      rec({ snapshot, verification: { status: "NOT_CHECKED", planned_checks, results: [] } });
    expect(planned([], plainSnapshot)).toBe(true);
    expect(planned(["http_check"], checkedSnapshot)).toBe(true);
    expect(planned(["http_check"], { ...plainSnapshot })).toBe(false);
    // an eligible check (ADR-006 §7.2 item 1: the action's own host name, named content)
    const onTarget = { ...declaredCheck, url: "https://api.example.com/orders/1234" };
    expect(planned([], snapshotOf({ ...request, verification: onTarget }))).toBe(false);
    expect(planned(["rest_readback"], plainSnapshot)).toBe(false);
  });

  it("holds a fail to the declared check as well", () => {
    const failing = (evidence: object) =>
      rec({
        verification: {
          status: "FAILED",
          planned_checks: ["http_check"],
          results: [httpResult("fail", evidence)],
        },
        events: [...reportedEvents, ev(4, "verification", "NOT_CHECKED", "FAILED", "verifier")],
      });
    const missed = {
      ...httpEvidence,
      checks: { status: true, body_contains: false, body_sha256: null },
    };
    expect(failing(missed)).toBe(true);
    expect(failing({ ...missed, url: "https://evil.example.net/ok" })).toBe(false);
  });
});

describe("review 5: the steps the first fix left open (independent review, findings 4 to 6, 8)", () => {
  const approved = ev(1, "authorization", "PENDING", "AUTHORIZED", "approval", "user");
  const queued = ev(2, "execution", "NOT_STARTED", "QUEUED", "approval", "user");
  const dispatching = ev(3, "execution", "QUEUED", "DISPATCHING", "dispatch");
  const attempt = (outcome: string | null) => ({ attempt_no: 1, started_at: T, outcome });
  const unchecked = { status: "NOT_CHECKED", planned_checks: WP_PLAN, results: [] };
  const managedIn = (
    status: string,
    outcome: string | null,
    events: object[],
    level: string | null,
  ) =>
    man({
      evidence_level: level,
      execution: {
        ...managed.execution,
        status,
        closed_at: status === "SUCCEEDED" || status === "FAILED" ? T : null,
        reconciliation_pending: status === "UNKNOWN",
        attempts: [attempt(outcome)],
      },
      verification: unchecked,
      events,
    });

  it("queues and dispatches only a CMS post (0028, check_publish_attempt of 0024)", () => {
    const generic = {
      ...delegated,
      execution_mode: "managed",
      evidence_level: "observed",
      execution: { ...managed.execution },
      events: [
        approved,
        queued,
        dispatching,
        ev(4, "execution", "DISPATCHING", "SUCCEEDED", "dispatch"),
      ],
    };
    expect(ok(ActionReceiptV1, generic)).toBe(false);
  });

  it("dispatches by the dispatch, and by nothing else", () => {
    const done = ev(4, "execution", "DISPATCHING", "SUCCEEDED", "dispatch");
    expect(
      managedIn("SUCCEEDED", "succeeded", [approved, queued, dispatching, done], "observed"),
    ).toBe(true);
    for (const source of ["approval", "reconcile", "claim_jobs", "token"])
      expect(
        managedIn(
          "SUCCEEDED",
          "succeeded",
          [approved, queued, { ...dispatching, source }, done],
          "observed",
        ),
        source,
      ).toBe(false);
  });

  it("lets a read-back only find the effect: never FAILED, never a new dispatch (hard rule 5)", () => {
    const unknown = [
      approved,
      queued,
      dispatching,
      ev(4, "execution", "DISPATCHING", "UNKNOWN", "dispatch"),
    ];
    const then = (status: string, level: string | null) =>
      managedIn(
        status,
        "unknown",
        [...unknown, ev(5, "execution", "UNKNOWN", status, "reconcile")],
        level,
      );
    expect(then("SUCCEEDED", "observed")).toBe(true);
    // (the level is the one the database would give that history, so only the step is wrong)
    expect(then("FAILED", "observed")).toBe(false);
    expect(then("DISPATCHING", null)).toBe(false);
    expect(then("QUEUED", null)).toBe(false);
  });

  it("holds the event of a report to the outcome the report says", () => {
    const start = [reportedEvents[0], reportedEvents[1]];
    const reported = (outcome: string, status: string) =>
      rec({
        execution: {
          ...delegated.execution,
          status,
          closed_at: status === "UNKNOWN" ? null : T,
          manual_check_required: status === "UNKNOWN",
          report: { ...delegated.execution.report, outcome },
        },
        events: [...start, ev(3, "execution", "DISPATCHING", status, "report")],
      });
    expect(reported("succeeded", "SUCCEEDED")).toBe(true);
    expect(reported("failed", "FAILED")).toBe(true);
    expect(reported("unknown", "UNKNOWN")).toBe(true);
    expect(reported("unknown", "SUCCEEDED")).toBe(false);
    expect(reported("failed", "SUCCEEDED")).toBe(false);
  });

  it("lets a late report leave the outcome UNKNOWN, and never conclude it (ADR-007 §2.5)", () => {
    const start = [reportedEvents[0], reportedEvents[1]];
    const late = (status: string, source: string, outcome = "succeeded") =>
      rec({
        evidence_level: "self_reported",
        execution: {
          ...delegated.execution,
          status,
          closed_at: status === "UNKNOWN" ? null : T,
          manual_check_required: status === "UNKNOWN",
          report: { ...delegated.execution.report, outcome, late: true },
          token: { ...delegated.execution.token, state: "expired" },
        },
        events: [...start, ev(3, "execution", "DISPATCHING", status, source)],
      });
    // the report arrived before the expiry job ran: its own event leaves DISPATCHING for UNKNOWN
    expect(late("UNKNOWN", "report")).toBe(true);
    expect(late("UNKNOWN", "token_expiry")).toBe(true);
    expect(late("SUCCEEDED", "report")).toBe(false);
    expect(late("FAILED", "report", "failed")).toBe(false);
  });

  it("ties an approval to its person and to what followed it", () => {
    const other = { ...approved, actor: { kind: "user", id: ID3 } };
    expect(rec({ events: [other, reportedEvents[1], reportedEvents[2]] })).toBe(false);
    // an approve row, and the action expired without ever being AUTHORIZED
    const expired = {
      ...waiting,
      ...auth("EXPIRED", approval),
      execution: closedNotStarted,
      cost: releasedCost,
    };
    expect(
      ok(ActionReceiptV1, {
        ...expired,
        events: [ev(1, "authorization", "PENDING", "EXPIRED", "expiry")],
      }),
    ).toBe(false);
    expect(
      ok(ActionReceiptV1, {
        ...expired,
        events: [approved, ev(2, "authorization", "AUTHORIZED", "EXPIRED", "expiry")],
      }),
    ).toBe(true);
    // a rejection is its person's
    const reject = (first: object) => ok(ActionReceiptV1, { ...rejected, events: [first] });
    expect(reject(ev(1, "authorization", "PENDING", "REJECTED", "approval", "user"))).toBe(true);
    expect(reject(ev(1, "authorization", "PENDING", "REJECTED", "approval", "agent"))).toBe(false);
    expect(
      reject({
        ...ev(1, "authorization", "PENDING", "REJECTED", "approval", "user"),
        actor: { kind: "user", id: ID3 },
      }),
    ).toBe(false);
  });
});

// The notes of C4's re-review of #394 (issue #422): who the system's own events come from.
describe("the actors of the events the system writes (#422, notes 1-3)", () => {
  const managedWith = (index: number, over: object) =>
    ok(ActionReceiptV1, {
      ...managed,
      events: managed.events.map((e, i) => (i === index ? { ...e, ...over } : e)),
    });
  // a read-back settled a customer's `unknown` report (ADR-007 §2.4)
  const reconciled = (events: object[]) =>
    rec({
      evidence_level: "observed",
      execution: {
        ...delegated.execution,
        report: { ...delegated.execution.report, outcome: "unknown" },
      },
      events,
    });
  const aPerson = { actor: { kind: "user", id: ID } };
  const anAgent = { actor: { kind: "agent", id: null } };

  it("1. accepts the events as the database writes them", () => {
    expect(ok(ActionReceiptV1, managed)).toBe(true);
    expect(reconciled(reconciledEvents)).toBe(true);
  });

  it("1. a verification is the system's, written by the verifier", () => {
    for (const who of [aPerson, anAgent]) expect(managedWith(4, who)).toBe(false);
    expect(managedWith(4, { source: "dispatch" })).toBe(false);
    expect(managedWith(4, { source: "policy" })).toBe(false);
  });

  it("1. a dispatch, a lost worker, a read-back and an expiry are the system's", () => {
    for (const who of [aPerson, anAgent]) {
      expect(managedWith(2, who), "dispatch starts").toBe(false);
      expect(managedWith(3, who), "dispatch ends").toBe(false);
      expect(
        rec({
          events: [...reconciledEvents.slice(0, 3), { ...reconciledEvents[3], ...who }],
        }),
        "reconcile",
      ).toBe(false);
    }
  });

  it("1. the expiry of a token is the system's", () => {
    const start = [reportedEvents[0], reportedEvents[1]];
    const expiry = (who: object) =>
      rec({
        evidence_level: null,
        execution: {
          ...delegated.execution,
          status: "UNKNOWN",
          closed_at: null,
          manual_check_required: true,
          report: null,
          token: { ...delegated.execution.token, state: "expired" },
        },
        events: [
          ...start,
          {
            ...ev(3, "execution", "DISPATCHING", "UNKNOWN", "token_expiry"),
            reason: "token_expired",
            ...who,
          },
        ],
      });
    expect(expiry({})).toBe(true);
    for (const who of [aPerson, anAgent]) expect(expiry(who)).toBe(false);
  });

  it("2. a token that expired or was revoked is not `live` when its expiry left the outcome UNKNOWN", () => {
    const withToken = (state: string) =>
      rec({
        evidence_level: null,
        execution: {
          ...delegated.execution,
          status: "UNKNOWN",
          closed_at: null,
          manual_check_required: true,
          report: null,
          token: { ...delegated.execution.token, state },
        },
        events: [
          reportedEvents[0],
          reportedEvents[1],
          {
            ...ev(3, "execution", "DISPATCHING", "UNKNOWN", "token_expiry"),
            reason: "token_expired",
          },
        ],
      });
    expect(withToken("expired")).toBe(true);
    expect(withToken("revoked")).toBe(true);
    expect(withToken("live")).toBe(false);
  });

  it("3. a status named like a member of Object.prototype is no status and never an outcome", () => {
    for (const to of ["constructor", "toString", "__proto__", "hasOwnProperty"])
      expect(
        rec({
          events: [
            reportedEvents[0],
            reportedEvents[1],
            ev(3, "execution", "DISPATCHING", to, "report"),
          ],
        }),
        to,
      ).toBe(false);
  });
});

// #507 (C1, review of #460): the receipt also carries the generation lines of the workflow; the
// rule "nothing is held for an action that did not run" is about the action's own hold only.
describe("a hold of the workflow beside a rejected action (#507)", () => {
  const [ownReleased, ownHeld] = [releasedCost.lines[0], holdingCost.lines[0]] as [object, object];
  const generationHold = {
    ...ownHeld,
    kind: "generation",
    operation_id: ID2,
  };
  const withLines = (...lines: object[]) => ({
    ...rejected,
    cost: {
      ...releasedCost,
      lines,
      total: { state: "pending", known_micros: "0" },
    },
  });

  it("accepts the action's released line next to a generation line that is held", () => {
    expect(ok(ActionReceiptV1, withLines(ownReleased, generationHold))).toBe(true);
  });

  it("still refuses a hold of a line of any kind that is not the workflow's generation (C4 on #560, S1)", () => {
    for (const kind of ["publish", "action", "storage", "anything_new"])
      expect(ok(ActionReceiptV1, withLines({ ...ownHeld, kind })), kind).toBe(false);
  });

  it("still refuses a hold of the action's own line", () => {
    expect(ok(ActionReceiptV1, withLines(ownHeld))).toBe(false);
    expect(ok(ActionReceiptV1, withLines(ownHeld, generationHold))).toBe(false);
  });
});

describe("the target.host of a cms_post (ADR-018a §2.5, planned)", () => {
  const withHost = (host: unknown) => ({ ...managed, target: { ...managed.target, host } });

  it("takes the site's public host, or none", () => {
    expect(ok(ActionReceiptV1, managed)).toBe(true);
    for (const host of ["shop-a.example.com", "xn--bcher-kva.com", "93.184.216.34"])
      expect(ok(ActionReceiptV1, withHost(host)), host).toBe(true);
  });

  it("refuses a host that is not public or not in the host form", () => {
    for (const host of [
      "localhost",
      "shop.local",
      "10.0.0.1",
      "127.0.0.1",
      "Shop-A.example.com",
      "shop-a.example.com:8443",
      "https://shop-a.example.com",
      "shop-a.example.com.",
      "user@shop-a.example.com",
      "bücher.com",
      "[::1]",
      "127.1",
      "a.0x7f",
      `${"a".repeat(63)}.${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(61)}.com`,
      "",
      null,
    ])
      expect(ok(ActionReceiptV1, withHost(host)), String(host)).toBe(false);
  });

  it("is not a field of a generic target", () => {
    const generic = {
      kind: "generic",
      host: "shop-a.example.com",
      url: "https://shop-a.example.com/",
    };
    expect(ok(ActionReceiptV1, { ...delegated, target: generic })).toBe(true);
    expect(ok(ActionReceiptV1, { ...delegated, target: { ...generic, site_id: ID2 } })).toBe(false);
  });
});
