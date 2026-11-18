/**
 * Chain-agnostic identifiers (CAIP-2 chains, CAIP-10 accounts, CAIP-19 assets).
 *
 * Generic syntax: https://github.com/ChainAgnostic/CAIPs (caip-2.md, caip-10.md, caip-19.md).
 * Namespace profiles: https://github.com/ChainAgnostic/namespaces (eip155, solana, swift).
 * Read on 2026-11-18; see docs/decisions/2026-11-18-dinh-danh-va-supply.md.
 *
 * Levyrail accepts only the namespaces it can account for: `eip155`, `solana` and `swift`
 * (fiat, ISO 4217). Every identifier has exactly one canonical form, used as a key:
 * EVM addresses in lower case (EIP-55 checksum case is display-only), everything else as written.
 */

export class CaipError extends Error {
  constructor(
    readonly input: string,
    readonly reason: string,
  ) {
    super(`${JSON.stringify(input)}: ${reason}`);
    this.name = "CaipError";
  }
}

declare const brand: unique symbol;
type Brand<T, B extends string> = T & { readonly [brand]: B };

/** Canonical CAIP-2 chain id, e.g. `eip155:8453`. */
export type ChainId = Brand<string, "ChainId">;
/** Canonical CAIP-10 account id, e.g. `eip155:8453:0xab…`. */
export type AccountId = Brand<string, "AccountId">;
/** Canonical CAIP-19 asset type, e.g. `eip155:8453/erc20:0x83…`, `swift:0/iso4217:EUR`. */
export type AssetId = Brand<string, "AssetId">;

export const NAMESPACES = ["eip155", "solana", "swift"] as const;
export type Namespace = (typeof NAMESPACES)[number];

export interface ParsedChainId {
  readonly namespace: Namespace;
  readonly reference: string;
}
export interface ParsedAccountId {
  readonly chain: ParsedChainId;
  readonly address: string;
}
export interface ParsedAssetId {
  readonly chain: ParsedChainId;
  readonly assetNamespace: string;
  readonly assetReference: string;
}

// Generic CAIP syntax (the namespace profiles narrow these further below).
const CAIP2 = /^([-a-z0-9]{3,8}):([-_a-zA-Z0-9]{1,32})$/;
const CAIP_REF = /^[-.%a-zA-Z0-9]{1,128}$/;
const ASSET_NS = /^[-a-z0-9]{3,8}$/;

const EVM_ADDRESS = /^0x[a-fA-F0-9]{40}$/; // eip155 caip10.md, caip19.md
const EVM_CHAIN = /^(0|[1-9][0-9]{0,31})$/; // EIP-155 chain id, decimal
const BASE58 = /^[1-9A-HJ-NP-Za-km-z]+$/;
const SOLANA_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/; // solana caip10.md
const SOLANA_CHAIN = /^[1-9A-HJ-NP-Za-km-z]{32}$/; // first 32 chars of the genesis hash
const SLIP44 = /^(0|[1-9][0-9]{0,9})$/;
const ISO4217 = /^[A-Z]{3}$/;

const isNamespace = (s: string): s is Namespace => (NAMESPACES as readonly string[]).includes(s);

export function parseChainId(input: string): ParsedChainId {
  const m = CAIP2.exec(input);
  if (m === null) throw new CaipError(input, "not a CAIP-2 chain id (namespace:reference)");
  const [, namespace = "", reference = ""] = m;
  if (!isNamespace(namespace)) {
    throw new CaipError(
      input,
      `namespace "${namespace}" is not supported (${NAMESPACES.join(", ")})`,
    );
  }
  if (namespace === "eip155" && !EVM_CHAIN.test(reference))
    throw new CaipError(input, "eip155 reference must be a decimal chain id");
  if (namespace === "solana" && !SOLANA_CHAIN.test(reference))
    throw new CaipError(input, "solana reference must be 32 base58 characters of the genesis hash");
  if (namespace === "swift" && reference !== "0")
    throw new CaipError(input, 'only the off-network swift reference "0" is supported');
  return { namespace, reference };
}

export const formatChainId = (c: ParsedChainId): ChainId =>
  `${c.namespace}:${c.reference}` as ChainId;

