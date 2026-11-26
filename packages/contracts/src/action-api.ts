import { z } from "zod";
import { normalizeText } from "./cms-snapshot.js";

/**
 * Request and response bodies of the action routes (docs/lev-002/api-spec.md §2). Strict: a
 * principal field in a body (org_id, agent_id, user_id, …) is an unknown key and fails.
 */
const Uuid = z.uuid();
const Rfc3339 = z.iso.datetime({ offset: true });
const Hash = z.string().regex(/^[0-9a-f]{64}$/);

const normalizedLength = (min: number, max: number) =>
  z.string().refine(
    (s) => {
      const n = Array.from(normalizeText(s)).length; // code points
      return n >= min && n <= max;
    },
    { message: `must be ${String(min)}–${String(max)} characters after NFC/LF normalisation` },
  );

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
  })
  .strict();
export type ProposeActionResponse = z.infer<typeof ProposeActionResponse>;

export const CancelActionRequest = z
  .object({ reason: z.string().max(500).nullable().optional() })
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
    approver: z.object({ user_id: Uuid, display_name: z.string() }).strict(),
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
            approver: z.object({ user_id: Uuid, display_name: z.string() }).strict(),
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
        // then result_id; [] before any verification. Evidence is stored sanitised.
        results: z.array(
          z
            .object({
              result_id: Uuid,
              check: z.enum(["public_url", "rest_readback"]),
              result: z.enum(["pass", "fail", "unknown"]),
              checked_at: Rfc3339,
              evidence: z.record(z.string(), z.unknown()),
            })
            .strict(),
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
