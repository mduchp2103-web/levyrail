import { z } from "zod";
import { Currency, Hash, NonNegativeMicros, Rfc3339, Uuid, freeText } from "./common.js";

/**
 * Policy and kill switch bodies (docs/api-spec-v1.md §4.5, §4.6; ADR-008). The policy document is
 * public contract: a customer writes it. Whether a document is acceptable beyond its shape (an
 * ALLOW rule without `action_type`, the canonical size) is the server's `422 invalid_policy`.
 */
const DAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
const Clock = z.string().regex(/^([01][0-9]|2[0-3]):[0-5][0-9]$/);
/** An exact action type, or `<domain>.*` (ADR-008 §2.3). */
const ActionPattern = z.string().regex(/^[a-z][a-z0-9_]{0,31}\.([a-z][a-z0-9_]{0,63}|\*)$/);
const LABEL = "[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?";
/** Lower case, exact or `*.suffix` on a label boundary. */
const HostPattern = z
  .string()
  .max(253)
  .regex(new RegExp(`^(\\*\\.)?${LABEL}(\\.${LABEL})*$`));
const UrlPrefix = z
  .string()
  .max(2048)
  .regex(/^https?:\/\/\S+$/);

export const PolicyCondition = z
  .object({
    action_type: z.array(ActionPattern).min(1).optional(),
    estimated_cost: z
      .object({
        currency: Currency,
        lte_micros: NonNegativeMicros.optional(),
        gte_micros: NonNegativeMicros.optional(),
      })
      .strict()
      .optional(),
    target: z
      .object({
        hosts: z.array(HostPattern).min(1).optional(),
        url_prefixes: z.array(UrlPrefix).min(1).optional(),
      })
      .strict()
      .optional(),
    time_utc: z
      .object({ days: z.array(z.enum(DAYS)).min(1).max(7), from: Clock, to: Clock })
      .strict()
      .optional(),
  })
  .strict();
export type PolicyCondition = z.infer<typeof PolicyCondition>;

export const PolicyRule = z
  .object({
    id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
    effect: z.enum(["ALLOW", "DENY", "REQUIRE_APPROVAL"]),
    when: PolicyCondition.optional(),
  })
  .strict();
export type PolicyRule = z.infer<typeof PolicyRule>;

/** `default` can never be `ALLOW` (ADR-008 §2.3). */
export const PolicyDocument = z
  .object({
    schema: z.literal("levyrail.policy.v1"),
    default: z.enum(["REQUIRE_APPROVAL", "DENY"]),
    rules: z.array(PolicyRule).max(100),
  })
  .strict();
export type PolicyDocument = z.infer<typeof PolicyDocument>;

/** `GET /v1/policy`: the active version, or `{ version: null }` when the org has none. */
export const PolicyVersion = z.union([
  z.object({ version: z.null() }).strict(),
  z
    .object({
      version: z.number().int().min(1),
      document_hash: Hash,
      created_at: Rfc3339,
      document: PolicyDocument,
    })
    .strict(),
]);
export type PolicyVersion = z.infer<typeof PolicyVersion>;

export const PublishPolicyRequest = z.object({ document: PolicyDocument }).strict();
export type PublishPolicyRequest = z.infer<typeof PublishPolicyRequest>;

export const PublishPolicyResponse = z
  .object({ version: z.number().int().min(1), document_hash: Hash, created_at: Rfc3339 })
  .strict();
export type PublishPolicyResponse = z.infer<typeof PublishPolicyResponse>;

const KillSwitchState = z.enum(["on", "off"]);

/** `api_key_id` is required for the `api_key` scope and refused for `org`. */
export const SetKillSwitchRequest = z
  .object({
    scope: z.enum(["org", "api_key"]),
    api_key_id: Uuid.optional(),
    state: KillSwitchState,
    reason: freeText(500),
  })
  .strict()
  .refine((r) => (r.scope === "api_key") === (r.api_key_id !== undefined), {
    message: "api_key_id is required for the api_key scope and refused for org",
    path: ["api_key_id"],
  });
export type SetKillSwitchRequest = z.infer<typeof SetKillSwitchRequest>;

export const KillSwitchRecord = z
  .object({
    scope: z.enum(["org", "api_key"]),
    api_key_id: Uuid.nullable(),
    state: KillSwitchState,
    reason: z.string(),
    occurred_at: Rfc3339,
  })
  .strict();
export type KillSwitchRecord = z.infer<typeof KillSwitchRecord>;

/** A tenant sees "global on", never the operator's reason (ADR-008 §2.5). */
export const KillSwitchStatus = z
  .object({
    org: z.object({ state: KillSwitchState, since: Rfc3339.nullable() }).strict(),
    api_keys: z.array(
      z.object({ api_key_id: Uuid, state: KillSwitchState, since: Rfc3339 }).strict(),
    ),
    global: z.object({ state: KillSwitchState }).strict(),
  })
  .strict();
export type KillSwitchStatus = z.infer<typeof KillSwitchStatus>;
