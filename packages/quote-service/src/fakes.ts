import type { Packs } from "@levyrail/core";
import type {
  FxFound,
  FxQuery,
  FxSource,
  RulePackSource,
  SettingsSource,
  ValuationFact,
  ValuationSource,
} from "./ports.js";
import type { TaxSettingKind } from "@levyrail/db";

/** In-memory stand-ins for tests and local runs. */

export class FakeRulePacks implements RulePackSource {
  constructor(private packs: Packs) {}
  packsAt(): Promise<Packs> {
    return Promise.resolve(this.packs);
  }
}

export class FakeSettings implements SettingsSource {
  constructor(private readonly values: Partial<Record<TaxSettingKind, unknown>>) {}
  get(_org: string, kind: TaxSettingKind): Promise<unknown> {
    return Promise.resolve(this.values[kind]);
  }
}

/** Rates by `source:base/quote`, regardless of date (the date is returned as stored). */
export class FakeFx implements FxSource {
  readonly queries: FxQuery[] = [];
  constructor(private readonly rates: Record<string, FxFound>) {}
  getLatestRateOnOrBefore(q: FxQuery): Promise<FxFound | null> {
    this.queries.push(q);
    return Promise.resolve(this.rates[`${q.source}:${q.base}/${q.quote}`] ?? null);
  }
}

export class FakeValuation implements ValuationSource {
  constructor(private readonly byAsset: Record<string, ValuationFact | null>) {}
  valueAt(assetId: string): Promise<ValuationFact | null> {
    return Promise.resolve(this.byAsset[assetId] ?? null);
  }
}
