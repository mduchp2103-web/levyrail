import {
  type AnyPgColumn,
  boolean,
  date,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  unique,
  uuid,
  check,
  customType,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import {
  bigNumeric,
  createdAt,
  hexSha256Check,
  integerCheck,
  pk,
  rationalChecks,
  recordedAt,
  tstz,
} from "./columns.js";

// ---------- Enums ----------
export const orgKind = pgEnum("org_kind", ["platform", "seller"]);
export const registrationScheme = pgEnum("registration_scheme", [
  "domestic",
  "oss_union",
  "oss_non_union",
  "ioss",
  "foreign_simplified",
  "other",
]);
export const jurisdictionLevel = pgEnum("jurisdiction_level", [
  "country",
  "subdivision",
  "county",
  "city",
  "special",
]);
export const taxType = pgEnum("tax_type", ["vat", "gst", "consumption_tax", "sales_tax"]);
export const partyKind = pgEnum("party_kind", ["business", "consumer", "unknown"]);
export const validationStatus = pgEnum("validation_status", [
  "unverified",
  "valid",
  "invalid",
  "pending",
]);
export const identifierKind = pgEnum("identifier_kind", ["wallet", "agent", "rail_account"]);
export const agentSource = pgEnum("agent_source", [
  "ap2",
  "visa_tap",
  "mastercard_agent_pay",
  "mpp",
  "other",
]);
export const rail = pgEnum("rail", [
  "x402",
  "mpp",
  "stripe",
  "ap2",
  "card",
  "lightning",
  "generic",
]);
export const transactionKind = pgEnum("transaction_kind", ["sale", "refund", "chargeback"]);
export const observationSource = pgEnum("observation_source", [
  "middleware",
  "psp",
  "chain",
  "generic",
]);
export const evidenceKind = pgEnum("evidence_kind", [
  "ip_country",
  "declared_country",
  "billing_country",
  "card_issuer_country",
  "bank_country",
  "wallet_profile",
  "mandate",
]);
export const rulePackStatus = pgEnum("rule_pack_status", ["draft", "active", "retired"]);
export const taxRegime = pgEnum("tax_regime", [
  "reverse_charge",
  "oss",
  "domestic",
  "out_of_scope",
  "zero_rated",
  "exempt",
  "foreign_registration",
]);
export const determinationStatus = pgEnum("determination_status", [
  "final",
  "needs_review",
  "pending_validation",
]);

// ---------- Customers and tax registrations ----------
export const organizations = pgTable("organizations", {
  id: pk(),
  kind: orgKind("kind").notNull(),
  parentOrgId: uuid("parent_org_id").references((): AnyPgColumn => organizations.id),
  name: text("name").notNull(),
  createdAt: createdAt(),
});

export const jurisdictions = pgTable("jurisdictions", {
  code: text("code").primaryKey(),
  parentCode: text("parent_code").references((): AnyPgColumn => jurisdictions.code),
  level: jurisdictionLevel("level").notNull(),
  taxType: taxType("tax_type").notNull(),
  currency: text("currency").notNull(),
  name: text("name").notNull(),
  isEu: boolean("is_eu").notNull().default(false),
});

export const taxRegistrations = pgTable(
  "tax_registrations",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    jurisdictionCode: text("jurisdiction_code")
      .notNull()
      .references(() => jurisdictions.code),
    taxId: text("tax_id").notNull(),
    scheme: registrationScheme("scheme").notNull(),
    validFrom: tstz("valid_from").notNull(),
    validTo: tstz("valid_to"),
    recordedAt: recordedAt(),
  },
  (t) => [
    index("tax_registrations_org_idx").on(t.orgId),
    check(
      "tax_registrations_valid_range",
      sql`${t.validTo} IS NULL OR ${t.validTo} > ${t.validFrom}`,
    ),
  ],
);

// ---------- Parties, identities, agents ----------
export const parties = pgTable(
  "parties",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    kind: partyKind("kind").notNull(),
    countryCode: text("country_code"),
    displayName: text("display_name"),
    createdAt: createdAt(),
  },
  (t) => [index("parties_org_idx").on(t.orgId)],
);

export const partyTaxIds = pgTable(
  "party_tax_ids",
  {
    id: pk(),
    partyId: uuid("party_id")
      .notNull()
      .references(() => parties.id),
    jurisdictionCode: text("jurisdiction_code").notNull(),
    taxId: text("tax_id").notNull(),
    validationStatus: validationStatus("validation_status").notNull().default("unverified"),
    validationSource: text("validation_source"),
    consultationRef: text("consultation_ref"),
    validatedAt: tstz("validated_at"),
    validFrom: tstz("valid_from"),
    validTo: tstz("valid_to"),
    recordedAt: recordedAt(),
  },
  (t) => [index("party_tax_ids_party_idx").on(t.partyId)],
);

/**
 * One row per consultation of an external tax-id service (VIES). Append-only: a later
 * check is a new row. `party_tax_id_id` is the party_tax_ids row that was checked; the
 * status change that followed is a new party_tax_ids row, never an UPDATE.
 */
export const taxIdChecks = pgTable(
  "tax_id_checks",
  {
    id: pk(),
    partyTaxIdId: uuid("party_tax_id_id")
      .notNull()
      .references(() => partyTaxIds.id),
    checkedAt: tstz("checked_at").notNull(),
    service: text("service").notNull(),
    result: text("result").notNull(),
    consultationRef: text("consultation_ref"),
    /** The seller's VAT id used as the requester; the consultation number is tied to it. */
    requesterTaxId: text("requester_tax_id").notNull(),
    traderName: text("trader_name"),
    traderAddress: text("trader_address"),
    /** The service's answer, reduced to the fields that matter as evidence. */
    rawResponse: jsonb("raw_response").notNull(),
    recordedAt: recordedAt(),
  },
  (t) => [
    index("tax_id_checks_party_tax_id_idx").on(t.partyTaxIdId, t.checkedAt),
    check("tax_id_checks_service_known", sql`${t.service} IN ('vies')`),
    check("tax_id_checks_result_known", sql`${t.result} IN ('valid', 'invalid', 'unavailable')`),
  ],
);

export const identifiers = pgTable(
  "identifiers",
  {
    id: pk(),
    /** Equals parties.org_id (trigger): the same wallet may belong to buyers of several orgs. */
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    partyId: uuid("party_id")
      .notNull()
      .references(() => parties.id),
    kind: identifierKind("kind").notNull(),
    namespace: text("namespace").notNull(),
    value: text("value").notNull(),
    proofKind: text("proof_kind").notNull().default("none"),
    proofRef: text("proof_ref"),
    verifiedAt: tstz("verified_at"),
  },
  (t) => [
    unique("identifiers_org_id_kind_namespace_value_key").on(t.orgId, t.kind, t.namespace, t.value),
    // A wallet is a CAIP-10 account: namespace = CAIP-2 chain, value = canonical address
    // (EVM lower case, Solana base58 as is). See docs/decisions/2026-11-18-dinh-danh-va-supply.md.
    check(
      "identifiers_wallet_caip10",
      sql`${t.kind} <> 'wallet' OR (${t.namespace} ~ '^eip155:(0|[1-9][0-9]{0,31})$' AND ${t.value} ~ '^0x[0-9a-f]{40}$') OR (${t.namespace} ~ '^solana:[1-9A-HJ-NP-Za-km-z]{32}$' AND ${t.value} ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$')`,
    ),
    index("identifiers_party_idx").on(t.partyId),
  ],
);

