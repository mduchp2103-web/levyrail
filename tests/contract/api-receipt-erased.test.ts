// LEV-010 L4b (ADR-010 §2.5, issue #846): the receipt of an action whose content was erased. The
// snapshot keeps its hash and says `erased_at`; its content is null; every stored result keeps its
// verdict and loses its evidence. `evidence` is null exactly when `snapshot.erased_at` is set, and the
// text a customer sends that merely looks like a tombstone is content, never an erasure.
import { ActionReceiptV1 } from "../../packages/contracts/src/api/index.js";
import { describe, expect, it } from "vitest";

const ACTION = "01900000-0000-7000-8000-0000000000aa";
const ID = "01900000-0000-7000-8000-000000000001";
const ID2 = "01900000-0000-7000-8000-000000000002";
const T = "2026-12-10T10:00:00Z";
const T2 = "2026-12-10T10:10:00Z";
const H = "a".repeat(64);

const event = (seq: number, axis: string, from: string, to: string, source: string) => ({
  seq,
  axis,
  from,
  to,
  actor: { kind: source === "approval" ? "user" : "system", id: source === "approval" ? ID : null },
  source,
  reason: null,
  occurred_at: T,
});
const money = (micros: string, basis: string) => ({
  state: "known",
  amount_micros: micros,
  basis,
});
const na = (note: string) => ({ state: "not_applicable", note });
/** A connector action costs Levyrail nothing (F1 §2a): the hold is a declared 0. */
const cost = {
  currency: "USD",
  lines: [
    {
      kind: "action",
      operation_id: ID,
      cost_status: "METERED",
      amount: money("0", "customer_reported"),
      estimated: money("0", "customer_estimate"),
      reserved: na("settled"),
      metered: money("0", "customer_reported"),
      reconciled: na("no_billing_source"),
    },
  ],
  total: { state: "known", amount_micros: "0" },
};

const TYPES = {
  "stripe.refund": ["stripe", "api.stripe.com", "https://api.stripe.com/v1/refunds"],
  "shopify.refund_order": ["shopify", "shop.myshopify.com", "https://shop.myshopify.com/admin"],
  "notion.update_page": ["notion", "api.notion.com", "https://api.notion.com/v1/pages"],
  "slack.post_message": ["slack", "slack.com", "https://slack.com/api/chat.postMessage"],
  "gmail.send_message": ["gmail", "gmail.googleapis.com", "https://gmail.googleapis.com/gmail/v1"],
} as const;
type ConnectorType = keyof typeof TYPES;

const snapshot = (type: string, host: string, url: string) => ({
  schema: "levyrail.action.v1",
  hash: H,
  content: {
    schema: "levyrail.action.v1",
    action_type: type,
    execution_mode: "delegated",
    org_id: ID,
    client_id: ID,
    agent_id: ID2,
    payload_schema: `levyrail.${type.replace(".", "_")}.v1`,
    payload: { summary: "x" },
    target: { host, url },
    estimate: { amount_micros: "0", currency: "USD", basis: "customer_estimate" },
    expires_at: T2,
  },
});

/** The evidence a refund read stores (Stripe and Shopify). */
const refund = (over: object = {}) => ({
  fetched_at: T,
  provider: "stripe",
  verdict: "pass",
  object_id: "re_3Abc",
  object_status: "succeeded",
  amount_minor: "5000",
  currency: "USD",
  created_at: T,
  last_edited_time: null,
  posted_at: null,
  properties_checked: null,
  failed: null,
  matched_by: "reported",
  error: null,
  ...over,
});
const READ = (over: object, result = "pass") => ({
  result_id: ID2,
  check: "connector_read",
  result,
  checked_at: T,
  evidence: refund(over),
});

/** A delegated connector action that SUCCEEDED and was read once. */
function receipt(
  type: ConnectorType,
  verification: { status: string; planned_checks: string[]; results: object[] },
  evidence_level: string,
  over: object = {},
) {
  const [, host, url] = TYPES[type];
  const to = verification.status;
  return {
    schema: "levyrail.receipt.v1",
    receipt_id: `rcpt_${ACTION}`,
    action_id: ACTION,
    workflow_id: null,
    type,
    execution_mode: "delegated",
    sandbox: false,
    evidence_level,
    target: { kind: "generic", host, url },
    snapshot: snapshot(type, host, url),
    policy: {
      version: 3,
      decision: "REQUIRE_APPROVAL",
      matched_rules: ["ask-for-refunds"],
      document_hash: H,
    },
    authorization: {
      status: "AUTHORIZED",
      expires_at: T2,
      approval: {
        decision: "approve",
        snapshot_hash: H,
        approver: { user_id: ID, display_name: "Ada" },
        decided_at: T,
      },
    },
    execution: {
      status: "SUCCEEDED",
      closed_at: T,
      reconciliation_pending: false,
      manual_check_required: false,
      attempts: [],
      report: { outcome: "succeeded", late: false, external_action_id: "re_3Abc", reported_at: T },
      token: { issued_at: T, expires_at: T2, state: "redeemed" },
    },
    verification,
    cost,
    events: [
      event(1, "authorization", "PENDING", "AUTHORIZED", "approval"),
      event(2, "execution", "NOT_STARTED", "DISPATCHING", "token"),
      event(3, "execution", "DISPATCHING", "SUCCEEDED", "report"),
      ...(to === "NOT_CHECKED" ? [] : [event(4, "verification", "NOT_CHECKED", to, "verifier")]),
    ],
    ...over,
  };
}
const verified = (type: ConnectorType, evidence: object) =>
  receipt(
    type,
    { status: "VERIFIED", planned_checks: ["connector_read"], results: [READ(evidence)] },
    "verified",
  );

