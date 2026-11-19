import type { QuoteRequest } from "@levyrail/contracts";
import type { EngineInput, Facts } from "@levyrail/core";
import type { QuotePolicy } from "./policy.js";
import type { TaxProfileLookup, ValuationFact } from "./ports.js";

type RequestOption = QuoteRequest["options"][number];

export interface FactsContext {
  readonly orgId: string;
  readonly policy: QuotePolicy;
  readonly request: QuoteRequest;
  readonly at: Date;
  readonly fxMethod: Facts["fx_policy"];
  readonly election: Facts["supplier"]["eu_b2c_destination_election"];
  readonly profile: TaxProfileLookup | null;
}

const FIAT = /\/iso4217:([A-Z]{3})$/;

/** The facts of one payment option (the buyer-side facts are the same for every option). */
export function buildFacts(
  c: FactsContext,
  o: RequestOption,
  valuation: ValuationFact | null,
  fx: NonNullable<Facts["fx"]> | undefined,
): Facts {
  const fiat = FIAT.exec(o.asset_id)?.[1] ?? null;
  const evidence: Facts["customer"]["location_evidence"] = [];
  const { ip_country, declared_country } = c.request.buyer_evidence;
  if (ip_country !== null)
    evidence.push({ kind: "ip_country", country: ip_country, source: "x402_middleware" });
  if (declared_country !== null)
    evidence.push({ kind: "declared_country", country: declared_country, source: "buyer_header" });

  // A TaxProfile that was resolved and is active is the only way to a business customer.
  // Evidence the buyer merely declares (a tax id, a header) is never enough (audit P0-02).
  const resolved = c.profile?.status === "resolved" ? c.profile.profile : null;
  return {
    supply: {
      supply_type: c.request.supply_type,
      ess_classification: {
        value: c.policy.ess_classification,
        basis: "seller_declared",
        evidence_ref: c.policy.ess_evidence_ref,
      },
      tax_point: c.at.toISOString(),
      price_includes_tax: c.request.price_includes_tax,
      action: "purchase_api_service",
      via_platform: null,
    },
    supplier: {
      party_id: c.orgId,
      establishment_country: c.policy.establishment_country,
      other_establishments: c.policy.other_establishments,
      eu_b2c_destination_election: c.election,
      vat_id: c.policy.vat_id,
    },
    customer: {
      party_id: "anonymous-buyer",
      declared_kind: resolved === null ? "unknown" : "business",
      vat_id:
        resolved === null
          ? null
          : { jurisdiction: resolved.jurisdiction, value: resolved.vat_id, check: resolved.check },
      binding:
        resolved === null
          ? { method: "none" }
          : {
              method: "tax_profile",
              tax_profile: {
                profile_id: resolved.profile_id,
                vat_id: resolved.vat_id,
                status: "active",
              },
            },
      location_evidence: evidence,
      wallet_proofs: [],
      agent_evidence: [],
    },
    consideration: {
      amount_atomic: BigInt(o.price_atomic),
      asset_id: o.asset_id,
      decimals: o.decimals,
      is_fiat: fiat !== null,
      fiat_currency: fiat,
    },
    valuation,
    fx_policy: c.fxMethod,
    ...(fx === undefined ? {} : { fx }),
  };
}

export function engineInput(
  facts: Facts,
  ids: EngineInput["ids"],
  obligations: EngineInput["obligations"],
  basis: EngineInput["basis"] = "quote",
): EngineInput {
  return { basis, perspective: "supplier", facts, obligations, ids };
}

/** JSON-safe form of facts (bigint → string), the content of a facts snapshot. */
export function factsToJson(f: Facts): unknown {
  return {
    ...f,
    consideration: { ...f.consideration, amount_atomic: f.consideration.amount_atomic.toString() },
  };
}