export const agents = pgTable(
  "agents",
  {
    id: pk(),
    ownerPartyId: uuid("owner_party_id")
      .notNull()
      .references(() => parties.id),
    externalRef: text("external_ref"),
    source: agentSource("source").notNull(),
    mandate: jsonb("mandate"),
    createdAt: createdAt(),
  },
  (t) => [index("agents_owner_party_idx").on(t.ownerPartyId)],
);

// ---------- Transactions (raw_events, observations, evidence are append-only) ----------
export const rawEvents = pgTable(
  "raw_events",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    rail: rail("rail").notNull(),
    sourceRef: text("source_ref").notNull(),
    payload: jsonb("payload").notNull(),
    payloadHash: text("payload_hash").notNull(),
    receivedAt: tstz("received_at").notNull().defaultNow(),
  },
  (t) => [
    unique("raw_events_rail_source_ref_payload_hash_key").on(t.rail, t.sourceRef, t.payloadHash),
    index("raw_events_org_idx").on(t.orgId),
    hexSha256Check("raw_events", t.payloadHash, "payload_hash"),
  ],
);

export const transactions = pgTable(
  "transactions",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    rail: rail("rail").notNull(),
    externalRef: text("external_ref").notNull(),
    occurredAt: tstz("occurred_at").notNull(),
    amountMinor: bigNumeric("amount_minor").notNull(),
    /** Canonical CAIP-19 id (@levyrail/assets); never a symbol. */
    assetId: text("asset_id").notNull(),
    /** Asset registry version the decimals were taken from. */
    assetRegistryVersion: text("asset_registry_version").notNull(),
    assetDecimals: integer("asset_decimals").notNull(),
    kind: transactionKind("kind").notNull(),
    supplyType: text("supply_type"),
    buyerPartyId: uuid("buyer_party_id").references(() => parties.id),
    agentId: uuid("agent_id").references(() => agents.id),
    createdAt: createdAt(),
  },
  (t) => [
    unique("transactions_org_id_rail_external_ref_key").on(t.orgId, t.rail, t.externalRef),
    integerCheck("transactions", t.amountMinor, "amount_minor"),
    check("transactions_asset_decimals_range", sql`${t.assetDecimals} BETWEEN 0 AND 36`),
    check(
      "transactions_asset_id_caip19",
      sql`${t.assetId} ~ '^[-a-z0-9]{3,8}:[-_a-zA-Z0-9]{1,32}/[-a-z0-9]{3,8}:[-.%a-zA-Z0-9]{1,128}$'`,
    ),
  ],
);

export const observations = pgTable(
  "observations",
  {
    id: pk(),
    transactionId: uuid("transaction_id")
      .notNull()
      .references(() => transactions.id),
    rawEventId: uuid("raw_event_id")
      .notNull()
      .unique()
      .references(() => rawEvents.id),
    source: observationSource("source").notNull(),
    correlationKeys: jsonb("correlation_keys").notNull().default({}),
    observedAt: tstz("observed_at").notNull(),
  },
  (t) => [index("observations_transaction_idx").on(t.transactionId)],
);

export const evidence = pgTable(
  "evidence",
  {
    id: pk(),
    transactionId: uuid("transaction_id")
      .notNull()
      .references(() => transactions.id),
    kind: evidenceKind("kind").notNull(),
    value: text("value").notNull(),
    source: text("source").notNull(),
    capturedAt: tstz("captured_at").notNull(),
  },
  (t) => [index("evidence_transaction_idx").on(t.transactionId)],
);

// ---------- FX, rules, tax results ----------
export const fxRates = pgTable(
  "fx_rates",
  {
    id: pk(),
    source: text("source").notNull(),
    base: text("base").notNull(),
    quote: text("quote").notNull(),
    rateDate: date("rate_date", { mode: "string" }).notNull(),
    rateNum: bigNumeric("rate_num").notNull(),
    rateDen: bigNumeric("rate_den").notNull(),
    /** The source's own identifier for the publication, e.g. NBP table "213/A/NBP/2026". */
    sourceRef: text("source_ref"),
    publishedAt: tstz("published_at"),
    recordedAt: recordedAt(),
  },
  (t) => [
    unique("fx_rates_source_base_quote_rate_date_key").on(t.source, t.base, t.quote, t.rateDate),
    ...rationalChecks("fx_rates", "rate", t.rateNum, t.rateDen),
  ],
);

export const rulePacks = pgTable(
  "rule_packs",
  {
    id: pk(),
    jurisdictionCode: text("jurisdiction_code")
      .notNull()
      .references(() => jurisdictions.code),
    version: text("version").notNull(),
    status: rulePackStatus("status").notNull().default("draft"),
    validFrom: tstz("valid_from").notNull(),
    validTo: tstz("valid_to"),
    content: jsonb("content").notNull(),
    contentHash: text("content_hash").notNull(),
    recordedAt: recordedAt(),
  },
  (t) => [
    unique("rule_packs_jurisdiction_code_version_key").on(t.jurisdictionCode, t.version),
    hexSha256Check("rule_packs", t.contentHash, "content_hash"),
    check("rule_packs_valid_range", sql`${t.validTo} IS NULL OR ${t.validTo} > ${t.validFrom}`),
  ],
);

/**
 * A tax determination (V2.1). `basis = quote`: computed before payment for a quote;
 * `basis = final`: computed from the real supply and tax point. A correction is a new row with
 * `supersedes_id`. Amounts are exact rationals and present exactly when status is `calculated`.
 * Defined after the quote and supply tables it references (see below).
 */
// ---------- Ledger (append-only, per-org sha256 hash chain) ----------
export const ledgerEntries = pgTable(
  "ledger_entries",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    seq: bigNumeric("seq").notNull(),
    transactionId: uuid("transaction_id").references(() => transactions.id),
    entryKind: text("entry_kind").notNull(),
    account: text("account").notNull(),
    amountNum: bigNumeric("amount_num").notNull(),
    amountDen: bigNumeric("amount_den").notNull(),
    currency: text("currency").notNull(),
    prevHash: text("prev_hash").notNull(),
    hash: text("hash").notNull(),
    recordedAt: recordedAt(),
  },
  (t) => [
    unique("ledger_entries_org_id_seq_key").on(t.orgId, t.seq),
    integerCheck("ledger_entries", t.seq, "seq"),
    check("ledger_entries_seq_positive", sql`${t.seq} >= 1`),
    ...rationalChecks("ledger_entries", "amount", t.amountNum, t.amountDen),
    hexSha256Check("ledger_entries", t.prevHash, "prev_hash"),
    hexSha256Check("ledger_entries", t.hash, "hash"),
  ],
);

