import {
  type AnyPgColumn,
  bigint,
  boolean,
  date,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  smallint,
  text,
  unique,
  uuid,
  check,
  foreignKey,
  customType,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import {
  atomicNumeric,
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
export const organizations = pgTable(
  "organizations",
  {
    id: pk(),
    kind: orgKind("kind").notNull(),
    parentOrgId: uuid("parent_org_id").references((): AnyPgColumn => organizations.id),
    name: text("name").notNull(),
    createdAt: createdAt(),
    // ADR-022 §2.4: Levyrail's own demo account and staging seeds, left out of the public numbers.
    // Set only by the table owner (guard trigger, 0131).
    internal: boolean("internal").notNull().default(false),
    // ADR-017 §2.5: the person who holds an account (kind `platform`); null on a client org, and on an
    // account whose holder is not known. Set only by the table owner (guard trigger).
    holderPersonId: uuid("holder_person_id").references((): AnyPgColumn => people.id),
    // ADR-041 §2.7 (proposed): the account requires a second step of every member of its clients.
    // Set only by `two_step_set_required`, on an account (kind `platform`).
    requireTwoStep: boolean("require_two_step").notNull().default(false),
  },
  (t) => [
    check(
      "organizations_holder_of_account",
      sql`${t.holderPersonId} IS NULL OR ${t.kind} = 'platform'`,
    ),
    check(
      "organizations_two_step_on_account",
      sql`${t.requireTwoStep} = false OR ${t.kind} = 'platform'`,
    ),
  ],
);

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

/**
 * Tax-era scopes (LEV-005a, issue #207): no route accepts them and no new key may carry them
 * (insert trigger of migration 0047). Rows written before keep them: the check constraint below
 * still lists them, so such a key can still be read and revoked.
 */
export const RETIRED_API_KEY_SCOPES = [
  "quotes:write",
  "quotes:bind",
  "events:write",
  "connectors:write",
  "settings:write",
] as const;

/** Every scope a stored row may hold, in the order of the check constraint. */
const API_KEY_SCOPES_STORED = [
  "quotes:write",
  "quotes:bind",
  "events:write",
  "connectors:write",
  "receipts:read",
  "settings:write",
  // Action control (ADR-001 §10).
  "workflows:write",
  "actions:write",
  "actions:read",
  "approvals:decide",
  // Policy and kill switch (ADR-008 §2.1, §2.5).
  "policies:write",
  "kill_switch:write",
] as const;

type RetiredApiKeyScope = (typeof RETIRED_API_KEY_SCOPES)[number];
/** The scopes a key can be created with. */
export const API_KEY_SCOPES = API_KEY_SCOPES_STORED.filter(
  (s): s is Exclude<(typeof API_KEY_SCOPES_STORED)[number], RetiredApiKeyScope> =>
    !(RETIRED_API_KEY_SCOPES as readonly string[]).includes(s),
);
/**
 * Scopes only a person's key may hold (`user_id` set): deciding an approval (ADR-001 §10),
 * writing a policy and setting a kill switch (ADR-008). An agent must not approve its own
 * action, rewrite its own policy or clear its own switch.
 */
export const PERSON_ONLY_SCOPES = [
  "approvals:decide",
  "policies:write",
  "kill_switch:write",
] as const satisfies readonly (typeof API_KEY_SCOPES)[number][];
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
    /** Agent keys (ADR-001 §2). Exactly one of agentId / userId, or neither for tax-era keys. */
    agentId: uuid("agent_id").references((): AnyPgColumn => actionAgents.id),
    /** Human keys: the person who decides approvals (F06). */
    userId: uuid("user_id").references((): AnyPgColumn => users.id),
    /** The person who created the key (ADR-005 §2.9). Null for script-made and older keys. */
    createdByUserId: uuid("created_by_user_id").references((): AnyPgColumn => users.id),
    /** The person who revoked it. Null while live, and for a revocation with no person. */
    revokedByUserId: uuid("revoked_by_user_id").references((): AnyPgColumn => users.id),
    /**
     * Trial agent keys only (ADR-005 §10): 24 hours after `created_at`, never changed. From then
     * on the key answers like a revoked one; `revoked_at` stays what a person did.
     */
    expiresAt: tstz("expires_at"),
    /** A sandbox key (ADR-014 §2.1): agent keys only, fixed when the key is made. */
    sandbox: boolean("sandbox").notNull().default(false),
  },
  (t) => [
    check(
      "api_keys_expiry_after_creation",
      sql`${t.expiresAt} IS NULL OR ${t.expiresAt} > ${t.createdAt}`,
    ),
    check(
      "api_keys_revoker_needs_revocation",
      sql`${t.revokedByUserId} IS NULL OR ${t.revokedAt} IS NOT NULL`,
    ),
    check("api_keys_one_principal", sql`${t.agentId} IS NULL OR ${t.userId} IS NULL`),
    check("api_keys_sandbox_agent", sql`NOT ${t.sandbox} OR ${t.agentId} IS NOT NULL`),
    check(
      "api_keys_decide_needs_user",
      sql`NOT ('approvals:decide' = ANY(${t.scopes})) OR ${t.userId} IS NOT NULL`,
    ),
    check(
      "api_keys_person_scopes_need_user",
      // approvals:decide has its own, older check (api_keys_decide_needs_user).
      sql`NOT (${t.scopes} && ARRAY[${sql.raw(
        PERSON_ONLY_SCOPES.filter((s) => s !== "approvals:decide")
          .map((s) => `'${s}'`)
          .join(", "),
      )}]::text[]) OR ${t.userId} IS NOT NULL`,
    ),
    check("api_keys_prefix_format", sql`${t.prefix} ~ '^lr_(test|live)_[0-9a-z]{8}$'`),
    hexSha256Check("api_keys", t.secretHash, "secret_hash"),
    check(
      "api_keys_scopes_known",
      sql`cardinality(${t.scopes}) > 0 AND ${t.scopes} <@ ARRAY[${sql.raw(API_KEY_SCOPES_STORED.map((s) => `'${s}'`).join(", "))}]::text[]`,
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
export const DELIVERY_STATUSES = [
  "pending",
  "claimed",
  "delivered",
  "retry",
  "failed",
  "unknown",
] as const;
/**
 * The closed error codes of a delivery row (ADR-028 §2.5). `erased` is the tombstone of account
 * erasure (0067). Rows written before the CHECK keep their free text (it is `NOT VALID`).
 */
export const DELIVERY_ERRORS = [
  "blocked_host",
  "blocked_address",
  "dns",
  "connect",
  "tls",
  "timeout",
  "too_large",
  "redirect",
  "http",
  "lease_lost",
  "endpoint_inactive",
  "erased",
] as const;
export type DeliveryError = (typeof DELIVERY_ERRORS)[number];
export const WEBHOOK_ENDPOINT_EVENT_KINDS = [
  "created",
  "activated",
  "deactivated",
  "auto_deactivated",
] as const;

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
    /** Event types to send; `*` = all (refused for new rows from ADR-028 PR B). */
    eventTypes: text("event_types").array().notNull(),
    active: boolean("active").notNull().default(true),
    createdAt: createdAt(),
  },
  (t) => [
    check("webhook_endpoints_url_https", sql`${t.url} ~ '^https://[^\\s]+$'`),
    check("webhook_endpoints_event_types_nonempty", sql`cardinality(${t.eventTypes}) > 0`),
    index("webhook_endpoints_org_idx").on(t.orgId),
    // Two endpoints never share a secret (ADR-028 §2.4).
    unique("webhook_endpoints_secret_pii_id_key").on(t.secretPiiId),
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
    /**
     * The person who created or switched the endpoint, a user of the same org (ADR-028 §2.5);
     * null for `auto_deactivated` (the system). Rows written before 0124 have none.
     */
    userId: uuid("user_id").references(() => users.id),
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
    /** A person's resend (ADR-028 §2.5): a user of the same org, on a `pending` row only. */
    resentByUserId: uuid("resent_by_user_id").references(() => users.id),
  },
  (t) => [
    unique("outbox_deliveries_event_endpoint_seq_key").on(t.outboxEventId, t.endpointId, t.seq),
    index("outbox_deliveries_endpoint_recorded_idx").on(t.endpointId, t.recordedAt.desc()),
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
    // R7-4 (0203): an org's last claim, read once per locked org by the round-robin claim.
    index("outbox_deliveries_org_claimed_idx")
      .on(t.orgId, t.recordedAt.desc())
      .where(sql`${t.status} = 'claimed'`),
  ],
);

// ---------- Action control (LEV-002, ADR-001 §2–§7) ----------
// Every table: org_id = the client org, RLS via app_org_visible, same-tenant trigger on parent
// references. State lives on `actions` but changes only through `action_events` (migration 0013).

export const AUTHORIZATION_STATUSES = [
  "PENDING",
  "AUTHORIZED",
  "DENIED",
  "REJECTED",
  "EXPIRED",
  "CANCELLED",
  "INVALIDATED",
] as const;
export const EXECUTION_STATUSES = [
  "NOT_STARTED",
  "QUEUED",
  "DISPATCHING",
  "SUCCEEDED",
  "FAILED",
  "UNKNOWN",
] as const;
export const VERIFICATION_STATUSES = ["NOT_CHECKED", "VERIFIED", "FAILED", "UNKNOWN"] as const;
export const POLICY_DECISIONS = ["ALLOW", "DENY", "REQUIRE_APPROVAL"] as const;
export const KILL_SWITCH_SCOPES = ["global", "org", "api_key"] as const;
export const KILL_SWITCH_STATES = ["on", "off"] as const;
/** `system`: Levyrail itself, when a fixed anomaly rule was met (ADR-008 §2.5a, migration 0058). */
export const KILL_SWITCH_ACTOR_KINDS = ["user", "operator", "system"] as const;
export const ACTION_EVENT_AXES = ["authorization", "execution", "verification"] as const;
export const ACTOR_KINDS = ["agent", "user", "system"] as const;
/**
 * `token_expiry` (a delegated action's token ran out or was revoked with no report) and `expire`
 * (an action passed its `expires_at` before a token was issued) arrive with LEV-012 S5 (0052).
 */
export const JOB_KINDS = [
  "dispatch",
  "reconcile",
  "verify",
  "token_expiry",
  "expire",
  // ADR-012 §2.4: the VAT information of a settled action whose snapshot states VAT facts.
  "vat.info",
  // ADR-018a §2.5: sign the action's receipt after a change, and re-sign after a revocation.
  "receipt_sign",
  "receipt_resign",
] as const;
/** The signing kinds (ADR-018a §2.5): at most one queued job each per action, any number done. */
export const RECEIPT_JOB_KINDS = ["receipt_sign", "receipt_resign"] as const;
export const JOB_STATUSES = ["queued", "claimed", "done", "cancelled"] as const;
export const ATTEMPT_OUTCOMES = ["succeeded", "failed", "unknown"] as const;

export const actionAgents = pgTable(
  "action_agents",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    name: text("name").notNull(),
    createdAt: createdAt(),
  },
  (t) => [unique("action_agents_org_id_name_key").on(t.orgId, t.name)],
);

/**
 * ADR-005 §2.1: trimmed, lower case, at most 254 bytes, exactly one `@`, no whitespace. Control
 * characters and invisible or non-breaking Unicode spaces are refused by code point, because
 * `[[:space:]]` depends on the database locale.
 */
const EMAIL_FORBIDDEN =
  "[[:cntrl:]\\u0085\\u00A0\\u1680\\u180E\\u2000-\\u200F\\u2028-\\u202F\\u205F\\u2060\\u3000\\uFEFF]";
const emailCheck = (table: string, col: AnyPgColumn) =>
  check(
    `${table}_email_format`,
    sql`${col} = lower(btrim(${col})) AND octet_length(${col}) BETWEEN 3 AND 254 AND ${col} ~ '^[^@[:space:]]+@[^@[:space:]]+$' AND ${col} !~ ${sql.raw(`'${EMAIL_FORBIDDEN}'`)}`,
  );

/**
 * A human being who signs in (ADR-005 §2.2, §2.8): the e-mail address and sign-in times, nothing
 * else. No `org_id`: one person may have users in several orgs. The runtime role has no grant;
 * it goes through SECURITY DEFINER functions only.
 */
export const people = pgTable(
  "people",
  {
    id: pk(),
    email: text("email").notNull().unique(),
    createdAt: createdAt(),
    lastSignInAt: tstz("last_sign_in_at"),
    deletedAt: tstz("deleted_at"),
  },
  (t) => [emailCheck("people", t.email)],
);

/**
 * Fixed-window request counters (ADR-005 §2.5). No tenant data and no address in clear: a bucket
 * is a class and an opaque id (`ip:<hmac>`, `key:<api key id>`, …). No runtime role has a grant;
 * rows are written only by `rate_limit_hit()`, and by the functions whose names it refuses
 * (`signup:`, `public_check_all:`, `public_check_site:`).
 */
export const rateLimitBuckets = pgTable(
  "rate_limit_buckets",
  {
    bucket: text("bucket").notNull(),
    /** Part of the key: one name with two window lengths is two counters. */
    windowSeconds: integer("window_seconds").notNull(),
    windowStart: tstz("window_start").notNull(),
    count: integer("count").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.bucket, t.windowSeconds, t.windowStart] }),
    // `<class>:<id>` where the id has the shape of a hash (64 hex) or of a uuid: an address or
    // any other readable identifier cannot be stored (ADR-005 §2.5, §2.8).
    check(
      "rate_limit_buckets_bucket_format",
      sql`${t.bucket} ~ '^[a-z][a-z_]{0,31}:([0-9a-f]{64}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$'`,
    ),
    check("rate_limit_buckets_window_seconds_range", sql`${t.windowSeconds} BETWEEN 1 AND 86400`),
    check("rate_limit_buckets_count_positive", sql`${t.count} >= 1`),
    index("rate_limit_buckets_window_idx").on(t.windowStart),
  ],
);

/**
 * "Reserve a place" for a paid plan (ADR-022 §4): not a payment, nothing charged or promised.
 * Global, not tenant data (§2.7): row-level security on, no policy and no grant to any runtime
 * role; written only by `reserve_plan()`, which keeps the first row of an (email, plan). No IP
 * address, user agent or other header is stored. Rows are kept 12 months from `created_at`.
 */
export const planReservations = pgTable(
  "plan_reservations",
  {
    id: pk(),
    /** Trimmed, NFC and lower case, nothing else: `a+b@…` and dots stay as typed. */
    email: text("email").notNull(),
    plan: text("plan").notNull(),
    clients: integer("clients").notNull(),
    /** The id of the consent sentence and privacy text the submitter was shown. */
    consentTextVersion: text("consent_text_version").notNull(),
    /** The database clock at the insert, never the request body's. */
    consentedAt: tstz("consented_at").notNull(),
    createdAt: tstz("created_at").notNull().defaultNow(),
  },
  (t) => [
    unique("plan_reservations_email_plan_key").on(t.email, t.plan),
    emailCheck("plan_reservations", t.email),
    check("plan_reservations_email_lower", sql`${t.email} = lower(${t.email})`),
    // One spelling per address: an NFD form would be a second row beside its NFC twin.
    check("plan_reservations_email_nfc", sql`${t.email} IS NFC NORMALIZED`),
    // Adding a plan needs a migration (ADR-022 §2.7); the names are placeholders until approved.
    check("plan_reservations_plan_known", sql`${t.plan} IN ('plan_1', 'plan_2', 'plan_3')`),
    check("plan_reservations_clients_range", sql`${t.clients} BETWEEN 1 AND 1000`),
    check(
      "plan_reservations_consent_text_version_format",
      sql`${t.consentTextVersion} ~ '^[a-z0-9][a-z0-9-]{0,62}$'`,
    ),
    // The monthly retention step deletes rows older than 12 months (ADR-022 §4).
    index("plan_reservations_created_at_idx").on(t.createdAt),
  ],
);

/**
 * Actions and verifications created per org and UTC day (ADR-005 §2.10, ADR-032 §3.8). A tenant
 * reads its own rows; `actions` moves only through `take_action_quota()`, inside the propose
 * transaction, and `verifications` only through `create_verification()` (0158), for a new row.
 */
export const orgDailyUsage = pgTable(
  "org_daily_usage",
  {
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    day: date("day").notNull(),
    actions: integer("actions").notNull().default(0),
    verifications: integer("verifications").notNull().default(0),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.day] }),
    check("org_daily_usage_actions_nonnegative", sql`${t.actions} >= 0`),
    check("org_daily_usage_verifications_nonnegative", sql`${t.verifications} >= 0`),
  ],
);

/** A member's role in one client org (ADR-017 §2.1); the same list as the API contract's. */
export const MEMBER_ROLES = ["viewer", "approver", "admin", "owner"] as const;
export type MemberRole = (typeof MEMBER_ROLES)[number];

/** A person who may approve (ADR-001 §2); `person_id` links a signed-in person (ADR-005 §2.2). */
export const users = pgTable(
  "users",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    displayName: text("display_name").notNull(),
    createdAt: createdAt(),
    /** Set only by account provisioning (ADR-005 §2.2); null for users created before it. */
    personId: uuid("person_id").references(() => people.id),
    /**
     * ADR-017 §2.1: changed only by the table owner (guard trigger of 0109). The default is
     * today's meaning: every user may do everything.
     */
    role: text("role").notNull().default("owner"),
  },
  (t) => [
    unique("users_person_id_org_id_key").on(t.personId, t.orgId),
    oneOf("users", t.role, "role", MEMBER_ROLES),
  ],
);

/**
 * One sign-in link (ADR-005 §2.1). Only the SHA-256 of the token is stored. Function only: the
 * runtime role has no grant on the table.
 */
export const magicLinkTokens = pgTable(
  "magic_link_tokens",
  {
    id: pk(),
    email: text("email").notNull(),
    tokenHash: text("token_hash").notNull().unique(),
    /** HMAC of the requesting IP (never the IP), hex. */
    ipHmac: text("ip_hmac").notNull(),
    createdAt: tstz("created_at").notNull(),
    expiresAt: tstz("expires_at").notNull(),
    consumedAt: tstz("consumed_at"),
    /**
     * ADR-011 §2.2: a token minted by an OAuth callback carries the pending identity and the
     * SHA-256 of the browser-binding cookie. All three are null for an e-mailed magic link.
     */
    identityProvider: text("identity_provider"),
    identitySubject: text("identity_subject"),
    bindingHash: text("binding_hash"),
    /**
     * ADR-005b §2.1, §4: HMAC-SHA256 of the address and the six-digit code, computed by the API
     * (never the digits). Null for a token without a code, a voided code and a code that signed
     * in. A token whose link was used keeps it: that code is dead because consumed_at is set.
     */
    codeHmac: bytea("code_hmac"),
    /** ADR-005b §2.2: wrong codes tried against this token; the fifth voids the code. */
    codeAttempts: smallint("code_attempts").notNull().default(0),
  },
  (t) => [
    check(
      "magic_link_tokens_code",
      sql`${t.codeAttempts} BETWEEN 0 AND 5 AND (${t.codeHmac} IS NULL OR (octet_length(${t.codeHmac}) = 32 AND ${t.identityProvider} IS NULL))`,
    ),
    /**
     * One live code per address and asker (ADR-005b §2.1; coordinator 29/12 item 7): an asker's
     * older code is voided first; another asker's code is left alone.
     */
    uniqueIndex("magic_link_tokens_one_code_per_asker")
      .on(t.email, t.ipHmac)
      .where(sql`${t.codeHmac} IS NOT NULL`),
    check(
      "magic_link_tokens_identity",
      sql`(${t.identityProvider} IS NULL AND ${t.identitySubject} IS NULL AND ${t.bindingHash} IS NULL) OR (${t.identityProvider} IN ('google', 'github') AND ${t.identitySubject} ~ '^[\x21-\x7e]{1,255}$' AND ${t.bindingHash} ~ '^[0-9a-f]{64}$' AND ${t.expiresAt} <= ${t.createdAt} + interval '60 seconds')`,
    ),
    emailCheck("magic_link_tokens", t.email),
    hexSha256Check("magic_link_tokens", t.tokenHash, "token_hash"),
    hexSha256Check("magic_link_tokens", t.ipHmac, "ip_hmac"),
    check(
      "magic_link_tokens_times",
      sql`${t.expiresAt} > ${t.createdAt} AND ${t.expiresAt} <= ${t.createdAt} + interval '1 hour' AND (${t.consumedAt} IS NULL OR ${t.consumedAt} >= ${t.createdAt})`,
    ),
    index("magic_link_tokens_email_idx").on(t.email, t.createdAt),
  ],
);

/**
 * Wrong sign-in codes of one address on one UTC day (ADR-005b §2.2, §4): at most 10. Keyed by the
 * HMAC of the address, computed by the API (never the address). Function only: no runtime role
 * has a grant; `auth_housekeeping()` deletes a day's rows once it is over.
 */
export const signInCodeWrong = pgTable(
  "sign_in_code_wrong",
  {
    addressHmac: text("address_hmac").notNull(),
    day: date("day").notNull(),
    wrong: smallint("wrong").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.addressHmac, t.day] }),
    hexSha256Check("sign_in_code_wrong", t.addressHmac, "address_hmac"),
    check("sign_in_code_wrong_count", sql`${t.wrong} BETWEEN 1 AND 10`),
  ],
);

/**
 * Who a provider says a person is (ADR-011 §2.3): `(provider, subject)`, never the e-mail. Before
 * the tenant, like `people`: no runtime role has a grant; only the sign-in functions touch it.
 */
export const userIdentities = pgTable(
  "user_identities",
  {
    id: pk(),
    personId: uuid("person_id")
      .notNull()
      .references(() => people.id),
    provider: text("provider").notNull(),
    subject: text("subject").notNull(),
    createdAt: tstz("created_at").notNull(),
    lastUsedAt: tstz("last_used_at").notNull(),
  },
  (t) => [
    unique("user_identities_provider_subject_key").on(t.provider, t.subject),
    // One identity of a provider per person: a second subject is refused (ADR-011 §2.3).
    unique("user_identities_person_provider_key").on(t.personId, t.provider),
    check(
      "user_identities_shape",
      sql`${t.provider} IN ('google', 'github') AND ${t.subject} ~ '^[\x21-\x7e]{1,255}$' AND ${t.lastUsedAt} >= ${t.createdAt}`,
    ),
  ],
);

/**
 * One OAuth authorization flow (ADR-011 §2.1). Only the SHA-256 of the `state` is stored. No
 * runtime role has a grant: rows are written and consumed by the functions of the ADR's §2.4.
 * The four tenant columns belong to a `connect` flow (slice 6); a `login` flow is before the
 * tenant and has none.
 */
export const oauthFlows = pgTable(
  "oauth_flows",
  {
    id: pk(),
    purpose: text("purpose").notNull(),
    provider: text("provider").notNull(),
    stateHash: text("state_hash").notNull().unique(),
    ipHmac: text("ip_hmac").notNull(),
    createdAt: tstz("created_at").notNull(),
    expiresAt: tstz("expires_at").notNull(),
    consumedAt: tstz("consumed_at"),
    orgId: uuid("org_id").references(() => organizations.id),
    userId: uuid("user_id").references(() => users.id),
    // No foreign key: sessions are deleted by the retention job and by erasure, and a flow must
    // not hold one back (nor change what TRUNCATE on sessions answers). The connect callback of
    // slice 6 checks in its one statement that this session is still live (ADR-011 §2.5).
    sessionId: uuid("session_id"),
    host: text("host"),
  },
  (t) => [
    hexSha256Check("oauth_flows", t.stateHash, "state_hash"),
    hexSha256Check("oauth_flows", t.ipHmac, "ip_hmac"),
    check(
      "oauth_flows_purpose",
      sql`(${t.purpose} = 'login' AND ${t.provider} IN ('google', 'github') AND ${t.orgId} IS NULL AND ${t.userId} IS NULL AND ${t.sessionId} IS NULL AND ${t.host} IS NULL) OR (${t.purpose} = 'connect' AND ${t.provider} IN ('notion', 'shopify', 'webflow', 'google', 'discord', 'teams') AND ${t.orgId} IS NOT NULL AND ${t.userId} IS NOT NULL AND ${t.sessionId} IS NOT NULL AND CASE ${t.provider} WHEN 'shopify' THEN ${t.host} IS NOT NULL AND ${t.host} ~ '^[a-z0-9][a-z0-9-]{0,59}\\.myshopify\\.com$' WHEN 'google' THEN ${t.host} IS NOT NULL AND octet_length(${t.host}) <= 2048 AND ${t.host} ~ '^(sc-domain:[a-z0-9.-]{1,253}|https://[^[:space:]]+/)$' ELSE ${t.host} IS NULL END) OR (${t.purpose} = 'slack_install' AND ${t.provider} = 'slack' AND ${t.orgId} IS NOT NULL AND ${t.userId} IS NOT NULL AND ${t.sessionId} IS NOT NULL AND ${t.host} IS NULL) OR (${t.purpose} = 'woocommerce_connect' AND ${t.provider} = 'woocommerce' AND ${t.orgId} IS NOT NULL AND ${t.userId} IS NOT NULL AND ${t.sessionId} IS NOT NULL AND ${t.host} IS NOT NULL AND octet_length(${t.host}) <= 200 AND ${t.host} ~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$' AND ${t.host} !~ '\\.(0x[0-9a-f]*|[0-9]+)$')`,
    ),
    check(
      "oauth_flows_times",
      sql`${t.expiresAt} > ${t.createdAt} AND ${t.expiresAt} <= ${t.createdAt} + interval '10 minutes' AND (${t.consumedAt} IS NULL OR ${t.consumedAt} >= ${t.createdAt})`,
    ),
    index("oauth_flows_org_idx").on(t.orgId),
    index("oauth_flows_expires_idx").on(t.expiresAt),
  ],
);

/**
 * A signed-in browser session (ADR-005 §2.3). Only hashes are stored. No runtime role has a grant:
 * rows are read through `resolve_session()` (which needs the secret's hash), ended through
 * `revoke_session()` and created by the sign-in function of the auth role (ADR-005a).
 */
export const sessions = pgTable(
  "sessions",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    personId: uuid("person_id")
      .notNull()
      .references(() => people.id),
    /** Hex SHA-256 of the cookie's random secret. */
    secretHash: text("secret_hash").notNull(),
    /** HMAC of the signing-in IP (never the IP), hex. */
    ipHmac: text("ip_hmac").notNull(),
    createdAt: tstz("created_at").notNull(),
    expiresAt: tstz("expires_at").notNull(),
    revokedAt: tstz("revoked_at"),
    // ADR-041 §2.8 (proposed): the second step that made the session; null when none was passed.
    secondStepAt: tstz("second_step_at"),
    // ADR-041 §2.8: the database time of the sign-in that this session descends from; a client
    // switch copies it. Null for sessions made before it existed.
    signedInAt: tstz("signed_in_at"),
    secondStepVia: text("second_step_via"),
  },
  (t) => [
    hexSha256Check("sessions", t.secretHash, "secret_hash"),
    check(
      "sessions_second_step",
      sql`(${t.secondStepAt} IS NULL) = (${t.secondStepVia} IS NULL) AND (${t.secondStepVia} IS NULL OR ${t.secondStepVia} IN ('app', 'recovery'))`,
    ),
    hexSha256Check("sessions", t.ipHmac, "ip_hmac"),
    // Absolute lifetime, no sliding renewal: at most 8 hours (ADR-005 §2.3).
    check(
      "sessions_times",
      sql`${t.expiresAt} > ${t.createdAt} AND ${t.expiresAt} <= ${t.createdAt} + interval '8 hours' AND (${t.revokedAt} IS NULL OR ${t.revokedAt} >= ${t.createdAt})`,
    ),
    index("sessions_org_idx").on(t.orgId),
    index("sessions_expires_idx").on(t.expiresAt),
  ],
);

export const AUTH_EVENT_KINDS = [
  "account_created",
  "signed_in",
  "signed_out",
  "api_key_created",
  "api_key_revoked",
  "account_locked",
  "account_unlocked",
  "receipt_published",
  "receipt_withdrawn",
  // ADR-005 §12: a client org was added to an account; a session was replaced by one of
  // another client of the same account.
  "client_added",
  "session_client_switched",
  // A person linked by an operator to an existing client org (packages/db/src/ops/link-person.ts):
  // a user created outside sign-up, never an account of its own.
  "user_linked",
  // ADR-041 §3 (proposed): a person's second step, written once per org the person has a user in.
  "two_step_enabled",
  "two_step_disabled",
  "two_step_replaced",
  "two_step_reset",
  "recovery_codes_replaced",
  "recovery_code_used",
  "two_step_required_set",
  "sessions_revoked",
  // ADR-041 §2.4 point 7: the person's daily cap of tries was reached (once per person, org, day).
  "second_step_cap_reached",
] as const;