const parses = (v: unknown) => ActionReceiptV1.safeParse(v).success;
const ERASED = "2026-12-12T09:00:00Z";

/** The receipt the builder of an erased action returns: the same receipt, content and evidence gone. */
function erase(r: ReturnType<typeof verified>) {
  return {
    ...r,
    snapshot: { ...r.snapshot, content: null, erased_at: ERASED },
    verification: {
      ...r.verification,
      results: (r.verification.results as { evidence: unknown }[]).map((x) => ({
        ...x,
        evidence: null,
      })),
    },
  };
}

describe("a receipt of erased content", () => {
  it("keeps the hash, the verdict and VERIFIED, and shows no content and no evidence", () => {
    const v = erase(verified("stripe.refund", {}));
    expect(ActionReceiptV1.safeParse(v).error?.issues).toBeUndefined();
    const parsed = ActionReceiptV1.parse(v);
    expect(parsed.snapshot.hash).toBe(H);
    expect(parsed.snapshot.content).toBeNull();
    expect(parsed.snapshot.erased_at).toBe(ERASED);
    expect(parsed.verification.status).toBe("VERIFIED");
    expect(parsed.evidence_level).toBe("verified");
  });

  it("holds for a failed and an unknown read as well: the verdict stays, the evidence goes", () => {
    for (const [status, result, over] of [
      ["FAILED", "fail", { verdict: "mismatch", failed: "amount" }],
      ["UNKNOWN", "unknown", { verdict: "unknown", object_id: null, error: "no_match" }],
    ] as const)
      expect(
        parses(
          erase(
            receipt(
              "stripe.refund",
              {
                status,
                planned_checks: ["connector_read"],
                results: [READ(over, result)],
              },
              "self_reported",
            ),
          ),
        ),
        status,
      ).toBe(true);
  });

  it("an action that was never erased has null for neither the key nor the evidence, and old receipts without the key still parse", () => {
    const plain = verified("stripe.refund", {});
    expect(parses(plain)).toBe(true);
    expect(parses({ ...plain, snapshot: { ...plain.snapshot, erased_at: null } })).toBe(true);
    expect(ActionReceiptV1.parse(plain).snapshot.erased_at ?? null).toBeNull();
  });

  it("refuses an erased_at that is not an RFC 3339 UTC time", () => {
    const v = erase(verified("stripe.refund", {}));
    for (const bad of ["yesterday", "2026-12-12T09:00:00+01:00", 1_765_530_000_000, ""])
      expect(parses({ ...v, snapshot: { ...v.snapshot, erased_at: bad } }), String(bad)).toBe(
        false,
      );
  });

  it("evidence is null exactly when the content was erased", () => {
    const v = erase(verified("stripe.refund", {}));
    const plain = verified("stripe.refund", {});
    // erased, but one result still carries its evidence
    expect(
      parses({
        ...v,
        verification: { ...v.verification, results: plain.verification.results },
      }),
    ).toBe(false);
    // not erased, yet evidence is gone
    expect(parses({ ...plain, verification: v.verification })).toBe(false);
    expect(
      parses({
        ...plain,
        snapshot: { ...plain.snapshot, erased_at: null },
        verification: v.verification,
      }),
    ).toBe(false);
  });

  it("an erased action shows no content, and content without erased_at is just content", () => {
    const v = erase(verified("stripe.refund", {}));
    const plain = verified("stripe.refund", {});
    expect(parses({ ...v, snapshot: { ...v.snapshot, content: plain.snapshot.content } })).toBe(
      false,
    );
    // a customer who sends a tombstone-looking JSON gets it back as content, and is not "erased"
    const lookalike = {
      ...plain,
      snapshot: { ...plain.snapshot, content: { erased: true, erased_at: ERASED } },
    };
    const out = ActionReceiptV1.safeParse(lookalike);
    // (the connector plan check reads the type, not the content: it still parses as a normal receipt)
    expect(out.success ? (out.data.snapshot.erased_at ?? null) : "refused").toBeNull();
  });

  it("an erased action keeps the rules that need no content: the hash binds the approval, VERIFIED needs a pass", () => {
    const v = erase(verified("stripe.refund", {}));
    expect(
      parses({
        ...v,
        authorization: {
          ...v.authorization,
          approval: { ...v.authorization.approval, snapshot_hash: "b".repeat(64) },
        },
      }),
    ).toBe(false);
    expect(
      parses({
        ...v,
        verification: {
          ...v.verification,
          results: v.verification.results.map((x) => ({ ...x, result: "unknown" })),
        },
      }),
    ).toBe(false);
  });
  it("an erased generic action may keep the one http_check its erased content declared, and no other plan", () => {
    const base = erase(
      receipt(
        "stripe.refund",
        {
          status: "VERIFIED",
          planned_checks: ["http_check"],
          results: [{ ...READ({}), check: "http_check" }],
        },
        "verified",
      ),
    );
    const generic = { ...base, type: "http.request" };
    expect(ActionReceiptV1.safeParse(generic).error?.issues).toBeUndefined();
    // the same receipt not erased: the plan is read from the content, which declares none
    expect(
      parses({
        ...generic,
        snapshot: { ...generic.snapshot, erased_at: null, content: { x: 1 } },
        verification: {
          ...generic.verification,
          results: generic.verification.results.map((x) => ({ ...x, evidence: {} })),
        },
      }),
    ).toBe(false);
    // two checks are never a plan of a generic action, erased or not
    expect(
      parses({
        ...generic,
        verification: {
          ...generic.verification,
          planned_checks: ["http_check", "connector_read"],
        },
      }),
    ).toBe(false);
  });
});
