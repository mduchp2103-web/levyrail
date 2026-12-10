import { z } from "zod";
import { AsciiId, Currency, ProviderId, Uuid } from "./common.js";

/**
 * The cost of an action as a receipt shows it (docs/api-spec-v1.md §3.2 rule 3, §4.9; ADR-004 §1,
 * ADR-004b §4, ADR-007 §2.6). Estimated, reserved, metered and reconciled cost are four values, not
 * one (hard rule 7): a pending amount carries no `amount_micros` at all, so it can never read as
 * "0", and a figure the customer told us is never labelled as the provider's.
 *
 * What a line may say follows from its `cost_status`, and the total from its lines: the schema
 * checks both, so a server cannot show a hold as a known zero or a total that its lines do not add
 * up to. `kind` and `basis` are open sets (spec §1.9): a client treats a value it does not know as
 * unknown.
 *
 * A malformed answer is a failed parse, never an exception: every pattern that guards a number
 * aborts the parse of what follows it, because Zod would otherwise run the refinements below on a
 * string that is not a number, and `BigInt` throws on it.
 */
const Label = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);
/**
 * The billing level of a reconciled amount. The database keeps it as free text
 * (`cost_entries.level`); the spec asks C1 for the same shape as a CHECK (`need-migration`).
 */
const Level = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/);

/** Money in an answer: canonical, non-negative, no digit bound. */
const Micros = z.string().regex(/^(0|[1-9][0-9]*)$/, { abort: true });

/**
 * An exact fractional amount (ADR-004b §4): `den` positive, `amount_micros` rounds it up. On a line
 * both numbers have at most 19 digits, because the database keeps them as `bigint`; that also
 * bounds the work of reducing them.
 */
const Exact = z
  .object({
    num: z.string().regex(/^(0|[1-9][0-9]{0,18})$/, { abort: true }),
    den: z.string().regex(/^[1-9][0-9]{0,18}$/, { abort: true }),
  })
  .strict();
/** The exact sum of up to 200 lines: its denominator has at most 200 × 19 digits. */
const TotalExact = z
  .object({
    num: Micros,
    // (a length bound, not `{0,3799}`: RE2, which Go clients use, refuses a repeat count over 1000)
    den: z
      .string()
      .max(3800, { abort: true })
      .regex(/^[1-9][0-9]*$/, { abort: true }),
  })
  .strict();
interface Fraction {
  readonly num: string;
  readonly den: string;
}

const gcd = (a: bigint, b: bigint): bigint => {
  let [x, y] = [a, b];
  while (y !== 0n) [x, y] = [y, x % y];
  return x;
};

/**
 * An `exact` value goes with the whole amount it explains: a fraction in lowest terms (so one
 * value has one spelling), never an integer written as a fraction, and the amount is its ceiling
 * (display rounding is upward, so a receipt never understates a cost).
 */
const exactAgrees = (micros: string, exact: Fraction | undefined): boolean => {
  if (exact === undefined) return true;
  const num = BigInt(exact.num);
  const den = BigInt(exact.den);
  return den > 1n && gcd(num, den) === 1n && (num + den - 1n) / den === BigInt(micros);
};

