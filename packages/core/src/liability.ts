import type { RulePack } from "@levyrail/knowledge";
import { compare, parseDecimal } from "@levyrail/money";
import type { EngineInput, Facts, ObligationSnapshot } from "./input.js";
import { SUPPLY_TYPES } from "./input.js";
import { EU_MEMBER_STATES, EU_PROCEDURE as P, toIsoCountry } from "./procedure.js";
import { Halt, type HaltStatus, type Packs, type RuleRef, Trace } from "./trace.js";

export type LiabilityRole = "seller" | "reverse_charge_buyer" | "deemed_supplier";

export type SupplyLeg = "supplier→platform" | "platform→customer";

export interface SupplyChain {
  deemed_supplier_party_id: string;
  legs: SupplyLeg[];
  computed_leg: SupplyLeg;
}
export type Mechanism = "standard" | "reverse_charge";

export interface LiabilityResult {
  status: "determined" | HaltStatus;
  customer_status: "business" | "consumer" | null;
  customer_country: string | null;
  place_of_supply: string | null;
  mechanism: Mechanism | null;
  liability: { liable_party_id: string; role: LiabilityRole; basis_codes: string[] } | null;
  /** Set when a platform is the deemed supplier (Article 9a): the two legs and the one computed. */
  supply_chain: SupplyChain | null;
  explanation_codes: string[];
  review_reasons: string[];
  rule_refs: RuleRef[];
  rule_packs_read: string[];
}

/** The parties of one leg of a supply: who sells, who buys, and the seller's threshold snapshot. */
export interface Leg {
  supplier: Facts["supplier"];
  customer: Facts["customer"];
  obligations: ObligationSnapshot;
  /** Role when the seller is liable ("seller", or "deemed_supplier" for a platform). */
  sellerRole: "seller" | "deemed_supplier";
}

const API_LIKE = new Set(["api_call", "data_feed", "ai_service"]);

/** VAT numbers compared without separators, case or a country prefix (EL == GR). */
function normalizeVatId(value: string, jurisdiction: string): string {
  const v = value.replace(/[\s.-]/g, "").toUpperCase();
  const iso = toIsoCountry(jurisdiction);
  const prefix = /^[A-Z]{2}/.test(v) ? toIsoCountry(v.slice(0, 2)) : iso;
  const rest = /^[A-Z]{2}/.test(v) ? v.slice(2) : v;
  return `${prefix}${rest}`;
}

const at = (iso: string): number => Date.parse(iso);

export type LegOutcome = Pick<
  LiabilityResult,
  | "customer_status"
  | "customer_country"
  | "place_of_supply"
  | "mechanism"
  | "liability"
  | "supply_chain"
>;

export const emptyLegOutcome = (): LegOutcome => ({
  customer_status: null,
  customer_country: null,
  place_of_supply: null,
  mechanism: null,
  liability: null,
  supply_chain: null,
});

/**
 * The procedure, shared by the plain case and each platform leg. Writes what it establishes
 * into `out` as it goes, so a stop keeps what was already known (customer status, country).
 */
