// ADR-020 §2.7, §3.2 and spec §3.2 rule 13: what the contract admits and refuses in the receipt of
// an undo of a WordPress post. The same receipts as the API writes them are in
// apps/worker/test/undo-receipt.pg.test.ts; here one field at a time is wrong.
import { describe, expect, it } from "vitest";
import { ActionReceiptV1 } from "../../packages/contracts/src/api/index.js";

const [ACTION, ORIGINAL, SITE, FLOW, USER, RESULT] = [1, 2, 3, 4, 5, 6].map(
  (n) => `0190a7c2-1111-7000-8000-00000000000${String(n)}`,
) as [string, string, string, string, string, string];
const HASH = "a".repeat(64);
const T = "2026-12-28T10:00:00.000Z";
const END = "2027-01-04T10:00:00.000Z";
type Obj = Record<string, unknown>;

const evidence: Obj = {
  fetched_at: "2026-12-28T10:00:05.000Z",
  post_id: "42",
  status: "draft",
  modified_gmt: "2026-12-28T10:00:01",
  checks: { post_id: true, draft: true, content: true, after_token: true },
  token_at: T,
  error: null,
};
const row = (over: Obj = {}, result = "pass"): Obj => ({
  result_id: RESULT,
  check: "rest_readback",
  result,
  checked_at: "2026-12-28T10:00:05.000Z",
  evidence: { ...evidence, ...over },
});
const event = (seq: number, axis: string, from: string, to: string, kind: string, source: string) => ({ seq, axis, from, to, actor: { kind, id: kind === "user" ? USER : null }, source, reason: null, occurred_at: T }); // prettier-ignore
/** Levyrail charges nothing per write to WordPress, an undo included. */
const COST = {
  currency: "USD",
  lines: [
    {
      kind: "publish",
      operation_id: null,
      cost_status: "NOT_APPLICABLE",
      amount: { state: "not_applicable", note: "no_per_publish_fee" },
    },
  ],
  total: { state: "known", amount_micros: "0" },
};

