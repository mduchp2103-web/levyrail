/**
 * Obligation Engine (pure): which determinations count toward the EU thresholds, how a total
 * compares with a threshold, and when a threshold is expected to be crossed. No database, no
 * clock: the caller (session 1, packages/db) stores the entries and sums them.
 */
import type { RulePack, RuleValue } from "@levyrail/knowledge";
import {
  type Rational,
  ZERO,
  compare,
  div,
  mul,
  negate,
  parseDecimal,
  rational,
  sub,
  sum,
} from "@levyrail/money";
import type { TaxDetermination } from "../determination.js";
import type { Facts } from "../input.js";
import { EU_MEMBER_STATES } from "../procedure.js";

const DIRECTIVE = {
  source: "eu-vat-directive",
  snapshot: "f632b4b270c8e15e65a9183098deff6562b97af79b696abfcd43322bbfe9fd30",
  url: "https://eur-lex.europa.eu/eli/dir/2006/112/oj",
};
const REGULATION = {
  source: "eu-vat-implementing-regulation",
  snapshot: "4e7be8d92dce845b1d0d7ee4ebf0210e19c3d2d50f3f2163255133a16290f47e",
  url: "https://eur-lex.europa.eu/eli/reg_impl/2011/282/oj",
};

export interface ObligationRule {
  rule_id: string;
  article: string;
  url: string;
  source: string;
  snapshot: string;
  location: string;
  summary: string;
}

/** Every rule of this module, with where the law says it (CLAUDE.md rule 3). */
export const OBLIGATION_RULES = {
  COUNT_59C: {
    rule_id: "EU-OBL-59C-COUNT",
    article: "Directive 2006/112/EC, Article 59c(1)(a)–(c)",
    ...DIRECTIVE,
    location: "Article 59c, snapshot line 1125",
    summary:
      "Telecom, broadcasting and electronic services to non-taxable persons in another Member State, by a supplier established in one Member State only, count at their value exclusive of VAT.",
  },
  MIDYEAR_59C: {
    rule_id: "EU-OBL-59C-MIDYEAR",
    article: "Directive 2006/112/EC, Article 59c(2)",
    ...DIRECTIVE,
    location: "Article 59c(2), snapshot line 1135",
    summary:
      "Where the threshold is exceeded during a year, Article 58 applies as of that time: from the supply that exceeds it (Polish act art. 28k ust. 3: 'począwszy od usługi, w związku ze świadczeniem której przekroczono tę kwotę').",
  },
  COUNT_24B: {
    rule_id: "EU-OBL-24B-COUNT",
    article: "Regulation (EU) No 282/2011, Article 24b, second and third paragraphs",
    ...REGULATION,
    location: "Article 24b, snapshot line 425",
    summary:
      "Services under Article 24b(d) (telecom, broadcasting, electronic services to non-taxable persons) supplied from an establishment in a Member State count, exclusive of VAT, toward EUR 100 000 in the current and preceding year.",
  },
  REVERSE: {
    rule_id: "EU-OBL-REVERSE",
    article: "Directive 2006/112/EC, Article 90(1)",
    ...DIRECTIVE,
    location: "Article 90, snapshot line 1315",
    summary:
      "On cancellation, refusal, non-payment or a price reduction after the supply, the taxable amount is reduced accordingly: the counted value is reversed in proportion.",
  },
  CLASSIFY: {
    rule_id: "EU-OBL-CLASSIFY",
    article: "Directive 2006/112/EC, Article 59c(1)(c); Regulation 282/2011, Article 24b",
    ...DIRECTIVE,
    location: "Article 59c(1)(c), snapshot line 1133",
    summary:
      "Exceeded when the total of the current or of the preceding calendar year is above the threshold ('does not exceed' = equal is still below).",
  },
  FORECAST: {
    rule_id: "EU-OBL-FORECAST",
    article: "Levyrail procedure (no legal effect)",
    ...DIRECTIVE,
    location: "Article 59c(4), snapshot line 1139",
    summary:
      "A linear, deterministic estimate of when the current-year total reaches the threshold, to warn the seller; the law only requires monitoring (Art. 59c(4)).",
  },
} as const satisfies Record<string, ObligationRule>;

export type Counter = "eu_59c_b2c_cross_border" | "eu_24b_reduced_evidence";

export interface CountableEntry {
  counter: Counter;
  direction: "add" | "reverse";
  /** Value exclusive of VAT, in `currency`; negative for a reverse entry. */
  amount: Rational;
  currency: string;
  /** Calendar year of the tax point: thresholds are per calendar year. */
  year: number;
  determination_id: string;
  rule_id: string;
}

export interface Exclusion {
  counter: Counter | "all";
  reason: string;
}

export interface CountResult {
  status: "ok" | "needs_review";
  entries: CountableEntry[];
  excluded: Exclusion[];
  review_reasons: string[];
}

export type CountEvent = { kind: "sale" } | { kind: "refund"; refunded_atomic: bigint };

