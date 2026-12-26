import { z } from "zod";
import { BudgetStatus } from "./budget.js";
import { Currency, OutMicros, OutRfc3339, Uuid } from "./common.js";
import { EVIDENCE_LEVELS, POLICY_DECISIONS } from "./delegated.js";
import { PublicId } from "./auth.js";
import { AddressOut, Network } from "./x402.js";

/**
 * The monthly report read, `GET /v1/report?month=YYYY-MM` (docs/api-spec-v1.md §4.12;
 * docs/debut/f3-whitelabel-report-spec.md §2, §4; C1's shape in issue #810). Every number is
 * counted by the database in one snapshot; the page never adds. A count is a plain integer, money
 * is an integer string of micro-units (hard rule 1), and a pending cost is **never** `"0"`: it has
 * no amount at all (hard rule 7). The note a person typed to settle an UNKNOWN action is not in any
 * row (it may hold personal data).
 */

/**
 * `YYYY-MM`, a calendar month in UTC that the database can read: not the year 0000 (PostgreSQL has
 * none) and not `9999-12` (its end is in a year of five digits).
 */
const Month = z.string().regex(/^(?!0000-)(?!9999-12$)[0-9]{4}-(0[1-9]|1[0-2])$/);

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
    /**
     * ADR-027 §7 (A2, F8-1, F8-2): the rows whose `approval` is `invalidated` or `expired`, and the
     * successes whose own independent read did not match (a part of `succeeded`). Optional until the
     * count fills them (§7.3): absent, never `null` in their place.
     */
    invalidated: Count.optional(),
    expired: Count.optional(),
    verification_failed: Count.optional(),
  })
  .strict();

/** One element per currency; the cost is counted by the month of the action, not of the entry. */
export const ReportCost = z
  .object({
    currency: Currency,
    metered_micros: OutMicros,
    /**
     * Where the metered figure comes from (F3 §2.3; founder 7/12, #278 7485017170 item 6), always
     * `metered = self_reported + measured`: **self-reported** is what the customer's side said (the
     * agent's result report, or a person who settled an UNKNOWN at the hold), neither measured nor
     * checked by Levyrail; **measured** is what Levyrail's gateway measured (a workflow's
     * generation). The **checked** figure is `reconciled_micros`, read from a provider's bill.
     */
    self_reported_micros: OutMicros,
    measured_micros: OutMicros,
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
    /** `self_reported_micros`: the self-reported part of `amount_micros` (§2.3), possibly "0". */
    amount: z
      .object({ amount_micros: OutMicros, currency: Currency, self_reported_micros: OutMicros })
      .strict()
      .nullable(),
  })
  .strict()
  .refine((c) => (c.state === "metered" || c.state === "reconciled") === (c.amount !== null), {
    message: "a figure exists exactly for a metered or reconciled cost",
    path: ["amount"],
  });

/**
 * What the agent reported it paid by x402 (ADR-009 §2.6) for the month's actions, from their
 * `succeeded` reports, per network and asset. An amount in the asset's atomic units: never
 * converted and never added to a cost (ADR-009 §2.2). Version 1 checks no chain (F6 D3), so every
 * payment here is **self-reported**. A sum of 256-bit amounts may need more than 78 digits.
 */
export const ReportX402Payments = z
  .object({
    network: Network,
    asset: AddressOut,
    amount: z.string().regex(/^(0|[1-9][0-9]{0,89})$/),
    payments: z.number().int().positive(),
  })
  .strict();

export const ReportRow = z
  .object({
    action_id: Uuid,
    created_at: OutRfc3339,
    type: z.string().min(1).max(64),
    /** A host or a site name: no path, no query. Null for a type that names no target. */
    target: z.string().max(253).nullable(),
    agent_name: z.string().min(1).max(64),
    policy_decision: z.enum(POLICY_DECISIONS),
    /**
     * The authorization's end state first, then the decision (ADR-027 §7.2 item 1): `invalidated` or
     * `expired` when a person was needed or decided and the authorization ended so. Null when no
     * person was needed, or a request was withdrawn before any decision.
     */
    approval: z.enum(["approved", "refused", "waiting", "invalidated", "expired"]).nullable(),
    outcome: z.enum(["SUCCEEDED", "FAILED", "UNKNOWN"]).nullable(),
    evidence_level: z.enum(EVIDENCE_LEVELS).nullable(),
    /**
     * ADR-027 §7.2 item 2 (F8-1): the action's verification state at the snapshot, in the receipt's
     * words. A success whose read failed is `SUCCEEDED` with `FAILED`. Optional until the count
     * fills it (§7.3): absent, never `null` in its place.
     */
    verification: z.enum(["VERIFIED", "FAILED", "UNKNOWN", "NOT_CHECKED"]).optional(),
    /** A person settled an UNKNOWN end; their note is never returned. */
    settled_by_customer: z.boolean(),
    cost: RowCost,
    /**
     * ADR-031 §2.2 (spec §4.12): the action's public id when it is public at the report's snapshot,
     * by the eligibility of `GET /public/receipts/{public_id}` itself, else `null`. Absent until the
     * route reads it (`planned`): never `null` in its place, which would say a public receipt is not.
     */
    public_id: PublicId.nullable().optional(),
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
    /** Ordered by network, then asset; empty when the month has none. */
    x402_payments: z.array(ReportX402Payments).max(100),
    /** Newest first, at most 500; `more` says rows exist beyond them. */
    rows: z.array(ReportRow).max(500),
    more: z.boolean(),
  })
  .strict();
export type MonthlyReport = z.infer<typeof MonthlyReport>;