/** An undo that was approved, dispatched and read back with `results`. */
const undo = (status: string, results: Obj[], over: Obj = {}): Obj => ({
  schema: "levyrail.receipt.v1",
  receipt_id: `rcpt_${ACTION}`,
  action_id: ACTION,
  workflow_id: FLOW,
  type: "cms.unpublish_post",
  execution_mode: "managed",
  sandbox: false,
  evidence_level: status === "VERIFIED" ? "verified" : "observed",
  target: { kind: "cms_post", site_id: SITE, post_id: "42", draft_version: "2026-12-28T09:00:00" },
  snapshot: { schema: "levyrail.cms_unpublish.v1", hash: HASH, content: {}, erased_at: null },
  policy: { version: null, decision: "REQUIRE_APPROVAL", matched_rules: [], document_hash: null, reason: "no_policy" }, // prettier-ignore
  authorization: {
    status: "AUTHORIZED",
    expires_at: END,
    approval: { decision: "approve", snapshot_hash: HASH, approver: { user_id: USER, display_name: null }, decided_at: T }, // prettier-ignore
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
  verification: { status, planned_checks: ["rest_readback"], results },
  cost: COST,
  undoes: ORIGINAL,
  events: [
    event(1, "authorization", "PENDING", "AUTHORIZED", "user", "approval"),
    event(2, "execution", "NOT_STARTED", "QUEUED", "user", "approval"),
    event(3, "execution", "QUEUED", "DISPATCHING", "system", "dispatch"),
    event(4, "execution", "DISPATCHING", "SUCCEEDED", "system", "dispatch"),
    ...(status === "NOT_CHECKED"
      ? []
      : [event(5, "verification", "NOT_CHECKED", status, "system", "verifier")]),
  ],
  ...over,
});
const without = (o: Obj, key: string): Obj =>
  Object.fromEntries(Object.entries(o).filter(([k]) => k !== key));
/** The messages of a refusal; empty when the receipt is accepted. */
const why = (r: Obj) => {
  const p = ActionReceiptV1.safeParse(r);
  return p.success ? [] : p.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
};

describe("the receipt of cms.unpublish_post", () => {
  it("is accepted before a check, verified, failed and unknown", () => {
    expect(why(undo("NOT_CHECKED", []))).toEqual([]);
    expect(why(undo("VERIFIED", [row()]))).toEqual([]);
    const live = { status: "publish", checks: { post_id: true, draft: false, content: true, after_token: true } }; // prettier-ignore
    expect(why(undo("FAILED", [row(live, "fail")]))).toEqual([]);
    const same = {
      modified_gmt: "2026-12-28T10:00:00",
      checks: { post_id: true, draft: true, content: true, after_token: false },
      error: "same_second_as_token",
    };
    expect(why(undo("UNKNOWN", [row(same, "unknown")]))).toEqual([]);
  });

  it("names the action it reverses, and not itself", () => {
    expect(why(without(undo("NOT_CHECKED", []), "undoes"))).toEqual([
      "undoes: cms.unpublish_post names the action it reverses",
    ]);
    expect(why(undo("NOT_CHECKED", [], { undoes: ACTION }))).toEqual([
      "undoes: an action does not reverse itself",
    ]);
  });

  it("plans the read-back, exactly", () => {
    for (const planned_checks of [[], ["public_url"], ["rest_readback", "public_url"]])
      expect(
        why(undo("NOT_CHECKED", [], { verification: { status: "NOT_CHECKED", planned_checks, results: [] } })), // prettier-ignore
        planned_checks.join(),
      ).toEqual([
        "verification.planned_checks: the undo of a WordPress post plans one check: rest_readback",
      ]);
  });

  it("a pass is a read of this post, a draft, in a later second than the attempt", () => {
    const not = "verification.results.0.result: a pass read this post back, a draft, changed after the undo's attempt started"; // prettier-ignore
    const timeless = without(evidence, "token_at");
    for (const [name, over] of [
      ["another post", { post_id: "43" }],
      ["published", { status: "publish" }],
      ["no time of the change", { modified_gmt: null }],
      ["the attempt's own second", { modified_gmt: "2026-12-28T10:00:00" }],
      ["before the attempt", { modified_gmt: "2026-12-28T09:59:59" }],
    ] as const)
      expect(why(undo("VERIFIED", [row(over)])), name).toEqual([not]);
    expect(why(undo("VERIFIED", [{ ...row(), evidence: timeless }]))).toEqual([
      "verification.results.0: Invalid input",
    ]);
    for (const key of ["post_id", "draft", "content", "after_token"])
      expect(
        why(undo("VERIFIED", [row({ checks: { ...(evidence.checks as Obj), [key]: false } })])),
        key,
      ).toEqual(["verification.results.0.result: a pass has no error and every check true"]);
  });

  it("the evidence of a publish is no evidence of an undo, nor the reverse", () => {
    const mixed =
      "verification.results.0.evidence: a read-back is of its action: an undo's has token_at, a publish's has not";
    const publish = {
      ...row(),
      evidence: {
        fetched_at: T,
        post_id: "42",
        status: "publish",
        modified_gmt: "2026-12-28T10:00:01",
        content_hash: HASH,
        expected_content_hash: HASH,
        checks: { post_id: true, published: true, content: true },
        link: null,
        error: null,
      },
    };
    expect(why(undo("VERIFIED", [publish]))).toContain(mixed);
    const forward = without(undo("VERIFIED", [row()]), "undoes");
    const planned_checks = ["rest_readback", "public_url"];
    expect(
      why({
        ...forward,
        type: "cms.publish_post",
        verification: { status: "VERIFIED", planned_checks, results: [row()] },
      }),
    ).toContain(mixed);
  });

  it("no other type takes a CMS target", () => {
    expect(why(undo("NOT_CHECKED", [], { type: "http.request" }))).toContain(
      "type: a CMS target is the target of cms.publish_post and its undo, and of no other action",
    );
  });
});
