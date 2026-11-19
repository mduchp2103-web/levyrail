import { type EngineInput, type Facts, type Packs, determineTax } from "@levyrail/core";
import type { FxSource } from "./ports.js";

const addDays = (day: string, n: number): string => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

/**
 * Runs the engine once without an exchange rate. If it reports the rate as pending, looks the
 * rate up from the source and by the date rule the RulePack names (never a guess) and returns
 * the facts with it. Otherwise returns the facts unchanged (the engine then explains why).
 * `at` is the tax point.
 */
export async function factsWithFx(
  fx: FxSource,
  packs: Packs,
  obligations: EngineInput["obligations"],
  at: Date,
  fxMethod: Facts["fx_policy"]["method"],
  facts: Facts,
  basis: EngineInput["basis"] = "quote",
): Promise<Facts> {
  const first = determineTax(
    {
      basis,
      perspective: "supplier",
      facts,
      obligations,
      ids: {
        determination_id: "pass-1",
        quote_id: null,
        facts_snapshot_hash: "pending",
        payment_ref: null,
        supply_id: null,
      },
    },
    packs,
  );
  const ts = first.tax_side;
  if (first.status !== "calculated" || ts === null || ts.taxable_base_tax_currency !== null)
    return facts;
  const pack = first.jurisdiction === null ? undefined : packs[first.jurisdiction];
  const rule = pack?.fx.invoice.date_rule.value;
  const source = fxMethod === "ecb_elected" ? "ECB" : pack?.fx.invoice.source.value;
  if (
    (source !== "ECB" && source !== "NBP") ||
    (rule !== "tax_point_day" && rule !== "previous_business_day")
  )
    return facts;
  const anchor = at.toISOString().slice(0, 10);
  const found = await fx.getLatestRateOnOrBefore({
    source,
    base: ts.valuation_currency,
    quote: ts.tax_currency,
    date: rule === "tax_point_day" ? anchor : addDays(anchor, -1),
    maxDaysBack: rule === "tax_point_day" ? 0 : 7,
  });
  if (found === null) return facts;
  return {
    ...facts,
    fx: [
      {
        from: ts.valuation_currency,
        to: ts.tax_currency,
        rate: found.rate,
        source,
        rate_date: found.rateDate,
        selection: "last_published_before_anchor",
        anchor_date: anchor,
      },
    ],
  };
}
