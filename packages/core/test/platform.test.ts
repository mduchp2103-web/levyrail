import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  ALL_PROCEDURE_STEPS,
  type EngineInput,
  determineLiability,
  determineTax,
} from "../src/index.js";
import { NEEDS_REVIEW, fixturePack, packsFor } from "./fixtures/packs.js";
import { baseInput, businessCustomer } from "./fixtures/input.js";

const packs = packsFor("PL", "DE", "FR", "IE");
const PLATFORM_OBLIGATIONS = {
  eu_b2c_threshold: "exceeded" as const,
  reduced_evidence_threshold: "exceeded" as const,
  snapshot_id: "obl-platform",
};

interface Flags {
  only_payment_processing?: boolean;
  authorises_charge?: boolean;
  authorises_delivery?: boolean;
  sets_general_terms?: boolean;
  on_customer_documents?: boolean;
  in_contracts?: boolean;
}

/** A consumer in DE buys from a PL seller through a platform established in IE. */
function viaPlatform(
  flags: Flags = {},
  extra: {
    perspective?: "supplier" | "platform";
    platform?: Record<string, unknown>;
    platformObligations?: boolean;
  } = {},
): EngineInput {
  const input = baseInput({
    perspective: extra.perspective ?? "supplier",
    ...(extra.platformObligations === false
      ? {}
      : { obligations: { platform: PLATFORM_OBLIGATIONS } }),
  });
  input.facts.supply.via_platform = {
    platform_party_id: "plat-1",
    platform: {
      establishment_country: "IE",
      other_establishments: [],
      eu_b2c_destination_election: { elected: false, from: null },
      vat_id: "IE1234567T",
      vat_id_check: {
        result: "valid",
        checked_at: "2026-11-18T09:00:00Z",
        consultation_ref: "WAPI-IE",
        service: "vies",
      },
      ...(extra.platform as object),
    },
    only_payment_processing: flags.only_payment_processing ?? false,
    authorises_charge: flags.authorises_charge ?? false,
    authorises_delivery: flags.authorises_delivery ?? false,
    sets_general_terms: flags.sets_general_terms ?? false,
    provider_explicitly_indicated: {
      on_customer_documents: flags.on_customer_documents ?? false,
      in_contracts: flags.in_contracts ?? false,
    },
  };
  return input;
}

const run = (input: EngineInput, p = packs) => determineLiability(input, p);
const ids = (r: { rule_refs: { rule_id: string }[] }) => r.rule_refs.map((x) => x.rule_id);

describe("Article 9a: who is the supplier", () => {
  it("only payment processing (x402 facilitator, PSP): Article 9a does not apply, direct sale", () => {
    const r = run(viaPlatform({ only_payment_processing: true, authorises_charge: true }));
    const direct = run(baseInput());
    expect(r).toMatchObject({
      status: "determined",
      supply_chain: null,
      liability: direct.liability,
      place_of_supply: direct.place_of_supply,
    });
    expect(r.explanation_codes).toContain("PLATFORM_PAYMENT_ONLY");
    expect(ids(r)).toEqual(
      expect.arrayContaining(["EU-PROC-PLATFORM-COMMISSIONAIRE", "EU-PROC-PLATFORM-PAYMENT-ONLY"]),
    );
  });

  it.each(["authorises_charge", "authorises_delivery", "sets_general_terms"] as const)(
    "%s: the platform is the supplier and cannot designate another, even when the provider is indicated",
    (flag) => {
      const r = run(viaPlatform({ [flag]: true, on_customer_documents: true, in_contracts: true }));
      expect(r.supply_chain).toEqual({
        deemed_supplier_party_id: "plat-1",
        legs: ["supplier→platform", "platform→customer"],
        computed_leg: "supplier→platform",
      });
      expect(r.explanation_codes).toContain("PLATFORM_CONTROLS_SUPPLY");
      expect(ids(r)).toContain("EU-PROC-PLATFORM-CANNOT-DESIGNATE");
    },
  );

  it("provider indicated on the customer's documents AND in the contracts: the provider is the supplier", () => {
    const r = run(viaPlatform({ on_customer_documents: true, in_contracts: true }));
    expect(r).toMatchObject({
      status: "determined",
      supply_chain: null,
      place_of_supply: "DE",
      liability: { liable_party_id: "seller-1", role: "seller" },
    });
    expect(ids(r)).toContain("EU-PROC-PLATFORM-PROVIDER-INDICATED");
  });

  it.each([
    ["documents only", { on_customer_documents: true }],
    ["contracts only", { in_contracts: true }],
    ["neither", {}],
  ] as const)(
    "provider indicated on %s: the platform is presumed to be the supplier",
    (_n, flags) => {
      const r = run(viaPlatform(flags));
      expect(r.supply_chain?.deemed_supplier_party_id).toBe("plat-1");
      expect(r.explanation_codes).toContain("PLATFORM_PRESUMED_SUPPLIER");
      expect(ids(r)).toContain("EU-PROC-PLATFORM-PRESUMED-SUPPLIER");
    },
  );
});