/**
 * Append-only log of account events (ADR-005 §2.8). A tenant reads its own rows; no runtime role
 * inserts: each row is written by the database function that makes the change it records, in the
 * same transaction (hard rule 3).
 */
export const authEvents = pgTable(
  "auth_events",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    kind: text("kind").notNull(),
    userId: uuid("user_id").references(() => users.id),
    apiKeyId: uuid("api_key_id").references(() => apiKeys.id),
    occurredAt: tstz("occurred_at").notNull(),
    /** On `api_key_created` of a trial key (ADR-005 §10 point 7): when the key expires. */
    keyExpiresAt: tstz("key_expires_at"),
  },
  (t) => [
    oneOf("auth_events", t.kind, "kind", AUTH_EVENT_KINDS),
    check(
      "auth_events_key_expiry_on_create",
      sql`${t.keyExpiresAt} IS NULL OR ${t.kind} = 'api_key_created'`,
    ),
    // An event can be attributed: a sign-in, sign-out, client add or switch, a link and a person's
    // second-step event (ADR-041 §3) name their user, a key event its key.
    check(
      "auth_events_kind_refs",
      sql`(${t.kind} NOT IN ('signed_in', 'signed_out', 'client_added', 'session_client_switched', 'user_linked', 'two_step_enabled', 'two_step_disabled', 'two_step_replaced', 'two_step_reset', 'recovery_codes_replaced', 'recovery_code_used', 'two_step_required_set', 'sessions_revoked', 'second_step_cap_reached') OR ${t.userId} IS NOT NULL) AND (${t.kind} NOT IN ('api_key_created', 'api_key_revoked') OR ${t.apiKeyId} IS NOT NULL)`,
    ),
    index("auth_events_org_idx").on(t.orgId, t.occurredAt),
  ],
);

/**
 * The current policy version of each org: the counter `stamp_policy()` increments under its row
 * lock, and what a new action's `policy_version` must equal. No runtime role has a grant, so no
 * tenant can hold that lock (an advisory lock could be taken by anyone, as 0027 learned).
 */
export const policyHeads = pgTable(
  "policy_heads",
  {
    orgId: uuid("org_id")
      .primaryKey()
      .references(() => organizations.id),
    version: integer("version").notNull(),
  },
  (t) => [check("policy_heads_version_positive", sql`${t.version} >= 1`)],
);

/**
 * One policy document per org, in immutable versions (ADR-008 §2.1). The database assigns the
 * version; a tenant writes only its own org's policy (an agency reads its clients' and writes
 * none); rows are never changed.
 */
export const policies = pgTable(
  "policies",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    /** Assigned by the database: 1, 2, … per org. A supplied value is ignored. */
    version: integer("version").notNull().default(0),
    document: jsonb("document").notNull(),
    /** Hex SHA-256 of the canonical (RFC 8785) document, computed by the server code. */
    documentHash: text("document_hash").notNull(),
    createdByUserId: uuid("created_by_user_id")
      .notNull()
      .references(() => users.id),
    createdAt: createdAt(),
  },
  (t) => [
    unique("policies_org_id_version_key").on(t.orgId, t.version),
    check("policies_version_positive", sql`${t.version} >= 1`),
    check("policies_document_object", sql`jsonb_typeof(${t.document}) = 'object'`),
    // Backstop only: the 64 KiB limit on the canonical form is checked in code.
    check("policies_document_size", sql`pg_column_size(${t.document}) <= 131072`),
    hexSha256Check("policies", t.documentHash, "document_hash"),
  ],
);

/**
 * A short note kept for ever in an append-only row: `kill_switch_note_ok()` of migration 0037
 * (not blank once whitespace, control and invisible characters are removed; bounded; no API key
 * and no long token, issue #298). One rule for both columns and for the setters.
 */
const killSwitchNote = (col: AnyPgColumn, name: string, max: number) =>
  check(
    `kill_switches_${name}_note`,
    sql`${col} IS NULL OR kill_switch_note_ok(${col}, ${sql.raw(String(max))})`,
  );

/**
 * Every change of a kill switch (ADR-008 §2.5), append-only: the state of a switch is its latest
 * row by `seq`. No runtime role inserts: rows are written by `set_kill_switch()` (a user of the
 * session's org) and `set_global_kill_switch()` (the operator) only. A tenant reads the `org`
 * and `api_key` rows of the orgs it can see, never a `global` row, and never the column `seq`:
 * it is one counter for the whole table, so its gaps would count other orgs' and the operator's
 * changes. A tenant session selects the other columns by name and orders by `occurred_at`.
 */
export const killSwitches = pgTable(
  "kill_switches",
  {
    id: pk(),
    seq: bigint("seq", { mode: "bigint" }).generatedAlwaysAsIdentity().unique(),
    scope: text("scope").notNull(),
    /** Null only for `global`. */
    orgId: uuid("org_id").references(() => organizations.id),
    /** Set only for `api_key`: a key of exactly `org_id`. */
    apiKeyId: uuid("api_key_id").references(() => apiKeys.id),
    state: text("state").notNull(),
    actorKind: text("actor_kind").notNull(),
    /** A user of exactly `org_id` (not of its agency). */
    actorUserId: uuid("actor_user_id").references(() => users.id),
    /** Who the operator was; never shown to a tenant. */
    actorLabel: text("actor_label"),
    reason: text("reason").notNull(),
    /** The database clock at the insert, whatever the caller supplied. */
    occurredAt: tstz("occurred_at").notNull().defaultNow(),
  },
  (t) => [
    oneOf("kill_switches", t.scope, "scope", KILL_SWITCH_SCOPES),
    oneOf("kill_switches", t.state, "state", KILL_SWITCH_STATES),
    oneOf("kill_switches", t.actorKind, "actor_kind", KILL_SWITCH_ACTOR_KINDS),
    check(
      "kill_switches_scope_shape",
      sql`CASE ${t.scope}
        WHEN 'global' THEN num_nonnulls(${t.orgId}, ${t.apiKeyId}) = 0 AND ${t.actorKind} = 'operator'
        WHEN 'org' THEN ${t.orgId} IS NOT NULL AND ${t.apiKeyId} IS NULL AND ${t.actorKind} IN ('user', 'operator', 'system')
        WHEN 'api_key' THEN num_nulls(${t.orgId}, ${t.apiKeyId}) = 0 AND ${t.actorKind} IN ('user', 'system')
        ELSE false END`,
    ),
    check(
      "kill_switches_actor_shape",
      sql`CASE ${t.actorKind}
        WHEN 'user' THEN ${t.actorUserId} IS NOT NULL AND ${t.actorLabel} IS NULL
        WHEN 'operator' THEN ${t.actorUserId} IS NULL AND ${t.actorLabel} IS NOT NULL
        WHEN 'system' THEN ${t.actorUserId} IS NULL AND ${t.actorLabel} = 'anomaly'
          AND ${t.state} = 'on' AND ${t.reason} IN ('anomaly:spend_rate', 'anomaly:failure_burst')
        ELSE false END`,
    ),
    killSwitchNote(t.reason, "reason", 500),
    killSwitchNote(t.actorLabel, "actor_label", 200),
    index("kill_switches_switch_seq_idx").on(t.scope, t.orgId, t.apiKeyId, t.seq),
  ],
);

/**
 * The hold rows of the kill switch (ADR-008 §2.5 as amended 30/11 and 1/12): `global`, and
 * `org:<uuid>` per org, created on first use. A setter locks its row FOR UPDATE to commit; a
 * guarded insert keeps `global`, then its org's row, FOR SHARE. Each has a gate row in
 * `kill_switch_gates`. No runtime role has any privilege here, so no session outside the
 * owner's functions can take, hold or see these locks. Rows are never changed or removed.
 */
export const killSwitchLocks = pgTable(
  "kill_switch_locks",
  { scopeKey: text("scope_key").primaryKey() },
  (t) => [
    check(
      "kill_switch_locks_scope_key_format",
      sql`${t.scopeKey} = 'global' OR ${t.scopeKey} ~ '^org:[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'`,
    ),
  ],
);

/**
 * The gate rows of the kill switch, one per hold row of `kill_switch_locks` (migration 0039).
 * PostgreSQL grants a new FOR SHARE while a FOR UPDATE is waiting, so with the hold row alone
 * a setter could be starved. A setter locks its gate FOR UPDATE and keeps it to commit; a
 * guarded insert locks the gate FOR UPDATE and releases it at once, so it queues behind a
 * waiting setter. Same rules as the hold rows: no privilege for any runtime role, never
 * changed or removed.
 */
export const killSwitchGates = pgTable(
  "kill_switch_gates",
  { scopeKey: text("scope_key").primaryKey() },
  (t) => [
    check(
      "kill_switch_gates_scope_key_format",
      sql`${t.scopeKey} = 'global' OR ${t.scopeKey} ~ '^org:[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'`,
    ),
  ],
);

/**
 * Where the worker is in writing the webhook events of one kill switch change (ADR-028 §2.2,
 * amended 18/12): one row per `kill_switches` row, made by `store_kill_switch_events()` and moved
 * only by it, in the transaction that writes a batch of events. `last_org` is the last org of the
 * batch (a global switch is written in ascending org id); `done` closes the switch. It holds org
 * ids, so RLS is on with no policy and no runtime role has any privilege: the function (owner)
 * is the only way in. Neither id has a foreign key on purpose: a reference to an org would take
 * a lock on its row, in an order the erasure of that org does not expect, and one to
 * `kill_switches` would make `TRUNCATE kill_switches` fail on the key before it reaches the
 * append-only trigger that must refuse it.
 */
export const killSwitchEventsProgress = pgTable("kill_switch_events_progress", {
  switchId: uuid("switch_id").primaryKey(),
  lastOrg: uuid("last_org"),
  done: boolean("done").notNull().default(false),
  startedAt: tstz("started_at").notNull().defaultNow(),
});

export const cmsSites = pgTable(
  "cms_sites",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    kind: text("kind").notNull(),
    baseUrl: text("base_url").notNull(),
    /** Name of a server-side secret; never the credential itself. */
    credentialRef: text("credential_ref").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique("cms_sites_org_id_base_url_key").on(t.orgId, t.baseUrl),
    oneOf("cms_sites", t.kind, "kind", ["wordpress"]),
    check("cms_sites_base_url_https", sql`${t.baseUrl} ~ '^https://[^/?#]+(/[^?#]*)?$'`),
  ],
);

/**
 * The WordPress credential of one managed site (issue #130 item 1, ADR-006 §2.2): sealed for
 * exactly its org, its site and the host of its `base_url`, so it opens nowhere else. Written by
 * the operator only; the tenant role has no privilege on the table and reads its own site's row
 * through `cms_site_secret_for()`. Deleted with the account (LEV-010).
 */
export const cmsSiteSecrets = pgTable(
  "cms_site_secrets",
  {
    siteId: uuid("site_id")
      .primaryKey()
      .references(() => cmsSites.id),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    keyId: text("key_id").notNull(),
    nonce: bytea("nonce").notNull(),
    ciphertext: bytea("ciphertext").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    check("cms_site_secrets_key_id", sql`${t.keyId} ~ '^[a-z0-9_-]{1,32}$'`),
    check(
      "cms_site_secrets_sizes",
      sql`octet_length(${t.nonce}) = 12 AND octet_length(${t.ciphertext}) BETWEEN 17 AND 4112`,
    ),
  ],
);

/** Pre-created drafts with known post ids; each is handed to one workflow, once. */
export const cmsDrafts = pgTable(
  "cms_drafts",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    siteId: uuid("site_id")
      .notNull()
      .references(() => cmsSites.id),
    postId: text("post_id").notNull(),
    assignedWorkflowId: uuid("assigned_workflow_id"),
    assignedAt: tstz("assigned_at"),
    createdAt: createdAt(),
  },
  (t) => [
    unique("cms_drafts_site_id_post_id_key").on(t.siteId, t.postId),
    check("cms_drafts_post_id_format", sql`${t.postId} ~ '^[1-9][0-9]{0,18}$'`),
    check(
      "cms_drafts_assignment",
      sql`(${t.assignedWorkflowId} IS NULL) = (${t.assignedAt} IS NULL)`,
    ),
    index("cms_drafts_free_idx").on(t.siteId, t.createdAt),
  ],
);

export const workflows = pgTable(
  "workflows",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    agentId: uuid("agent_id")
      .notNull()
      .references(() => actionAgents.id),
    idempotencyKey: text("idempotency_key").notNull(),
    fingerprint: text("fingerprint").notNull(),
    siteId: uuid("site_id")
      .notNull()
      .references(() => cmsSites.id),
    draftId: uuid("draft_id")
      .notNull()
      .references(() => cmsDrafts.id),
    createdAt: createdAt(),
  },
  (t) => [
    unique("workflows_org_id_agent_id_idempotency_key_key").on(
      t.orgId,
      t.agentId,
      t.idempotencyKey,
    ),
    unique("workflows_draft_id_key").on(t.draftId),
    hexSha256Check("workflows", t.fingerprint, "fingerprint"),
  ],
);

/** ADR-006 §2.1: `<domain>.<verb>`. The list of types lives in the adapter registry, in code. */
export const ACTION_TYPE_PATTERN = "^[a-z][a-z0-9_]{0,31}\\.[a-z][a-z0-9_]{0,63}$";
export const TARGET_KINDS = ["cms_post", "generic"] as const;
export const EXECUTION_MODES = ["managed", "delegated"] as const;
export const EVIDENCE_LEVELS = ["self_reported", "observed", "verified"] as const;
/** ADR-006 §2.6: check names are a registry in code; the database checks the format only. */
export const VERIFICATION_CHECK_PATTERN = "^[a-z][a-z0-9_]{0,63}$";

export const actions = pgTable(
  "actions",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    /** Required for `cms_post`; optional for `generic` (ADR-006 §2.7). */
    workflowId: uuid("workflow_id").references(() => workflows.id),
    /** `<domain>.<verb>`; the database checks the format only (ADR-006 §2.1). */
    type: text("type").notNull(),
    agentId: uuid("agent_id")
      .notNull()
      .references(() => actionAgents.id),
    /**
     * The API key that proposed the action, set from the credential (ADR-008 §2.5): what the
     * `api_key` kill switch covers. A key of this org; immutable. Null on older rows, which
     * only the `org` and `global` switches cover.
     */
    apiKeyId: uuid("api_key_id").references(() => apiKeys.id),
    idempotencyKey: text("idempotency_key").notNull(),
    fingerprint: text("fingerprint").notNull(),
    /** Shape of the target binding, not an adapter name (ADR-006 §2.7). */
    targetKind: text("target_kind").notNull().default("cms_post"),
    /** Who executes (ADR-007 §2.1). Immutable. */
    executionMode: text("execution_mode").notNull().default("managed"),
    /** Derived by the event trigger only (ADR-007 §2.8); null until there is evidence. */
    evidenceLevel: text("evidence_level"),
    /**
     * The policy version that decided this action, and its decision (ADR-008 §2.2). Set at
     * insert, never changed. No policy → null version and REQUIRE_APPROVAL.
     */
    policyVersion: integer("policy_version"),
    policyDecision: text("policy_decision").notNull().default("REQUIRE_APPROVAL"),
    /**
     * The ids of the rules that matched at propose, in the order the evaluation returned them
     * (ADR-008 §2.2, amended 1/12 for issue #526). Set at insert, never changed; empty for a row
     * from before the column, and when no rule matched.
     */
    policyMatchedRules: text("policy_matched_rules")
      .array()
      .notNull()
      .default(sql`'{}'`),
    /**
     * The checks of the adapter's verification plan for the approved snapshot (LEV-013 §5a), in
     * order. Set at insert, never changed. Empty: this action cannot be verified. Null: the
     * rule of 0015 (the two WordPress checks), which is every row from before this column.
     */
    plannedChecks: text("planned_checks").array(),
    // The four CMS columns are set for `cms_post` and null for `generic`.
    siteId: uuid("site_id").references(() => cmsSites.id),
    postId: text("post_id"),
    /** The draft's version (WordPress `modified_gmt`) read at proposal time. */
    draftVersion: text("draft_version"),
    /** Hash of the draft's own title/content when proposed (NFC/LF), independent of its version. */
    sourceDraftDigest: text("source_draft_digest"),
    snapshotSchema: text("snapshot_schema").notNull(),
    snapshotHash: text("snapshot_hash").notNull(),
    expiresAt: tstz("expires_at").notNull(),
    authorizationStatus: text("authorization_status").notNull().default("PENDING"),
    executionStatus: text("execution_status").notNull().default("NOT_STARTED"),
    verificationStatus: text("verification_status").notNull().default("NOT_CHECKED"),
    closedAt: tstz("closed_at"),
    /** Proposed with a sandbox key (ADR-014 §2.1): the key's flag, checked by a trigger. */
    sandbox: boolean("sandbox").notNull().default(false),
    /**
     * The action this one reverses (ADR-020 §2.1): set at insert for an undo, null for every
     * forward action. Same org, scope equal to the original's, checked by insert triggers (0146);
     * immutable (actions_guard).
     */
    undoesActionId: uuid("undoes_action_id").references((): AnyPgColumn => actions.id),
    /**
     * The person who proposed an undo from a session (ADR-020 §2.1), set from the credential;
     * null when the agent proposed it. A user of the same org; immutable. Not signed.
     */
    proposedByUserId: uuid("proposed_by_user_id").references((): AnyPgColumn => users.id),
    createdAt: createdAt(),
  },
  (t) => [
    // ADR-020 §2.1: a person's key lives in its own namespace, `user:<proposed_by_user_id>:<key>`,
    // and an agent's key never starts with `user:`.
    check(
      "actions_idempotency_key_namespace",
      sql`CASE WHEN ${t.proposedByUserId} IS NULL THEN NOT starts_with(${t.idempotencyKey}, 'user:')
        ELSE starts_with(${t.idempotencyKey}, 'user:' || ${t.proposedByUserId}::text || ':') END`,
    ),
    // ADR-020 §2.1: a person proposes only an undo; a forward action has no proposer (C4, #1641).
    check(
      "actions_proposer_only_on_undo",
      sql`${t.proposedByUserId} IS NULL OR ${t.undoesActionId} IS NOT NULL`,
    ),
    // ADR-020 §2.3: at most one live undo per action. Live: still pending, or ran and may have
    // changed the target (execution SUCCEEDED or UNKNOWN).
    uniqueIndex("actions_one_live_undo")
      .on(t.undoesActionId)
      .where(
        sql`${t.undoesActionId} IS NOT NULL
    AND ${t.authorizationStatus} IN ('PENDING', 'AUTHORIZED')
    AND ${t.executionStatus} <> 'FAILED'`,
      ),
    // ADR-014 §2.3: one key under a real and a sandbox key of one agent makes two actions. The
    // name is the one of 0013; 0090 only adds the column.
    unique("actions_org_id_agent_id_idempotency_key_key").on(
      t.orgId,
      t.agentId,
      t.sandbox,
      t.idempotencyKey,
    ),
    check("actions_type_format", sql`${t.type} ~ ${sql.raw(`'${ACTION_TYPE_PATTERN}'`)}`),
    oneOf("actions", t.targetKind, "target_kind", TARGET_KINDS),
    oneOf("actions", t.executionMode, "execution_mode", EXECUTION_MODES),
    oneOf("actions", t.evidenceLevel, "evidence_level", EVIDENCE_LEVELS),
    oneOf("actions", t.policyDecision, "policy_decision", POLICY_DECISIONS),
    // At most 8 names, each a check name (ADR-006 §2.6), no NULL element. Duplicates are
    // refused by the insert trigger (a CHECK cannot count distinct elements).
    check(
      "actions_planned_checks_valid",
      sql`${t.plannedChecks} IS NULL OR (cardinality(${t.plannedChecks}) <= 8
        AND array_position(${t.plannedChecks}, NULL) IS NULL
        AND strpos(array_to_string(${t.plannedChecks}, '|'), ',') = 0
        AND (cardinality(${t.plannedChecks}) = 0
          OR array_to_string(${t.plannedChecks}, ',') ~ '^[a-z][a-z0-9_]{0,63}(,[a-z][a-z0-9_]{0,63})*$'))`,
    ),
    // At most 100 ids (a document has at most 100 rules), each a rule id (api/receipt.ts), no NULL
    // element, no comma inside an id. Same shape check as planned_checks.
    check(
      "actions_policy_matched_rules_valid",
      sql`cardinality(${t.policyMatchedRules}) <= 100
        AND array_position(${t.policyMatchedRules}, NULL) IS NULL
        AND strpos(array_to_string(${t.policyMatchedRules}, '|'), ',') = 0
        AND (cardinality(${t.policyMatchedRules}) = 0
          OR array_to_string(${t.policyMatchedRules}, ',') ~ '^[a-z0-9][a-z0-9_-]{0,63}(,[a-z0-9][a-z0-9_-]{0,63})*$')`,
    ),
    // No policy decided (null version): no rule matched (receipt contract: version null, no rules).
    check(
      "actions_policy_matched_rules_needs_version",
      sql`${t.policyVersion} IS NOT NULL OR cardinality(${t.policyMatchedRules}) = 0`,
    ),
    // An ALLOW or DENY always names the version that produced it.
    check(
      "actions_policy_decision_needs_version",
      sql`${t.policyVersion} IS NOT NULL OR ${t.policyDecision} = 'REQUIRE_APPROVAL'`,
    ),
    // The version exists for exactly this org (null version: no policy decided).
    foreignKey({
      name: "actions_policy_version_fk",
      columns: [t.orgId, t.policyVersion],
      foreignColumns: [policies.orgId, policies.version],
    }),
    // cms_post: workflow and the four CMS columns all set; generic: the four CMS columns all null.
    check(
      "actions_target_shape",
      sql`CASE ${t.targetKind}
        WHEN 'cms_post' THEN num_nulls(${t.workflowId}, ${t.siteId}, ${t.postId}, ${t.draftVersion}, ${t.sourceDraftDigest}) = 0
        WHEN 'generic' THEN num_nonnulls(${t.siteId}, ${t.postId}, ${t.draftVersion}, ${t.sourceDraftDigest}) = 0
        ELSE false END`,
    ),
    // Verification is about an executed effect (issue #193, ADR-007 §2.8): no verification
    // status without execution SUCCEEDED, on any path and for rows that existed before.
    check(
      "actions_verification_needs_execution",
      sql`${t.verificationStatus} = 'NOT_CHECKED' OR ${t.executionStatus} = 'SUCCEEDED'`,
    ),
    // The WordPress path has a dispatch job and attempts; a delegated action has neither.
    check(
      "actions_cms_post_managed",
      sql`${t.targetKind} <> 'cms_post' OR ${t.executionMode} = 'managed'`,
    ),
    oneOf("actions", t.authorizationStatus, "authorization_status", AUTHORIZATION_STATUSES),
    oneOf("actions", t.executionStatus, "execution_status", EXECUTION_STATUSES),
    oneOf("actions", t.verificationStatus, "verification_status", VERIFICATION_STATUSES),
    hexSha256Check("actions", t.fingerprint, "fingerprint"),
    hexSha256Check("actions", t.snapshotHash, "snapshot_hash"),
    hexSha256Check("actions", t.sourceDraftDigest, "source_draft_digest"),
    // One active publish per site/post (ADR-001 §4); "active" = not closed.
    uniqueIndex("actions_one_open_per_post")
      .on(t.siteId, t.postId)
      .where(sql`${t.closedAt} IS NULL`),
    index("actions_workflow_idx").on(t.workflowId),
    // The list of `GET /v1/actions` (api-spec §4.8): an org's actions, newest first, ties by id;
    // ascending, read backwards, so that it matches `ORDER BY created_at DESC, id DESC` exactly.
    index("actions_org_created_idx").on(t.orgId, t.createdAt, t.id),
  ],
);

/** The exact content the approver sees and the worker publishes. Immutable. */
export const actionSnapshots = pgTable(
  "action_snapshots",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    actionId: uuid("action_id")
      .notNull()
      .unique()
      .references(() => actions.id),
    schemaVersion: text("schema_version").notNull(),
    content: jsonb("content").notNull(),
    hash: text("hash").notNull(),
    recordedAt: recordedAt(),
  },
  (t) => [hexSha256Check("action_snapshots", t.hash, "hash")],
);

/** One decision per action, by a real person, on the snapshot hash they saw. */
export const approvals = pgTable(
  "approvals",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    actionId: uuid("action_id")
      .notNull()
      .unique()
      .references(() => actions.id),
    decision: text("decision").notNull(),
    approverUserId: uuid("approver_user_id")
      .notNull()
      .references(() => users.id),
    snapshotHash: text("snapshot_hash").notNull(),
    decidedAt: tstz("decided_at").notNull(),
    recordedAt: recordedAt(),
    /**
     * The approver's role when the decision was made (ADR-017 §2.6, §2.7), set by the insert
     * trigger of 0110 from the `users` row, whatever the caller passes. Rows before 0110: `owner`.
     */
    approverRole: text("approver_role").notNull().default("owner"),
  },
  (t) => [
    oneOf("approvals", t.decision, "decision", ["approve", "reject"]),
    oneOf("approvals", t.approverRole, "approver_role", ["approver", "admin", "owner"]),
    hexSha256Check("approvals", t.snapshotHash, "snapshot_hash"),
  ],
);

/** The ledger of state changes; inserting one applies it to `actions` (migration 0013). */
export const actionEvents = pgTable(
  "action_events",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    actionId: uuid("action_id")
      .notNull()
      .references(() => actions.id),
    /** 1, 2, 3… per action, set by the trigger. */
    seq: integer("seq").notNull().default(0),
    axis: text("axis").notNull(),
    fromStatus: text("from_status").notNull(),
    toStatus: text("to_status").notNull(),
    actorKind: text("actor_kind").notNull(),
    actorId: uuid("actor_id"),
    source: text("source").notNull(),
    reason: text("reason"),
    data: jsonb("data").notNull().default({}),
    occurredAt: tstz("occurred_at").notNull(),
    recordedAt: recordedAt(),
  },
  (t) => [
    unique("action_events_action_id_seq_key").on(t.actionId, t.seq),
    oneOf("action_events", t.axis, "axis", ACTION_EVENT_AXES),
    oneOf("action_events", t.actorKind, "actor_kind", ACTOR_KINDS),
    // The anomaly scan (0058) reads the executions that ended badly in the last minutes.
    index("action_events_bad_end_idx")
      .on(t.recordedAt, t.orgId)
      .where(sql`${t.axis} = 'execution' AND ${t.toStatus} IN ('FAILED', 'UNKNOWN')`),
    // The receipt builder reads an action's latest verification event (0116). This index pins that
    // read to that one event, whatever the statistics say (0130).
    index("action_events_verification_by_action")
      .on(t.actionId, t.seq)
      .where(sql`${t.axis} = 'verification'`),
    check("action_events_actor", sql`(${t.actorKind} = 'system') = (${t.actorId} IS NULL)`),
  ],
);

/** Internal job queue (ADR-001 §6). Changed only through claim/finish functions. */
export const jobs = pgTable(
  "jobs",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    kind: text("kind").notNull(),
    actionId: uuid("action_id")
      .notNull()
      .references(() => actions.id),
    status: text("status").notNull().default("queued"),
    runAfter: tstz("run_after").notNull(),
    leaseUntil: tstz("lease_until"),
    /** New on every claim; a worker must present it (fencing, ADR-001a). */
    claimToken: uuid("claim_token"),
    claims: integer("claims").notNull().default(0),
    createdAt: createdAt(),
  },
  (t) => [
    oneOf("jobs", t.kind, "kind", JOB_KINDS),
    oneOf("jobs", t.status, "status", JOB_STATUSES),
    check(
      "jobs_lease",
      sql`(${t.status} = 'claimed') = (${t.leaseUntil} IS NOT NULL) AND (${t.status} = 'claimed') = (${t.claimToken} IS NOT NULL)`,
    ),
    uniqueIndex("jobs_one_open_per_action_kind")
      .on(t.actionId, t.kind)
      .where(
        sql`${t.status} IN ('queued', 'claimed') AND ${t.kind} NOT IN ('receipt_sign', 'receipt_resign')`,
      ),
    // ADR-018a §2.5: a claimed signing job and one queued behind it may coexist.
    uniqueIndex("jobs_one_queued_receipt_job")
      .on(t.actionId, t.kind)
      .where(sql`${t.status} = 'queued' AND ${t.kind} IN ('receipt_sign', 'receipt_resign')`),
    index("jobs_due_idx").on(t.status, t.runAfter),
    // 0119: the receipt reason asks whether one action has a signing job pending; without this the
    // lookup walks every open job (no other index covers claimed signing jobs by action).
    index("jobs_receipt_open_by_action")
      .on(t.actionId)
      .where(
        sql`${t.status} IN ('queued', 'claimed') AND ${t.kind} IN ('receipt_sign', 'receipt_resign')`,
      ),
  ],
);

