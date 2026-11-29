import { z } from "zod";
import { Currency, OutMicros, Uuid } from "./common.js";

/**
 * The cost of an action as a receipt shows it (docs/api-spec-v1.md §3.2 rule 3, §4.9; ADR-004 §1,
 * ADR-004b §4, ADR-007 §2.6). Estimated, reserved, metered and reconciled cost are four values, not
 * one (hard rule 7): a pending amount carries no `amount_micros` at all, so it can never read as
 * "0", and a figure the customer told us is never labelled as the provider's.
 *
 * `kind` and `basis` are open sets (spec §1.9): a client treats a value it does not know as unknown.
 */
const Label = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);

/** An exact fractional amount (ADR-004b §4): reduced, `den` positive. `amount_micros` rounds up. */
const Exact = z.object({ num: OutMicros, den: z.string().regex(/^[1-9][0-9]*$/) }).strict();

export const MoneyAmountV1 = z.discriminatedUnion("state", [
  z
    .object({
      state: z.literal("known"),
      amount_micros: OutMicros,
      basis: Label,
      /** The billing level of a reconciled amount, e.g. `project_period`. */
      level: Label.optional(),
      exact: Exact.optional(),
    })
    .strict(),
  z.object({ state: z.literal("pending"), reserved_micros: OutMicros.optional() }).strict(),
  z.object({ state: z.literal("not_applicable"), note: Label }).strict(),
]);
export type MoneyAmountV1 = z.infer<typeof MoneyAmountV1>;

export const COST_STATUS_VALUES = [
  "NOT_APPLICABLE",
  "RESERVED",
  "PENDING",
  "METERED",
  "RECONCILED",
  "RELEASED",
] as const;

/** `basis` values that only Levyrail can write: a provider's usage or billing. */
const PROVIDER_BASES = new Set(["provider_usage", "provider_billing"]);

export const CostLineV1 = z
  .object({
    kind: Label,
    operation_id: Uuid.nullable(),
    cost_status: z.enum(COST_STATUS_VALUES),
    /** The best known value: reconciled, else metered; pending while neither. */
    amount: MoneyAmountV1,
    estimated: MoneyAmountV1.optional(),
    reserved: MoneyAmountV1.optional(),
    metered: MoneyAmountV1.optional(),
    reconciled: MoneyAmountV1.optional(),
  })
  .strict()
  // A line of an action is the customer's word and Levyrail's own cap: never a provider's figure.
  .refine(
    (l) =>
      l.kind !== "action" ||
      [l.amount, l.estimated, l.reserved, l.metered, l.reconciled].every(
        (a) => a === undefined || a.state !== "known" || !PROVIDER_BASES.has(a.basis),
      ),
    { message: "an action line is never labelled provider_usage or provider_billing" },
  )
  // A pending status shows no known best amount (hard rule 7).
  .refine((l) => l.cost_status !== "PENDING" || l.amount.state === "pending", {
    message: "a PENDING line has a pending amount",
    path: ["amount"],
  });
export type CostLineV1 = z.infer<typeof CostLineV1>;

export const CostTotalV1 = z.discriminatedUnion("state", [
  z
    .object({ state: z.literal("known"), amount_micros: OutMicros, exact: Exact.optional() })
    .strict(),
  z
    .object({ state: z.literal("pending"), known_micros: OutMicros, exact: Exact.optional() })
    .strict(),
]);
export type CostTotalV1 = z.infer<typeof CostTotalV1>;

/** `cost` of a receipt. The total is pending as soon as one line is pending (§3.2 rule 3). */
export const CostV1 = z
  .object({ currency: Currency, lines: z.array(CostLineV1).max(200), total: CostTotalV1 })
  .strict()
  .refine(
    (c) => c.lines.some((l) => l.amount.state === "pending") === (c.total.state === "pending"),
    { message: "the total is pending exactly when a line is pending", path: ["total"] },
  );
export type CostV1 = z.infer<typeof CostV1>;
