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
