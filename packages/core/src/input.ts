import { z } from "zod";

/** Exact decimal written as a string; never a JS number (CLAUDE.md rule 1). */
const decimal = z.string().regex(/^-?\d+(?:\.\d+)?$/, "decimal string");
const positiveDecimal = z.string().regex(/^\d+(?:\.\d+)?$/, "non-negative decimal string");
/** Exact fraction "num/den" or a decimal string. */
const fraction = z.string().regex(/^(?:\d+\/[1-9]\d*|\d+(?:\.\d+)?)$/, "fraction or decimal");
const country = z.string().regex(/^[A-Z]{2}$/);
const currency = z.string().regex(/^[A-Z]{3}$/);
const instant = z.iso.datetime({ offset: true });
const day = z.iso.date();

export const SUPPLY_TYPES = [
  "api_call",
  "data_feed",
  "ai_service",
  "saas",
  "digital_content",
  "e_book",
  "e_newspaper",
  "e_periodical",
  "audiobook",
  "database_access",
] as const;

/** Evidence kinds of question Q09. */
export const EVIDENCE_KINDS = [
  "ip_country",
  "billing_country",
  "bank_country",
  "card_issuer_country",
  "sim_country",
  "fixed_line_location",
  "declared_country",
  "other",
] as const;

const establishment = z.strictObject({
  establishment_country: country,
  other_establishments: z.array(country),
  eu_b2c_destination_election: z.strictObject({ elected: z.boolean(), from: instant.nullable() }),
  vat_id: z.string().min(1).nullable(),
});

const vatIdCheck = z.strictObject({
  result: z.enum(["valid", "invalid", "unavailable", "not_checked"]),
  checked_at: instant.nullable(),
  consultation_ref: z.string().nullable(),
  service: z.string().nullable(),
});

export const viaPlatformSchema = z.strictObject({
  platform_party_id: z.string().min(1),
  /**
   * `vat_id_check` is not in the brief's field list: the supplier→platform leg needs the
   * platform's VAT number to have been checked, and the input had no place for that result.
   */
  platform: establishment.extend({ vat_id_check: vatIdCheck.optional() }),
  only_payment_processing: z.boolean(),
  authorises_charge: z.boolean(),
  authorises_delivery: z.boolean(),
  sets_general_terms: z.boolean(),
  provider_explicitly_indicated: z.strictObject({
    on_customer_documents: z.boolean(),
    in_contracts: z.boolean(),
  }),
});

const mandate = z.strictObject({
  status: z.enum(["active", "revoked", "expired", "suspended"]),
  valid_from: instant,
  valid_until: instant.nullable(),
  permitted_actions: z.array(z.string().min(1)),
  spend_limit: z
    .strictObject({ currency, amount: positiveDecimal, period: z.string().min(1) })
    .optional(),
  spent_in_period: z.strictObject({ currency, amount: positiveDecimal }).optional(),
});

export const factsSchema = z.strictObject({
  supply: z.strictObject({
    supply_type: z.string().nullable(),
    ess_classification: z.strictObject({
      value: z.enum(["ess", "not_ess", "unknown"]),
      basis: z.enum(["seller_declared", "classified"]),
      evidence_ref: z.string().nullable(),
    }),
    tax_point: instant,
    price_includes_tax: z.boolean(),
    action: z.string().min(1),
    via_platform: viaPlatformSchema.nullable(),
  }),
  supplier: establishment.extend({ party_id: z.string().min(1) }),
  customer: z.strictObject({
    party_id: z.string().min(1),
    declared_kind: z.enum(["business", "consumer", "unknown"]),
    vat_id: z
      .strictObject({
        jurisdiction: country,
        value: z.string().min(1),
        check: vatIdCheck,
      })
      .nullable(),
    binding: z.strictObject({
      method: z.enum(["tax_profile", "customer_account", "none"]),
      tax_profile: z
        .strictObject({
          profile_id: z.string().min(1),
          vat_id: z.string().min(1),
          status: z.enum(["active", "revoked"]),
        })
        .optional(),
      mandate: mandate.optional(),
      agent_id: z.string().min(1).optional(),
    }),
    location_evidence: z.array(
      z.strictObject({ kind: z.enum(EVIDENCE_KINDS), country, source: z.string().min(1) }),
    ),
    /** Recorded only: never makes a customer a business. */
    wallet_proofs: z.array(z.unknown()),
    /** Recorded only: never makes a customer a business. */
    agent_evidence: z.array(z.unknown()),
  }),
  consideration: z.strictObject({
    amount_atomic: z.bigint().nonnegative(),
    asset_id: z.string().min(1),
    decimals: z.int().min(0).max(36),
    is_fiat: z.boolean(),
    fiat_currency: currency.nullable(),
  }),
  valuation: z
    .strictObject({
      asset_id: z.string().min(1),
      fiat: currency,
      rate: fraction,
      source: z.string().min(1),
      as_of: instant,
      peg: z.strictObject({ currency, parity: fraction }).optional(),
    })
    .nullable(),
  fx_policy: z.strictObject({
    method: z.enum(["default", "ecb_elected", "income_tax_method"]),
    elected_from: instant.nullable(),
  }),
  fx: z
    .array(
      z.strictObject({
        from: currency,
        to: currency,
        rate: fraction,
        source: z.string().min(1),
        rate_date: day,
        selection: z.literal("last_published_before_anchor"),
        anchor_date: day,
      }),
    )
    .optional(),
  invoice_date: day.optional(),
});

const obligationSnapshot = z.strictObject({
  eu_b2c_threshold: z.enum(["below", "exceeded", "unknown"]),
  reduced_evidence_threshold: z.enum(["below", "exceeded", "unknown"]),
  snapshot_id: z.string().min(1),
});

export const idsSchema = z.strictObject({
  determination_id: z.string().min(1),
  quote_id: z.string().min(1).nullable(),
  facts_snapshot_hash: z.string().min(1),
  payment_ref: z.string().min(1).nullable(),
  supply_id: z.string().min(1).nullable(),
});

/**
 * Everything the engine reads. The packs are not validated here (they were validated when
 * compiled); the engine checks each value it uses.
 */
export const engineInputSchema = z.strictObject({
  basis: z.enum(["quote", "final"]),
  perspective: z.enum(["supplier", "platform"]).default("supplier"),
  facts: factsSchema,
  obligations: z.strictObject({
    supplier: obligationSnapshot,
    platform: obligationSnapshot.optional(),
  }),
  ids: idsSchema,
});

export type Facts = z.output<typeof factsSchema>;
export type ObligationSnapshot = z.output<typeof obligationSnapshot>;
export type EngineInput = z.output<typeof engineInputSchema>;
export type ViaPlatform = z.output<typeof viaPlatformSchema>;
export type Mandate = z.output<typeof mandate>;
export { decimal };