export function determineLeg(t: Trace, facts: Facts, leg: Leg, out: LegOutcome): void {
  const { supply } = facts;
  const { supplier, customer } = leg;

  // Scope: electronically supplied services only.
  if (
    supply.supply_type === null ||
    !(SUPPLY_TYPES as readonly string[]).includes(supply.supply_type)
  ) {
    t.halt("SUPPLY_TYPE_NOT_SUPPORTED");
  }
  t.procedure(P.ESS_DEFINITION);
  if (supply.ess_classification.value === "not_ess") t.halt("NOT_ESS");
  if (supply.ess_classification.value === "unknown") t.halt("ESS_CLASSIFICATION_UNKNOWN");
  if (supplier.other_establishments.length > 0) t.halt("MULTIPLE_ESTABLISHMENTS_NOT_SUPPORTED");

  const X = supplier.establishment_country;
  const sellerInEu = EU_MEMBER_STATES.has(X);

  // 1. Pack for the general rules (Q09, Q10, Q13, Q14).
  let candidate = X;
  if (!sellerInEu) {
    if (customer.vat_id !== null) {
      candidate = toIsoCountry(customer.vat_id.jurisdiction);
    } else {
      const countries = [...new Set(customer.location_evidence.map((e) => e.country))];
      const only = countries.length === 1 ? countries[0] : undefined;
      candidate = only ?? t.halt("CUSTOMER_COUNTRY_UNDETERMINED");
    }
    if (!EU_MEMBER_STATES.has(candidate)) t.halt("CUSTOMER_OUTSIDE_EU_NOT_SUPPORTED");
  }
  const general = t.pack(candidate);

  // 2. Who the customer is.
  out.customer_status = customerStatus(t, general, facts, customer);

  // 3. Where the customer is.
  let Y: string;
  if (out.customer_status === "business" && customer.vat_id !== null) {
    Y = toIsoCountry(customer.vat_id.jurisdiction);
    t.explain("CUSTOMER_LOCATION_FROM_VAT_ID");
  } else {
    Y = locateConsumer(t, general, customer, sellerInEu, leg.obligations);
  }
  out.customer_country = Y;
  if (!EU_MEMBER_STATES.has(Y)) t.halt("CUSTOMER_OUTSIDE_EU_NOT_SUPPORTED");

  // 4. Decision table.
  const decision =
    out.customer_status === "business"
      ? placeB2B(t, X, Y, sellerInEu)
      : placeB2C(t, facts, supplier, X, Y, sellerInEu, leg.obligations);
  if (!EU_MEMBER_STATES.has(decision.place)) t.halt("PLACE_OUTSIDE_EU_NOT_SUPPORTED");

  // 5. API, data and AI services are electronic only if the place-of-supply pack says so.
  const placePack = t.pack(decision.place);
  if (API_LIKE.has(supply.supply_type)) {
    if (!t.bool(placePack, "tax.api_data_ai_services_are_electronic"))
      t.halt("NOT_ELECTRONIC_SERVICE");
  }
  t.explain("SUPPLY_IS_ELECTRONIC_SERVICE");

  out.place_of_supply = decision.place;
  out.mechanism = decision.mechanism;
  if (decision.mechanism === "reverse_charge") {
    t.explain("REVERSE_CHARGE_APPLIES");
    out.liability = {
      liable_party_id: customer.party_id,
      role: "reverse_charge_buyer",
      basis_codes: ["REVERSE_CHARGE_APPLIES"],
    };
  } else {
    t.explain("SELLER_LIABLE");
    out.liability = {
      liable_party_id: supplier.party_id,
      role: leg.sellerRole,
      basis_codes: ["SELLER_LIABLE"],
    };
  }
}

function customerStatus(
  t: Trace,
  g: RulePack,
  facts: Facts,
  c: Facts["customer"],
): "business" | "consumer" {
  const vat = c.vat_id;
  if (vat === null) {
    t.procedure(P.CUSTOMER_NON_TAXABLE_NO_VAT_ID);
    if (c.declared_kind === "consumer") {
      t.explain("CUSTOMER_DECLARED_CONSUMER");
      return "consumer";
    }
    if (t.bool(g, "b2b.no_vat_id_means_b2c")) {
      t.explain("CUSTOMER_NO_VAT_ID_CONSUMER");
      return "consumer";
    }
    return t.halt("CUSTOMER_STATUS_UNDETERMINED");
  }

  const tp = at(facts.supply.tax_point);
  if (vat.check.checked_at !== null && at(vat.check.checked_at) > tp)
    t.explain("VAT_ID_VALIDATED_AFTER_TAX_POINT");

  switch (vat.check.result) {
    case "invalid":
      return t.halt("VAT_ID_INVALID");
    case "unavailable":
    case "not_checked": {
      const policy = t.enumValue(g, "b2b.on_validation_unavailable", [
        "treat_as_b2c",
        "hold_pending",
        "treat_as_b2b_with_evidence",
        "other",
      ] as const);
      if (policy === "hold_pending") return t.halt("VAT_ID_VALIDATION_PENDING");
      if (policy === "treat_as_b2c") {
        t.explain("CUSTOMER_CONSUMER_VALIDATION_UNAVAILABLE");
        return "consumer";
      }
      return t.halt("VALIDATION_UNAVAILABLE_NEEDS_REVIEW");
    }
    case "valid":
      break;
  }

  // Valid in VIES is not enough (audit P1-05): the number must belong to this buyer.
  t.procedure(P.CUSTOMER_TAXABLE_VAT_ID);
  if (!t.stringList(g, "b2b.business_proof").includes("validated_vat_id"))
    t.halt("VAT_ID_PROOF_NOT_ACCEPTED");
  const b = c.binding;
  if (b.method === "none") t.halt("VAT_ID_NOT_BOUND_TO_BUYER");
  if (b.method === "customer_account") {
    t.explain("BUYER_BOUND_BY_ACCOUNT");
  } else {
    const profile = b.tax_profile;
    if (profile === undefined || profile.status !== "active") t.halt("TAX_PROFILE_REVOKED");
    if (
      normalizeVatId(profile.vat_id, vat.jurisdiction) !==
      normalizeVatId(vat.value, vat.jurisdiction)
    ) {
      t.halt("BUYER_MISMATCH");
    }
    const agentActed = b.agent_id !== undefined || c.agent_evidence.length > 0;
    if (agentActed) checkMandate(t, facts, b.mandate);
    t.explain("BUYER_BOUND_BY_TAX_PROFILE");
  }
  t.explain("CUSTOMER_BUSINESS_VAT_ID_VALID");
  return "business";
}

