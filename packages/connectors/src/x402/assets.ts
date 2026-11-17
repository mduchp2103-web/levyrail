import { type Asset, asset } from "@levyrail/money";

export const BASE_MAINNET = "eip155:8453";
export const SOLANA_MAINNET = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";

interface KnownAsset {
  readonly network: string;
  /** Token contract (EVM, compared case-insensitively) or SPL mint (Solana, exact). */
  readonly address: string;
  readonly asset: Asset;
  readonly source: string;
}

/**
 * Assets Levyrail accepts on x402, mainnet only (testnet payments carry no value).
 * Decimals are never guessed: an asset missing here makes the event invalid.
 * USDC addresses: @x402/evm and @x402/svm 2.31.0 default asset tables (the official SDK).
 * EURC addresses: Circle's published EURC addresses, see docs/decisions/2026-11-17-x402.md.
 */
export const X402_ASSETS: readonly KnownAsset[] = [
  {
    network: BASE_MAINNET,
    address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    asset: asset("USDC", 6),
    source: "@x402/evm 2.31.0 defaultAssets (eip155:8453)",
  },
  {
    network: BASE_MAINNET,
    address: "0x60a3E35Cc302bFA44Cb288Bc5a4F316Fdb1adb42",
    asset: asset("EURC", 6),
    source: "https://developers.circle.com/stablecoins/eurc-contract-addresses",
  },
  {
    network: SOLANA_MAINNET,
    address: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    asset: asset("USDC", 6),
    source: "@x402/svm 2.31.0 USDC_MAINNET_ADDRESS",
  },
  {
    network: SOLANA_MAINNET,
    address: "HzwqbKZw8HxMN6bF2yFZNrht3c2iXXzpKcFu7uBEDKtr",
    asset: asset("EURC", 6),
    source: "https://developers.circle.com/stablecoins/eurc-contract-addresses",
  },
];

const isEvm = (network: string) => network.startsWith("eip155:");

export function findX402Asset(network: string, address: string): Asset | undefined {
  const same = (a: string) =>
    isEvm(network) ? a.toLowerCase() === address.toLowerCase() : a === address;
  return X402_ASSETS.find((k) => k.network === network && same(k.address))?.asset;
}
