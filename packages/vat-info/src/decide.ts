// `vatInfo` (docs/debut/f7-vat-spec.md §3, ADR-012): the decision table as a pure function. The
// rows are tried in order and the first that matches decides. Nothing here reads a clock, calls
// VIES, or rounds except the one display string (`packages/money`, half_up, once).
import { encodeExact } from "@levyrail/contracts";
import { div, mul, parseDecimal, rational, roundToScale, toDecimalString } from "@levyrail/money";
import { memberByIso, memberByVies } from "./countries.js";
import { type CheckedFacts, checkFacts } from "./facts.js";
import { type RatesSnapshot, ratesAreFresh } from "./rates.js";
import type { ReasonCode } from "./reasons.js";

export type ViesResult = "valid" | "invalid" | "unavailable" | "invalid_format" | "not_supported";

/** What VIES said, or that it has not been asked. The worker asks; this package never does. */
export type ViesInput =
  | { readonly state: "not_asked" }
  | {
      readonly state: "answered";
      readonly result: ViesResult;
      readonly checkedAt: Date;
      /** Null when Levyrail asked without a VAT number of its own: then there is none. */
      readonly consultationNumber: string | null;
    };

export type Outcome =
  | "domestic"
  | "reverse_charge"
  | "taxed_in_customer_country"
  | "taxed_in_supplier_country"
  | "not_checked"
  | "needs_review";

/**
 * The block of the contract (`VatInfo` in packages/contracts/src/api/vat.ts) without `version` and
 * `as_of`: the worker adds those when it stores a version.
 */
export interface VatBlock {
  readonly outcome: Outcome;
  readonly reason: ReasonCode | null;
  /** The row of the table that decided, 1 to 13. */
  readonly rule_row: number;
  readonly taxed_in: string | null;
  /** The standard rate in percent, exact: `"25.5"`. */
  readonly rate: string | null;
  /** Row 13 only: both candidate rates, as information. */
  readonly candidate_rates: readonly { readonly country: string; readonly rate: string }[] | null;
  readonly net_amount: string | null;
  readonly currency: string | null;
  /** `net_amount` × `rate`, in micro-units of `currency`, exact (canonical string). */
  readonly tax_exact: string | null;
  /** The same tax in currency units, rounded once for people to read. Never parse it. */
  readonly tax_display: string | null;
  readonly vies: {
    readonly result: ViesResult;
    readonly checked_at: string;
    readonly consultation_number: string | null;
  } | null;
  readonly rates_table: { readonly snapshot_id: string; readonly date: string };
  readonly note: "not_an_invoice";
}

const ONE_HUNDRED = rational(100n);
const MICRO = rational(1_000_000n);

function money(
  facts: CheckedFacts | undefined,
  rate: string | null,
): Pick<VatBlock, "net_amount" | "currency" | "tax_exact" | "tax_display"> {
  if (facts === undefined || facts.netAmount === null || facts.currency === null) {
    return { net_amount: null, currency: null, tax_exact: null, tax_display: null };
  }
  const echo = { net_amount: facts.netAmount.toString(), currency: facts.currency };
  if (rate === null) return { ...echo, tax_exact: null, tax_display: null };
  const tax = div(mul(rational(facts.netAmount), parseDecimal(rate)), ONE_HUNDRED);
  const shown = toDecimalString(roundToScale(div(tax, MICRO), 2, "half_up"), 2);
  return { ...echo, tax_exact: encodeExact(tax), tax_display: `${shown} ${facts.currency}` };
}

interface Decision {
  readonly outcome: Outcome;
  readonly row: number;
  readonly reason?: ReasonCode;
  readonly taxedIn?: string;
  readonly rate?: string;
  readonly candidates?: readonly { country: string; rate: string }[];
  readonly vies?: ViesInput;
}

function build(rates: RatesSnapshot, facts: CheckedFacts | undefined, d: Decision): VatBlock {
  const rate = d.rate ?? null;
  const answered = d.vies?.state === "answered" ? d.vies : undefined;
  return {
    outcome: d.outcome,
    reason: d.reason ?? null,
    rule_row: d.row,
    taxed_in: d.taxedIn ?? null,
    rate,
    candidate_rates: d.candidates ?? null,
    ...money(facts, rate),
    vies:
      answered === undefined
        ? null
        : {
            result: answered.result,
            checked_at: answered.checkedAt.toISOString(),
            consultation_number: answered.consultationNumber,
          },
    rates_table: { snapshot_id: rates.id, date: rates.retrievedOn },
    note: "not_an_invoice",
  };
}

const review = (row: number, reason: ReasonCode, extra: Partial<Decision> = {}): Decision => ({
  outcome: "needs_review",
  row,
  reason,
  ...extra,
});