function checkMandate(t: Trace, facts: Facts, m: Facts["customer"]["binding"]["mandate"]): void {
  const tp = at(facts.supply.tax_point);
  if (m === undefined || m.status !== "active") return t.halt("MANDATE_INVALID");
  if (at(m.valid_from) > tp || (m.valid_until !== null && at(m.valid_until) <= tp))
    return t.halt("MANDATE_INVALID");
  if (!m.permitted_actions.includes(facts.supply.action))
    return t.halt("MANDATE_ACTION_NOT_PERMITTED");
  if (m.spend_limit !== undefined) {
    const spent = m.spent_in_period;
    if (spent?.currency !== m.spend_limit.currency) return t.halt("MANDATE_SPEND_UNVERIFIABLE");
    if (compare(parseDecimal(spent.amount), parseDecimal(m.spend_limit.amount)) > 0) {
      return t.halt("MANDATE_SPEND_EXCEEDED");
    }
  }
}

function locateConsumer(
  t: Trace,
  g: RulePack,
  c: Facts["customer"],
  sellerInEu: boolean,
  obligations: ObligationSnapshot,
): string {
  t.procedure(P.CUSTOMER_LOCATION_EVIDENCE);
  const accepted = new Set(t.stringList(g, "evidence.accepted"));
  let min = t.count(g, "evidence.min_items");
  if (sellerInEu && obligations.reduced_evidence_threshold === "below") {
    t.procedure(P.CUSTOMER_LOCATION_REDUCED_EVIDENCE);
    min = t.count(g, "evidence.reduced_min_items");
    t.explain("CUSTOMER_LOCATION_REDUCED_EVIDENCE");
  }
  // Each kind counts once per country; kinds the pack does not accept are ignored.
  const kindsByCountry = new Map<string, Set<string>>();
  for (const e of c.location_evidence) {
    if (!accepted.has(e.kind)) continue;
    const set = kindsByCountry.get(e.country) ?? new Set<string>();
    set.add(e.kind);
    kindsByCountry.set(e.country, set);
  }
  const ranked = [...kindsByCountry.entries()]
    .map(([country, kinds]) => ({ country, n: kinds.size }))
    .sort((a, b) => b.n - a.n || (a.country < b.country ? -1 : 1));
  const top = ranked[0];
  if (top === undefined) return t.halt("CUSTOMER_LOCATION_INSUFFICIENT");
  if (ranked.length > 1) {
    const rule = t.enumValue(g, "evidence.on_conflict", [
      "use_majority",
      "require_more_evidence",
      "use_presumption",
      "needs_review",
      "other",
    ] as const);
    t.procedure(P.CUSTOMER_LOCATION_REBUTTAL);
    if (rule !== "use_majority" || ranked[1]?.n === top.n)
      return t.halt("CUSTOMER_LOCATION_CONFLICT");
    t.explain("CUSTOMER_LOCATION_MAJORITY");
  }
  if (top.n < min) return t.halt("CUSTOMER_LOCATION_INSUFFICIENT");
  t.explain("CUSTOMER_LOCATION_FROM_EVIDENCE");
  return top.country;
}

interface Decision {
  place: string;
  mechanism: Mechanism;
}

const PLACE_RULES = ["customer_location", "supplier_location", "other"] as const;

