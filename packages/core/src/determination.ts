import type { RulePack } from "@levyrail/knowledge";
import {
  type Rational,
  ONE,
  ZERO,
  add,
  div,
  mul,
  parseDecimal,
  rational,
  sub,
} from "@levyrail/money";
import { type En16931, en16931For } from "./en16931.js";
import { type EngineInput, type Facts, engineInputSchema } from "./input.js";
import {
  type LegOutcome,
  type LiabilityResult,
  type Mechanism,
  emptyLegOutcome,
  runLiability,
} from "./liability.js";

/** As `Mechanism` in @levyrail/contracts: the reduced rate is its own mechanism. */
export type TaxMechanism = "standard" | "reduced" | "reverse_charge";
import { Halt, type HaltStatus, type Packs, type RuleRef, Trace } from "./trace.js";

export const ENGINE_VERSION = "levyrail-core-2026-11-18.1";

const REDUCED_ITEM: Readonly<Record<string, string>> = {
  e_book: "e_books",
  e_newspaper: "e_newspapers",
  e_periodical: "e_periodicals",
  audiobook: "audiobooks",
  database_access: "databases",
};

const TAX_CURRENCIES = [
  "EUR",
  "PLN",
  "CZK",
  "DKK",
  "HUF",
  "RON",
  "SEK",
  "GBP",
  "CHF",
  "NOK",
  "AUD",
  "NZD",
  "SGD",
  "JPY",
  "KRW",
  "CAD",
  "INR",
  "USD",
  "other",
] as const;

export interface FxUsed {
  from: string;
  to: string;
  rate: Rational;
  source: string;
  rate_date: string;
  anchor_date: string;
  date_rule: "previous_business_day" | "tax_point_day";
  method: "default" | "ecb_elected";
}

export interface ValuationUsed {
  asset_id: string;
  fiat: string;
  rate: Rational;
  source: string;
  as_of: string;
  provisional: boolean;
  peg: { currency: string; parity: Rational; depeg: Rational } | null;
}

export interface TaxDetermination {
  determination_id: string;
  basis: "quote" | "final";
  quote_id: string | null;
  payment_ref: string | null;
  supply_id: string | null;
  status: "calculated" | HaltStatus;
  liability: LiabilityResult["liability"];
  supply_chain: LiabilityResult["supply_chain"];
  jurisdiction: string | null;
  tax_type: string | null;
  mechanism: TaxMechanism | null;
  /** EN 16931 category and exemption reason; names as in @levyrail/contracts. */
  vat_category: En16931["vat_category"] | null;
  exemption_reason_code: string | null;
  rate: Rational | null;
  payment_side: {
    asset_id: string;
    amount_atomic: bigint;
    decimals: number;
    net: Rational;
    tax: Rational;
  } | null;
  tax_side: {
    valuation_currency: string;
    taxable_base: Rational;
    tax_amount: Rational;
    tax_currency: string;
    /** Null while the exchange rate is pending (FX_PENDING). */
    taxable_base_tax_currency: Rational | null;
    tax_amount_tax_currency: Rational | null;
    fx: FxUsed | null;
    valuation: ValuationUsed | null;
  } | null;
  rounding_policy_id: string | null;
  rule_pack: { jurisdiction: string; version: string; content_hash: string | null } | null;
  rule_packs_read: string[];
  facts_snapshot_hash: string;
  obligation_snapshot_id: string;
  customer_status: LegOutcome["customer_status"];
  customer_country: string | null;
  explanation_codes: string[];
  review_reasons: string[];
  rule_refs: RuleRef[];
  engine_version: string;
}

/** "num/den" or a decimal string, exactly. */
export function parseFraction(s: string): Rational {
  const m = /^(\d+)\/(\d+)$/.exec(s);
  return m?.[1] !== undefined && m[2] !== undefined
    ? rational(BigInt(m[1]), BigInt(m[2]))
    : parseDecimal(s);
}

const at = (iso: string): number => Date.parse(iso);

interface Amounts {
  rate: Rational;
  mechanism: TaxMechanism;
  payment: NonNullable<TaxDetermination["payment_side"]>;
  tax: NonNullable<TaxDetermination["tax_side"]>;
  rounding_policy_id: string;
}

