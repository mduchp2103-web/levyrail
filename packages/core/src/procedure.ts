/**
 * EU procedural rules used by the engine (CLAUDE.md rule 3). Each step has a rule_id, its legal
 * basis, the official EUR-Lex link and the place in the pinned snapshot it was read from.
 * Values that differ per country never live here: they come from the RulePack.
 */

const DIRECTIVE = {
  source: "eu-vat-directive",
  snapshot: "f632b4b270c8e15e65a9183098deff6562b97af79b696abfcd43322bbfe9fd30",
  url: "https://eur-lex.europa.eu/eli/dir/2006/112/oj",
  title: "Council Directive 2006/112/EC",
} as const;

const REGULATION = {
  source: "eu-vat-implementing-regulation",
  snapshot: "4e7be8d92dce845b1d0d7ee4ebf0210e19c3d2d50f3f2163255133a16290f47e",
  url: "https://eur-lex.europa.eu/eli/reg_impl/2011/282/oj",
  title: "Council Implementing Regulation (EU) No 282/2011",
} as const;

export interface ProcedureStep {
  rule_id: string;
  instrument: string;
  article: string;
  url: string;
  source: string;
  snapshot: string;
  /** Line of the article heading in the snapshot text. */
  location: string;
  summary: string;
}

const step = (
  rule_id: string,
  law: typeof DIRECTIVE | typeof REGULATION,
  article: string,
  line: number,
  summary: string,
): ProcedureStep => ({
  rule_id,
  instrument: law.title,
  article,
  url: law.url,
  source: law.source,
  snapshot: law.snapshot,
  location: `${article}, snapshot line ${line}`,
  summary,
});

export const EU_PROCEDURE = {
  ESS_DEFINITION: step(
    "EU-PROC-ESS-DEFINITION",
    REGULATION,
    "Article 7",
    196,
    "Electronically supplied services: delivered over an electronic network, essentially automated, minimal human intervention.",
  ),
  CUSTOMER_TAXABLE_VAT_ID: step(
    "EU-PROC-CUSTOMER-TAXABLE-VAT-ID",
    REGULATION,
    "Article 18(1)(a)",
    350,
    "Unless he has information to the contrary, the supplier may regard the customer as taxable when the customer communicated a VAT number confirmed valid, with name and address.",
  ),
  CUSTOMER_NON_TAXABLE_NO_VAT_ID: step(
    "EU-PROC-CUSTOMER-NON-TAXABLE-NO-VAT-ID",
    REGULATION,
    "Article 18(2)",
    350,
    "For electronically supplied services the supplier may regard a customer in the Community as non-taxable as long as no VAT number was communicated.",
  ),
  CUSTOMER_LOCATION_EVIDENCE: step(
    "EU-PROC-CUSTOMER-LOCATION-EVIDENCE",
    REGULATION,
    "Article 24b(d) and Article 24f",
    413,
    "The customer is presumed to be where two items of non-contradictory evidence of Article 24f point.",
  ),
  CUSTOMER_LOCATION_REDUCED_EVIDENCE: step(
    "EU-PROC-CUSTOMER-LOCATION-REDUCED-EVIDENCE",
    REGULATION,
    "Article 24b, second paragraph",
    413,
    "Below the threshold, a supplier established in a Member State may rely on one item of evidence.",
  ),
  CUSTOMER_LOCATION_REBUTTAL: step(
    "EU-PROC-CUSTOMER-LOCATION-REBUTTAL",
    REGULATION,
    "Article 24d",
    433,
    "Rebuttal of presumptions on non-contradictory evidence.",
  ),
  PLACE_B2B: step(
    "EU-PROC-PLACE-B2B",
    DIRECTIVE,
    "Article 44",
    1003,
    "Services to a taxable person are supplied where that person has established his business.",
  ),
  PLACE_B2C_ESS: step(
    "EU-PROC-PLACE-B2C-ESS",
    DIRECTIVE,
    "Article 58",
    1076,
    "Electronically supplied services to a non-taxable person are supplied where that person is established or resides.",
  ),
  SMALL_SELLER_THRESHOLD: step(
    "EU-PROC-SMALL-SELLER-THRESHOLD",
    DIRECTIVE,
    "Article 59c",
    1125,
    "Article 58 does not apply when the supplier is established only in one Member State and its cross-border B2C supplies stay within EUR 10 000 in the current and preceding year; the supplier may opt out.",
  ),
  REVERSE_CHARGE: step(
    "EU-PROC-REVERSE-CHARGE",
    DIRECTIVE,
    "Article 196",
    2205,
    "VAT is payable by the taxable customer of Article 44 services supplied by a supplier not established in that Member State.",
  ),
  PLATFORM_COMMISSIONAIRE: step(
    "EU-PROC-PLATFORM-COMMISSIONAIRE",
    DIRECTIVE,
    "Article 28",
    879,
    "A taxable person acting in his own name on behalf of another in a supply of services is deemed to have received and supplied the services himself.",
  ),
  PLATFORM_PAYMENT_ONLY: step(
    "EU-PROC-PLATFORM-PAYMENT-ONLY",
    REGULATION,
    "Article 9a(3)",
    261,
    "Article 9a does not apply to a taxable person who only processes payments and takes no part in the supply.",
  ),
  PLATFORM_CANNOT_DESIGNATE: step(
    "EU-PROC-PLATFORM-CANNOT-DESIGNATE",
    REGULATION,
    "Article 9a(1), third subparagraph",
    261,
    "A taxable person who authorises the charge or the delivery, or sets the general terms and conditions, may not indicate another person as the supplier.",
  ),
  PLATFORM_PROVIDER_INDICATED: step(
    "EU-PROC-PLATFORM-PROVIDER-INDICATED",
    REGULATION,
    "Article 9a(1), first and second subparagraphs",
    261,
    "The provider is the supplier when explicitly indicated on the documents (points (a) and (b)) and in the contractual arrangements.",
  ),
  PLATFORM_PRESUMED_SUPPLIER: step(
    "EU-PROC-PLATFORM-PRESUMED-SUPPLIER",
    REGULATION,
    "Article 9a(1), first subparagraph",
    261,
    "Otherwise the taxable person taking part in the supply through an interface or portal is presumed to act in his own name.",
  ),
} as const satisfies Record<string, ProcedureStep>;

export type ProcedureKey = keyof typeof EU_PROCEDURE;

export const ALL_PROCEDURE_STEPS: readonly ProcedureStep[] = Object.values(EU_PROCEDURE);

/** The 27 member states, as ISO 3166-1 codes (Greece is GR; VIES writes EL). */
export const EU_MEMBER_STATES: ReadonlySet<string> = new Set([
  "AT",
  "BE",
  "BG",
  "CY",
  "CZ",
  "DE",
  "DK",
  "EE",
  "ES",
  "FI",
  "FR",
  "GR",
  "HR",
  "HU",
  "IE",
  "IT",
  "LT",
  "LU",
  "LV",
  "MT",
  "NL",
  "PL",
  "PT",
  "RO",
  "SE",
  "SI",
  "SK",
]);

/** VIES and VAT numbers write Greece as EL; everything else here uses ISO codes. */
export const toIsoCountry = (code: string): string => (code === "EL" ? "GR" : code);
