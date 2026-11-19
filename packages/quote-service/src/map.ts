import {
  type Quote,
  type QuoteOption,
  type QuoteRequest,
  encodeExact,
  toDisplay,
} from "@levyrail/contracts";
import type { TaxDetermination } from "@levyrail/core";
import { type Rational, mul, rational } from "@levyrail/money";

/**
 * Maps the tax engine's output to the contracts' quote fields. One file, no arithmetic beyond
 * what the quote contract states exactly (payable = net + tax, in the asset's smallest unit).
 * Nothing is rounded: a payable amount that is not a whole number of smallest units is
 * refused (`PAYABLE_NOT_WHOLE_ATOMIC_UNITS`), the seller must change the price.
 */
export type OptionMapping =
  | { ok: true; option: QuoteOption }
  | { ok: false; status: "unsupported" | "pending_validation"; reason: string };

type RequestOption = QuoteRequest["options"][number];

/** Review reasons are codes; the engine may add `:detail`, the contract allows the code only. */
export const reasonCodes = (reasons: readonly string[]): string[] => [
  ...new Set(reasons.map((r) => r.split(":")[0] ?? r)),
];

const pow10 = (n: number): bigint => 10n ** BigInt(n);

export function mapOption(o: RequestOption, d: TaxDetermination): OptionMapping {
  const { payment_side: ps, tax_side: ts } = d;
  if (d.status !== "calculated" || ps === null || ts === null || d.rate === null)
    throw new RangeError("mapOption needs a calculated determination");
  if (ts.taxable_base_tax_currency === null || ts.tax_amount_tax_currency === null)
    return { ok: false, status: "pending_validation", reason: "FX_RATE_UNAVAILABLE" };

  // Payable, exactly: (net + tax) × 10^decimals must be an integer.
  const payable: Rational = mul(
    rational(ps.net.num * ps.tax.den + ps.tax.num * ps.net.den, ps.net.den * ps.tax.den),
    rational(pow10(o.decimals), 1n),
  );
  if (payable.den !== 1n)
    return { ok: false, status: "unsupported", reason: "PAYABLE_NOT_WHOLE_ATOMIC_UNITS" };
  const atomic = payable.num.toString();

  const fx = ts.fx;
  const v = ts.valuation;
  return {
    ok: true,
    option: {
      scheme: o.scheme,
      network: o.network,
      pay_to: o.pay_to,
      payment: {
        asset_id: o.asset_id,
        amount_atomic: atomic,
        decimals: o.decimals,
        display: toDisplay({ value: atomic, decimals: o.decimals }),
      },
      price_split: { net: encodeExact(ps.net), tax: encodeExact(ps.tax) },
      tax: {
        tax_currency: ts.tax_currency,
        taxable_base: encodeExact(ts.taxable_base_tax_currency),
        tax_amount: encodeExact(ts.tax_amount_tax_currency),
        rate: encodeExact(d.rate),
        fx:
          fx === null
            ? null
            : {
                rate: encodeExact(fx.rate),
                source: fx.source,
                rate_date: fx.rate_date,
                method: fx.date_rule,
                anchor: fxAnchor(d),
              },
        valuation:
          v === null
            ? null
            : {
                method: v.provisional ? "peg_parity_provisional" : "rate_at_tax_point",
                rate: encodeExact(v.rate),
                source: v.source,
                as_of: v.as_of,
                peg: v.peg?.currency ?? null,
                depeg: v.peg !== null && v.peg.depeg.num !== 0n,
              },
        rounding_policy_id: d.rounding_policy_id ?? "",
      },
    },
  };
}

/** The legal anchor of the exchange rate: the pack rule that fixed its date, with its source. */
export function fxAnchor(d: TaxDetermination): string {
  const ref = d.rule_refs.find((r) => r.path === "fx.invoice.date_rule");
  if (ref === undefined) return "unknown";
  const c = ref.citations?.[0];
  return c === undefined ? ref.rule_id : `${ref.rule_id} (${c.source}, ${c.location})`;
}

/** Quote-level fields shared by every option, taken from the first option's determination. */
export type QuoteHead = Pick<
  Quote,
  | "jurisdiction"
  | "tax_type"
  | "mechanism"
  | "vat_category"
  | "exemption_reason_code"
  | "liability_role"
>;

export function quoteHead(d: TaxDetermination): QuoteHead | null {
  if (
    d.jurisdiction === null ||
    d.mechanism === null ||
    d.vat_category === null ||
    d.liability === null
  )
    return null;
  const tax_type = d.tax_type;
  if (
    tax_type !== "vat" &&
    tax_type !== "gst" &&
    tax_type !== "consumption_tax" &&
    tax_type !== "sales_tax"
  )
    return null;
  return {
    jurisdiction: d.jurisdiction,
    tax_type,
    mechanism: d.mechanism,
    vat_category: d.vat_category,
    exemption_reason_code: d.exemption_reason_code as Quote["exemption_reason_code"],
    liability_role: d.liability.role,
  };
}
