/**
 * VAT number formats of the 27 EU member states, and the split of a typed number into
 * prefix + national part.
 *
 * SOURCE STATUS: CHƯA ĐỐI CHIẾU ANNEX II / NOT VERIFIED against an official structure table
 * (see EU_VAT_FORMATS_VERIFIED). The patterns are written from the Commission's table of VAT
 * number structures as remembered, and kept permissive where unsure: a pattern that is too
 * strict would reject a genuine number and wrongly deny reverse charge, while a permissive one
 * only costs a VIES call, and VIES then decides. No country checksum is computed (out of scope).
 *
 * Verification attempts:
 * - 2026-11-17: "VAT in the European Community", Annex II
 *   (https://taxation-customs.ec.europa.eu/document/download/f11bcabd-0b94-4e33-98d3-1d678daa2ee8_en?filename=vat_in_ec_annexii.pdf)
 *   answered HTTP 429.
 * - 2026-11-19: the same PDF opened (sha256 101892ddca945dc0c981b58250322fa4d49d1a81332f14b3466717f728ffc4bc),
 *   but it only lists the name of the VAT number in each language, not its structure. It cannot
 *   verify these patterns. Next: the structure table of the official VIES FAQ / technical pages.
 */

/** False until the patterns below are checked against an official structure table. */
export const EU_VAT_FORMATS_VERIFIED = false;

/** The prefix VIES uses. Greece is "EL" (not the ISO code "GR"). */
export type EuVatPrefix =
  | "AT"
  | "BE"
  | "BG"
  | "CY"
  | "CZ"
  | "DE"
  | "DK"
  | "EE"
  | "EL"
  | "ES"
  | "FI"
  | "FR"
  | "HR"
  | "HU"
  | "IE"
  | "IT"
  | "LT"
  | "LU"
  | "LV"
  | "MT"
  | "NL"
  | "PL"
  | "PT"
  | "RO"
  | "SE"
  | "SI"
  | "SK";

interface Format {
  /** ISO 3166-1 code of the country (the `jurisdictions.code` used elsewhere). */
  iso: string;
  /** Pattern of the part after the prefix. */
  national: RegExp;
  /** The same pattern in the Commission's notation, for the decision record. */
  notation: string;
}

export const EU_VAT_FORMATS: Readonly<Record<EuVatPrefix, Format>> = {
  AT: { iso: "AT", national: /^U\d{8}$/, notation: "U + 8 digits" },
  BE: { iso: "BE", national: /^[01]\d{9}$/, notation: "10 digits, the first 0 or 1" },
  BG: { iso: "BG", national: /^\d{9,10}$/, notation: "9 or 10 digits" },
  CY: { iso: "CY", national: /^\d{8}[A-Z]$/, notation: "8 digits + 1 letter" },
  CZ: { iso: "CZ", national: /^\d{8,10}$/, notation: "8, 9 or 10 digits" },
  DE: { iso: "DE", national: /^\d{9}$/, notation: "9 digits" },
  DK: { iso: "DK", national: /^\d{8}$/, notation: "8 digits" },
  EE: { iso: "EE", national: /^\d{9}$/, notation: "9 digits" },
  EL: { iso: "GR", national: /^\d{9}$/, notation: "9 digits" },
  ES: {
    iso: "ES",
    national: /^(?:[A-Z]\d{7}[A-Z0-9]|\d{8}[A-Z])$/,
    notation: "1 character + 7 digits + 1 character, the first and the last not both digits",
  },
  FI: { iso: "FI", national: /^\d{8}$/, notation: "8 digits" },
  FR: { iso: "FR", national: /^[A-Z0-9]{2}\d{9}$/, notation: "2 characters + 9 digits" },
  HR: { iso: "HR", national: /^\d{11}$/, notation: "11 digits" },
  HU: { iso: "HU", national: /^\d{8}$/, notation: "8 digits" },
  IE: {
    iso: "IE",
    national: /^(?:\d{7}[A-W][A-IW]?|\d[A-Z+*]\d{5}[A-W])$/,
    notation: "7 digits + 1 or 2 letters, or digit + letter/+/* + 5 digits + letter",
  },
  IT: { iso: "IT", national: /^\d{11}$/, notation: "11 digits" },
  LT: { iso: "LT", national: /^(?:\d{9}|\d{12})$/, notation: "9 or 12 digits" },
  LU: { iso: "LU", national: /^\d{8}$/, notation: "8 digits" },
  LV: { iso: "LV", national: /^\d{11}$/, notation: "11 digits" },
  MT: { iso: "MT", national: /^\d{8}$/, notation: "8 digits" },
  NL: { iso: "NL", national: /^\d{9}B\d{2}$/, notation: "9 digits + B + 2 digits" },
  PL: { iso: "PL", national: /^\d{10}$/, notation: "10 digits" },
  PT: { iso: "PT", national: /^\d{9}$/, notation: "9 digits" },
  RO: { iso: "RO", national: /^\d{2,10}$/, notation: "2 to 10 digits" },
  SE: { iso: "SE", national: /^\d{12}$/, notation: "12 digits" },
  SI: { iso: "SI", national: /^\d{8}$/, notation: "8 digits" },
  SK: { iso: "SK", national: /^\d{10}$/, notation: "10 digits" },
};

