import { describe, expect, it } from "vitest";
import {
  EU_VAT_FORMATS,
  EU_VAT_PREFIXES,
  type EuVatPrefix,
  ISO_COUNTRY_COUNT,
  normalizeVat,
  parseVatNumber,
  viesPrefixForJurisdiction,
} from "../src/index.js";

/** One well-formed example per country: right pattern, not necessarily a registered number. */
const GOOD: Record<EuVatPrefix, string> = {
  AT: "ATU12345678",
  BE: "BE0123456789",
  BG: "BG123456789",
  CY: "CY12345678X",
  CZ: "CZ12345678",
  DE: "DE129274202",
  DK: "DK12345678",
  EE: "EE123456789",
  EL: "EL123456789",
  ES: "ESX1234567Z",
  FI: "FI12345678",
  FR: "FRAB123456789",
  HR: "HR12345678901",
  HU: "HU12345678",
  IE: "IE1234567FA",
  IT: "IT12345678901",
  LT: "LT123456789",
  LU: "LU12345678",
  LV: "LV12345678901",
  MT: "MT12345678",
  NL: "NL123456789B01",
  PL: "PL5260250995",
  PT: "PT123456789",
  RO: "RO12",
  SE: "SE123456789012",
  SI: "SI12345678",
  SK: "SK1234567890",
};

/** Wrong length (or wrong shape) for the same country. */
const BAD_LENGTH: Record<EuVatPrefix, string> = {
  AT: "ATU1234567",
  BE: "BE2123456789",
  BG: "BG12345678",
  CY: "CY123456789",
  CZ: "CZ1234567",
  DE: "DE12345678",
  DK: "DK1234567",
  EE: "EE12345678",
  EL: "EL1234567890",
  ES: "ES123456789",
  FI: "FI123456789",
  FR: "FR123456789",
  HR: "HR1234567890",
  HU: "HU123456789",
  IE: "IE12345678",
  IT: "IT1234567890",
  LT: "LT1234567890",
  LU: "LU1234567",
  LV: "LV1234567890",
  MT: "MT1234567",
  NL: "NL123456789",
  PL: "PL526025099",
  PT: "PT12345678",
  RO: "RO1",
  SE: "SE12345678901",
  SI: "SI1234567",
  SK: "SK123456789",
};

describe("EU VAT number formats", () => {
  it("covers exactly the 27 member states", () => {
    expect(EU_VAT_PREFIXES).toHaveLength(27);
    expect(Object.keys(GOOD).sort()).toEqual([...EU_VAT_PREFIXES].sort());
    expect(Object.keys(BAD_LENGTH).sort()).toEqual([...EU_VAT_PREFIXES].sort());
  });

  it.each(EU_VAT_PREFIXES)("%s: a well-formed number passes", (prefix) => {
    const parsed = parseVatNumber(GOOD[prefix]);
    expect(parsed).toMatchObject({ kind: "eu", prefix, vatNumber: GOOD[prefix] });
  });

  it.each(EU_VAT_PREFIXES)("%s: a wrong length is invalid_format", (prefix) => {
    expect(parseVatNumber(BAD_LENGTH[prefix]).kind).toBe("invalid_format");
  });

  it.each(EU_VAT_PREFIXES)("%s: a wrong prefix on a good national part is not a pass", (prefix) => {
    const national = GOOD[prefix].slice(2);
    // Swap in another member state's prefix: valid only if its pattern happens to accept it.
    const other = EU_VAT_PREFIXES.find(
      (p) => p !== prefix && !EU_VAT_FORMATS[p].national.test(national),
    );
    expect(other).toBeDefined();
    expect(parseVatNumber(`${other ?? ""}${national}`).kind).toBe("invalid_format");
  });

  it("splits prefix and national part and maps Greece to ISO GR", () => {
    expect(parseVatNumber("EL123456789")).toEqual({
      kind: "eu",
      prefix: "EL",
      jurisdictionCode: "GR",
      national: "123456789",
      vatNumber: "EL123456789",
    });
    expect(viesPrefixForJurisdiction("GR")).toBe("EL");
    expect(viesPrefixForJurisdiction("DE")).toBe("DE");
    expect(viesPrefixForJurisdiction("GB")).toBeUndefined();
  });

  it("ignores the separators people type and the case", () => {
    expect(normalizeVat(" de 129.274-202 ")).toBe("DE129274202");
    expect(parseVatNumber("nl 1234.56.789 b01")).toMatchObject({
      kind: "eu",
      vatNumber: "NL123456789B01",
    });
  });

  it("accepts both Irish shapes and rejects a stray character", () => {
    expect(parseVatNumber("IE1234567T").kind).toBe("eu");
    expect(parseVatNumber("IE1A23456B").kind).toBe("eu");
    expect(parseVatNumber("IE1*23456B").kind).toBe("eu");
    expect(parseVatNumber("IE12345!7T").kind).toBe("invalid_format");
  });

  it("wrong prefix: not a country, no prefix, or GR for Greece is invalid_format", () => {
    for (const bad of ["QQ123456789", "123456789", "", "D", "D1129274202", "GR123456789"]) {
      expect(parseVatNumber(bad).kind, bad).toBe("invalid_format");
    }
    expect(parseVatNumber("GR123456789")).toMatchObject({
      reason: expect.stringContaining("EL") as unknown,
    });
  });

  it("real countries outside the EU are not_supported, not invalid", () => {
    for (const vat of [
      "GB123456789",
      "NO123456789MVA",
      "CH123456789",
      "US123456789",
      "XI123456789",
      "EU372000001",
    ]) {
      expect(parseVatNumber(vat), vat).toEqual({ kind: "not_supported", prefix: vat.slice(0, 2) });
    }
  });

  it("knows 249 ISO country codes", () => {
    expect(ISO_COUNTRY_COUNT).toBe(249);
  });
});
