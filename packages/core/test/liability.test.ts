import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { ALL_PROCEDURE_STEPS, CODES, codeInfo, determineLiability } from "../src/index.js";
import { NEEDS_REVIEW, fixturePack, packsFor } from "./fixtures/packs.js";
import { TAX_POINT, baseInput, businessCustomer } from "./fixtures/input.js";

const packs = packsFor("PL", "DE", "FR", "GR");
const run = (input = baseInput(), p = packs) => determineLiability(input, p);
const ids = (r: ReturnType<typeof run>) => r.rule_refs.map((x) => x.rule_id);

describe("decision table", () => {
  it("EU seller, business in the same country: seller, standard", () => {
    const r = run(baseInput({ ...businessCustomer("PL", "PL1234567890") }));
    expect(r).toMatchObject({
      status: "determined",
      customer_status: "business",
      customer_country: "PL",
      place_of_supply: "PL",
      mechanism: "standard",
      liability: { liable_party_id: "seller-1", role: "seller" },
    });
    expect(r.explanation_codes).toContain("PLACE_DOMESTIC");
  });

  it("EU seller, business in another country: reverse charge where the buyer is", () => {
    const r = run(baseInput(businessCustomer()));
    expect(r).toMatchObject({
      status: "determined",
      customer_country: "DE",
      place_of_supply: "DE",
      mechanism: "reverse_charge",
      liability: { liable_party_id: "buyer-1", role: "reverse_charge_buyer" },
    });
    expect(ids(r)).toEqual(
      expect.arrayContaining([
        "EU-PROC-PLACE-B2B",
        "EU-PROC-REVERSE-CHARGE",
        "PL-Q06-b2b_place",
        "DE-Q12-reverse_charge",
      ]),
    );
  });

  it("EU seller, business elsewhere, but the buyer's pack has no reverse charge: needs_review", () => {
    const r = run(baseInput(businessCustomer()), {
      ...packs,
      DE: fixturePack("DE", { "b2b.reverse_charge": false }),
    });
    expect(r).toMatchObject({
      status: "needs_review",
      review_reasons: ["REVERSE_CHARGE_NOT_AVAILABLE"],
      liability: null,
    });
  });

  it("non-EU seller, business in the EU: reverse charge (buyer's pack)", () => {
    const r = run(
      baseInput({
        ...businessCustomer(),
        facts: {
          ...businessCustomer().facts,
          supplier: { establishment_country: "US", vat_id: null },
        },
      }),
    );
    expect(r).toMatchObject({
      status: "determined",
      place_of_supply: "DE",
      mechanism: "reverse_charge",
    });
    expect(r.rule_packs_read).toEqual(["DE"]);
  });

  it("EU seller, consumer in the same country: seller, standard", () => {
    const r = run(
      baseInput({
        facts: {
          customer: {
            location_evidence: [
              { kind: "ip_country", country: "PL", source: "geoip" },
              { kind: "billing_country", country: "PL", source: "checkout" },
            ],
          },
        },
      }),
    );
    expect(r).toMatchObject({
      status: "determined",
      customer_status: "consumer",
      place_of_supply: "PL",
      mechanism: "standard",
    });
  });

  it("EU seller, consumer elsewhere, threshold exceeded: taxed where the consumer is", () => {
    const r = run();
    expect(r).toMatchObject({
      status: "determined",
      customer_status: "consumer",
      customer_country: "DE",
      place_of_supply: "DE",
      mechanism: "standard",
      liability: { role: "seller" },
    });
    expect(r.explanation_codes).toContain("THRESHOLD_EXCEEDED");
  });

  it("below the threshold but elected destination taxation (in force at the tax point)", () => {
    const r = run(
      baseInput({
        obligations: { supplier: { eu_b2c_threshold: "below" } },
        facts: {
          supplier: {
            eu_b2c_destination_election: { elected: true, from: "2026-01-01T00:00:00Z" },
          },
        },
      }),
    );
    expect(r).toMatchObject({ status: "determined", place_of_supply: "DE" });
    expect(r.explanation_codes).toContain("DESTINATION_ELECTED");
  });

  it("an election that starts after the tax point does not count", () => {
    const r = run(
      baseInput({
        obligations: { supplier: { eu_b2c_threshold: "below" } },
        facts: {
          supplier: {
            eu_b2c_destination_election: { elected: true, from: "2026-12-01T00:00:00Z" },
          },
        },
      }),
    );
    expect(r).toMatchObject({ place_of_supply: "PL" });
  });

  it("pack without a small-seller scheme: taxed where the consumer is", () => {
    const r = run(baseInput({ obligations: { supplier: { eu_b2c_threshold: "below" } } }), {
      ...packs,
      PL: fixturePack("PL", { "thresholds.small_seller_scope": "none" }),
    });
    expect(r).toMatchObject({ status: "determined", place_of_supply: "DE" });
    expect(r.explanation_codes).toContain("NO_SMALL_SELLER_SCHEME");
  });

  it("below the threshold, one establishment: Article 59c keeps it in the seller's country", () => {
    const r = run(baseInput({ obligations: { supplier: { eu_b2c_threshold: "below" } } }));
    expect(r).toMatchObject({ status: "determined", place_of_supply: "PL", mechanism: "standard" });
    expect(r.explanation_codes).toContain("SMALL_SELLER_THRESHOLD_APPLIED");
    expect(ids(r)).toContain("EU-PROC-SMALL-SELLER-THRESHOLD");
  });

  it("threshold unknown, or a scope the engine cannot apply: needs_review", () => {
    expect(
      run(baseInput({ obligations: { supplier: { eu_b2c_threshold: "unknown" } } })).review_reasons,
    ).toEqual(["SMALL_SELLER_THRESHOLD_UNKNOWN"]);
    const other = run(baseInput({ obligations: { supplier: { eu_b2c_threshold: "below" } } }), {
      ...packs,
      PL: fixturePack("PL", { "thresholds.small_seller_scope": "other" }),
    });
    expect(other).toMatchObject({
      status: "needs_review",
      review_reasons: ["SMALL_SELLER_SCOPE_OTHER"],
    });
  });

  it("non-EU seller, consumer in the EU: taxed where the consumer is (consumer's pack)", () => {
    const r = run(
      baseInput({ facts: { supplier: { establishment_country: "US", vat_id: null } } }),
    );
    expect(r).toMatchObject({
      status: "determined",
      place_of_supply: "DE",
      mechanism: "standard",
      liability: { role: "seller" },
    });
    expect(r.rule_packs_read).toEqual(["DE"]);
  });

  it("pack says supplier_location: taxed where the seller is; 'other': needs_review", () => {
    const sup = run(baseInput(), {
      ...packs,
      PL: fixturePack("PL", { "place_of_supply.b2c": "supplier_location" }),
    });
    expect(sup).toMatchObject({ place_of_supply: "PL" });
    const other = run(baseInput(businessCustomer()), {
      ...packs,
      PL: fixturePack("PL", { "place_of_supply.b2b": "other" }),
    });
    expect(other.review_reasons).toEqual(["PLACE_OF_SUPPLY_RULE_OTHER"]);
  });
});

