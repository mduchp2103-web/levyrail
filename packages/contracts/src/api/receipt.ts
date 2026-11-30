import { z } from "zod";
import { PublicUrlEvidence, RestReadbackEvidence } from "../action-api.js";
import { AsciiId, Hash, OutRfc3339, Uuid } from "./common.js";
import { CostV1 } from "./cost.js";
import {
  ActionTypeName,
  EVIDENCE_LEVELS,
  EXECUTION_MODES,
  EXECUTION_STATUS_VALUES,
  POLICY_DECISIONS,
} from "./delegated.js";
import {
  AUTHORIZATION_STATUS_VALUES,
  VERIFICATION_STATUS_VALUES,
  evidenceProblems,
} from "./status.js";

/**
 * The receipt of an action, `levyrail.receipt.v1` (docs/api-spec-v1.md §3.2, §4.9): four axes in
 * four objects (authorization, execution, verification, cost), and the append-only events behind
 * them. One shape for the managed WordPress demo and for a delegated action.
 *
 * What the schema holds the server to, beyond the shape of each part:
 * - the approver approved **this** snapshot (rule 4), and a policy `ALLOW` was decided without a
 *   person, a `DENY` is final, and a `REQUIRE_APPROVAL` is never `DENIED`;
 * - `VERIFIED` rests on stored evidence from an independent read (rule 6): at least one result,
 *   every one of them a pass; `NOT_CHECKED` has none; `FAILED` has a failing one;
 * - the evidence level follows the axes exactly as `ActionStatusV1` says;
 * - a delegated action has no dispatch attempts, a managed one has no token and no report;
 * - events are in `seq` order.
 *
 * `check` is an open set (spec §1.9): the evidence of the three checks known today is typed here.
 */
const Hex64 = z.string().regex(/^[0-9a-f]{64}$/);
/** Origin and path only, as the verifier stores it: http(s), no userinfo, query or fragment. */
const EvidenceUrl = z
  .string()
  .max(2048)
  .regex(/^https?:\/\/[^/?#@\s]+(\/[^?#\s]*)?$/);
const StatusCode = z.number().int().min(100).max(599);

/**
 * Evidence of `http_check` (docs/lev-013/spec.md §5): the read of one public URL. No body and no
 * expected text; `checks` is null per expectation that was not declared.
 */
export const HttpCheckEvidence = z
  .object({
    fetched_at: OutRfc3339,
    url: EvidenceUrl.nullable(),
    final_url: EvidenceUrl.nullable(),
    redirects: z
      .array(z.object({ status: StatusCode, location: EvidenceUrl.nullable() }).strict())
      .max(5),
    http_status: StatusCode.nullable(),
    address_class: z.enum(["public", "dev_allowed"]).nullable(),
    body_bytes: z.number().int().nonnegative().nullable(),
    body_sha256: Hex64.nullable(),
    expected: z
      .object({ status: StatusCode, body_contains: z.boolean(), body_sha256: z.boolean() })
      .strict(),
    checks: z
      .object({
        status: z.boolean().nullable(),
        body_contains: z.boolean().nullable(),
        body_sha256: z.boolean().nullable(),
      })
      .strict(),
    error: z
      .enum([
        "blocked_host",
        "blocked_address",
        "redirect_limit",
        "timeout",
        "too_large",
        "http_error",
        "transport",
        "invalid_url",
      ])
      .nullable(),
  })
  .strict();
export type HttpCheckEvidence = z.infer<typeof HttpCheckEvidence>;

const RESULT = z.enum(["pass", "fail", "unknown"]);
const resultOf = <C extends string, E extends z.ZodType>(check: C, evidence: E) =>
  z
    .object({
      result_id: Uuid,
      check: z.literal(check),
      result: RESULT,
      checked_at: OutRfc3339,
      evidence,
    })
    .strict();

/**
 * A pass needs a read that finished without an error and met every declared expectation; a fail
 * only positive evidence: the expected status, and a declared body check that did not match
 * (docs/lev-013/spec.md §5, ADR-001c §3). Everything else is unknown.
 */
const httpCheckResult = resultOf("http_check", HttpCheckEvidence).superRefine((r, ctx) => {
  const { checks, error } = r.evidence;
  const declared = [checks.status, checks.body_contains, checks.body_sha256];
  if (r.result === "pass" && (error !== null || declared.some((c) => c === false)))
    ctx.addIssue({
      code: "custom",
      message: "a pass has no error and no failed expectation",
      path: ["result"],
    });
  if (
    r.result === "fail" &&
    (error !== null ||
      checks.status !== true ||
      (checks.body_contains !== false && checks.body_sha256 !== false))
  )
    ctx.addIssue({
      code: "custom",
      message:
        "a fail is positive evidence: the expected status and a body check that did not match",
      path: ["result"],
    });
});

const VerificationResult = z.discriminatedUnion("check", [
  resultOf("rest_readback", RestReadbackEvidence),
  resultOf("public_url", PublicUrlEvidence),
  httpCheckResult,
]);

/** `cms_post` is the managed WordPress demo; `generic` names its host and URL when it has one. */
const Target = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("cms_post"),
      site_id: Uuid,
      post_id: z.string().min(1).max(255),
      draft_version: z.string().min(1).max(255),
    })
    .strict(),
  z
    .object({
      kind: z.literal("generic"),
      host: z
        .string()
        .max(260)
        .regex(/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:[0-9]{1,5})?$/)
        .optional(),
      url: z
        .string()
        .max(2048)
        .regex(/^https:\/\/[^/?#@\s]+(\/[^?#\s]*)?$/)
        .optional(),
    })
    .strict()
    .refine((t) => (t.host === undefined) === (t.url === undefined), {
      message: "host and url are named together or not at all",
      path: ["url"],
    }),
]);

