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