describe("scope", () => {
  it("other establishments, platform, unknown supply type, not ESS: unsupported", () => {
    expect(
      run(baseInput({ facts: { supplier: { other_establishments: ["CZ"] } } })).review_reasons,
    ).toEqual(["MULTIPLE_ESTABLISHMENTS_NOT_SUPPORTED"]);
    const viaPlatform = baseInput({
      facts: {
        supply: {
          via_platform: {
            platform_party_id: "p",
            platform: {
              establishment_country: "IE",
              other_establishments: [],
              eu_b2c_destination_election: { elected: false, from: null },
              vat_id: "IE1234567T",
            },
            only_payment_processing: false,
            authorises_charge: true,
            authorises_delivery: false,
            sets_general_terms: false,
            provider_explicitly_indicated: { on_customer_documents: false, in_contracts: false },
          },
        },
      },
    });
    // Brief 13 PR A: "unsupported, PLATFORM_LIABILITY_PENDING" applied only until PR C (Article 9a).
    // Now a platform that authorises the charge is the deemed supplier; on the supplier→platform
    // leg its VAT number must have been checked (see platform.test.ts).
    expect(run(viaPlatform)).toMatchObject({
      status: "needs_review",
      review_reasons: ["PLATFORM_VAT_ID_NOT_CHECKED"],
      supply_chain: { deemed_supplier_party_id: "p", computed_leg: "supplier→platform" },
    });
    expect(
      run(baseInput({ facts: { supply: { supply_type: "consulting" } } })).review_reasons,
    ).toEqual(["SUPPLY_TYPE_NOT_SUPPORTED"]);
    expect(run(baseInput({ facts: { supply: { supply_type: null } } })).status).toBe("unsupported");
    expect(
      run(baseInput({ facts: { supply: { ess_classification: { value: "not_ess" } } } }))
        .review_reasons,
    ).toEqual(["NOT_ESS"]);
  });

  it("api_call with an unknown ESS classification: needs_review (audit P1-02)", () => {
    expect(
      run(baseInput({ facts: { supply: { ess_classification: { value: "unknown" } } } })),
    ).toMatchObject({
      status: "needs_review",
      review_reasons: ["ESS_CLASSIFICATION_UNKNOWN"],
    });
  });

  it("API services count as electronic only if the place-of-supply pack says so", () => {
    expect(
      run(baseInput(), {
        ...packs,
        DE: fixturePack("DE", { "tax.api_data_ai_services_are_electronic": false }),
      }),
    ).toMatchObject({
      status: "unsupported",
      review_reasons: ["NOT_ELECTRONIC_SERVICE"],
    });
    expect(
      run(baseInput(), {
        ...packs,
        DE: fixturePack("DE", { "tax.api_data_ai_services_are_electronic": NEEDS_REVIEW }),
      }).review_reasons,
    ).toEqual(["RULE_VALUE_NEEDS_REVIEW:DE.tax.api_data_ai_services_are_electronic"]);
    // saas does not depend on that flag.
    expect(
      run(baseInput({ facts: { supply: { supply_type: "saas" } } }), {
        ...packs,
        DE: fixturePack("DE", { "tax.api_data_ai_services_are_electronic": false }),
      }).status,
    ).toBe("determined");
  });

  it("customer outside the EU: unsupported", () => {
    const r = run(
      baseInput({
        facts: {
          customer: {
            location_evidence: [
              { kind: "ip_country", country: "US", source: "geoip" },
              { kind: "billing_country", country: "US", source: "checkout" },
            ],
          },
        },
      }),
    );
    expect(r).toMatchObject({
      status: "unsupported",
      review_reasons: ["CUSTOMER_OUTSIDE_EU_NOT_SUPPORTED"],
      customer_country: "US",
    });
  });

  it("missing pack: unsupported; draft pack or pack not in force: never determined", () => {
    expect(run(baseInput(), { PL: fixturePack("PL") }).review_reasons).toEqual(["NO_RULE_PACK:DE"]);
    expect(
      run(baseInput(), { ...packs, PL: fixturePack("PL", {}, { status: "draft" }) }).review_reasons,
    ).toEqual(["RULE_PACK_NOT_ACTIVE:PL"]);
    expect(
      run(baseInput(), { ...packs, PL: fixturePack("PL", {}, { valid_from: "2027-01-01" }) })
        .review_reasons,
    ).toEqual(["NO_RULE_PACK:PL"]);
    expect(
      run(baseInput(), { ...packs, PL: fixturePack("PL", {}, { valid_to: "2026-11-18" }) })
        .review_reasons,
    ).toEqual(["NO_RULE_PACK:PL"]);
  });

  it("non-EU seller without a single candidate country: needs_review", () => {
    const r = run(
      baseInput({
        facts: {
          supplier: { establishment_country: "US" },
          customer: {
            location_evidence: [
              { kind: "ip_country", country: "DE", source: "geoip" },
              { kind: "billing_country", country: "FR", source: "checkout" },
            ],
          },
        },
      }),
    );
    expect(r.review_reasons).toEqual(["CUSTOMER_COUNTRY_UNDETERMINED"]);
  });
});

