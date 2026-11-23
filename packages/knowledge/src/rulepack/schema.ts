import { z } from "zod";

export const COMPILER_VERSION = "rulepack-compiler-v1";

/** Schema 2 adds `meta.schema_version`, `meta.review` and the fx fields of extract-v3. */
export const RULEPACK_SCHEMA_VERSION = 2;

/** How the profile behind a pack was checked (CLAUDE.md: accuracy needs a named reviewer). */
export const reviewSchema = z.strictObject({
  method: z.enum([
    "two_extractions",
    "two_extractions_adjudicated",
    "tax_adviser",
    "two_extractions_adjudicated_tax_adviser",
  ]),
  /** Null until a qualified person signs; never a machine. */
  reviewed_by: z.string().min(1).nullable(),
  reviewed_at: z.iso.date().nullable(),
  note: z.string().min(1).optional(),
});

export type Review = z.output<typeof reviewSchema>;

const citationRef = z.strictObject({
  source: z.string().min(1),
  snapshot: z.string().regex(/^[0-9a-f]{64}$/),
  location: z.string().min(1),
});

/**
 * One compiled value with its provenance (CLAUDE.md rule 3). `ok` values always carry at least
 * one citation; `needs_review` values carry the reason and never a default.
 */
export const ruleValueSchema = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("ok"),
    value: z.unknown(),
    rule_id: z.string().regex(/^[A-Z]{2}(-[A-Z0-9]+)*-Q\d{2}-[a-z0-9_]+$/),
    question: z.string().regex(/^Q\d{2}$/),
    citations: z.array(citationRef).min(1),
  }),
  z.strictObject({
    status: z.literal("needs_review"),
    value: z.null(),
    rule_id: z.string().regex(/^[A-Z]{2}(-[A-Z0-9]+)*-Q\d{2}-[a-z0-9_]+$/),
    question: z.string().regex(/^Q\d{2}$/),
    citations: z.array(citationRef),
    reason: z.string().min(1),
  }),
]);

export type RuleValue = z.output<typeof ruleValueSchema>;

const rv = ruleValueSchema;
const section = <T extends z.ZodRawShape>(shape: T) => z.strictObject(shape);

