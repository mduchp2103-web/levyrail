import { z } from "zod";
import { Currency, OutMicros, OutRfc3339, OutSignedMicros, Uuid, freeText } from "./common.js";

/** `GET /v1/budget` (docs/api-spec-v1.md §4.4; ADR-007 §2.7). A read: it holds nothing. */
export const BudgetStatus = z
  .object({
    budget_id: Uuid,
    currency: Currency,
    period: z
      .object({ start: OutRfc3339, end: OutRfc3339 })
      .strict()
      // Compared as instants, to the millisecond: offsets and fractions are read, not compared as text.
      .refine((p) => Date.parse(p.end) > Date.parse(p.start), {
        message: "period.end must be after period.start",
      }),
    limit_micros: OutMicros,
    spent_micros: OutMicros,
    held_micros: OutMicros,
    /** Only this one can be negative: the budget is overdrawn after an overage. */
    available_micros: OutSignedMicros,
    blocked: z.boolean(),
    blocked_reason: z.string().nullable(),
  })
  .strict()
  // budgets_block_reason: a budget is blocked exactly when it has a reason.
  .refine((b) => b.blocked === (b.blocked_reason !== null), {
    message: "blocked_reason is set exactly when blocked",
    path: ["blocked_reason"],
  });
export type BudgetStatus = z.infer<typeof BudgetStatus>;

/** `POST /v1/actions/{id}/resolution` (§4.7): an operator settles an UNKNOWN (ADR-007 §2.4). */
export const ResolveUnknownRequest = z
  .object({
    resolution: z.enum(["confirmed_not_written", "confirmed_executed"]),
    note: freeText(1000),
  })
  .strict();
export type ResolveUnknownRequest = z.infer<typeof ResolveUnknownRequest>;

/**
 * After a resolution the action is FAILED or SUCCEEDED, and the evidence is the operator's word:
 * `self_reported` (ADR-007 §2.4, §2.8). Never `verified` on an action that did not execute.
 */
export const ResolveUnknownResponse = z
  .object({
    action_id: Uuid,
    execution_status: z.enum(["FAILED", "SUCCEEDED"]),
    evidence_level: z.literal("self_reported"),
  })
  .strict();
export type ResolveUnknownResponse = z.infer<typeof ResolveUnknownResponse>;

/**
 * `GET /v1/budget/open` (ADR-004d §2.2 point 1; spec §4.4a): what waits for the owner's decision, in
 * every budget of the org, the sandbox ones too.
 */
export const BudgetBlock = z
  .object({
    block_id: Uuid,
    currency: Currency,
    sandbox: z.boolean(),
    since: OutRfc3339,
    reason: z.string().min(1),
    /** The operation whose report caused the block; null for a block older than its record. */
    operation_id: Uuid.nullable(),
    action_id: Uuid.nullable(),
  })
  .strict()
  .refine((b) => b.operation_id !== null || b.action_id === null, {
    message: "an action is named only with its operation",
    path: ["action_id"],
  });
export type BudgetBlock = z.infer<typeof BudgetBlock>;

/** An amount that is known; where nothing is known the field is null, not zero (hard rule 7). */
const KnownAmount = z.object({ amount_micros: OutMicros, currency: Currency }).strict();

export const HELD_COST_REASONS = ["no_cost_reported", "usage_held_elsewhere"] as const;

export const HeldCost = z
  .object({
    operation_id: Uuid,
    /** Null for a generation step, which has no action. */
    action_id: Uuid.nullable(),
    action_type: z.string().min(1).nullable(),
    currency: Currency,
    sandbox: z.boolean(),
    held_micros: OutMicros,
    /** What was metered so far; null when nothing was. */
    metered: KnownAmount.nullable(),
    since: OutRfc3339,
    reason: z.enum(HELD_COST_REASONS),
  })
  .strict()
  .refine((h) => (h.action_id === null) === (h.action_type === null), {
    message: "action_type is set exactly when action_id is",
    path: ["action_type"],
  });
export type HeldCost = z.infer<typeof HeldCost>;

const Cursor = z.string().regex(/^[A-Za-z0-9_-]{1,512}$/);

/** `limit` and `cursor` page `held`; `blocks` is always whole. */
export const ListOpenBudgetQuery = z
  .object({
    limit: z
      .string()
      .regex(/^([1-9][0-9]?|100)$/)
      .optional(),
    cursor: Cursor.optional(),
  })
  .strict();
export type ListOpenBudgetQuery = z.infer<typeof ListOpenBudgetQuery>;

export const OpenBudget = z
  .object({
    blocks: z.array(BudgetBlock),
    held: z.object({ data: z.array(HeldCost), next_cursor: Cursor.nullable() }).strict(),
  })
  .strict();
export type OpenBudget = z.infer<typeof OpenBudget>;

/** `POST /v1/budget/held/{operation_id}/settle` (ADR-004d §2.2 point 2, §2.4). */
export const SettleHeldCostRequest = z
  .object({ decision: z.enum(["not_charged", "charged_at_cap"]), note: freeText(1000) })
  .strict();
export type SettleHeldCostRequest = z.infer<typeof SettleHeldCostRequest>;

/** The stored decision; the same decision again gives the same body. */
export const SettledHeldCost = z
  .object({
    operation_id: Uuid,
    decision: z.enum(["not_charged", "charged_at_cap"]),
    /** `RELEASED`: nothing was spent. `METERED`: `metered` was. */
    cost_status: z.enum(["RELEASED", "METERED"]),
    /** All that is metered on the operation now, rounded up; null when the hold was released. */
    metered: KnownAmount.nullable(),
    note: z.string().min(1),
    settled_at: OutRfc3339,
  })
  .strict()
  .refine((s) => (s.cost_status === "METERED") === (s.metered !== null), {
    message: "metered is set exactly when METERED",
    path: ["metered"],
  })
  .refine((s) => s.decision !== "charged_at_cap" || s.cost_status === "METERED", {
    message: "a cost charged at the cap is METERED",
    path: ["cost_status"],
  });
export type SettledHeldCost = z.infer<typeof SettledHeldCost>;

/** `POST /v1/budget/blocks/{block_id}/clear` (ADR-004d §2.2 point 3). */
export const ClearBudgetBlockRequest = z.object({ note: freeText(1000) }).strict();
export type ClearBudgetBlockRequest = z.infer<typeof ClearBudgetBlockRequest>;

/** The stored clearing; a second clearing of the same block gives the first one. */
export const ClearedBudgetBlock = z
  .object({
    block_id: Uuid,
    note: z.string().min(1),
    cleared_at: OutRfc3339,
    /** False while another block of the same budget stands. */
    budget_open: z.boolean(),
  })
  .strict();
export type ClearedBudgetBlock = z.infer<typeof ClearedBudgetBlock>;