describe("customer status and audit P1-05: a valid VAT number alone is not enough", () => {
  const agent = (mandate: Record<string, unknown> | undefined) =>
    baseInput({
      ...businessCustomer(),
      facts: {
        ...businessCustomer().facts,
        customer: {
          ...businessCustomer().facts?.customer,
          binding: {
            method: "tax_profile",
            tax_profile: { profile_id: "tp-1", vat_id: "DE129274202", status: "active" },
            agent_id: "agent-7",
            ...(mandate === undefined ? {} : { mandate }),
          },
        },
      },
    });
  const goodMandate = {
    status: "active",
    valid_from: "2026-01-01T00:00:00Z",
    valid_until: "2027-01-01T00:00:00Z",
    permitted_actions: ["purchase_api_service"],
    spend_limit: { currency: "EUR", amount: "100.00", period: "month" },
    spent_in_period: { currency: "EUR", amount: "99.99" },
  };

  it("an agent with a valid mandate: business, reverse charge", () => {
    expect(run(agent(goodMandate))).toMatchObject({
      status: "determined",
      customer_status: "business",
      mechanism: "reverse_charge",
    });
  });

  it.each([
    ["no mandate", undefined, "MANDATE_INVALID"],
    ["revoked", { ...goodMandate, status: "revoked" }, "MANDATE_INVALID"],
    ["expired", { ...goodMandate, valid_until: "2026-11-18T09:59:59Z" }, "MANDATE_INVALID"],
    ["not yet valid", { ...goodMandate, valid_from: "2026-11-18T10:00:01Z" }, "MANDATE_INVALID"],
    [
      "action not permitted",
      { ...goodMandate, permitted_actions: ["read_only"] },
      "MANDATE_ACTION_NOT_PERMITTED",
    ],
    [
      "spend exceeded",
      { ...goodMandate, spent_in_period: { currency: "EUR", amount: "100.01" } },
      "MANDATE_SPEND_EXCEEDED",
    ],
    [
      "spend in another currency",
      { ...goodMandate, spent_in_period: { currency: "USD", amount: "1" } },
      "MANDATE_SPEND_UNVERIFIABLE",
    ],
    ["spend unknown", { ...goodMandate, spent_in_period: undefined }, "MANDATE_SPEND_UNVERIFIABLE"],
  ])("agent mandate %s: needs_review, never reverse charge", (_name, mandate, reason) => {
    const r = run(agent(mandate));
    expect(r).toMatchObject({
      status: "needs_review",
      review_reasons: [reason],
      mechanism: null,
      liability: null,
    });
  });

  it("agent evidence alone also requires a mandate", () => {
    const r = run(
      baseInput({
        ...businessCustomer(),
        facts: {
          ...businessCustomer().facts,
          customer: { ...businessCustomer().facts?.customer, agent_evidence: [{ kind: "ap2" }] },
        },
      }),
    );
    expect(r.review_reasons).toEqual(["MANDATE_INVALID"]);
  });

  it("tax profile of another legal person: BUYER_MISMATCH; revoked profile: TAX_PROFILE_REVOKED", () => {
    const other = baseInput({
      ...businessCustomer(),
      facts: {
        ...businessCustomer().facts,
        customer: {
          ...businessCustomer().facts?.customer,
          binding: {
            method: "tax_profile",
            tax_profile: { profile_id: "tp-2", vat_id: "DE999999999", status: "active" },
          },
        },
      },
    });
    expect(run(other).review_reasons).toEqual(["BUYER_MISMATCH"]);
    const revoked = baseInput({
      ...businessCustomer(),
      facts: {
        ...businessCustomer().facts,
        customer: {
          ...businessCustomer().facts?.customer,
          binding: {
            method: "tax_profile",
            tax_profile: { profile_id: "tp-1", vat_id: "DE129274202", status: "revoked" },
          },
        },
      },
    });
    expect(run(revoked).review_reasons).toEqual(["TAX_PROFILE_REVOKED"]);
  });

  it("the profile's VAT number matches regardless of separators and prefix", () => {
    const spaced = baseInput({
      ...businessCustomer(),
      facts: {
        ...businessCustomer().facts,
        customer: {
          ...businessCustomer().facts?.customer,
          binding: {
            method: "tax_profile",
            tax_profile: { profile_id: "tp-1", vat_id: "de 129.274.202", status: "active" },
          },
        },
      },
    });
    expect(run(spaced).status).toBe("determined");
  });

  it("binding none: VAT_ID_NOT_BOUND_TO_BUYER; customer account: accepted", () => {
    const none = baseInput({
      ...businessCustomer(),
      facts: {
        ...businessCustomer().facts,
        customer: { ...businessCustomer().facts?.customer, binding: { method: "none" } },
      },
    });
    expect(run(none)).toMatchObject({
      status: "needs_review",
      review_reasons: ["VAT_ID_NOT_BOUND_TO_BUYER"],
    });
    const account = baseInput({
      ...businessCustomer(),
      facts: {
        ...businessCustomer().facts,
        customer: {
          ...businessCustomer().facts?.customer,
          binding: { method: "customer_account" },
        },
      },
    });
    const r = run(account);
    expect(r).toMatchObject({ status: "determined", mechanism: "reverse_charge" });
    expect(r.explanation_codes).toContain("BUYER_BOUND_BY_ACCOUNT");
  });

  it("wallet proofs never make a business: no VAT number + wallet -> consumer or needs_review", () => {
    const wallet = baseInput({
      facts: {
        customer: {
          declared_kind: "business",
          wallet_proofs: [{ address: "0xabc", signature: "0x01" }],
        },
      },
    });
    expect(run(wallet)).toMatchObject({
      status: "determined",
      customer_status: "consumer",
      mechanism: "standard",
    });
    expect(
      run(wallet, { ...packs, PL: fixturePack("PL", { "b2b.no_vat_id_means_b2c": false }) }),
    ).toMatchObject({
      status: "needs_review",
      review_reasons: ["CUSTOMER_STATUS_UNDETERMINED"],
    });
  });

  it("the pack must accept a validated VAT number as proof", () => {
    const r = run(baseInput(businessCustomer()), {
      ...packs,
      PL: fixturePack("PL", { "b2b.business_proof": ["registration_certificate"] }),
    });
    expect(r.review_reasons).toEqual(["VAT_ID_PROOF_NOT_ACCEPTED"]);
  });

  it("checked after the tax point: noted", () => {
    const late = businessCustomer();
    const r = run(
      baseInput({
        ...late,
        facts: {
          ...late.facts,
          customer: {
            ...late.facts?.customer,
            vat_id: {
              ...late.facts?.customer?.vat_id,
              check: {
                result: "valid",
                checked_at: "2026-11-19T00:00:00Z",
                consultation_ref: "W",
                service: "vies",
              },
            },
          },
        },
      }),
    );
    expect(r.explanation_codes).toContain("VAT_ID_VALIDATED_AFTER_TAX_POINT");
  });

  it("Greek VAT number (VIES EL) maps to GR", () => {
    const r = run(baseInput(businessCustomer("EL", "EL123456789")));
    expect(r).toMatchObject({
      customer_country: "GR",
      place_of_supply: "GR",
      mechanism: "reverse_charge",
    });
  });
});