// ---------- Supply / Allocation / Settlement / Payout (brief 11 PR C; all append-only) ----------
// Payment (`transactions`) ≠ supply ≠ settlement ≠ payout. Allocations tie payments to supplies.
// A correction is a new row that references the old one. See docs/decisions/2026-11-18-dinh-danh-va-supply.md.

const CAIP19 = "'^[-a-z0-9]{3,8}:[-_a-zA-Z0-9]{1,32}/[-a-z0-9]{3,8}:[-.%a-zA-Z0-9]{1,128}$'";
const CAIP2 = "'^[-a-z0-9]{3,8}:[-_a-zA-Z0-9]{1,32}$'";
const assetChecks = (table: string, id: AnyPgColumn, decimals: AnyPgColumn, prefix = "asset") => [
  check(`${table}_${prefix}_id_caip19`, sql`${id} ~ ${sql.raw(CAIP19)}`),
  check(`${table}_${prefix}_decimals_range`, sql`${decimals} BETWEEN 0 AND 36`),
];
const oneOf = (table: string, col: AnyPgColumn, name: string, values: readonly string[]) =>
  check(
    `${table}_${name}_known`,
    sql`${col} IN (${sql.raw(values.map((v) => `'${v}'`).join(", "))})`,
  );

export const SUPPLY_EVENT_KINDS = ["fulfilled", "cancelled", "adjusted"] as const;
export const ALLOCATION_KINDS = ["payment", "refund", "chargeback", "reversal"] as const;
export const SETTLEMENT_KINDS = ["confirmed", "reversed"] as const;
export const SETTLEMENT_FINALITY = ["reported", "pending", "confirmed", "finalized"] as const;
export const SETTLEMENT_SOURCES = ["facilitator", "chain", "psp"] as const;
export const PAYOUT_KINDS = ["initiated", "paid", "failed"] as const;

/** One supply: one paid API call, or the usage of a period. */
export const supplies = pgTable(
  "supplies",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    externalRef: text("external_ref").notNull(),
    suppliedAt: tstz("supplied_at").notNull(),
    periodStart: tstz("period_start"),
    periodEnd: tstz("period_end"),
    supplyType: text("supply_type").notNull(),
    description: text("description"),
    /** Information only; the price below is the total for the supply. */
    quantityNum: bigNumeric("quantity_num")
      .notNull()
      .default(sql`1`),
    quantityDen: bigNumeric("quantity_den")
      .notNull()
      .default(sql`1`),
    priceMinor: bigNumeric("price_minor").notNull(),
    priceAssetId: text("price_asset_id").notNull(),
    priceAssetDecimals: integer("price_asset_decimals").notNull(),
    priceIncludesTax: boolean("price_includes_tax").notNull(),
    buyerPartyId: uuid("buyer_party_id").references(() => parties.id),
    agentId: uuid("agent_id").references(() => agents.id),
    fulfillmentRef: text("fulfillment_ref"),
    source: text("source").notNull(),
    recordedAt: recordedAt(),
  },
  (t) => [
    unique("supplies_org_id_external_ref_key").on(t.orgId, t.externalRef),
    integerCheck("supplies", t.priceMinor, "price_minor"),
    check("supplies_price_minor_nonnegative", sql`${t.priceMinor} >= 0`),
    ...rationalChecks("supplies", "quantity", t.quantityNum, t.quantityDen),
    ...assetChecks("supplies", t.priceAssetId, t.priceAssetDecimals, "price_asset"),
    check(
      "supplies_period",
      sql`(${t.periodStart} IS NULL) = (${t.periodEnd} IS NULL) AND (${t.periodStart} IS NULL OR ${t.periodStart} <= ${t.periodEnd})`,
    ),
  ],
);

export const supplyEvents = pgTable(
  "supply_events",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    supplyId: uuid("supply_id")
      .notNull()
      .references(() => supplies.id),
    kind: text("kind").notNull(),
    occurredAt: tstz("occurred_at").notNull(),
    data: jsonb("data").notNull().default({}),
    reason: text("reason"),
    recordedAt: recordedAt(),
  },
  (t) => [
    unique("supply_events_supply_id_kind_occurred_at_key").on(t.supplyId, t.kind, t.occurredAt),
    oneOf("supply_events", t.kind, "kind", SUPPLY_EVENT_KINDS),
  ],
);

/** Ties a payment (transactions row) to a supply. Invariant kept by trigger: see migration. */
export const allocations = pgTable(
  "allocations",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    transactionId: uuid("transaction_id")
      .notNull()
      .references(() => transactions.id),
    supplyId: uuid("supply_id")
      .notNull()
      .references(() => supplies.id),
    amountMinor: bigNumeric("amount_minor").notNull(),
    assetId: text("asset_id").notNull(),
    assetDecimals: integer("asset_decimals").notNull(),
    kind: text("kind").notNull(),
    reversesAllocationId: uuid("reverses_allocation_id").references(
      (): AnyPgColumn => allocations.id,
    ),
    /** Supply price asset per 1 unit of the payment asset; only when the two differ. */
    fxRateNum: bigNumeric("fx_rate_num"),
    fxRateDen: bigNumeric("fx_rate_den"),
    fxSource: text("fx_source"),
    fxRef: text("fx_ref"),
    recordedAt: recordedAt(),
  },
  (t) => [
    integerCheck("allocations", t.amountMinor, "amount_minor"),
    check("allocations_amount_minor_positive", sql`${t.amountMinor} > 0`),
    ...assetChecks("allocations", t.assetId, t.assetDecimals),
    oneOf("allocations", t.kind, "kind", ALLOCATION_KINDS),
    check(
      "allocations_reversal_reference",
      sql`(${t.kind} = 'reversal') = (${t.reversesAllocationId} IS NOT NULL)`,
    ),
    check(
      "allocations_fx_all_or_none",
      sql`(${t.fxRateNum} IS NULL AND ${t.fxRateDen} IS NULL AND ${t.fxSource} IS NULL AND ${t.fxRef} IS NULL) OR (${t.fxRateNum} IS NOT NULL AND ${t.fxRateDen} IS NOT NULL AND ${t.fxSource} IS NOT NULL AND ${t.fxRef} IS NOT NULL AND ${t.fxRateNum} > 0 AND ${t.fxRateDen} > 0 AND ${t.fxRateNum} = trunc(${t.fxRateNum}) AND ${t.fxRateDen} = trunc(${t.fxRateDen}))`,
    ),
    // Natural keys: one allocation per (payment, supply, kind); one reversal per allocation.
    unique("allocations_transaction_supply_kind_key").on(t.transactionId, t.supplyId, t.kind),
    unique("allocations_reverses_allocation_id_key").on(t.reversesAllocationId),
    index("allocations_supply_idx").on(t.supplyId),
  ],
);