/** What the policy decided, once, at propose (ADR-008 §2.2). */
const Policy = z.union([
  z
    .object({
      version: z.null(),
      decision: z.literal("REQUIRE_APPROVAL"),
      matched_rules: z.tuple([]),
      document_hash: z.null(),
      reason: z.literal("no_policy"),
    })
    .strict(),
  z
    .object({
      version: z.number().int().min(1),
      decision: z.enum(POLICY_DECISIONS),
      // every matching rule, and a document has at most 100 rules (docs/lev-012/spec-policy-evaluator.md §2)
      matched_rules: z.array(z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/)).max(100),
      document_hash: Hash,
    })
    .strict()
    .refine((p) => new Set(p.matched_rules).size === p.matched_rules.length, {
      message: "a rule matched once",
      path: ["matched_rules"],
    }),
]);

const Approval = z
  .object({
    decision: z.enum(["approve", "reject"]),
    snapshot_hash: Hash,
    approver: z.object({ user_id: Uuid, display_name: z.string() }).strict(),
    decided_at: OutRfc3339,
  })
  .strict();

const Event = z
  .object({
    seq: z.number().int().min(1),
    axis: z.enum(["authorization", "execution", "verification"]),
    from: z.string().min(1),
    to: z.string().min(1),
    actor: z.object({ kind: z.enum(["user", "agent", "system"]), id: Uuid.nullable() }).strict(),
    source: z.string().min(1),
    reason: z.string().nullable(),
    occurred_at: OutRfc3339,
  })
  .strict();