describe("VIES results", () => {
  const withCheck = (result: "valid" | "invalid" | "unavailable" | "not_checked") => {
    const b = businessCustomer();
    return baseInput({
      ...b,
      facts: {
        ...b.facts,
        customer: {
          ...b.facts?.customer,
          vat_id: {
            ...b.facts?.customer?.vat_id,
            check: { result, checked_at: null, consultation_ref: null, service: "vies" },
          },
        },
      },
    });
  };

  it("invalid: needs_review", () => {
    expect(run(withCheck("invalid")).review_reasons).toEqual(["VAT_ID_INVALID"]);
  });

  it.each(["unavailable", "not_checked"] as const)(
    "%s follows on_validation_unavailable",
    (result) => {
      const policy = (v: string) => ({
        ...packs,
        PL: fixturePack("PL", { "b2b.on_validation_unavailable": v }),
      });
      expect(run(withCheck(result), policy("hold_pending"))).toMatchObject({
        status: "pending_validation",
        review_reasons: ["VAT_ID_VALIDATION_PENDING"],
      });
      // treat_as_b2c: consumer, located by evidence (the business fixture has none).
      const b2c = run(withCheck(result), policy("treat_as_b2c"));
      expect(b2c).toMatchObject({
        customer_status: "consumer",
        review_reasons: ["CUSTOMER_LOCATION_INSUFFICIENT"],
      });
      expect(b2c.explanation_codes).toContain("CUSTOMER_CONSUMER_VALIDATION_UNAVAILABLE");
      expect(run(withCheck(result), policy("treat_as_b2b_with_evidence")).review_reasons).toEqual([
        "VALIDATION_UNAVAILABLE_NEEDS_REVIEW",
      ]);
      expect(run(withCheck(result), policy("other")).review_reasons).toEqual([
        "VALIDATION_UNAVAILABLE_NEEDS_REVIEW",
      ]);
    },
  );

  it("no VAT number: no_vat_id_means_b2c true -> consumer; false -> needs_review (unless declared consumer)", () => {
    const business = baseInput({ facts: { customer: { declared_kind: "unknown" } } });
    expect(run(business).customer_status).toBe("consumer");
    const strict = { ...packs, PL: fixturePack("PL", { "b2b.no_vat_id_means_b2c": false }) };
    expect(run(business, strict).review_reasons).toEqual(["CUSTOMER_STATUS_UNDETERMINED"]);
    expect(run(baseInput(), strict).customer_status).toBe("consumer");
  });
});

