/** Builders of engine input for tests. FAKE DATA, NOT LAW. */
import { type EngineInput, engineInputSchema } from "../../src/index.js";

export const TAX_POINT = "2026-11-18T10:00:00Z";

type DeepPartial<T> = T extends readonly unknown[]
  ? T
  : T extends object
    ? { [K in keyof T]?: DeepPartial<T[K]> }
    : T;

function merge<T>(base: T, patch: DeepPartial<T> | undefined): T {
  if (patch === undefined) return base;
  if (
    typeof base !== "object" ||
    base === null ||
    Array.isArray(base) ||
    typeof patch !== "object" ||
    patch === null ||
    Array.isArray(patch)
  ) {
    return patch as T;
  }
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [k, v] of Object.entries(patch as Record<string, unknown>)) {
    out[k] = v === undefined ? v : merge(out[k], v as never);
  }
  return out as T;
}

/** A consumer in DE buying an API service from a seller in PL, paid in USDC. */
export function baseInput(patch?: DeepPartial<EngineInput>): EngineInput {
  const base: EngineInput = {
    basis: "final",
    perspective: "supplier",
    facts: {
      supply: {
        supply_type: "api_call",
        ess_classification: { value: "ess", basis: "seller_declared", evidence_ref: "ess-1" },
        tax_point: TAX_POINT,
        price_includes_tax: false,
        action: "purchase_api_service",
        via_platform: null,
      },
      supplier: {
        party_id: "seller-1",
        establishment_country: "PL",
        other_establishments: [],
        eu_b2c_destination_election: { elected: false, from: null },
        vat_id: "PL5260250995",
      },
      customer: {
        party_id: "buyer-1",
        declared_kind: "consumer",
        vat_id: null,
        binding: { method: "none" },
        location_evidence: [
          { kind: "ip_country", country: "DE", source: "geoip" },
          { kind: "billing_country", country: "DE", source: "checkout" },
        ],
        wallet_proofs: [],
        agent_evidence: [],
      },
      consideration: {
        amount_atomic: 20_000n,
        asset_id: "usdc-base",
        decimals: 6,
        is_fiat: false,
        fiat_currency: null,
      },
      valuation: {
        asset_id: "usdc-base",
        fiat: "USD",
        rate: "1",
        source: "fixture",
        as_of: TAX_POINT,
      },
      fx_policy: { method: "default", elected_from: null },
    },
    obligations: {
      supplier: {
        eu_b2c_threshold: "exceeded",
        reduced_evidence_threshold: "exceeded",
        snapshot_id: "obl-1",
      },
    },
    ids: {
      determination_id: "det-1",
      quote_id: null,
      facts_snapshot_hash: "facts-hash-1",
      payment_ref: "pay-1",
      supply_id: "supply-1",
    },
  };
  return engineInputSchema.parse(merge(base, patch));
}

/** A business customer with a valid VAT number bound through its own tax profile. */
export function businessCustomer(country = "DE", vat = "DE129274202"): DeepPartial<EngineInput> {
  return {
    facts: {
      customer: {
        declared_kind: "business",
        vat_id: {
          jurisdiction: country,
          value: vat,
          check: {
            result: "valid",
            checked_at: "2026-11-18T09:00:00Z",
            consultation_ref: "WAPI1",
            service: "vies",
          },
        },
        binding: {
          method: "tax_profile",
          tax_profile: { profile_id: "tp-1", vat_id: vat, status: "active" },
        },
        location_evidence: [],
      },
    },
  };
}