function rateFor(
  t: Trace,
  pack: RulePack,
  facts: Facts,
  mechanism: Mechanism,
): { rate: Rational; mechanism: TaxMechanism } {
  if (mechanism === "reverse_charge") return { rate: ZERO, mechanism };
  const item = REDUCED_ITEM[facts.supply.supply_type ?? ""];
  if (item !== undefined && t.stringList(pack, "tax.digital_reduced_rate_items").includes(item)) {
    t.explain("RATE_DIGITAL_REDUCED");
    return {
      rate: checkedRate(t, t.decimalString(pack, "tax.digital_reduced_rate")),
      mechanism: "reduced",
    };
  }
  t.explain("RATE_ELECTRONIC_SERVICES");
  return {
    rate: checkedRate(t, t.decimalString(pack, "tax.electronic_services_rate")),
    mechanism: "standard",
  };
}

function checkedRate(t: Trace, s: string): Rational {
  const r = parseDecimal(s);
  return r.num >= 0n && r.num < r.den ? r : t.halt("RATE_INVALID");
}

function valuationFor(
  t: Trace,
  pack: RulePack,
  input: EngineInput,
): { currency: string; rate: Rational; used: ValuationUsed | null } {
  const { consideration, valuation, supply } = input.facts;
  if (consideration.is_fiat) {
    t.explain("FIAT_CONSIDERATION");
    if (consideration.fiat_currency === null) return t.halt("FIAT_CURRENCY_MISSING");
    return { currency: consideration.fiat_currency, rate: ONE, used: null };
  }
  if (valuation === null) return t.halt("VALUATION_MISSING");
  if (valuation.asset_id !== consideration.asset_id) return t.halt("VALUATION_ASSET_MISMATCH");
  const treatment = t.enumValue(pack, "crypto.consideration_treatment", [
    "like_money",
    "barter",
    "exempt",
    "not_addressed",
    "other",
  ] as const);
  if (treatment !== "like_money") return t.halt("CRYPTO_TREATMENT_NOT_SUPPORTED");
  const rule = t.enumValue(pack, "crypto.valuation_rule", [
    "rate_at_tax_point",
    "not_addressed",
    "other",
  ] as const);
  if (rule !== "rate_at_tax_point") return t.halt("CRYPTO_VALUATION_RULE_NOT_SUPPORTED");
  const atTaxPoint = at(valuation.as_of) === at(supply.tax_point);
  if (input.basis === "final" && !atTaxPoint) return t.halt("VALUATION_NOT_AT_TAX_POINT");
  const provisional = input.basis === "quote";
  if (provisional) t.explain("PROVISIONAL_VALUATION");
  const rate = parseFraction(valuation.rate);
  let peg: ValuationUsed["peg"] = null;
  if (valuation.peg !== undefined) {
    const parity = parseFraction(valuation.peg.parity);
    peg = { currency: valuation.peg.currency, parity, depeg: sub(rate, parity) };
    t.explain("STABLECOIN_DEPEG");
  }
  return {
    currency: valuation.fiat,
    rate,
    used: {
      asset_id: valuation.asset_id,
      fiat: valuation.fiat,
      rate,
      source: valuation.source,
      as_of: valuation.as_of,
      provisional,
      peg,
    },
  };
}

