import {
  type AnyPgColumn,
  boolean,
  date,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  unique,
  uuid,
  check,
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

export const taxDeterminations = pgTable(
  "tax_determinations",
  {
    id: pk(),
    transactionId: uuid("transaction_id")
      .notNull()
      .references(() => transactions.id),
    rulePackId: uuid("rule_pack_id").references(() => rulePacks.id),
    jurisdictionCode: text("jurisdiction_code")
      .notNull()
      .references(() => jurisdictions.code),
    regime: taxRegime("regime").notNull(),
    rateNum: bigNumeric("rate_num").notNull(),
    rateDen: bigNumeric("rate_den").notNull(),
    taxNum: bigNumeric("tax_num").notNull(),
    taxDen: bigNumeric("tax_den").notNull(),
    currency: text("currency").notNull(),
    explanation: text("explanation").notNull(),
    status: determinationStatus("status").notNull(),
    computedAt: tstz("computed_at").notNull().defaultNow(),
  },
  (t) => [
    index("tax_determinations_transaction_idx").on(t.transactionId, t.computedAt),
    ...rationalChecks("tax_determinations", "rate", t.rateNum, t.rateDen),
    ...rationalChecks("tax_determinations", "tax", t.taxNum, t.taxDen),
  ],
);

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
