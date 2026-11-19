import { EU_PROCEDURE } from "./procedure.js";

export type CodeKind = "explanation" | "needs_review" | "pending_validation" | "unsupported";

export interface CodeInfo {
  kind: CodeKind;
  description: string;
  /** Procedural rule behind the code, when there is one. */
  rule_id?: string;
  /** The code takes a suffix `:<detail>`, e.g. a country or a RulePack path. */
  parameter?: string;
}

const P = EU_PROCEDURE;

/** Fixed catalogue: every code the engine can emit. Output codes are these names (plus suffix). */
export const CODES = {
  // ----- explanation (informational) -----
  SUPPLY_IS_ELECTRONIC_SERVICE: {
    kind: "explanation",
    description: "The supply is classified as an electronically supplied service.",
    rule_id: P.ESS_DEFINITION.rule_id,
  },
  CUSTOMER_BUSINESS_VAT_ID_VALID: {
    kind: "explanation",
    description: "Customer is a business: VAT number confirmed valid and bound to the buyer.",
    rule_id: P.CUSTOMER_TAXABLE_VAT_ID.rule_id,
  },
  BUYER_BOUND_BY_TAX_PROFILE: {
    kind: "explanation",
    description:
      "The VAT number belongs to the buyer's own active tax profile (and a valid mandate, if an agent acted).",
    rule_id: P.CUSTOMER_TAXABLE_VAT_ID.rule_id,
  },
  BUYER_BOUND_BY_ACCOUNT: {
    kind: "explanation",
    description: "The seller confirmed that the VAT number belongs to the account holder.",
    rule_id: P.CUSTOMER_TAXABLE_VAT_ID.rule_id,
  },
  VAT_ID_VALIDATED_AFTER_TAX_POINT: {
    kind: "explanation",
    description: "The VAT number was checked after the tax point.",
  },
  CUSTOMER_DECLARED_CONSUMER: {
    kind: "explanation",
    description: "No VAT number and the customer declared to be a consumer.",
    rule_id: P.CUSTOMER_NON_TAXABLE_NO_VAT_ID.rule_id,
  },
  CUSTOMER_NO_VAT_ID_CONSUMER: {
    kind: "explanation",
    description: "No VAT number communicated: treated as a non-taxable person.",
    rule_id: P.CUSTOMER_NON_TAXABLE_NO_VAT_ID.rule_id,
  },
  CUSTOMER_CONSUMER_VALIDATION_UNAVAILABLE: {
    kind: "explanation",
    description:
      "VAT number could not be checked; the rule pack says to treat the customer as a consumer.",
  },
  CUSTOMER_LOCATION_FROM_VAT_ID: {
    kind: "explanation",
    description: "Business customer located in the country of its VAT number.",
    rule_id: P.PLACE_B2B.rule_id,
  },
  CUSTOMER_LOCATION_FROM_EVIDENCE: {
    kind: "explanation",
    description: "Consumer located by enough non-contradictory accepted evidence.",
    rule_id: P.CUSTOMER_LOCATION_EVIDENCE.rule_id,
  },
  CUSTOMER_LOCATION_REDUCED_EVIDENCE: {
    kind: "explanation",
    description: "Reduced evidence requirement applied (supplier in the EU, below the threshold).",
    rule_id: P.CUSTOMER_LOCATION_REDUCED_EVIDENCE.rule_id,
  },
  CUSTOMER_LOCATION_MAJORITY: {
    kind: "explanation",
    description: "Evidence conflicted; the rule pack says to follow the majority.",
  },
  PLACE_DOMESTIC: {
    kind: "explanation",
    description: "Customer in the supplier's country: domestic supply.",
  },
  PLACE_CUSTOMER_LOCATION: {
    kind: "explanation",
    description: "Place of supply is the customer's country.",
  },
  PLACE_SUPPLIER_LOCATION_RULE: {
    kind: "explanation",
    description: "The rule pack places the supply where the supplier is.",
  },
  DESTINATION_ELECTED: {
    kind: "explanation",
    description: "The supplier opted to tax B2C supplies in the customer's country.",
    rule_id: P.SMALL_SELLER_THRESHOLD.rule_id,
  },
  THRESHOLD_EXCEEDED: {
    kind: "explanation",
    description: "The EU cross-border B2C threshold is exceeded.",
    rule_id: P.SMALL_SELLER_THRESHOLD.rule_id,
  },
  NO_SMALL_SELLER_SCHEME: {
    kind: "explanation",
    description: "The rule pack has no small-seller scheme.",
  },
  SMALL_SELLER_THRESHOLD_APPLIED: {
    kind: "explanation",
    description:
      "Supplier established in one Member State and below the threshold: taxed in the supplier's country.",
    rule_id: P.SMALL_SELLER_THRESHOLD.rule_id,
  },
  REVERSE_CHARGE_APPLIES: {
    kind: "explanation",
    description: "The business customer accounts for the VAT (reverse charge).",
    rule_id: P.REVERSE_CHARGE.rule_id,
  },
  SELLER_LIABLE: {
    kind: "explanation",
    description: "The supplier is liable for the VAT.",
  },

  RATE_ELECTRONIC_SERVICES: {
    kind: "explanation",
    description: "Rate for electronically supplied services of the place-of-supply pack.",
  },
  RATE_DIGITAL_REDUCED: {
    kind: "explanation",
    description:
      "Reduced rate for this digital supply type, as listed in the place-of-supply pack.",
  },
  PRICE_TAX_INCLUSIVE_UNDER_REVERSE_CHARGE: {
    kind: "explanation",
    description:
      "The price was given as tax-inclusive, but under reverse charge no VAT is charged: net = price.",
    rule_id: P.REVERSE_CHARGE.rule_id,
  },
  FIAT_CONSIDERATION: {
    kind: "explanation",
    description: "Paid in fiat money: the payment currency is the valuation currency.",
  },
  PROVISIONAL_VALUATION: {
    kind: "explanation",
    description:
      "Quote: crypto consideration valued provisionally at quote time, not at the tax point.",
  },
  STABLECOIN_DEPEG: {
    kind: "explanation",
    description:
      "Stablecoin valued at its market rate; the difference from parity is recorded exactly.",
  },
  FX_NOT_NEEDED: {
    kind: "explanation",
    description: "Valuation currency is the tax currency.",
  },
  FX_APPLIED: {
    kind: "explanation",
    description: "Converted to the tax currency with the exchange rate the rules require.",
  },
  FX_ANCHOR_INVOICE_DATE: {
    kind: "explanation",
    description:
      "Invoice issued before the tax point: the rate is anchored on the invoice date (fx.invoice.date_anchor).",
  },
  FX_PENDING: {
    kind: "explanation",
    description:
      "No exchange rate given: conversion to the tax currency happens when the document is issued.",
  },

  PLATFORM_PAYMENT_ONLY: {
    kind: "explanation",
    description: "The platform only processes payments: Article 9a does not apply, direct sale.",
    rule_id: P.PLATFORM_PAYMENT_ONLY.rule_id,
  },
  PLATFORM_CONTROLS_SUPPLY: {
    kind: "explanation",
    description:
      "The platform authorises the charge or the delivery, or sets the general terms: it is the supplier and cannot designate another.",
    rule_id: P.PLATFORM_CANNOT_DESIGNATE.rule_id,
  },
  PLATFORM_PROVIDER_INDICATED: {
    kind: "explanation",
    description:
      "The provider is explicitly indicated on the customer's documents and in the contracts: the provider is the supplier.",
    rule_id: P.PLATFORM_PROVIDER_INDICATED.rule_id,
  },
  PLATFORM_PRESUMED_SUPPLIER: {
    kind: "explanation",
    description:
      "The provider is not explicitly indicated: the platform is presumed to be the supplier.",
    rule_id: P.PLATFORM_PRESUMED_SUPPLIER.rule_id,
  },

  // ----- needs_review -----
  ESS_CLASSIFICATION_UNKNOWN: {
    kind: "needs_review",
    description: "Not known whether the supply is an electronically supplied service.",
    rule_id: P.ESS_DEFINITION.rule_id,
  },
  VAT_ID_PROOF_NOT_ACCEPTED: {
    kind: "needs_review",
    description: "The rule pack does not list a validated VAT number as proof of business status.",
  },
  VAT_ID_NOT_BOUND_TO_BUYER: {
    kind: "needs_review",
    description: "Valid VAT number, but nothing ties it to this buyer.",
    rule_id: P.CUSTOMER_TAXABLE_VAT_ID.rule_id,
  },
  BUYER_MISMATCH: {
    kind: "needs_review",
    description: "The tax profile belongs to a different VAT number than the one given.",
    rule_id: P.CUSTOMER_TAXABLE_VAT_ID.rule_id,
  },
  TAX_PROFILE_REVOKED: {
    kind: "needs_review",
    description: "The buyer's tax profile is missing or revoked.",
    rule_id: P.CUSTOMER_TAXABLE_VAT_ID.rule_id,
  },
  MANDATE_INVALID: {
    kind: "needs_review",
    description: "An agent acted without an active mandate in force at the tax point.",
    rule_id: P.CUSTOMER_TAXABLE_VAT_ID.rule_id,
  },
  MANDATE_ACTION_NOT_PERMITTED: {
    kind: "needs_review",
    description: "The mandate does not permit this action.",
    rule_id: P.CUSTOMER_TAXABLE_VAT_ID.rule_id,
  },
  MANDATE_SPEND_EXCEEDED: {
    kind: "needs_review",
    description: "The mandate's spend limit is exceeded.",
    rule_id: P.CUSTOMER_TAXABLE_VAT_ID.rule_id,
  },
  MANDATE_SPEND_UNVERIFIABLE: {
    kind: "needs_review",
    description: "The mandate has a spend limit but the spend is missing or in another currency.",
    rule_id: P.CUSTOMER_TAXABLE_VAT_ID.rule_id,
  },
  VAT_ID_INVALID: {
    kind: "needs_review",
    description: "The VAT number was checked and is not valid.",
  },
  VALIDATION_UNAVAILABLE_NEEDS_REVIEW: {
    kind: "needs_review",
    description: "VAT number not checked and the rule pack does not allow a decision without it.",
  },
  CUSTOMER_STATUS_UNDETERMINED: {
    kind: "needs_review",
    description:
      "No VAT number, customer not declared a consumer, and the rule pack does not treat that as B2C.",
    rule_id: P.CUSTOMER_NON_TAXABLE_NO_VAT_ID.rule_id,
  },
  CUSTOMER_COUNTRY_UNDETERMINED: {
    kind: "needs_review",
    description: "Supplier outside the EU and no single candidate country for the customer.",
  },
  CUSTOMER_LOCATION_INSUFFICIENT: {
    kind: "needs_review",
    description: "Not enough accepted, non-contradictory location evidence.",
    rule_id: P.CUSTOMER_LOCATION_EVIDENCE.rule_id,
  },
  CUSTOMER_LOCATION_CONFLICT: {
    kind: "needs_review",
    description: "Location evidence conflicts and the rule pack gives no usable tie-break.",
    rule_id: P.CUSTOMER_LOCATION_REBUTTAL.rule_id,
  },
  PLACE_OF_SUPPLY_RULE_OTHER: {
    kind: "needs_review",
    description: "The rule pack's place-of-supply rule is 'other' or not usable here.",
  },
  REVERSE_CHARGE_NOT_AVAILABLE: {
    kind: "needs_review",
    description:
      "B2B supply taxed where the customer is, but the customer's rule pack has no reverse charge.",
    rule_id: P.REVERSE_CHARGE.rule_id,
  },
  SMALL_SELLER_THRESHOLD_UNKNOWN: {
    kind: "needs_review",
    description: "The EU cross-border B2C threshold status is unknown.",
    rule_id: P.SMALL_SELLER_THRESHOLD.rule_id,
  },
  SMALL_SELLER_SCOPE_OTHER: {
    kind: "needs_review",
    description: "The rule pack's small-seller scope is not one the engine can apply.",
    rule_id: P.SMALL_SELLER_THRESHOLD.rule_id,
  },
  RULE_PACK_NOT_ACTIVE: {
    kind: "needs_review",
    description: "The rule pack is a draft, not active.",
    parameter: "jurisdiction",
  },
  RULE_VALUE_NEEDS_REVIEW: {
    kind: "needs_review",
    description: "A rule pack value the engine needs is marked needs_review.",
    parameter: "jurisdiction.path",
  },
  RULE_VALUE_INVALID: {
    kind: "needs_review",
    description: "A rule pack value the engine needs has an unexpected type or value.",
    parameter: "jurisdiction.path",
  },

  VALUATION_MISSING: {
    kind: "needs_review",
    description: "Paid in a crypto-asset but no valuation in fiat money was given.",
  },
  VALUATION_ASSET_MISMATCH: {
    kind: "needs_review",
    description: "The valuation is for another asset than the one paid.",
  },
  VALUATION_NOT_AT_TAX_POINT: {
    kind: "needs_review",
    description: "Final determination: the valuation is not at the tax point.",
  },
  CRYPTO_TREATMENT_NOT_SUPPORTED: {
    kind: "needs_review",
    description: "The rule pack does not treat crypto consideration like money.",
  },
  CRYPTO_VALUATION_RULE_NOT_SUPPORTED: {
    kind: "needs_review",
    description: "The rule pack does not value crypto consideration at the tax point.",
  },
  FIAT_CURRENCY_MISSING: {
    kind: "needs_review",
    description: "Fiat payment without its currency.",
  },
  TAX_CURRENCY_UNSUPPORTED: {
    kind: "needs_review",
    description: "The rule pack's tax currency is 'other'.",
  },
  RATE_INVALID: {
    kind: "needs_review",
    description: "The rule pack's rate is not a rate between 0 and 1.",
  },
  FX_INCOME_TAX_METHOD_NOT_SUPPORTED: {
    kind: "needs_review",
    description:
      "The seller chose the income-tax exchange-rate method; the rule pack has no field for it yet.",
  },
  FX_INVOICE_BEFORE_TAX_POINT_RULE_MISSING: {
    kind: "needs_review",
    description:
      "Invoice issued before the tax point, and the rule pack does not say which day anchors the rate (fx.invoice.date_anchor missing, needs_review or other).",
  },
  FX_ECB_ELECTION_NOT_ALLOWED: {
    kind: "needs_review",
    description: "The seller elected ECB rates but the rule pack does not allow it.",
  },
  FX_ECB_ELECTION_NOT_IN_FORCE: {
    kind: "needs_review",
    description: "The ECB election starts after the tax point.",
  },
  FX_SOURCE_NOT_SUPPORTED: {
    kind: "needs_review",
    description: "The rule pack's exchange-rate source is not ECB or NBP.",
  },
  FX_DATE_RULE_NOT_SUPPORTED: {
    kind: "needs_review",
    description: "The rule pack's exchange-rate date rule is not one the engine applies.",
  },
  FX_PAIR_MISSING: {
    kind: "needs_review",
    description: "Exchange rates were given, but not for this currency pair.",
  },
  FX_SOURCE_MISMATCH: {
    kind: "needs_review",
    description: "The exchange rate is not from the source the rules require.",
  },
  FX_DATE_MISMATCH: {
    kind: "needs_review",
    description: "The exchange rate is not for the day the rules require.",
  },

  PLATFORM_DEEMED_SUPPLIER_NOT_PROVIDED: {
    kind: "needs_review",
    description:
      "The platform would be the deemed supplier, but the rule pack does not say platforms are deemed suppliers of these services.",
    rule_id: P.PLATFORM_COMMISSIONAIRE.rule_id,
  },
  PLATFORM_OBLIGATIONS_MISSING: {
    kind: "needs_review",
    description: "Platform perspective without the platform's threshold snapshot.",
  },
  PLATFORM_VAT_ID_MISSING: {
    kind: "needs_review",
    description: "Supplier-to-platform leg, but the platform has no VAT number.",
  },
  PLATFORM_VAT_ID_NOT_CHECKED: {
    kind: "needs_review",
    description: "Supplier-to-platform leg, but no check result for the platform's VAT number.",
  },

  // ----- pending_validation -----
  VAT_ID_VALIDATION_PENDING: {
    kind: "pending_validation",
    description: "VAT number not checked yet; the rule pack says to hold until it is.",
  },

  // ----- unsupported -----
  SUPPLY_TYPE_NOT_SUPPORTED: {
    kind: "unsupported",
    description: "Supply type outside the MVP scope (electronically supplied services only).",
  },
  NOT_ESS: {
    kind: "unsupported",
    description: "The supply is not an electronically supplied service.",
    rule_id: P.ESS_DEFINITION.rule_id,
  },
  NOT_ELECTRONIC_SERVICE: {
    kind: "unsupported",
    description:
      "The rule pack does not treat API, data or AI services as electronically supplied.",
    rule_id: P.ESS_DEFINITION.rule_id,
  },
  CUSTOMER_OUTSIDE_EU_NOT_SUPPORTED: {
    kind: "unsupported",
    description: "Customer outside the EU: not supported.",
  },
  MULTIPLE_ESTABLISHMENTS_NOT_SUPPORTED: {
    kind: "unsupported",
    description: "Supplier with more than one establishment: not supported.",
  },
  PLACE_OUTSIDE_EU_NOT_SUPPORTED: {
    kind: "unsupported",
    description: "The rule pack places the supply outside the EU: not supported.",
  },
  NO_RULE_PACK: {
    kind: "unsupported",
    description: "No rule pack in force for a country the decision needs.",
    parameter: "jurisdiction",
  },
} as const satisfies Record<string, CodeInfo>;

export type CodeName = keyof typeof CODES;

/** `CODE` or `CODE:<detail>` for parameterised codes. */
export const code = (name: CodeName, detail?: string): string =>
  detail === undefined ? name : `${name}:${detail}`;

/** The catalogue entry of an emitted code (with or without its suffix). */
export function codeInfo(emitted: string): CodeInfo | undefined {
  const name = emitted.split(":")[0] ?? "";
  return Object.hasOwn(CODES, name) ? CODES[name as CodeName] : undefined;
}
