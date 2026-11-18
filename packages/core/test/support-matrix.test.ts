import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  type EngineInput,
  SUPPORT_MATRIX,
  activeRulePacks,
  determineTax,
  renderSupportMatrix,
} from "../src/index.js";
import { fixturePack, packsFor } from "./fixtures/packs.js";
import { baseInput, businessCustomer } from "./fixtures/input.js";

type Packs = Record<string, ReturnType<typeof fixturePack>>;
const packs: Packs = packsFor("PL", "DE", "FR", "IE");
const with_ = (
  jur: string,
  o: Record<string, unknown>,
  opts?: Parameters<typeof fixturePack>[2],
): Packs => ({ ...packs, [jur]: fixturePack(jur, o, opts) });

const b = businessCustomer();
const customer = (patch: object) =>
  baseInput({ ...b, facts: { ...b.facts, customer: { ...b.facts?.customer, ...patch } } });
const evidence = (...items: [string, string][]) =>
  baseInput({
    facts: {
      customer: {
        location_evidence: items.map(([kind, country]) => ({
          kind: kind as never,
          country,
          source: "t",
        })),
      },
    },
  });

function platform(
  flags: Partial<NonNullable<EngineInput["facts"]["supply"]["via_platform"]>>,
  country = "IE",
  perspective: "supplier" | "platform" = "supplier",
): EngineInput {
  const input = baseInput({
    perspective,
    obligations: {
      platform: {
        eu_b2c_threshold: "exceeded",
        reduced_evidence_threshold: "exceeded",
        snapshot_id: "p",
      },
    },
  });
  input.facts.supply.via_platform = {
    platform_party_id: "plat-1",
    platform: {
      establishment_country: country,
      other_establishments: [],
      eu_b2c_destination_election: { elected: false, from: null },
      vat_id: country === "IE" ? "IE1234567T" : null,
      vat_id_check: { result: "valid", checked_at: null, consultation_ref: "W", service: "vies" },
    },
    only_payment_processing: false,
    authorises_charge: false,
    authorises_delivery: false,
    sets_general_terms: false,
    provider_explicitly_indicated: { on_customer_documents: false, in_contracts: false },
    ...flags,
  };
  return input;
}

const below = { obligations: { supplier: { eu_b2c_threshold: "below" as const } } };