/** One recorded settlement state of a payment (one row per state, never updated). */
export const settlements = pgTable(
  "settlements",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    transactionId: uuid("transaction_id")
      .notNull()
      .references(() => transactions.id),
    rail: rail("rail").notNull(),
    network: text("network"),
    settlementRef: text("settlement_ref").notNull(),
    kind: text("kind").notNull(),
    reversesSettlementId: uuid("reverses_settlement_id").references(
      (): AnyPgColumn => settlements.id,
    ),
    grossMinor: bigNumeric("gross_minor").notNull(),
    feeMinor: bigNumeric("fee_minor").notNull(),
    netMinor: bigNumeric("net_minor").notNull(),
    assetId: text("asset_id").notNull(),
    assetDecimals: integer("asset_decimals").notNull(),
    settledAt: tstz("settled_at").notNull(),
    finality: text("finality").notNull(),
    finalityDetails: jsonb("finality_details").notNull().default({}),
    source: text("source").notNull(),
    recordedAt: recordedAt(),
  },
  (t) => [
    unique("settlements_natural_key").on(
      t.orgId,
      t.rail,
      t.settlementRef,
      t.kind,
      t.source,
      t.finality,
    ),
    integerCheck("settlements", t.grossMinor, "gross_minor"),
    integerCheck("settlements", t.feeMinor, "fee_minor"),
    integerCheck("settlements", t.netMinor, "net_minor"),
    check("settlements_fee_nonnegative", sql`${t.feeMinor} >= 0`),
    check(
      "settlements_net_is_gross_minus_fee",
      sql`${t.netMinor} = ${t.grossMinor} - ${t.feeMinor}`,
    ),
    check(
      "settlements_network_caip2",
      sql`${t.network} IS NULL OR ${t.network} ~ ${sql.raw(CAIP2)}`,
    ),
    ...assetChecks("settlements", t.assetId, t.assetDecimals),
    oneOf("settlements", t.kind, "kind", SETTLEMENT_KINDS),
    oneOf("settlements", t.finality, "finality", SETTLEMENT_FINALITY),
    oneOf("settlements", t.source, "source", SETTLEMENT_SOURCES),
    check(
      "settlements_reversal_reference",
      sql`(${t.kind} = 'reversed') = (${t.reversesSettlementId} IS NOT NULL)`,
    ),
    index("settlements_transaction_idx").on(t.transactionId),
  ],
);

export const payouts = pgTable(
  "payouts",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    provider: text("provider").notNull(),
    payoutRef: text("payout_ref").notNull(),
    kind: text("kind").notNull(),
    amountMinor: bigNumeric("amount_minor").notNull(),
    feeMinor: bigNumeric("fee_minor").notNull(),
    assetId: text("asset_id").notNull(),
    assetDecimals: integer("asset_decimals").notNull(),
    paidAt: tstz("paid_at"),
    bankStatementRef: text("bank_statement_ref"),
    recordedAt: recordedAt(),
  },
  (t) => [
    unique("payouts_org_id_provider_payout_ref_kind_key").on(
      t.orgId,
      t.provider,
      t.payoutRef,
      t.kind,
    ),
    integerCheck("payouts", t.amountMinor, "amount_minor"),
    integerCheck("payouts", t.feeMinor, "fee_minor"),
    check("payouts_amount_nonnegative", sql`${t.amountMinor} >= 0`),
    check("payouts_fee_nonnegative", sql`${t.feeMinor} >= 0`),
    ...assetChecks("payouts", t.assetId, t.assetDecimals),
    oneOf("payouts", t.kind, "kind", PAYOUT_KINDS),
  ],
);

/**
 * Which settlements a payout paid out. A settlement belongs to at most one payout: items hang on
 * the payout's first recorded row (usually `initiated`); later rows of the same payout_ref
 * (`paid`, `failed`) are state changes of that same payout.
 */
export const payoutItems = pgTable(
  "payout_items",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    payoutId: uuid("payout_id")
      .notNull()
      .references(() => payouts.id),
    settlementId: uuid("settlement_id")
      .notNull()
      .references(() => settlements.id),
    recordedAt: recordedAt(),
  },
  (t) => [
    unique("payout_items_settlement_id_key").on(t.settlementId),
    index("payout_items_payout_idx").on(t.payoutId),
  ],
);

// ---------- Quotes (brief 11 PR D1; all append-only) ----------
// A quote is issued before payment and bound to the payment afterwards; it is not the final
// determination. Field names follow @levyrail/contracts (Quote, QuoteOption, QuoteBindOutcome).

export const QUOTE_STATES = [
  "created",
  "validated",
  "issued",
  "bound",
  "consumed",
  "expired",
  "voided",
] as const;
export const QUOTE_BIND_RESULTS = [
  "bound",
  "expired",
  "amount_mismatch",
  "asset_mismatch",
  "pay_to_mismatch",
  "already_bound",
  "snapshot_mismatch",
] as const;

/** The facts a quote was computed from, stored once per content (hash = sha256 of JCS). */
export const factsSnapshots = pgTable(
  "facts_snapshots",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    hash: text("hash").notNull(),
    content: jsonb("content").notNull(),
    recordedAt: recordedAt(),
  },
  (t) => [
    unique("facts_snapshots_org_id_hash_key").on(t.orgId, t.hash),
    hexSha256Check("facts_snapshots", t.hash, "hash"),
  ],
);

