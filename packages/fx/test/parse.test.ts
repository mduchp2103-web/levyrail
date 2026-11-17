import { readdirSync, readFileSync } from "node:fs";
import { rational } from "@levyrail/money";
import { describe, expect, it } from "vitest";
import { digitsToString, parseEcbCsv, parseNbpXml, sourceDigits } from "../src/index.js";
import { parseCsv } from "../src/csv.js";
import { ECB_CSV, NBP_XML, PL_HOLIDAY, WEEKEND } from "./fixtures.js";

describe("exact digits", () => {
  it.each([
    ["4.2581", 42581n, 10000n],
    ["162.43", 16243n, 100n],
    ["0.86213", 86213n, 100000n],
    ["0.5020", 5020n, 10000n],
    ["0.012095", 12095n, 1000000n],
    ["25", 25n, 1n],
  ])("%s is stored as %s/%s and reads back unchanged", (s, num, den) => {
    expect(sourceDigits(s)).toEqual({ num, den });
    expect(digitsToString(num, den)).toBe(s);
  });

  it.each(["1e3", "-1.2", "0", "0.000", " 1.0", "1,5", "1.", ".5", "+1.2", "NaN", ""])(
    "rejects %j",
    (s) => {
      expect(() => sourceDigits(s)).toThrow();
    },
  );

  it("refuses to print a derived (non power-of-ten) fraction as a published rate", () => {
    expect(() => digitsToString(1n, 3n)).toThrow(/not a published decimal/);
  });

  it("source code never turns rates into numbers", () => {
    const dir = new URL("../src/", import.meta.url);
    for (const file of readdirSync(dir)) {
      const code = readFileSync(new URL(file, dir), "utf8");
      expect(code, file).not.toMatch(/JSON\.parse|parseFloat|parseInt|Number\(|\.json\(\)/);
    }
  });
});

describe("ECB CSV", () => {
  const rates = parseEcbCsv(ECB_CSV);
  const csvRows = parseCsv(ECB_CSV).slice(1);

  it("keeps every published value exactly as the source string", () => {
    expect(rates).toHaveLength(csvRows.length);
    rates.forEach((r, i) => {
      const row = csvRows[i] ?? [];
      expect([r.quote, r.rateDate, r.published]).toEqual([row[2], row[6], row[7]]);
      expect(r).toMatchObject({ source: "ECB", base: "EUR", sourceRef: null });
    });
    const usd = rates.find((r) => r.quote === "USD" && r.rateDate === "2026-11-05");
    expect(usd?.published).toBe("1.1224");
    const gbp = rates.find((r) => r.quote === "GBP" && r.rateDate === "2026-11-05");
    expect(gbp?.published).toBe("0.83393");
    const jpy = rates.find((r) => r.quote === "JPY" && r.rateDate === "2026-11-05");
    expect(jpy?.published).toBe("177.85");
  });

  it("has no rows for days the ECB did not publish", () => {
    const days = new Set(rates.map((r) => r.rateDate));
    for (const d of WEEKEND) expect(days.has(d)).toBe(false);
    expect(days.has(PL_HOLIDAY)).toBe(true);
  });

  it("returns nothing for an empty response and skips blank observations", () => {
    expect(parseEcbCsv("")).toEqual([]);
    const header = "KEY,FREQ,CURRENCY,CURRENCY_DENOM,EXR_TYPE,EXR_SUFFIX,TIME_PERIOD,OBS_VALUE";
    expect(
      parseEcbCsv(`${header}\r\nEXR.D.USD.EUR.SP00.A,D,USD,EUR,SP00,A,2026-11-05,\r\n`),
    ).toEqual([]);
  });

  it("reads the full CSV format too (quoted fields with commas)", () => {
    const full =
      "KEY,FREQ,CURRENCY,CURRENCY_DENOM,EXR_TYPE,EXR_SUFFIX,TIME_PERIOD,OBS_VALUE,TITLE_COMPL,UNIT_MULT\n" +
      'EXR.D.AUD.EUR.SP00.A,D,AUD,EUR,SP00,A,2026-11-02,1.6004,"ECB reference rate, ""AUD""",0\n';
    expect(parseEcbCsv(full)).toEqual([
      expect.objectContaining({ quote: "AUD", rateDate: "2026-11-02", published: "1.6004" }),
    ]);
    expect(() => parseEcbCsv(full.replace(/,0\n$/, ",3\n"))).toThrow(/UNIT_MULT/);
  });

  it("rejects malformed input", () => {
    expect(() => parseEcbCsv("A,B\n1,2\n")).toThrow(/lacks column/);
    const header = "FREQ,CURRENCY,CURRENCY_DENOM,EXR_TYPE,EXR_SUFFIX,TIME_PERIOD,OBS_VALUE\n";
    expect(() => parseEcbCsv(`${header}M,USD,EUR,SP00,A,2026-11,1.1\n`)).toThrow(/series/);
    expect(() => parseEcbCsv(`${header}D,usd,EUR,SP00,A,2026-11-05,1.1\n`)).toThrow(/currency/);
    expect(() => parseEcbCsv(`${header}D,USD,EUR,SP00,A,2026-11-31,1.1\n`)).toThrow(/Invalid/);
    expect(() => parseEcbCsv(`${header}D,USD,EUR,SP00,A,2026-11-05,1.1e0\n`)).toThrow();
    expect(() => parseCsv('a,"b\n')).toThrow(/quoted/);
  });
});

describe("NBP table A XML", () => {
  const rates = parseNbpXml(NBP_XML);
  const mids = [...NBP_XML.matchAll(/<Code>([A-Z]{3})<\/Code><Mid>([^<]+)<\/Mid>/g)];

  it("keeps every published value exactly as the source string, trailing zeros included", () => {
    expect(rates).toHaveLength(mids.length);
    rates.forEach((r, i) => {
      expect([r.base, r.published]).toEqual([mids[i]?.[1], mids[i]?.[2]]);
      expect(r).toMatchObject({ source: "NBP", quote: "PLN" });
    });
    expect(rates.some((r) => r.published.endsWith("0"))).toBe(true);
    const usd = rates.find((r) => r.base === "USD" && r.rateDate === "2026-11-05");
    expect(usd).toMatchObject({ published: "3.9101", sourceRef: "216/A/NBP/2026" });
    const huf = rates.find((r) => r.base === "HUF" && r.rateDate === "2026-11-05");
    expect(huf?.published).toBe("0.012095");
    expect(sourceDigits("0.012095")).toEqual({ num: 12095n, den: 1000000n });
    expect(rational(12095n, 1000000n)).toEqual(rational(2419n, 200000n));
  });

  it("stores the table number and has no rows for weekends or Polish holidays", () => {
    const tables = [...new Set(rates.map((r) => `${r.rateDate} ${String(r.sourceRef)}`))];
    expect(tables).toEqual([
      "2026-11-05 216/A/NBP/2026",
      "2026-11-06 217/A/NBP/2026",
      "2026-11-09 218/A/NBP/2026",
      "2026-11-10 219/A/NBP/2026",
      "2026-11-12 220/A/NBP/2026",
    ]);
    for (const d of [...WEEKEND, PL_HOLIDAY]) {
      expect(rates.some((r) => r.rateDate === d)).toBe(false);
    }
  });

  it("rejects malformed input", () => {
    expect(() => parseNbpXml("<html/>")).toThrow(/NBP/);
    const t = (body: string) =>
      `<ArrayOfExchangeRatesTable><ExchangeRatesTable>${body}</ExchangeRatesTable></ArrayOfExchangeRatesTable>`;
    expect(() => parseNbpXml(t("<Table>B</Table><No>1/B/NBP/2026</No>"))).toThrow(/table/);
    const head = "<Table>A</Table><No>1/A/NBP/2026</No><EffectiveDate>2026-11-05</EffectiveDate>";
    expect(() =>
      parseNbpXml(t(`${head}<Rates><Rate><Code>U$D</Code><Mid>1</Mid></Rate></Rates>`)),
    ).toThrow(/currency/);
    expect(() =>
      parseNbpXml(t(`${head}<Rates><Rate><Code>USD</Code><Mid>3,9</Mid></Rate></Rates>`)),
    ).toThrow();
    expect(parseNbpXml(t(head))).toEqual([]);
  });
});