export const rulePackSchema = z.strictObject({
  meta: z.strictObject({
    jurisdiction: z.string().regex(/^[A-Z]{2}(-[A-Z0-9]+)*$/),
    version: z.string().min(1),
    status: z.enum(["draft", "active"]),
    valid_from: z.iso.date(),
    valid_to: z.iso.date().nullable(),
    source_profile_version: z.string().min(1),
    profile_hash: z.string().regex(/^[0-9a-f]{64}$/),
    compiler_version: z.string().min(1),
    /** Missing = schema 1 (before 2026-11-19). */
    schema_version: z.literal(RULEPACK_SCHEMA_VERSION).optional(),
    review: reviewSchema.optional(),
  }),
  tax: section({
    tax_type: rv,
    currency: rv,
    standard_rate: rv,
    electronic_services_rate: rv,
    digital_reduced_rate: rv,
    digital_reduced_rate_items: rv,
    api_data_ai_services_are_electronic: rv,
    continuous_supply_tax_point: rv,
  }),
  place_of_supply: section({ b2b: rv, b2c: rv }),
  b2b: section({
    reverse_charge: rv,
    business_proof: rv,
    validation_service: rv,
    no_vat_id_means_b2c: rv,
    on_validation_unavailable: rv,
  }),
  evidence: section({
    min_items: rv,
    accepted: rv,
    reduced_threshold_eur: rv,
    reduced_min_items: rv,
    on_conflict: rv,
    rebuttal_min_items: rv,
  }),
  thresholds: section({
    small_seller_eur: rv,
    small_seller_local: rv,
    small_seller_scope: rv,
    nonresident_registration_local: rv,
  }),
  registration: section({
    register_before_first_supply: rv,
    simplified_schemes: rv,
    platform_deemed_supplier_services: rv,
    platform_deemed_supplier_goods: rv,
    payment_processor_deemed_supplier: rv,
  }),
  invoicing: section({
    b2b_required: rv,
    b2c: rv,
    einvoicing_mandatory: rv,
    einvoicing_system: rv,
    einvoicing_mandatory_from: rv,
    einvoicing_applies_to_nonresidents: rv,
    summary_invoice_allowed: rv,
    summary_invoice_max_period: rv,
    deadline_rule: rv,
    deadline_day: rv,
    reverse_charge_mention: rv,
    tax_in_local_currency: rv,
  }),
  fx: section({
    invoice: section({
      source: rv,
      date_rule: rv,
      ecb_alternative_allowed: rv,
      // Schema 2 (extract-v3). Absent in schema-1 packs: the engine treats them as needs_review.
      date_anchor: rv.optional(),
      income_tax_method_allowed: rv.optional(),
      election_min_months: rv.optional(),
    }),
    return: section({ source: rv, date_rule: rv }),
    oss_return: section({ source: rv, date_rule: rv, currency: rv }),
  }),
  rounding: section({
    invoice: section({ scope: rv, mode: rv, scale: rv }),
    return: section({ scope: rv, mode: rv, scale: rv }),
  }),
  returns: section({
    period: rv,
    deadline_day: rv,
    oss_period: rv,
    recapitulative_statement_for_b2b_services: rv,
    formats: rv,
  }),
  crypto: section({ consideration_treatment: rv, valuation_rule: rv }),
  /** Paths of every needs_review value, sorted: what a reviewer must look at. */
  needs_review: z.array(z.string()),
});

export type RulePack = z.output<typeof rulePackSchema>;

/** The file on disk: the pack plus the sha256 of its canonical JSON. */
export const rulePackFileSchema = rulePackSchema.extend({
  content_hash: z.string().regex(/^[0-9a-f]{64}$/),
});

export type RulePackFile = z.output<typeof rulePackFileSchema>;

/**
 * Where each RulePack value comes from: [section path, question, field].
 * Reviewers read this table to see what the tax engine will get from which question.
 */