/** The VAT number's VIES prefix, and what is left of it, when it matches the customer's country. */
function viesIdentity(f: CheckedFacts): { prefix: string; number: string } | "gr" | undefined {
  if (f.customerVatId === null) return undefined;
  const expected = memberByIso(f.customerCountry)?.vies;
  const prefix = f.customerVatId.slice(0, 2);
  if (expected === undefined) return undefined;
  if (prefix === "GR" && expected === "EL") return "gr";
  if (prefix !== expected) return undefined;
  return { prefix, number: f.customerVatId.slice(2) };
}

/** Rows 1 and 2, the same for both customer kinds: a reason, or undefined when level 1 applies. */
function outOfLevelOne(f: CheckedFacts): Decision | undefined {
  if (f.supplyKind === "goods") return review(1, "supply_goods");
  if (memberByIso(f.customerCountry) === undefined) return review(1, "customer_outside_eu");
  if (f.customerTerritory !== "mainland") return review(1, "territory_not_mainland");
  if (!f.singleEstablishment) return review(1, "multiple_establishments");
  if (f.supplyKind !== "electronic_service") return review(2, "outside_level_1");
  return undefined;
}

function decide(f: CheckedFacts, rates: RatesSnapshot, vies: ViesInput): Decision {
  const early = outOfLevelOne(f);
  if (early !== undefined) return early;
  const customer = f.customerCountry;
  const customerRate = rates.rate(customer)?.standard;
  if (customerRate === undefined) return review(1, "customer_outside_eu");
  const same = f.supplierCountry === customer;

  if (f.customerKind === "business") {
    if (same) return { outcome: "domestic", row: 3, taxedIn: customer, rate: customerRate };
    const id = viesIdentity(f);
    if (id === undefined) return review(4, "no_usable_vat_number");
    if (id === "gr") return review(4, "vat_prefix_gr_use_el");
    if (vies.state === "not_asked")
      return { outcome: "not_checked", row: 6, reason: "vies_not_asked" };
    if (vies.result === "unavailable") {
      return { outcome: "not_checked", row: 6, reason: "vies_unavailable", vies };
    }
    if (vies.result === "valid") {
      return { outcome: "reverse_charge", row: 7, taxedIn: customer, vies };
    }
    return review(5, "vat_number_not_valid_or_checkable", { vies });
  }

  // A consumer: electronic service, so Art. 58 puts the place of supply with the customer.
  if (same) return { outcome: "domestic", row: 8, taxedIn: customer, rate: customerRate };
  const supplierIsMember = memberByIso(f.supplierCountry) !== undefined;
  const threshold = f.smallSupplierThreshold;
  const toCustomer: Decision = {
    outcome: "taxed_in_customer_country",
    row: 9,
    taxedIn: customer,
    rate: customerRate,
  };
  if (!supplierIsMember && threshold !== "applies") return toCustomer;
  if (threshold === "does_not_apply") return { ...toCustomer, row: 10 };
  if (threshold === "applies") {
    const supplierRate = rates.rate(f.supplierCountry)?.standard;
    if (!supplierIsMember || supplierRate === undefined) {
      return review(12, "threshold_needs_eu_supplier");
    }
    return {
      outcome: "taxed_in_supplier_country",
      row: 11,
      taxedIn: f.supplierCountry,
      rate: supplierRate,
    };
  }
  const supplierRate = rates.rate(f.supplierCountry)?.standard;
  return review(13, "threshold_not_known", {
    candidates:
      supplierRate === undefined
        ? [{ country: customer, rate: customerRate }]
        : [
            { country: customer, rate: customerRate },
            { country: f.supplierCountry, rate: supplierRate },
          ],
  });
}

/**
 * The VAT information of one settled action (spec §3). `facts` is the stored `vat` object as it
 * is, checked here again; `asOf` is the settlement time, passed in. A result never depends on
 * anything else: the same arguments give the same block.
 */
export function vatInfo(
  facts: unknown,
  rates: RatesSnapshot,
  vies: ViesInput,
  asOf: Date,
): VatBlock {
  const checked = checkFacts(facts);
  if (!checked.ok) return build(rates, undefined, review(1, "facts_malformed"));
  if (!ratesAreFresh(rates, asOf)) {
    return build(rates, checked.facts, review(1, "rates_table_stale"));
  }
  return build(rates, checked.facts, decide(checked.facts, rates, vies));
}

/**
 * What the worker must ask VIES before it can store a block: the VIES prefix and number of the
 * customer's VAT number, only when rows 4 to 7 need an answer (a business in another State with a
 * usable number, rows 1 to 3 not having decided). Null otherwise: ask nothing.
 */
export function viesNeeded(
  facts: unknown,
  rates: RatesSnapshot,
  asOf: Date,
): { readonly prefix: string; readonly number: string } | null {
  const checked = checkFacts(facts);
  if (!checked.ok || !ratesAreFresh(rates, asOf)) return null;
  const f = checked.facts;
  if (f.customerKind !== "business" || outOfLevelOne(f) !== undefined) return null;
  if (f.supplierCountry === f.customerCountry) return null;
  const id = viesIdentity(f);
  if (id === undefined || id === "gr") return null;
  return memberByVies(id.prefix) === undefined ? null : id;
}