export const EU_VAT_PREFIXES = Object.keys(EU_VAT_FORMATS) as EuVatPrefix[];

const isEuPrefix = (p: string): p is EuVatPrefix => Object.hasOwn(EU_VAT_FORMATS, p);

/** ISO prefix -> VIES prefix, for rows that store the ISO jurisdiction code. */
export function viesPrefixForJurisdiction(iso: string): EuVatPrefix | undefined {
  return EU_VAT_PREFIXES.find((p) => EU_VAT_FORMATS[p].iso === iso);
}

/** ISO 3166-1 alpha-2 codes. A prefix in this list but not in the EU is a real country. */
const ISO_COUNTRIES = new Set(
  (
    "AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ " +
    "BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ " +
    "CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ " +
    "DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR " +
    "GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY " +
    "HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP " +
    "KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY " +
    "MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ " +
    "NA NC NE NF NG NI NL NO NP NR NU NZ OM " +
    "PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW " +
    "SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ " +
    "TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ " +
    "VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW"
  ).split(" "),
);

/**
 * Prefixes that are used on VAT numbers but are not (or not only) an ISO country:
 * XI = Northern Ireland, EU = non-Union OSS scheme. VIES does not check these here.
 */
const SPECIAL_PREFIXES = new Set(["XI", "EU"]);

export const ISO_COUNTRY_COUNT = ISO_COUNTRIES.size;

export type ParsedVat =
  | {
      kind: "eu";
      prefix: EuVatPrefix;
      /** `jurisdictions.code` of the country (Greece: GR). */
      jurisdictionCode: string;
      national: string;
      /** Normalised full number: prefix + national part, e.g. "DE129274202". */
      vatNumber: string;
    }
  | { kind: "invalid_format"; reason: string }
  | { kind: "not_supported"; prefix: string };

/** Removes the separators people type (spaces, dots, hyphens) and upper-cases. */
export const normalizeVat = (input: string): string => input.replace(/[\s.-]/g, "").toUpperCase();

/**
 * Splits and checks the format of a VAT number. Never calls VIES.
 * - an EU prefix with a wrong national part, or no country prefix at all: `invalid_format`;
 * - a real country outside the EU (GB, NO, CH, ...): `not_supported`.
 */
export function parseVatNumber(input: string): ParsedVat {
  const vat = normalizeVat(input);
  const m = /^([A-Z]{2})(.*)$/.exec(vat);
  if (m?.[1] === undefined) {
    return { kind: "invalid_format", reason: "A VAT number starts with a 2-letter country prefix" };
  }
  const prefix = m[1];
  const national = m[2] ?? "";
  if (isEuPrefix(prefix)) {
    const format = EU_VAT_FORMATS[prefix];
    if (!format.national.test(national)) {
      return {
        kind: "invalid_format",
        reason: `${prefix} numbers are ${format.notation} after the prefix`,
      };
    }
    return {
      kind: "eu",
      prefix,
      jurisdictionCode: format.iso,
      national,
      vatNumber: `${prefix}${national}`,
    };
  }
  if (prefix === "GR") {
    return { kind: "invalid_format", reason: "Greek VAT numbers use the prefix EL, not GR" };
  }
  if (ISO_COUNTRIES.has(prefix) || SPECIAL_PREFIXES.has(prefix)) {
    return { kind: "not_supported", prefix };
  }
  return { kind: "invalid_format", reason: `${prefix} is not a country prefix` };
}