export const taxQuotes = pgTable(
  "tax_quotes",
  {
    id: pk(),
    quoteId: text("quote_id").notNull().unique(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    factsSnapshotHash: text("facts_snapshot_hash").notNull(),
    usePolicy: text("use_policy").notNull(),
    maxUses: integer("max_uses"),
    issuedAt: tstz("issued_at").notNull(),
    expiresAt: tstz("expires_at").notNull(),
    status: text("status").notNull(),
    resource: text("resource").notNull(),
    jurisdiction: text("jurisdiction").notNull(),
    taxType: text("tax_type").notNull(),
    mechanism: text("mechanism").notNull(),
    vatCategory: text("vat_category").notNull(),
    exemptionReasonCode: text("exemption_reason_code"),
    liabilityRole: text("liability_role").notNull(),
    buyerStatusBasis: text("buyer_status_basis").notNull(),
    /** sha256 of the TaxProfile token; the token itself is never stored. */
    taxProfileRef: text("tax_profile_ref"),
    sellerTaxId: text("seller_tax_id"),
    invoicePolicy: text("invoice_policy").notNull(),
    rateNum: bigNumeric("rate_num").notNull(),
    rateDen: bigNumeric("rate_den").notNull(),
    taxCurrency: text("tax_currency").notNull(),
    roundingPolicyId: text("rounding_policy_id").notNull(),
    rulePacks: jsonb("rule_packs").notNull(),
    reviewReasons: text("review_reasons").array().notNull(),
    quoteDeterminationId: uuid("quote_determination_id"),
    jws: text("jws").notNull(),
    kid: text("kid").notNull(),
    recordedAt: recordedAt(),
  },
  (t) => [
    unique("tax_quotes_org_id_quote_id_key").on(t.orgId, t.quoteId),
    check(
      "tax_quotes_quote_id_format",
      sql`${t.quoteId} ~ '^qt_[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'`,
    ),
    hexSha256Check("tax_quotes", t.factsSnapshotHash, "facts_snapshot_hash"),
    check(
      "tax_quotes_tax_profile_ref_sha256",
      sql`${t.taxProfileRef} IS NULL OR ${t.taxProfileRef} ~ '^[0-9a-f]{64}$'`,
    ),
    oneOf("tax_quotes", t.usePolicy, "use_policy", ["single_use", "multi_use"]),
    check(
      "tax_quotes_max_uses",
      sql`(${t.usePolicy} = 'single_use' AND ${t.maxUses} IS NULL) OR (${t.usePolicy} = 'multi_use' AND ${t.maxUses} >= 2)`,
    ),
    check("tax_quotes_expires_after_issue", sql`${t.expiresAt} > ${t.issuedAt}`),
    ...rationalChecks("tax_quotes", "rate", t.rateNum, t.rateDen),
    check("tax_quotes_tax_currency_iso4217", sql`${t.taxCurrency} ~ '^[A-Z]{3}$'`),
  ],
);

/** One row per element of the x402 `accepts[]` the quote covers. */
export const taxQuoteOptions = pgTable(
  "tax_quote_options",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    quoteId: text("quote_id")
      .notNull()
      .references(() => taxQuotes.quoteId),
    optionIndex: integer("option_index").notNull(),
    scheme: text("scheme").notNull(),
    network: text("network").notNull(),
    assetId: text("asset_id").notNull(),
    assetDecimals: integer("asset_decimals").notNull(),
    payTo: text("pay_to").notNull(),
    /** Exactly what the agent signs, in the payment asset's smallest unit. */
    amountAtomic: bigNumeric("amount_atomic").notNull(),
    /** Payment side, in major units of the payment asset. */
    netNum: bigNumeric("net_num").notNull(),
    netDen: bigNumeric("net_den").notNull(),
    taxNum: bigNumeric("tax_num").notNull(),
    taxDen: bigNumeric("tax_den").notNull(),
    /** Tax side, in the tax currency. */
    taxableBaseNum: bigNumeric("taxable_base_num").notNull(),
    taxableBaseDen: bigNumeric("taxable_base_den").notNull(),
    taxAmountNum: bigNumeric("tax_amount_num").notNull(),
    taxAmountDen: bigNumeric("tax_amount_den").notNull(),
    fx: jsonb("fx"),
    valuation: jsonb("valuation"),
    recordedAt: recordedAt(),
  },
  (t) => [
    unique("tax_quote_options_quote_id_option_index_key").on(t.quoteId, t.optionIndex),
    check("tax_quote_options_option_index_nonnegative", sql`${t.optionIndex} >= 0`),
    check("tax_quote_options_network_caip2", sql`${t.network} ~ ${sql.raw(CAIP2)}`),
    ...assetChecks("tax_quote_options", t.assetId, t.assetDecimals),
    integerCheck("tax_quote_options", t.amountAtomic, "amount_atomic"),
    check("tax_quote_options_amount_atomic_positive", sql`${t.amountAtomic} > 0`),
    ...rationalChecks("tax_quote_options", "net", t.netNum, t.netDen),
    ...rationalChecks("tax_quote_options", "tax", t.taxNum, t.taxDen),
    ...rationalChecks("tax_quote_options", "taxable_base", t.taxableBaseNum, t.taxableBaseDen),
    ...rationalChecks("tax_quote_options", "tax_amount", t.taxAmountNum, t.taxAmountDen),
    // amount_atomic / 10^decimals = net + tax, exactly (cross-multiplied, no division).
    check(
      "tax_quote_options_amount_is_net_plus_tax",
      sql`${t.amountAtomic} * ${t.netDen} * ${t.taxDen} = (${t.netNum} * ${t.taxDen} + ${t.taxNum} * ${t.netDen}) * power(10::numeric, ${t.assetDecimals})`,
    ),
  ],
);

/** Quote lifecycle; transitions are checked by trigger (see migration 0008). */
export const quoteEvents = pgTable(
  "quote_events",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    quoteId: text("quote_id")
      .notNull()
      .references(() => taxQuotes.quoteId),
    /** 1, 2, 3… per quote, set by the trigger. */
    seq: integer("seq").notNull().default(0),
    state: text("state").notNull(),
    occurredAt: tstz("occurred_at").notNull(),
    reason: text("reason"),
    data: jsonb("data").notNull().default({}),
    recordedAt: recordedAt(),
  },
  (t) => [
    unique("quote_events_quote_id_seq_key").on(t.quoteId, t.seq),
    oneOf("quote_events", t.state, "state", QUOTE_STATES),
  ],
);

export const quoteBindings = pgTable(
  "quote_bindings",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    quoteId: text("quote_id")
      .notNull()
      .references(() => taxQuotes.quoteId),
    optionIndex: integer("option_index").notNull(),
    transactionId: uuid("transaction_id")
      .notNull()
      .references(() => transactions.id),
    result: text("result").notNull(),
    checkedAt: tstz("checked_at").notNull(),
    recordedAt: recordedAt(),
  },
  (t) => [
    oneOf("quote_bindings", t.result, "result", QUOTE_BIND_RESULTS),
    index("quote_bindings_quote_idx").on(t.quoteId),
  ],
);

// ---------- Determinations and seller tax settings (brief 11 PR D2) ----------

export const DETERMINATION_STATUSES = [
  "calculated",
  "needs_review",
  "pending_validation",
  "unsupported",
] as const;
export const MECHANISMS = [
  "standard",
  "reduced",
  "reverse_charge",
  "exempt",
  "out_of_scope",
] as const;

