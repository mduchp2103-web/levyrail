import { parseCsv } from "./csv.js";
import { assertIsoDate } from "./dates.js";
import { CURRENCY_RE, type PublishedRate, sourceDigits } from "./rate.js";

/** ECB Data Portal, dataset EXR: daily euro foreign exchange reference rates. */
export const ECB_EXR_URL = "https://data-api.ecb.europa.eu/service/data/EXR/D..EUR.SP00.A";

export const ecbUrl = (from: string, to: string): string =>
  `${ECB_EXR_URL}?startPeriod=${from}&endPeriod=${to}&format=csvdata&detail=dataonly`;

const REQUIRED = [
  "FREQ",
  "CURRENCY",
  "CURRENCY_DENOM",
  "EXR_TYPE",
  "EXR_SUFFIX",
  "TIME_PERIOD",
  "OBS_VALUE",
] as const;

/** Parses the ECB SDMX CSV. 1 EUR = OBS_VALUE CURRENCY, so base = EUR, quote = CURRENCY. */
export function parseEcbCsv(text: string): PublishedRate[] {
  const [header, ...rows] = parseCsv(text).filter((r) => r.some((f) => f !== ""));
  if (header === undefined) return []; // No observations in the period (weekend, holiday).
  const col = new Map(header.map((h, i) => [h, i]));
  for (const name of REQUIRED) {
    if (!col.has(name)) throw new SyntaxError(`ECB CSV lacks column ${name}`);
  }
  const get = (row: string[], name: string): string => row[col.get(name) ?? -1] ?? "";
  const out: PublishedRate[] = [];
  for (const row of rows) {
    const published = get(row, "OBS_VALUE");
    if (published === "") continue; // Not published: never invent a row.
    const series = REQUIRED.slice(0, 5).map((n) => get(row, n));
    const [freq, currency = "", denom, type, suffix] = series;
    if (freq !== "D" || denom !== "EUR" || type !== "SP00" || suffix !== "A") {
      throw new SyntaxError(`Unexpected ECB series ${series.join(".")}`);
    }
    if (col.has("UNIT_MULT") && get(row, "UNIT_MULT") !== "0") {
      throw new SyntaxError(`ECB ${currency} has UNIT_MULT ${get(row, "UNIT_MULT")}`);
    }
    if (!CURRENCY_RE.test(currency)) throw new SyntaxError(`Bad ECB currency ${currency}`);
    sourceDigits(published); // Validates the decimal; the string itself is what we keep.
    out.push({
      source: "ECB",
      base: "EUR",
      quote: currency,
      rateDate: assertIsoDate(get(row, "TIME_PERIOD"), "ECB TIME_PERIOD"),
      published,
      sourceRef: null,
    });
  }
  return out;
}