export const ActionReceiptV1 = z
  .object({
    schema: z.literal("levyrail.receipt.v1"),
    /** `rcpt_<action_id>`: one receipt per action. */
    receipt_id: z.string(),
    action_id: Uuid,
    workflow_id: Uuid.nullable(),
    type: ActionTypeName,
    execution_mode: z.enum(EXECUTION_MODES),
    evidence_level: z.enum(EVIDENCE_LEVELS).nullable(),
    target: Target,
    snapshot: z
      .object({ schema: z.string().min(1).max(64), hash: Hash, content: z.json() })
      .strict(),
    policy: Policy,
    authorization: z
      .object({
        status: z.enum(AUTHORIZATION_STATUS_VALUES),
        expires_at: OutRfc3339,
        approval: Approval.nullable(),
      })
      .strict(),
    execution: z
      .object({
        status: z.enum(EXECUTION_STATUS_VALUES),
        closed_at: OutRfc3339.nullable(),
        reconciliation_pending: z.boolean(),
        manual_check_required: z.boolean(),
        attempts: z
          .array(
            z
              .object({
                attempt_no: z.number().int().min(1),
                started_at: OutRfc3339,
                outcome: z.enum(["succeeded", "failed", "unknown"]).nullable(),
              })
              .strict(),
          )
          .max(100),
        /** The customer's report of a delegated action; null before one. */
        report: z
          .object({
            outcome: z.enum(["succeeded", "failed", "unknown"]),
            late: z.boolean(),
            external_action_id: AsciiId.nullable(),
            reported_at: OutRfc3339,
          })
          .strict()
          .nullable(),
        /** The one execution token of a delegated action; null before one. */
        token: z
          .object({
            issued_at: OutRfc3339,
            expires_at: OutRfc3339,
            state: z.enum(["live", "redeemed", "expired", "revoked"]),
          })
          .strict()
          .nullable(),
      })
      .strict(),
    verification: z
      .object({
        status: z.enum(VERIFICATION_STATUS_VALUES),
        /** The rows the latest verification cites, by check then result id; empty before one. */
        results: z.array(VerificationResult).max(50),
      })
      .strict(),
    cost: CostV1,
    events: z.array(Event).max(1000),
  })
  .strict()
  .superRefine((r, ctx) => {
    const fail = (path: (string | number)[], message: string) => {
      ctx.addIssue({ code: "custom", message, path });
    };
    if (r.receipt_id !== `rcpt_${r.action_id}`) fail(["receipt_id"], "rcpt_ and the action id");

    // The shape of the action follows its mode (ADR-006 §2.7, ADR-007 §2.2).
    if (r.target.kind === "cms_post" && r.execution_mode !== "managed")
      fail(["execution_mode"], "an action with a CMS target is managed");
    if (r.execution_mode === "delegated") {
      if (r.workflow_id !== null) fail(["workflow_id"], "a delegated action has no workflow");
      if (r.execution.attempts.length > 0)
        fail(["execution", "attempts"], "a delegated action has no dispatch attempts");
    }
    if (r.execution_mode === "managed") {
      if (r.execution.report !== null)
        fail(["execution", "report"], "a managed action has no customer report");
      if (r.execution.token !== null)
        fail(["execution", "token"], "a managed action has no execution token");
    }

    // The decision of the policy and what followed (ADR-008 §2.2).
    const { decision } = r.policy;
    if ((decision === "DENY") !== (r.authorization.status === "DENIED"))
      fail(["authorization", "status"], "an action is DENIED exactly when the policy decided DENY");
    if (decision !== "REQUIRE_APPROVAL" && r.authorization.approval !== null)
      fail(["authorization", "approval"], "a decision of the policy needs no person");
    // An approval is bound to the snapshot it was given for (hard rule 4).
    if (
      r.authorization.approval !== null &&
      r.authorization.approval.snapshot_hash !== r.snapshot.hash
    )
      fail(["authorization", "approval", "snapshot_hash"], "the approval is of this snapshot");

    // The axes and the evidence level (rule 6, ADR-007 §2.8).
    for (const p of evidenceProblems(
      { execution: r.execution.status, verification: r.verification.status },
      r.evidence_level,
    ))
      fail(p.path, p.message);
    const { status, results } = r.verification;
    if (status === "NOT_CHECKED" && results.length > 0)
      fail(["verification", "results"], "nothing was checked, so there is nothing to show");
    if (status === "VERIFIED" && (results.length === 0 || results.some((x) => x.result !== "pass")))
      fail(
        ["verification", "results"],
        "VERIFIED rests on stored passing evidence, and only on that",
      );
    if (status === "FAILED" && !results.some((x) => x.result === "fail"))
      fail(["verification", "results"], "FAILED rests on a failing result");
    if (status === "UNKNOWN" && results.some((x) => x.result === "fail"))
      fail(["verification", "results"], "a failing result makes it FAILED, not UNKNOWN");

    r.events.forEach((e, i) => {
      const prev = r.events[i - 1];
      if (prev !== undefined && e.seq <= prev.seq)
        fail(["events", i, "seq"], "events are in seq order");
    });
  });
export type ActionReceiptV1 = z.infer<typeof ActionReceiptV1>;
