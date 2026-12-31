import { z } from "zod";
import { Currency, OutMicros, OutRfc3339, Uuid, freeText } from "./common.js";

// ADR-004d §2.2 (docs/api-spec-v1.md §4.4a): what waits for an owner in the budgets of the org, and
// the owner's two decisions. Session only, role `owner`. Nothing here is on a receipt by itself.

const Cursor = z.string().regex(/^[A-Za-z0-9_-]{1,512}$/);

/** `GET /v1/budget/open` query: the page of the held costs. The blocks are always complete. */
export const OpenBudgetQuery = z
  .object({
    limit: z
      .string()
      .regex(/^([1-9][0-9]?|100)$/)
      .optional(),
    cursor: Cursor.optional(),
  })
  .strict();
export type OpenBudgetQuery = z.infer<typeof OpenBudgetQuery>;

/** One block in force. The operation is null for a block older than the record of blocks. */
export const BudgetBlock = z
  .object({
    block_id: Uuid,
    currency: Currency,
    sandbox: z.boolean(),
    since: OutRfc3339,
    /** `overage`, or the word a person of Levyrail wrote: show an unknown one as it is. */
    reason: z.string(),
    operation_id: Uuid.nullable(),
    action_id: Uuid.nullable(),
  })
  .strict();
export type BudgetBlock = z.infer<typeof BudgetBlock>;

export const HELD_COST_REASONS = ["no_cost_reported", "usage_held_elsewhere"] as const;

/** One held cost. The held amount is an estimate and never a cost (hard rule 7). */
export const HeldCost = z
  .object({
    operation_id: Uuid,
    /** Null for a generation step, which has no action. */
    action_id: Uuid.nullable(),
    action_type: z.string().nullable(),
    currency: Currency,
    sandbox: z.boolean(),
    held_micros: OutMicros,
    /** What was metered so far; null when nothing was reported, which is not `0` (hard rule 7). */
    metered: z.object({ amount_micros: OutMicros, currency: Currency }).strict().nullable(),
    since: OutRfc3339,
    reason: z.enum(HELD_COST_REASONS),
  })
  .strict();
export type HeldCost = z.infer<typeof HeldCost>;

export const OpenBudget = z
  .object({
    blocks: z.array(BudgetBlock),
    held: z.array(HeldCost),
    next_cursor: Cursor.nullable(),
  })
  .strict();
export type OpenBudget = z.infer<typeof OpenBudget>;

export const SETTLE_DECISIONS = ["not_charged", "charged_at_cap"] as const;

/** `POST /v1/budget/held/{operation_id}/settle`. */
export const SettleHeldCostRequest = z
  .object({ decision: z.enum(SETTLE_DECISIONS), note: freeText(1000) })
  .strict();
export type SettleHeldCostRequest = z.infer<typeof SettleHeldCostRequest>;

/** The stored decision; the same answer again for the same decision. */
export const SettleHeldCostResponse = z
  .object({
    operation_id: Uuid,
    decision: z.enum(SETTLE_DECISIONS),
    /** `released`: nothing was spent. `metered`: something was, now or in an earlier report. */
    cost_status: z.enum(["released", "metered"]),
    note: z.string(),
    decided_at: OutRfc3339,
    decided_by_user_id: Uuid,
  })
  .strict()
  .refine((r) => r.cost_status === "metered" || r.decision === "not_charged", {
    message: "a cost charged at the hold is metered",
    path: ["cost_status"],
  });
export type SettleHeldCostResponse = z.infer<typeof SettleHeldCostResponse>;

/** `POST /v1/budget/blocks/{block_id}/clear`. */
export const ClearBudgetBlockRequest = z.object({ note: freeText(1000) }).strict();
export type ClearBudgetBlockRequest = z.infer<typeof ClearBudgetBlockRequest>;

/** The stored clearing. `budget_open` is false while another block of the same budget stands. */
export const ClearBudgetBlockResponse = z
  .object({
    block_id: Uuid,
    note: z.string(),
    cleared_at: OutRfc3339,
    cleared_by_user_id: Uuid,
    budget_open: z.boolean(),
  })
  .strict();
export type ClearBudgetBlockResponse = z.infer<typeof ClearBudgetBlockResponse>;
