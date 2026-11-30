import { z } from "zod";
import { PublicUrlEvidence, RestReadbackEvidence } from "../action-api.js";
import { AsciiId, Hash, OutRfc3339, Uuid, freeText } from "./common.js";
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
 * - `VERIFIED` rests on stored evidence from an independent read (rule 6): every planned check
 *   passed, no other row of a planned check, no failing row at all (a row of a check that was not
 *   planned does not count); `NOT_CHECKED` has none; `FAILED` has a failing one;
 * - the evidence level follows the axes exactly as `ActionStatusV1` says, and `observed` is claimed
 *   only when the last execution event came from Levyrail itself (`dispatch`, `reconcile`);
 * - a delegated action has no dispatch attempts, a managed one has no token and no report;
 * - events are numbered 1, 2, 3 with none missing, and each axis goes from event to event from its
 *   first status to the one the receipt shows (the database accepts nothing else, migration 0028).
 *
 * `check` is an open set for a client (spec §1.9, a plain string in OpenAPI). This schema is the
 * server's check of its own answer and **fails closed**: the evidence of the three checks known
 * today is typed here, and a check this contract does not know yet is refused rather than shown
 * unverified, so a new check ships with its evidence type in the same release.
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

/**
 * `rest_readback` (docs/lev-003/spec.md §3; the worker computes the checks from the read): a pass
 * has no error and every check true; a fail is positive evidence, a read with no error and a check
 * that is false. (That a pass read **this** post, published, with the approved content, is checked
 * against the target, in the receipt.)
 */
const restReadbackResult = resultOf("rest_readback", RestReadback).superRefine((r, ctx) => {
  const { checks, error } = r.evidence;
  const allTrue = checks !== null && checks.post_id && checks.published && checks.content;
  if (r.result === "pass" && (error !== null || !allTrue))
    ctx.addIssue({
      code: "custom",
      message: "a pass has no error and every check true",
      path: ["result"],
    });
  if (r.result === "fail" && (error !== null || checks === null || allTrue))
    ctx.addIssue({
      code: "custom",
      message: "a fail is positive evidence: a read with no error and a check that is false",
      path: ["result"],
    });
});

/**
 * `public_url`: a pass has no error, a 2xx page, both markers true and an address class. A fail is
 * positive evidence: a 2xx page with no error whose markers are those of another post
 * (`postid_class: "other"`); anything else the verifier could not decide is unknown.
 */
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
  if (
    r.result === "fail" &&
    (e.error !== null ||
      e.http_status === null ||
      e.http_status < 200 ||
      e.http_status > 299 ||
      e.markers === null ||
      e.markers.postid_class !== "other")
  )
    ctx.addIssue({
      code: "custom",
      message: "a fail is positive evidence: a 2xx page, no error, the markers of another post",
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
    approver: z.object({ user_id: Uuid, display_name: freeText(200) }).strict(),
    decided_at: OutRfc3339,
  })
  .strict();

/**
 * The snapshot content as stored: any JSON the propose route accepted (depth 16, 512 KiB: spec
 * §1.9, §4.1), here with its own bounds, so that a stored row that bypassed them is refused and
 * never makes `safeParse` throw (`z.json()` recurses and overflows the stack on deep nesting).
 */
const MAX_JSON_DEPTH = 32;
const MAX_JSON_NODES = 100_000;
const MAX_JSON_TEXT = 1_048_576;
type Json = z.core.util.JSONType;
function boundedJson(value: unknown): boolean {
  const stack: [unknown, number][] = [[value, 1]];
  let nodes = 0;
  let text = 0;
  for (let item = stack.pop(); item !== undefined; item = stack.pop()) {
    const [v, depth] = item;
    if (++nodes > MAX_JSON_NODES || depth > MAX_JSON_DEPTH) return false;
    if (v === null || typeof v === "boolean") continue;
    if (typeof v === "number") {
      if (!Number.isFinite(v)) return false;
    } else if (typeof v === "string") {
      text += v.length;
      if (text > MAX_JSON_TEXT) return false;
    } else if (Array.isArray(v)) {
      for (const x of v as unknown[]) stack.push([x, depth + 1]);
    } else if (typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype) {
      for (const [k, x] of Object.entries(v)) {
        text += k.length;
        stack.push([x, depth + 1]);
      }
    } else return false;
  }
  return true;
}
const BoundedJson = z.custom<Json>(boundedJson, {
  message: `JSON of at most ${String(MAX_JSON_DEPTH)} levels, ${String(MAX_JSON_NODES)} values and 1 MiB of text`,
});