export const MoneyAmountV1 = z.discriminatedUnion("state", [
  z
    .object({
      state: z.literal("known"),
      amount_micros: Micros,
      basis: Label,
      /** The billing level of a reconciled amount, e.g. `project_period`. */
      level: Level.optional(),
      exact: Exact.optional(),
    })
    .strict()
    .refine((a) => exactAgrees(a.amount_micros, a.exact), {
      message: "exact is a reduced fraction whose ceiling is amount_micros",
      path: ["exact"],
    }),
  z.object({ state: z.literal("pending"), reserved_micros: Micros.optional() }).strict(),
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
type CostStatus = (typeof COST_STATUS_VALUES)[number];

type State = MoneyAmountV1["state"];
type Slot = "amount" | "estimated" | "reserved" | "metered" | "reconciled";
const SLOTS = ["amount", "estimated", "reserved", "metered", "reconciled"] as const;

const NA: readonly State[] = ["not_applicable"];
/**
 * What each cost status allows each value to be (ADR-004a §2 state machine, ADR-004b §4; the same
 * table is in spec §4.9, and a test reads it from there): the hold is a known amount while the
 * operation is open, and not applicable once it is settled; metered is pending until METERED;
 * reconciled is pending until RECONCILED; `amount` is the best known value, so it is pending until
 * there is one. A released hold spent nothing, so its amount is known or not applicable, never
 * pending.
 */
const OPEN: Record<Slot, readonly State[]> = {
  amount: ["pending"],
  estimated: ["known"],
  reserved: ["known"],
  metered: ["pending"],
  reconciled: ["pending", "not_applicable"],
};
const SHAPE: Record<CostStatus, Record<Slot, readonly State[]>> = {
  NOT_APPLICABLE: { amount: NA, estimated: NA, reserved: NA, metered: NA, reconciled: NA },
  RESERVED: OPEN,
  PENDING: OPEN,
  METERED: {
    amount: ["known"],
    estimated: ["known"],
    reserved: NA,
    metered: ["known"],
    reconciled: ["pending", "not_applicable"],
  },
  RECONCILED: {
    amount: ["known"],
    estimated: ["known"],
    reserved: NA,
    metered: ["known"],
    reconciled: ["known"],
  },
  RELEASED: {
    amount: ["known", "not_applicable"],
    estimated: ["known"],
    reserved: NA,
    metered: NA,
    reconciled: NA,
  },
};

/** The value that `amount` is, once a line is metered or reconciled. */
const BEST: Partial<Record<CostStatus, "metered" | "reconciled">> = {
  METERED: "metered",
  RECONCILED: "reconciled",
};

/** `basis` of an estimate or a hold: Levyrail's cap or the customer's figure (ADR-004b §4, ADR-007). */
const ESTIMATE_BASES: ReadonlySet<string> = new Set(["server_cap", "customer_estimate"]);
/** `basis` of what an action was metered at: the customer's report, or an operator's decision. */
const METERED_BASES: ReadonlySet<string> = new Set(["customer_reported", "operator_decision"]);

/** The same figure, from the same source, at the same level, with the same exact value. */
const same = (a: MoneyAmountV1, b: MoneyAmountV1): boolean =>
  a.state === "known" &&
  b.state === "known" &&
  a.amount_micros === b.amount_micros &&
  a.basis === b.basis &&
  a.level === b.level &&
  a.exact?.num === b.exact?.num &&
  a.exact?.den === b.exact?.den;

/** A duplicate item of a result report: counted once, shown, not counted again (spec §4.3). */
const DuplicateItem = z
  .object({ provider_id: ProviderId, provider_request_id: AsciiId, amount_micros: Micros })
  .strict();

/** The part of a line that its `amount` alone decides. */
type AmountOfLine = { kind: string; cost_status: CostStatus; amount: MoneyAmountV1 };

/**
 * The rules on a line's `amount` that need no other value of the line, so the public receipt's
 * three-field line (spec §6.6.1) keeps them: the amount is in a state its status allows (a pending
 * cost is never a known 0, hard rule 7); a billing level belongs to a reconciled line; a released
 * hold spent nothing, so a cap or an estimate never stands as money spent (a charge billed after
 * the release keeps its own label, ADR-004b §3); and an action is never a provider's figure.
 */
const amountIssues = (line: AmountOfLine): string[] => {
  const issues: string[] = [];
  const { amount, cost_status: status } = line;
  const allowed = SHAPE[status].amount;
  if (!allowed.includes(amount.state))
    issues.push(`a ${status} line has a ${allowed.join(" or ")} amount`);
  if (amount.state !== "known") return issues;
  if (amount.level !== undefined && status !== "RECONCILED")
    issues.push("level belongs to a reconciled amount");
  if (status === "RELEASED" && ESTIMATE_BASES.has(amount.basis) && amount.amount_micros !== "0")
    issues.push("a released hold spent nothing");
  if (
    line.kind === "action" &&
    !ESTIMATE_BASES.has(amount.basis) &&
    !METERED_BASES.has(amount.basis)
  )
    issues.push("an action line is never labelled provider_usage or provider_billing");
  return issues;
};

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
    /** Items of the customer's reports that were already recorded (`duplicate`, spec §4.3). */
    duplicates: z.array(DuplicateItem).max(50).optional(),
  })
  .strict()
  .superRefine((line, ctx) => {
    const fail = (path: string, message: string) => {
      ctx.addIssue({ code: "custom", message, path: [path] });
    };
    // Each value is in a state its status allows (`amount` in amountIssues).
    const shape = SHAPE[line.cost_status];
    for (const slot of SLOTS) {
      const value = line[slot];
      if (slot !== "amount" && value !== undefined && !shape[slot].includes(value.state))
        fail(slot, `a ${line.cost_status} line has a ${shape[slot].join(" or ")} ${slot}`);
    }
    for (const message of amountIssues(line)) fail("amount", message);
    // `amount` is the metered value of a METERED line and the reconciled one of a RECONCILED line,
    // so the line shows that value: an amount nothing backs would pass for a measurement.
    const slot = BEST[line.cost_status];
    const best = slot === undefined ? undefined : line[slot];
    if (slot !== undefined && best === undefined)
      fail(slot, `a ${line.cost_status} line shows its ${slot} value`);
    if (best?.state === "known" && line.amount.state === "known" && !same(line.amount, best))
      fail("amount", "amount is the reconciled value, else the metered value");
    // An open line says how much it holds: money held but not shown reads as nothing held
    // (hard rule 7: the hold is one of the four values).
    if (
      (line.cost_status === "RESERVED" || line.cost_status === "PENDING") &&
      line.reserved === undefined
    )
      fail("reserved", `a ${line.cost_status} line shows its hold`);
    // A hold has one spelling: the known `reserved`. A pending amount may name the held figure,
    // and then it is that one; no other value holds money.
    if (
      line.amount.state === "pending" &&
      line.amount.reserved_micros !== undefined &&
      line.reserved?.state === "known" &&
      line.amount.reserved_micros !== line.reserved.amount_micros
    )
      fail("amount", "the held figure of a pending amount is the amount of reserved");
    for (const name of ["metered", "reconciled"] as const) {
      const value = line[name];
      if (value?.state === "pending" && value.reserved_micros !== undefined)
        fail(name, "only amount names a held figure");
    }
    // A billing level belongs to a reconciled amount, and so to the amount of a reconciled line;
    // and every reconciled value names its level (cost_entries_level).
    for (const name of ["estimated", "reserved", "metered"] as const) {
      const value = line[name];
      if (value?.state === "known" && value.level !== undefined)
        fail(name, "level belongs to a reconciled amount");
    }
    if (line.reconciled?.state === "known" && line.reconciled.level === undefined)
      fail("reconciled", "a reconciled value names its billing level");
    // Only a line with nothing to meter has no operation.
    if (line.operation_id === null && line.cost_status !== "NOT_APPLICABLE")
      fail("operation_id", `a ${line.cost_status} line is of an operation`);
    // An estimate and a hold are the cap or the customer's figure, and the hold is the estimate
    // (ADR-004a §2: the reservation equals the cap; ADR-007 §2.6: it equals the estimate).
    for (const name of ["estimated", "reserved"] as const) {
      const value = line[name];
      if (value?.state === "known" && !ESTIMATE_BASES.has(value.basis))
        fail(name, "an estimate or a hold is labelled server_cap or customer_estimate");
    }
    if (
      line.estimated?.state === "known" &&
      line.reserved?.state === "known" &&
      line.estimated.amount_micros !== line.reserved.amount_micros
    )
      fail("reserved", "the hold is the estimate");
    if (line.duplicates !== undefined && line.kind !== "action")
      fail("duplicates", "only a line of an action lists the duplicates of a report");
    // An action is the customer's word and Levyrail's own cap: never a provider's figure, and
    // never reconciled, because there is no billing source for it (so no RECONCILED status either:
    // that status needs a known `reconciled`).
    if (line.kind === "action") {
      if (line.reconciled !== undefined && line.reconciled.state !== "not_applicable")
        fail("reconciled", "an action line has no billing source");
      if (line.metered?.state === "known" && !METERED_BASES.has(line.metered.basis))
        fail("metered", "an action line is metered by the customer's report or an operator");
    }
  });