/** One row per publish attempt, written before the CMS call (ADR-001 §6). */
export const VERIFICATION_CHECKS = ["rest_readback", "public_url"] as const;
export const VERIFICATION_RESULTS = ["pass", "fail", "unknown"] as const;
export const ADDRESS_CLASSES = ["public", "dev_allowed"] as const;

/**
 * One row per check per verifier run (LEV-003 spec §3, ADR-001 §8). Append-only; evidence holds
 * no secret and no page body. The verification event of the run cites these rows' ids.
 */
export const verificationResults = pgTable(
  "verification_results",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    actionId: uuid("action_id")
      .notNull()
      .references(() => actions.id),
    jobId: uuid("job_id"),
    check: text("check").notNull(),
    result: text("result").notNull(),
    /** public_url only: whether the page was reached on a public or a dev-allowed address. */
    addressClass: text("address_class"),
    evidence: jsonb("evidence").notNull(),
    checkedAt: tstz("checked_at").notNull(),
    recordedAt: recordedAt(),
    /**
     * The connector account a `connector_read` was made with (ADR-037 §2): of the row's org (trigger),
     * null on every other check and on rows written before it existed. Set once, by record_verification.
     */
    connectorAccountId: uuid("connector_account_id").references(() => connectorAccounts.id),
  },
  (t) => [
    check(
      "verification_results_account_connector_read",
      sql`${t.connectorAccountId} IS NULL OR ${t.check} = 'connector_read'`,
    ),
    check(
      "verification_results_check_format",
      sql`${t.check} ~ ${sql.raw(`'${VERIFICATION_CHECK_PATTERN}'`)}`,
    ),
    oneOf("verification_results", t.result, "result", VERIFICATION_RESULTS),
    check(
      "verification_results_address_class_known",
      sql`${t.addressClass} IS NULL OR ${t.addressClass} IN ('public', 'dev_allowed')`,
    ),
    index("verification_results_action_idx").on(t.actionId, t.recordedAt),
  ],
);

export const publishAttempts = pgTable(
  "publish_attempts",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    actionId: uuid("action_id")
      .notNull()
      .references(() => actions.id),
    attemptNo: integer("attempt_no").notNull(),
    siteId: uuid("site_id")
      .notNull()
      .references(() => cmsSites.id),
    postId: text("post_id").notNull(),
    snapshotHash: text("snapshot_hash").notNull(),
    startedAt: tstz("started_at").notNull(),
    recordedAt: recordedAt(),
  },
  (t) => [
    unique("publish_attempts_action_id_attempt_no_key").on(t.actionId, t.attemptNo),
    check("publish_attempts_attempt_no_positive", sql`${t.attemptNo} >= 1`),
    hexSha256Check("publish_attempts", t.snapshotHash, "snapshot_hash"),
    index("publish_attempts_post_idx").on(t.siteId, t.postId),
  ],
);

// ---------------------------------------------------------------------------------------------
// LEV-004b-1a (ADR-004, ADR-004a §1): versioned prices. Money is bigint micro-units of one
// currency (numeric, integer-checked).

/** Versioned price table: reference data, append-only, no RLS (ADR-004a §1). */
export const priceVersions = pgTable(
  "price_versions",
  {
    id: text("id").primaryKey(),
    provider: text("provider").notNull(),
    model: text("model").notNull(),
    currency: text("currency").notNull(),
    effectiveFrom: tstz("effective_from").notNull(),
    sourceUrl: text("source_url").notNull(),
    checkedAt: tstz("checked_at").notNull(),
    checkedBy: text("checked_by").notNull(),
    /** Set by the database (trigger), whatever the caller sends: the insert's transaction time. */
    recordedAt: recordedAt(),
    /**
     * Set by the database (trigger): the top-level transaction id that created the version
     * (`pg_current_xact_id()`, the same inside savepoints, unique per transaction). Tiers are
     * accepted only in that transaction — the version is sealed at commit (ADR-004a §1).
     */
    createdXact: text("created_xact")
      .notNull()
      .default(sql`(pg_current_xact_id())::text`),
  },
  (t) => [
    unique("price_versions_model_from_key").on(t.provider, t.model, t.effectiveFrom),
    oneOf("price_versions", t.provider, "provider", ["anthropic"]),
    check("price_versions_currency_code", sql`${t.currency} ~ '^[A-Z]{3}$'`),
    check("price_versions_source_https", sql`${t.sourceUrl} LIKE 'https://%'`),
    check("price_versions_named", sql`${t.model} <> '' AND ${t.checkedBy} <> ''`),
  ],
);

/** One row per prompt-length tier; exactly one unbounded tier per version. */
export const priceTiers = pgTable(
  "price_tiers",
  {
    id: pk(),
    priceVersionId: text("price_version_id")
      .notNull()
      .references(() => priceVersions.id),
    /** Inclusive upper bound of the prompt length; null = no bound. */
    maxPromptTokens: integer("max_prompt_tokens"),
    inputMicrosPerMtok: bigNumeric("input_micros_per_mtok").notNull(),
    outputMicrosPerMtok: bigNumeric("output_micros_per_mtok").notNull(),
    recordedAt: recordedAt(),
  },
  (t) => [
    unique("price_tiers_version_bound_key").on(t.priceVersionId, t.maxPromptTokens),
    uniqueIndex("price_tiers_one_unbounded")
      .on(t.priceVersionId)
      .where(sql`${t.maxPromptTokens} IS NULL`),
    integerCheck("price_tiers", t.inputMicrosPerMtok, "input_micros_per_mtok"),
    integerCheck("price_tiers", t.outputMicrosPerMtok, "output_micros_per_mtok"),
    check(
      "price_tiers_bound_positive",
      sql`${t.maxPromptTokens} IS NULL OR ${t.maxPromptTokens} > 0`,
    ),
    // NaN and Infinity pass an integer check; refuse them explicitly (finite, ≥ 0).
    check(
      "price_tiers_prices_nonnegative",
      sql`${t.inputMicrosPerMtok} >= 0 AND ${t.outputMicrosPerMtok} >= 0
        AND ${t.inputMicrosPerMtok} < 'Infinity' AND ${t.outputMicrosPerMtok} < 'Infinity'`,
    ),
  ],
);

// LEV-004b-1a2 (ADR-004a §4): budgets, operator data.
/** One budget per client org, currency and period (calendar month, UTC). */
export const budgets = pgTable(
  "budgets",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    currency: text("currency").notNull(),
    limitMicros: bigNumeric("limit_micros").notNull(),
    period: text("period").notNull().default("month"),
    /** Set with an overage; only the operator role clears it (ADR-004a §4). */
    blockedAt: tstz("blocked_at"),
    blockedReason: text("blocked_reason"),
    /** The org's sandbox budget (ADR-014 §2.2): holds sandbox actions only, never read as real. */
    sandbox: boolean("sandbox").notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [
    // The name is the one of 0017; 0090 adds the column: one real and one sandbox row.
    unique("budgets_org_currency_period_key").on(t.orgId, t.currency, t.period, t.sandbox),
    integerCheck("budgets", t.limitMicros, "limit_micros"),
    check(
      "budgets_limit_nonnegative",
      sql`${t.limitMicros} >= 0 AND ${t.limitMicros} < 'Infinity'`,
    ),
    oneOf("budgets", t.period, "period", ["month"]),
    check("budgets_currency_code", sql`${t.currency} ~ '^[A-Z]{3}$'`),
    check("budgets_block_reason", sql`(${t.blockedAt} IS NULL) = (${t.blockedReason} IS NULL)`),
  ],
);

// LEV-004b-1b (ADR-004a §2, §6): model operations, capped at the documented ceiling.
// Reservations and the reserve step: 0019. The cost axis (cost_events): 0020.

/**
 * The documented limits of a model (ADR-004a §6), reference data like price_versions: written
 * only by migrations, append-only. The reservation bound is the context window, not a count.
 */
export const modelLimits = pgTable(
  "model_limits",
  {
    provider: text("provider").notNull(),
    model: text("model").notNull(),
    contextWindowTokens: integer("context_window_tokens").notNull(),
    maxOutputTokens: integer("max_output_tokens").notNull(),
    sourceUrl: text("source_url").notNull(),
    checkedAt: tstz("checked_at").notNull(),
    recordedAt: recordedAt(),
  },
  (t) => [
    primaryKey({ columns: [t.provider, t.model] }),
    check("model_limits_positive", sql`${t.contextWindowTokens} > 0 AND ${t.maxOutputTokens} > 0`),
    check("model_limits_source_https", sql`${t.sourceUrl} LIKE 'https://%'`),
  ],
);

/**
 * Last heartbeat of each worker process (LEV-005 §1.6, issue #192). No tenant data and no
 * `org_id`; the runtime role has no grant on it and goes through `worker_heartbeat()` /
 * `latest_worker_heartbeat()`.
 */
export const workerHeartbeats = pgTable(
  "worker_heartbeats",
  {
    workerId: text("worker_id").primaryKey(),
    releaseSha: text("release_sha").notNull(),
    seenAt: tstz("seen_at").notNull(),
  },
  (t) => [
    check(
      "worker_heartbeats_worker_id_format",
      sql`${t.workerId} ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'`,
    ),
    check(
      "worker_heartbeats_release_sha_format",
      sql`${t.releaseSha} = 'dev' OR ${t.releaseSha} ~ '^[0-9a-f]{7,40}$'`,
    ),
    index("worker_heartbeats_seen_at_idx").on(t.seenAt),
  ],
);

export const COST_STATUSES = ["RESERVED", "PENDING", "METERED", "RECONCILED", "RELEASED"] as const;

/**
 * One cost operation, capped before it runs. `generate`: one model call of a workflow (ADR-001 §4,
 * spec §2). `action`: the hold of one delegated action, in the budget's currency, with the
 * customer's estimate as its cap (ADR-007 §2.6, LEV-012 S4, migration 0050); provider, model,
 * price version and token limits apply to `generate` only.
 */
export const modelOperations = pgTable(
  "model_operations",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    workflowId: uuid("workflow_id").references(() => workflows.id),
    kind: text("kind").notNull().default("generate"),
    provider: text("provider"),
    model: text("model"),
    priceVersionId: text("price_version_id").references(() => priceVersions.id),
    /** Input tokens the cap was computed for: an upper bound of the billable input. */
    maxInputTokens: integer("max_input_tokens"),
    maxOutputTokens: integer("max_output_tokens"),
    /** `generate`: the cap, > 0. `action`: the estimate, ≥ 0 ("0" is explicit). */
    costCapMicros: bigNumeric("cost_cap_micros").notNull(),
    providerRequestId: text("provider_request_id"),
    /** Mirrors the reservation; changed only through cost_events. */
    costStatus: text("cost_status").notNull().default("RESERVED"),
    overEstimate: boolean("over_estimate").notNull().default(false),
    createdAt: createdAt(),
    /** `action` only: the delegated action this operation holds for. Immutable. */
    actionId: uuid("action_id").references(() => actions.id),
    /** `action` only: the currency of the estimate. Immutable. */
    currency: text("currency"),
  },
  (t) => [
    unique("model_operations_workflow_kind_key").on(t.workflowId, t.kind),
    uniqueIndex("model_operations_provider_request_key")
      .on(t.provider, t.providerRequestId)
      .where(sql`${t.providerRequestId} IS NOT NULL`),
    uniqueIndex("model_operations_action_key")
      .on(t.actionId)
      .where(sql`${t.actionId} IS NOT NULL`),
    oneOf("model_operations", t.kind, "kind", ["generate", "action"]),
    oneOf("model_operations", t.costStatus, "cost_status", COST_STATUSES),
    integerCheck("model_operations", t.costCapMicros, "cost_cap_micros"),
    check(
      "model_operations_shape",
      sql`(${t.kind} = 'generate' AND ${t.workflowId} IS NOT NULL AND ${t.provider} IS NOT NULL
          AND ${t.model} IS NOT NULL AND ${t.priceVersionId} IS NOT NULL
          AND ${t.maxInputTokens} IS NOT NULL AND ${t.maxOutputTokens} IS NOT NULL
          AND ${t.actionId} IS NULL AND ${t.currency} IS NULL)
        OR (${t.kind} = 'action' AND ${t.actionId} IS NOT NULL AND ${t.currency} IS NOT NULL
          AND ${t.currency} ~ '^[A-Z]{3}$'
          AND ${t.workflowId} IS NULL AND ${t.provider} IS NULL AND ${t.model} IS NULL
          AND ${t.priceVersionId} IS NULL AND ${t.maxInputTokens} IS NULL
          AND ${t.maxOutputTokens} IS NULL AND ${t.providerRequestId} IS NULL)`,
    ),
    check(
      "model_operations_sizes",
      sql`${t.costCapMicros} < 'Infinity'
        AND ((${t.kind} = 'generate' AND ${t.maxInputTokens} > 0 AND ${t.maxOutputTokens} > 0
            AND ${t.costCapMicros} > 0)
          OR (${t.kind} = 'action' AND ${t.costCapMicros} >= 0))`,
    ),
  ],
);
/** The amount held on a budget for one operation; status changes only via cost_events. */
export const costReservations = pgTable(
  "cost_reservations",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    budgetId: uuid("budget_id")
      .notNull()
      .references(() => budgets.id),
    operationId: uuid("operation_id")
      .notNull()
      .unique()
      .references(() => modelOperations.id),
    amountMicros: bigNumeric("amount_micros").notNull(),
    status: text("status").notNull().default("RESERVED"),
    expiresAt: tstz("expires_at").notNull(),
    releasedAt: tstz("released_at"),
    createdAt: createdAt(),
  },
  (t) => [
    integerCheck("cost_reservations", t.amountMicros, "amount_micros"),
    check(
      "cost_reservations_amount_nonnegative",
      sql`${t.amountMicros} >= 0 AND ${t.amountMicros} < 'Infinity'`,
    ),
    oneOf("cost_reservations", t.status, "status", COST_STATUSES),
    check(
      "cost_reservations_released",
      sql`(${t.status} = 'RELEASED') = (${t.releasedAt} IS NOT NULL)`,
    ),
    check(
      "cost_reservations_times",
      sql`${t.expiresAt} > ${t.createdAt} AND ${t.expiresAt} < 'infinity'
        AND (${t.releasedAt} IS NULL OR ${t.releasedAt} >= ${t.createdAt})`,
    ),
    index("cost_reservations_budget_idx").on(t.budgetId, t.status),
    index("cost_reservations_created_idx").on(t.createdAt),
  ],
);

// LEV-004b-1c (ADR-004a §2): the cost axis, migration 0020.
/** Append-only log of the cost axis (ADR-004a §2). */
export const costEvents = pgTable(
  "cost_events",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    operationId: uuid("operation_id")
      .notNull()
      .references(() => modelOperations.id),
    /** 1, 2, 3… per operation, set by the trigger. */
    seq: integer("seq").notNull().default(0),
    fromStatus: text("from_status").notNull(),
    toStatus: text("to_status").notNull(),
    reason: text("reason"),
    data: jsonb("data").notNull().default({}),
    occurredAt: tstz("occurred_at").notNull(),
    recordedAt: recordedAt(),
    /** ADR-004b §3: who decided. `user` only for an operator settling an unknown outcome. */
    actorKind: text("actor_kind").notNull().default("system"),
    actorUserId: uuid("actor_user_id").references(() => users.id),
  },
  (t) => [
    unique("cost_events_operation_seq_key").on(t.operationId, t.seq),
    oneOf("cost_events", t.actorKind, "actor_kind", ["system", "user"]),
    check(
      "cost_events_actor_user",
      sql`(${t.actorKind} = 'user') = (${t.actorUserId} IS NOT NULL)`,
    ),
    oneOf("cost_events", t.fromStatus, "from_status", COST_STATUSES),
    oneOf("cost_events", t.toStatus, "to_status", COST_STATUSES),
  ],
);

// LEV-004b-2 (ADR-004b §1): usage once per provider request id; exact cost entries.
export const COST_ENTRY_KINDS = ["metered", "reconciled", "adjustment", "overage"] as const;

export const USAGE_SOURCES = ["provider", "self_reported"] as const;
/** The most self-reported usage items one `action` operation takes (ADR-007 §2.6). */
export const REPORTED_USAGE_MAX_ITEMS = 50;

/**
 * Usage of one request, recorded once. `provider`: what the provider returned for a `generate`
 * operation (tokens; one row per operation; the request id is unique for the provider).
 * `self_reported` (LEV-012 S6): what the customer's executor reported for an `action` operation
 * (an amount in the operation's currency; the request id is unique for the org and provider).
 */
export const usageRecords = pgTable(
  "usage_records",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    operationId: uuid("operation_id")
      .notNull()
      .references(() => modelOperations.id),
    provider: text("provider").notNull(),
    providerRequestId: text("provider_request_id").notNull(),
    inputTokens: integer("input_tokens"),
    outputTokens: integer("output_tokens"),
    recordedAt: recordedAt(),
    /** The writing transaction (pg_current_xact_id), set by the database: same-transaction evidence. */
    createdXact: text("created_xact")
      .notNull()
      .default(sql`(pg_current_xact_id())::text`),
    source: text("source", { enum: USAGE_SOURCES }).notNull().default("provider"),
    amountMicros: bigNumeric("amount_micros"),
  },
  (t) => [
    uniqueIndex("usage_records_provider_request_key")
      .on(t.provider, t.providerRequestId)
      .where(sql`${t.source} = 'provider'`),
    uniqueIndex("usage_records_operation_key")
      .on(t.operationId)
      .where(sql`${t.source} = 'provider'`),
    uniqueIndex("usage_records_org_reported_key")
      .on(t.orgId, t.provider, t.providerRequestId)
      .where(sql`${t.source} = 'self_reported'`),
    index("usage_records_operation_idx").on(t.operationId),
    check(
      "usage_records_tokens",
      sql`${t.inputTokens} >= 0 AND ${t.outputTokens} >= 0 AND btrim(${t.providerRequestId}) <> ''`,
    ),
    check("usage_records_source_known", sql`${t.source} IN ('provider', 'self_reported')`),
    check(
      "usage_records_source_shape",
      sql`(${t.source} = 'provider' AND ${t.inputTokens} IS NOT NULL AND ${t.outputTokens} IS NOT NULL AND ${t.amountMicros} IS NULL) OR (${t.source} = 'self_reported' AND ${t.inputTokens} IS NULL AND ${t.outputTokens} IS NULL AND ${t.amountMicros} IS NOT NULL AND btrim(${t.provider}) <> '')`,
    ),
    check(
      "usage_records_amount_micros_integer",
      sql`${t.amountMicros} >= 0 AND ${t.amountMicros} = trunc(${t.amountMicros}) AND ${t.amountMicros} <= 9223372036854775807`,
    ),
  ],
);

export const COST_ALERT_KINDS = [
  "usage_mismatch",
  "unsettled_report",
  "usage_held_elsewhere",
] as const;

/**
 * Something about cost that a person must look at (ADR-004b §2): today only `usage_mismatch`,
 * usage that arrived again for a recorded request id with other numbers. Append-only; written
 * by the write paths, read by the tenant.
 */
export const costAlerts = pgTable(
  "cost_alerts",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    operationId: uuid("operation_id")
      .notNull()
      .references(() => modelOperations.id),
    kind: text("kind", { enum: COST_ALERT_KINDS }).notNull(),
    data: jsonb("data").notNull().default({}),
    recordedAt: recordedAt(),
  },
  (t) => [
    index("cost_alerts_org_idx").on(t.orgId, t.recordedAt),
    check(
      "cost_alerts_kind_known",
      sql`${t.kind} IN ('usage_mismatch', 'unsettled_report', 'usage_held_elsewhere')`,
    ),
  ],
);

/** Exact cost entries of an operation (ADR-004a §7): numerator and reduced denominator. */
export const costEntries = pgTable(
  "cost_entries",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    operationId: uuid("operation_id")
      .notNull()
      .references(() => modelOperations.id),
    kind: text("kind").notNull(),
    amountNum: bigNumeric("amount_num").notNull(),
    amountDen: bigNumeric("amount_den").notNull(),
    currency: text("currency").notNull(),
    /** Usage record id, billing reference or operator decision id. */
    sourceRef: text("source_ref").notNull(),
    /** Reconciled only: the billing source's level (e.g. day, project). */
    level: text("level"),
    occurredAt: tstz("occurred_at").notNull(),
    recordedAt: recordedAt(),
    /** The writing transaction (pg_current_xact_id), set by the database: same-transaction evidence. */
    createdXact: text("created_xact")
      .notNull()
      .default(sql`(pg_current_xact_id())::text`),
  },
  (t) => [
    unique("cost_entries_operation_kind_source_key").on(t.operationId, t.kind, t.sourceRef),
    index("cost_entries_recorded_idx").on(t.recordedAt),
    oneOf("cost_entries", t.kind, "kind", COST_ENTRY_KINDS),
    ...rationalChecks("cost_entries", "amount", t.amountNum, t.amountDen),
    check(
      "cost_entries_amount_canonical",
      sql`${t.amountNum} BETWEEN -9223372036854775808 AND 9223372036854775807
        AND ${t.amountDen} <= 9223372036854775807
        AND ((${t.amountNum} = 0 AND ${t.amountDen} = 1)
          OR (${t.amountNum} <> 0 AND gcd(${t.amountNum}, ${t.amountDen}) = 1))`,
    ),
    check("cost_entries_currency_code", sql`${t.currency} ~ '^[A-Z]{3}$'`),
    check("cost_entries_level", sql`(${t.kind} = 'reconciled') = (${t.level} IS NOT NULL)`),
    // The receipt contract's token (api-spec §4.9, issue #283): a stored level always fits it.
    check(
      "cost_entries_level_shape",
      sql`${t.level} IS NULL OR ${t.level} ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$'`,
    ),
    check(
      "cost_entries_text",
      sql`btrim(${t.sourceRef}) <> '' AND (${t.level} IS NULL OR btrim(${t.level}) <> '')`,
    ),
  ],
);

/**
 * A budget's spent of one UTC month as a running total (ADR-004c §2.1): the value the scan of the
 * reserve step computed before its floor at 0, kept by `cost_entries_month_spent` in each entry's
 * own transaction. A projection, rebuildable from `cost_entries`; no role but the owner writes it.
 */
export const budgetSpentMonths = pgTable(
  "budget_spent_months",
  {
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    budgetId: uuid("budget_id")
      .notNull()
      .references(() => budgets.id),
    /** The first day of the UTC month. */
    month: date("month", { mode: "string" }).notNull(),
    spentNum: bigNumeric("spent_num").notNull(),
    spentDen: bigNumeric("spent_den").notNull(),
    updatedAt: tstz("updated_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: "budget_spent_months_pk", columns: [t.budgetId, t.month] }),
    ...rationalChecks("budget_spent_months", "spent", t.spentNum, t.spentDen),
    // Reduced, as cost_entries, but with no bigint bound: a month's sum may exceed it (§2.1).
    check(
      "budget_spent_months_spent_reduced",
      sql`(${t.spentNum} = 0 AND ${t.spentDen} = 1) OR (${t.spentNum} <> 0 AND gcd(${t.spentNum}, ${t.spentDen}) = 1)`,
    ),
    check("budget_spent_months_first_day", sql`extract(day FROM ${t.month}) = 1`),
    index("budget_spent_months_org_idx").on(t.orgId),
  ],
);

// LEV-012 S5 (ADR-007 §2.3–§2.4, docs/lev-012/spec.md §7): migration 0052.
/** The longest life of an execution token, in seconds (ADR-007 §2.3). */
export const EXECUTION_TOKEN_MAX_TTL_SECONDS = 600;
/**
 * The attempt record of a delegated execution: one row per action, ever. Written only by
 * `issue_execution_token`; the runtime role reads its org's rows without `token_hash` and never
 * inserts, updates or deletes. The token itself is never stored.
 */
export const executionTokens = pgTable(
  "execution_tokens",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    actionId: uuid("action_id")
      .notNull()
      .unique()
      .references(() => actions.id),
    /** The approved snapshot the token is bound to: the action's, copied by the database. */
    snapshotHash: text("snapshot_hash").notNull(),
    reservationId: uuid("reservation_id")
      .notNull()
      .references(() => costReservations.id),
    /** The agent key that asked for the token. */
    apiKeyId: uuid("api_key_id")
      .notNull()
      .references(() => apiKeys.id),
    kid: text("kid").notNull(),
    /** sha256 of the token, hex. Not readable by the runtime role. */
    tokenHash: text("token_hash").notNull().unique(),
    idempotencyKey: text("idempotency_key").notNull(),
    issuedAt: tstz("issued_at").notNull(),
    expiresAt: tstz("expires_at").notNull(),
    /** Set once by the result report that consumes the token (S7). */
    redeemedAt: tstz("redeemed_at"),
    /** Set once when a kill switch covering the token is turned on. */
    revokedAt: tstz("revoked_at"),
    createdXact: text("created_xact")
      .notNull()
      .default(sql`(pg_current_xact_id())::text`),
  },
  (t) => [
    check(
      "execution_tokens_hashes",
      sql`${t.snapshotHash} ~ '^[0-9a-f]{64}$' AND ${t.tokenHash} ~ '^[0-9a-f]{64}$'`,
    ),
    check("execution_tokens_kid", sql`${t.kid} ~ '^[A-Za-z0-9_-]{1,64}$'`),
    check(
      "execution_tokens_idempotency_key",
      sql`length(${t.idempotencyKey}) BETWEEN 1 AND 255 AND btrim(${t.idempotencyKey}) <> ''`,
    ),
    check(
      "execution_tokens_lifetime",
      sql`${t.expiresAt} = date_trunc('second', ${t.expiresAt}) AND ${t.expiresAt} > ${t.issuedAt}
        AND ${t.expiresAt} <= ${t.issuedAt} + interval '600 seconds'`,
    ),
    check(
      "execution_tokens_ends",
      sql`(${t.redeemedAt} IS NULL OR ${t.redeemedAt} >= ${t.issuedAt})
        AND (${t.revokedAt} IS NULL OR ${t.revokedAt} >= ${t.issuedAt})`,
    ),
    index("execution_tokens_org_live_idx")
      .on(t.orgId, t.expiresAt)
      .where(sql`${t.redeemedAt} IS NULL AND ${t.revokedAt} IS NULL`),
  ],
);

// LEV-012 S7 (ADR-007 §2.5): what the customer's executor said happened, once per action.
export const REPORT_OUTCOMES = ["succeeded", "failed", "unknown"] as const;
export const REPORT_COST_STATES = ["reported", "unknown"] as const;

/**
 * The result report of a delegated action: one row per action, append-only, written only by
 * `report_execution_result` in one transaction with the token's redemption, the execution event
 * and the cost settlement. `late`: the token had expired or was revoked when the report came.
 */