const Event = z
  .object({
    seq: z.number().int().min(1),
    axis: z.enum(["authorization", "execution", "verification"]),
    // a status of its axis (checked against the axis in the receipt's rules)
    from: z.string().min(1).max(32),
    to: z.string().min(1).max(32),
    actor: z.object({ kind: z.enum(["user", "agent", "system"]), id: Uuid.nullable() }).strict(),
    source: z.string().min(1).max(64),
    reason: freeText(500).nullable(),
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
      .object({ schema: z.string().min(1).max(64), hash: Hash, content: BoundedJson })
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
    r.execution.attempts.forEach((a, i) => {
      const prev = r.execution.attempts[i - 1];
      if (prev !== undefined && a.attempt_no <= prev.attempt_no)
        fail(["execution", "attempts", i, "attempt_no"], "attempts are numbered in order");
    });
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
    // Closed once: when execution concluded (SUCCEEDED, FAILED) or the action ended before it
    // started (migration 0028, `closed_at`); never while an outcome is UNKNOWN or still open.
    const ended = ["DENIED", "REJECTED", "EXPIRED", "CANCELLED", "INVALIDATED"].includes(authz);
    const closed = exec === "SUCCEEDED" || exec === "FAILED" || (exec === "NOT_STARTED" && ended);
    if ((r.execution.closed_at !== null) !== closed)
      fail(
        ["execution", "closed_at"],
        "closed exactly when execution concluded or the action ended before it started",
      );
    // An unknown outcome is open and needs a person or a read-back: exactly one of the two flags
    // says which (ADR-001c); no other action has either (hard rule 5).
    const { reconciliation_pending: pending, manual_check_required: manual } = r.execution;
    if (exec === "UNKNOWN" ? pending === manual : pending || manual)
      fail(
        ["execution", "manual_check_required"],
        "an UNKNOWN outcome is either being reconciled or waits for a person; no other action is",
      );
    // Only an authorized action of a managed demo can be queued, and a queued action can still be
    // withdrawn (0028).
    if (exec === "QUEUED") {
      if (r.execution_mode !== "managed")
        fail(["execution", "status"], "only a managed action is queued");
      if (!["AUTHORIZED", "INVALIDATED", "CANCELLED", "EXPIRED"].includes(authz))
        fail(["execution", "status"], "an action is queued while authorized, or withdrawn after");
    }
    // Nothing is held for an action that was refused or withdrawn before it ran (hard rule 7).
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
      // A report moves the token out of `live` (ADR-007 §2.5). It is the customer's word: the
      // action has an evidence level, `self_reported` at least (which also means that it is not
      // DISPATCHING: an action that has not concluded has none).
      if (token?.state === "live")
        fail(["execution", "token", "state"], "a report redeems the token");
      if (r.evidence_level === null)
        fail(["evidence_level"], "a report is the customer's word: at least self_reported");
      const settled = {
        succeeded: ["SUCCEEDED"],
        failed: ["FAILED"],
        unknown: ["UNKNOWN", "SUCCEEDED", "FAILED"],
      }[report.outcome];
      if (!report.late && !settled.includes(exec))
        fail(["execution", "status"], "the status is the outcome the customer reported");
    }
    if (token !== null && Date.parse(token.issued_at) >= Date.parse(token.expires_at))
      fail(["execution", "token", "expires_at"], "a token expires after it was issued");

    // Who saw the outcome (ADR-007 §2.8, migration 0024: the source of the last execution event).
    // `observed` is Levyrail's own sight (dispatch, reconcile); a report or an operator's decision
    // is `self_reported`. A delegated action is never dispatched by Levyrail: it is observed only
    // when a read-back turned an UNKNOWN into SUCCEEDED (ADR-007 §2.4).
    const lastExecution = r.events.findLast((e) => e.axis === "execution");
    if ((exec === "SUCCEEDED" || exec === "FAILED") && r.evidence_level !== "verified") {
      const seen = lastExecution?.source === "dispatch" || lastExecution?.source === "reconcile";
      if (r.evidence_level !== (seen ? "observed" : "self_reported"))
        fail(
          ["evidence_level"],
          "observed when the last execution event is Levyrail's own (dispatch, reconcile), otherwise self_reported",
        );
    }
    if (
      r.evidence_level === "observed" &&
      r.execution_mode === "delegated" &&
      !(exec === "SUCCEEDED" && lastExecution?.source === "reconcile")
    )
      fail(["evidence_level"], "a delegated action is observed only by a read-back that found it");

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

    // The WordPress read-back passes only for this post, published, with the approved content (the
    // worker computes the three checks from exactly these values).
    results.forEach((x, i) => {
      if (x.check !== "rest_readback" || x.result !== "pass") return;
      const e = x.evidence;
      if (
        r.target.kind !== "cms_post" ||
        e.post_id !== r.target.post_id ||
        e.status !== "publish" ||
        e.content_hash === null ||
        e.content_hash !== e.expected_content_hash
      )
        fail(
          ["verification", "results", i, "result"],
          "a pass read this post back, published, with the content that was approved",
        );
    });

    // The events are the chain behind the statuses (migration 0028): numbered 1, 2, 3 with none
    // missing, and on each axis every event leaves the status the previous one reached, from the
    // axis' first status to the one the receipt shows.
    r.events.forEach((e, i) => {
      if (e.seq !== i + 1)
        fail(["events", i, "seq"], "events are numbered 1, 2, 3, with none missing");
    });
    const axes = {
      authorization: { first: "PENDING", values: AUTHORIZATION_STATUS_VALUES, now: authz },
      execution: { first: "NOT_STARTED", values: EXECUTION_STATUS_VALUES, now: exec },
      verification: { first: "NOT_CHECKED", values: VERIFICATION_STATUS_VALUES, now: status },
    } as const;
    for (const [axis, { first, values, now }] of Object.entries(axes)) {
      const known: readonly string[] = values;
      let at: string = first;
      r.events.forEach((e, i) => {
        if (e.axis !== axis) return;
        // (`from` is the status the axis was in, `at`, so only `to` can be a status it has not)
        if (!known.includes(e.to)) fail(["events", i, "to"], `a status of the ${axis} axis`);
        if (e.from !== at)
          fail(["events", i, "from"], `an event leaves the status its axis was in (${at})`);
        at = e.to;
      });
      if (at !== now)
        fail(["events"], `the events of the ${axis} axis end at ${now}, not at ${at}`);
    }
  });
export type ActionReceiptV1 = z.infer<typeof ActionReceiptV1>;