function placeB2B(t: Trace, X: string, Y: string, sellerInEu: boolean): Decision {
  t.procedure(P.PLACE_B2B);
  if (sellerInEu && Y === X) {
    t.explain("PLACE_DOMESTIC");
    return { place: X, mechanism: "standard" };
  }
  const rulePack = t.pack(sellerInEu ? X : Y);
  const rule = t.enumValue(rulePack, "place_of_supply.b2b", PLACE_RULES);
  if (rule === "other") return t.halt("PLACE_OF_SUPPLY_RULE_OTHER");
  if (rule === "supplier_location") {
    if (!sellerInEu) return t.halt("PLACE_OUTSIDE_EU_NOT_SUPPORTED");
    t.explain("PLACE_SUPPLIER_LOCATION_RULE");
    return { place: X, mechanism: "standard" };
  }
  t.explain("PLACE_CUSTOMER_LOCATION");
  t.procedure(P.REVERSE_CHARGE);
  if (!t.bool(t.pack(Y), "b2b.reverse_charge")) return t.halt("REVERSE_CHARGE_NOT_AVAILABLE");
  return { place: Y, mechanism: "reverse_charge" };
}

function placeB2C(
  t: Trace,
  facts: Facts,
  supplier: Facts["supplier"],
  X: string,
  Y: string,
  sellerInEu: boolean,
  obligations: ObligationSnapshot,
): Decision {
  t.procedure(P.PLACE_B2C_ESS);
  if (sellerInEu && Y === X) {
    t.explain("PLACE_DOMESTIC");
    return { place: X, mechanism: "standard" };
  }
  const rule = t.enumValue(t.pack(sellerInEu ? X : Y), "place_of_supply.b2c", PLACE_RULES);
  if (rule === "other") return t.halt("PLACE_OF_SUPPLY_RULE_OTHER");
  if (rule === "supplier_location") {
    if (!sellerInEu) return t.halt("PLACE_OUTSIDE_EU_NOT_SUPPORTED");
    t.explain("PLACE_SUPPLIER_LOCATION_RULE");
    return { place: X, mechanism: "standard" };
  }
  if (!sellerInEu) {
    t.explain("PLACE_CUSTOMER_LOCATION");
    return { place: Y, mechanism: "standard" };
  }

  // Article 59c: the EUR 10 000 threshold, only for a supplier established in one Member State.
  t.procedure(P.SMALL_SELLER_THRESHOLD);
  const election = supplier.eu_b2c_destination_election;
  const tp = at(facts.supply.tax_point);
  if (election.elected && election.from !== null && at(election.from) <= tp) {
    t.explain("DESTINATION_ELECTED");
    t.explain("PLACE_CUSTOMER_LOCATION");
    return { place: Y, mechanism: "standard" };
  }
  if (obligations.eu_b2c_threshold === "exceeded") {
    t.explain("THRESHOLD_EXCEEDED");
    t.explain("PLACE_CUSTOMER_LOCATION");
    return { place: Y, mechanism: "standard" };
  }
  const scope = t.enumValue(t.pack(X), "thresholds.small_seller_scope", [
    "eu_supplier_single_member_state",
    "all_suppliers",
    "none",
    "other",
  ] as const);
  if (scope === "none") {
    t.explain("NO_SMALL_SELLER_SCHEME");
    t.explain("PLACE_CUSTOMER_LOCATION");
    return { place: Y, mechanism: "standard" };
  }
  if (obligations.eu_b2c_threshold === "unknown") return t.halt("SMALL_SELLER_THRESHOLD_UNKNOWN");
  if (scope !== "eu_supplier_single_member_state") return t.halt("SMALL_SELLER_SCOPE_OTHER");
  // below, single establishment (other_establishments was checked empty above).
  t.explain("SMALL_SELLER_THRESHOLD_APPLIED");
  return { place: X, mechanism: "standard" };
}

