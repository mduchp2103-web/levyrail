import { z } from "zod";
import { Currency, NonNegativeMicros, Rfc3339, SignedMicros, Uuid, freeText } from "./common.js";
import { EVIDENCE_LEVELS, EXECUTION_STATUS_VALUES } from "./delegated.js";

/** `GET /v1/budget` (docs/api-spec-v1.md §4.4; ADR-007 §2.7). A read: it holds nothing. */
export const BudgetStatus = z
  .object({
    budget_id: Uuid,
    currency: Currency,
    period: z
      .object({ start: Rfc3339, end: Rfc3339 })
      .strict()
      .refine((p) => Date.parse(p.end) > Date.parse(p.start), {
        message: "period.end must be after period.start",
      }),
    limit_micros: NonNegativeMicros,
    spent_micros: NonNegativeMicros,
    held_micros: NonNegativeMicros,
    /** Only this one can be negative: the budget is overdrawn after an overage. */
    available_micros: SignedMicros,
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

export const ResolveUnknownResponse = z
  .object({
    action_id: Uuid,
    execution_status: z.enum(EXECUTION_STATUS_VALUES),
    evidence_level: z.enum(EVIDENCE_LEVELS).nullable(),
  })
  .strict();
export type ResolveUnknownResponse = z.infer<typeof ResolveUnknownResponse>;
