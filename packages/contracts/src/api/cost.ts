import { z } from "zod";
import { AsciiId, Currency, OutMicros, ProviderId, Uuid } from "./common.js";

/**
 * The cost of an action as a receipt shows it (docs/api-spec-v1.md §3.2 rule 3, §4.9; ADR-004 §1,
 * ADR-004b §4, ADR-007 §2.6). Estimated, reserved, metered and reconciled cost are four values, not
 * one (hard rule 7): a pending amount carries no `amount_micros` at all, so it can never read as
 * "0", and a figure the customer told us is never labelled as the provider's.
 *
 * What a line may say follows from its `cost_status`, and the total from its lines: the schema
 * checks both, so a server cannot show a hold as a known zero or a total that its lines do not add
 * up to. `kind`, `basis`, `level` and `note` are open sets (spec §1.9): a client treats a value it
 * does not know as unknown.
 */
const Label = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);
/**
 * The billing level of a reconciled amount. The database keeps it as free text
 * (`cost_entries.level`), so a hyphen, a dot or a capital are legal there; the first character is
 * not a separator.
 */
const Level = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/);

const gcd = (a: bigint, b: bigint): bigint => {
  let [x, y] = [a, b];
  while (y !== 0n) [x, y] = [y, x % y];
  return x;
};

/** An exact fractional amount (ADR-004b §4): `den` positive. `amount_micros` rounds it up. */
const Exact = z.object({ num: OutMicros, den: z.string().regex(/^[1-9][0-9]*$/) }).strict();
type Exact = z.infer<typeof Exact>;

/**
 * An `exact` value goes with the whole amount it explains: a fraction in lowest terms (so one
 * value has one spelling), never an integer written as a fraction, and the amount is its ceiling
 * (display rounding is upward, so a receipt never understates a cost).
 */
const exactAgrees = (micros: string, exact: Exact | undefined): boolean => {
  if (exact === undefined) return true;
  const num = BigInt(exact.num);
  const den = BigInt(exact.den);
  return den > 1n && gcd(num, den) === 1n && (num + den - 1n) / den === BigInt(micros);
};

const BASE = { state: z.literal("known"), amount_micros: OutMicros, basis: Label } as const;

export const MoneyAmountV1 = z.discriminatedUnion("state", [
  z
    .object({ ...BASE, level: Level.optional(), exact: Exact.optional() })
    .strict()
    .refine((a) => exactAgrees(a.amount_micros, a.exact), {
      message: "exact is a reduced fraction whose ceiling is amount_micros",
      path: ["exact"],
    }),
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
type CostStatus = (typeof COST_STATUS_VALUES)[number];

type State = MoneyAmountV1["state"];
type Slot = "amount" | "estimated" | "reserved" | "metered" | "reconciled";
const SLOTS = ["estimated", "reserved", "metered", "reconciled"] as const;

const NA: readonly State[] = ["not_applicable"];
/**
 * What each cost status allows each value to be (ADR-004a §2 state machine, ADR-004b §4):
 * the hold is pending or known while the operation is open, and not applicable once it is settled;
 * metered is pending until METERED; reconciled is pending until RECONCILED; `amount` is the best
 * known value, so it is pending until there is one. A released hold spent nothing, so its amount
 * is known or not applicable, never pending.
 */
const OPEN: Record<Slot, readonly State[]> = {
  amount: ["pending"],
  estimated: ["known"],
  reserved: ["pending", "known"],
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

/** `basis` values a customer's action line may carry: Levyrail's cap and the customer's word. */
const ACTION_BASES: ReadonlySet<string> = new Set([
  "server_cap",
  "customer_estimate",
  "customer_reported",
]);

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
  .object({ provider_id: ProviderId, provider_request_id: AsciiId, amount_micros: OutMicros })
  .strict();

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
    const shape = SHAPE[line.cost_status];
    for (const slot of ["amount", ...SLOTS] as const) {
      const value = line[slot];
      if (value !== undefined && !shape[slot].includes(value.state))
        fail(slot, `a ${line.cost_status} line has a ${shape[slot].join(" or ")} ${slot}`);
    }
    // `amount` is the best known value: the reconciled one, else the metered one.
    const best =
      line.cost_status === "RECONCILED"
        ? line.reconciled
        : line.cost_status === "METERED"
          ? line.metered
          : undefined;
    if (best?.state === "known" && !same(line.amount, best))
      fail("amount", "amount is the reconciled value, else the metered value");
    // An action is the customer's word and Levyrail's own cap: never a provider's figure, and
    // never reconciled, because there is no billing source for it.
    if (line.kind === "action") {
      if (line.cost_status === "RECONCILED")
        fail("cost_status", "an action line is never reconciled");
      if (line.reconciled !== undefined && line.reconciled.state !== "not_applicable")
        fail("reconciled", "an action line has no billing source");
      // (estimated, metered and reconciled have rules of their own just below)
      for (const slot of ["amount", "reserved"] as const) {
        const v = line[slot];
        if (v?.state === "known" && !ACTION_BASES.has(v.basis))
          fail(slot, "an action line is never labelled provider_usage or provider_billing");
      }
      if (line.metered?.state === "known" && line.metered.basis !== "customer_reported")
        fail("metered", "an action line is metered by the customer's report");
      if (
        line.estimated?.state === "known" &&
        line.estimated.basis !== "customer_estimate" &&
        line.estimated.basis !== "server_cap"
      )
        fail("estimated", "an action line is estimated by the customer or by the cap");
    }
  });
export type CostLineV1 = z.infer<typeof CostLineV1>;

export const CostTotalV1 = z.discriminatedUnion("state", [
  z
    .object({ state: z.literal("known"), amount_micros: OutMicros, exact: Exact.optional() })
    .strict()
    .refine((t) => exactAgrees(t.amount_micros, t.exact), {
      message: "exact is a reduced fraction whose ceiling is amount_micros",
      path: ["exact"],
    }),
  z
    .object({ state: z.literal("pending"), known_micros: OutMicros, exact: Exact.optional() })
    .strict()
    .refine((t) => exactAgrees(t.known_micros, t.exact), {
      message: "exact is a reduced fraction whose ceiling is known_micros",
      path: ["exact"],
    }),
]);
export type CostTotalV1 = z.infer<typeof CostTotalV1>;

/** The exact sum of the known amounts of the lines, as a fraction in lowest terms. */
const exactSum = (lines: readonly CostLineV1[]): { num: bigint; den: bigint } => {
  let num = 0n;
  let den = 1n;
  for (const { amount } of lines) {
    if (amount.state !== "known") continue;
    const n = BigInt(amount.exact?.num ?? amount.amount_micros);
    const d = BigInt(amount.exact?.den ?? "1");
    num = num * d + n * den;
    den *= d;
    const g = gcd(num, den);
    num /= g;
    den /= g;
  }
  return { num, den };
};

/**
 * `cost` of a receipt. The total is pending exactly when a line is pending (§3.2 rule 3), and it
 * is the rounded-up sum of the exact values of the known lines, never a sum of rounded lines
 * (ADR-004b §4).
 */
export const CostV1 = z
  .object({ currency: Currency, lines: z.array(CostLineV1).max(200), total: CostTotalV1 })
  .strict()
  .superRefine((cost, ctx) => {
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
    if (
      fractional ? stated?.num !== String(num) || stated.den !== String(den) : stated !== undefined
    )
      fail("a total carries its exact value exactly when the sum is fractional");
  });
export type CostV1 = z.infer<typeof CostV1>;
