import { z } from "zod";
import { freeText } from "./api/common.js";
import { MAX_MARKS_IN_A_ROW, marksInLimit, normalizeText } from "./cms-snapshot.js";

/**
 * Request and response bodies of the action routes (docs/lev-002/api-spec.md §2). Strict: a
 * principal field in a body (org_id, agent_id, user_id, …) is an unknown key and fails.
 */
const Uuid = z.uuid();
const Rfc3339 = z.iso.datetime({ offset: true });
const Hash = z.string().regex(/^[0-9a-f]{64}$/);

/** The database takes no NUL, and the snapshot hash no surrogate without its pair. */
const UNSTORABLE = /[\0\p{Cs}]/u;

const normalizedLength = (min: number, max: number) =>
  z
    .string()
    // first, and alone when it fails: nothing below normalises such a text
    .refine(marksInLimit, {
      message: `must hold at most ${String(MAX_MARKS_IN_A_ROW)} combining marks in a row`,
      abort: true,
    })
    .refine(
      (s) => {
        const n = Array.from(normalizeText(s)).length; // code points
        return n >= min && n <= max;
      },
      { message: `must be ${String(min)}–${String(max)} characters after NFC/LF normalisation` },
    )
    .refine((s) => !UNSTORABLE.test(s), {
      message: "must hold no NUL and no surrogate without its pair",
    });

export const OpenWorkflowRequest = z.object({ site_id: Uuid }).strict();
export type OpenWorkflowRequest = z.infer<typeof OpenWorkflowRequest>;

export const OpenWorkflowResponse = z
  .object({ workflow_id: Uuid, site_id: Uuid, post_id: z.string() })
  .strict();
export type OpenWorkflowResponse = z.infer<typeof OpenWorkflowResponse>;

export const ProposeActionRequest = z
  .object({
    workflow_id: Uuid,
    // Lengths count after NFC/LF normalisation (api-spec §1.8), the form that is hashed and
    // published; the raw request size is capped separately by the API's byte limit.
    title: normalizedLength(1, 500),
    content: normalizedLength(1, 200_000),
    expires_at: Rfc3339,
  })
  .strict();
export type ProposeActionRequest = z.infer<typeof ProposeActionRequest>;

export const ProposeActionResponse = z
  .object({
    action_id: Uuid,
    workflow_id: Uuid,
    type: z.literal("cms.publish_post"),
    site_id: Uuid,
    post_id: z.string(),
    snapshot_schema: z.string(),
    snapshot_hash: Hash,
    expires_at: Rfc3339,
    /** What the org's policy decided, once, at propose (ADR-008 §2.2); `version` is null with no policy. */
    policy: z
      .object({
        version: z.number().int().min(1).nullable(),
        decision: z.enum(["ALLOW", "DENY", "REQUIRE_APPROVAL"]),
      })
      .strict(),
  })
  .strict();
export type ProposeActionResponse = z.infer<typeof ProposeActionResponse>;

export const CancelActionRequest = z
  // Readable text or none (issue #404): the reason ends in an append-only event and in the public
  // receipt, which shows readable text only, so a blank or control-character reason is refused here.
  .object({ reason: freeText(500).nullable().optional() })
  .strict();
export type CancelActionRequest = z.infer<typeof CancelActionRequest>;

export const CancelActionResponse = z
  .object({ action_id: Uuid, authorization_status: z.literal("CANCELLED"), cancelled_at: Rfc3339 })
  .strict();
export type CancelActionResponse = z.infer<typeof CancelActionResponse>;

export const DecisionRequest = z
  .object({ decision: z.enum(["approve", "reject"]), snapshot_hash: Hash })
  .strict();
export type DecisionRequest = z.infer<typeof DecisionRequest>;

export const DecisionResponse = z
  .object({
    action_id: Uuid,
    decision: z.enum(["approve", "reject"]),
    snapshot_hash: Hash,
    approver: z.object({ user_id: Uuid, display_name: z.string().nullable() }).strict(),
    decided_at: Rfc3339,
  })
  .strict();
export type DecisionResponse = z.infer<typeof DecisionResponse>;

/** Integer micro-units of the receipt currency, always a string (CLAUDE.md rule 1). */
const Micros = z.string().regex(/^-?[0-9]+$/);

/** api-spec §4.2: a tagged amount; `pending` has no amount, so it can never read as 0. */
export const MoneyAmount = z.discriminatedUnion("state", [
  z
    .object({
      state: z.literal("known"),
      amount_micros: Micros,
      basis: z.enum(["provider_usage", "provider_billing"]),
      level: z.string().optional(),
    })
    .strict(),
  z.object({ state: z.literal("pending"), reserved_micros: Micros.optional() }).strict(),
  z.object({ state: z.literal("not_applicable"), note: z.string() }).strict(),
]);
export type MoneyAmount = z.infer<typeof MoneyAmount>;

export const CostTotal = z.discriminatedUnion("state", [
  z.object({ state: z.literal("known"), amount_micros: Micros }).strict(),
  z.object({ state: z.literal("pending"), known_micros: Micros }).strict(),
]);
export type CostTotal = z.infer<typeof CostTotal>;

export const CostLine = z
  .object({
    kind: z.enum(["publish", "generation"]),
    operation_id: Uuid.nullable(),
    cost_status: z.enum([
      "NOT_APPLICABLE",
      "RESERVED",
      "PENDING",
      "METERED",
      "RECONCILED",
      "RELEASED",
    ]),
    amount: MoneyAmount,
  })
  .strict();
export type CostLine = z.infer<typeof CostLine>;

const Status = z.object({
  authorization: z.string(),
  execution: z.string(),
  verification: z.string(),
});

