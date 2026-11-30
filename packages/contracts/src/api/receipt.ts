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

/** An answer states its times in UTC (spec §1.5), the evidence's too. */
const RestReadback = RestReadbackEvidence.extend({ fetched_at: OutRfc3339 });
const PublicUrl = PublicUrlEvidence.extend({ fetched_at: OutRfc3339 });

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
        // a stored value this contract does not know is shown as this, never copied (like the
        // other two checks): a new kind of error is then not a new enum value
        "unrecognised",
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
 * `http_check` (docs/lev-013/spec.md §5, ADR-001c §3). A pass is a read that finished without an
 * error, saw the status that was **expected** (the status check is always declared) and met every
 * body check that was declared, and only those: a check that was not declared is null. A fail is
 * only positive evidence: the expected status, and a declared body check that did not match.
 * Everything else is unknown. The status check says what the read saw: true exactly when the
 * status was the expected one.
 */
const httpCheckResult = resultOf("http_check", HttpCheckEvidence).superRefine((r, ctx) => {
  const e = r.evidence;
  const fail = (path: string[], message: string) => {
    ctx.addIssue({ code: "custom", message, path: ["evidence", ...path] });
  };
  if (
    e.http_status !== null &&
    e.checks.status !== null &&
    e.checks.status !== (e.http_status === e.expected.status)
  )
    fail(
      ["checks", "status"],
      "the status check is true exactly when the status was the expected one",
    );
  if (r.result === "pass") {
    if (e.error !== null) fail(["error"], "a pass has no error");
    if (e.checks.status !== true) fail(["checks", "status"], "a pass saw the expected status");
    if (e.http_status === null || e.final_url === null || e.address_class === null)
      fail(["http_status"], "a pass read a page: a status, a final URL and an address class");
    for (const check of ["body_contains", "body_sha256"] as const) {
      if (e.expected[check] ? e.checks[check] !== true : e.checks[check] !== null)
        fail(["checks", check], "a pass met every body check that was declared, and only those");
    }
  }
  if (
    r.result === "fail" &&
    (e.error !== null ||
      e.checks.status !== true ||
      (e.checks.body_contains !== false && e.checks.body_sha256 !== false))
  )
    ctx.addIssue({
      code: "custom",
      message:
        "a fail is positive evidence: the expected status and a body check that did not match",
      path: ["result"],
    });
});

/** `rest_readback` (docs/lev-003/spec.md §3): a pass has no error and every check true. */
const restReadbackResult = resultOf("rest_readback", RestReadback).superRefine((r, ctx) => {
  const { checks, error } = r.evidence;
  if (
    r.result === "pass" &&
    (error !== null || checks === null || !(checks.post_id && checks.published && checks.content))
  )
    ctx.addIssue({
      code: "custom",
      message: "a pass has no error and every check true",
      path: ["result"],
    });
});

/** `public_url`: a pass has no error, a 2xx page, both markers true and an address class. */
const publicUrlResult = resultOf("public_url", PublicUrl).superRefine((r, ctx) => {
  const e = r.evidence;
  if (
    r.result === "pass" &&
    (e.error !== null ||
      e.http_status === null ||
      e.http_status < 200 ||
      e.http_status > 299 ||
      e.markers === null ||
      e.markers.postid_class !== true ||
      !e.markers.title ||
      e.address_class === null)
  )
    ctx.addIssue({
      code: "custom",
      message: "a pass has no error, a 2xx page, both markers true and an address class",
      path: ["result"],
    });
});

const VerificationResult = z.discriminatedUnion("check", [
  restReadbackResult,
  publicUrlResult,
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
      /** A stored version that could not be read is a DENY, and says so (ADR-008 §2.3). */
      reason: z.literal("policy_unreadable").optional(),
    })
    .strict()
    .refine((p) => new Set(p.matched_rules).size === p.matched_rules.length, {
      message: "a rule matched once",
      path: ["matched_rules"],
    })
    .refine(
      (p) => p.reason === undefined || (p.decision === "DENY" && p.matched_rules.length === 0),
      {
        message: "only a DENY that read no rule says its document was unreadable",
        path: ["reason"],
      },
    )
    // the default of a policy is never ALLOW (ADR-008 §2.3), so an ALLOW is a rule's
    .refine((p) => p.decision !== "ALLOW" || p.matched_rules.length > 0, {
      message: "an ALLOW is decided by a rule, so a rule is named",
      path: ["matched_rules"],
    }),
]);

