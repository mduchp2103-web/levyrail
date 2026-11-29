import { z } from "zod";

/**
 * Public request and response bodies of the delegated flow: propose, execution token, result
 * report (docs/api-spec-v1.md §4.1–§4.3; ADR-006, ADR-007).
 *
 * - Requests are strict: an unknown key, a principal (`org_id`, `agent_id`, …) included, fails.
 * - Response schemas are strict too, because the server uses them to check its own answer; the
 *   OpenAPI document opens response objects so a client ignores fields it does not know
 *   (spec §1.5, §1.9).
 * - Money is an integer string of micro-units (CLAUDE.md rule 1), canonical: no sign on a
 *   non-negative amount, no leading zero, at most 30 digits. Two spellings of one amount would
 *   give two fingerprints and break an idempotent retry.
 */
const Uuid = z.uuid();
const Rfc3339 = z.iso.datetime({ offset: true });
const Hash = z.string().regex(/^[0-9a-f]{64}$/);
/** An amount that cannot be negative: an estimate or a reported cost. */
const NonNegativeMicros = z.string().regex(/^(0|[1-9][0-9]{0,29})$/);
const Currency = z.string().regex(/^[A-Z]{3}$/);
const ProviderId = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,62}$/);
/** 1–255 printable ASCII characters, no space: the form of an id, so it never needs NFC. */
const AsciiId = z.string().regex(/^[\x21-\x7E]{1,255}$/);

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

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Any JSON object, kept **exactly as received**. A zod record would rebuild the object and drop an
 * own `__proto__` key, so the server's canonical check (ADR-006 §2.8) would never see it and an
 * approver would approve a payload that is not the one sent. The canonical rules (depth, size,
 * integers only) stay the server's `422 invalid_payload`; so does a duplicate key, which only the
 * raw request text still shows.
 */
const Payload = z
  .custom<Record<string, unknown>>(isObject, "payload must be a JSON object")
  .meta({ type: "object", additionalProperties: {} });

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
    // Keys inside it are customer data, never read as a tenant or user.
    payload: Payload,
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
  .object({
    action_id: Uuid,
    execution_token: ExecutionToken,
    expires_at: Rfc3339,
    snapshot_hash: Hash,
  })
  .strict();
export type ExecutionTokenResponse = z.infer<typeof ExecutionTokenResponse>;

// §4.3 Result report.
const USAGE_KEY = /^[a-z][a-z0-9_]{0,63}$/;
/** Keys that name a tenant or a user are never information (spec §1.4). */
const PRINCIPAL_KEYS = new Set([
  "org_id",
  "client_id",
  "agent_id",
  "user_id",
  "tenant",
  "tenant_id",
]);
const UsageValue = z.union([
  z
    .string()
    .max(256)
    .regex(/^[^\p{Cc}]*$/u),
  z.number().int(),
  z.boolean(),
]);
/**
 * Information about the usage. Checked on the **raw** keys, so an own `__proto__` key is refused
 * (it cannot match `USAGE_KEY`) instead of being dropped by a rebuild.
 */
const Usage = z
  .custom<Record<string, string | number | boolean>>(
    (v) =>
      isObject(v) &&
      Object.keys(v).length <= 32 &&
      Object.entries(v).every(
        ([k, val]) =>
          USAGE_KEY.test(k) &&
          !PRINCIPAL_KEYS.has(k) &&
          UsageValue.safeParse(val).success &&
          (!k.endsWith("_micros") || NonNegativeMicros.safeParse(val).success),
      ),
    "usage: at most 32 entries; keys a-z, 0-9 and _; no tenant or user key; a *_micros value is a canonical string",
  )
  .meta({
    type: "object",
    maxProperties: 32,
    propertyNames: { pattern: USAGE_KEY.source },
    additionalProperties: { type: ["string", "integer", "boolean"] },
  });

export const ReportedCostItem = z
  .object({
    provider_id: ProviderId,
    provider_request_id: AsciiId,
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
    // Any string: a token that is not the action's own is the generic 404 (spec §4.3), so the
    // schema must not turn a malformed or oversized token into a 400.
    execution_token: z.string(),
    outcome: z.enum(["succeeded", "failed", "unknown"]),
    external_action_id: AsciiId.optional(),
    cost: ReportedCost,
  })
  .strict();
export type ReportResultRequest = z.infer<typeof ReportResultRequest>;

export const ReportResultResponse = z
  .object({
    action_id: Uuid,
    execution_status: ExecutionStatus,
    evidence_level: EvidenceLevel,
    late: z.boolean(),
    cost: z.discriminatedUnion("state", [
      z.object({ state: z.literal("unknown") }).strict(),
      z
        .object({
          state: z.literal("reported"),
          items: z.array(
            z
              .object({
                provider_id: ProviderId,
                provider_request_id: AsciiId,
                amount_micros: NonNegativeMicros,
                /** `duplicate`: this id was already reported, so it is not counted again. */
                status: z.enum(["recorded", "duplicate"]),
              })
              .strict(),
          ),
        })
        .strict(),
    ]),
  })
  .strict();
export type ReportResultResponse = z.infer<typeof ReportResultResponse>;
