import type { Facts, ObligationSnapshot, Packs } from "@levyrail/core";
import type { TaxSettingKind } from "@levyrail/db";
import { uuidv7 } from "@levyrail/contracts";
import type { CryptoKey, JSONWebKeySet, KeyObject } from "jose";

/** Everything the quote service reads from outside is behind one of these (injected, fakeable). */

export interface Clock {
  now(): Date;
}
export const systemClock: Clock = { now: () => new Date() };

export interface Ids {
  /** `qt_` + UUIDv7. */
  quoteId(): string;
  /** A UUID for rows (determinations). */
  uuid(): string;
}
export const systemIds: Ids = {
  quoteId: () => `qt_${uuidv7()}`,
  uuid: () => uuidv7(),
};

/** Active RulePacks, by jurisdiction code, as the engine reads them. */
export interface RulePackSource {
  packsAt(at: Date): Promise<Packs>;
}

/** The seller's bitemporal tax settings (`getTaxSettingAt` of @levyrail/db). */
export interface SettingsSource {
  get(orgId: string, kind: TaxSettingKind, jurisdiction: string | null, at: Date): Promise<unknown>;
}

export interface FxQuery {
  source: "ECB" | "NBP";
  base: string;
  quote: string;
  /** Latest rate published on or before this day (YYYY-MM-DD). */
  date: string;
  maxDaysBack: number;
}
export interface FxFound {
  /** `quote` per 1 `base`, exact: "num/den" or a decimal string. */
  rate: string;
  rateDate: string;
}
export interface FxSource {
  getLatestRateOnOrBefore(q: FxQuery): Promise<FxFound | null>;
}

export type ValuationFact = NonNullable<Facts["valuation"]>;
/**
 * Fiat value of a non-fiat payment asset at `at`. `null` = no source. For `basis: quote` a
 * nominal peg ratio is allowed (provisional); for `final` it is not (founder decision 3).
 */
export interface ValuationSource {
  valueAt(assetId: string, at: Date, basis: "quote" | "final"): Promise<ValuationFact | null>;
}

export type TaxProfileLookup =
  | { status: "unavailable" }
  | { status: "invalid" }
  | {
      status: "resolved";
      profile: {
        profile_id: string;
        vat_id: string;
        jurisdiction: string;
        check: NonNullable<Facts["customer"]["vat_id"]>["check"];
      };
    };
export interface TaxProfileResolver {
  resolve(token: string, at: Date): Promise<TaxProfileLookup>;
}
/** There is no TaxProfile service yet: never guess a business (founder decision 2). */
export const unavailableTaxProfiles: TaxProfileResolver = {
  resolve: () => Promise.resolve({ status: "unavailable" }),
};

export interface ObligationSource {
  /** Threshold snapshot of the seller at `at`; not known → `unknown` values. */
  supplier(orgId: string, at: Date): Promise<ObligationSnapshot>;
}
export const unknownObligations: ObligationSource = {
  supplier: (orgId, at) =>
    Promise.resolve({
      eu_b2c_threshold: "unknown",
      reduced_evidence_threshold: "unknown",
      snapshot_id: `unknown:${orgId}:${at.toISOString().slice(0, 10)}`,
    }),
};

export interface SigningKey {
  readonly kid: string;
  readonly privateKey: CryptoKey | KeyObject;
  /** Public keys, as published at /.well-known/levyrail-jwks.json. */
  readonly jwks: JSONWebKeySet;
}
