import { z } from "zod";
import { Hash, OutRfc3339, Uuid } from "./common.js";
import {
  ActionTypeName,
  EVIDENCE_LEVELS,
  EXECUTION_MODES,
  EXECUTION_STATUS_VALUES,
} from "./delegated.js";

/**
 * The public status of an action and the list of actions (docs/api-spec-v1.md §3.1, §4.8, §4.9;
 * ADR-006 §2.7, ADR-007 §2.1, §2.8). One shape for a delegated action and for the managed
 * WordPress demo: `workflow_id`, `site_id` and `post_id` are null for a delegated one.
 *
 * Answers are strict so the server checks its own output; the OpenAPI document opens response
 * objects so a client ignores fields it does not know (spec §1.5, §1.9). The three status axes
 * are closed lists, equal to the database's (a test compares them).
 */
export const AUTHORIZATION_STATUS_VALUES = [
  "PENDING",
  "AUTHORIZED",
  "DENIED",
  "REJECTED",
  "EXPIRED",
  "CANCELLED",
  "INVALIDATED",
] as const;
export const VERIFICATION_STATUS_VALUES = ["NOT_CHECKED", "VERIFIED", "FAILED", "UNKNOWN"] as const;

type ExecutionStatus = (typeof EXECUTION_STATUS_VALUES)[number];
/** The levels other than `verified` that an execution status can have (ADR-007 §2.8). */
const OUTCOME_LEVELS: Record<ExecutionStatus, readonly (typeof EVIDENCE_LEVELS)[number][]> = {
  NOT_STARTED: [],
  QUEUED: [],
  DISPATCHING: [],
  SUCCEEDED: ["self_reported", "observed"],
  FAILED: ["self_reported", "observed"],
  UNKNOWN: ["self_reported"],
};

const Axes = z
  .object({
    authorization: z.enum(AUTHORIZATION_STATUS_VALUES),
    execution: z.enum(EXECUTION_STATUS_VALUES),
    verification: z.enum(VERIFICATION_STATUS_VALUES),
  })
  .strict();

export const ActionStatusV1 = z
  .object({
    action_id: Uuid,
    type: ActionTypeName,
    execution_mode: z.enum(EXECUTION_MODES),
    workflow_id: Uuid.nullable(),
    site_id: Uuid.nullable(),
    post_id: z.string().min(1).max(255).nullable(),
    status: Axes,
    evidence_level: z.enum(EVIDENCE_LEVELS).nullable(),
    snapshot_hash: Hash,
    expires_at: OutRfc3339,
    closed_at: OutRfc3339.nullable(),
  })
  .strict()
  // A CMS target is a site and a post together (actions_target_shape).
  .refine((a) => (a.site_id === null) === (a.post_id === null), {
    message: "site_id and post_id are both set or both null",
    path: ["post_id"],
  })
  // The WordPress path has a dispatch job and attempts; a delegated action has neither
  // (actions_cms_post_managed, ADR-007 §2.2).
  .refine((a) => a.site_id === null || a.execution_mode === "managed", {
    message: "an action with a CMS target is managed",
    path: ["execution_mode"],
  })
  // Hard rule 6: `verified` rests on a VERIFIED verification and on nothing else, so a
  // self-reported result is never shown as verified (ADR-007 §2.8).
  .refine((a) => (a.evidence_level === "verified") === (a.status.verification === "VERIFIED"), {
    message: "evidence_level is verified exactly when verification is VERIFIED",
    path: ["evidence_level"],
  })
  // Verification is about an executed effect (actions_verification_needs_execution, issue #193):
  // with the rule above, `verified` is never shown on an action that did not succeed (ADR-007 §2.8).
  .refine((a) => a.status.verification === "NOT_CHECKED" || a.status.execution === "SUCCEEDED", {
    message: "a verification status other than NOT_CHECKED needs execution SUCCEEDED",
    path: ["status", "verification"],
  })
  // The other levels follow the outcome, as the database derives them (action_evidence_level):
  // none before there is one, and `observed` only for an outcome Levyrail saw itself.
  .refine(
    (a) =>
      a.evidence_level === null ||
      a.evidence_level === "verified" ||
      OUTCOME_LEVELS[a.status.execution].includes(a.evidence_level),
    { message: "evidence_level does not fit the execution status", path: ["evidence_level"] },
  );
export type ActionStatusV1 = z.infer<typeof ActionStatusV1>;

/** An opaque cursor: base64url, as the server writes it. */
const Cursor = z.string().regex(/^[A-Za-z0-9_-]{1,512}$/);

/**
 * `GET /v1/actions` query (§4.8). Values arrive as text: `limit` is plain digits from 1 to 100.
 * There is no tenant, agent or site filter: the scope comes from the key (hard rule 2).
 */
export const ListActionsQuery = z
  .object({
    authorization_status: z.enum(AUTHORIZATION_STATUS_VALUES).optional(),
    execution_status: z.enum(EXECUTION_STATUS_VALUES).optional(),
    verification_status: z.enum(VERIFICATION_STATUS_VALUES).optional(),
    type: ActionTypeName.optional(),
    execution_mode: z.enum(EXECUTION_MODES).optional(),
    limit: z
      .string()
      .regex(/^([1-9][0-9]?|100)$/)
      .optional(),
    cursor: Cursor.optional(),
  })
  .strict();
export type ListActionsQuery = z.infer<typeof ListActionsQuery>;

export const ListActionsResponse = z
  .object({ data: z.array(ActionStatusV1), next_cursor: Cursor.nullable() })
  .strict();
export type ListActionsResponse = z.infer<typeof ListActionsResponse>;
