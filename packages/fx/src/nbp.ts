import { XMLParser } from "fast-xml-parser";
import { assertIsoDate } from "./dates.js";
import { CURRENCY_RE, type PublishedRate, sourceDigits } from "./rate.js";

/** NBP Web API, table A (average rates). One query may span at most 93 days. */
export const NBP_TABLE_A_URL = "https://api.nbp.pl/api/exchangerates/tables/A";
export const NBP_MAX_DAYS = 93;

export const nbpUrl = (from: string, to: string): string =>
  `${NBP_TABLE_A_URL}/${from}/${to}/?format=xml`;

// Every value stays a string: no number parsing anywhere.
const parser = new XMLParser({
  parseTagValue: false,
  ignoreAttributes: true,
  isArray: (name) => name === "ExchangeRatesTable" || name === "Rate",
});

interface NbpXml {
  ArrayOfExchangeRatesTable?: {
    ExchangeRatesTable?: {
      Table?: string;
      No?: string;
      EffectiveDate?: string;
      Rates?: { Rate?: { Code?: string; Mid?: string }[] };
    }[];
  };
}

const TABLE_NO_RE = /^\d+\/A\/NBP\/\d{4}$/;

/** Parses NBP table A XML. 1 Code = Mid PLN, so base = Code, quote = PLN. */
export function parseNbpXml(text: string): PublishedRate[] {
  const doc = parser.parse(text) as NbpXml;
  const tables = doc.ArrayOfExchangeRatesTable?.ExchangeRatesTable;
  if (tables === undefined) throw new SyntaxError("Not an NBP ArrayOfExchangeRatesTable");
  const out: PublishedRate[] = [];
  for (const t of tables) {
    const no = t.No ?? "";
    if (t.Table !== "A" || !TABLE_NO_RE.test(no)) {
      throw new SyntaxError(`Unexpected NBP table ${String(t.Table)} ${no}`);
    }
    const rateDate = assertIsoDate(t.EffectiveDate ?? "", "NBP EffectiveDate");
    for (const r of t.Rates?.Rate ?? []) {
      const code = r.Code ?? "";
      const published = r.Mid ?? "";
      if (!CURRENCY_RE.test(code)) throw new SyntaxError(`Bad NBP currency ${code} in ${no}`);
      sourceDigits(published);
      out.push({ source: "NBP", base: code, quote: "PLN", rateDate, published, sourceRef: no });
    }
  }
  return out;
}