export const taxDeterminations = pgTable(
  "tax_determinations",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    basis: text("basis").notNull(),
    quoteId: text("quote_id").references(() => taxQuotes.quoteId),
    transactionId: uuid("transaction_id").references(() => transactions.id),
    supplyId: uuid("supply_id").references(() => supplies.id),
    supersedesId: uuid("supersedes_id").references((): AnyPgColumn => taxDeterminations.id),
    status: text("status").notNull(),
    liabilityRole: text("liability_role"),
    liablePartyId: uuid("liable_party_id").references(() => parties.id),
    jurisdiction: text("jurisdiction").notNull(),
    taxType: text("tax_type").notNull(),
    mechanism: text("mechanism"),
    en16931Category: text("en16931_category"),
    exemptionReasonCode: text("exemption_reason_code"),
    rateNum: bigNumeric("rate_num"),
    rateDen: bigNumeric("rate_den"),
    taxableNum: bigNumeric("taxable_num"),
    taxableDen: bigNumeric("taxable_den"),
    taxableCurrency: text("taxable_currency"),
    taxNum: bigNumeric("tax_num"),
    taxDen: bigNumeric("tax_den"),
    taxCurrency: text("tax_currency"),
    taxInTaxCurrencyNum: bigNumeric("tax_in_tax_currency_num"),
    taxInTaxCurrencyDen: bigNumeric("tax_in_tax_currency_den"),
    fx: jsonb("fx"),
    valuation: jsonb("valuation"),
    factsSnapshotHash: text("facts_snapshot_hash"),
    obligationSnapshotId: uuid("obligation_snapshot_id"),
    rulePacks: jsonb("rule_packs").notNull().default([]),
    explanationCodes: text("explanation_codes")
      .array()
      .notNull()
      .default(sql`'{}'`),
    reviewReasons: text("review_reasons")
      .array()
      .notNull()
      .default(sql`'{}'`),
    ruleRefs: jsonb("rule_refs").notNull().default([]),
    engineVersion: text("engine_version").notNull(),
    computedAt: tstz("computed_at").notNull(),
    recordedAt: recordedAt(),
  },
  (t) => [
    index("tax_determinations_transaction_idx").on(t.transactionId, t.computedAt),
    index("tax_determinations_supply_idx").on(t.supplyId),
    unique("tax_determinations_supersedes_id_key").on(t.supersedesId),
    oneOf("tax_determinations", t.basis, "basis", ["quote", "final"]),
    oneOf("tax_determinations", t.status, "status", DETERMINATION_STATUSES),
    check(
      "tax_determinations_mechanism_known",
      sql`${t.mechanism} IS NULL OR ${t.mechanism} IN (${sql.raw(MECHANISMS.map((m) => `'${m}'`).join(", "))})`,
    ),
    check(
      "tax_determinations_final_links",
      sql`${t.basis} <> 'final' OR ${t.supplyId} IS NOT NULL OR ${t.transactionId} IS NOT NULL`,
    ),
    check("tax_determinations_quote_links", sql`${t.basis} <> 'quote' OR ${t.quoteId} IS NOT NULL`),
    // Amounts exist exactly when the determination is calculated.
    check(
      "tax_determinations_amounts_iff_calculated",
      sql`(${t.status} = 'calculated') = (${t.rateNum} IS NOT NULL AND ${t.rateDen} IS NOT NULL AND ${t.taxableNum} IS NOT NULL AND ${t.taxableDen} IS NOT NULL AND ${t.taxableCurrency} IS NOT NULL AND ${t.taxNum} IS NOT NULL AND ${t.taxDen} IS NOT NULL AND ${t.taxCurrency} IS NOT NULL AND ${t.taxInTaxCurrencyNum} IS NOT NULL AND ${t.taxInTaxCurrencyDen} IS NOT NULL AND ${t.mechanism} IS NOT NULL)`,
    ),
    check(
      "tax_determinations_no_amounts_unless_calculated",
      sql`${t.status} = 'calculated' OR (${t.rateNum} IS NULL AND ${t.rateDen} IS NULL AND ${t.taxableNum} IS NULL AND ${t.taxableDen} IS NULL AND ${t.taxableCurrency} IS NULL AND ${t.taxNum} IS NULL AND ${t.taxDen} IS NULL AND ${t.taxCurrency} IS NULL AND ${t.taxInTaxCurrencyNum} IS NULL AND ${t.taxInTaxCurrencyDen} IS NULL)`,
    ),
    ...rationalChecks("tax_determinations", "rate", t.rateNum, t.rateDen),
    ...rationalChecks("tax_determinations", "taxable", t.taxableNum, t.taxableDen),
    ...rationalChecks("tax_determinations", "tax", t.taxNum, t.taxDen),
    ...rationalChecks(
      "tax_determinations",
      "tax_in_tax_currency",
      t.taxInTaxCurrencyNum,
      t.taxInTaxCurrencyDen,
    ),
    check(
      "tax_determinations_facts_snapshot_hash_sha256",
      sql`${t.factsSnapshotHash} IS NULL OR ${t.factsSnapshotHash} ~ '^[0-9a-f]{64}$'`,
    ),
  ],
);

export const TAX_SETTING_KINDS = [
  "fx_method",
  "eu_b2c_destination_election",
  "fallback_policy",
  "quote_policy",
] as const;

/**
 * A seller's tax settings, bitemporal and append-only: `valid_from`/`valid_to` is when the
 * setting applies, `recorded_at` is when Levyrail learned it. Changing a setting adds a row and
 * never changes what was known before (see getTaxSettingAt).
 */
export const taxSettings = pgTable(
  "tax_settings",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    kind: text("kind").notNull(),
    /** null = everywhere. */
    jurisdiction: text("jurisdiction"),
    value: jsonb("value").notNull(),
    validFrom: tstz("valid_from").notNull(),
    validTo: tstz("valid_to"),
    approvedBy: text("approved_by").notNull(),
    reference: text("reference"),
    recordedAt: recordedAt(),
  },
  (t) => [
    index("tax_settings_lookup_idx").on(t.orgId, t.kind, t.jurisdiction, t.validFrom),
    oneOf("tax_settings", t.kind, "kind", TAX_SETTING_KINDS),
    check("tax_settings_valid_range", sql`${t.validTo} IS NULL OR ${t.validTo} > ${t.validFrom}`),
    check(
      "tax_settings_jurisdiction_format",
      sql`${t.jurisdiction} IS NULL OR ${t.jurisdiction} ~ '^[A-Z]{2}(-[A-Z0-9]{1,3})?$'`,
    ),
  ],
);

// ---------- Personal data vault (brief 11 PR E; audit P1-08) ----------
// Append-only tables, hashes, logs and the ledger hold only ids or HMAC tokens. Personal data
// lives here, encrypted with a per-subject key; erasing a subject destroys that key
// (crypto-shredding), so the ciphertext stays but can never be read again.

const bytea = customType<{ data: Buffer; driverData: Uint8Array }>({
  dataType: () => "bytea",
  // node-postgres returns a Buffer, PGlite a Uint8Array.
  fromDriver: (v) => Buffer.from(v),
});

export const PII_ERASURE_RESULTS = ["shredded", "refused_legal_hold", "already_shredded"] as const;

/** One data key per subject, wrapped with the KEK. The only table with an UPDATE: the shred. */
export const piiSubjectKeys = pgTable(
  "pii_subject_keys",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    /** The org's own reference for the person (an id, never the personal data itself). */
    subjectRef: text("subject_ref").notNull(),
    wrappedDek: bytea("wrapped_dek"),
    kekId: text("kek_id").notNull(),
    createdAt: createdAt(),
    shreddedAt: tstz("shredded_at"),
    shredReason: text("shred_reason"),
  },
  (t) => [
    unique("pii_subject_keys_org_id_subject_ref_key").on(t.orgId, t.subjectRef),
    check(
      "pii_subject_keys_shred_state",
      sql`(${t.wrappedDek} IS NULL) = (${t.shreddedAt} IS NOT NULL) AND (${t.shreddedAt} IS NULL) = (${t.shredReason} IS NULL)`,
    ),
  ],
);

export const piiValues = pgTable(
  "pii_values",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    subjectKeyId: uuid("subject_key_id")
      .notNull()
      .references(() => piiSubjectKeys.id),
    kind: text("kind").notNull(),
    /** AES-256-GCM ciphertext followed by its 16-byte tag. */
    ciphertext: bytea("ciphertext").notNull(),
    nonce: bytea("nonce").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    index("pii_values_subject_idx").on(t.subjectKeyId),
    check("pii_values_nonce_length", sql`octet_length(${t.nonce}) = 12`),
  ],
);