describe("Article 9a: the two legs", () => {
  it("supplier perspective: seller -> platform is B2B, reverse charge where the platform is", () => {
    const r = run(viaPlatform({ authorises_charge: true }));
    expect(r).toMatchObject({
      status: "determined",
      customer_status: "business",
      customer_country: "IE",
      place_of_supply: "IE",
      mechanism: "reverse_charge",
      liability: { liable_party_id: "plat-1", role: "reverse_charge_buyer" },
    });
    expect(r.explanation_codes).toContain("BUYER_BOUND_BY_ACCOUNT");
  });

  it("platform perspective: platform -> customer, the platform is the deemed supplier", () => {
    const r = run(viaPlatform({ authorises_charge: true }, { perspective: "platform" }));
    expect(r).toMatchObject({
      status: "determined",
      customer_status: "consumer",
      place_of_supply: "DE",
      mechanism: "standard",
      liability: { liable_party_id: "plat-1", role: "deemed_supplier" },
      supply_chain: { computed_leg: "platform→customer" },
    });
    const d = determineTax(
      viaPlatform({ authorises_charge: true }, { perspective: "platform" }),
      packs,
    );
    expect(d).toMatchObject({
      status: "calculated",
      obligation_snapshot_id: "obl-platform",
      liability: { role: "deemed_supplier" },
    });
  });

  it("platform perspective uses the platform's threshold snapshot, which must be given", () => {
    const below = viaPlatform({ authorises_charge: true }, { perspective: "platform" });
    below.obligations.platform = { ...PLATFORM_OBLIGATIONS, eu_b2c_threshold: "below" };
    // The platform is in IE: below the threshold the B2C supply stays in IE (Article 59c).
    expect(run(below).place_of_supply).toBe("IE");
    expect(
      run(
        viaPlatform(
          { authorises_charge: true },
          { perspective: "platform", platformObligations: false },
        ),
      ).review_reasons,
    ).toEqual(["PLATFORM_OBLIGATIONS_MISSING"]);
  });

  it("the place-of-supply pack must treat platforms as deemed suppliers", () => {
    const off = {
      ...packs,
      IE: fixturePack("IE", { "registration.platform_deemed_supplier_services": false }),
    };
    expect(run(viaPlatform({ authorises_charge: true }), off).review_reasons).toEqual([
      "PLATFORM_DEEMED_SUPPLIER_NOT_PROVIDED",
    ]);
    const review = {
      ...packs,
      DE: fixturePack("DE", { "registration.platform_deemed_supplier_services": NEEDS_REVIEW }),
    };
    expect(
      run(viaPlatform({ authorises_charge: true }, { perspective: "platform" }), review)
        .review_reasons,
    ).toEqual(["RULE_VALUE_NEEDS_REVIEW:DE.registration.platform_deemed_supplier_services"]);
  });

  it("supplier perspective needs the platform's VAT number, checked and valid", () => {
    expect(
      run(viaPlatform({ authorises_charge: true }, { platform: { vat_id: null } })).review_reasons,
    ).toEqual(["PLATFORM_VAT_ID_MISSING"]);
    expect(
      run(viaPlatform({ authorises_charge: true }, { platform: { vat_id_check: undefined } }))
        .review_reasons,
    ).toEqual(["PLATFORM_VAT_ID_NOT_CHECKED"]);
    const invalid = {
      vat_id_check: {
        result: "invalid",
        checked_at: null,
        consultation_ref: null,
        service: "vies",
      },
    };
    expect(
      run(viaPlatform({ authorises_charge: true }, { platform: invalid })).review_reasons,
    ).toEqual(["VAT_ID_INVALID"]);
  });

  it("a platform outside the EU: supplier leg unsupported, platform leg taxed where the consumer is", () => {
    const us = { establishment_country: "US", vat_id: null, vat_id_check: undefined };
    expect(run(viaPlatform({ authorises_charge: true }, { platform: us }))).toMatchObject({
      status: "unsupported",
      review_reasons: ["CUSTOMER_OUTSIDE_EU_NOT_SUPPORTED"],
    });
    expect(
      run(viaPlatform({ authorises_charge: true }, { perspective: "platform", platform: us })),
    ).toMatchObject({
      status: "determined",
      place_of_supply: "DE",
      liability: { role: "deemed_supplier" },
    });
  });
});