export const executionReports = pgTable(
  "execution_reports",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    actionId: uuid("action_id")
      .notNull()
      .unique()
      .references(() => actions.id),
    tokenId: uuid("token_id")
      .notNull()
      .references(() => executionTokens.id),
    apiKeyId: uuid("api_key_id")
      .notNull()
      .references(() => apiKeys.id),
    outcome: text("outcome", { enum: REPORT_OUTCOMES }).notNull(),
    externalActionId: text("external_action_id"),
    costState: text("cost_state", { enum: REPORT_COST_STATES }).notNull(),
    /** Per reported item, in order: provider, provider_request_id, status (recorded | duplicate | unsettled). */
    usageResult: jsonb("usage_result").notNull().default([]),
    late: boolean("late").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    /** Hex SHA-256 of the canonical request body: tells a replay from another report. */
    fingerprint: text("fingerprint").notNull(),
    reportedAt: tstz("reported_at").notNull(),
    /** The writing transaction, set by the database: same-transaction evidence of the event. */
    createdXact: text("created_xact")
      .notNull()
      .default(sql`(pg_current_xact_id())::text`),
  },
  (t) => [
    index("execution_reports_org_idx").on(t.orgId, t.reportedAt),
    check(
      "execution_reports_outcome_known",
      sql`${t.outcome} IN ('succeeded', 'failed', 'unknown')`,
    ),
    check("execution_reports_cost_state_known", sql`${t.costState} IN ('reported', 'unknown')`),
    check("execution_reports_fingerprint_hex", sql`${t.fingerprint} ~ '^[0-9a-f]{64}$'`),
    check(
      "execution_reports_texts",
      sql`btrim(${t.idempotencyKey}) <> '' AND length(${t.idempotencyKey}) <= 255 AND (${t.externalActionId} IS NULL OR (btrim(${t.externalActionId}) <> '' AND length(${t.externalActionId}) <= 255))`,
    ),
  ],
);

export const OBSERVATION_RESULTS = ["present", "not_seen", "inconclusive"] as const;

/**
 * One row per read-only observation of a delegated action whose execution is UNKNOWN
 * (ADR-007 §2.4 item 1, docs/lev-013/spec.md §5c). Written by the reconcile job; append-only.
 * `UNKNOWN → SUCCEEDED` with source `reconcile` needs a `present` row of the same transaction.
 * The evidence is the evidence of the check that was run: no secret, no body.
 */
export const actionObservations = pgTable(
  "action_observations",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    actionId: uuid("action_id")
      .notNull()
      .references(() => actions.id),
    /** The reconcile job that made the read. */
    jobId: uuid("job_id")
      .notNull()
      .references(() => jobs.id),
    check: text("check").notNull(),
    result: text("result").notNull(),
    addressClass: text("address_class"),
    evidence: jsonb("evidence").notNull(),
    checkedAt: tstz("checked_at").notNull(),
    recordedAt: recordedAt(),
    /** The writing transaction, set by the database: same-transaction evidence of the event. */
    createdXact: text("created_xact")
      .notNull()
      .default(sql`(pg_current_xact_id())::text`),
  },
  (t) => [
    index("action_observations_action_idx").on(t.actionId, t.recordedAt),
    unique("action_observations_job_unique").on(t.jobId),
    check(
      "action_observations_check_format",
      sql`${t.check} ~ ${sql.raw(`'${VERIFICATION_CHECK_PATTERN}'`)}`,
    ),
    oneOf("action_observations", t.result, "result", OBSERVATION_RESULTS),
    check(
      "action_observations_address_class_known",
      sql`${t.addressClass} IS NULL OR ${t.addressClass} IN ('public', 'dev_allowed')`,
    ),
    check(
      "action_observations_present_has_address",
      sql`${t.result} <> 'present' OR ${t.addressClass} IS NOT NULL`,
    ),
  ],
);

// LEV-019 (docs/debut/f4-anomaly-kill-switch-spec.md; ADR-008 §2.5a): migration 0058.
export const ANOMALY_RULES = [
  "spend_rate",
  "failure_burst",
  "overage",
  /** ADR-009 §2.6 (migration 0062): alert only, written with the report; never turns a switch on. */
  "x402_report_mismatch",
] as const;
export type AnomalyRule = (typeof ANOMALY_RULES)[number];

/**
 * The anomaly rules of an org (spec §3): one mutable row, written only by
 * `set_anomaly_settings()` as a user of the org; every change appends to
 * `anomaly_settings_events`. An org without a row has the column defaults (spec §8, D1 and D2).
 */
export const anomalySettings = pgTable(
  "anomaly_settings",
  {
    orgId: uuid("org_id")
      .primaryKey()
      .references(() => organizations.id),
    spendRateEnabled: boolean("spend_rate_enabled").notNull().default(true),
    /** Per cent of the budget's monthly limit, spent or held within 60 minutes. */
    spendRateThreshold: integer("spend_rate_threshold").notNull().default(50),
    spendRateAutoSwitch: boolean("spend_rate_auto_switch").notNull().default(false),
    failureBurstEnabled: boolean("failure_burst_enabled").notNull().default(true),
    /** Actions of one key that ended FAILED or UNKNOWN within 15 minutes. */
    failureBurstThreshold: integer("failure_burst_threshold").notNull().default(5),
    failureBurstAutoSwitch: boolean("failure_burst_auto_switch").notNull().default(true),
    overageEnabled: boolean("overage_enabled").notNull().default(true),
    updatedAt: tstz("updated_at").notNull().defaultNow(),
  },
  (t) => [
    check("anomaly_settings_spend_rate_threshold", sql`${t.spendRateThreshold} BETWEEN 1 AND 100`),
    check(
      "anomaly_settings_failure_burst_threshold",
      sql`${t.failureBurstThreshold} BETWEEN 1 AND 1000`,
    ),
  ],
);

/** Every change of `anomaly_settings`, append-only: who, when and the values set. */
export const anomalySettingsEvents = pgTable(
  "anomaly_settings_events",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    /** A user of exactly `org_id`. */
    actorUserId: uuid("actor_user_id")
      .notNull()
      .references(() => users.id),
    settings: jsonb("settings").notNull(),
    recordedAt: recordedAt(),
  },
  (t) => [
    index("anomaly_settings_events_org_idx").on(t.orgId, t.recordedAt),
    check("anomaly_settings_events_object", sql`jsonb_typeof(${t.settings}) = 'object'`),
  ],
);

/**
 * A rule of spec §2 was met (append-only; written only by `scan_anomalies()`). Counts and ids
 * only. `kill_switch_id`: the `system` switch row this alert turned on, in the same
 * transaction, or null (alert only, or a switch was already on).
 */
export const anomalyAlerts = pgTable(
  "anomaly_alerts",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    rule: text("rule").notNull(),
    /** The subject of `failure_burst`; for `x402_report_mismatch` the key that sent the report. */
    apiKeyId: uuid("api_key_id").references(() => apiKeys.id),
    /** `x402_report_mismatch` only: the action whose report named another party or asset. */
    actionId: uuid("action_id").references(() => actions.id),
    /** The subject of `spend_rate` and `overage`. */
    budgetId: uuid("budget_id").references(() => budgets.id),
    windowStart: tstz("window_start").notNull(),
    windowEnd: tstz("window_end").notNull(),
    /** A count; for `spend_rate` the whole per cent reached (rounded down). */
    observed: integer("observed").notNull(),
    threshold: integer("threshold").notNull(),
    /** `spend_rate` only: held plus spent in the window, rounded up to a micro-unit. */
    observedMicros: bigNumeric("observed_micros"),
    limitMicros: bigNumeric("limit_micros"),
    /**
     * No foreign key: one would make TRUNCATE of `kill_switches` fail on the reference before
     * its append-only trigger answers. The same-org trigger checks the row exists in this org.
     */
    killSwitchId: uuid("kill_switch_id"),
    /** The scope of that switch, kept here: a tenant does not read `system` switch rows. */
    switchScope: text("switch_scope"),
    recordedAt: recordedAt(),
  },
  (t) => [
    index("anomaly_alerts_org_idx").on(t.orgId, t.recordedAt),
    index("anomaly_alerts_key_idx").on(t.apiKeyId, t.recordedAt),
    index("anomaly_alerts_budget_idx").on(t.budgetId, t.rule, t.recordedAt),
    oneOf("anomaly_alerts", t.rule, "rule", ANOMALY_RULES),
    check(
      "anomaly_alerts_subject",
      sql`CASE ${t.rule}
        WHEN 'failure_burst' THEN ${t.apiKeyId} IS NOT NULL AND ${t.budgetId} IS NULL
        WHEN 'x402_report_mismatch' THEN ${t.apiKeyId} IS NOT NULL AND ${t.budgetId} IS NULL
        ELSE ${t.apiKeyId} IS NULL AND ${t.budgetId} IS NOT NULL END`,
    ),
    check(
      "anomaly_alerts_action",
      sql`(${t.rule} = 'x402_report_mismatch') = (${t.actionId} IS NOT NULL)`,
    ),
    check(
      "anomaly_alerts_micros",
      sql`(${t.rule} = 'spend_rate') = (${t.observedMicros} IS NOT NULL) AND (${t.rule} = 'spend_rate') = (${t.limitMicros} IS NOT NULL)`,
    ),
    integerCheck("anomaly_alerts", t.observedMicros, "observed_micros"),
    integerCheck("anomaly_alerts", t.limitMicros, "limit_micros"),
    check(
      "anomaly_alerts_counts",
      sql`${t.observed} >= 0 AND ${t.threshold} >= 1 AND ${t.windowEnd} > ${t.windowStart}`,
    ),
    check(
      "anomaly_alerts_switch_scope",
      sql`CASE WHEN ${t.killSwitchId} IS NULL THEN ${t.switchScope} IS NULL
        ELSE ${t.switchScope} = CASE ${t.rule} WHEN 'failure_burst' THEN 'api_key' ELSE 'org' END END`,
    ),
    check(
      "anomaly_alerts_no_switch_for_overage",
      sql`${t.rule} NOT IN ('overage', 'x402_report_mismatch') OR ${t.killSwitchId} IS NULL`,
    ),
  ],
);

/**
 * One row per org, created on first use: a scan locks it FOR UPDATE (SKIP LOCKED) while it
 * evaluates the org, so two scans never write the same alert. No runtime role has any
 * privilege here.
 */
export const anomalyLocks = pgTable("anomaly_locks", {
  orgId: uuid("org_id")
    .primaryKey()
    .references(() => organizations.id),
});

// F1 connectors (docs/debut/f1-connectors-spec.md §5, §5a; issue #789): migration 0059.
export const CONNECTOR_PROVIDERS = [
  "stripe",
  "shopify",
  "notion",
  "gmail",
  "slack",
  "webflow",
  "search_console",
  "hubspot",
  "airtable",
  "mailchimp",
  "discord",
  "teams",
  "woocommerce",
] as const;
export type ConnectorProvider = (typeof CONNECTOR_PROVIDERS)[number];

/** The Shopify read handles an account may hold (F1 §5c point 1). */
export const SHOPIFY_READ_SCOPES = ["read_orders", "read_products", "read_content"] as const;
export type ShopifyReadScope = (typeof SHOPIFY_READ_SCOPES)[number];

/**
 * A customer's read-only account at a provider (spec §5). Written only by
 * `connect_connector_account()` and `revoke_connector_account()` as a user of exactly the org.
 * One live account per org and provider; a revoked row stays as history.
 */
export const connectorAccounts = pgTable(
  "connector_accounts",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    provider: text("provider").notNull(),
    label: text("label").notNull(),
    /** The per-customer provider host (the Shopify shop); null for every other provider. */
    host: text("host"),
    /** `connector/<id>`: a name, never a secret (hard rule 16). */
    credentialRef: text("credential_ref").notNull(),
    createdByUserId: uuid("created_by_user_id")
      .notNull()
      .references(() => users.id),
    createdAt: createdAt(),
    revokedAt: tstz("revoked_at"),
    revokedByUserId: uuid("revoked_by_user_id").references(() => users.id),
    /**
     * Shopify only (F1 §5c): the read handles granted at connect, of `SHOPIFY_READ_SCOPES`. Null
     * or empty means no scope. Null for every other provider.
     */
    readScopes: text("read_scopes").array(),
    /**
     * Search Console only (ADR-011b §2.5): when Google refused the stored grant. Set once by
     * `mark_connector_needs_reconnect()`; a marked account is not read again, the person revokes it
     * and connects anew.
     */
    needsReconnectAt: tstz("needs_reconnect_at"),
    /**
     * HubSpot and Mailchimp only (connector set B): the provider's own account id (the HubSpot
     * portal, the Mailchimp account), as the API proved it at connect. Null for every other provider.
     */
    providerAccountId: text("provider_account_id"),
    /**
     * Airtable and Mailchimp only (connector set B): the objects the person allowed at connect (Airtable
     * bases, Mailchimp audiences). A read names one of these or is `account_mismatch`. Set only at
     * connect; to change it the person revokes and connects anew. Null for every other provider.
     */
    allowedObjectIds: text("allowed_object_ids").array(),
    /**
     * Teams and Discord only (ADR-030 D-t5, ADR-029 D-d4): `moved` when the account's last team, or
     * its guild, was moved to another org by that org's connect; it is then revoked by no person.
     * Null otherwise.
     */
    revokedReason: text("revoked_reason"),
  },
  (t) => [
    // One live account per org and provider. Search Console: one per site (ADR-011b §2.5); Discord
    // and Teams: one per guild or tenant (ADR-029 §2.4, ADR-030 §2.4); WooCommerce: one per store
    // (ADR-011c §2 item 3), with no uniqueness of a store across orgs.
    uniqueIndex("connector_accounts_live_unique")
      .on(t.orgId, t.provider)
      .where(
        sql`${t.revokedAt} IS NULL AND ${t.provider} NOT IN ('search_console', 'discord', 'teams', 'woocommerce')`,
      ),
    uniqueIndex("connector_accounts_live_site_unique")
      .on(t.orgId, t.provider, t.host)
      .where(
        sql`${t.revokedAt} IS NULL AND ${t.provider} IN ('search_console', 'discord', 'teams', 'woocommerce')`,
      ),
    // A Discord guild is bound to one org at a time, across orgs (ADR-029 §2.3).
    uniqueIndex("connector_accounts_discord_guild_unique")
      .on(t.provider, t.host)
      .where(sql`${t.revokedAt} IS NULL AND ${t.provider} = 'discord'`),
    unique("connector_accounts_credential_ref_unique").on(t.credentialRef),
    // the target of connector_account_objects' same-tenant key (issue #1570 C)
    unique("connector_accounts_id_org_provider_host").on(t.id, t.orgId, t.provider, t.host),
    oneOf("connector_accounts", t.provider, "provider", CONNECTOR_PROVIDERS),
    check(
      "connector_accounts_label",
      sql`char_length(${t.label}) BETWEEN 1 AND 80 AND ${t.label} !~ '[[:cntrl:]]' AND btrim(${t.label}) <> ''`,
    ),
    check(
      "connector_accounts_host",
      sql`CASE ${t.provider} WHEN 'shopify'
        THEN ${t.host} IS NOT NULL AND ${t.host} ~ '^[a-z0-9][a-z0-9-]{0,59}\\.myshopify\\.com$'
        WHEN 'search_console'
        THEN ${t.host} IS NOT NULL AND octet_length(${t.host}) <= 2048 AND ${t.host} ~ '^(sc-domain:[a-z0-9.-]{1,253}|https://[^[:space:]]+/)$'
        WHEN 'mailchimp'
        THEN ${t.host} IS NOT NULL AND ${t.host} ~ '^[a-z]{2,3}[0-9]{1,2}\\.api\\.mailchimp\\.com$'
        WHEN 'discord'
        THEN ${t.host} IS NOT NULL AND ${t.host} ~ '^[0-9]{17,20}$'
        WHEN 'teams'
        THEN ${t.host} IS NOT NULL AND ${t.host} ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        WHEN 'woocommerce'
        THEN ${t.host} IS NOT NULL AND octet_length(${t.host}) <= 200 AND ${t.host} ~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$' AND ${t.host} !~ '\\.(0x[0-9a-f]*|[0-9]+)$'
        ELSE ${t.host} IS NULL END`,
    ),
    check(
      "connector_accounts_provider_account_id",
      sql`CASE ${t.provider} WHEN 'hubspot'
        THEN ${t.providerAccountId} IS NOT NULL AND ${t.providerAccountId} ~ '^[0-9]{1,20}$'
        WHEN 'mailchimp'
        THEN ${t.providerAccountId} IS NOT NULL AND ${t.providerAccountId} ~ '^[0-9a-z]{1,64}$'
        ELSE ${t.providerAccountId} IS NULL END`,
    ),
    check(
      "connector_accounts_allowed_object_ids",
      sql`CASE ${t.provider} WHEN 'airtable'
        THEN connector_ids_ok(${t.allowedObjectIds}, '^app[A-Za-z0-9]{14}$', 50)
        WHEN 'mailchimp'
        THEN connector_ids_ok(${t.allowedObjectIds}, '^[0-9a-z]{1,20}$', 20)
        ELSE ${t.allowedObjectIds} IS NULL END`,
    ),
    check("connector_accounts_ref", sql`${t.credentialRef} = 'connector/' || ${t.id}::text`),
    check(
      "connector_accounts_needs_reconnect",
      sql`${t.needsReconnectAt} IS NULL OR ${t.provider} = 'search_console'`,
    ),
    check(
      "connector_accounts_read_scopes",
      sql`${t.readScopes} IS NULL OR (${t.provider} = 'shopify' AND ${t.readScopes} <@ ARRAY['read_orders', 'read_products', 'read_content']::text[] AND cardinality(${t.readScopes}) <= 3)`,
    ),
    // live: neither; revoked: by a person, or (Teams, Discord) moved away with no person (D-t5, D-d4)
    check(
      "connector_accounts_revoked",
      sql`(${t.revokedAt} IS NULL AND ${t.revokedByUserId} IS NULL AND ${t.revokedReason} IS NULL)
        OR (${t.revokedAt} IS NOT NULL AND ${t.revokedByUserId} IS NOT NULL AND ${t.revokedReason} IS NULL)
        OR (${t.revokedAt} IS NOT NULL AND ${t.revokedByUserId} IS NULL AND ${t.revokedReason} = 'moved' AND ${t.provider} IN ('teams', 'discord'))`,
    ),
  ],
);

/**
 * The sealed secret of a live account (spec §5a.2): AES-256-GCM, tag appended. The row is deleted
 * at revoke. The tenant role has no SELECT: `connector_secret_for()` is the only read.
 */
export const connectorSecrets = pgTable(
  "connector_secrets",
  {
    accountId: uuid("account_id")
      .primaryKey()
      .references(() => connectorAccounts.id),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    keyId: text("key_id").notNull(),
    nonce: bytea("nonce").notNull(),
    ciphertext: bytea("ciphertext").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    check("connector_secrets_key_id", sql`${t.keyId} ~ '^[a-z0-9_-]{1,32}$'`),
    check(
      "connector_secrets_sizes",
      sql`octet_length(${t.nonce}) = 12 AND octet_length(${t.ciphertext}) BETWEEN 17 AND 4112`,
    ),
  ],
);

/**
 * WooCommerce only (ADR-011c §2 item 1; issue #1669 part B): the store's read key, sealed, between
 * the store's sessionless callback and the person's return. One row per `woocommerce_connect`
 * flow at most, of the flow's org. No runtime role has a grant: written by
 * `woocommerce_store_pending()`, read once and deleted by the return functions, and deleted by the
 * purge of stale flows (`woocommerce_purge_pending()`, run by every start and by
 * `auth_housekeeping()`) ten minutes after it was written, or with its flow.
 */
export const connectorPendingSecrets = pgTable(
  "connector_pending_secrets",
  {
    flowId: uuid("flow_id")
      .primaryKey()
      .references(() => oauthFlows.id, { onDelete: "cascade" }),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    keyId: text("key_id").notNull(),
    nonce: bytea("nonce").notNull(),
    ciphertext: bytea("ciphertext").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    check("connector_pending_secrets_key_id", sql`${t.keyId} ~ '^[a-z0-9_-]{1,32}$'`),
    check(
      "connector_pending_secrets_sizes",
      sql`octet_length(${t.nonce}) = 12 AND octet_length(${t.ciphertext}) BETWEEN 17 AND 4112`,
    ),
    index("connector_pending_secrets_created_idx").on(t.createdAt),
  ],
);

/**
 * Teams only (ADR-030 §2.4; issue #1570): the teams a Teams account is bound to, each live under one
 * org at a time across orgs. Written only by `connect_connector_binding()`; a row is released, never
 * deleted, when its account is revoked (an erasure deletes it). The tenant role reads its own rows.
 */
export const connectorAccountObjects = pgTable(
  "connector_account_objects",
  {
    accountId: uuid("account_id").notNull(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    provider: text("provider").notNull(),
    host: text("host").notNull(),
    /** The team id, a lower-case GUID, as the API proved the connecting person owns it. */
    objectId: text("object_id").notNull(),
    createdAt: createdAt(),
    releasedAt: tstz("released_at"),
    /** `revoked`: its account was revoked; `moved`: its owner connected it in another org (D-t5). */
    releasedReason: text("released_reason"),
  },
  (t) => [
    primaryKey({ name: "connector_account_objects_pk", columns: [t.accountId, t.objectId] }),
    foreignKey({
      name: "connector_account_objects_account_fk",
      columns: [t.accountId, t.orgId, t.provider, t.host],
      foreignColumns: [
        connectorAccounts.id,
        connectorAccounts.orgId,
        connectorAccounts.provider,
        connectorAccounts.host,
      ],
    }),
    // one live binding of a team, across orgs (ADR-030 §2.3)
    uniqueIndex("connector_account_objects_live_unique")
      .on(t.provider, t.host, t.objectId)
      .where(sql`${t.releasedAt} IS NULL`),
    index("connector_account_objects_org_idx").on(t.orgId),
    check("connector_account_objects_provider", sql`${t.provider} = 'teams'`),
    check(
      "connector_account_objects_object",
      sql`${t.objectId} ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'`,
    ),
    check(
      "connector_account_objects_released",
      sql`${t.releasedAt} IS NULL OR ${t.releasedAt} >= ${t.createdAt}`,
    ),
    check(
      "connector_account_objects_released_reason",
      sql`(${t.releasedAt} IS NULL AND ${t.releasedReason} IS NULL)
        OR (${t.releasedAt} IS NOT NULL AND ${t.releasedReason} IN ('revoked', 'moved'))`,
    ),
  ],
);

/**
 * One provider object verifies at most one action per org (spec §4a.3, §5a.3). Written only by
 * the trigger of `verification_results` for a `connector_read` row that passed; append-only.
 */
export const connectorEvidenceKeys = pgTable(
  "connector_evidence_keys",
  {
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    provider: text("provider").notNull(),
    objectId: text("object_id").notNull(),
    actionId: uuid("action_id")
      .notNull()
      .references(() => actions.id),
    verificationResultId: uuid("verification_result_id")
      .notNull()
      .references(() => verificationResults.id),
    recordedAt: recordedAt(),
  },
  (t) => [
    primaryKey({
      name: "connector_evidence_keys_pk",
      columns: [t.orgId, t.provider, t.objectId],
    }),
    index("connector_evidence_keys_action_idx").on(t.actionId),
    oneOf("connector_evidence_keys", t.provider, "provider", CONNECTOR_PROVIDERS),
    check(
      "connector_evidence_keys_object",
      sql`char_length(${t.objectId}) BETWEEN 1 AND 300 AND ${t.objectId} !~ '[[:cntrl:]]'`,
    ),
  ],
);

// x402 wallet limits (ADR-009 §2.4; docs/debut/f6-x402-wallet-limit-spec.md): migration 0060.
// Amounts are atomic units of the row's asset (`atomicNumeric`), never cost and never money.
export const WALLET_SPEND_EVENT_KINDS = ["HELD", "SPENT", "RELEASED"] as const;
export type WalletSpendEventKind = (typeof WALLET_SPEND_EVENT_KINDS)[number];

const EVM = "'^0x[0-9a-f]{40}$'";
const walletKeyChecks = (
  table: string,
  t: { network: AnyPgColumn; asset: AnyPgColumn; wallet: AnyPgColumn },
) => [
  check(`${table}_network`, sql`${t.network} ~ '^[-a-z0-9]{3,8}:[-_a-zA-Z0-9]{1,32}$'`),
  check(`${table}_asset`, sql`${t.asset} ~ ${sql.raw(EVM)}`),
  check(`${table}_wallet`, sql`${t.wallet} ~ ${sql.raw(EVM)}`),
];

/**
 * What a person allowed one wallet to pay, per (org, network, asset, wallet). Written only by
 * `set_wallet_limit()` as a user of exactly the org; never deleted (a wallet is closed by zero
 * limits). A null limit is "no limit of that kind"; null recipients is "any recipient".
 */
export const walletLimits = pgTable(
  "wallet_limits",
  {
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    network: text("network").notNull(),
    asset: text("asset").notNull(),
    wallet: text("wallet").notNull(),
    maxPerPayment: atomicNumeric("max_per_payment"),
    maxPerDay: atomicNumeric("max_per_day"),
    maxPerMonth: atomicNumeric("max_per_month"),
    allowedRecipients: text("allowed_recipients").array(),
    updatedAt: tstz("updated_at").notNull().defaultNow(),
    updatedByUserId: uuid("updated_by_user_id")
      .notNull()
      .references(() => users.id),
    /** The row's own counter (ADR-009a §2.1): 1 when created, +1 on every save. */
    version: integer("version").notNull().default(1),
  },
  (t) => [
    primaryKey({ name: "wallet_limits_pk", columns: [t.orgId, t.network, t.asset, t.wallet] }),
    check("wallet_limits_version", sql`${t.version} >= 1`),
    ...walletKeyChecks("wallet_limits", t),
    check(
      "wallet_limits_not_negative",
      sql`coalesce(${t.maxPerPayment}, 0) >= 0 AND coalesce(${t.maxPerDay}, 0) >= 0 AND coalesce(${t.maxPerMonth}, 0) >= 0`,
    ),
    check(
      "wallet_limits_recipients",
      sql`${t.allowedRecipients} IS NULL OR cardinality(${t.allowedRecipients}) = 0
        OR (cardinality(${t.allowedRecipients}) <= 100 AND array_ndims(${t.allowedRecipients}) = 1
          AND array_to_string(${t.allowedRecipients}, ',', '?') ~ '^0x[0-9a-f]{40}(,0x[0-9a-f]{40})*$')`,
    ),
  ],
);

/** One row per call of `set_wallet_limit()`, with the values before and after; append-only. */
export const walletLimitEvents = pgTable(
  "wallet_limit_events",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    network: text("network").notNull(),
    asset: text("asset").notNull(),
    wallet: text("wallet").notNull(),
    /** A user of exactly `org_id`. */
    actorUserId: uuid("actor_user_id")
      .notNull()
      .references(() => users.id),
    /** Null the first time a wallet gets limits. */
    before: jsonb("before"),
    after: jsonb("after").notNull(),
    recordedAt: recordedAt(),
  },
  (t) => [
    index("wallet_limit_events_wallet_idx").on(t.orgId, t.network, t.asset, t.wallet, t.recordedAt),
    foreignKey({
      name: "wallet_limit_events_wallet_fk",
      columns: [t.orgId, t.network, t.asset, t.wallet],
      foreignColumns: [
        walletLimits.orgId,
        walletLimits.network,
        walletLimits.asset,
        walletLimits.wallet,
      ],
    }),
    check(
      "wallet_limit_events_objects",
      sql`jsonb_typeof(${t.after}) = 'object' AND (${t.before} IS NULL OR jsonb_typeof(${t.before}) = 'object')`,
    ),
  ],
);

/**
 * One row per `x402.payment` action that passed the check of `wallet_hold()`; append-only. The
 * amount counts in `counted_day` (the UTC day of the hold, database clock) and never moves. Its
 * state is in `wallet_spend_events`.
 */
export const walletSpend = pgTable(
  "wallet_spend",
  {
    actionId: uuid("action_id")
      .primaryKey()
      .references(() => actions.id),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    network: text("network").notNull(),
    asset: text("asset").notNull(),
    wallet: text("wallet").notNull(),
    payTo: text("pay_to").notNull(),
    /** The approved amount, greater than zero. */
    amount: atomicNumeric("amount").notNull(),
    countedDay: date("counted_day").notNull(),
    /** The three limits at the hold and what was left of the day and month after it. */
    limitSnapshot: jsonb("limit_snapshot").notNull(),
    heldAt: tstz("held_at").notNull().defaultNow(),
  },
  (t) => [
    index("wallet_spend_wallet_day_idx").on(t.orgId, t.network, t.asset, t.wallet, t.countedDay),
    foreignKey({
      name: "wallet_spend_wallet_fk",
      columns: [t.orgId, t.network, t.asset, t.wallet],
      foreignColumns: [
        walletLimits.orgId,
        walletLimits.network,
        walletLimits.asset,
        walletLimits.wallet,
      ],
    }),
    ...walletKeyChecks("wallet_spend", t),
    check("wallet_spend_pay_to", sql`${t.payTo} ~ ${sql.raw(EVM)}`),
    check("wallet_spend_amount_positive", sql`${t.amount} > 0`),
    check("wallet_spend_snapshot_object", sql`jsonb_typeof(${t.limitSnapshot}) = 'object'`),
  ],
);

