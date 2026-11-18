import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import {
  type AssetId,
  type ChainId,
  CaipError,
  canonicalAssetId,
  canonicalChainId,
  formatAssetId,
  parseAssetId,
  parseChainId,
} from "./caip.js";

export const ASSET_KINDS = ["fiat", "stablecoin", "native"] as const;
export type AssetKind = (typeof ASSET_KINDS)[number];

export interface AssetSource {
  readonly url: string;
  readonly accessed: string;
  readonly note?: string;
}

export interface RegistryAsset {
  readonly asset_id: AssetId;
  readonly kind: AssetKind;
  /** Display only; never a key. */
  readonly symbol: string;
  /** Decimal places of the smallest unit. Never guessed, never changed once published. */
  readonly decimals: number;
  readonly chain_id: ChainId;
  readonly testnet: boolean;
  /** Stablecoins only: ISO 4217 currency and the nominal ratio, as a decimal string. */
  readonly peg: { readonly currency: string; readonly ratio: string } | null;
  readonly issuer: string;
  readonly sources: readonly AssetSource[];
  readonly verified: boolean;
}

export interface Registry {
  readonly version: string;
  readonly assets: readonly RegistryAsset[];
}

export type AssetRecord = RegistryAsset & { readonly registry_version: string };

export class UnknownAssetError extends Error {
  constructor(readonly assetId: string) {
    super(`unknown asset ${JSON.stringify(assetId)} (not in the asset registry)`);
    this.name = "UnknownAssetError";
  }
}

export interface RegistryIssue {
  readonly path: string;
  readonly message: string;
}

const VERSION = /^\d{4}-\d{2}-\d{2}\.[1-9]\d*$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const DECIMAL = /^(0|[1-9]\d*)(\.\d+)?$/;
const ISO4217 = /^[A-Z]{3}$/;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Checks a parsed registry file: syntax and canonical form of every id, no duplicates,
 * decimals 0-36, stablecoins pegged, at least one source per asset. `assets:validate` and the
 * tests use this same function.
 */
export function checkRegistry(raw: unknown): { registry?: Registry; issues: RegistryIssue[] } {
  const issues: RegistryIssue[] = [];
  const issue = (path: string, message: string) => issues.push({ path, message });
  if (!isRecord(raw)) return { issues: [{ path: "(root)", message: "must be a mapping" }] };
  const version = raw["version"];
  if (typeof version !== "string" || !VERSION.test(version))
    issue("version", "must look like 2026-11-18.1");
  const list = raw["assets"];
  if (!Array.isArray(list) || list.length === 0) {
    issue("assets", "must be a non-empty list");
    return { issues };
  }
  const seen = new Set<string>();
  const assets: RegistryAsset[] = [];
  list.forEach((a: unknown, i) => {
    const at = (f: string) => `assets[${String(i)}].${f}`;
    if (!isRecord(a)) {
      issue(`assets[${String(i)}]`, "must be a mapping");
      return;
    }
    const before = issues.length;
    const id = a["asset_id"];
    let parsedId: ReturnType<typeof parseAssetId> | undefined;
    if (typeof id !== "string") issue(at("asset_id"), "required");
    else {
      try {
        parsedId = parseAssetId(id);
        if (formatAssetId(parsedId) !== id)
          issue(at("asset_id"), `must be written in canonical form ${formatAssetId(parsedId)}`);
        if (seen.has(id)) issue(at("asset_id"), "duplicate");
        seen.add(id);
      } catch (e) {
        if (!(e instanceof CaipError)) throw e;
        issue(at("asset_id"), e.reason);
      }
    }
    const kind = a["kind"];
    if (typeof kind !== "string" || !(ASSET_KINDS as readonly string[]).includes(kind))
      issue(at("kind"), `must be one of ${ASSET_KINDS.join(", ")}`);
    if (typeof a["symbol"] !== "string" || a["symbol"] === "") issue(at("symbol"), "required");
    const decimals = a["decimals"];
    if (
      typeof decimals !== "number" ||
      !Number.isInteger(decimals) ||
      decimals < 0 ||
      decimals > 36
    )
      issue(at("decimals"), "must be an integer from 0 to 36");
    const chain = a["chain_id"];
    if (typeof chain !== "string") issue(at("chain_id"), "required");
    else {
      try {
        parseChainId(chain);
        if (parsedId !== undefined && canonicalChainId(chain) !== chain)
          issue(at("chain_id"), "must be in canonical form");
        if (parsedId !== undefined && typeof id === "string" && chain !== id.split("/")[0])
          issue(at("chain_id"), "must be the chain of asset_id");
      } catch (e) {
        if (!(e instanceof CaipError)) throw e;
        issue(at("chain_id"), e.reason);
      }
    }
    if (typeof a["testnet"] !== "boolean") issue(at("testnet"), "must be true or false");
    if (parsedId !== undefined) {
      const fiat = parsedId.chain.namespace === "swift";
      if (fiat !== (kind === "fiat")) issue(at("kind"), "fiat if and only if the asset is iso4217");
      if (kind === "native" && parsedId.assetNamespace !== "slip44")
        issue(at("kind"), "a native asset uses slip44");
    }
    const peg = a["peg"];
    if (kind === "stablecoin") {
      if (
        !isRecord(peg) ||
        typeof peg["currency"] !== "string" ||
        !ISO4217.test(peg["currency"]) ||
        typeof peg["ratio"] !== "string" ||
        !DECIMAL.test(peg["ratio"])
      )
        issue(at("peg"), 'a stablecoin needs peg {currency: ISO 4217, ratio: "1"}');
    } else if (peg !== null && peg !== undefined) issue(at("peg"), "only stablecoins have a peg");
    if (typeof a["issuer"] !== "string" || a["issuer"] === "") issue(at("issuer"), "required");
    const sources = a["sources"];
    if (!Array.isArray(sources) || sources.length === 0)
      issue(at("sources"), "at least one source");
    else
      sources.forEach((s: unknown, j) => {
        if (
          !isRecord(s) ||
          typeof s["url"] !== "string" ||
          !s["url"].startsWith("https://") ||
          typeof s["accessed"] !== "string" ||
          !DAY.test(s["accessed"])
        )
          issue(`${at("sources")}[${String(j)}]`, "needs an https url and accessed: YYYY-MM-DD");
      });
    if (typeof a["verified"] !== "boolean") issue(at("verified"), "must be true or false");
    if (issues.length === before) {
      assets.push({
        ...(a as unknown as RegistryAsset),
        peg: (peg ?? null) as RegistryAsset["peg"],
      });
    }
  });
  if (issues.length > 0 || typeof version !== "string") return { issues };
  return { registry: { version, assets }, issues };
}