export const piiErasureLog = pgTable(
  "pii_erasure_log",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    subjectKeyId: uuid("subject_key_id")
      .notNull()
      .references(() => piiSubjectKeys.id),
    requestedBy: text("requested_by").notNull(),
    reason: text("reason").notNull(),
    result: text("result").notNull(),
    occurredAt: tstz("occurred_at").notNull(),
    recordedAt: recordedAt(),
  },
  (t) => [oneOf("pii_erasure_log", t.result, "result", PII_ERASURE_RESULTS)],
);

/** A subject under a legal hold (e.g. tax record keeping, GDPR art. 17(3)(b)) cannot be shredded. */
export const legalHolds = pgTable(
  "legal_holds",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    subjectKeyId: uuid("subject_key_id")
      .notNull()
      .references(() => piiSubjectKeys.id),
    reason: text("reason").notNull(),
    heldFrom: tstz("held_from").notNull(),
    heldUntil: tstz("held_until"),
    recordedAt: recordedAt(),
  },
  (t) => [
    index("legal_holds_subject_idx").on(t.subjectKeyId),
    check("legal_holds_range", sql`${t.heldUntil} IS NULL OR ${t.heldUntil} > ${t.heldFrom}`),
  ],
);

// ---------- Round 2 (brief 15): API keys and idempotency ----------

export const API_KEY_SCOPES = [
  "quotes:write",
  "quotes:bind",
  "events:write",
  "connectors:write",
  "receipts:read",
  "settings:write",
] as const;
export const API_KEY_EVENT_KINDS = ["revoked"] as const;

/**
 * API keys. The secret is never stored: `secret_hash` is HMAC-SHA256(pepper, secret). Only
 * `revoked_at` ever changes, and only through revoke_api_key() (see migration 0011).
 */
export const apiKeys = pgTable(
  "api_keys",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    /** The public part, e.g. `lr_test_ab12cd34`. */
    prefix: text("prefix").notNull().unique(),
    secretHash: text("secret_hash").notNull(),
    scopes: text("scopes").array().notNull(),
    createdAt: createdAt(),
    revokedAt: tstz("revoked_at"),
  },
  (t) => [
    check("api_keys_prefix_format", sql`${t.prefix} ~ '^lr_(test|live)_[0-9a-z]{8}$'`),
    hexSha256Check("api_keys", t.secretHash, "secret_hash"),
    check(
      "api_keys_scopes_known",
      sql`cardinality(${t.scopes}) > 0 AND ${t.scopes} <@ ARRAY[${sql.raw(API_KEY_SCOPES.map((s) => `'${s}'`).join(", "))}]::text[]`,
    ),
    index("api_keys_org_idx").on(t.orgId),
  ],
);

/** Append-only log of key changes (today: revocations). */
export const apiKeyEvents = pgTable(
  "api_key_events",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    apiKeyId: uuid("api_key_id")
      .notNull()
      .references(() => apiKeys.id),
    kind: text("kind").notNull(),
    occurredAt: tstz("occurred_at").notNull(),
    recordedAt: recordedAt(),
  },
  (t) => [oneOf("api_key_events", t.kind, "kind", API_KEY_EVENT_KINDS)],
);

export const IDEMPOTENCY_STATES = ["in_flight", "completed"] as const;

/**
 * Buffer table, NOT a ledger: rows are updated (completion) and deleted (expiry). Nothing here
 * is evidence; the evidence is in the append-only tables the request wrote.
 */
export const idempotencyKeys = pgTable(
  "idempotency_keys",
  {
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    key: text("key").notNull(),
    method: text("method").notNull(),
    path: text("path").notNull(),
    fingerprint: text("fingerprint").notNull(),
    state: text("state").notNull(),
    responseStatus: integer("response_status"),
    responseBody: jsonb("response_body"),
    createdAt: createdAt(),
    expiresAt: tstz("expires_at").notNull(),
  },
  (t) => [
    primaryKey({ name: "idempotency_keys_org_id_key_pk", columns: [t.orgId, t.key] }),
    hexSha256Check("idempotency_keys", t.fingerprint, "fingerprint"),
    oneOf("idempotency_keys", t.state, "state", IDEMPOTENCY_STATES),
    check(
      "idempotency_keys_completed_has_response",
      sql`(${t.state} = 'completed') = (${t.responseStatus} IS NOT NULL)`,
    ),
    check(
      "idempotency_keys_ttl_min_24h",
      sql`${t.expiresAt} >= ${t.createdAt} + interval '24 hours'`,
    ),
    index("idempotency_keys_expires_idx").on(t.expiresAt),
  ],
);

// ---------- Round 2 (brief 15): inbox / outbox / outgoing webhooks ----------

export const INBOX_RESULTS = ["created", "observed", "duplicate", "conflict", "invalid"] as const;
export const DELIVERY_STATUSES = ["pending", "claimed", "delivered", "retry", "failed"] as const;
export const WEBHOOK_ENDPOINT_EVENT_KINDS = ["activated", "deactivated"] as const;

/** Every event received, before processing. A repeat of (org, source, event_id) is a duplicate. */
export const inboxEvents = pgTable(
  "inbox_events",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    source: text("source").notNull(),
    /** The sender's id (CloudEvent id); for connectors, the source ref plus the payload hash. */
    eventId: text("event_id").notNull(),
    type: text("type").notNull(),
    receivedAt: tstz("received_at").notNull().defaultNow(),
    payloadHash: text("payload_hash").notNull(),
    /** The raw payload, encrypted in the personal data vault (null if none was stored). */
    payloadPiiId: uuid("payload_pii_id").references(() => piiValues.id),
  },
  (t) => [
    unique("inbox_events_org_id_source_event_id_key").on(t.orgId, t.source, t.eventId),
    hexSha256Check("inbox_events", t.payloadHash, "payload_hash"),
  ],
);

/** One row per processing attempt of an inbox event. */
export const inboxProcessing = pgTable(
  "inbox_processing",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    inboxEventId: uuid("inbox_event_id")
      .notNull()
      .references(() => inboxEvents.id),
    attempt: integer("attempt").notNull(),
    result: text("result").notNull(),
    error: text("error"),
    processedAt: tstz("processed_at").notNull().defaultNow(),
  },
  (t) => [
    unique("inbox_processing_event_attempt_key").on(t.inboxEventId, t.attempt),
    oneOf("inbox_processing", t.result, "result", INBOX_RESULTS),
    check("inbox_processing_attempt_positive", sql`${t.attempt} >= 1`),
  ],
);

