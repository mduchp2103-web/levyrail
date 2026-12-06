import { z } from "zod";
import { BudgetStatus } from "./budget.js";
import { Currency, OutMicros, OutRfc3339, Uuid } from "./common.js";
import { EVIDENCE_LEVELS, POLICY_DECISIONS } from "./delegated.js";

/**
 * The monthly report read, `GET /v1/report?month=YYYY-MM` (docs/api-spec-v1.md §4.9;
 * docs/debut/f3-whitelabel-report-spec.md §2, §4; C1's shape in issue #810). Every number is
 * counted by the database in one snapshot; the page never adds. A count is a plain integer, money
 * is an integer string of micro-units (hard rule 1), and a pending cost is **never** `"0"`: it has
 * no amount at all (hard rule 7). The note a person typed to settle an UNKNOWN action is not in any
 * row (it may hold personal data).
 */

/** `YYYY-MM`, a calendar month in UTC. */
const Month = z.string().regex(/^[0-9]{4}-(0[1-9]|1[0-2])$/);

export const ReportQuery = z.object({ month: Month }).strict();
export type ReportQuery = z.infer<typeof ReportQuery>;

const Count = z.number().int().nonnegative();

export const ReportTotals = z
  .object({
    proposed: Count,
    approved_by_person: Count,
    refused_by_person: Count,
    refused_by_policy: Count,
    /** The ledger's end states, never merged. */
    succeeded: Count,
    failed: Count,
    unknown: Count,
    /** Not yet at an end state. */
    in_progress: Count,
    succeeded_by_evidence: z
      .object({ verified: Count, observed: Count, self_reported: Count })
      .strict(),
  })
  .strict();

/** One element per currency; the cost is counted by the month of the action, not of the entry. */
export const ReportCost = z
  .object({
    currency: Currency,
    metered_micros: OutMicros,
    reconciled_micros: OutMicros,
    /** How many actions still wait for a figure: a count, because an unknown amount has no number. */
    pending_actions: Count,
  })
  .strict();

/**
 * A pending or not applicable cost has **no amount** (never "0", hard rule 7): `amount` is null
 * exactly then. A figure is `{ amount_micros, currency }`, the shape of the cost lines elsewhere.
 */
const RowCost = z
  .object({
    state: z.enum(["pending", "metered", "reconciled", "not_applicable"]),
    amount: z.object({ amount_micros: OutMicros, currency: Currency }).strict().nullable(),
  })
  .strict()
  .refine((c) => (c.state === "metered" || c.state === "reconciled") === (c.amount !== null), {
    message: "a figure exists exactly for a metered or reconciled cost",
    path: ["amount"],
  });

export const ReportRow = z
  .object({
    action_id: Uuid,
    created_at: OutRfc3339,
    type: z.string().min(1).max(64),
    /** A host or a site name: no path, no query. Null for a type that names no target. */
    target: z.string().max(253).nullable(),
    agent_name: z.string().min(1).max(64),
    policy_decision: z.enum(POLICY_DECISIONS),
    /** Null when the policy needed no person. */
    approval: z.enum(["approved", "refused", "waiting"]).nullable(),
    outcome: z.enum(["SUCCEEDED", "FAILED", "UNKNOWN"]).nullable(),
    evidence_level: z.enum(EVIDENCE_LEVELS).nullable(),
    /** A person settled an UNKNOWN end; their note is never returned. */
    settled_by_customer: z.boolean(),
    cost: RowCost,
  })
  .strict();
export type ReportRow = z.infer<typeof ReportRow>;

export const MonthlyReport = z
  .object({
    month: Month,
    generated_at: OutRfc3339,
    totals: ReportTotals,
    cost: z.array(ReportCost).max(50),
    /** The current month only, exactly as `GET /v1/budget` answers; null for a past month. */
    budget: BudgetStatus.nullable(),
    /** Newest first, at most 500; `more` says rows exist beyond them. */
    rows: z.array(ReportRow).max(500),
    more: z.boolean(),
  })
  .strict();
export type MonthlyReport = z.infer<typeof MonthlyReport>;