/**
 * `HELD` with the row, then at most one of `SPENT` (with `counted_amount`, never below the
 * approved amount) or `RELEASED`; append-only, written only by `wallet_hold()` and the trigger
 * `wallet_settle()` on the action's events.
 */
export const walletSpendEvents = pgTable(
  "wallet_spend_events",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    actionId: uuid("action_id")
      .notNull()
      .references(() => walletSpend.actionId),
    kind: text("kind").notNull(),
    countedAmount: atomicNumeric("counted_amount"),
    recordedAt: recordedAt(),
  },
  (t) => [
    uniqueIndex("wallet_spend_events_held_unique")
      .on(t.actionId)
      .where(sql`${t.kind} = 'HELD'`),
    uniqueIndex("wallet_spend_events_end_unique")
      .on(t.actionId)
      .where(sql`${t.kind} <> 'HELD'`),
    oneOf("wallet_spend_events", t.kind, "kind", WALLET_SPEND_EVENT_KINDS),
    check(
      "wallet_spend_events_counted",
      sql`(${t.kind} = 'SPENT') = (${t.countedAmount} IS NOT NULL) AND coalesce(${t.countedAmount}, 1) > 0`,
    ),
  ],
);

/**
 * What the agent said it paid (ADR-009 §2.6), one row per result report of an `x402.payment`
 * that carried the block; append-only, written only by the trigger of `execution_reports`.
 * Stored as reported: the network and the asset may be outside the closed list. `mismatch` names
 * the fields that differ from the approved payment.
 */
export const x402Reports = pgTable(
  "x402_reports",
  {
    reportId: uuid("report_id")
      .primaryKey()
      .references(() => executionReports.id),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    actionId: uuid("action_id")
      .notNull()
      .unique()
      .references(() => actions.id),
    network: text("network").notNull(),
    asset: text("asset").notNull(),
    payer: text("payer").notNull(),
    payTo: text("pay_to").notNull(),
    amount: atomicNumeric("amount").notNull(),
    transaction: text("transaction").notNull(),
    mismatch: text("mismatch").array().notNull(),
    recordedAt: recordedAt(),
  },
  (t) => [
    check("x402_reports_network", sql`${t.network} ~ '^[-a-z0-9]{3,8}:[-_a-zA-Z0-9]{1,32}$'`),
    check(
      "x402_reports_addresses",
      sql`${t.asset} ~ ${sql.raw(EVM)} AND ${t.payer} ~ ${sql.raw(EVM)} AND ${t.payTo} ~ ${sql.raw(EVM)}`,
    ),
    check(
      "x402_reports_amount",
      sql`${t.amount} >= 0 AND ${t.amount} <= 115792089237316195423570985008687907853269984665640564039457584007913129639935`,
    ),
    check("x402_reports_transaction", sql`${t.transaction} ~ '^[\x21-\x7e]{1,255}$'`),
    check(
      "x402_reports_mismatch",
      sql`${t.mismatch} <@ ARRAY['network', 'asset', 'payer', 'pay_to', 'amount']`,
    ),
  ],
);

/* ---- VAT information on the receipt (ADR-012 §2.3; migration 0063) ---- */

export const VAT_CHECK_RESULTS = [
  "valid",
  "invalid",
  "unavailable",
  "invalid_format",
  "not_supported",
] as const;

/**
 * One row per VIES attempt for an action; append-only, written only by `vat_info_store()`. Holds
 * no VAT number (it is in the snapshot only) and nothing VIES says about the trader.
 */
export const vatChecks = pgTable(
  "vat_checks",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    actionId: uuid("action_id")
      .notNull()
      .references(() => actions.id),
    attempt: integer("attempt").notNull(),
    result: text("result").notNull(),
    checkedAt: tstz("checked_at").notNull(),
    /** Null for a check without a requester (Levyrail has no VAT number). */
    consultationNumber: text("consultation_number"),
    recordedAt: recordedAt(),
  },
  (t) => [
    unique("vat_checks_action_id_attempt_key").on(t.actionId, t.attempt),
    oneOf("vat_checks", t.result, "result", VAT_CHECK_RESULTS),
    check("vat_checks_attempt_positive", sql`${t.attempt} >= 1`),
    check(
      "vat_checks_consultation_number",
      sql`${t.consultationNumber} IS NULL OR ${t.consultationNumber} ~ '^[\x21-\x7e]{1,64}$'`,
    ),
  ],
);

/**
 * The VAT information of an action, versioned (1, 2, … per action); append-only, written only by
 * `vat_info_store()`. Every version of an action has the same `as_of` (its settlement time) and
 * the same rates snapshot; the receipt reads the highest version.
 */
export const vatInfoBlocks = pgTable(
  "vat_info_blocks",
  {
    actionId: uuid("action_id")
      .notNull()
      .references(() => actions.id),
    version: integer("version").notNull(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    /** The `VatInfo` of the contract, as the pure package made it. */
    block: jsonb("block").notNull(),
    asOf: tstz("as_of").notNull(),
    ratesSnapshotId: text("rates_snapshot_id").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.actionId, t.version] }),
    check("vat_info_blocks_version_positive", sql`${t.version} >= 1`),
    check("vat_info_blocks_block_object", sql`jsonb_typeof(${t.block}) = 'object'`),
    check("vat_info_blocks_rates_snapshot_id", sql`${t.ratesSnapshotId} ~ '^[\x21-\x7e]{1,128}$'`),
  ],
);

/**
 * The operator's record of an erasure (docs/lev-010/spec-erasure.md §5): who asked, for which
 * person and orgs, and the counts per class. Append-only, written only by `erase_account()`; no
 * runtime role has any grant, so no tenant reads it. Holds a hash of the address, never the address.
 */
export const erasureRequests = pgTable(
  "erasure_requests",
  {
    id: pk(),
    personId: uuid("person_id")
      .notNull()
      .references(() => people.id),
    orgIds: uuid("org_ids").array().notNull(),
    emailSha256: text("email_sha256").notNull(),
    requestedBy: text("requested_by").notNull(),
    reason: text("reason").notNull(),
    counts: jsonb("counts").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    check("erasure_requests_org_ids", sql`cardinality(${t.orgIds}) >= 1`),
    check("erasure_requests_email_sha256", sql`${t.emailSha256} ~ '^[0-9a-f]{64}$'`),
    check("erasure_requests_requested_by", sql`kill_switch_note_ok(${t.requestedBy}, 200)`),
    check("erasure_requests_reason", sql`kill_switch_note_ok(${t.reason}, 200)`),
    check("erasure_requests_counts", sql`jsonb_typeof(${t.counts}) = 'object'`),
  ],
);

/**
 * The marker of an erased org (ADR-010 §2.1): one row per org whose content was erased. The
 * tombstone value is not a marker (a customer can propose it); this row is. Insert-only, written
 * only by `erase_account()`; a tenant reads its own row (the receipt's `erased_at`).
 */
export const orgContentErasures = pgTable("org_content_erasures", {
  orgId: uuid("org_id")
    .primaryKey()
    .references(() => organizations.id),
  erasedAt: tstz("erased_at").notNull(),
  erasureRequestId: uuid("erasure_request_id")
    .notNull()
    .references(() => erasureRequests.id),
});

/**
 * Erasure lock rows (ADR-010 §2.8 point 1, the pattern of ADR-008 §2.5): one gate row and one
 * hold row per org, created with the org. A writer of content passes the gate (FOR UPDATE,
 * released at once) and keeps the hold row FOR SHARE to commit; `erasure_lock()` keeps the gate,
 * then takes the hold row FOR UPDATE. No privilege for any runtime role; never changed or removed.
 */
export const erasureGates = pgTable("erasure_gates", { orgId: uuid("org_id").primaryKey() });
export const erasureHolds = pgTable("erasure_holds", {
  orgId: uuid("org_id").primaryKey(),
  /**
   * Set once, with the org's marker row. A change of the hold row is what a writer with an older
   * snapshot (REPEATABLE READ) runs into when it locks the row: a serialization failure, never
   * a marker it cannot see.
   */
  erased: boolean("erased").notNull().default(false),
});

/**
 * The content columns erasure may replace by their tombstone (ADR-010 §2.1, §2.3): the one
 * catalog both `reject_append_only_change()` (what change it lets through) and
 * `erasure_redact()` (what it replaces) read. `kind`: `plain` (`{"erased":true}` or `erased`),
 * or a tombstone a constraint of the column needs (`id`, `url`, `name`, `event`). Written by
 * migrations only; append-only; no runtime role has any grant.
 */
export const erasureColumns = pgTable(
  "erasure_columns",
  {
    tbl: text("tbl").notNull(),
    col: text("col").notNull(),
    kind: text("kind").notNull().default("plain"),
    /** Order of the column within its table, for a stable listing. */
    pos: integer("pos").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.tbl, t.col] }),
    check("erasure_columns_kind_known", sql`${t.kind} IN ('plain', 'id', 'url', 'name', 'event')`),
  ],
);

// LEV-021 slice 1 (docs/debut/f8-verification-mismatch-spec.md §3): migration 0073.
export const MISMATCH_CLAIMED_BY = ["report", "dispatch"] as const;

/**
 * One row per action whose executor or agent said "done" (`SUCCEEDED`) while the independent
 * read of one verifier run said otherwise (`FAILED`). History, not the current state: a later run
 * may pass and the row stays. Ids and check names only (nothing for erasure to redact). Written
 * only by `record_verification_mismatch()`; append-only; no runtime role inserts it.
 */
export const verificationMismatches = pgTable(
  "verification_mismatches",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    actionId: uuid("action_id")
      .notNull()
      .references(() => actions.id),
    /** Whose word the read contradicted: the agent's result report or the managed dispatch. */
    claimedBy: text("claimed_by").notNull(),
    /** The checks of that run whose result was `fail`, sorted. */
    failedChecks: text("failed_checks").array().notNull(),
    /** `action_events.seq` of the verification event of that run. */
    verificationEventSeq: integer("verification_event_seq").notNull(),
    recordedAt: recordedAt(),
  },
  (t) => [
    unique("verification_mismatches_action_unique").on(t.actionId),
    index("verification_mismatches_org_recorded_idx").on(t.orgId, t.recordedAt),
    oneOf("verification_mismatches", t.claimedBy, "claimed_by", MISMATCH_CLAIMED_BY),
    check("verification_mismatches_failed_checks_some", sql`cardinality(${t.failedChecks}) >= 1`),
  ],
);

// Feature 2 slice a (docs/debut/f2-chat-approval-spec.md §2): migration 0074.
export const CHAT_PROVIDERS = ["telegram", "slack"] as const;
export const CHAT_IDENTITY_STATES = ["pending", "live", "revoked"] as const;

/**
 * One code a signed-in person asked for to link a chat account (f2 §2 step 1). Only the HMAC of
 * the code is stored; single use; at most 10 minutes. No runtime role has a grant: rows are
 * written by `start_chat_link()` and used up by `redeem_chat_link_code()`.
 */
export const chatLinkCodes = pgTable(
  "chat_link_codes",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    provider: text("provider").notNull(),
    codeHmac: text("code_hmac").notNull(),
    createdAt: tstz("created_at").notNull(),
    expiresAt: tstz("expires_at").notNull(),
    usedAt: tstz("used_at"),
  },
  (t) => [
    unique("chat_link_codes_code_hmac_key").on(t.codeHmac),
    index("chat_link_codes_user_idx").on(t.userId, t.expiresAt),
    /** The retention sweep of 0099 (ADR-005 §2.8). */
    index("chat_link_codes_expires_idx").on(t.expiresAt),
    oneOf("chat_link_codes", t.provider, "provider", CHAT_PROVIDERS),
    check(
      "chat_link_codes_shape",
      sql`${t.codeHmac} ~ '^[0-9a-f]{64}$' AND ${t.expiresAt} > ${t.createdAt} AND ${t.expiresAt} <= ${t.createdAt} + interval '10 minutes'`,
    ),
  ],
);

/**
 * A chat account of a provider linked to one user of one org (f2 §2 steps 4 and 5). `pending`
 * after the code was redeemed in the chat, `live` only after the person confirmed it in the
 * dashboard, `revoked` for good. One live identity per (provider, external id) in the whole
 * system and one per (user, provider). Tenants read their rows; every change goes through the
 * functions of migration 0074.
 */
export const chatIdentities = pgTable(
  "chat_identities",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    provider: text("provider").notNull(),
    /** The provider's own id of the account, from the provider's update (never from text). */
    externalId: text("external_id").notNull(),
    /** Where a private message goes (Telegram: the private chat id). */
    destination: text("destination").notNull(),
    /** The handle the dashboard shows; plain text, never a token. */
    destinationLabel: text("destination_label").notNull(),
    state: text("state").notNull(),
    linkedAt: tstz("linked_at").notNull(),
    confirmedAt: tstz("confirmed_at"),
    revokedAt: tstz("revoked_at"),
  },
  (t) => [
    uniqueIndex("chat_identities_one_live_per_external")
      .on(t.provider, t.externalId)
      .where(sql`${t.state} = 'live'`),
    uniqueIndex("chat_identities_one_live_per_user")
      .on(t.userId, t.provider)
      .where(sql`${t.state} = 'live'`),
    index("chat_identities_user_idx").on(t.userId, t.linkedAt),
    oneOf("chat_identities", t.provider, "provider", CHAT_PROVIDERS),
    oneOf("chat_identities", t.state, "state", CHAT_IDENTITY_STATES),
    check(
      "chat_identities_shape",
      sql`${t.externalId} ~ '^[\x21-\x7e]{1,128}$' AND ${t.destination} ~ '^[\x21-\x7e]{1,128}$' AND char_length(${t.destinationLabel}) BETWEEN 1 AND 64 AND ${t.destinationLabel} !~ '[[:cntrl:]]'`,
    ),
    check(
      "chat_identities_state_times",
      sql`(${t.state} = 'pending' AND ${t.confirmedAt} IS NULL AND ${t.revokedAt} IS NULL) OR (${t.state} = 'live' AND ${t.confirmedAt} IS NOT NULL AND ${t.revokedAt} IS NULL) OR (${t.state} = 'revoked' AND ${t.revokedAt} IS NOT NULL)`,
    ),
  ],
);

/**
 * Wrong link codes per hour (f2 §2 step 3): one row per (scope, hour), where the scope is
 * `global` or the SHA-256 of one provider account. Bounded by the global limit itself. No
 * tenant, no grant.
 */
export const chatLinkThrottle = pgTable(
  "chat_link_throttle",
  {
    scope: text("scope").notNull(),
    hour: tstz("hour").notNull(),
    wrong: integer("wrong").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.scope, t.hour] }),
    check(
      "chat_link_throttle_shape",
      sql`${t.wrong} >= 1 AND (${t.scope} = 'global' OR ${t.scope} ~ '^[0-9a-f]{64}$')`,
    ),
  ],
);

export const NOTIFICATION_CHANNELS = ["telegram", "slack", "email"] as const;
export type NotificationChannel = (typeof NOTIFICATION_CHANNELS)[number];
/** Events a destination can receive. `approval_pending` is not one: prompts go to identities. */
/**
 * The events a destination can list. `weekly_report` (ADR-027 §2.4) is for an `email` destination
 * only: the summary of the previous week, every Monday.
 */
export const ALERT_EVENTS = [
  "anomaly_alert",
  "kill_switch_on",
  "verification_mismatch",
  "weekly_report",
] as const;
export type AlertEvent = (typeof ALERT_EVENTS)[number];

/**
 * Chat delivery of an org (f2 §5 and §6, D1): one mutable row, written only by
 * `set_notification_settings()` as a user of the org. An org without a row has chat delivery off
 * and no ceiling. The ceiling is an amount of ONE currency (hard rule 1); 0 is a ceiling: only an
 * action whose estimate is 0 is offered in chat.
 */
export const notificationSettings = pgTable(
  "notification_settings",
  {
    orgId: uuid("org_id")
      .primaryKey()
      .references(() => organizations.id),
    chatEnabled: boolean("chat_enabled").notNull().default(false),
    chatCeilingMicros: bigint("chat_ceiling_micros", { mode: "bigint" }),
    chatCeilingCurrency: text("chat_ceiling_currency"),
    updatedAt: tstz("updated_at").notNull(),
  },
  (t) => [
    check(
      "notification_settings_ceiling",
      sql`(${t.chatCeilingMicros} IS NULL AND ${t.chatCeilingCurrency} IS NULL) OR (${t.chatCeilingMicros} >= 0 AND ${t.chatCeilingCurrency} ~ '^[A-Z]{3}$')`,
    ),
  ],
);

/**
 * Where the alerts of an org go (f2 §5): at most 20 rows per org, replaced as a whole by
 * `set_notification_settings()`; a row keeps its id while its (channel, destination) stays. The
 * destination is a chat id or an address: deleted with the account (LEV-010).
 */
export const notificationDestinations = pgTable(
  "notification_destinations",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    channel: text("channel").notNull(),
    destination: text("destination").notNull(),
    events: text("events").array().notNull(),
    enabled: boolean("enabled").notNull(),
    createdAt: tstz("created_at").notNull(),
  },
  (t) => [
    unique("notification_destinations_org_channel_destination_key").on(
      t.orgId,
      t.channel,
      t.destination,
    ),
    oneOf("notification_destinations", t.channel, "channel", NOTIFICATION_CHANNELS),
    check(
      "notification_destinations_shape",
      sql`${t.destination} ~ '^[\x21-\x7e]{1,254}$' AND cardinality(${t.events}) BETWEEN 1 AND 4 AND ${t.events} <@ ARRAY['anomaly_alert', 'kill_switch_on', 'verification_mismatch', 'weekly_report']::text[] AND (${t.channel} = 'email' OR NOT 'weekly_report' = ANY (${t.events}))`,
    ),
  ],
);

/**
 * Every successful write of the notification settings, append-only (api-spec §4.15): who, when,
 * and the settings before and after. A destination appears as its random id, channel, events and
 * enabled: never the chat id or the address, nor a hash of it (guessable). The erasure deletes
 * the destination row the id named, so these rows stay.
 */
export const notificationSettingsEvents = pgTable(
  "notification_settings_events",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    /** A user of exactly `org_id`. */
    actorUserId: uuid("actor_user_id")
      .notNull()
      .references(() => users.id),
    before: jsonb("before").notNull(),
    after: jsonb("after").notNull(),
    recordedAt: recordedAt(),
  },
  (t) => [
    index("notification_settings_events_org_idx").on(t.orgId, t.recordedAt),
    check(
      "notification_settings_events_objects",
      sql`jsonb_typeof(${t.before}) = 'object' AND jsonb_typeof(${t.after}) = 'object'`,
    ),
  ],
);

/**
 * One row per audit export of a month's actions (ADR-027 §2.7), committed before the first byte of
 * the file is sent: who (a person of exactly `org_id` with the role `admin` or `owner`), which
 * month, how many rows the file held, and when. Append-only; written only by
 * `record_report_export()`; no runtime role reads it in v1. The erasure of the account deletes the
 * org's rows.
 */
export const reportExportEvents = pgTable(
  "report_export_events",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    month: text("month").notNull(),
    rows: integer("rows").notNull(),
    createdAt: tstz("created_at").notNull(),
  },
  (t) => [
    index("report_export_events_org_idx").on(t.orgId, t.createdAt),
    check(
      "report_export_events_shape",
      sql`${t.month} ~ '^[0-9]{4}-(0[1-9]|1[0-2])$' AND ${t.rows} BETWEEN 0 AND 50000`,
    ),
  ],
);

/**
 * The branding of the white-label report (F3 spec §3, api-spec §4.12a, issue #963): one row per
 * org. The CHECKs are the database's floor; the contract is stricter (NFC, canonical URL). The
 * logo is an address the page shows; the server never fetches it. Written only by
 * `set_report_branding`; deleted by the erasure of the account (free text of the agency).
 */
export const reportBranding = pgTable(
  "report_branding",
  {
    orgId: uuid("org_id")
      .primaryKey()
      .references(() => organizations.id),
    displayName: text("display_name").notNull(),
    logoUrl: text("logo_url"),
    accentColor: text("accent_color"),
    footerText: text("footer_text"),
    updatedAt: tstz("updated_at").notNull(),
    /** A user of exactly `org_id`. */
    updatedBy: uuid("updated_by")
      .notNull()
      .references(() => users.id),
  },
  (t) => [
    check(
      "report_branding_display_name",
      sql`char_length(${t.displayName}) BETWEEN 1 AND 80 AND ${t.displayName} !~ '[\\n\\r\\t]'`,
    ),
    check(
      "report_branding_logo_url",
      sql`${t.logoUrl} IS NULL OR (${t.logoUrl} ~ '^https://[\x21-\x7e]+$' AND char_length(${t.logoUrl}) <= 500)`,
    ),
    check(
      "report_branding_accent_color",
      sql`${t.accentColor} IS NULL OR ${t.accentColor} ~ '^#[0-9a-f]{6}$'`,
    ),
    check(
      "report_branding_footer_text",
      sql`${t.footerText} IS NULL OR (char_length(${t.footerText}) <= 300 AND ${t.footerText} !~ '[\\r\\t]')`,
    ),
  ],
);

/** What can happen to a connector account besides connect and revoke, and why. */
export const CONNECTOR_ACCOUNT_EVENT_KINDS = [
  "connector.needs_reconnect",
  // ADR-030 §2.3 (D-t5): a team of this account was moved by its owner's connect in another org
  "connector.moved",
] as const;
export const CONNECTOR_RECONNECT_REASONS = ["invalid_grant"] as const;
export const CONNECTOR_ACCOUNT_EVENT_REASONS = [
  ...CONNECTOR_RECONNECT_REASONS,
  "owner_connect",
] as const;
export type ConnectorReconnectReason = (typeof CONNECTOR_RECONNECT_REASONS)[number];

/**
 * Events of a connector account, append-only (hard rule 3; ADR-011b §2.5): written by
 * `mark_connector_needs_reconnect()` in the transaction that marks the account. A kind, a closed
 * reason and a time, never a text, so the erasure of the account keeps these rows.
 */
export const connectorAccountEvents = pgTable(
  "connector_account_events",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    accountId: uuid("account_id")
      .notNull()
      .references(() => connectorAccounts.id),
    kind: text("kind").notNull(),
    reason: text("reason").notNull(),
    occurredAt: tstz("occurred_at").notNull(),
  },
  (t) => [
    index("connector_account_events_org_idx").on(t.orgId, t.occurredAt),
    oneOf("connector_account_events", t.kind, "kind", CONNECTOR_ACCOUNT_EVENT_KINDS),
    oneOf("connector_account_events", t.reason, "reason", CONNECTOR_ACCOUNT_EVENT_REASONS),
    check(
      "connector_account_events_kind_reason",
      sql`(${t.kind} = 'connector.moved') = (${t.reason} = 'owner_connect')`,
    ),
  ],
);

/**
 * A Slack workspace an org installed the Levyrail app into (f2 spec §6): one live row per org and
 * one per `team_id` over all orgs. The only change is the revoke; a row is never deleted.
 * `credential_ref` is a name, never a secret: the bot token is in `slack_installation_secrets`.
 */
export const slackInstallations = pgTable(
  "slack_installations",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    /** Slack's id of the workspace, from Slack's OAuth answer (never from a request body). */
    teamId: text("team_id").notNull(),
    credentialRef: text("credential_ref").notNull(),
    installedByUserId: uuid("installed_by_user_id")
      .notNull()
      .references(() => users.id),
    installedAt: tstz("installed_at").notNull(),
    revokedAt: tstz("revoked_at"),
    revokedByUserId: uuid("revoked_by_user_id").references(() => users.id),
  },
  (t) => [
    uniqueIndex("slack_installations_live_team_unique")
      .on(t.teamId)
      .where(sql`${t.revokedAt} IS NULL`),
    uniqueIndex("slack_installations_live_org_unique")
      .on(t.orgId)
      .where(sql`${t.revokedAt} IS NULL`),
    unique("slack_installations_credential_ref_unique").on(t.credentialRef),
    check("slack_installations_team_id", sql`${t.teamId} ~ '^T[A-Z0-9]{2,20}$'`),
    check(
      "slack_installations_ref",
      sql`${t.credentialRef} = 'slack-installation/' || ${t.id}::text`,
    ),
    check(
      "slack_installations_revoked",
      sql`(${t.revokedAt} IS NULL) = (${t.revokedByUserId} IS NULL)`,
    ),
  ],
);

/**
 * The sealed bot token of a live installation: AES-256-GCM, tag appended. The row is deleted at
 * revoke. The tenant role has no SELECT: `slack_installation_secret_for()` is the only read.
 */
export const slackInstallationSecrets = pgTable(
  "slack_installation_secrets",
  {
    installationId: uuid("installation_id")
      .primaryKey()
      .references(() => slackInstallations.id),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    keyId: text("key_id").notNull(),
    nonce: bytea("nonce").notNull(),
    ciphertext: bytea("ciphertext").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    check("slack_installation_secrets_key_id", sql`${t.keyId} ~ '^[a-z0-9_-]{1,32}$'`),
    check(
      "slack_installation_secrets_sizes",
      sql`octet_length(${t.nonce}) = 12 AND octet_length(${t.ciphertext}) BETWEEN 17 AND 4112`,
    ),
  ],
);

/**
 * Every save of the report branding, append-only (hard rule 3): who and when, and which optional
 * fields were set. Never the text itself, so the erasure of the account keeps these rows.
 */
export const reportBrandingEvents = pgTable(
  "report_branding_events",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    /** A user of exactly `org_id`. */
    actorUserId: uuid("actor_user_id")
      .notNull()
      .references(() => users.id),
    hasLogo: boolean("has_logo").notNull(),
    hasAccentColor: boolean("has_accent_color").notNull(),
    hasFooter: boolean("has_footer").notNull(),
    recordedAt: recordedAt(),
  },
  (t) => [index("report_branding_events_org_idx").on(t.orgId, t.recordedAt)],
);

/**
 * An address a person of the org asked to verify (f2 §5, api-spec §4.15): the token reaches the
 * database only as its SHA-256, is single use and lives 24 hours at most. A used row is what
 * makes the address a valid e-mail destination of the org. The rows are also the counters of the
 * limits (5 per user per hour, 20 per org per day, 3 open per user). No grant: only the functions
 * of migration 0075 touch it.
 */
export const emailChecks = pgTable(
  "email_checks",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    /** Lower case. */
    email: text("email").notNull(),
    tokenHash: text("token_hash").notNull(),
    createdAt: tstz("created_at").notNull(),
    expiresAt: tstz("expires_at").notNull(),
    usedAt: tstz("used_at"),
  },
  (t) => [
    unique("email_checks_token_hash_key").on(t.tokenHash),
    index("email_checks_user_idx").on(t.userId, t.createdAt),
    index("email_checks_org_idx").on(t.orgId, t.createdAt),
    /** The retention sweep of 0099 (ADR-005 §2.8): only checks that were never used. */
    index("email_checks_unused_expires_idx")
      .on(t.expiresAt)
      .where(sql`${t.usedAt} IS NULL`),
    check(
      "email_checks_shape",
      sql`${t.tokenHash} ~ '^[0-9a-f]{64}$' AND ${t.email} = lower(${t.email}) AND ${t.email} ~ '^[\x21-\x7e]{3,254}$' AND position('@' in ${t.email}) > 1 AND ${t.expiresAt} > ${t.createdAt} AND ${t.expiresAt} <= ${t.createdAt} + interval '24 hours'`,
    ),
  ],
);

export const CHAT_PRESS_OUTCOMES = [
  "approved",
  "rejected",
  "not_pending",
  "snapshot_mismatch",
  "action_expired",
] as const;
export type ChatPressOutcome = (typeof CHAT_PRESS_OUTCOMES)[number];

/**
 * One approval message offered to one live chat identity when an action became `PENDING` (f2 §3,
 * ADR-013 §2.1 and §2.4). Written by `offer_chat_approval()` in the transaction of the proposal,
 * with the snapshot hash of that moment: a press decides with this hash, never a newer one. The
 * id is random and is all a button carries. `with_buttons` is what the renderer decided; a press
 * on a prompt without buttons is refused like an unknown prompt. `used_at` and `outcome`: the
 * first press that ended it. Deleted with the account, before the identity it refers to.
 */