describe("location evidence", () => {
  const ev = (...items: [string, string][]) =>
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

  it("enough: two different accepted kinds", () => {
    expect(run(ev(["ip_country", "DE"], ["bank_country", "DE"])).customer_country).toBe("DE");
  });

  it("missing: needs_review", () => {
    expect(run(ev(["ip_country", "DE"])).review_reasons).toEqual([
      "CUSTOMER_LOCATION_INSUFFICIENT",
    ]);
    expect(run(ev()).review_reasons).toEqual(["CUSTOMER_LOCATION_INSUFFICIENT"]);
  });

  it("two items of the same kind count once", () => {
    expect(run(ev(["ip_country", "DE"], ["ip_country", "DE"])).review_reasons).toEqual([
      "CUSTOMER_LOCATION_INSUFFICIENT",
    ]);
  });

  it("kinds the pack does not accept are ignored", () => {
    expect(run(ev(["ip_country", "DE"], ["declared_country", "DE"])).review_reasons).toEqual([
      "CUSTOMER_LOCATION_INSUFFICIENT",
    ]);
  });

  it("conflict with use_majority: majority wins; a tie needs review", () => {
    const r = run(ev(["ip_country", "DE"], ["bank_country", "DE"], ["billing_country", "FR"]));
    expect(r.customer_country).toBe("DE");
    expect(r.explanation_codes).toContain("CUSTOMER_LOCATION_MAJORITY");
    expect(run(ev(["ip_country", "DE"], ["billing_country", "FR"])).review_reasons).toEqual([
      "CUSTOMER_LOCATION_CONFLICT",
    ]);
  });

  it.each(["require_more_evidence", "use_presumption", "needs_review", "other"])(
    "conflict with %s: needs_review",
    (rule) => {
      const r = run(ev(["ip_country", "DE"], ["bank_country", "DE"], ["billing_country", "FR"]), {
        ...packs,
        PL: fixturePack("PL", { "evidence.on_conflict": rule }),
      });
      expect(r.review_reasons).toEqual(["CUSTOMER_LOCATION_CONFLICT"]);
    },
  );

  it("reduced evidence below the threshold for an EU seller (Article 24b)", () => {
    const one = baseInput({
      obligations: { supplier: { reduced_evidence_threshold: "below" } },
      facts: {
        customer: { location_evidence: [{ kind: "ip_country", country: "DE", source: "t" }] },
      },
    });
    const r = run(one);
    expect(r).toMatchObject({ status: "determined", customer_country: "DE" });
    expect(ids(r)).toContain("EU-PROC-CUSTOMER-LOCATION-REDUCED-EVIDENCE");
    // Not for a seller outside the EU.
    const usSeller = baseInput({
      obligations: { supplier: { reduced_evidence_threshold: "below" } },
      facts: {
        supplier: { establishment_country: "US" },
        customer: { location_evidence: [{ kind: "ip_country", country: "DE", source: "t" }] },
      },
    });
    expect(run(usSeller).review_reasons).toEqual(["CUSTOMER_LOCATION_INSUFFICIENT"]);
  });
});