export const REGISTRY_FILE = fileURLToPath(new URL("../registry/assets.yaml", import.meta.url));

export function loadRegistry(file = REGISTRY_FILE): Registry {
  const { registry, issues } = checkRegistry(parse(readFileSync(file, "utf8")));
  if (registry === undefined) {
    throw new Error(
      `invalid asset registry ${file}:\n${issues.map((i) => `  ${i.path}: ${i.message}`).join("\n")}`,
    );
  }
  return registry;
}

/** Lookups over one registry version. */
export class AssetRegistry {
  private readonly byId: ReadonlyMap<string, RegistryAsset>;
  constructor(readonly registry: Registry) {
    this.byId = new Map(registry.assets.map((a) => [a.asset_id, a]));
  }

  get version(): string {
    return this.registry.version;
  }

  /** The asset with its registry version. Unknown or malformed ids throw UnknownAssetError. */
  getAsset(assetId: string): AssetRecord {
    let key: string;
    try {
      key = canonicalAssetId(assetId);
    } catch (e) {
      if (e instanceof CaipError) throw new UnknownAssetError(assetId);
      throw e;
    }
    const a = this.byId.get(key);
    if (a === undefined) throw new UnknownAssetError(assetId);
    return { ...a, registry_version: this.registry.version };
  }

  /** For connectors: the token at `address` on `chainId` (EVM addresses in any case). */
  findByChainAndAddress(chainId: string, address: string): AssetRecord | undefined {
    let chain: ReturnType<typeof parseChainId>;
    try {
      chain = parseChainId(chainId);
    } catch (e) {
      if (e instanceof CaipError) return undefined;
      throw e;
    }
    const ns =
      chain.namespace === "eip155" ? "erc20" : chain.namespace === "solana" ? "token" : undefined;
    if (ns === undefined) return undefined;
    try {
      return this.getAsset(`${chainId}/${ns}:${address}`);
    } catch (e) {
      if (e instanceof UnknownAssetError) return undefined;
      throw e;
    }
  }
}

let defaultRegistry: AssetRegistry | undefined;

/** The registry shipped in packages/assets/registry/assets.yaml. */
export function assetRegistry(): AssetRegistry {
  defaultRegistry ??= new AssetRegistry(loadRegistry());
  return defaultRegistry;
}

export const getAsset = (assetId: string): AssetRecord => assetRegistry().getAsset(assetId);

export const findByChainAndAddress = (chainId: string, address: string): AssetRecord | undefined =>
  assetRegistry().findByChainAndAddress(chainId, address);