/** Where an org wants events sent. Only `active` changes, through set_webhook_endpoint_active(). */
export const webhookEndpoints = pgTable(
  "webhook_endpoints",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    url: text("url").notNull(),
    /** The `whsec_` secret, encrypted in the vault. */
    secretPiiId: uuid("secret_pii_id")
      .notNull()
      .references(() => piiValues.id),
    /** Event types to send; `*` = all. */
    eventTypes: text("event_types").array().notNull(),
    active: boolean("active").notNull().default(true),
    createdAt: createdAt(),
  },
  (t) => [
    check("webhook_endpoints_url_https", sql`${t.url} ~ '^https://[^\\s]+$'`),
    check("webhook_endpoints_event_types_nonempty", sql`cardinality(${t.eventTypes}) > 0`),
    index("webhook_endpoints_org_idx").on(t.orgId),
  ],
);

export const webhookEndpointEvents = pgTable(
  "webhook_endpoint_events",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    endpointId: uuid("endpoint_id")
      .notNull()
      .references(() => webhookEndpoints.id),
    kind: text("kind").notNull(),
    occurredAt: tstz("occurred_at").notNull(),
    recordedAt: recordedAt(),
  },
  (t) => [oneOf("webhook_endpoint_events", t.kind, "kind", WEBHOOK_ENDPOINT_EVENT_KINDS)],
);

/** Events to send out. The CloudEvent must not contain personal data. */
export const outboxEvents = pgTable("outbox_events", {
  id: pk(),
  orgId: uuid("org_id")
    .notNull()
    .references(() => organizations.id),
  event: jsonb("event").notNull(),
  createdAt: createdAt(),
});

/**
 * Delivery log: one row per state. `seq` counts the rows of one (event, endpoint) pair; `attempt`
 * counts sends. The row with the highest seq is the current state. See the decision file.
 */
export const outboxDeliveries = pgTable(
  "outbox_deliveries",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    outboxEventId: uuid("outbox_event_id")
      .notNull()
      .references(() => outboxEvents.id),
    endpointId: uuid("endpoint_id")
      .notNull()
      .references(() => webhookEndpoints.id),
    seq: integer("seq").notNull(),
    attempt: integer("attempt").notNull(),
    status: text("status").notNull(),
    statusCode: integer("status_code"),
    error: text("error"),
    deliveredAt: tstz("delivered_at"),
    nextAttemptAt: tstz("next_attempt_at"),
    recordedAt: recordedAt(),
  },
  (t) => [
    unique("outbox_deliveries_event_endpoint_seq_key").on(t.outboxEventId, t.endpointId, t.seq),
    oneOf("outbox_deliveries", t.status, "status", DELIVERY_STATUSES),
    check(
      "outbox_deliveries_due_time",
      sql`(${t.status} IN ('pending', 'claimed', 'retry')) = (${t.nextAttemptAt} IS NOT NULL)`,
    ),
    check(
      "outbox_deliveries_delivered_at",
      sql`(${t.status} = 'delivered') = (${t.deliveredAt} IS NOT NULL)`,
    ),
    index("outbox_deliveries_due_idx").on(t.status, t.nextAttemptAt),
  ],
);

// ---------- Round 2 (brief 15): obligation counters ----------

export const COUNTER_SOURCE_KINDS = ["determination", "transaction", "manual_adjustment"] as const;
export const COUNTER_ENTRY_KINDS = ["add", "reverse"] as const;
export const OBLIGATION_STATUSES = ["below", "approaching", "exceeded"] as const;

/**
 * Amounts counted towards a threshold (EUR, exact). Which transactions count is decided by the
 * Obligation Engine; this table only stores and sums. A `reverse` entry subtracts and points at
 * the `add` it undoes (its `source_id` is the refund's own id, so partial refunds can repeat).
 */
export const obligationCounterEntries = pgTable(
  "obligation_counter_entries",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    counter: text("counter").notNull(),
    periodYear: integer("period_year").notNull(),
    amountEurNum: bigNumeric("amount_eur_num").notNull(),
    amountEurDen: bigNumeric("amount_eur_den").notNull(),
    sourceKind: text("source_kind").notNull(),
    sourceId: text("source_id").notNull(),
    entryKind: text("entry_kind").notNull(),
    reversesEntryId: uuid("reverses_entry_id").references(
      (): AnyPgColumn => obligationCounterEntries.id,
    ),
    /** Tax point of the amount. */
    effectiveAt: tstz("effective_at").notNull(),
    recordedAt: recordedAt(),
  },
  (t) => [
    unique("obligation_counter_entries_source_key").on(t.orgId, t.counter, t.sourceId, t.entryKind),
    ...rationalChecks("obligation_counter_entries", "amount_eur", t.amountEurNum, t.amountEurDen),
    check("obligation_counter_entries_amount_nonneg", sql`${t.amountEurNum} >= 0`),
    check(
      "obligation_counter_entries_counter_format",
      sql`${t.counter} ~ '^[a-z0-9_]+(:[A-Z]{2})?$'`,
    ),
    check("obligation_counter_entries_year_range", sql`${t.periodYear} BETWEEN 2000 AND 2200`),
    oneOf("obligation_counter_entries", t.sourceKind, "source_kind", COUNTER_SOURCE_KINDS),
    oneOf("obligation_counter_entries", t.entryKind, "entry_kind", COUNTER_ENTRY_KINDS),
    check(
      "obligation_counter_entries_reverse_ref",
      sql`(${t.entryKind} = 'reverse') = (${t.reversesEntryId} IS NOT NULL)`,
    ),
    index("obligation_counter_entries_lookup_idx").on(t.orgId, t.counter, t.periodYear),
  ],
);

/** What was known about a counter at a moment. Each computation adds a row. */
export const obligationSnapshots = pgTable(
  "obligation_snapshots",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    counter: text("counter").notNull(),
    asOf: tstz("as_of").notNull(),
    knownAt: tstz("known_at").notNull(),
    currentYearTotalNum: bigNumeric("current_year_total_num").notNull(),
    currentYearTotalDen: bigNumeric("current_year_total_den").notNull(),
    previousYearTotalNum: bigNumeric("previous_year_total_num").notNull(),
    previousYearTotalDen: bigNumeric("previous_year_total_den").notNull(),
    thresholdEurNum: bigNumeric("threshold_eur_num").notNull(),
    thresholdEurDen: bigNumeric("threshold_eur_den").notNull(),
    thresholdRuleId: text("threshold_rule_id").notNull(),
    status: text("status").notNull(),
    computedAt: tstz("computed_at").notNull().defaultNow(),
  },
  (t) => [
    ...rationalChecks(
      "obligation_snapshots",
      "current_year_total",
      t.currentYearTotalNum,
      t.currentYearTotalDen,
    ),
    ...rationalChecks(
      "obligation_snapshots",
      "previous_year_total",
      t.previousYearTotalNum,
      t.previousYearTotalDen,
    ),
    ...rationalChecks(
      "obligation_snapshots",
      "threshold_eur",
      t.thresholdEurNum,
      t.thresholdEurDen,
    ),
    check("obligation_snapshots_counter_format", sql`${t.counter} ~ '^[a-z0-9_]+(:[A-Z]{2})?$'`),
    oneOf("obligation_snapshots", t.status, "status", OBLIGATION_STATUSES),
    index("obligation_snapshots_lookup_idx").on(t.orgId, t.counter, t.computedAt),
  ],
);
