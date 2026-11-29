import { z } from "zod";

/**
 * Public request and response bodies of delegated mode (docs/api-spec-v1.md §4; ADR-006,
 * ADR-007, ADR-008). Requests are strict: an unknown key, a principal (`org_id`, `agent_id`, …)
 * included, fails. Money is always an integer string of micro-units (CLAUDE.md rule 1).
 */
const Uuid = z.uuid();
const Rfc3339 = z.iso.datetime({ offset: true });
const Hash = z.string().regex(/^[0-9a-f]{64}$/);
/** A signed amount in micro-units (1e-6) of a currency; never a JSON number. */
const Micros = z.string().regex(/^-?[0-9]+$/);
/** An amount that cannot be negative: an estimate, a threshold, a reported cost. */
const NonNegativeMicros = z.string().regex(/^[0-9]+$/);
const Currency = z.string().regex(/^[A-Z]{3}$/);
const ProviderId = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,62}$/);
const Note = z.string().min(1).max(1000);

export const EXECUTION_MODES = ["managed", "delegated"] as const;
export const POLICY_DECISIONS = ["ALLOW", "DENY", "REQUIRE_APPROVAL"] as const;
export const EVIDENCE_LEVELS = ["self_reported", "observed", "verified"] as const;
export const EXECUTION_STATUS_VALUES = [
  "NOT_STARTED",
  "QUEUED",
  "DISPATCHING",
  "SUCCEEDED",
  "FAILED",
  "UNKNOWN",
] as const;
const ExecutionMode = z.enum(EXECUTION_MODES);
const PolicyDecision = z.enum(POLICY_DECISIONS);
const EvidenceLevel = z.enum(EVIDENCE_LEVELS).nullable();
const ExecutionStatus = z.enum(EXECUTION_STATUS_VALUES);

/** `<domain>.<verb>` (ADR-006 §2.1); the database checks only this format. */
export const ActionTypeName = z.string().regex(/^[a-z][a-z0-9_]{0,31}\.[a-z][a-z0-9_]{0,63}$/);

// §4.1 Propose (generic).
export const Estimate = z.object({ amount_micros: NonNegativeMicros, currency: Currency }).strict();
export type Estimate = z.infer<typeof Estimate>;

export const ProposeGenericActionRequest = z
  .object({
    type: ActionTypeName,
    // `managed` parses so that a customer key gets `execution_mode_not_allowed`, not a 400.
    execution_mode: ExecutionMode.optional(),
    payload: z.record(z.string(), z.unknown()),
    estimate: Estimate,
    expires_at: Rfc3339,
  })
  .strict();
export type ProposeGenericActionRequest = z.infer<typeof ProposeGenericActionRequest>;

export const ProposeGenericActionResponse = z
  .object({
    action_id: Uuid,
    type: ActionTypeName,
    execution_mode: ExecutionMode,
    snapshot_schema: z.literal("levyrail.action.v1"),
    snapshot_hash: Hash,
    expires_at: Rfc3339,
    policy: z
      .object({ version: z.number().int().min(1).nullable(), decision: PolicyDecision })
      .strict(),
  })
  .strict();
export type ProposeGenericActionResponse = z.infer<typeof ProposeGenericActionResponse>;

// §4.2 Execution token.
export const ExecutionTokenRequest = z
  .object({ ttl_seconds: z.number().int().min(1).max(600).optional() })
  .strict();
export type ExecutionTokenRequest = z.infer<typeof ExecutionTokenRequest>;

/** Opaque to the client: it is only ever sent back in the result report. */
const ExecutionToken = z.string().min(1).max(512);
export const ExecutionTokenResponse = z
  .object({ action_id: Uuid, token: ExecutionToken, expires_at: Rfc3339 })
  .strict();
export type ExecutionTokenResponse = z.infer<typeof ExecutionTokenResponse>;

// §4.3 Result report.
const Usage = z
  .record(z.string().min(1).max(64), z.union([z.string().max(256), z.number().int(), z.boolean()]))
  .refine((u) => Object.keys(u).length <= 32, { message: "at most 32 usage entries" });
const ProviderRequestId = z.string().min(1).max(255);

export const ReportedCostItem = z
  .object({
    provider_id: ProviderId,
    provider_request_id: ProviderRequestId,
    amount_micros: NonNegativeMicros,
    usage: Usage.optional(),
  })
  .strict();
export type ReportedCostItem = z.infer<typeof ReportedCostItem>;

export const ReportedCost = z.discriminatedUnion("state", [
  z.object({ state: z.literal("unknown") }).strict(),
  z.object({ state: z.literal("reported"), items: z.array(ReportedCostItem).max(50) }).strict(),
]);
export type ReportedCost = z.infer<typeof ReportedCost>;

export const ReportResultRequest = z
  .object({
    token: ExecutionToken,
    outcome: z.enum(["succeeded", "failed", "unknown"]),
    external_action_id: z.string().min(1).max(255).optional(),
    cost: ReportedCost,
  })
  .strict();
export type ReportResultRequest = z.infer<typeof ReportResultRequest>;

export const ReportResultResponse = z
  .object({
    action_id: Uuid,
    outcome: z.enum(["succeeded", "failed", "unknown"]),
    late: z.boolean(),
    execution_status: ExecutionStatus,
    evidence_level: EvidenceLevel,
    cost: z.discriminatedUnion("state", [
      z.object({ state: z.literal("unknown") }).strict(),
      z
        .object({
          state: z.literal("reported"),
          items: z.array(
            z
              .object({
                provider_id: ProviderId,
                provider_request_id: ProviderRequestId,
                amount_micros: NonNegativeMicros,
                duplicate: z.boolean(),
              })
              .strict(),
          ),
        })
        .strict(),
    ]),
  })
  .strict();
export type ReportResultResponse = z.infer<typeof ReportResultResponse>;

// §4.4 Budget check.
export const BudgetStatus = z
  .object({
    budget_id: Uuid,
    currency: Currency,
    period: z.object({ start: Rfc3339, end: Rfc3339 }).strict(),
    limit_micros: Micros,
    spent_micros: Micros,
    held_micros: Micros,
    available_micros: Micros,
    blocked: z.boolean(),
    blocked_reason: z.string().nullable(),
  })
  .strict();
export type BudgetStatus = z.infer<typeof BudgetStatus>;

// §4.7 Operator resolution of an UNKNOWN.
export const ResolveUnknownRequest = z
  .object({
    resolution: z.enum(["confirmed_not_written", "confirmed_executed"]),
    note: Note.refine((n) => n.trim() !== "", { message: "note must not be blank" }),
  })
  .strict();
export type ResolveUnknownRequest = z.infer<typeof ResolveUnknownRequest>;

export const ResolveUnknownResponse = z
  .object({ action_id: Uuid, execution_status: ExecutionStatus, evidence_level: EvidenceLevel })
  .strict();
export type ResolveUnknownResponse = z.infer<typeof ResolveUnknownResponse>;
