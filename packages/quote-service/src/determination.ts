import { encodeExact } from "@levyrail/contracts";
import { ENGINE_VERSION, type TaxDetermination } from "@levyrail/core";
import { type Db, taxDeterminations } from "@levyrail/db";
import { reasonCodes } from "./map.js";

const isRational = (x: object): x is { num: bigint; den: bigint } =>
  "num" in x && "den" in x && typeof x.num === "bigint" && typeof x.den === "bigint";

/** JSON-safe copy: a rational becomes its exact decimal string, a bigint a string. */
export function plain(x: unknown): unknown {
  if (typeof x === "bigint") return x.toString();
  if (Array.isArray(x)) return x.map(plain);
  if (typeof x === "object" && x !== null) {
    if (isRational(x)) return encodeExact(x);
    return Object.fromEntries(Object.entries(x).map(([k, v]) => [k, plain(v)]));
  }
  return x;
}

export interface DeterminationLinks {
  readonly id: string;
  readonly quoteId?: string | null;
  readonly transactionId?: string | null;
  readonly supersedesId?: string | null;
  readonly computedAt: Date;
  /** `name@version` of every pack the engine read. */
  readonly rulePacks: readonly string[];
}

/**
 * Stores an engine determination in `tax_determinations`. Amounts exist exactly when the status
 * is `calculated` (a database check). `taxable` and `tax` are in the valuation currency
 * (`taxable_currency`), `tax_in_tax_currency` in the tax currency (`tax_currency`).
 */
export async function recordDetermination(
  db: Db,
  orgId: string,
  d: TaxDetermination,
  link: DeterminationLinks,
  extra: { reviewReasons?: readonly string[] } = {},
): Promise<string> {
  const { rate, tax_side: ts } = d;
  const calc = d.status === "calculated" && rate !== null && ts !== null;
  const amounts =
    calc && ts.tax_amount_tax_currency !== null
      ? {
          rateNum: rate.num,
          rateDen: rate.den,
          taxableNum: ts.taxable_base.num,
          taxableDen: ts.taxable_base.den,
          taxableCurrency: ts.valuation_currency,
          taxNum: ts.tax_amount.num,
          taxDen: ts.tax_amount.den,
          taxCurrency: ts.tax_currency,
          taxInTaxCurrencyNum: ts.tax_amount_tax_currency.num,
          taxInTaxCurrencyDen: ts.tax_amount_tax_currency.den,
        }
      : null;
  if (calc && amounts === null)
    throw new RangeError("a calculated determination needs the tax in the tax currency");
  await db.insert(taxDeterminations).values({
    id: link.id,
    orgId,
    basis: d.basis,
    quoteId: link.quoteId ?? null,
    transactionId: link.transactionId ?? null,
    supersedesId: link.supersedesId ?? null,
    status: d.status,
    liabilityRole: d.liability?.role ?? null,
    jurisdiction: d.jurisdiction ?? "UNDETERMINED",
    taxType: d.tax_type ?? "undetermined",
    mechanism: amounts === null ? null : d.mechanism,
    en16931Category: d.vat_category,
    exemptionReasonCode: d.exemption_reason_code,
    ...(amounts ?? {}),
    fx: plain(ts?.fx ?? null),
    valuation: plain(ts?.valuation ?? null),
    factsSnapshotHash: d.facts_snapshot_hash.length === 64 ? d.facts_snapshot_hash : null,
    rulePacks: [...link.rulePacks],
    explanationCodes: reasonCodes(d.explanation_codes),
    reviewReasons: reasonCodes([...d.review_reasons, ...(extra.reviewReasons ?? [])]),
    ruleRefs: plain(d.rule_refs),
    engineVersion: d.engine_version,
    computedAt: link.computedAt,
  });
  return link.id;
}

/**
 * A determination that only says "a person must look": no amounts, the reasons that led here.
 * Used when nothing can be calculated honestly (no bound quote, quote reused, no valuation).
 */
export async function recordReviewDetermination(
  db: Db,
  orgId: string,
  d: {
    readonly id: string;
    readonly basis: "quote" | "final";
    readonly quoteId: string | null;
    readonly transactionId: string | null;
    readonly jurisdiction: string | null;
    readonly taxType: string | null;
    readonly reasons: readonly string[];
    readonly computedAt: Date;
    readonly factsSnapshotHash: string | null;
    readonly rulePacks: readonly string[];
  },
): Promise<string> {
  await db.insert(taxDeterminations).values({
    id: d.id,
    orgId,
    basis: d.basis,
    quoteId: d.quoteId,
    transactionId: d.transactionId,
    status: "needs_review",
    jurisdiction: d.jurisdiction ?? "UNDETERMINED",
    taxType: d.taxType ?? "undetermined",
    factsSnapshotHash: d.factsSnapshotHash,
    rulePacks: [...d.rulePacks],
    reviewReasons: reasonCodes(d.reasons),
    engineVersion: ENGINE_VERSION,
    computedAt: d.computedAt,
  });
  return d.id;
}
