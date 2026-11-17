import { describe, expect, it } from "vitest";
import { type FetchText, downloadRates } from "../src/index.js";
import { addDays, dateWindows } from "../src/dates.js";
import { ECB_CSV, NBP_XML } from "./fixtures.js";

function fakeFetch(answer: (url: string) => [number, string]): { calls: string[]; f: FetchText } {
  const calls: string[] = [];
  const f: FetchText = (url) => {
    calls.push(url);
    const [status, body] = answer(url);
    return Promise.resolve({ status, text: () => Promise.resolve(body) });
  };
  return { calls, f };
}

describe("downloadRates", () => {
  it("asks the ECB Data Portal for the period and parses the CSV", async () => {
    const { calls, f } = fakeFetch(() => [200, ECB_CSV]);
    const rates = await downloadRates("ECB", "2026-11-05", "2026-11-12", f, "2026-11-17");
    expect(calls).toEqual([
      "https://data-api.ecb.europa.eu/service/data/EXR/D..EUR.SP00.A?startPeriod=2026-11-05&endPeriod=2026-11-12&format=csvdata&detail=dataonly",
    ]);
    expect(rates).toHaveLength(174);
  });

  it("drops rates outside the requested window", async () => {
    const { f } = fakeFetch(() => [200, NBP_XML]);
    const rates = await downloadRates("NBP", "2026-11-06", "2026-11-06", f, "2026-11-17");
    expect(new Set(rates.map((r) => r.rateDate))).toEqual(new Set(["2026-11-06"]));
  });

  it("splits NBP queries into 93-day windows; 404 means no data", async () => {
    const { calls, f } = fakeFetch((url) =>
      url.includes("2026-01-01") ? [200, NBP_XML] : [404, ""],
    );
    const rates = await downloadRates("NBP", "2026-01-01", "2026-12-31", f, "2027-01-01");
    expect(calls[0]).toBe(
      "https://api.nbp.pl/api/exchangerates/tables/A/2026-01-01/2026-04-03/?format=xml",
    );
    expect(calls).toHaveLength(4);
    expect(rates).toEqual([]); // fixture dates are outside the first window
  });

  it("never asks for days after today", async () => {
    const { calls, f } = fakeFetch(() => [404, ""]);
    await downloadRates("NBP", "2026-11-01", "2026-11-30", f, "2026-11-17");
    expect(calls).toEqual([
      "https://api.nbp.pl/api/exchangerates/tables/A/2026-11-01/2026-11-17/?format=xml",
    ]);
    expect(await downloadRates("ECB", "2026-11-18", "2026-11-30", f, "2026-11-17")).toEqual([]);
    expect(calls).toHaveLength(1);
  });

  it("fails loudly on other HTTP errors", async () => {
    const { f } = fakeFetch(() => [500, "boom"]);
    await expect(downloadRates("ECB", "2026-11-05", "2026-11-05", f, "2026-11-17")).rejects.toThrow(
      /HTTP 500/,
    );
  });
});

describe("dates", () => {
  it("windows cover the range exactly", () => {
    expect(dateWindows("2026-11-01", "2026-11-05", 2)).toEqual([
      ["2026-11-01", "2026-11-02"],
      ["2026-11-03", "2026-11-04"],
      ["2026-11-05", "2026-11-05"],
    ]);
    expect(() => dateWindows("2026-11-05", "2026-11-01", 2)).toThrow(/after/);
    expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
  });
});