export const approvalPrompts = pgTable(
  "approval_prompts",
  {
    id: uuid("id").primaryKey(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    actionId: uuid("action_id")
      .notNull()
      .references(() => actions.id),
    identityId: uuid("identity_id")
      .notNull()
      .references(() => chatIdentities.id),
    provider: text("provider").notNull(),
    snapshotHash: text("snapshot_hash").notNull(),
    withButtons: boolean("with_buttons").notNull(),
    createdAt: tstz("created_at").notNull(),
    /** The action's `expires_at` when the prompt was made. */
    expiresAt: tstz("expires_at").notNull(),
    usedAt: tstz("used_at"),
    outcome: text("outcome"),
  },
  (t) => [
    unique("approval_prompts_action_identity_key").on(t.actionId, t.identityId),
    index("approval_prompts_org_idx").on(t.orgId, t.createdAt),
    oneOf("approval_prompts", t.provider, "provider", CHAT_PROVIDERS),
    check("approval_prompts_hash", sql`${t.snapshotHash} ~ '^[0-9a-f]{64}$'`),
    check(
      "approval_prompts_used",
      sql`(${t.usedAt} IS NULL AND ${t.outcome} IS NULL) OR (${t.usedAt} IS NOT NULL AND ${t.outcome} IN ('approved', 'rejected', 'not_pending', 'snapshot_mismatch', 'action_expired') AND ${t.withButtons})`,
    ),
  ],
);

export const CHAT_DELIVERY_KINDS = [
  "approval_pending",
  "anomaly_alert",
  "kill_switch_on",
  "verification_mismatch",
  "chat_linked",
  "weekly_report",
] as const;
export type ChatDeliveryKind = (typeof CHAT_DELIVERY_KINDS)[number];
export const CHAT_DELIVERY_STATUSES = ["pending", "sent", "retry", "failed", "unknown"] as const;
export type ChatDeliveryStatus = (typeof CHAT_DELIVERY_STATUSES)[number];

/**
 * One message to one destination for one cause (f2 §5): written in the transaction of its cause,
 * sent by the worker. `unknown` (a timeout, a cut answer) is never sent again (hard rule 5).
 * `source_id` is the cause: the prompt for `approval_pending`. The destination is a chat id or
 * an address: deleted with the account (LEV-010). No tenant grant: the worker's functions and
 * the dashboard's read function are the only way in.
 */
export const chatDeliveries = pgTable(
  "chat_deliveries",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    kind: text("kind").notNull(),
    channel: text("channel").notNull(),
    destination: text("destination").notNull(),
    sourceId: uuid("source_id").notNull(),
    promptId: uuid("prompt_id").references(() => approvalPrompts.id),
    status: text("status").notNull(),
    attempt: integer("attempt").notNull(),
    createdAt: tstz("created_at").notNull(),
    /** Not sent after this (a prompt: the action's expiry; an alert: an hour after it). */
    expiresAt: tstz("expires_at").notNull(),
    nextAttemptAt: tstz("next_attempt_at").notNull(),
    claimedAt: tstz("claimed_at"),
    /** The provider's id of the sent message (an edit needs it). */
    providerMessageId: text("provider_message_id"),
    failureReason: text("failure_reason"),
    finishedAt: tstz("finished_at"),
  },
  (t) => [
    unique("chat_deliveries_cause_destination_key").on(
      t.kind,
      t.sourceId,
      t.channel,
      t.destination,
    ),
    index("chat_deliveries_due_idx")
      .on(t.nextAttemptAt)
      .where(sql`${t.status} IN ('pending', 'retry')`),
    index("chat_deliveries_org_idx").on(t.orgId, t.createdAt),
    oneOf("chat_deliveries", t.kind, "kind", CHAT_DELIVERY_KINDS),
    oneOf("chat_deliveries", t.channel, "channel", NOTIFICATION_CHANNELS),
    oneOf("chat_deliveries", t.status, "status", CHAT_DELIVERY_STATUSES),
    check(
      "chat_deliveries_shape",
      sql`${t.destination} ~ '^[\x21-\x7e]{1,254}$' AND ${t.attempt} BETWEEN 0 AND 5 AND ((${t.kind} = 'approval_pending') = (${t.promptId} IS NOT NULL)) AND (${t.promptId} IS NULL OR ${t.promptId} = ${t.sourceId})`,
    ),
  ],
);

export const CHAT_PROMPT_EDIT_STATUSES = ["pending", "done", "failed"] as const;
export type ChatPromptEditStatus = (typeof CHAT_PROMPT_EDIT_STATUSES)[number];

/**
 * A sent approval prompt whose action is no longer pending is edited once, so its buttons and
 * "waiting" wording do not outlive the decision (f2 §4). One row per sent delivery, written in
 * the transaction that ends the wait. An edit states the action's status as it is and is the
 * same whenever it is repeated, so a claim is a lease, not a single shot. Goes with its delivery
 * (ON DELETE CASCADE), which the erasure of an account deletes. No tenant grant.
 */
export const chatPromptEdits = pgTable(
  "chat_prompt_edits",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    deliveryId: uuid("delivery_id")
      .notNull()
      .references(() => chatDeliveries.id, { onDelete: "cascade" }),
    actionId: uuid("action_id")
      .notNull()
      .references(() => actions.id),
    status: text("status").notNull(),
    attempt: integer("attempt").notNull(),
    nextAttemptAt: tstz("next_attempt_at").notNull(),
    createdAt: tstz("created_at").notNull(),
    finishedAt: tstz("finished_at"),
    failureReason: text("failure_reason"),
  },
  (t) => [
    unique("chat_prompt_edits_delivery_id_key").on(t.deliveryId),
    index("chat_prompt_edits_due_idx")
      .on(t.nextAttemptAt)
      .where(sql`${t.status} = 'pending'`),
    index("chat_prompt_edits_org_idx").on(t.orgId, t.createdAt),
    oneOf("chat_prompt_edits", t.status, "status", CHAT_PROMPT_EDIT_STATUSES),
    check(
      "chat_prompt_edits_shape",
      sql`${t.attempt} BETWEEN 0 AND 5 AND ((${t.status} = 'pending') = (${t.finishedAt} IS NULL)) AND ((${t.status} = 'failed') = (${t.failureReason} IS NOT NULL)) AND (${t.failureReason} IS NULL OR ${t.failureReason} ~ '^[a-z_]{1,40}$')`,
    ),
  ],
);

/**
 * Presses refused because the prompt is not the presser's (f2 §4 step 2): one counter row per
 * (org, hour), so an outsider in a shared chat cannot make rows grow. No tenant grant.
 */
export const chatPressRefusals = pgTable(
  "chat_press_refusals",
  {
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    hour: tstz("hour").notNull(),
    refused: integer("refused").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.hour] }),
    check("chat_press_refusals_positive", sql`${t.refused} >= 1`),
  ],
);

/**
 * Every selection and withdrawal of an action's public receipt (ADR-005 §2.11, api-spec §6.6),
 * append-only. The latest row of an action (by `seq`) is its state: public with `public_id`, or
 * withdrawn. Written only by `set_receipt_publication`; a `public` row is refused unless the
 * action is eligible. Ids and times only, no text: the erasure of an account keeps the rows, and
 * an erased org's receipts are never public.
 */
export const receiptPublications = pgTable(
  "receipt_publications",
  {
    id: pk(),
    seq: bigint("seq", { mode: "bigint" }).generatedAlwaysAsIdentity().unique(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    /** An action of exactly `org_id`. */
    actionId: uuid("action_id")
      .notNull()
      .references(() => actions.id),
    public: boolean("public").notNull(),
    /** 16 random bytes in base64url, minted by the route; set iff `public`. Never reused. */
    publicId: text("public_id").unique(),
    /** A user of exactly `org_id` (not of its agency). */
    actorUserId: uuid("actor_user_id")
      .notNull()
      .references(() => users.id),
    /** The database clock at the insert, whatever the caller supplied. */
    occurredAt: tstz("occurred_at").notNull().defaultNow(),
  },
  (t) => [
    check(
      "receipt_publications_public_id",
      sql`CASE WHEN ${t.public} THEN ${t.publicId} IS NOT NULL AND ${t.publicId} ~ '^[A-Za-z0-9_-]{21}[AQgw]$' ELSE ${t.publicId} IS NULL END`,
    ),
    index("receipt_publications_action_idx").on(t.actionId, t.seq),
  ],
);

// ADR-018a §2.3–§2.4 (signed receipts, wave 2): the public keys that sign receipts and the
// signatures. Written only by owner functions; see the migration for the guards.
export const RECEIPT_KEY_REVOKE_REASONS = ["compromised", "lost", "other"] as const;
/**
 * One Ed25519 public key that signs receipts for one issuer (ADR-018a §2.3). Global (the keys are
 * Levyrail's, not a tenant's): `levyrail_app` (and the worker) reads it, no runtime role writes it.
 * Rows are added, retired and revoked only by the three owner functions; nothing else ever changes.
 */
export const receiptSigningKeys = pgTable(
  "receipt_signing_keys",
  {
    /** `lr-<yyyymm>-<first 8 hex of sha256(public_key)>` (ADR-018a §2.1). */
    kid: text("kid").primaryKey(),
    alg: text("alg").notNull(),
    crv: text("crv").notNull(),
    /** The raw 32-byte Ed25519 public key. */
    publicKey: bytea("public_key").notNull(),
    /** The `iss` this key signs for: the API's public origin. */
    issuer: text("issuer").notNull(),
    createdAt: tstz("created_at").notNull().defaultNow(),
    activatedAt: tstz("activated_at").notNull(),
    retiredAt: tstz("retired_at"),
    revokedAt: tstz("revoked_at"),
    revokeReason: text("revoke_reason", { enum: RECEIPT_KEY_REVOKE_REASONS }),
    /** The earliest time the private key may have been in other hands (ADR-023 §4.3). */
    untrustedFrom: tstz("untrusted_from"),
  },
  (t) => [
    check("receipt_signing_keys_alg", sql`${t.alg} = 'EdDSA'`),
    check("receipt_signing_keys_crv", sql`${t.crv} = 'Ed25519'`),
    check("receipt_signing_keys_public_key_length", sql`octet_length(${t.publicKey}) = 32`),
    check(
      "receipt_signing_keys_kid",
      sql`${t.kid} ~ '^lr-[0-9]{4}(0[1-9]|1[0-2])-[0-9a-f]{8}$' AND substr(${t.kid}, 11) = left(encode(sha256(${t.publicKey}), 'hex'), 8)`,
    ),
    check(
      "receipt_signing_keys_issuer",
      // The contract's ReceiptIssuer (0116): DNS labels of at most 63 characters, 267 in all.
      sql`length(${t.issuer}) <= 267 AND (${t.issuer} ~ '^https://[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*(:[0-9]{1,5})?$' OR ${t.issuer} ~ '^http://(localhost|127\\.0\\.0\\.1)(:[0-9]{1,5})?$')`,
    ),
    check(
      "receipt_signing_keys_revoke_reason",
      sql`(${t.revokedAt} IS NULL) = (${t.revokeReason} IS NULL) AND (${t.revokeReason} IS NULL OR ${t.revokeReason} IN ('compromised', 'lost', 'other'))`,
    ),
    check(
      "receipt_signing_keys_untrusted_from",
      sql`(${t.revokedAt} IS NULL) = (${t.untrustedFrom} IS NULL) AND (${t.untrustedFrom} IS NULL OR ${t.untrustedFrom} BETWEEN ${t.createdAt} AND ${t.revokedAt})`,
    ),
    index("receipt_signing_keys_issuer_idx").on(t.issuer),
  ],
);

/**
 * One signature of one version of an action's receipt (ADR-018a §2.4): the exact JCS bytes that
 * were signed and the 64-byte Ed25519 signature. Append-only; deleted only by erasure. Inserted only
 * by `record_receipt_signature` (a later migration), never by a runtime role directly.
 */
export const receiptSignatures = pgTable(
  "receipt_signatures",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    actionId: uuid("action_id")
      .notNull()
      .references(() => actions.id),
    receiptVersion: integer("receipt_version").notNull(),
    kid: text("kid")
      .notNull()
      .references(() => receiptSigningKeys.kid),
    payload: bytea("payload").notNull(),
    payloadSha256: bytea("payload_sha256").notNull(),
    signature: bytea("signature").notNull(),
    basisEventSeq: integer("basis_event_seq").notNull(),
    basisReportCount: integer("basis_report_count").notNull(),
    signedAt: tstz("signed_at").notNull().defaultNow(),
  },
  (t) => [
    unique("receipt_signatures_version_kid_key").on(t.actionId, t.receiptVersion, t.kid),
    check("receipt_signatures_version_positive", sql`${t.receiptVersion} >= 1`),
    check("receipt_signatures_payload_size", sql`octet_length(${t.payload}) BETWEEN 2 AND 16384`),
    check("receipt_signatures_payload_sha256", sql`${t.payloadSha256} = sha256(${t.payload})`),
    check("receipt_signatures_signature_length", sql`octet_length(${t.signature}) = 64`),
    check("receipt_signatures_basis", sql`${t.basisEventSeq} >= 0 AND ${t.basisReportCount} >= 0`),
    index("receipt_signatures_org_idx").on(t.orgId),
    index("receipt_signatures_kid_idx").on(t.kid),
  ],
);

// ADR-023 §6 (receipt anchoring, PR 3a): the daily Merkle batches of signatures, each signature's
// leaf and proof, the anchor transactions per chain, the anchor states, and the anchor job queue.
// Only the leaves are tenant rows. Written only by owner functions (PR 3b); see migrations
// 0121 (attempts, events, queue) and 0122 (batches, leaves).
/** CAIP-2 names of the networks ADR-023 §5.1 anchors on: Base, Base Sepolia, Solana, devnet. */
export const ANCHOR_CHAINS = [
  "eip155:8453",
  "eip155:84532",
  "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
  "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1",
] as const;
export const ANCHOR_STATES = [
  "built",
  "pending",
  "sent",
  "anchored",
  "expired",
  "failed",
  "unknown",
] as const;
export const ANCHOR_REASONS = [
  "insufficient_funds",
  "fee_cap",
  "sources_disagree",
  "not_found",
  "nonce_consumed",
  "manual_rebroadcast",
  "manual_replacement",
  "key_alert_cleared",
] as const;
export const ANCHOR_JOB_KINDS = [
  "anchor_build",
  "anchor_send",
  "anchor_check",
  "anchor_timestamp",
] as const;
const anchorChainCheck = (table: string, col: AnyPgColumn) =>
  oneOf(table, col, "chain", ANCHOR_CHAINS);

/** One batch per UTC day (ADR-023 §2.3). Global: hashes and a count only. Append-only. */
export const receiptAnchorBatches = pgTable(
  "receipt_anchor_batches",
  {
    id: pk(),
    /** The UTC date of the day before `cut_at`. */
    period: date("period", { mode: "string" })
      .notNull()
      .unique("receipt_anchor_batches_period_key"),
    /** Midnight UTC by the database clock. */
    cutAt: tstz("cut_at").notNull(),
    treeSize: integer("tree_size").notNull(),
    root: bytea("root").notNull(),
    builtAt: tstz("built_at").notNull().defaultNow(),
    buildJobId: uuid("build_job_id")
      .notNull()
      .references((): AnyPgColumn => receiptAnchorJobs.id),
  },
  (t) => [
    check(
      "receipt_anchor_batches_tree_size",
      sql`${t.treeSize} BETWEEN 16 AND 1048576 AND (${t.treeSize} & (${t.treeSize} - 1)) = 0`,
    ),
    check("receipt_anchor_batches_root_length", sql`octet_length(${t.root}) = 32`),
    check(
      "receipt_anchor_batches_cut",
      sql`(${t.cutAt} AT TIME ZONE 'UTC') = date_trunc('day', ${t.cutAt} AT TIME ZONE 'UTC') AND ${t.period} = (${t.cutAt} AT TIME ZONE 'UTC')::date - 1`,
    ),
  ],
);

/**
 * One leaf per stored signature (ADR-023 §2.1): its place in its batch's tree, its secret salt and
 * its inclusion path. Tenant rows (RLS). Append-only; deleted only by erasure, before the signature.
 */
export const receiptAnchorLeaves = pgTable(
  "receipt_anchor_leaves",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    /**
     * The signature (checked by a trigger, not a foreign key: one into `receipt_signatures` would
     * change how PostgreSQL refuses a TRUNCATE of that append-only table; see migration 0122).
     */
    signatureId: uuid("signature_id").notNull().unique("receipt_anchor_leaves_signature_key"),
    actionId: uuid("action_id")
      .notNull()
      .references(() => actions.id),
    batchId: uuid("batch_id")
      .notNull()
      .references(() => receiptAnchorBatches.id),
    leafIndex: integer("leaf_index").notNull(),
    leafHash: bytea("leaf_hash").notNull(),
    salt: bytea("salt").notNull(),
    /** The sibling hashes from the leaf up, 32 bytes each: 32 × log2(tree_size) bytes. */
    path: bytea("path").notNull(),
  },
  (t) => [
    unique("receipt_anchor_leaves_batch_index_key").on(t.batchId, t.leafIndex),
    check("receipt_anchor_leaves_leaf_index", sql`${t.leafIndex} >= 0`),
    check("receipt_anchor_leaves_leaf_hash_length", sql`octet_length(${t.leafHash}) = 32`),
    check("receipt_anchor_leaves_salt_length", sql`octet_length(${t.salt}) = 32`),
    check(
      "receipt_anchor_leaves_path_length",
      sql`octet_length(${t.path}) BETWEEN 128 AND 640 AND octet_length(${t.path}) % 32 = 0`,
    ),
    index("receipt_anchor_leaves_org_idx").on(t.orgId),
    index("receipt_anchor_leaves_action_idx").on(t.actionId),
  ],
);

/**
 * One anchor transaction per attempt per chain (ADR-023 §5.3, §6), recorded before it is sent.
 * Global. Append-only, except `sent_at` and `fee_paid`, each set once from null.
 */
export const receiptAnchorAttempts = pgTable(
  "receipt_anchor_attempts",
  {
    id: pk(),
    batchId: uuid("batch_id")
      .notNull()
      .references(() => receiptAnchorBatches.id),
    chain: text("chain").notNull(),
    attempt: integer("attempt").notNull(),
    fromAddress: text("from_address").notNull(),
    rawTx: bytea("raw_tx").notNull(),
    /** The transaction hash (EVM) or signature (Solana). */
    txId: text("tx_id").notNull().unique("receipt_anchor_attempts_tx_id_key"),
    /** EVM only. */
    nonce: bigint("nonce", { mode: "bigint" }),
    /** Solana only: the blockhash the transaction carries and its last valid block height. */
    recentBlockhash: text("recent_blockhash"),
    lastValidBlockHeight: bigint("last_valid_block_height", { mode: "bigint" }),
    recordedAt: tstz("recorded_at")
      .notNull()
      .default(sql`statement_timestamp()`),
    sentAt: tstz("sent_at"),
    /** In the chain's smallest unit (wei, lamports); never a tenant's cost. */
    feePaid: bigint("fee_paid", { mode: "bigint" }),
    /** `worker`, or the person who made a manual attempt. */
    madeBy: text("made_by").notNull(),
  },
  (t) => [
    unique("receipt_anchor_attempts_attempt_key").on(t.batchId, t.chain, t.attempt),
    anchorChainCheck("receipt_anchor_attempts", t.chain),
    check("receipt_anchor_attempts_attempt", sql`${t.attempt} >= 1`),
    check("receipt_anchor_attempts_raw_tx_size", sql`octet_length(${t.rawTx}) BETWEEN 1 AND 4096`),
    check(
      "receipt_anchor_attempts_by_chain",
      sql`CASE WHEN ${t.chain} LIKE 'eip155:%' THEN ${t.fromAddress} ~ '^0x[0-9a-f]{40}$' AND ${t.txId} ~ '^0x[0-9a-f]{64}$' AND ${t.nonce} IS NOT NULL AND ${t.nonce} >= 0 AND ${t.recentBlockhash} IS NULL AND ${t.lastValidBlockHeight} IS NULL ELSE ${t.fromAddress} ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$' AND ${t.txId} ~ '^[1-9A-HJ-NP-Za-km-z]{64,88}$' AND ${t.nonce} IS NULL AND ${t.recentBlockhash} IS NOT NULL AND ${t.recentBlockhash} ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$' AND ${t.lastValidBlockHeight} IS NOT NULL AND ${t.lastValidBlockHeight} >= 0 END`,
    ),
    check("receipt_anchor_attempts_fee_paid", sql`${t.feePaid} IS NULL OR ${t.feePaid} >= 0`),
    check(
      "receipt_anchor_attempts_sent_at",
      sql`${t.sentAt} IS NULL OR ${t.sentAt} >= ${t.recordedAt}`,
    ),
    check("receipt_anchor_attempts_made_by", sql`kill_switch_note_ok(${t.madeBy}, 200)`),
    index("receipt_anchor_attempts_from_idx").on(t.chain, t.fromAddress, t.nonce),
    // The worker never reuses a nonce on an address; only a person's replacement does (§5.3).
    uniqueIndex("receipt_anchor_attempts_worker_nonce")
      .on(t.chain, t.fromAddress, t.nonce)
      .where(sql`${t.madeBy} = 'worker' AND ${t.nonce} IS NOT NULL`),
  ],
);

/**
 * The batch's `built` event (no chain), then every state of each (batch, chain) (ADR-023 §6).
 * Global. Append-only. Evidence is stored with `anchored` and only there (rule 6).
 */
export const receiptAnchorEvents = pgTable(
  "receipt_anchor_events",
  {
    id: pk(),
    batchId: uuid("batch_id")
      .notNull()
      .references(() => receiptAnchorBatches.id),
    chain: text("chain"),
    /** 1, 2, … per batch, across its chains. */
    seq: integer("seq").notNull(),
    state: text("state").notNull(),
    reason: text("reason"),
    /** The anchor address the event is about: required with nonce_consumed, key_alert_cleared. */
    fromAddress: text("from_address"),
    /**
     * The attempt the event is about, of the same batch and chain (checked by the insert guard):
     * required with `sent` and manual_rebroadcast.
     */
    attemptId: uuid("attempt_id").references(() => receiptAnchorAttempts.id),
    evidence: jsonb("evidence"),
    /** `worker`, or the person who recorded a manual step. */
    madeBy: text("made_by").notNull(),
    recordedAt: tstz("recorded_at")
      .notNull()
      .default(sql`statement_timestamp()`),
  },
  (t) => [
    unique("receipt_anchor_events_seq_key").on(t.batchId, t.seq),
    check("receipt_anchor_events_seq", sql`${t.seq} >= 1`),
    anchorChainCheck("receipt_anchor_events", t.chain),
    oneOf("receipt_anchor_events", t.state, "state", ANCHOR_STATES),
    check(
      "receipt_anchor_events_reason_known",
      sql`${t.reason} IS NULL OR ${t.reason} IN (${sql.raw(ANCHOR_REASONS.map((v) => `'${v}'`).join(", "))})`,
    ),
    check(
      "receipt_anchor_events_built",
      sql`(${t.state} = 'built') = (${t.chain} IS NULL) AND (${t.state} <> 'built' OR ${t.reason} IS NULL)`,
    ),
    check(
      "receipt_anchor_events_evidence",
      sql`(${t.evidence} IS NOT NULL) = (${t.state} IN ('anchored', 'expired') OR (${t.state} = 'failed' AND ${t.reason} IS NULL)) AND (${t.evidence} IS NULL OR jsonb_typeof(${t.evidence}) = 'object')`,
    ),
    check(
      "receipt_anchor_events_reason_state",
      sql`CASE WHEN ${t.reason} IN ('insufficient_funds', 'fee_cap') THEN ${t.state} = 'pending' WHEN ${t.reason} IN ('nonce_consumed', 'key_alert_cleared') THEN ${t.state} = 'failed' AND ${t.chain} LIKE 'eip155:%' WHEN ${t.reason} IN ('not_found', 'sources_disagree') THEN ${t.state} IN ('pending', 'unknown') WHEN ${t.reason} IN ('manual_rebroadcast', 'manual_replacement') THEN ${t.state} = 'sent' ELSE true END`,
    ),
    check(
      "receipt_anchor_events_from_address",
      sql`CASE WHEN ${t.fromAddress} IS NULL THEN ${t.reason} IS NULL OR ${t.reason} NOT IN ('nonce_consumed', 'key_alert_cleared') WHEN ${t.chain} LIKE 'eip155:%' THEN ${t.fromAddress} ~ '^0x[0-9a-f]{40}$' ELSE ${t.chain} IS NOT NULL AND ${t.fromAddress} ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$' END`,
    ),
    check(
      "receipt_anchor_events_attempt",
      sql`${t.attemptId} IS NOT NULL OR ${t.state} IN ('built', 'pending') OR (${t.state} = 'failed' AND ${t.reason} IS NOT NULL AND ${t.reason} IN ('nonce_consumed', 'key_alert_cleared'))`,
    ),
    check("receipt_anchor_events_made_by", sql`kill_switch_note_ok(${t.madeBy}, 200)`),
    index("receipt_anchor_events_chain_idx").on(t.batchId, t.chain, t.seq),
    index("receipt_anchor_events_nonce_consumed_idx")
      .on(t.fromAddress)
      .where(sql`${t.reason} = 'nonce_consumed'`),
  ],
);

/**
 * The anchor job queue (ADR-023 §6): global, not `jobs`, so no job of `jobs` ever lacks a tenant.
 * Claimed like `jobs` (lease and fencing token). At most one queued job per (batch, chain), and
 * one queued build (it has neither).
 */
export const receiptAnchorJobs = pgTable(
  "receipt_anchor_jobs",
  {
    id: pk(),
    kind: text("kind").notNull(),
    batchId: uuid("batch_id").references((): AnyPgColumn => receiptAnchorBatches.id),
    chain: text("chain"),
    status: text("status").notNull().default("queued"),
    runAfter: tstz("run_after").notNull(),
    leaseUntil: tstz("lease_until"),
    claimToken: uuid("claim_token"),
    claims: integer("claims").notNull().default(0),
    createdAt: createdAt(),
  },
  (t) => [
    oneOf("receipt_anchor_jobs", t.kind, "kind", ANCHOR_JOB_KINDS),
    oneOf("receipt_anchor_jobs", t.status, "status", JOB_STATUSES),
    anchorChainCheck("receipt_anchor_jobs", t.chain),
    check(
      "receipt_anchor_jobs_lease",
      sql`(${t.status} = 'claimed') = (${t.leaseUntil} IS NOT NULL) AND (${t.status} = 'claimed') = (${t.claimToken} IS NOT NULL)`,
    ),
    check(
      "receipt_anchor_jobs_key",
      sql`CASE WHEN ${t.kind} = 'anchor_build' THEN ${t.batchId} IS NULL AND ${t.chain} IS NULL WHEN ${t.kind} = 'anchor_timestamp' THEN ${t.batchId} IS NOT NULL AND ${t.chain} IS NULL ELSE ${t.batchId} IS NOT NULL AND ${t.chain} IS NOT NULL END`,
    ),
    check("receipt_anchor_jobs_claims", sql`${t.claims} >= 0`),
    uniqueIndex("receipt_anchor_jobs_one_queued")
      .on(t.batchId, t.chain)
      .where(sql`${t.status} = 'queued' AND ${t.kind} <> 'anchor_build'`),
    uniqueIndex("receipt_anchor_jobs_one_queued_build")
      .on(t.kind)
      .where(sql`${t.status} = 'queued' AND ${t.kind} = 'anchor_build'`),
    // ADR-035 §4: the timestamp of a batch has no chain; its key is the batch.
    uniqueIndex("receipt_anchor_jobs_one_queued_timestamp")
      .on(t.batchId)
      .where(sql`${t.status} = 'queued' AND ${t.kind} = 'anchor_timestamp'`),
    index("receipt_anchor_jobs_due_idx").on(t.status, t.runAfter),
  ],
);

// ---------- The timestamp of a batch's root (ADR-035 §3, §4) ----------

