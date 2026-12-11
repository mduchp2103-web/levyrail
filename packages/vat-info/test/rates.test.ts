import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { equals, parseDecimal } from "@levyrail/money";
import { describe, expect, it } from "vitest";
import {
  MEMBER_STATES,
  RATES,
  RATES_MAX_AGE_DAYS,
  loadRates,
  ratesAreFresh,
} from "../src/index.js";
import { RATES_2026_12_05_DATA } from "../src/rates-2026-12-05.js";

const docsPath = fileURLToPath(
  new URL("../../../docs/debut/f7-vat-rates-tedb-2026-12-05.json", import.meta.url),
);
interface DocsFile {
  raw_response_sha256: string;
  countries: Record<string, { iso: string; standard: { rate: string; situation_on: string } }>;
}
const docs = JSON.parse(readFileSync(docsPath, "utf8")) as DocsFile;

type Mutable = { id: string; retrievedOn: string; countries: Record<string, unknown> };
const copy = (): Mutable => structuredClone(RATES_2026_12_05_DATA);

describe("the shipped snapshot", () => {
  it("agrees with the machine-readable file of the docs, country by country", () => {
    expect(RATES.id).toBe(docs.raw_response_sha256);
    expect(Object.keys(docs.countries).sort()).toEqual(
      Object.keys(RATES_2026_12_05_DATA.countries).sort(),
    );
    for (const m of MEMBER_STATES) {
      const d = docs.countries[m.vies];
      const e = RATES.rate(m.iso);
      expect(e, m.iso).toBeDefined();
      expect(d?.iso).toBe(m.iso);
      expect(e?.situationOn).toBe(d?.standard.situation_on);
      expect(equals(parseDecimal(e?.standard ?? "x"), parseDecimal(d?.standard.rate ?? "y"))).toBe(
        true,
      );
    }
  });

  it("holds canonical percent strings and spot values (FI 25.5, GR 24, HU 27)", () => {
    expect(RATES.rate("FI")?.standard).toBe("25.5");
    expect(RATES.rate("GR")?.standard).toBe("24");
    expect(RATES.rate("HU")?.standard).toBe("27");
    expect(RATES.retrievedOn).toBe("2026-12-05");
  });

  it("answers by ISO code only: EL and countries outside the 27 have no rate", () => {
    expect(RATES.rate("EL")).toBeUndefined();
    expect(RATES.rate("GB")).toBeUndefined();
  });
});

describe("loadRates refuses a bad file", () => {
  it("a missing country, an unknown prefix, a wrong ISO code", () => {
    const missing = copy();
    delete missing.countries["FI"];
    expect(() => loadRates(missing)).toThrow(/expected 27/);
    const extra = copy();
    extra.countries["GB"] = extra.countries["FR"];
    delete extra.countries["FR"];
    expect(() => loadRates(extra)).toThrow(/not a VIES prefix/);
    const greece = copy();
    (greece.countries["EL"] as { iso: string }).iso = "EL";
    expect(() => loadRates(greece)).toThrow(/iso GR/);
  });

  it("a rate that is not a canonical percent", () => {
    for (const bad of ["25.50", "025", "1e2", "-5", "100", "25,5", "", "abc", " 25"]) {
      const f = copy();
      (f.countries["FI"] as { standard: string }).standard = bad;
      expect(() => loadRates(f), bad).toThrow(/canonical percent/);
    }
    const asNumber = copy();
    (asNumber.countries["FI"] as { standard: unknown }).standard = 25.5;
    expect(() => loadRates(asNumber)).toThrow(/canonical percent/);
  });

  it("a bad id, a bad retrieval date, a bad entry date, not an object", () => {
    expect(() => loadRates({ ...copy(), id: "abc" })).toThrow(/SHA-256/);
    expect(() => loadRates({ ...copy(), retrievedOn: "2026-02-30" })).toThrow(/YYYY-MM-DD/);
    const f = copy();
    (f.countries["FI"] as { situationOn: string }).situationOn = "July 2026";
    expect(() => loadRates(f)).toThrow(/situationOn/);
    expect(() => loadRates(null)).toThrow();
    expect(() => loadRates("rates")).toThrow();
  });
});

describe("ratesAreFresh (spec §5.2: at most 120 days before settlement)", () => {
  const at = (iso: string): Date => new Date(iso);
  it("is fresh on the day, and up to 120 days later", () => {
    expect(RATES_MAX_AGE_DAYS).toBe(120);
    expect(ratesAreFresh(RATES, at("2026-12-05T00:00:00Z"))).toBe(true);
    expect(ratesAreFresh(RATES, at("2026-12-05T23:59:59Z"))).toBe(true);
    // 2026-12-05 + 120 days = 2027-04-04
    expect(ratesAreFresh(RATES, at("2027-04-04T23:59:59Z"))).toBe(true);
  });
  it("is stale from day 121, and before its own retrieval day", () => {
    expect(ratesAreFresh(RATES, at("2027-04-05T00:00:00Z"))).toBe(false);
    expect(ratesAreFresh(RATES, at("2026-12-04T23:59:59Z"))).toBe(false);
  });
  it("is stale for an invalid date", () => {
    expect(ratesAreFresh(RATES, new Date("nope"))).toBe(false);
  });
});
