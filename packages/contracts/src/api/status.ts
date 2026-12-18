import { z } from "zod";
import { AsciiId, Hash, OutRfc3339, Uuid } from "./common.js";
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

type VerificationStatus = (typeof VERIFICATION_STATUS_VALUES)[number];
type EvidenceLevel = (typeof EVIDENCE_LEVELS)[number];

/**
 * What the axes and the evidence level may say together, as one list of problems (empty when all is
 * well); the status and the receipt both use it, so they cannot disagree (ADR-007 §2.8):
 * - hard rule 6: `verified` rests on a VERIFIED verification and on nothing else, so a
 *   self-reported result is never shown as verified;
 * - verification is about an executed effect (`actions_verification_needs_execution`, issue
 *   #193): with the rule above, `verified` is never shown on an action that did not succeed;
 * - the other levels follow the outcome as the database derives them (`action_evidence_level`):
 *   none before there is one, and `observed` only for an outcome Levyrail saw itself.
 */
export const evidenceProblems = (
  axes: { execution: ExecutionStatus; verification: VerificationStatus },
  level: EvidenceLevel | null,
  /** Where the verification axis is in the object that is being checked. */
  verificationPath: string[] = ["status", "verification"],
): { message: string; path: string[] }[] => {
  const problems: { message: string; path: string[] }[] = [];
  if ((level === "verified") !== (axes.verification === "VERIFIED"))
    problems.push({
      message: "evidence_level is verified exactly when verification is VERIFIED",
      path: ["evidence_level"],
    });
  if (axes.verification !== "NOT_CHECKED" && axes.execution !== "SUCCEEDED")
    problems.push({
      message: "a verification status other than NOT_CHECKED needs execution SUCCEEDED",
      path: verificationPath,
    });
  if (level !== null && level !== "verified" && !OUTCOME_LEVELS[axes.execution].includes(level))
    problems.push({
      message: "evidence_level does not fit the execution status",
      path: ["evidence_level"],
    });
  return problems;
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
    /** True for an action proposed with a sandbox key (ADR-014 §2.6); always present. */
    sandbox: z.boolean(),
    workflow_id: Uuid.nullable(),
    site_id: Uuid.nullable(),
    post_id: AsciiId.nullable(),
    status: Axes,
    evidence_level: z.enum(EVIDENCE_LEVELS).nullable(),
    snapshot_hash: Hash,
    expires_at: OutRfc3339,
    closed_at: OutRfc3339.nullable(),
    /**
     * Undo (ADR-020 §3.6): the id of the action this one reverses; the id of this action's live
     * undo (§2.3); and that undo's id once it is VERIFIED. `undo` and `undone_by` are read live,
     * never signed (§2.7). Optional until the reads fill them (ADR-020 §6 item 2), then required.
     */
    undoes: Uuid.nullable().optional(),
    undo: Uuid.nullable().optional(),
    undone_by: Uuid.nullable().optional(),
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
  .superRefine((a, ctx) => {
    for (const problem of evidenceProblems(a.status, a.evidence_level))
      ctx.addIssue({ code: "custom", ...problem });
    // `undone_by` is the live undo once VERIFIED (ADR-020 §3.6), so it is that undo's id or null.
    if (a.undone_by != null && a.undone_by !== a.undo)
      ctx.addIssue({ code: "custom", path: ["undone_by"], message: "undone_by is the id in undo" });
    // An undo is never undone (ADR-020 §2.2 item 2).
    if (a.undoes != null && (a.undo != null || a.undone_by != null))
      ctx.addIssue({ code: "custom", path: ["undo"], message: "an undo has no undo of its own" });
  });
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