export type CostLineV1 = z.infer<typeof CostLineV1>;

export const CostTotalV1 = z.discriminatedUnion("state", [
  z
    .object({ state: z.literal("known"), amount_micros: Micros, exact: TotalExact.optional() })
    .strict()
    .refine((t) => exactAgrees(t.amount_micros, t.exact), {
      message: "exact is a reduced fraction whose ceiling is amount_micros",
      path: ["exact"],
    }),
  z
    .object({ state: z.literal("pending"), known_micros: Micros, exact: TotalExact.optional() })
    .strict()
    .refine((t) => exactAgrees(t.known_micros, t.exact), {
      message: "exact is a reduced fraction whose ceiling is known_micros",
      path: ["exact"],
    }),
]);
export type CostTotalV1 = z.infer<typeof CostTotalV1>;

/**
 * The exact sum of the known amounts of the lines, as a fraction in lowest terms. Each step adds
 * `n/d` with the common-denominator method (Knuth 4.5.1): a line's `d` has at most 19 digits, so
 * both gcds are of one small number and the result stays reduced without ever taking the gcd of
 * two large ones.
 */
const exactSum = (lines: readonly { amount: MoneyAmountV1 }[]): { num: bigint; den: bigint } => {
  let num = 0n;
  let den = 1n;
  for (const { amount } of lines) {
    if (amount.state !== "known") continue;
    const n = BigInt(amount.exact?.num ?? amount.amount_micros);
    const d = BigInt(amount.exact?.den ?? "1");
    const g = gcd(d, den);
    const t = num * (d / g) + n * (den / g);
    const h = gcd(g, t % g);
    num = t / h;
    den = (den / g) * (d / h);
  }
  return { num, den };
};