/** One engine run per matrix row. */
const SCENARIOS: Record<string, () => [EngineInput, Packs]> = {
  "eu-b2b-domestic": () => [baseInput(businessCustomer("PL", "PL1234567890")), packs],
  "eu-b2b-cross": () => [baseInput(b), packs],
  "noneu-b2b": () => [
    baseInput({
      ...b,
      facts: { ...b.facts, supplier: { establishment_country: "US", vat_id: null } },
    }),
    packs,
  ],
  "eu-b2c-domestic": () => [evidence(["ip_country", "PL"], ["billing_country", "PL"]), packs],
  "eu-b2c-elected": () => [
    baseInput({
      ...below,
      facts: {
        supplier: { eu_b2c_destination_election: { elected: true, from: "2026-01-01T00:00:00Z" } },
      },
    }),
    packs,
  ],
  "eu-b2c-exceeded": () => [baseInput(), packs],
  "eu-b2c-no-scheme": () => [
    baseInput(below),
    with_("PL", { "thresholds.small_seller_scope": "none" }),
  ],
  "eu-b2c-below": () => [baseInput(below), packs],
  "eu-b2c-threshold-unknown": () => [
    baseInput({ obligations: { supplier: { eu_b2c_threshold: "unknown" } } }),
    packs,
  ],
  "eu-b2c-scope-other": () => [
    baseInput(below),
    with_("PL", { "thresholds.small_seller_scope": "other" }),
  ],
  "noneu-b2c": () => [
    baseInput({ facts: { supplier: { establishment_country: "US", vat_id: null } } }),
    packs,
  ],
  "vat-not-bound": () => [customer({ binding: { method: "none" } }), packs],
  "mandate-invalid": () => [
    customer({
      binding: {
        method: "tax_profile",
        tax_profile: { profile_id: "tp", vat_id: "DE129274202", status: "active" },
        agent_id: "a",
      },
    }),
    packs,
  ],
  "buyer-mismatch": () => [
    customer({
      binding: {
        method: "tax_profile",
        tax_profile: { profile_id: "tp", vat_id: "DE999999999", status: "active" },
      },
    }),
    packs,
  ],
  "wallet-only": () => [
    baseInput({
      facts: { customer: { declared_kind: "business", wallet_proofs: [{ address: "0xabc" }] } },
    }),
    packs,
  ],
  "vat-invalid": () => [
    customer({
      vat_id: {
        ...b.facts?.customer?.vat_id,
        check: { result: "invalid", checked_at: null, consultation_ref: null, service: "vies" },
      },
    }),
    packs,
  ],
  "vies-unavailable-hold": () => [
    customer({
      vat_id: {
        ...b.facts?.customer?.vat_id,
        check: { result: "unavailable", checked_at: null, consultation_ref: null, service: "vies" },
      },
    }),
    packs,
  ],
  "location-insufficient": () => [evidence(["ip_country", "DE"]), packs],
  "location-conflict": () => [evidence(["ip_country", "DE"], ["billing_country", "FR"]), packs],
  "ess-unknown": () => [
    baseInput({ facts: { supply: { ess_classification: { value: "unknown" } } } }),
    packs,
  ],
  "not-ess": () => [
    baseInput({ facts: { supply: { ess_classification: { value: "not_ess" } } } }),
    packs,
  ],
  "api-not-electronic": () => [
    baseInput(),
    with_("DE", { "tax.api_data_ai_services_are_electronic": false }),
  ],
  "supply-type-other": () => [baseInput({ facts: { supply: { supply_type: "goods" } } }), packs],
  "customer-outside-eu": () => [evidence(["ip_country", "US"], ["billing_country", "US"]), packs],
  "multiple-establishments": () => [
    baseInput({ facts: { supplier: { other_establishments: ["CZ"] } } }),
    packs,
  ],
  "no-rule-pack": () => [baseInput(), { PL: packs.PL ?? fixturePack("PL") }],
  "draft-rule-pack": () => [baseInput(), with_("PL", {}, { status: "draft" })],
  "fx-pending": () => [baseInput(), packs],
  "fx-income-tax-method": () => [
    baseInput({ facts: { fx_policy: { method: "income_tax_method", elected_from: null } } }),
    packs,
  ],
  "fx-invoice-before-tax-point": () => [
    baseInput({ facts: { invoice_date: "2026-11-01" } }),
    packs,
  ],
  "valuation-missing": () => [baseInput({ facts: { valuation: null } }), packs],
  "quote-provisional": () => [
    baseInput({ basis: "quote", facts: { valuation: { as_of: "2026-11-18T09:00:00Z" } } }),
    packs,
  ],
  "platform-payment-only": () => [platform({ only_payment_processing: true }), packs],
  "platform-controls": () => [platform({ authorises_charge: true }, "IE", "platform"), packs],
  "platform-provider-indicated": () => [
    platform({
      provider_explicitly_indicated: { on_customer_documents: true, in_contracts: true },
    }),
    packs,
  ],
  "platform-outside-eu": () => [platform({ authorises_charge: true }, "US"), packs],
};

describe("SUPPORT_MATRIX matches the engine", () => {
  it("every row has a scenario and every scenario a row", () => {
    expect(Object.keys(SCENARIOS).sort()).toEqual(SUPPORT_MATRIX.map((r) => r.id).sort());
  });

  it.each(SUPPORT_MATRIX.map((r) => [r.id, r] as const))("%s", (id, row) => {
    const make = SCENARIOS[id];
    if (make === undefined) throw new Error(`no scenario for ${id}`);
    const [input, p] = make();
    const d = determineTax(input, p);
    expect(d.status).toBe(row.outcome);
    const emitted = [...d.explanation_codes, ...d.review_reasons].map((c) => c.split(":")[0]);
    for (const c of row.codes) expect(emitted, `${id} should emit ${c}`).toContain(c);
  });
});

describe("docs/SUPPORT_MATRIX.md", () => {
  const root = new URL("../../../", import.meta.url);

  it("matches the matrix (run pnpm --filter @levyrail/core core:support-matrix)", () => {
    const active = activeRulePacks(fileURLToPath(new URL("knowledge/profiles", root)));
    expect(readFileSync(new URL("docs/SUPPORT_MATRIX.md", root), "utf8")).toBe(
      renderSupportMatrix(active),
    );
  });

  it("ends with the not-signed-off line", () => {
    expect(
      renderSupportMatrix([]).trimEnd().endsWith("Phạm vi MVP chưa được tax adviser ký duyệt"),
    ).toBe(true);
  });

  it("lists active packs when there are some", () => {
    expect(renderSupportMatrix(["PL"])).toContain("- PL");
    expect(activeRulePacks("/nonexistent")).toEqual([]);
  });
});