/** The liability procedure on a shared trace; halts with `Halt`. */
export function runLiability(t: Trace, input: EngineInput, out: LegOutcome): void {
  const facts = input.facts;
  const direct = (): void => {
    determineLeg(
      t,
      facts,
      {
        supplier: facts.supplier,
        customer: facts.customer,
        obligations: input.obligations.supplier,
        sellerRole: "seller",
      },
      out,
    );
  };
  const vp = facts.supply.via_platform;
  if (vp === null) {
    direct();
    return;
  }

  // Article 9a of Regulation 282/2011, read in this order.
  t.procedure(P.PLATFORM_COMMISSIONAIRE);
  if (vp.only_payment_processing) {
    t.procedure(P.PLATFORM_PAYMENT_ONLY);
    t.explain("PLATFORM_PAYMENT_ONLY");
    direct();
    return;
  }
  if (vp.authorises_charge || vp.authorises_delivery || vp.sets_general_terms) {
    t.procedure(P.PLATFORM_CANNOT_DESIGNATE);
    t.explain("PLATFORM_CONTROLS_SUPPLY");
  } else if (
    vp.provider_explicitly_indicated.on_customer_documents &&
    vp.provider_explicitly_indicated.in_contracts
  ) {
    t.procedure(P.PLATFORM_PROVIDER_INDICATED);
    t.explain("PLATFORM_PROVIDER_INDICATED");
    direct();
    return;
  } else {
    t.procedure(P.PLATFORM_PRESUMED_SUPPLIER);
    t.explain("PLATFORM_PRESUMED_SUPPLIER");
  }

  // The platform is the supplier: two supplies, supplier→platform and platform→customer.
  const platformLeg = input.perspective === "platform";
  out.supply_chain = {
    deemed_supplier_party_id: vp.platform_party_id,
    legs: ["supplier→platform", "platform→customer"],
    computed_leg: platformLeg ? "platform→customer" : "supplier→platform",
  };
  const { vat_id_check, ...platformEstablishment } = vp.platform;
  if (platformLeg) {
    const obligations = input.obligations.platform ?? t.halt("PLATFORM_OBLIGATIONS_MISSING");
    determineLeg(
      t,
      facts,
      {
        supplier: { ...platformEstablishment, party_id: vp.platform_party_id },
        customer: facts.customer,
        obligations,
        sellerRole: "deemed_supplier",
      },
      out,
    );
  } else {
    // Supplier→platform is B2B: the platform is the customer, bound by contract (customer
    // account); its VAT number must have been checked. Outside the EU: unsupported.
    if (!EU_MEMBER_STATES.has(vp.platform.establishment_country))
      t.halt("CUSTOMER_OUTSIDE_EU_NOT_SUPPORTED");
    const vat = vp.platform.vat_id ?? t.halt("PLATFORM_VAT_ID_MISSING");
    const check = vat_id_check ?? t.halt("PLATFORM_VAT_ID_NOT_CHECKED");
    const prefix = /^[A-Za-z]{2}/.test(vat)
      ? vat.slice(0, 2).toUpperCase()
      : vp.platform.establishment_country;
    determineLeg(
      t,
      facts,
      {
        supplier: facts.supplier,
        customer: {
          party_id: vp.platform_party_id,
          declared_kind: "business",
          vat_id: { jurisdiction: prefix, value: vat, check },
          binding: { method: "customer_account" },
          location_evidence: [],
          wallet_proofs: [],
          agent_evidence: [],
        },
        obligations: input.obligations.supplier,
        sellerRole: "seller",
      },
      out,
    );
  }
  // The country where the supply is taxed must treat platforms as deemed suppliers.
  if (
    out.place_of_supply !== null &&
    !t.bool(t.pack(out.place_of_supply), "registration.platform_deemed_supplier_services")
  ) {
    t.halt("PLATFORM_DEEMED_SUPPLIER_NOT_PROVIDED");
  }
}

/**
 * Liability Engine: who the customer is, where, the place of supply and who owes the VAT.
 * Pure: reads only its arguments.
 */
export function determineLiability(input: EngineInput, packs: Packs): LiabilityResult {
  const facts = input.facts;
  const t = new Trace(packs, facts.supply.tax_point.slice(0, 10));
  const partial = emptyLegOutcome();
  let status: LiabilityResult["status"] = "determined";
  try {
    runLiability(t, input, partial);
  } catch (err) {
    if (!(err instanceof Halt)) throw err;
    status = err.status;
  }
  return {
    status,
    ...(status === "determined"
      ? partial
      : { ...partial, place_of_supply: null, mechanism: null, liability: null }),
    explanation_codes: t.explanationCodes,
    review_reasons: t.reviewReasons,
    rule_refs: t.ruleRefs,
    rule_packs_read: t.rulePacksRead,
  };
}