/** The exchange rate to the tax currency, checked against the rules; null when pending. */
function fxFor(
  t: Trace,
  pack: RulePack,
  input: EngineInput,
  from: string,
  to: string,
): FxUsed | null {
  const { fx_policy, fx, invoice_date, supply } = input.facts;
  let anchor = supply.tax_point.slice(0, 10);
  if (fx_policy.method === "income_tax_method") return t.halt("FX_INCOME_TAX_METHOD_NOT_SUPPORTED");
  if (invoice_date !== undefined && invoice_date < anchor) {
    // Q27 fx_date_anchor (extract-v3): which day anchors the rate when the invoice comes first.
    const rule = t.peek(pack, "fx.invoice.date_anchor");
    if (rule === "invoice_date_if_earlier") {
      anchor = invoice_date;
      t.explain("FX_ANCHOR_INVOICE_DATE");
    } else if (rule !== "tax_point") {
      return t.halt("FX_INVOICE_BEFORE_TAX_POINT_RULE_MISSING");
    }
  }

  let source: "ECB" | "NBP";
  if (fx_policy.method === "ecb_elected") {
    if (!t.bool(pack, "fx.invoice.ecb_alternative_allowed"))
      return t.halt("FX_ECB_ELECTION_NOT_ALLOWED");
    if (fx_policy.elected_from === null || at(fx_policy.elected_from) > at(supply.tax_point)) {
      return t.halt("FX_ECB_ELECTION_NOT_IN_FORCE");
    }
    source = "ECB";
  } else {
    const s = t.enumValue(pack, "fx.invoice.source", [
      "ECB",
      "NBP",
      "national_central_bank",
      "other",
    ] as const);
    if (s !== "ECB" && s !== "NBP") return t.halt("FX_SOURCE_NOT_SUPPORTED");
    source = s;
  }
  const rule = t.enumValue(pack, "fx.invoice.date_rule", [
    "tax_point_day",
    "previous_business_day",
    "last_day_of_period",
    "other",
  ] as const);
  if (rule !== "tax_point_day" && rule !== "previous_business_day")
    return t.halt("FX_DATE_RULE_NOT_SUPPORTED");

  if (fx === undefined || fx.length === 0) {
    t.explain("FX_PENDING");
    return null;
  }
  const pair = fx.find((r) => r.from === from && r.to === to);
  if (pair === undefined) return t.halt("FX_PAIR_MISSING");
  if (pair.source !== source) return t.halt("FX_SOURCE_MISMATCH");
  const dateOk =
    pair.anchor_date === anchor &&
    (rule === "tax_point_day" ? pair.rate_date === anchor : pair.rate_date < anchor);
  if (!dateOk) return t.halt("FX_DATE_MISMATCH");
  t.explain("FX_APPLIED");
  return {
    from,
    to,
    rate: parseFraction(pair.rate),
    source: pair.source,
    rate_date: pair.rate_date,
    anchor_date: pair.anchor_date,
    date_rule: rule,
    method: fx_policy.method,
  };
}

function amountsFor(t: Trace, pack: RulePack, input: EngineInput, mechanism: Mechanism): Amounts {
  const { consideration, supply } = input.facts;
  const { rate, mechanism: taxMechanism } = rateFor(t, pack, input.facts, mechanism);

  // Payment side, exact, in the payment asset.
  const value = rational(consideration.amount_atomic, 10n ** BigInt(consideration.decimals));
  let net: Rational;
  let tax: Rational;
  if (mechanism === "reverse_charge") {
    net = value;
    tax = ZERO;
    if (supply.price_includes_tax) t.explain("PRICE_TAX_INCLUSIVE_UNDER_REVERSE_CHARGE");
  } else if (supply.price_includes_tax) {
    net = div(value, add(ONE, rate));
    tax = sub(value, net);
  } else {
    net = value;
    tax = mul(value, rate);
  }

  // Tax side: valued in fiat, then in the tax currency.
  const valuation = valuationFor(t, pack, input);
  const taxable_base = mul(net, valuation.rate);
  const tax_amount = mul(tax, valuation.rate);
  const taxCurrency = t.enumValue(pack, "tax.currency", TAX_CURRENCIES);
  if (taxCurrency === "other") return t.halt("TAX_CURRENCY_UNSUPPORTED");
  let fx: FxUsed | null = null;
  let baseTc: Rational | null = taxable_base;
  let taxTc: Rational | null = tax_amount;
  if (valuation.currency === taxCurrency) {
    t.explain("FX_NOT_NEEDED");
  } else {
    fx = fxFor(t, pack, input, valuation.currency, taxCurrency);
    baseTc = fx === null ? null : mul(taxable_base, fx.rate);
    taxTc = fx === null ? null : mul(tax_amount, fx.rate);
  }

  // Rounding happens only on document totals (CLAUDE.md rule 2); the policy is carried here.
  t.enumValue(pack, "rounding.invoice.mode", [
    "half_up",
    "half_even",
    "down",
    "up",
    "half_down",
    "other",
  ] as const);
  t.count(pack, "rounding.invoice.scale");
  const rounding_policy_id = t.ruleId(pack, "rounding.invoice.mode");

  return {
    rate,
    mechanism: taxMechanism,
    rounding_policy_id,
    payment: {
      asset_id: consideration.asset_id,
      amount_atomic: consideration.amount_atomic,
      decimals: consideration.decimals,
      net,
      tax,
    },
    tax: {
      valuation_currency: valuation.currency,
      taxable_base,
      tax_amount,
      tax_currency: taxCurrency,
      taxable_base_tax_currency: baseTc,
      tax_amount_tax_currency: taxTc,
      fx,
      valuation: valuation.used,
    },
  };
}