const Approval = z
  .object({
    decision: z.enum(["approve", "reject"]),
    snapshot_hash: Hash,
    approver: z.object({ user_id: Uuid, display_name: z.string().min(1).max(200) }).strict(),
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
    source: z.string().min(1).max(64),
    reason: z.string().max(500).nullable(),
    occurred_at: OutRfc3339,
  })
  .strict()
  // a person has an id; the system and the key of an agent may have none to show
  .refine((e) => e.actor.kind !== "user" || e.actor.id !== null, {
    message: "an event of a person names the person",
    path: ["actor", "id"],
  });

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
        /**
         * The checks that were planned for what was approved (migration 0015, docs/lev-013/spec.md
         * §5a): the two WordPress checks for a managed action, those of the adapter's plan for a
         * delegated one. Empty: this action cannot be verified. `VERIFIED` is every one of them
         * passing.
         */
        planned_checks: z
          .array(z.string().regex(/^[a-z][a-z0-9_]{0,63}$/))
          .max(8)
          .refine((c) => new Set(c).size === c.length, { message: "a check is planned once" }),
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
    if ((r.target.kind === "cms_post") !== (r.type === "cms.publish_post"))
      fail(["type"], "a CMS target is the target of cms.publish_post, and of no other action");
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

    // What authorizes an action, and what an authorization lets happen (ADR-008 §2.2, 0028):
    // AUTHORIZED rests on an approve row of this snapshot or on a recorded ALLOW, never on neither.
    const { status: authz, approval } = r.authorization;
    const exec = r.execution.status;
    // (an approval exists only for a REQUIRE_APPROVAL, and it is an `approve` unless REJECTED)
    if (
      (authz === "AUTHORIZED" || authz === "INVALIDATED") &&
      decision !== "ALLOW" &&
      approval === null
    )
      fail(
        ["authorization", "status"],
        "AUTHORIZED rests on an approve row of this snapshot, or on a policy ALLOW and no person",
      );
    if ((authz === "REJECTED") !== (approval?.decision === "reject"))
      fail(["authorization", "status"], "an action is REJECTED exactly when a person rejected it");
    if (authz === "PENDING" && (decision !== "REQUIRE_APPROVAL" || approval !== null))
      fail(["authorization", "status"], "PENDING waits for a person who has not answered");
    if (exec !== "NOT_STARTED" && exec !== "QUEUED" && authz !== "AUTHORIZED")
      fail(["execution", "status"], "an action executes only while it is AUTHORIZED");
    // Nothing is closed before an outcome, and nothing is held for an action that was refused or
    // withdrawn before it ran (hard rule 7).
    const running =
      (authz === "PENDING" || authz === "AUTHORIZED") &&
      !["SUCCEEDED", "FAILED", "UNKNOWN"].includes(exec);
    if (running && r.execution.closed_at !== null)
      fail(["execution", "closed_at"], "an action that is still open is not closed");
    if (
      ["DENIED", "REJECTED", "EXPIRED", "CANCELLED", "INVALIDATED"].includes(authz) &&
      (exec === "NOT_STARTED" || exec === "QUEUED")
    )
      r.cost.lines.forEach((line, i) => {
        if (line.cost_status === "RESERVED" || line.cost_status === "PENDING")
          fail(
            ["cost", "lines", i, "cost_status"],
            "nothing is held for an action that did not run",
          );
      });

    // The customer's report and the token of a delegated action (ADR-007 §2.3, §2.5, §4.7).
    const { report, token } = r.execution;
    if (r.execution_mode === "delegated") {
      if (exec !== "NOT_STARTED" && exec !== "QUEUED" && token === null)
        fail(["execution", "token"], "an action that started was given its token");
      if (token !== null && exec === "NOT_STARTED")
        fail(["execution", "token"], "the token is issued as the action starts");
      if (report !== null && token === null)
        fail(["execution", "report"], "a report is made with the token");
    }
    if (report !== null) {
      // Levyrail did not see it: the customer said so. After the report only a person's
      // resolution of an `unknown` changes the status (§4.7), and never to `observed`.
      if (r.evidence_level === "observed")
        fail(["evidence_level"], "a result the customer reported was not observed by Levyrail");
      const settled = {
        succeeded: ["SUCCEEDED"],
        failed: ["FAILED"],
        unknown: ["UNKNOWN", "SUCCEEDED", "FAILED"],
      }[report.outcome];
      if (!report.late && !settled.includes(exec))
        fail(["execution", "status"], "the status is the outcome the customer reported");
    }

    // The axes and the evidence level (rule 6, ADR-007 §2.8).
    for (const p of evidenceProblems(
      { execution: r.execution.status, verification: r.verification.status },
      r.evidence_level,
      ["verification", "status"],
    ))
      fail(p.path, p.message);
    const { status, results, planned_checks } = r.verification;
    if (status === "NOT_CHECKED" && results.length > 0)
      fail(["verification", "results"], "nothing was checked, so there is nothing to show");
    // A verification event cites at least one stored row (migration 0015): without one there is
    // no verification to show.
    if (status !== "NOT_CHECKED" && results.length === 0)
      fail(
        ["verification", "results"],
        "a verification rests on the rows it cites, and there is none",
      );
    // An action with nothing planned takes no verification event at all (migration 0034): it stays
    // NOT_CHECKED, so a receipt never says "checked", "failed" or "undecided" for nothing.
    if (status !== "NOT_CHECKED" && planned_checks.length === 0)
      fail(["verification", "planned_checks"], "nothing was planned, so nothing is checked");
    // How the database reads the rows a verification cites (migrations 0015 and 0034,
    // docs/lev-013/spec.md §5a): a check is passed by a `pass` and by no other row of that check,
    // and VERIFIED is every planned check passed with no `fail` anywhere. A row of a check that was
    // not planned does not count towards VERIFIED, but its `fail` still refuses it.
    const failing = results.some((x) => x.result === "fail");
    const passed = new Set<string>(results.filter((x) => x.result === "pass").map((x) => x.check));
    const held = new Set<string>(results.filter((x) => x.result !== "pass").map((x) => x.check));
    const everyPlannedCheckPassed = planned_checks.every((c) => passed.has(c) && !held.has(c));
    if (status === "VERIFIED") {
      if (failing) fail(["verification", "results"], "a failing result stops VERIFIED");
      if (!everyPlannedCheckPassed)
        fail(["verification", "planned_checks"], "VERIFIED is every planned check passing");
    }
    if (status === "UNKNOWN" && everyPlannedCheckPassed)
      fail(["verification", "status"], "every planned check passed: that is VERIFIED, not UNKNOWN");
    if (new Set(results.map((x) => x.result_id)).size !== results.length)
      fail(["verification", "results"], "a result is shown once");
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