describe("rule values and refs", () => {
  it("a needs_review value the engine uses stops it", () => {
    const r = run(baseInput(), {
      ...packs,
      PL: fixturePack("PL", { "evidence.min_items": NEEDS_REVIEW }),
    });
    expect(r).toMatchObject({
      status: "needs_review",
      review_reasons: ["RULE_VALUE_NEEDS_REVIEW:PL.evidence.min_items"],
      liability: null,
    });
  });

  it("a value of the wrong type is RULE_VALUE_INVALID", () => {
    const r = run(baseInput(), {
      ...packs,
      PL: fixturePack("PL", { "evidence.min_items": "two" }),
    });
    expect(r.review_reasons).toEqual(["RULE_VALUE_INVALID:PL.evidence.min_items"]);
  });

  it("every rule_id in the output is in a pack passed in or in the EU procedure table", () => {
    const procedure = new Set(ALL_PROCEDURE_STEPS.map((s) => s.rule_id));
    for (const input of [
      baseInput(),
      baseInput(businessCustomer()),
      baseInput({ obligations: { supplier: { eu_b2c_threshold: "below" } } }),
    ]) {
      for (const ref of run(input).rule_refs) {
        if (ref.kind === "procedure") expect(procedure.has(ref.rule_id)).toBe(true);
        else expect(ref.rule_id.startsWith(`${ref.jurisdiction ?? "?"}-Q`)).toBe(true);
      }
    }
  });

  it("every emitted code is in the catalogue with the right kind", () => {
    const r = run(baseInput({ obligations: { supplier: { eu_b2c_threshold: "unknown" } } }));
    for (const c of [...r.explanation_codes, ...r.review_reasons])
      expect(codeInfo(c)).toBeDefined();
    expect(CODES.SMALL_SELLER_THRESHOLD_UNKNOWN.kind).toBe("needs_review");
  });

  it("output is stable: same input, same output", () => {
    expect(run(baseInput(businessCustomer()))).toEqual(run(baseInput(businessCustomer())));
  });
});

