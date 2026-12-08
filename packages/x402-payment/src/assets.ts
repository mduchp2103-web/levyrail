// ADR-009 §2.3, founder decision D2: version 1 is USDC on Base, and its test token on Base
// Sepolia. A closed list: an unknown network or asset is refused, never guessed. No contract
// address and no decimals are written here: both come from the asset registry
// (`@levyrail/assets`, each entry with its source), so there is one place to check them.
import { assetRegistry, findByChainAndAddress, parseAssetId } from "@levyrail/assets";

/** The CAIP-2 chains of version 1: Base, and Base Sepolia for tests. */
export const X402_NETWORKS = ["eip155:8453", "eip155:84532"] as const;
/** The one token of version 1, by the registry's symbol and kind. */
const SYMBOL = "USDC";
const KIND = "stablecoin";

export interface X402Asset {
  readonly symbol: string;
  /** How many decimals the token's atomic unit has; used for display only. */
  readonly decimals: number;
  /** True for a test network's token: a payment of it is not real money. */
  readonly testnet: boolean;
}

export const isX402Network = (network: unknown): network is string =>
  typeof network === "string" && (X402_NETWORKS as readonly string[]).includes(network);

/** The asset of this network at this (lower-case) contract address, or null. */
export function x402AssetOf(network: string, asset: string): X402Asset | null {
  if (!isX402Network(network)) return null;
  const found = findByChainAndAddress(network, asset);
  if (found === undefined || found.symbol !== SYMBOL || found.kind !== KIND) return null;
  return { symbol: found.symbol, decimals: found.decimals, testnet: found.testnet };
}

/** An asset of the closed list, with the key a wallet limit uses. */
export interface X402ListedAsset extends X402Asset {
  /** CAIP-2 chain id, one of `X402_NETWORKS`. */
  readonly network: string;
  /** The token's contract address, lower case. */
  readonly asset: string;
}

/**
 * Every asset `x402AssetOf` accepts, ordered by network and asset: the registry's entries on the
 * networks of version 1, kept only when `x402AssetOf` itself says yes, so the list and the check
 * can never disagree.
 */
export function x402AssetList(): X402ListedAsset[] {
  const out: X402ListedAsset[] = [];
  for (const entry of assetRegistry().registry.assets) {
    if (!isX402Network(entry.chain_id)) continue;
    const id = parseAssetId(entry.asset_id);
    if (id.assetNamespace !== "erc20") continue;
    const asset = id.assetReference.toLowerCase();
    const known = x402AssetOf(entry.chain_id, asset);
    if (known !== null) out.push({ network: entry.chain_id, asset, ...known });
  }
  return out.sort((a, b) =>
    a.network === b.network ? (a.asset < b.asset ? -1 : 1) : a.network < b.network ? -1 : 1,
  );
}
