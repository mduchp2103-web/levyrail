// ADR-009 §2.3, founder decision D2: version 1 is USDC on Base, and its test token on Base
// Sepolia. A closed list: an unknown network or asset is refused, never guessed.

export interface X402Asset {
  readonly symbol: string;
  /** How many decimals the token's atomic unit has; used for display only. */
  readonly decimals: number;
}

/** CAIP-2 chain id → token contract (lower-case hex) → the asset. */
export const X402_ASSETS: Readonly<Record<string, Readonly<Record<string, X402Asset>>>> = {
  "eip155:8453": {
    "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913": { symbol: "USDC", decimals: 6 },
  },
  "eip155:84532": {
    "0x036cbd53842c5426634e7929541ec2318f3dcf7e": { symbol: "USDC", decimals: 6 },
  },
};

export const isX402Network = (network: unknown): network is string =>
  typeof network === "string" && Object.hasOwn(X402_ASSETS, network);

/** The asset of this network at this (lower-case) contract address, or null. */
export function x402AssetOf(network: string, asset: string): X402Asset | null {
  if (!Object.hasOwn(X402_ASSETS, network)) return null;
  const assets = X402_ASSETS[network];
  if (assets === undefined || !Object.hasOwn(assets, asset)) return null;
  return assets[asset] ?? null;
}
