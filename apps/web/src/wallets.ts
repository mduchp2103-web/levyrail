/**
 * x402 wallet limits (docs/api-spec-v1.md §4.14; ADR-009 §2.3, §2.7): two session routes. Paths and
 * shapes come from `generated/openapi.ts`. An amount here is in **atomic units** of a token (ADR-009
 * §2.2), its own value type: not money of a currency, so not `@levyrail/money`. It is a string on
 * the wire and a `bigint` or a digit string on the page, never a `number` (hard rule 1).
 */
import type { ApiClient } from "./api.js";
import type { components, paths } from "./generated/openapi.js";

type Schemas = components["schemas"];
export type WalletLimit = Schemas["WalletLimit"];
export type WalletLimitList = Schemas["WalletLimitList"];
export type WalletAsset = NonNullable<WalletLimitList["assets"]>[number];
export type SetWalletLimit = Schemas["SetWalletLimitRequest"];

export interface WalletsApi {
  listWalletLimits(): Promise<WalletLimitList>;
  /** The whole object for one wallet; a lost answer is not sent again by the page (hard rule 5). */
  setWalletLimit(body: SetWalletLimit): Promise<WalletLimit>;
}

/** A path template that must exist in the OpenAPI document. */
const route = <P extends keyof paths>(path: P): P => path;

export function createWalletsApi(client: ApiClient): WalletsApi {
  return {
    listWalletLimits: () => client.request("GET", route("/v1/wallets/limits")),
    setWalletLimit: (body) => client.request("PUT", route("/v1/wallets/limits"), body),
  };
}

/** An atomic amount as the API writes it: no sign, no leading zero, at most 78 digits. */
export const ATOMIC = /^(0|[1-9][0-9]{0,77})$/;
/** A wallet or recipient address as the API accepts it (it stores it lower-cased). */
export const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

/** The decimals of an asset on the closed list (ADR-009 §2.3): a whole number from 0 to 36. */
const isDecimals = (decimals: number) =>
  Number.isInteger(decimals) && decimals >= 0 && decimals <= 36;

/**
 * "1500000" with 6 decimals → "1.5": exact, never rounded. Null when not an atomic amount or the
 * decimals are not an asset's (never a wrong amount).
 */
export function atomicToDecimal(atomic: string, decimals: number): string | null {
  if (!isDecimals(decimals) || !ATOMIC.test(atomic)) return null;
  if (decimals === 0) return atomic;
  const padded = atomic.padStart(decimals + 1, "0");
  const whole = padded.slice(0, -decimals);
  const fraction = padded.slice(-decimals).replace(/0+$/, "");
  return fraction === "" ? whole : `${whole}.${fraction}`;
}

/**
 * "1.5" with 6 decimals → "1500000". Null when the text is not a plain non-negative decimal of ASCII
 * digits, has a non-zero digit past the asset's decimals, or is above what the API accepts. String
 * work only: no `BigInt` of an unbounded paste.
 */
export function decimalToAtomic(text: string, decimals: number): string | null {
  if (!isDecimals(decimals)) return null;
  const m = /^([0-9]+)(?:\.([0-9]+))?$/.exec(text.trim());
  if (m === null) return null;
  const whole = (m[1] ?? "").replace(/^0+/, "");
  const digits = m[2] ?? "";
  // Zeros past the precision change nothing; another digit there is refused. Cut by position: a
  // /0+$/ regex is quadratic on a long run of zeros.
  if (/[1-9]/.test(digits.slice(decimals)) || whole.length + decimals > 78) return null;
  const fraction = digits.slice(0, decimals);
  const atomic = `${whole}${fraction.padEnd(decimals, "0")}`.replace(/^0+/, "") || "0";
  return ATOMIC.test(atomic) ? atomic : null;
}

/** The asset of the closed list for this network and address; an asset is valid only on its own. */
export function findAsset(
  assets: readonly WalletAsset[] | undefined,
  network: string,
  asset: string,
): WalletAsset | undefined {
  const lower = asset.toLowerCase();
  return assets?.find((a) => a.network === network && a.asset === lower);
}