function canonicalAddress(input: string, chain: ParsedChainId, address: string): string {
  switch (chain.namespace) {
    case "eip155":
      if (!EVM_ADDRESS.test(address))
        throw new CaipError(input, "EVM address must be 0x followed by 40 hex digits");
      return address.toLowerCase();
    case "solana":
      if (!SOLANA_ADDRESS.test(address))
        throw new CaipError(input, "Solana address must be 32-44 base58 characters");
      return address;
    case "swift":
      throw new CaipError(input, "swift has no CAIP-10 account profile");
  }
}

export function parseAccountId(input: string): ParsedAccountId {
  const i = input.lastIndexOf(":");
  if (i < 0) throw new CaipError(input, "not a CAIP-10 account id (chain_id:address)");
  const chain = parseChainId(input.slice(0, i));
  const raw = input.slice(i + 1);
  if (!CAIP_REF.test(raw)) throw new CaipError(input, "account address has invalid characters");
  return { chain, address: canonicalAddress(input, chain, raw) };
}

export const formatAccountId = (a: ParsedAccountId): AccountId =>
  `${formatChainId(a.chain)}:${a.address}` as AccountId;

function canonicalAssetRef(input: string, chain: ParsedChainId, ns: string, ref: string): string {
  const bad = (why: string) => new CaipError(input, why);
  if (ns === "slip44") {
    // CAIP-20: native assets by SLIP-44 coin type.
    if (chain.namespace === "swift") throw bad("swift assets use iso4217");
    if (!SLIP44.test(ref)) throw bad("slip44 reference must be a coin type number");
    return ref;
  }
  switch (chain.namespace) {
    case "eip155":
      if (ns !== "erc20")
        throw bad(`asset namespace "${ns}" is not supported on eip155 (erc20, slip44)`);
      if (!EVM_ADDRESS.test(ref)) throw bad("erc20 reference must be 0x followed by 40 hex digits");
      return ref.toLowerCase();
    case "solana":
      // The official solana profile uses `token:` for fungible SPL mints (not `spl:`).
      if (ns !== "token")
        throw bad(`asset namespace "${ns}" is not supported on solana (token, slip44)`);
      if (!BASE58.test(ref) || ref.length < 32 || ref.length > 44)
        throw bad("token reference must be a 32-44 character base58 mint address");
      return ref;
    case "swift":
      if (ns !== "iso4217")
        throw bad(`asset namespace "${ns}" is not supported on swift (iso4217)`);
      if (!ISO4217.test(ref)) throw bad("iso4217 reference must be three capital letters");
      return ref;
  }
}

/** Parses a CAIP-19 asset type (no token id: Levyrail handles fungible assets only). */
export function parseAssetId(input: string): ParsedAssetId {
  const parts = input.split("/");
  if (parts.length === 3)
    throw new CaipError(input, "token ids (non-fungible assets) are not supported");
  if (parts.length !== 2)
    throw new CaipError(input, "not a CAIP-19 asset id (chain_id/namespace:reference)");
  const [chainPart = "", assetPart = ""] = parts;
  const chain = parseChainId(chainPart);
  const j = assetPart.indexOf(":");
  if (j < 0) throw new CaipError(input, "asset part must be namespace:reference");
  const ns = assetPart.slice(0, j);
  const ref = assetPart.slice(j + 1);
  if (!ASSET_NS.test(ns)) throw new CaipError(input, "asset namespace must be 3-8 of [-a-z0-9]");
  if (!CAIP_REF.test(ref)) throw new CaipError(input, "asset reference has invalid characters");
  return { chain, assetNamespace: ns, assetReference: canonicalAssetRef(input, chain, ns, ref) };
}

export const formatAssetId = (a: ParsedAssetId): AssetId =>
  `${formatChainId(a.chain)}/${a.assetNamespace}:${a.assetReference}` as AssetId;

const test =
  (parse: (s: string) => unknown) =>
  (s: string): boolean => {
    try {
      parse(s);
      return true;
    } catch (e) {
      if (e instanceof CaipError) return false;
      throw e;
    }
  };

export const isChainId = test(parseChainId);
export const isAccountId = test(parseAccountId);
export const isAssetId = test(parseAssetId);

export const canonicalChainId = (s: string): ChainId => formatChainId(parseChainId(s));
export const canonicalAccountId = (s: string): AccountId => formatAccountId(parseAccountId(s));
export const canonicalAssetId = (s: string): AssetId => formatAssetId(parseAssetId(s));

/** `swift:0/iso4217:EUR` for a fiat currency code. */
export const fiatAssetId = (currency: string): AssetId =>
  canonicalAssetId(`swift:0/iso4217:${currency}`);