const okValue = (v: RuleValue | undefined): unknown => (v?.status === "ok" ? v.value : undefined);

/** The currency a counter is kept in for this seller, and the threshold in that currency. */
export interface CounterBasis {
  currency: string;
  threshold: Rational;
}

/**
 * Where the RulePack of the seller's country sets the threshold in its own currency (e.g. PL:
 * PLN 42 000, art. 28k ust. 2 pkt 3), the counter is kept in that currency. Euro countries keep
 * EUR. Anything else needs a reviewer: the engine never picks an exchange rate itself.
 */
export function counterBasis(
  counter: Counter,
  sellerPack: RulePack,
): CounterBasis | { review: string } {
  const currency = okValue(sellerPack.tax.currency);
  const jur = sellerPack.meta.jurisdiction;
  if (typeof currency !== "string")
    return { review: `RULE_VALUE_NEEDS_REVIEW:${jur}.tax.currency` };
  const eurPath =
    counter === "eu_59c_b2c_cross_border" ? "small_seller_eur" : "reduced_threshold_eur";
  const eur =
    counter === "eu_59c_b2c_cross_border"
      ? okValue(sellerPack.thresholds.small_seller_eur)
      : okValue(sellerPack.evidence.reduced_threshold_eur);
  if (currency === "EUR") {
    if (typeof eur !== "string")
      return {
        review: `RULE_VALUE_NEEDS_REVIEW:${jur}.${counter === "eu_59c_b2c_cross_border" ? "thresholds" : "evidence"}.${eurPath}`,
      };
    return { currency, threshold: parseDecimal(eur) };
  }
  if (counter === "eu_59c_b2c_cross_border") {
    const local = okValue(sellerPack.thresholds.small_seller_local);
    if (typeof local !== "string")
      return { review: `RULE_VALUE_NEEDS_REVIEW:${jur}.thresholds.small_seller_local` };
    return { currency, threshold: parseDecimal(local) };
  }
  // Art. 24b: the national-currency equivalent uses the ECB rate on the day Regulation 2017/2459
  // was adopted. The RulePack has no field for it yet.
  return { review: `OBLIGATION_LOCAL_THRESHOLD_MISSING:${jur}.evidence.reduced_threshold_local` };
}

/** The value exclusive of VAT in `currency`, from the determination, without any new rate. */
function netIn(d: TaxDetermination, currency: string): Rational | undefined {
  const t = d.tax_side;
  if (t === null) return undefined;
  if (t.valuation_currency === currency) return t.taxable_base;
  if (t.tax_currency === currency) return t.taxable_base_tax_currency ?? undefined;
  return undefined;
}

/**
 * The entries a determination adds to (sale) or removes from (refund) each threshold counter.
 * B2B, unsupported, needs_review and non-EU sellers never count; domestic supplies count only
 * toward Art. 24b.
 */
export function countableEntries(
  determination: TaxDetermination,
  facts: Facts,
  sellerPack: RulePack,
  event: CountEvent = { kind: "sale" },
): CountResult {
  const d = determination;
  const out: CountResult = { status: "ok", entries: [], excluded: [], review_reasons: [] };
  const excludeAll = (reason: string): CountResult => {
    out.excluded.push({ counter: "all", reason });
    return out;
  };
  if (d.status !== "calculated") return excludeAll(`determination is ${d.status}`);
  if (d.customer_status !== "consumer") return excludeAll("B2B supply: never counted");
  if (d.supply_chain !== null && d.supply_chain.computed_leg === "supplier→platform")
    return excludeAll("supplier → platform leg is B2B: never counted");
  const seller =
    d.supply_chain?.computed_leg === "platform→customer" && facts.supply.via_platform !== null
      ? facts.supply.via_platform.platform
      : facts.supplier;
  const X = seller.establishment_country;
  if (!EU_MEMBER_STATES.has(X)) return excludeAll("seller not established in the EU");
  if (sellerPack.meta.jurisdiction !== X)
    throw new Error(`sellerPack must be the pack of ${X}, got ${sellerPack.meta.jurisdiction}`);
  const Y = d.customer_country;
  if (Y === null || !EU_MEMBER_STATES.has(Y)) return excludeAll("customer not in the EU");

  let factor: Rational = rational(1n);
  if (event.kind === "refund") {
    const original = d.payment_side?.amount_atomic ?? 0n;
    if (event.refunded_atomic <= 0n || event.refunded_atomic > original)
      throw new Error("refunded_atomic must be in (0, original amount]");
    factor = negate(rational(event.refunded_atomic, original));
  }
  const year = Number(facts.supply.tax_point.slice(0, 4));

  const add = (counter: Counter, rule_id: string): void => {
    const basis = counterBasis(counter, sellerPack);
    if ("review" in basis) {
      out.status = "needs_review";
      out.review_reasons.push(basis.review);
      out.excluded.push({ counter, reason: basis.review });
      return;
    }
    const net = netIn(d, basis.currency);
    if (net === undefined) {
      const reason = `OBLIGATION_CONVERSION_MISSING:${d.tax_side?.valuation_currency ?? "?"}->${basis.currency}`;
      out.status = "needs_review";
      out.review_reasons.push(reason);
      out.excluded.push({ counter, reason });
      return;
    }
    out.entries.push({
      counter,
      direction: event.kind === "sale" ? "add" : "reverse",
      amount: mul(net, factor),
      currency: basis.currency,
      year,
      determination_id: d.determination_id,
      rule_id: event.kind === "sale" ? rule_id : OBLIGATION_RULES.REVERSE.rule_id,
    });
  };

  if (seller.other_establishments.length > 0) {
    out.excluded.push({
      counter: "eu_59c_b2c_cross_border",
      reason: "established in more than one Member State (Art. 59c(1)(a))",
    });
  } else if (Y === X) {
    out.excluded.push({ counter: "eu_59c_b2c_cross_border", reason: "domestic supply" });
  } else {
    add("eu_59c_b2c_cross_border", OBLIGATION_RULES.COUNT_59C.rule_id);
  }
  add("eu_24b_reduced_evidence", OBLIGATION_RULES.COUNT_24B.rule_id);
  return out;
}

