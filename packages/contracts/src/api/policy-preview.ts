import { z } from "zod";
import { OutRfc3339, Uuid } from "./common.js";
import { POLICY_DECISIONS } from "./delegated.js";
import { PolicyDocument } from "./policy.js";

/**
 * `POST /v1/policy/preview` (docs/api-spec-v1.md §4.5a; docs/debut/f5-sandbox-replay-spec.md §2, §5;
 * C1's shape in issue #810): what a draft policy would have decided for the org's own recent
 * actions. A read: no `Idempotency-Key`, nothing written to tenant tables or events. The draft is
 * checked by the same `PolicyDocument` as a publish, so a bad one is `422 invalid_policy` before
 * anything is read.
 */
export const PolicyPreviewRequest = z
  .object({ document: PolicyDocument, period_days: z.union([z.literal(7), z.literal(30)]) })
  .strict();
export type PolicyPreviewRequest = z.infer<typeof PolicyPreviewRequest>;

const Decision = z.enum(POLICY_DECISIONS);

export const PolicyPreviewRow = z
  .object({
    action_id: Uuid,
    type: z.string().min(1).max(64),
    created_at: OutRfc3339,
    /** A sandbox action (ADR-014 §2.6): the preview lists it, marked. */
    sandbox: z.boolean(),
    /** What the active policy decided at the time. */
    decision_then: Decision,
    /** What the draft decides now; `unreadable` when the stored action cannot be evaluated. */
    decision_draft: z.union([Decision, z.literal("unreadable")]),
    /** The ids of the rules of the draft that matched (policy rule ids, never payload text). */
    matched_rule_ids: z.array(z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/)).max(100),
  })
  .strict();
export type PolicyPreviewRow = z.infer<typeof PolicyPreviewRow>;

export const PolicyPreviewResponse = z
  .object({
    /** Newest first, at most 500; `more` says rows exist beyond them. */
    data: z.array(PolicyPreviewRow).max(500),
    /** Only the pairs with a count above 0. */
    totals: z
      .array(
        z
          .object({
            then: Decision,
            draft: z.union([Decision, z.literal("unreadable")]),
            count: z.number().int().positive(),
          })
          .strict(),
      )
      .max(12),
    /** Actions the draft would send to a person minus those the active policy did: may be negative. */
    require_approval_net: z.number().int(),
    more: z.boolean(),
  })
  .strict();
export type PolicyPreviewResponse = z.infer<typeof PolicyPreviewResponse>;