export const MAPPING: readonly (readonly [string, string, string])[] = [
  ["tax.tax_type", "Q01", "tax_type"],
  ["tax.currency", "Q05", "tax_currency"],
  ["tax.standard_rate", "Q02", "standard_rate"],
  ["tax.electronic_services_rate", "Q03", "electronic_services_rate"],
  ["tax.digital_reduced_rate", "Q04", "digital_reduced_rate"],
  ["tax.digital_reduced_rate_items", "Q04", "digital_reduced_rate_items"],
  ["tax.api_data_ai_services_are_electronic", "Q08", "api_data_ai_services_are_electronic"],
  ["tax.continuous_supply_tax_point", "Q26", "continuous_supply_tax_point"],
  ["place_of_supply.b2b", "Q06", "b2b_place"],
  ["place_of_supply.b2c", "Q07", "b2c_place"],
  ["b2b.reverse_charge", "Q12", "reverse_charge"],
  ["b2b.business_proof", "Q13", "business_proof"],
  ["b2b.validation_service", "Q13", "validation_service"],
  ["b2b.no_vat_id_means_b2c", "Q13", "no_vat_id_means_b2c"],
  ["b2b.on_validation_unavailable", "Q14", "on_validation_unavailable"],
  ["evidence.min_items", "Q09", "min_evidence_items"],
  ["evidence.accepted", "Q09", "accepted_evidence"],
  ["evidence.reduced_threshold_eur", "Q09", "reduced_evidence_threshold_eur"],
  ["evidence.reduced_min_items", "Q09", "reduced_min_evidence_items"],
  ["evidence.on_conflict", "Q10", "on_conflicting_evidence"],
  ["evidence.rebuttal_min_items", "Q10", "rebuttal_min_evidence_items"],
  ["thresholds.small_seller_eur", "Q11", "small_seller_threshold_eur"],
  ["thresholds.small_seller_local", "Q11", "small_seller_threshold_local"],
  ["thresholds.small_seller_scope", "Q11", "small_seller_scope"],
  ["thresholds.nonresident_registration_local", "Q15", "nonresident_registration_threshold_local"],
  ["registration.register_before_first_supply", "Q15", "register_before_first_supply"],
  ["registration.simplified_schemes", "Q16", "simplified_schemes"],
  ["registration.platform_deemed_supplier_services", "Q18", "platform_deemed_supplier_services"],
  ["registration.platform_deemed_supplier_goods", "Q18", "platform_deemed_supplier_goods"],
  ["registration.payment_processor_deemed_supplier", "Q19", "payment_processor_deemed_supplier"],
  ["invoicing.b2b_required", "Q20", "b2b_invoice_required"],
  ["invoicing.b2c", "Q20", "b2c_invoice"],
  ["invoicing.einvoicing_mandatory", "Q21", "einvoicing_mandatory"],
  ["invoicing.einvoicing_system", "Q21", "einvoicing_system"],
  ["invoicing.einvoicing_mandatory_from", "Q21", "einvoicing_mandatory_from"],
  ["invoicing.einvoicing_applies_to_nonresidents", "Q21", "einvoicing_applies_to_nonresidents"],
  ["invoicing.summary_invoice_allowed", "Q22", "summary_invoice_allowed"],
  ["invoicing.summary_invoice_max_period", "Q22", "summary_invoice_max_period"],
  ["invoicing.deadline_rule", "Q23", "invoice_deadline_rule"],
  ["invoicing.deadline_day", "Q23", "invoice_deadline_day"],
  ["invoicing.reverse_charge_mention", "Q24", "reverse_charge_mention"],
  ["invoicing.tax_in_local_currency", "Q25", "tax_in_local_currency_required"],
  ["fx.invoice.source", "Q27", "fx_source"],
  ["fx.invoice.date_rule", "Q27", "fx_date_rule"],
  ["fx.invoice.date_anchor", "Q27", "fx_date_anchor"],
  ["fx.invoice.income_tax_method_allowed", "Q27", "income_tax_method_allowed"],
  ["fx.invoice.election_min_months", "Q27", "election_min_months"],
  ["fx.invoice.ecb_alternative_allowed", "Q27", "fx_ecb_alternative_allowed"],
  ["fx.return.source", "Q28", "fx_source"],
  ["fx.return.date_rule", "Q28", "fx_date_rule"],
  ["fx.oss_return.source", "Q28", "oss_fx_source"],
  ["fx.oss_return.date_rule", "Q28", "oss_fx_date_rule"],
  ["fx.oss_return.currency", "Q05", "oss_return_currency"],
  ["rounding.invoice.scope", "Q29", "rounding_scope"],
  ["rounding.invoice.mode", "Q29", "rounding_mode"],
  ["rounding.invoice.scale", "Q29", "rounding_scale"],
  ["rounding.return.scope", "Q30", "rounding_scope"],
  ["rounding.return.mode", "Q30", "rounding_mode"],
  ["rounding.return.scale", "Q30", "rounding_scale"],
  ["returns.period", "Q31", "return_period"],
  ["returns.deadline_day", "Q31", "return_deadline_day"],
  ["returns.oss_period", "Q31", "oss_return_period"],
  [
    "returns.recapitulative_statement_for_b2b_services",
    "Q32",
    "recapitulative_statement_for_b2b_services",
  ],
  ["returns.formats", "Q33", "return_formats"],
  ["crypto.consideration_treatment", "Q36", "crypto_consideration_treatment"],
  ["crypto.valuation_rule", "Q37", "crypto_valuation_rule"],
];
