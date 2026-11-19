import { UnknownAssetError, getAsset } from "@levyrail/assets";
import type { ValuationFact, ValuationSource } from "./ports.js";

/**
 * No market price source exists yet (founder decision 3). For a quote, a stablecoin is valued
 * at its nominal peg ratio and the engine marks it provisional. For a final determination
 * nothing is returned: the caller must go to `needs_review`, never use the nominal ratio.
 */
export class PegParityValuation implements ValuationSource {
  valueAt(assetId: string, at: Date, basis: "quote" | "final"): Promise<ValuationFact | null> {
    if (basis === "final") return Promise.resolve(null);
    try {
      const asset = getAsset(assetId);
      if (asset.peg === null) return Promise.resolve(null);
      return Promise.resolve({
        asset_id: assetId,
        fiat: asset.peg.currency,
        rate: asset.peg.ratio,
        source: "asset_registry_peg_parity",
        as_of: at.toISOString(),
        peg: { currency: asset.peg.currency, parity: asset.peg.ratio },
      });
    } catch (e) {
      if (e instanceof UnknownAssetError) return Promise.resolve(null);
      throw e;
    }
  }
}