/** Checks the input at the boundary; throws a ZodError on malformed input (a caller bug). */
export const parseEngineInput = (raw: unknown): EngineInput => engineInputSchema.parse(raw);

/**
 * Tax Determination: rate, exact amounts on both sides, the tax currency. Pure and
 * deterministic: the output depends only on the arguments. Any status other than
 * `calculated` comes with every amount null: never a guessed number.
 */
export function determineTax(input: EngineInput, packs: Packs): TaxDetermination {
  const facts = input.facts;
  const t = new Trace(packs, facts.supply.tax_point.slice(0, 10));
  const leg = emptyLegOutcome();
  let status: TaxDetermination["status"] = "calculated";
  let amounts: Amounts | null = null;
  let placePack: RulePack | null = null;
  let taxType: string | null = null;
  try {
    runLiability(t, input, leg);
    if (leg.place_of_supply === null || leg.mechanism === null)
      throw new Error("liability incomplete");
    placePack = t.pack(leg.place_of_supply);
    taxType = t.enumValue(placePack, "tax.tax_type", [
      "vat",
      "gst",
      "consumption_tax",
      "sales_tax",
      "other",
    ] as const);
    amounts = amountsFor(t, placePack, input, leg.mechanism);
  } catch (err) {
    if (!(err instanceof Halt)) throw err;
    status = err.status;
  }
  const done =
    status === "calculated" && amounts !== null && placePack !== null
      ? {
          amounts,
          placePack,
          mechanism: amounts.mechanism,
          category: en16931For(amounts.mechanism),
        }
      : null;
  const obligation =
    input.perspective === "platform" ? input.obligations.platform : input.obligations.supplier;
  const hash =
    done === null ? undefined : (done.placePack as { content_hash?: unknown }).content_hash;
  return {
    determination_id: input.ids.determination_id,
    basis: input.basis,
    quote_id: input.ids.quote_id,
    payment_ref: input.ids.payment_ref,
    supply_id: input.ids.supply_id,
    status,
    liability: done === null ? null : leg.liability,
    supply_chain: leg.supply_chain,
    jurisdiction: done === null ? null : leg.place_of_supply,
    tax_type: done === null ? null : taxType,
    mechanism: done?.mechanism ?? null,
    vat_category: done?.category.vat_category ?? null,
    exemption_reason_code: done?.category.exemption_reason_code ?? null,
    rate: done?.amounts.rate ?? null,
    payment_side: done?.amounts.payment ?? null,
    tax_side: done?.amounts.tax ?? null,
    rounding_policy_id: done?.amounts.rounding_policy_id ?? null,
    rule_pack:
      done === null
        ? null
        : {
            jurisdiction: done.placePack.meta.jurisdiction,
            version: done.placePack.meta.version,
            content_hash: typeof hash === "string" ? hash : null,
          },
    rule_packs_read: t.rulePacksRead,
    facts_snapshot_hash: input.ids.facts_snapshot_hash,
    obligation_snapshot_id: obligation?.snapshot_id ?? input.obligations.supplier.snapshot_id,
    customer_status: leg.customer_status,
    customer_country: leg.customer_country,
    explanation_codes: t.explanationCodes,
    review_reasons: t.reviewReasons,
    rule_refs: t.ruleRefs,
    engine_version: ENGINE_VERSION,
  };
}
