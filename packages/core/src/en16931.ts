/**
 * EN 16931 VAT category codes (UNTDID 5305 subset used by EN 16931) and the VATEX exemption
 * reason code for reverse charge. Static table; see docs/decisions/2026-11-18-may-thue-loi.md
 * for the source and the version of the code lists.
 */
export const EN16931_CODE_LISTS = {
  source:
    "European Commission, Registry of supporting artefacts to implement EN 16931: code lists (sheets 5305 and VATEX)",
  url: "https://ec.europa.eu/digital-building-blocks/sites/display/DIGITAL/Registry+of+supporting+artefacts+to+implement+EN16931",
  /** Same version as packages/contracts/src/en16931.ts (generated from the official file). */
  version: "v18 (used from 2026-11-15)",
} as const;

export const EN16931_CATEGORIES = {
  S: "Standard rate",
  Z: "Zero rated goods",
  E: "Exempt from tax",
  AE: "VAT reverse charge",
  K: "VAT exempt for EEA intra-community supply of goods and services",
  G: "Free export item, tax not charged",
  O: "Services outside scope of tax",
} as const;

export type En16931Category = keyof typeof EN16931_CATEGORIES;

/** Field names as in @levyrail/contracts `TaxDetermination`. */
export interface En16931 {
  vat_category: En16931Category;
  exemption_reason_code: string | null;
}

/** Only S and AE can arise in the MVP scope; Z, E, K, G and O are declared for later. */
export function en16931For(mechanism: "standard" | "reduced" | "reverse_charge"): En16931 {
  return mechanism === "reverse_charge"
    ? { vat_category: "AE", exemption_reason_code: "VATEX-EU-AE" }
    : { vat_category: "S", exemption_reason_code: null };
}