/** The total rules of `CostV1`, shared with `PublicCostV1`. */
const totalIssues = (
  cost: { lines: readonly { amount: MoneyAmountV1 }[]; total: CostTotalV1 },
  ctx: z.RefinementCtx,
): void => {
  const fail = (message: string) => {
    ctx.addIssue({ code: "custom", message, path: ["total"] });
  };
  const { total, lines } = cost;
  if (lines.some((l) => l.amount.state === "pending") !== (total.state === "pending"))
    fail("the total is pending exactly when a line is pending");
  const { num, den } = exactSum(lines);
  const micros = total.state === "known" ? total.amount_micros : total.known_micros;
  if (BigInt(micros) !== (num + den - 1n) / den)
    fail("the total is the sum of the known lines, rounded up");
  const fractional = den !== 1n;
  const stated = total.exact;
  if (fractional ? stated?.num !== String(num) || stated.den !== String(den) : stated !== undefined)
    fail("a total carries its exact value exactly when the sum is fractional");
};

/**
 * `cost` of a receipt. The total is pending exactly when a line is pending (§3.2 rule 3), and it
 * is the rounded-up sum of the exact values of the known lines, never a sum of rounded lines
 * (ADR-004b §4).
 */
export const CostV1 = z
  .object({ currency: Currency, lines: z.array(CostLineV1).max(200), total: CostTotalV1 })
  .strict()
  .superRefine(totalIssues);
export type CostV1 = z.infer<typeof CostV1>;

/**
 * `cost` of a public receipt (spec §6.6.1): each line only by kind, status and amount, with every
 * rule on those three that `CostLineV1` holds (amountIssues), and the same total as `CostV1`.
 */
export const PublicCostV1 = z
  .object({
    currency: Currency,
    lines: z
      .array(
        z
          .object({ kind: Label, cost_status: z.enum(COST_STATUS_VALUES), amount: MoneyAmountV1 })
          .strict()
          .superRefine((line, ctx) => {
            for (const message of amountIssues(line))
              ctx.addIssue({ code: "custom", message, path: ["amount"] });
          }),
      )
      .max(200),
    total: CostTotalV1,
  })
  .strict()
  .superRefine(totalIssues);
export type PublicCostV1 = z.infer<typeof PublicCostV1>;