describe("properties", () => {
  const scenario = fc.constantFrom(
    () => baseInput(),
    () => baseInput(businessCustomer()),
    () => baseInput({ obligations: { supplier: { eu_b2c_threshold: "below" } } }),
    () => baseInput({ facts: { supplier: { establishment_country: "US" } } }),
    () => {
      const b = businessCustomer();
      return baseInput({
        ...b,
        facts: {
          ...b.facts,
          customer: { ...b.facts?.customer, binding: { method: "customer_account" } },
        },
      });
    },
  );

  it("wallet proofs never change the outcome", () => {
    fc.assert(
      fc.property(
        scenario,
        fc.array(fc.record({ address: fc.string(), signature: fc.string() }), { maxLength: 4 }),
        (make, wallets) => {
          const plain = run(make());
          const input = make();
          input.facts.customer.wallet_proofs = wallets;
          const withWallets = run(input);
          expect(withWallets.status).toBe(plain.status);
          expect(withWallets.customer_status).toBe(plain.customer_status);
          expect(withWallets.liability).toEqual(plain.liability);
          expect(withWallets.mechanism).toBe(plain.mechanism);
        },
      ),
    );
  });

  it("agent evidence never changes the outcome once an agent is already known to act (mandate valid or binding by account)", () => {
    fc.assert(
      fc.property(
        scenario,
        fc.array(fc.record({ kind: fc.string() }), { maxLength: 3 }),
        (make, evidence) => {
          const base = make();
          if (base.facts.customer.binding.method === "tax_profile") return; // covered by the mandate tests
          const plain = run(base);
          const input = make();
          input.facts.customer.agent_evidence = evidence;
          const r = run(input);
          expect([r.status, r.customer_status, r.mechanism]).toEqual([
            plain.status,
            plain.customer_status,
            plain.mechanism,
          ]);
          expect(r.liability).toEqual(plain.liability);
        },
      ),
    );
  });

  it("never determined when a used rule value is needs_review", () => {
    const paths = [
      "b2b.no_vat_id_means_b2c",
      "evidence.accepted",
      "evidence.min_items",
      "place_of_supply.b2c",
      "tax.api_data_ai_services_are_electronic",
      "b2b.reverse_charge",
      "place_of_supply.b2b",
      "b2b.business_proof",
    ];
    fc.assert(
      fc.property(
        scenario,
        fc.constantFrom(...paths),
        fc.constantFrom("PL", "DE"),
        (make, path, jur) => {
          const p = { ...packs, [jur]: fixturePack(jur, { [path]: NEEDS_REVIEW }) };
          const r = run(make(), p);
          const used = r.rule_refs.some((x) => x.jurisdiction === jur && x.path === path);
          if (used) expect(r.status).not.toBe("determined");
        },
      ),
    );
  });
});

it("tax point used in fixtures", () => {
  expect(TAX_POINT).toBe("2026-11-18T10:00:00Z");
});