export const ANCHOR_TIMESTAMP_OUTCOMES = ["stamped", "rejected", "unknown"] as const;
/** The closed reasons of ADR-035 §3.3 for `rejected`. */
export const ANCHOR_TIMESTAMP_REJECTED = [
  "tsa_refused",
  "malformed_token",
  "imprint_mismatch",
  "nonce_mismatch",
  "policy_mismatch",
  "time_out_of_range",
  "no_signed_attributes",
  "bad_content_type",
  "weak_digest",
  "digest_mismatch",
  "signer_cert_mismatch",
  "bad_signature",
  "bad_eku",
  "untrusted_tsa",
] as const;
export const ANCHOR_TIMESTAMP_UNKNOWN = ["timeout", "network"] as const;
/** A closed code, never a person's id (ADR-035 §4). */
export const ANCHOR_TIMESTAMP_MADE_BY = ["worker", "ops"] as const;
export const ANCHOR_TIMESTAMP_STATES = ["pending", "stamped", "failed"] as const;
const inList = (values: readonly string[]) => sql.raw(values.map((v) => `'${v}'`).join(", "));

/**
 * One request to the timestamp authority per row, recorded before it is sent (ADR-035 §3.2, §4).
 * Global: no tenant data. Append-only, except the settled values, set once together from null.
 */
export const receiptAnchorTimestamps = pgTable(
  "receipt_anchor_timestamps",
  {
    id: pk(),
    batchId: uuid("batch_id")
      .notNull()
      .references(() => receiptAnchorBatches.id),
    /** 1, 2, … per batch, across its series. */
    attempt: integer("attempt").notNull(),
    /** The request's 64-bit nonce. */
    nonce: bytea("nonce").notNull(),
    /** The anchor_timestamp job that recorded it; only that job settles it freely. */
    jobId: uuid("job_id")
      .notNull()
      .references(() => receiptAnchorJobs.id),
    requestedAt: tstz("requested_at")
      .notNull()
      .default(sql`statement_timestamp()`),
    outcome: text("outcome"),
    reason: text("reason"),
    /** The checked token's DER, with `stamped` only. */
    token: bytea("token"),
    tokenSha256: bytea("token_sha256"),
    genTime: tstz("gen_time"),
    /** The signer's subject, RFC 4514, escaped by the worker to printable ASCII. */
    tsa: text("tsa"),
    madeBy: text("made_by").notNull(),
  },
  (t) => [
    unique("receipt_anchor_timestamps_attempt_key").on(t.batchId, t.attempt),
    unique("receipt_anchor_timestamps_nonce_key").on(t.batchId, t.nonce),
    check("receipt_anchor_timestamps_attempt", sql`${t.attempt} >= 1`),
    check("receipt_anchor_timestamps_nonce", sql`octet_length(${t.nonce}) = 8`),
    check(
      "receipt_anchor_timestamps_gen_time",
      sql`${t.genTime} IS NULL OR isfinite(${t.genTime})`,
    ),
    check(
      "receipt_anchor_timestamps_outcome_known",
      sql`${t.outcome} IS NULL OR ${t.outcome} IN (${inList(ANCHOR_TIMESTAMP_OUTCOMES)})`,
    ),
    check(
      "receipt_anchor_timestamps_reason_known",
      sql`CASE ${t.outcome} WHEN 'rejected' THEN ${t.reason} IN (${inList(ANCHOR_TIMESTAMP_REJECTED)}) WHEN 'unknown' THEN ${t.reason} IN (${inList(ANCHOR_TIMESTAMP_UNKNOWN)}) ELSE ${t.reason} IS NULL END`,
    ),
    check(
      "receipt_anchor_timestamps_settled",
      sql`CASE WHEN ${t.outcome} IS NULL THEN ${t.reason} IS NULL AND ${t.token} IS NULL AND ${t.tokenSha256} IS NULL AND ${t.genTime} IS NULL AND ${t.tsa} IS NULL WHEN ${t.outcome} = 'stamped' THEN ${t.token} IS NOT NULL AND ${t.tokenSha256} IS NOT NULL AND ${t.genTime} IS NOT NULL AND ${t.tsa} IS NOT NULL ELSE ${t.reason} IS NOT NULL AND ${t.token} IS NULL AND ${t.tokenSha256} IS NULL AND ${t.genTime} IS NULL AND ${t.tsa} IS NULL END`,
    ),
    check(
      "receipt_anchor_timestamps_token_size",
      sql`${t.token} IS NULL OR octet_length(${t.token}) BETWEEN 1 AND 16384`,
    ),
    check(
      "receipt_anchor_timestamps_token_sha256",
      sql`${t.token} IS NULL OR ${t.tokenSha256} = sha256(${t.token})`,
    ),
    // Printable ASCII (a regex repeats at most 255 times, so the length is checked apart).
    check(
      "receipt_anchor_timestamps_tsa",
      sql`${t.tsa} IS NULL OR (char_length(${t.tsa}) BETWEEN 1 AND 256 AND ${t.tsa} !~ '[^ -~]')`,
    ),
    oneOf("receipt_anchor_timestamps", t.madeBy, "made_by", ANCHOR_TIMESTAMP_MADE_BY),
    // At most one stamped row per batch (ADR-035 §4).
    uniqueIndex("receipt_anchor_timestamps_one_stamped")
      .on(t.batchId)
      .where(sql`${t.outcome} = 'stamped'`),
  ],
);

/**
 * The state of a batch's timestamp after each settled attempt, and the start of an ops series
 * (ADR-035 §4). Global, append-only. `attempt` is the attempt settled, or for an ops start the
 * last attempt before its series.
 */
export const receiptAnchorTimestampEvents = pgTable(
  "receipt_anchor_timestamp_events",
  {
    id: pk(),
    batchId: uuid("batch_id")
      .notNull()
      .references(() => receiptAnchorBatches.id),
    /** 1, 2, … per batch. */
    seq: integer("seq").notNull(),
    state: text("state").notNull(),
    attempt: integer("attempt").notNull(),
    madeBy: text("made_by").notNull(),
    recordedAt: tstz("recorded_at")
      .notNull()
      .default(sql`statement_timestamp()`),
  },
  (t) => [
    unique("receipt_anchor_timestamp_events_seq_key").on(t.batchId, t.seq),
    check("receipt_anchor_timestamp_events_seq", sql`${t.seq} >= 1`),
    oneOf("receipt_anchor_timestamp_events", t.state, "state", ANCHOR_TIMESTAMP_STATES),
    oneOf("receipt_anchor_timestamp_events", t.madeBy, "made_by", ANCHOR_TIMESTAMP_MADE_BY),
    check(
      "receipt_anchor_timestamp_events_ops",
      sql`${t.madeBy} = 'worker' OR ${t.state} = 'pending'`,
    ),
    foreignKey({
      name: "receipt_anchor_timestamp_events_attempt_fk",
      columns: [t.batchId, t.attempt],
      foreignColumns: [receiptAnchorTimestamps.batchId, receiptAnchorTimestamps.attempt],
    }),
  ],
);

// ---------- Verify-only (ADR-032 §3.9) ----------

export const VERIFICATION_TIERS = ["lite", "full"] as const;
export const VERIFICATION_WAITS = ["sync", "async"] as const;
export const VERIFICATION_STATES = ["reading", "done"] as const;
export const VERIFICATION_VERDICTS = [
  "VERIFIED",
  "MISMATCH",
  "NOT_FOUND",
  "PENDING",
  "UNVERIFIABLE",
] as const;
export const VERIFICATION_MATCHED_BY = ["reported", "search"] as const;
export const VERIFICATION_EVENT_TYPES = [
  "verify_only.created",
  "verify_only.completed",
  "verify_only.rechecked",
  // ADR-032 §3.6a (0185): a publication or withdrawal of the verification's public page.
  "verify_only.published",
  "verify_only.unpublished",
] as const;
const CODE = "'^[a-z][a-z0-9_]{0,63}$'";

/**
 * ADR-038 §2.2: the organization of the checks of public pages that a visitor asks for without an
 * account, and its one user, the system actor. Written by the migration; nobody can sign in to it.
 */
export const PUBLIC_CHECK_ORG = "00000000-0000-4000-8000-000000000038";
export const PUBLIC_CHECK_ACTOR = "00000000-0000-4000-8000-000000000138";

/** Hosts whose owner asked not to be read (ADR-038 §2.3); each stands for every name under it. */
export const publicCheckRefusedHosts = pgTable(
  "public_check_refused_hosts",
  { host: text("host").primaryKey(), addedAt: tstz("added_at").notNull().defaultNow() },
  (t) => [
    check(
      "public_check_refused_hosts_form",
      sql`${t.host} ~ '^([a-z0-9]([a-z0-9-]*[a-z0-9])?[.])+[a-z0-9]([a-z0-9-]*[a-z0-9])?$' AND ${t.host} !~ '^www[.]' AND octet_length(${t.host}) <= 253`,
    ),
  ],
);

/**
 * One verification: what an independent read found against what the caller claimed (ADR-032
 * §3.1, §3.5). Never an action. The tenant (the org: an agency's client is its own org) and the
 * caller come from the credential. Written only by owner functions; the verdict is set once, with
 * `state` going from `reading` to `done`, and never changed after (a re-check is a new row,
 * `rechecks_of`). `payload` (prepare's payload) lives only while a read can use it; `expected`
 * itself is never stored, only its keyed hash. An erasure tombstones `payload` and `external`.
 */
export const verifications = pgTable(
  "verifications",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    /** The agent of an agent key; null for a person. */
    agentId: uuid("agent_id").references(() => actionAgents.id),
    /** The key used, agent or human; null for a session. A re-check keeps its original's. */
    apiKeyId: uuid("api_key_id").references(() => apiKeys.id),
    /** The person (a user of exactly `org_id`); null for an agent. */
    createdByUserId: uuid("created_by_user_id").references(() => users.id),
    type: text("type").notNull(),
    provider: text("provider").notNull(),
    /** The connector account read with; null when the org has none (`no_credential`). */
    accountId: uuid("account_id").references(() => connectorAccounts.id),
    objectId: text("object_id"),
    since: tstz("since").notNull(),
    tier: text("tier").notNull(),
    wait: text("wait").notNull(),
    /** The caller's own ids (§3.2), never used to find or authorise anything. */
    external: jsonb("external"),
    /** Null only on a re-check, which Levyrail makes without a caller's key. */
    idempotencyKey: text("idempotency_key"),
    requestSha256: text("request_sha256"),
    /** HMAC-SHA256 of `expected` under a per-org key (§3.5). */
    expectedSha256: text("expected_sha256").notNull(),
    payload: jsonb("payload"),
    state: text("state").notNull(),
    verdict: text("verdict"),
    code: text("code"),
    failed: text("failed"),
    matchedBy: text("matched_by"),
    decidedAt: tstz("decided_at"),
    duplicateOf: uuid("duplicate_of").references((): AnyPgColumn => verifications.id),
    rechecksOf: uuid("rechecks_of").references((): AnyPgColumn => verifications.id),
    createdAt: tstz("created_at").notNull(),
    /**
     * The object the read found (the evidence's `object_id`, §3.4), set once with the verdict;
     * the key of the duplicate lookup, also for types found by handle or slug (0154).
     */
    objectKey: text("object_key"),
    /** ADR-038 §2.8: a check of a public page. Its public id, minted with the row; null for others. */
    publicCheckId: text("public_check_id").unique(),
    /** The address asked for; cleared after the retention time. */
    publicCheckUrl: text("public_check_url"),
    /** SHA-256 hex of the asker's secret. */
    checkSecretSha256: text("check_secret_sha256"),
  },
  (t) => [
    oneOf("verifications", t.tier, "tier", VERIFICATION_TIERS),
    oneOf("verifications", t.wait, "wait", VERIFICATION_WAITS),
    oneOf("verifications", t.state, "state", VERIFICATION_STATES),
    check(
      "verifications_verdict_known",
      sql`${t.verdict} IS NULL OR ${t.verdict} IN (${sql.raw(VERIFICATION_VERDICTS.map((v) => `'${v}'`).join(", "))})`,
    ),
    check(
      "verifications_matched_by_known",
      sql`${t.matchedBy} IS NULL OR ${t.matchedBy} IN ('reported', 'search')`,
    ),
    check(
      "verifications_shape",
      sql`${t.type} ~ ${sql.raw(`'${ACTION_TYPE_PATTERN}'`)} AND ${t.provider} ~ '^[a-z][a-z0-9_]{0,31}$'
        AND (${t.objectId} IS NULL OR (${t.objectId} ~ '^[\x21-\x7e]+$' AND octet_length(${t.objectId}) <= 512))
        AND ${t.expectedSha256} ~ '^[0-9a-f]{64}$'
        AND (${t.external} IS NULL OR (jsonb_typeof(${t.external}) = 'object' AND octet_length(${t.external}::text) <= 1024))
        AND (${t.payload} IS NULL OR (jsonb_typeof(${t.payload}) = 'object' AND octet_length(${t.payload}::text) <= 65536))`,
    ),
    // An agent key, or a person's key or session; a re-check keeps its original's caller.
    check(
      "verifications_caller",
      sql`(${t.agentId} IS NOT NULL AND ${t.apiKeyId} IS NOT NULL AND ${t.createdByUserId} IS NULL)
        OR (${t.agentId} IS NULL AND ${t.createdByUserId} IS NOT NULL)`,
    ),
    check(
      "verifications_request",
      sql`(${t.rechecksOf} IS NULL) = (${t.idempotencyKey} IS NOT NULL)
        AND (${t.idempotencyKey} IS NULL) = (${t.requestSha256} IS NULL)
        AND (${t.idempotencyKey} IS NULL OR (${t.idempotencyKey} ~ '^[\x21-\x7e]+$' AND octet_length(${t.idempotencyKey}) <= 300))
        AND (${t.requestSha256} IS NULL OR ${t.requestSha256} ~ '^[0-9a-f]{64}$')`,
    ),
    check(
      "verifications_verdict",
      sql`(${t.state} = 'done') = (${t.verdict} IS NOT NULL)
        AND coalesce(${t.verdict} <> 'VERIFIED', false) = (${t.code} IS NOT NULL)
        AND (${t.verdict} IS NULL) = (${t.decidedAt} IS NULL)
        AND (${t.code} IS NULL OR ${t.code} ~ ${sql.raw(CODE)})
        AND (${t.verdict} IS DISTINCT FROM 'MISMATCH' OR ${t.failed} IS NOT NULL)
        AND (${t.failed} IS NULL OR coalesce(${t.verdict} <> 'VERIFIED', false))
        AND (${t.failed} IS NULL OR ${t.failed} ~ ${sql.raw(CODE)})
        AND (${t.verdict} IS NOT NULL OR ${t.matchedBy} IS NULL)
        AND (${t.duplicateOf} IS NULL OR ${t.verdict} = 'VERIFIED')
        AND ${t.duplicateOf} IS DISTINCT FROM ${t.id} AND ${t.rechecksOf} IS DISTINCT FROM ${t.id}`,
    ),
    uniqueIndex("verifications_agent_key")
      .on(t.orgId, t.agentId, t.idempotencyKey)
      .where(sql`${t.agentId} IS NOT NULL`),
    uniqueIndex("verifications_person_key")
      .on(t.orgId, t.idempotencyKey)
      .where(sql`${t.agentId} IS NULL AND ${t.idempotencyKey} IS NOT NULL`),
    index("verifications_org_created_idx").on(t.orgId, t.createdAt),
    index("verifications_object_idx").on(t.orgId, t.provider, t.accountId, t.objectId),
    check(
      "verifications_object_key",
      sql`${t.objectKey} IS NULL OR (${t.objectKey} ~ '^[\x21-\x7e]+$' AND octet_length(${t.objectKey}) <= 512)`,
    ),
    index("verifications_duplicate_idx")
      .on(t.orgId, t.provider, t.objectKey, t.decidedAt)
      .where(sql`${t.verdict} = 'VERIFIED'`),
    index("verifications_rechecks_idx").on(t.rechecksOf),
    // The checks whose address is still kept, by age (expire_public_checks).
    index("verifications_public_check_url_idx")
      .on(t.createdAt)
      .where(sql`${t.publicCheckUrl} IS NOT NULL`),
    // The type, the system organization and the two values go together: no other org has such a row.
    check(
      "verifications_public_check",
      sql`(${t.type} = 'web.page_contains') = (${t.orgId} = ${sql.raw(`'${PUBLIC_CHECK_ORG}'`)}::uuid)
        AND (${t.type} = 'web.page_contains') = (${t.publicCheckId} IS NOT NULL)
        AND (${t.type} = 'web.page_contains') = (${t.checkSecretSha256} IS NOT NULL)
        AND (${t.type} = 'web.page_contains' OR ${t.publicCheckUrl} IS NULL)
        AND (${t.publicCheckId} IS NULL OR ${t.publicCheckId} ~ '^[A-Za-z0-9_-]{21}[AQgw]$')
        AND (${t.checkSecretSha256} IS NULL OR ${t.checkSecretSha256} ~ '^[0-9a-f]{64}$')
        AND (${t.publicCheckUrl} IS NULL OR (${t.publicCheckUrl} ~ '^https://([a-z0-9]([a-z0-9-]*[a-z0-9])?[.])+[a-z]([a-z0-9-]*[a-z0-9])?(/[\x21-\x7e]*)?$' AND octet_length(${t.publicCheckUrl}) <= 2048))`,
    ),
  ],
);

/** The ledger of a verification (ADR-032 §3.5): append-only, written by owner functions only. */
export const verificationEvents = pgTable(
  "verification_events",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    verificationId: uuid("verification_id")
      .notNull()
      .references(() => verifications.id),
    type: text("type").notNull(),
    /** Ids, verdicts and codes only: no content. */
    data: jsonb("data").notNull(),
    occurredAt: tstz("occurred_at").notNull(),
  },
  (t) => [
    oneOf("verification_events", t.type, "type", VERIFICATION_EVENT_TYPES),
    check(
      "verification_events_data",
      sql`jsonb_typeof(${t.data}) = 'object' AND octet_length(${t.data}::text) <= 4096`,
    ),
    index("verification_events_verification_idx").on(t.verificationId, t.occurredAt),
  ],
);

/**
 * Every publication and withdrawal of a verification's public page (ADR-032 §3.6a, migration
 * 0185), append-only, the twin of `receipt_publications`. The latest row of a verification (by
 * `seq`) is its state: public with `public_id`, or withdrawn. Written only by
 * `set_verification_publication`, with its `verification_events` row; a `public` row is refused
 * unless the verification is eligible (`verification_publishable`). Ids and times only, no text:
 * the erasure of an account keeps the rows, and an erased org's verifications are never public.
 */
export const verificationPublications = pgTable(
  "verification_publications",
  {
    id: pk(),
    seq: bigint("seq", { mode: "bigint" }).generatedAlwaysAsIdentity().unique(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    /** A verification of exactly `org_id`. */
    verificationId: uuid("verification_id")
      .notNull()
      .references(() => verifications.id),
    public: boolean("public").notNull(),
    /** 16 random bytes in base64url, minted by the route; set iff `public`. Never reused. */
    publicId: text("public_id").unique(),
    /** A user of exactly `org_id` (not of its agency). */
    actorUserId: uuid("actor_user_id")
      .notNull()
      .references(() => users.id),
    /** The database clock at the insert, whatever the caller supplied. */
    occurredAt: tstz("occurred_at").notNull().defaultNow(),
  },
  (t) => [
    check(
      "verification_publications_public_id",
      sql`CASE WHEN ${t.public} THEN ${t.publicId} IS NOT NULL AND ${t.publicId} ~ '^[A-Za-z0-9_-]{21}[AQgw]$' ELSE ${t.publicId} IS NULL END`,
    ),
    index("verification_publications_verification_idx").on(t.verificationId, t.seq),
  ],
);

/**
 * One read of a verification and what it found (ADR-032 §3.4, §3.9): the `verification_results`
 * of a verification. Append-only, written by `record_verification_read` in the transaction that
 * writes the verdict (or, in full, the next re-read). `evidence` holds no secret and no page body;
 * an erasure turns it into the tombstone (the ledger catalog).
 */
export const verificationChecks = pgTable(
  "verification_checks",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    verificationId: uuid("verification_id")
      .notNull()
      .references(() => verifications.id),
    /** The job whose read this is. */
    jobId: uuid("job_id")
      .notNull()
      .references((): AnyPgColumn => verificationJobs.id),
    check: text("check").notNull(),
    result: text("result").notNull(),
    /** The judge's code: null exactly for a pass. */
    code: text("code"),
    evidence: jsonb("evidence").notNull(),
    checkedAt: tstz("checked_at").notNull(),
    recordedAt: tstz("recorded_at").notNull(),
  },
  (t) => [
    check(
      "verification_checks_check_format",
      sql`${t.check} ~ ${sql.raw(`'${VERIFICATION_CHECK_PATTERN}'`)}`,
    ),
    oneOf("verification_checks", t.result, "result", VERIFICATION_RESULTS),
    check(
      "verification_checks_shape",
      sql`(${t.result} = 'pass') = (${t.code} IS NULL) AND (${t.code} IS NULL OR ${t.code} ~ ${sql.raw(CODE)})
        AND jsonb_typeof(${t.evidence}) = 'object' AND octet_length(${t.evidence}::text) <= 16384`,
    ),
    index("verification_checks_verification_idx").on(t.verificationId, t.recordedAt),
    // one row per check of a job, also under concurrent inserts (the trigger's EXISTS alone is not)
    uniqueIndex("verification_checks_one_per_job").on(t.jobId, t.check),
  ],
);

/**
 * The queue of verify-only reads (ADR-032 §3.9): one row per read job of a verification, at most
 * one open per verification; a full re-read is a new row. Its own table, as the anchor queue
 * (ADR-023 §6): `jobs.action_id` stays NOT NULL. No tenant role reads or writes it; the worker
 * claims through owner functions, with the fencing token of ADR-001a.
 */
export const verificationJobs = pgTable(
  "verification_jobs",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    verificationId: uuid("verification_id")
      .notNull()
      .references(() => verifications.id),
    status: text("status").notNull().default("queued"),
    runAfter: tstz("run_after").notNull(),
    leaseUntil: tstz("lease_until"),
    claimToken: uuid("claim_token"),
    claims: integer("claims").notNull().default(0),
    createdAt: tstz("created_at").notNull(),
  },
  (t) => [
    oneOf("verification_jobs", t.status, "status", JOB_STATUSES),
    check(
      "verification_jobs_lease",
      sql`(${t.status} = 'claimed') = (${t.leaseUntil} IS NOT NULL) AND (${t.status} = 'claimed') = (${t.claimToken} IS NOT NULL) AND ${t.claims} >= 0`,
    ),
    uniqueIndex("verification_jobs_one_open")
      .on(t.verificationId)
      .where(sql`${t.status} IN ('queued', 'claimed')`),
    index("verification_jobs_due_idx").on(t.status, t.runAfter),
    // C-6: one org's open jobs in claim order, for the claim's turn per org.
    index("verification_jobs_org_open_idx")
      .on(t.orgId, t.runAfter, t.id)
      .where(sql`${t.status} IN ('queued', 'claimed')`),
  ],
);

// ADR-032 §3.6: a verification's signature (levyrail.verification_receipt.v1), one version, signed by
// the action receipts' keys (ADR-018a). Written only by the owner writer; see migration 0162.
export const verificationSignatures = pgTable(
  "verification_signatures",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    verificationId: uuid("verification_id")
      .notNull()
      .references(() => verifications.id),
    kid: text("kid")
      .notNull()
      .references(() => receiptSigningKeys.kid),
    payload: bytea("payload").notNull(),
    payloadSha256: bytea("payload_sha256").notNull(),
    signature: bytea("signature").notNull(),
    signedAt: tstz("signed_at").notNull().defaultNow(),
  },
  (t) => [
    unique("verification_signatures_kid_key").on(t.verificationId, t.kid),
    check(
      "verification_signatures_payload_size",
      sql`octet_length(${t.payload}) BETWEEN 2 AND 16384`,
    ),
    check("verification_signatures_payload_sha256", sql`${t.payloadSha256} = sha256(${t.payload})`),
    check("verification_signatures_signature_length", sql`octet_length(${t.signature}) = 64`),
    index("verification_signatures_org_idx").on(t.orgId),
    index("verification_signatures_kid_idx").on(t.kid),
  ],
);

// ADR-032 §3.6: the signing queue of verifications, one open job per verification, queued by the
// database in the transaction that decides the verdict (migration 0162). No tenant role reads it.
export const verificationSignJobs = pgTable(
  "verification_sign_jobs",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    verificationId: uuid("verification_id")
      .notNull()
      .references(() => verifications.id),
    status: text("status").notNull().default("queued"),
    runAfter: tstz("run_after").notNull(),
    leaseUntil: tstz("lease_until"),
    claimToken: uuid("claim_token"),
    claims: integer("claims").notNull().default(0),
    lapses: integer("lapses").notNull().default(0),
    createdAt: tstz("created_at").notNull(),
  },
  (t) => [
    oneOf("verification_sign_jobs", t.status, "status", JOB_STATUSES),
    check(
      "verification_sign_jobs_lease",
      sql`(${t.status} = 'claimed') = (${t.leaseUntil} IS NOT NULL) AND (${t.status} = 'claimed') = (${t.claimToken} IS NOT NULL) AND ${t.claims} >= 0 AND ${t.lapses} >= 0 AND ${t.lapses} <= ${t.claims}`,
    ),
    uniqueIndex("verification_sign_jobs_one_open")
      .on(t.verificationId)
      .where(sql`${t.status} IN ('queued', 'claimed')`),
    index("verification_sign_jobs_due_idx").on(t.status, t.runAfter),
  ],
);

/** ADR-034 §3: who confirms a receipt. */
export const CONFIRMATION_PARTIES = ["agency", "client"] as const;
export type ConfirmationParty = (typeof CONFIRMATION_PARTIES)[number];
export const CONFIRMATION_REQUEST_STATUSES = ["open", "used", "expired", "voided"] as const;
export type ConfirmationRequestStatus = (typeof CONFIRMATION_REQUEST_STATUSES)[number];
export const CONFIRMATION_EVENT_TYPES = [
  "confirmation.requested",
  "confirmation.request_expired",
  "confirmation.request_voided",
  "confirmation.confirmed",
  "confirmation.withdrawn",
  // the client org's address (§3.2): set, and checked with its code; the event names no address
  "confirmation.email_set",
  "confirmation.email_checked",
] as const;
export type ConfirmationEventType = (typeof CONFIRMATION_EVENT_TYPES)[number];

/**
 * ADR-034 §3.2: a request to the client org's checked address to confirm one receipt, with the hash
 * of its single-use link token (set by the worker that sends it). The address is here and in no
 * append-only table; the org's erasure clears it. No tenant role reads or writes the table.
 */
export const confirmationRequests = pgTable(
  "confirmation_requests",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    actionId: uuid("action_id").references(() => actions.id),
    verificationId: uuid("verification_id").references(() => verifications.id),
    /** The receipt's version when it was asked; a newer version ends the link. */
    receiptVersion: integer("receipt_version").notNull(),
    requestedByUserId: uuid("requested_by_user_id")
      .notNull()
      .references(() => users.id),
    /** Null only once the org is erased. */
    email: text("email"),
    /** When that address was checked with its code (§3.3, "Except through the address"). */
    emailCheckedAt: tstz("email_checked_at").notNull(),
    /** SHA-256 of the token's 22 characters, hex; null until the link is sent. */
    tokenHash: text("token_hash"),
    status: text("status").notNull().default("open"),
    createdAt: tstz("created_at").notNull(),
    expiresAt: tstz("expires_at").notNull(),
    closedAt: tstz("closed_at"),
  },
  (t) => [
    unique("confirmation_requests_token_hash_key").on(t.tokenHash),
    uniqueIndex("confirmation_requests_one_open_action")
      .on(t.actionId)
      .where(sql`${t.status} = 'open'`),
    uniqueIndex("confirmation_requests_one_open_verification")
      .on(t.verificationId)
      .where(sql`${t.status} = 'open'`),
    index("confirmation_requests_org_idx").on(t.orgId, t.createdAt),
    oneOf("confirmation_requests", t.status, "status", CONFIRMATION_REQUEST_STATUSES),
    check(
      "confirmation_requests_receipt",
      sql`num_nonnulls(${t.actionId}, ${t.verificationId}) = 1 AND ${t.receiptVersion} >= 1 AND (${t.verificationId} IS NULL OR ${t.receiptVersion} = 1)`,
    ),
    check(
      "confirmation_requests_shape",
      sql`(${t.tokenHash} IS NULL OR ${t.tokenHash} ~ '^[0-9a-f]{64}$')
        AND (${t.email} IS NULL OR (${t.email} = lower(${t.email}) AND ${t.email} ~ '^[!-~]{3,254}$' AND position('@' in ${t.email}) > 1))
        AND ${t.expiresAt} > ${t.createdAt} AND ${t.expiresAt} <= ${t.createdAt} + interval '7 days'
        AND (${t.status} = 'open') = (${t.closedAt} IS NULL)`,
    ),
  ],
);

