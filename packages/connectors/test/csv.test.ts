import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { BatchError, genericCsvConnector as csv, ingestCsvFile, parseCsv } from "../src/index.js";
import { freshDb } from "./helpers.js";

const SAMPLE = fileURLToPath(new URL("fixtures/sample-20.csv", import.meta.url));

describe("parseCsv", () => {
  it("handles quotes, escaped quotes, CRLF, a BOM and blank lines; lines are where records start", () => {
    const text = '﻿a,b\r\n"x, ""y""",2\r\n\r\n"multi\nline",3\n';
    expect(parseCsv(text)).toEqual([
      { line: 1, cells: ["a", "b"] },
      { line: 2, cells: ['x, "y"', "2"] },
      { line: 4, cells: ["multi\nline", "3"] },
    ]);
  });

  it("keeps every cell a string, including numbers and an empty last cell", () => {
    expect(parseCsv("a,b\n007,")).toEqual([
      { line: 1, cells: ["a", "b"] },
      { line: 2, cells: ["007", ""] },
    ]);
  });

  it("refuses broken quoting", () => {
    expect(() => parseCsv('a\n"open')).toThrow(BatchError);
    expect(() => parseCsv('a\nx"y')).toThrow(BatchError);
  });
});

describe("generic CSV connector", () => {
  it("refuses an unknown or repeated column for the whole file", () => {
    expect(() => csv.parse("external_ref,amount,discount\n")).toThrow(/unknown column "discount"/);
    expect(() => csv.parse("external_ref,amount,amount\n")).toThrow(/appears twice/);
    expect(() => csv.parse("amount\n1")).toThrow(/"external_ref" is required/);
    expect(() => csv.parse("")).toThrow(/header line is required/);
    expect(() => csv.parse("external_ref,amount,asset.code,asset.decimals\n")).toThrow(
      /"asset.code" is levyrail.generic.v1; use levyrail.generic.v2/,
    );
  });

  it("maps dotted columns to the JSON shape; empty cells are absent", () => {
    const [raw] = csv.parse(
      "external_ref,occurred_at,kind,amount,asset,buyer.kind,buyer.tax_id.jurisdiction,buyer.tax_id.value,evidence.card_issuer_country,refund_of\n" +
        "r1,2027-03-04T10:15:00Z,sale,0.5,swift:0/iso4217:EUR,business,PL,PL1234567890,PL,\n",
    );
    if (raw === undefined) throw new Error("no row");
    expect(raw.line).toBe(2);
    expect(csv.normalize(raw)).toMatchObject({
      externalRef: "r1",
      refundOf: null,
      amount: { minor: 50n, asset: { id: "swift:0/iso4217:EUR", decimals: 2 } },
      assetRegistryVersion: "2026-11-18.1",
      buyer: {
        kind: "business",
        taxId: { jurisdiction: "PL", value: "PL1234567890" },
        wallet: null,
      },
    });
    expect(csv.evidence(raw)).toEqual([
      { kind: "card_issuer_country", value: "PL", source: "seller_csv" },
    ]);
  });
});

describe("9. ingest:csv on a 20-row sample with errors", () => {
  it("reports the right totals and the right line numbers", async () => {
    const t = await freshDb();
    const org = await t.createOrg("A");
    await t.db.execute("set role levyrail_app");
    const run = await ingestCsvFile(t.db, org, SAMPLE);
    await t.db.execute("reset role");

    expect(run.results).toHaveLength(20);
    const by = (s: string) => run.results.filter((r) => r.status === s).map((r) => r.line);
    expect(by("created")).toEqual([2, 3, 5, 6, 15, 18, 20, 21]);
    expect(by("observed")).toEqual([10]);
    expect(by("conflict")).toEqual([11]);
    expect(by("duplicate")).toEqual([19]);
    expect(by("invalid")).toEqual([4, 7, 8, 9, 12, 13, 14, 16, 17]);
    expect(run.exitCode).toBe(1);

    expect(run.report).toContain(
      [
        "status     count",
        "---------  -----",
        "created        8",
        "observed       1",
        "duplicate      1",
        "conflict       1",
        "invalid        9",
        "---------  -----",
        "total         20",
      ].join("\n"),
    );
    expect(run.report).toContain(
      "line 4 (csv-003) invalid: amount: has more decimals than USDC allows (6); not rounded",
    );
    expect(run.report).toContain(
      "line 11 (csv-001) conflict: amount: stored 0.020000, received 0.030000",
    );
    expect(run.report).toContain("line 16 invalid: row: number of cells does not match the header");
    expect(run.report).toMatch(/line 7 \(csv-006\) invalid: amount: refunds would total 11\.00/);

    // raw_events = 8 created + 1 observed + 1 conflict. One party for csv-001/004/005/006
    // (tax id DE111111111, spaced or not); csv-012 and csv-017 share a wallet.
    const c = await t.counts();
    expect(c).toMatchObject({
      transactions: 8,
      raw_events: 10,
      observations: 9,
      parties: 5,
      party_tax_ids: 2,
    });

    // Running the file again stores nothing new; invalid rows are still reported as invalid.
    const again = await ingestCsvFile(t.db, org, SAMPLE);
    expect(again.results.filter((r) => r.status === "duplicate")).toHaveLength(11);
    expect(again.results.filter((r) => r.status === "invalid")).toHaveLength(9);
    expect(await t.counts()).toEqual(c);
  }, 120_000);
});
