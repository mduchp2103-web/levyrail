// The closed list of reasons a block gives (ADR-012 §2.5: `reason`, "a closed code, or null"). The
// words a person reads are made by the web from these codes; nothing here is prose.

export const REASON_CODES = [
  // Row 1: the facts or the table cannot support a result.
  "facts_malformed",
  "supply_goods",
  "customer_outside_eu",
  "territory_not_mainland",
  "multiple_establishments",
  "rates_table_stale",
  // Row 2.
  "outside_level_1",
  // Row 4.
  "no_usable_vat_number",
  "vat_prefix_gr_use_el",
  // Row 5.
  "vat_number_not_valid_or_checkable",
  // Row 6.
  "vies_not_asked",
  "vies_unavailable",
  // Rows 12 and 13.
  "threshold_needs_eu_supplier",
  "threshold_not_known",
] as const;

export type ReasonCode = (typeof REASON_CODES)[number];