export const CONFIRMATION_MAIL_STATUSES = [
  "pending",
  "retry",
  "unknown",
  "sent",
  "failed",
] as const;
/**
 * ADR-034 §3.2: the outbox row of a confirmation request's e-mail; it commits with the request
 * (rule 3). The worker records its attempt as `unknown` before the call (rule 5): no answer stays
 * `unknown` and is never sent again. No address and no token here; no tenant role reads it.
 */
export const confirmationRequestMails = pgTable(
  "confirmation_request_mails",
  {
    requestId: uuid("request_id")
      .primaryKey()
      .references(() => confirmationRequests.id),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    status: text("status").notNull().default("pending"),
    attempt: integer("attempt").notNull().default(0),
    nextAttemptAt: tstz("next_attempt_at").notNull(),
    claimedAt: tstz("claimed_at"),
    /** A closed word, never the provider's text. */
    reason: text("reason"),
    finishedAt: tstz("finished_at"),
  },
  (t) => [
    index("confirmation_request_mails_due_idx")
      .on(t.nextAttemptAt)
      .where(sql`${t.status} IN ('pending', 'retry')`),
    index("confirmation_request_mails_org_idx").on(t.orgId),
    oneOf("confirmation_request_mails", t.status, "status", CONFIRMATION_MAIL_STATUSES),
    check(
      "confirmation_request_mails_shape",
      sql`${t.attempt} BETWEEN 0 AND 5 AND (${t.status} = 'pending') = (${t.attempt} = 0 AND ${t.finishedAt} IS NULL)
        AND (${t.claimedAt} IS NULL) = (${t.attempt} = 0)
        AND (${t.status} NOT IN ('sent', 'failed') OR ${t.finishedAt} IS NOT NULL)
        AND (${t.status} NOT IN ('pending', 'retry') OR ${t.finishedAt} IS NULL)
        AND (${t.reason} IS NULL OR ${t.reason} ~ '^[a-z][a-z0-9_]{0,63}$')`,
    ),
  ],
);

/**
 * ADR-034 §3.3: a confirmation's signature (levyrail.confirmation.v1), by the action receipts' keys
 * (ADR-018a). Written only by the owner writer. The org's erasure deletes it: its payload holds the
 * receipt's hash, which the erasure also takes out of the ledger.
 */
export const confirmationSignatures = pgTable(
  "confirmation_signatures",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    confirmationId: uuid("confirmation_id")
      .notNull()
      .references(() => receiptConfirmations.id),
    kid: text("kid")
      .notNull()
      .references(() => receiptSigningKeys.kid),
    payload: bytea("payload").notNull(),
    payloadSha256: bytea("payload_sha256").notNull(),
    signature: bytea("signature").notNull(),
    signedAt: tstz("signed_at").notNull().defaultNow(),
  },
  (t) => [
    unique("confirmation_signatures_kid_key").on(t.confirmationId, t.kid),
    check(
      "confirmation_signatures_payload_size",
      sql`octet_length(${t.payload}) BETWEEN 2 AND 16384`,
    ),
    check("confirmation_signatures_payload_sha256", sql`${t.payloadSha256} = sha256(${t.payload})`),
    check("confirmation_signatures_signature_length", sql`octet_length(${t.signature}) = 64`),
    index("confirmation_signatures_org_idx").on(t.orgId),
    index("confirmation_signatures_kid_idx").on(t.kid),
  ],
);

/** ADR-034 §4.2: the three lists of a receipt's evidence pack, each signed on its own. */
export const EVIDENCE_PACK_AUDIENCES = ["private", "private_withheld", "public"] as const;

/**
 * ADR-034 §4.2, §4.3: the signed lists of a receipt's evidence pack, with the payload, the signature and
 * the PDF's bytes. The latest row (`seq`) of a receipt and an audience is the one a pack serves. Only the
 * latest keeps its PDF; the lists and their signatures stay. The erasure deletes them.
 */
export const evidencePacks = pgTable(
  "evidence_packs",
  {
    id: pk(),
    seq: bigint("seq", { mode: "bigint" }).generatedAlwaysAsIdentity().unique(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    actionId: uuid("action_id").references(() => actions.id),
    verificationId: uuid("verification_id").references(() => verifications.id),
    audience: text("audience").notNull(),
    manifest: bytea("manifest").notNull(),
    summaryPdf: bytea("summary_pdf"),
    kid: text("kid")
      .notNull()
      .references(() => receiptSigningKeys.kid),
    payload: bytea("payload").notNull(),
    payloadSha256: bytea("payload_sha256").notNull(),
    signature: bytea("signature").notNull(),
    signedAt: tstz("signed_at").notNull().defaultNow(),
  },
  (t) => [
    oneOf("evidence_packs", t.audience, "audience", EVIDENCE_PACK_AUDIENCES),
    check("evidence_packs_one_receipt", sql`num_nonnulls(${t.actionId}, ${t.verificationId}) = 1`),
    check(
      "evidence_packs_public_action",
      sql`${t.audience} <> 'public' OR ${t.actionId} IS NOT NULL`,
    ),
    check(
      "evidence_packs_sizes",
      sql`octet_length(${t.manifest}) BETWEEN 2 AND 26214400 AND octet_length(${t.summaryPdf}) BETWEEN 1 AND 26214400 AND octet_length(${t.payload}) BETWEEN 2 AND 16384`,
    ),
    check("evidence_packs_payload_sha256", sql`${t.payloadSha256} = sha256(${t.payload})`),
    check("evidence_packs_signature_length", sql`octet_length(${t.signature}) = 64`),
    index("evidence_packs_action_idx").on(t.actionId, t.audience, t.seq),
    index("evidence_packs_verification_idx").on(t.verificationId, t.audience, t.seq),
    index("evidence_packs_org_idx").on(t.orgId),
    index("evidence_packs_kid_idx").on(t.kid),
  ],
);

/**
 * The queue that has those lists built and signed (ADR-034 §4.2). At most one queued and one claimed job
 * per receipt and audience: a change that arrives while a list is being built queues the next one.
 */
export const evidencePackSignJobs = pgTable(
  "evidence_pack_sign_jobs",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    actionId: uuid("action_id").references(() => actions.id),
    verificationId: uuid("verification_id").references(() => verifications.id),
    audience: text("audience").notNull(),
    status: text("status").notNull().default("queued"),
    runAfter: tstz("run_after").notNull(),
    leaseUntil: tstz("lease_until"),
    claimToken: uuid("claim_token"),
    claims: integer("claims").notNull().default(0),
    lapses: integer("lapses").notNull().default(0),
    createdAt: tstz("created_at").notNull(),
  },
  (t) => [
    oneOf("evidence_pack_sign_jobs", t.audience, "audience", EVIDENCE_PACK_AUDIENCES),
    oneOf("evidence_pack_sign_jobs", t.status, "status", JOB_STATUSES),
    check(
      "evidence_pack_sign_jobs_receipt",
      sql`num_nonnulls(${t.actionId}, ${t.verificationId}) = 1 AND (${t.audience} <> 'public' OR ${t.actionId} IS NOT NULL)`,
    ),
    check(
      "evidence_pack_sign_jobs_lease",
      sql`(${t.status} = 'claimed') = (${t.leaseUntil} IS NOT NULL) AND (${t.status} = 'claimed') = (${t.claimToken} IS NOT NULL) AND ${t.claims} >= 0 AND ${t.lapses} >= 0 AND ${t.lapses} <= ${t.claims}`,
    ),
    uniqueIndex("evidence_pack_sign_jobs_one_queued")
      .on(sql`coalesce(${t.actionId}, ${t.verificationId})`, t.audience)
      .where(sql`${t.status} = 'queued'`),
    uniqueIndex("evidence_pack_sign_jobs_one_claimed")
      .on(sql`coalesce(${t.actionId}, ${t.verificationId})`, t.audience)
      .where(sql`${t.status} = 'claimed'`),
    index("evidence_pack_sign_jobs_due_idx").on(t.status, t.runAfter),
    // the oldest waiting jobs of each org: the orgs take turns (claim_evidence_pack_sign_job, 0204)
    index("evidence_pack_sign_jobs_turn_idx")
      .on(t.orgId, t.runAfter, t.id)
      .where(sql`${t.status} = 'queued'`),
    // the latest job of a receipt and audience: whether its build was given up (evidence_pack_pending)
    index("evidence_pack_sign_jobs_ended_idx")
      .on(sql`coalesce(${t.actionId}, ${t.verificationId})`, t.audience, t.createdAt)
      .where(sql`${t.status} IN ('done', 'cancelled')`),
  ],
);

/** One job per confirmation or withdrawal, queued in its transaction (rule 3); the worker claims it. */
export const confirmationSignJobs = pgTable(
  "confirmation_sign_jobs",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    confirmationId: uuid("confirmation_id")
      .notNull()
      .references(() => receiptConfirmations.id),
    status: text("status").notNull().default("queued"),
    runAfter: tstz("run_after").notNull(),
    leaseUntil: tstz("lease_until"),
    claimToken: uuid("claim_token"),
    claims: integer("claims").notNull().default(0),
    lapses: integer("lapses").notNull().default(0),
    createdAt: tstz("created_at").notNull(),
  },
  (t) => [
    oneOf("confirmation_sign_jobs", t.status, "status", JOB_STATUSES),
    check(
      "confirmation_sign_jobs_lease",
      sql`(${t.status} = 'claimed') = (${t.leaseUntil} IS NOT NULL) AND (${t.status} = 'claimed') = (${t.claimToken} IS NOT NULL) AND ${t.claims} >= 0 AND ${t.lapses} >= 0 AND ${t.lapses} <= ${t.claims}`,
    ),
    uniqueIndex("confirmation_sign_jobs_one_open")
      .on(t.confirmationId)
      .where(sql`${t.status} IN ('queued', 'claimed')`),
    index("confirmation_sign_jobs_due_idx").on(t.status, t.runAfter),
  ],
);

/**
 * ADR-034 §3.2: where the client org's confirmation links go. A table of its own, not a column of
 * `organizations`, which every role of the org reads: no tenant role reads or writes this one. The
 * agency sets the address; it takes requests once its 6-digit code came back. The erasure deletes it.
 */
export const clientConfirmationEmails = pgTable(
  "client_confirmation_emails",
  {
    orgId: uuid("org_id")
      .primaryKey()
      .references(() => organizations.id),
    email: text("email").notNull(),
    setByUserId: uuid("set_by_user_id")
      .notNull()
      .references(() => users.id),
    setAt: tstz("set_at").notNull(),
    /** Null while unchecked. */
    checkedAt: tstz("checked_at"),
    /** HMAC-SHA-256 of the code under the server's key, hex; null once it was used. */
    codeHmac: text("code_hmac"),
    codeExpiresAt: tstz("code_expires_at").notNull(),
    codeAttempts: integer("code_attempts").notNull().default(0),
  },
  (t) => [
    check(
      "client_confirmation_emails_shape",
      sql`${t.email} = lower(${t.email}) AND ${t.email} ~ '^[!-~]{3,254}$' AND position('@' in ${t.email}) > 1
        AND (${t.codeHmac} IS NULL OR ${t.codeHmac} ~ '^[0-9a-f]{64}$')
        AND (${t.checkedAt} IS NULL) = (${t.codeHmac} IS NOT NULL)
        AND ${t.codeAttempts} BETWEEN 0 AND 5
        AND ${t.codeExpiresAt} > ${t.setAt} AND ${t.codeExpiresAt} <= ${t.setAt} + interval '30 minutes'`,
    ),
  ],
);

/**
 * ADR-034 §3.3: the ledger of confirmations and withdrawals, append-only. A withdrawal is a row that
 * names the confirmation it withdraws; a confirmation is active until one does. At most one is active
 * per receipt and party. Names no address; `user_id` is never in an answer.
 */
export const receiptConfirmations = pgTable(
  "receipt_confirmations",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    actionId: uuid("action_id").references(() => actions.id),
    verificationId: uuid("verification_id").references(() => verifications.id),
    receiptVersion: integer("receipt_version").notNull(),
    /** SHA-256 of the confirmed version's signed payload. Null only once the org is erased. */
    receiptPayloadSha256: bytea("receipt_payload_sha256"),
    party: text("party").notNull(),
    withdraws: uuid("withdraws").references((): AnyPgColumn => receiptConfirmations.id),
    /** The agency person's user in the client org; null for the client. */
    userId: uuid("user_id").references(() => users.id),
    /** The link the client used; null for the agency. */
    requestId: uuid("request_id").references(() => confirmationRequests.id),
    confirmedAt: tstz("confirmed_at").notNull(),
    /**
     * A client withdrawal through an address checked after the confirmation it withdraws (§3.3). Not
     * signed. The guard computes it; false on every other row.
     */
    addressChangedSinceConfirmation: boolean("address_changed_since_confirmation")
      .notNull()
      .default(false),
  },
  (t) => [
    unique("receipt_confirmations_withdraws_key").on(t.withdraws),
    unique("receipt_confirmations_request_id_key").on(t.requestId),
    index("receipt_confirmations_action_idx").on(t.actionId, t.confirmedAt),
    index("receipt_confirmations_verification_idx").on(t.verificationId, t.confirmedAt),
    index("receipt_confirmations_org_time_idx").on(t.orgId, t.confirmedAt),
    oneOf("receipt_confirmations", t.party, "party", CONFIRMATION_PARTIES),
    check(
      "receipt_confirmations_receipt",
      sql`num_nonnulls(${t.actionId}, ${t.verificationId}) = 1 AND ${t.receiptVersion} >= 1 AND (${t.verificationId} IS NULL OR ${t.receiptVersion} = 1)`,
    ),
    check(
      "receipt_confirmations_shape",
      sql`(${t.party} = 'agency') = (${t.userId} IS NOT NULL) AND (${t.party} = 'client') = (${t.requestId} IS NOT NULL)
        AND ${t.withdraws} IS DISTINCT FROM ${t.id}
        AND (${t.receiptPayloadSha256} IS NULL OR octet_length(${t.receiptPayloadSha256}) = 32)`,
    ),
  ],
);

/**
 * ADR-034 §3 (rule 3): what happened to a receipt's confirmations and requests, append-only, ids
 * only. Its own ledger: a row in `action_events` would move the basis of a receipt's next version.
 */
export const confirmationEvents = pgTable(
  "confirmation_events",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    type: text("type").notNull(),
    confirmationId: uuid("confirmation_id").references(() => receiptConfirmations.id),
    requestId: uuid("request_id").references(() => confirmationRequests.id),
    /** The agency person who did it; null for the client and for the system. */
    actorUserId: uuid("actor_user_id").references(() => users.id),
    occurredAt: tstz("occurred_at").notNull(),
  },
  (t) => [
    index("confirmation_events_org_idx").on(t.orgId, t.occurredAt),
    oneOf("confirmation_events", t.type, "type", CONFIRMATION_EVENT_TYPES),
    check(
      "confirmation_events_refs",
      sql`(${t.type} IN ('confirmation.confirmed', 'confirmation.withdrawn')) = (${t.confirmationId} IS NOT NULL)
        AND (${t.type} IN ('confirmation.email_set', 'confirmation.email_checked'))
          = (num_nonnulls(${t.confirmationId}, ${t.requestId}) = 0)`,
    ),
  ],
);

/**
 * Every real leaf's place in its batch's tree, over all leaf kinds (ADR-023 §2.1, amended): one row
 * per leaf, taken by the leaf's own insert trigger, so `(batch_id, leaf_index)` is unique across the
 * receipt and verification leaf tables by constraint. Global, no tenant column, RLS on with no
 * policy and no grant: no runtime role reads or writes it. Deleted only with its leaf, by erasure.
 */
export const anchorLeafSlots = pgTable(
  "anchor_leaf_slots",
  {
    batchId: uuid("batch_id")
      .notNull()
      .references(() => receiptAnchorBatches.id),
    leafIndex: integer("leaf_index").notNull(),
    kind: text("kind").notNull(),
  },
  (t) => [
    primaryKey({ name: "anchor_leaf_slots_pk", columns: [t.batchId, t.leafIndex] }),
    check("anchor_leaf_slots_leaf_index", sql`${t.leafIndex} >= 0`),
    check("anchor_leaf_slots_kind", sql`${t.kind} IN ('receipt', 'verification', 'confirmation')`),
  ],
);

/**
 * One leaf per stored verification signature (ADR-023 §2.1 amended, ADR-032 §3.6), in the form of
 * `receipt_anchor_leaves`: its place in its batch's tree, its secret salt and its inclusion path.
 * Tenant rows (RLS). Append-only; deleted only by erasure (its signature stays, ADR-032 §3.9).
 */
export const verificationAnchorLeaves = pgTable(
  "verification_anchor_leaves",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    /** The signature (checked by a trigger, not a foreign key, as for receipt leaves; see 0122). */
    verificationSignatureId: uuid("verification_signature_id")
      .notNull()
      .unique("verification_anchor_leaves_signature_key"),
    verificationId: uuid("verification_id")
      .notNull()
      .references(() => verifications.id),
    batchId: uuid("batch_id")
      .notNull()
      .references(() => receiptAnchorBatches.id),
    leafIndex: integer("leaf_index").notNull(),
    leafHash: bytea("leaf_hash").notNull(),
    salt: bytea("salt").notNull(),
    /** The sibling hashes from the leaf up, 32 bytes each: 32 × log2(tree_size) bytes. */
    path: bytea("path").notNull(),
  },
  (t) => [
    unique("verification_anchor_leaves_batch_index_key").on(t.batchId, t.leafIndex),
    check("verification_anchor_leaves_leaf_index", sql`${t.leafIndex} >= 0`),
    check("verification_anchor_leaves_leaf_hash_length", sql`octet_length(${t.leafHash}) = 32`),
    check("verification_anchor_leaves_salt_length", sql`octet_length(${t.salt}) = 32`),
    check(
      "verification_anchor_leaves_path_length",
      sql`octet_length(${t.path}) BETWEEN 128 AND 640 AND octet_length(${t.path}) % 32 = 0`,
    ),
    index("verification_anchor_leaves_org_idx").on(t.orgId),
    index("verification_anchor_leaves_verification_idx").on(t.verificationId),
  ],
);

/**
 * One leaf per stored confirmation signature (ADR-023 §2.1, third source; ADR-034 §3.3), in the form
 * of `verification_anchor_leaves`. Tenant rows (RLS). Append-only; the erasure deletes a leaf with its
 * salt, and its signature after it.
 */
export const confirmationAnchorLeaves = pgTable(
  "confirmation_anchor_leaves",
  {
    id: pk(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    /** The signature (checked by a trigger, not a foreign key, as for receipt leaves; see 0122). */
    confirmationSignatureId: uuid("confirmation_signature_id")
      .notNull()
      .unique("confirmation_anchor_leaves_signature_key"),
    confirmationId: uuid("confirmation_id")
      .notNull()
      .references(() => receiptConfirmations.id),
    batchId: uuid("batch_id")
      .notNull()
      .references(() => receiptAnchorBatches.id),
    leafIndex: integer("leaf_index").notNull(),
    leafHash: bytea("leaf_hash").notNull(),
    salt: bytea("salt").notNull(),
    /** The sibling hashes from the leaf up, 32 bytes each: 32 × log2(tree_size) bytes. */
    path: bytea("path").notNull(),
  },
  (t) => [
    unique("confirmation_anchor_leaves_batch_index_key").on(t.batchId, t.leafIndex),
    check("confirmation_anchor_leaves_leaf_index", sql`${t.leafIndex} >= 0`),
    check("confirmation_anchor_leaves_leaf_hash_length", sql`octet_length(${t.leafHash}) = 32`),
    check("confirmation_anchor_leaves_salt_length", sql`octet_length(${t.salt}) = 32`),
    check(
      "confirmation_anchor_leaves_path_length",
      sql`octet_length(${t.path}) BETWEEN 128 AND 640 AND octet_length(${t.path}) % 32 = 0`,
    ),
    index("confirmation_anchor_leaves_org_idx").on(t.orgId),
    index("confirmation_anchor_leaves_confirmation_idx").on(t.confirmationId),
  ],
);

/**
 * F16-48 + L1-1 (0194): an org whose own site reads were slow in a lease. Written only by
 * `note_site_read` (the worker role, from a job row it holds); read only by `claim_jobs`, which
 * hands out that org's site-reading jobs after every other due job while `slow_until` is ahead.
 * Row-level security with no policy and no grant: no runtime role reads or writes it directly.
 */
export const orgSiteSlowness = pgTable(
  "org_site_slowness",
  {
    orgId: uuid("org_id")
      .primaryKey()
      .references(() => organizations.id),
    slowUntil: tstz("slow_until").notNull(),
    strikes: integer("strikes").notNull().default(0),
    updatedAt: tstz("updated_at").notNull(),
  },
  (t) => [check("org_site_slowness_strikes", sql`${t.strikes} BETWEEN 0 AND 12`)],
);

/**
 * C-6 (ADR-032 §3.10): the time each org was last served by a job claim, per lane. A claim serves
 * the orgs least recently served first, one job each per round, so one org's backlog cannot hold
 * the others back. No runtime role has a grant; only the SECURITY DEFINER claims write it.
 */
export const orgClaimTurns = pgTable(
  "org_claim_turns",
  {
    lane: text("lane").notNull(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    lastClaimedAt: tstz("last_claimed_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.lane, t.orgId] }),
    check("org_claim_turns_lane", sql`${t.lane} IN ('verification')`),
  ],
);

/**
 * ADR-041 §3 (proposed, not accepted): a person's authenticator-app second step. One row per
 * person; the active secret and a pending one (while a new app is set up) in separate columns.
 * Each is sealed by the API (nonce, ciphertext and tag in one value; the person id bound in), never
 * stored in clear. `last_step` is the newest accepted 30-second step: a step at or below it is
 * refused. RLS on, no policy, no grant: only the auth role's SECURITY DEFINER functions touch it.
 */
export const personSecondSteps = pgTable(
  "person_second_steps",
  {
    personId: uuid("person_id")
      .primaryKey()
      .references(() => people.id),
    secretSealed: bytea("secret_sealed"),
    secretKeyId: text("secret_key_id"),
    enabledAt: tstz("enabled_at"),
    lastStep: bigint("last_step", { mode: "bigint" })
      .notNull()
      .default(sql`0`),
    pendingSealed: bytea("pending_sealed"),
    pendingKeyId: text("pending_key_id"),
    pendingAt: tstz("pending_at"),
  },
  (t) => [
    check(
      "person_second_steps_active",
      sql`(${t.secretSealed} IS NULL) = (${t.secretKeyId} IS NULL) AND (${t.secretSealed} IS NULL) = (${t.enabledAt} IS NULL) AND (${t.secretSealed} IS NULL OR octet_length(${t.secretSealed}) BETWEEN 40 AND 200)`,
    ),
    check(
      "person_second_steps_pending",
      sql`(${t.pendingSealed} IS NULL) = (${t.pendingKeyId} IS NULL) AND (${t.pendingSealed} IS NULL) = (${t.pendingAt} IS NULL) AND (${t.pendingSealed} IS NULL OR octet_length(${t.pendingSealed}) BETWEEN 40 AND 200)`,
    ),
    check(
      "person_second_steps_key_ids",
      sql`(${t.secretKeyId} IS NULL OR ${t.secretKeyId} ~ '^[a-z0-9_-]{1,32}$') AND (${t.pendingKeyId} IS NULL OR ${t.pendingKeyId} ~ '^[a-z0-9_-]{1,32}$')`,
    ),
    check("person_second_steps_last_step", sql`${t.lastStep} >= 0`),
  ],
);

/** ADR-041 §2.5 (proposed): ten recovery codes of a person, sealed as the secret is; used once. */
export const personRecoveryCodes = pgTable(
  "person_recovery_codes",
  {
    personId: uuid("person_id")
      .notNull()
      .references(() => personSecondSteps.personId, { onDelete: "cascade" }),
    n: smallint("n").notNull(),
    codeSealed: bytea("code_sealed").notNull(),
    keyId: text("key_id").notNull(),
    createdAt: tstz("created_at").notNull(),
    usedAt: tstz("used_at"),
  },
  (t) => [
    primaryKey({ columns: [t.personId, t.n] }),
    check("person_recovery_codes_n", sql`${t.n} BETWEEN 1 AND 10`),
    check(
      "person_recovery_codes_sealed",
      sql`octet_length(${t.codeSealed}) BETWEEN 30 AND 200 AND ${t.keyId} ~ '^[a-z0-9_-]{1,32}$'`,
    ),
    check("person_recovery_codes_used", sql`${t.usedAt} IS NULL OR ${t.usedAt} >= ${t.createdAt}`),
  ],
);

export const SECOND_STEP_MAIL_KINDS = [
  "two_step_enabled",
  "two_step_disabled",
  "two_step_replaced",
  "two_step_reset",
  "recovery_codes_replaced",
  "recovery_code_used",
  "second_step_cap_reached",
] as const;

/**
 * ADR-041 §2.3 (proposed): a mail owed to a person about their second step, written by
 * two_step_event in the transaction of the change and sent by a worker job. It holds the person
 * and the kind only: no address, no code (the worker reads the address when it sends). RLS on, no
 * policy, no grant.
 */
export const secondStepMails = pgTable(
  "second_step_mails",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    personId: uuid("person_id")
      .notNull()
      .references(() => people.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    createdAt: tstz("created_at").notNull(),
    sentAt: tstz("sent_at"),
  },
  (t) => [
    oneOf("second_step_mails", t.kind, "kind", SECOND_STEP_MAIL_KINDS),
    index("second_step_mails_unsent_idx")
      .on(t.createdAt)
      .where(sql`${t.sentAt} IS NULL`),
  ],
);

/**
 * ADR-041 §2.4 (proposed): the ticket between the first and the second step. No session exists
 * before it is consumed. Only SHA-256 hashes of the ticket and of its browser cookie are stored.
 */
export const secondStepTickets = pgTable(
  "second_step_tickets",
  {
    id: pk(),
    ticketHash: text("ticket_hash").notNull().unique(),
    browserHash: text("browser_hash").notNull(),
    personId: uuid("person_id")
      .notNull()
      .references(() => people.id),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    purpose: text("purpose").notNull(),
    pendingProvider: text("pending_provider"),
    pendingSubject: text("pending_subject"),
    createdAt: tstz("created_at").notNull(),
    expiresAt: tstz("expires_at").notNull(),
    tries: smallint("tries").notNull().default(0),
    // The kind of the last try second_step_try counted and let through; a finish or confirm needs
    // it to match what is claimed and clears it (one counted try, one claim).
    countedKind: text("counted_kind"),
    consumedAt: tstz("consumed_at"),
  },
  (t) => [
    foreignKey({
      columns: [t.personId, t.orgId],
      foreignColumns: [users.personId, users.orgId],
      name: "second_step_tickets_user_of_org",
    }),
    hexSha256Check("second_step_tickets", t.ticketHash, "ticket_hash"),
    hexSha256Check("second_step_tickets", t.browserHash, "browser_hash"),
    check("second_step_tickets_purpose", sql`${t.purpose} IN ('verify', 'setup')`),
    check(
      "second_step_tickets_identity",
      sql`(${t.pendingProvider} IS NULL) = (${t.pendingSubject} IS NULL)`,
    ),
    check(
      "second_step_tickets_times",
      sql`${t.expiresAt} > ${t.createdAt} AND ${t.expiresAt} <= ${t.createdAt} + interval '15 minutes' AND (${t.consumedAt} IS NULL OR ${t.consumedAt} >= ${t.createdAt})`,
    ),
    check("second_step_tickets_tries", sql`${t.tries} BETWEEN 0 AND 5`),
    check(
      "second_step_tickets_counted_kind",
      sql`${t.countedKind} IS NULL OR ${t.countedKind} IN ('app', 'recovery')`,
    ),
    index("second_step_tickets_person_idx").on(t.personId),
    index("second_step_tickets_created_idx").on(t.createdAt),
  ],
);