export const ActionStatusResponse = z
  .object({
    action_id: Uuid,
    workflow_id: Uuid,
    type: z.string(),
    site_id: Uuid,
    post_id: z.string(),
    status: Status.strict(),
    snapshot_hash: Hash,
    expires_at: Rfc3339,
    closed_at: Rfc3339.nullable(),
  })
  .strict();
export type ActionStatusResponse = z.infer<typeof ActionStatusResponse>;

/**
 * Verification evidence as the private receipt discloses it (LEV-003 spec §3, Codex review of
 * #128): only these documented fields, each typed and bounded; URLs are origin + path only.
 * Anything else in the stored row is never sent.
 */
const VerificationResultValue = z.enum(["pass", "fail", "unknown"]);
/** Origin and path only: http(s), no userinfo, query or fragment. */
const EvidenceUrl = z
  .string()
  .max(2048)
  .regex(/^https?:\/\/[^/?#@\s]+(\/[^?#\s]*)?$/);
const Hex64 = z.string().regex(/^[0-9a-f]{64}$/);
/** The verifier's error codes per check; anything else is reported as "unrecognised". */
export const REST_READBACK_ERRORS = ["read_failed", "incomplete_readback"] as const;
export const PUBLIC_URL_ERRORS = [
  "blocked_host",
  "blocked_address",
  "redirect_limit",
  "timeout",
  "too_large",
  "http_error",
  "transport",
  "invalid_url",
  "no_link_from_readback",
] as const;
export const RestReadbackEvidence = z
  .object({
    fetched_at: Rfc3339,
    post_id: z
      .string()
      .regex(/^\d{1,20}$/)
      .nullable(),
    status: z
      .string()
      .regex(/^[a-z0-9_-]{1,32}$/)
      .nullable(),
    modified_gmt: z
      .string()
      .regex(/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T([01]\d|2[0-3]):[0-5]\d:[0-5]\d$/)
      .nullable(),
    content_hash: Hex64.nullable(),
    expected_content_hash: Hex64.nullable(),
    checks: z
      .object({ post_id: z.boolean(), published: z.boolean(), content: z.boolean() })
      .strict()
      .nullable(),
    link: EvidenceUrl.nullable(),
    error: z.enum([...REST_READBACK_ERRORS, "unrecognised"]).nullable(),
  })
  .strict();
export const PublicUrlEvidence = z
  .object({
    fetched_at: Rfc3339,
    url: EvidenceUrl.nullable(),
    final_url: EvidenceUrl.nullable(),
    redirects: z
      .array(
        z
          .object({ status: z.number().int().min(100).max(599), location: EvidenceUrl.nullable() })
          .strict(),
      )
      .max(5),
    http_status: z.number().int().min(100).max(599).nullable(),
    address_class: z.enum(["public", "dev_allowed"]).nullable(),
    body_bytes: z.number().int().nonnegative().nullable(),
    body_sha256: Hex64.nullable(),
    markers: z
      .object({ postid_class: z.union([z.boolean(), z.literal("other")]), title: z.boolean() })
      .strict()
      .nullable(),
    error: z.enum([...PUBLIC_URL_ERRORS, "unrecognised"]).nullable(),
  })
  .strict();

export const ActionReceipt = z
  .object({
    schema: z.literal("levyrail.receipt.v1"),
    action_id: Uuid,
    workflow_id: Uuid,
    type: z.string(),
    target: z.object({ site_id: Uuid, post_id: z.string(), draft_version: z.string() }).strict(),
    snapshot: z.object({ schema: z.string(), hash: Hash, content: z.unknown() }).strict(),
    authorization: z
      .object({
        status: z.string(),
        expires_at: Rfc3339,
        approval: z
          .object({
            decision: z.enum(["approve", "reject"]),
            snapshot_hash: Hash,
            approver: z.object({ user_id: Uuid, display_name: z.string().nullable() }).strict(),
            decided_at: Rfc3339,
          })
          .strict()
          .nullable(),
      })
      .strict(),
    execution: z
      .object({
        status: z.string(),
        closed_at: Rfc3339.nullable(),
        reconciliation_pending: z.boolean(),
        manual_check_required: z.boolean(),
        attempts: z.array(
          z
            .object({
              attempt_no: z.number().int(),
              started_at: Rfc3339,
              outcome: z.enum(["succeeded", "failed", "unknown"]).nullable(),
            })
            .strict(),
        ),
      })
      .strict(),
    verification: z
      .object({
        status: z.string(),
        // The rows cited by the latest verification event (LEV-003 spec §3), ordered by check
        // then result_id; [] before any verification. Evidence is rebuilt from the allowlists above,
        // never the stored JSON.
        results: z.array(
          z.discriminatedUnion("check", [
            z
              .object({
                result_id: Uuid,
                check: z.literal("rest_readback"),
                result: VerificationResultValue,
                checked_at: Rfc3339,
                evidence: RestReadbackEvidence,
              })
              .strict(),
            z
              .object({
                result_id: Uuid,
                check: z.literal("public_url"),
                result: VerificationResultValue,
                checked_at: Rfc3339,
                evidence: PublicUrlEvidence,
              })
              .strict(),
          ]),
        ),
      })
      .strict(),
    cost: z.object({ currency: z.string(), lines: z.array(CostLine), total: CostTotal }).strict(),
    events: z.array(
      z
        .object({
          seq: z.number().int(),
          axis: z.string(),
          from: z.string(),
          to: z.string(),
          actor: z.object({ kind: z.string(), id: Uuid.nullable() }).strict(),
          source: z.string(),
          reason: z.string().nullable(),
          occurred_at: Rfc3339,
        })
        .strict(),
    ),
  })
  .strict();
export type ActionReceipt = z.infer<typeof ActionReceipt>;