describe("properties", () => {
  const flags = fc.record({
    authorises_charge: fc.boolean(),
    authorises_delivery: fc.boolean(),
    sets_general_terms: fc.boolean(),
    on_customer_documents: fc.boolean(),
    in_contracts: fc.boolean(),
  });

  it("an x402 facilitator (only payment processing) is never the deemed supplier", () => {
    fc.assert(
      fc.property(
        flags,
        fc.constantFrom("supplier" as const, "platform" as const),
        (f, perspective) => {
          const r = run(viaPlatform({ ...f, only_payment_processing: true }, { perspective }));
          expect(r.supply_chain).toBeNull();
          expect(r.liability?.role).not.toBe("deemed_supplier");
          expect(r.liability?.liable_party_id).not.toBe("plat-1");
        },
      ),
    );
  });

  it("wallet proofs never change the platform outcome", () => {
    fc.assert(
      fc.property(
        flags,
        fc.boolean(),
        fc.array(fc.record({ address: fc.string() }), { maxLength: 3 }),
        (f, onlyPay, wallets) => {
          const plain = run(viaPlatform({ ...f, only_payment_processing: onlyPay }));
          const input = viaPlatform({ ...f, only_payment_processing: onlyPay });
          input.facts.customer.wallet_proofs = wallets;
          const r = run(input);
          expect([r.status, r.customer_status, r.mechanism, r.supply_chain]).toEqual([
            plain.status,
            plain.customer_status,
            plain.mechanism,
            plain.supply_chain,
          ]);
          expect(r.liability).toEqual(plain.liability);
        },
      ),
    );
  });
});

describe("every EU-PROC-* step is used by at least one scenario", () => {
  it("collects the procedure rule_ids of representative scenarios", () => {
    const conflict = baseInput({
      facts: {
        customer: {
          location_evidence: [
            { kind: "ip_country", country: "DE", source: "t" },
            { kind: "bank_country", country: "DE", source: "t" },
            { kind: "billing_country", country: "FR", source: "t" },
          ],
        },
      },
    });
    const scenarios = [
      baseInput(),
      baseInput(businessCustomer()),
      baseInput({
        obligations: {
          supplier: { eu_b2c_threshold: "below", reduced_evidence_threshold: "below" },
        },
      }),
      conflict,
      viaPlatform({ only_payment_processing: true }),
      viaPlatform({ authorises_charge: true }),
      viaPlatform({ on_customer_documents: true, in_contracts: true }),
      viaPlatform({}),
    ];
    const seen = new Set(scenarios.flatMap((s) => ids(run(s))));
    for (const step of ALL_PROCEDURE_STEPS) expect(seen, step.rule_id).toContain(step.rule_id);
  });
});
