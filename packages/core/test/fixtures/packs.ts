/**
 * FAKE DATA FOR TESTING THE PROCEDURE ONLY — NOT LAW.
 * Dữ liệu giả để test thủ tục, không phải luật. Every value below is invented; real values
 * come from compiled RulePacks in knowledge/packs.
 */
import { MAPPING, type RulePack, rulePackSchema } from "@levyrail/knowledge";

const HASH = "0".repeat(64);

const DEFAULTS: Record<string, unknown> = {
  "tax.tax_type": "vat",
  "tax.currency": "EUR",
  "tax.standard_rate": "0.20",
  "tax.electronic_services_rate": "0.20",
  "tax.digital_reduced_rate": "0.05",
  "tax.digital_reduced_rate_items": ["e_books", "audiobooks"],
  "tax.api_data_ai_services_are_electronic": true,
  "tax.continuous_supply_tax_point": "other",
  "place_of_supply.b2b": "customer_location",
  "place_of_supply.b2c": "customer_location",
  "b2b.reverse_charge": true,
  "b2b.business_proof": ["validated_vat_id"],
  "b2b.validation_service": "VIES",
  "b2b.no_vat_id_means_b2c": true,
  "b2b.on_validation_unavailable": "hold_pending",
  "evidence.min_items": 2,
  "evidence.accepted": [
    "ip_country",
    "billing_country",
    "bank_country",
    "card_issuer_country",
    "sim_country",
  ],
  "evidence.reduced_threshold_eur": "100000",
  "evidence.reduced_min_items": 1,
  "evidence.on_conflict": "use_majority",
  "evidence.rebuttal_min_items": 3,
  "thresholds.small_seller_eur": "10000",
  "thresholds.small_seller_local": "10000",
  "thresholds.small_seller_scope": "eu_supplier_single_member_state",
  "thresholds.nonresident_registration_local": "0",
  "registration.register_before_first_supply": true,
  "registration.simplified_schemes": ["oss_union"],
  "registration.platform_deemed_supplier_services": true,
  "registration.platform_deemed_supplier_goods": false,
  "registration.payment_processor_deemed_supplier": false,
  "invoicing.b2b_required": true,
  "invoicing.b2c": "not_required",
  "invoicing.einvoicing_mandatory": false,
  "invoicing.einvoicing_system": "none",
  "invoicing.einvoicing_mandatory_from": "2027-01-01",
  "invoicing.einvoicing_applies_to_nonresidents": false,
  "invoicing.summary_invoice_allowed": true,
  "invoicing.summary_invoice_max_period": "month",
  "invoicing.deadline_rule": "end_of_following_month",
  "invoicing.deadline_day": 15,
  "invoicing.reverse_charge_mention": "Reverse charge",
  "invoicing.tax_in_local_currency": true,
  "fx.invoice.source": "ECB",
  "fx.invoice.date_rule": "previous_business_day",
  "fx.invoice.ecb_alternative_allowed": false,
  "fx.return.source": "ECB",
  "fx.return.date_rule": "previous_business_day",
  "fx.oss_return.source": "ECB",
  "fx.oss_return.date_rule": "last_day_of_period",
  "fx.oss_return.currency": "EUR",
  "rounding.invoice.scope": "total",
  "rounding.invoice.mode": "half_up",
  "rounding.invoice.scale": 2,
  "rounding.return.scope": "total",
  "rounding.return.mode": "half_up",
  "rounding.return.scale": 2,
  "returns.period": "month",
  "returns.deadline_day": 25,
  "returns.oss_period": "quarter",
  "returns.recapitulative_statement_for_b2b_services": true,
  "returns.formats": ["xml"],
  "crypto.consideration_treatment": "like_money",
  "crypto.valuation_rule": "rate_at_tax_point",
};

/** Marks a value as needs_review in `fixturePack` overrides. */
export const NEEDS_REVIEW = Symbol("needs_review");

export interface PackOptions {
  status?: "draft" | "active";
  valid_from?: string;
  valid_to?: string | null;
}

/** A schema-valid pack for `jur` with fake values; `overrides` maps path -> value or NEEDS_REVIEW. */
export function fixturePack(
  jur: string,
  overrides: Record<string, unknown> = {},
  options: PackOptions = {},
): RulePack {
  const pack: Record<string, unknown> = {
    meta: {
      jurisdiction: jur,
      version: `${jur.toLowerCase()}-fixture-1`,
      status: options.status ?? "active",
      valid_from: options.valid_from ?? "2026-01-01",
      valid_to: options.valid_to ?? null,
      source_profile_version: "fixture",
      profile_hash: HASH,
      compiler_version: "fixture",
    },
  };
  const needsReview: string[] = [];
  for (const [path, question, field] of MAPPING) {
    const rule_id = `${jur}-${question}-${field}`;
    const wanted = Object.hasOwn(overrides, path) ? overrides[path] : DEFAULTS[path];
    const value =
      wanted === NEEDS_REVIEW
        ? {
            status: "needs_review",
            value: null,
            rule_id,
            question,
            citations: [],
            reason: "fixture",
          }
        : {
            status: "ok",
            value: wanted,
            rule_id,
            question,
            citations: [
              {
                source: `${jur.toLowerCase()}-fixture-law`,
                snapshot: HASH,
                location: `${question} fixture`,
              },
            ],
          };
    if (wanted === NEEDS_REVIEW) needsReview.push(path);
    const parts = path.split(".");
    let node = pack;
    for (const part of parts.slice(0, -1)) {
      node[part] ??= {};
      node = node[part] as Record<string, unknown>;
    }
    node[parts[parts.length - 1] ?? ""] = value;
  }
  pack.needs_review = needsReview.sort();
  return rulePackSchema.parse(pack);
}

/** Packs for several countries with the same defaults. */
export const packsFor = (...jurs: string[]): Record<string, RulePack> =>
  Object.fromEntries(jurs.map((j) => [j, fixturePack(j)]));
