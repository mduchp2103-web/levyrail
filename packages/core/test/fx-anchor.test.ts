/** Q27 fx_date_anchor (knowledge V2.1). FAKE PACK VALUES, NOT LAW. */
import { readFileSync } from "node:fs";
import type { RulePack } from "@levyrail/knowledge";
import { describe, expect, it } from "vitest";
import { determineTax } from "../src/index.js";
import { NEEDS_REVIEW, fixturePack, packsFor } from "./fixtures/packs.js";
import { baseInput } from "./fixtures/input.js";

const plPack = (o: Record<string, unknown> = {}) =>
  fixturePack("PL", {
    "tax.currency": "PLN",
    "tax.electronic_services_rate": "0.23",
    "fx.invoice.source": "NBP",
    ...o,
  });
const packs = (o: Record<string, unknown> = {}) => ({ ...packsFor("DE"), PL: plPack(o) });
const nbp = (rate_date: string, anchor_date: string) => ({
  from: "USD",
  to: "PLN",
  rate: "3.9101",
  source: "NBP",
  rate_date,
  selection: "last_published_before_anchor" as const,
  anchor_date,
});
/** PL consumer, PL seller, tax point 2026-11-18, invoice issued 2026-11-10. */
const input = (fx: ReturnType<typeof nbp>) =>
  baseInput({
    facts: {
      invoice_date: "2026-11-10",
      fx: [fx],
      customer: {
        location_evidence: [
          { kind: "ip_country", country: "PL", source: "t" },
          { kind: "billing_country", country: "PL", source: "t" },
        ],
      },
    },
  });

describe("fx.invoice.date_anchor: invoice issued before the tax point", () => {
  it("invoice_date_if_earlier: the rate is anchored on the invoice date", () => {
    const d = determineTax(
      input(nbp("2026-11-09", "2026-11-10")),
      packs({ "fx.invoice.date_anchor": "invoice_date_if_earlier" }),
    );
    expect(d.status).toBe("calculated");
    expect(d.explanation_codes).toContain("FX_ANCHOR_INVOICE_DATE");
    expect(d.tax_side?.fx).toMatchObject({ anchor_date: "2026-11-10", rate_date: "2026-11-09" });
    // A rate anchored on the tax point is then the wrong one.
    expect(
      determineTax(
        input(nbp("2026-11-17", "2026-11-18")),
        packs({ "fx.invoice.date_anchor": "invoice_date_if_earlier" }),
      ).review_reasons,
    ).toEqual(["FX_DATE_MISMATCH"]);
  });

  it("tax_point: the invoice date does not change the anchor", () => {
    const d = determineTax(
      input(nbp("2026-11-17", "2026-11-18")),
      packs({ "fx.invoice.date_anchor": "tax_point" }),
    );
    expect(d.status).toBe("calculated");
    expect(d.tax_side?.fx).toMatchObject({ anchor_date: "2026-11-18" });
  });

  it.each([["other"], [NEEDS_REVIEW]])("%s: stops as before", (v) => {
    expect(
      determineTax(input(nbp("2026-11-09", "2026-11-10")), packs({ "fx.invoice.date_anchor": v }))
        .review_reasons,
    ).toEqual(["FX_INVOICE_BEFORE_TAX_POINT_RULE_MISSING"]);
  });

  it("a schema-1 pack without the field stops as before", () => {
    const pl = plPack() as unknown as { fx: { invoice: Record<string, unknown> } };
    delete pl.fx.invoice.date_anchor;
    const d = determineTax(input(nbp("2026-11-09", "2026-11-10")), {
      ...packsFor("DE"),
      PL: pl as unknown as RulePack,
    });
    expect(d.review_reasons).toEqual(["FX_INVOICE_BEFORE_TAX_POINT_RULE_MISSING"]);
  });

  it("the real Polish pack (schema 1) still loads and is read as before", () => {
    const real = JSON.parse(
      readFileSync(
        new URL("../../../knowledge/rulepacks/PL/2026-11-19.1.json", import.meta.url),
        "utf8",
      ),
    ) as RulePack & { fx: { invoice: Record<string, unknown> } };
    expect(real.meta.schema_version).toBeUndefined();
    expect(real.fx.invoice.date_anchor).toBeUndefined();
  });
});