export interface Totals {
  currency: string;
  current_year: Rational;
  preceding_year: Rational;
}

export interface Classification {
  status: "below" | "approaching" | "exceeded" | "needs_review";
  /** Exceeded by the current-year total (place changes from the supply that exceeded it). */
  exceeded_in: "current_year" | "preceding_year" | null;
  /** current_year / threshold. */
  share: Rational | null;
  rule_id: string;
  reason?: string;
}

const APPROACHING = rational(8n, 10n);

/**
 * below | approaching (current year ≥ 80 % of the threshold) | exceeded (current or preceding
 * year above the threshold; equal is not above). Pass the total *including* the supply being
 * decided: when that supply makes the total exceed, it is itself already at destination
 * (Art. 59c(2); art. 28k ust. 3 of the Polish act).
 */
export function classifyObligation(totals: Totals, threshold: CounterBasis): Classification {
  const rule_id = OBLIGATION_RULES.CLASSIFY.rule_id;
  if (totals.currency !== threshold.currency)
    return {
      status: "needs_review",
      exceeded_in: null,
      share: null,
      rule_id,
      reason: `OBLIGATION_CURRENCY_MISMATCH:${totals.currency}/${threshold.currency}`,
    };
  const share = div(totals.current_year, threshold.threshold);
  if (compare(totals.preceding_year, threshold.threshold) > 0)
    return { status: "exceeded", exceeded_in: "preceding_year", share, rule_id };
  if (compare(totals.current_year, threshold.threshold) > 0)
    return { status: "exceeded", exceeded_in: "current_year", share, rule_id };
  if (compare(share, APPROACHING) >= 0)
    return { status: "approaching", exceeded_in: null, share, rule_id };
  return { status: "below", exceeded_in: null, share, rule_id };
}

/** Sums entries of one counter, currency and year (reverse entries are already negative). */
export function totalOf(
  entries: readonly CountableEntry[],
  counter: Counter,
  currency: string,
  year: number,
): Rational {
  return sum(
    entries
      .filter((e) => e.counter === counter && e.currency === currency && e.year === year)
      .map((e) => e.amount),
  );
}

const DAY_MS = 86_400_000;
const dayNumber = (isoDay: string): number => Date.parse(`${isoDay}T00:00:00Z`) / DAY_MS;
const isoOf = (n: number): string => new Date(n * DAY_MS).toISOString().slice(0, 10);

/**
 * The day the current-year total is expected to exceed the threshold, at the average daily pace
 * since 1 January (linear, deterministic), or null if not before 31 December, no growth, or
 * already exceeded. `history` holds the entries' days (YYYY-MM-DD) and amounts in the threshold
 * currency; only those of asOf's year, up to asOf, are used.
 */
export function forecastCrossing(
  history: readonly { day: string; amount: Rational }[],
  threshold: CounterBasis,
  asOf: string,
): string | null {
  const year = asOf.slice(0, 4);
  const total = sum(
    history.filter((h) => h.day.startsWith(year) && h.day <= asOf).map((h) => h.amount),
  );
  if (compare(total, threshold.threshold) > 0) return null;
  if (compare(total, ZERO) <= 0) return null;
  const elapsed = BigInt(dayNumber(asOf) - dayNumber(`${year}-01-01`) + 1);
  // Days d after asOf such that total × (elapsed + d) / elapsed > threshold:
  // d > elapsed × (threshold − total) / total; smallest integer d ≥ 1.
  const needed = div(mul(rational(elapsed), sub(threshold.threshold, total)), total);
  const d = needed.num / needed.den + 1n;
  const last = BigInt(dayNumber(`${year}-12-31`));
  const day = BigInt(dayNumber(asOf)) + d;
  return day > last ? null : isoOf(Number(day));
}
