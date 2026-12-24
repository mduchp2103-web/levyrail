import type { ApiClient } from "./api.js";
import { ApiProblem } from "./api.js";
import { CHAIN_NAMES, type ChainEntry, line, readChain } from "./anchor-lines.js";

/**
 * The public roots (ADR-035 §6): one object per UTC day, read from `GET /public/anchors`, with no
 * credential. Read as `unknown` and checked by hand: an answer that does not fit is "could not be
 * read", never a guess. Nothing here is a tenant's: only what is already public on chain or in a
 * receipt (§6.1).
 */
export const ANCHORS_PATH = "/anchors";

/** `/anchors` calls a `planned` route (§6.1): mounted only under `VITE_PUBLIC_ANCHORS` (Root.tsx). */
export const rootsPageOn = (): boolean => import.meta.env.VITE_PUBLIC_ANCHORS === "1";

// As the contract (`PublicAnchorPeriod`, ADR-035 PR 1); a test holds the two readers equal.
const PERIOD = /^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$/;
const TSA = /^[\x20-\x7e]{1,256}$/;
const MIN_TREE = 16;
const MAX_TREE = 2 ** 20;
const MAX_DAYS = 100;
const DAY_KEYS = ["period", "tree_size", "root", "chains", "timestamp"];
const TIMESTAMP_KEYS = ["status", "gen_time", "tsa", "token_sha256"];
const ROOT = /^[0-9a-f]{64}$/;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

export type Timestamp =
  | { readonly status: "stamped"; readonly genTime: string; readonly tsa: string }
  | { readonly status: "pending" }
  | { readonly status: "failed" }
  /** No `timestamp` key: the authority is off for that day. */
  | { readonly status: "none" };

export interface AnchorDay {
  readonly period: string;
  readonly treeSize: number;
  readonly root: string;
  readonly chains: readonly ChainEntry[];
  readonly timestamp: Timestamp;
}

const isObject = (x: unknown): x is Record<string, unknown> =>
  typeof x === "object" && x !== null && !Array.isArray(x);
const isInstant = (x: unknown): x is string =>
  typeof x === "string" && INSTANT.test(x) && !Number.isNaN(Date.parse(x));
/** Only the named keys. */
const onlyKeys = (x: Record<string, unknown>, keys: readonly string[]): boolean =>
  Object.keys(x).every((k) => keys.includes(k));
/** A power of two from 16 to 2^20 (ADR-023 §2.2). */
const isTreeSize = (x: unknown): x is number =>
  Number.isSafeInteger(x) &&
  (x as number) >= MIN_TREE &&
  (x as number) <= MAX_TREE &&
  ((x as number) & ((x as number) - 1)) === 0;
/** A `YYYY-MM-DD` that names a date that exists. */
const isRealDate = (p: string): boolean => {
  const d = new Date(`${p}T00:00:00.000Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === p;
};
const isTestChain = (chain: string): boolean =>
  (CHAIN_NAMES[chain] ?? "").endsWith("(test network)");

function readTimestamp(day: Record<string, unknown>): Timestamp | null {
  if (!Object.hasOwn(day, "timestamp")) return { status: "none" };
  const t = day["timestamp"];
  if (!isObject(t)) return null;
  if (!onlyKeys(t, TIMESTAMP_KEYS) || TIMESTAMP_KEYS.some((k) => !Object.hasOwn(t, k))) return null;
  const { status, gen_time: genTime, tsa, token_sha256: sha } = t;
  if (status === "stamped") {
    if (!isInstant(genTime) || typeof tsa !== "string" || !TSA.test(tsa)) return null;
    if (typeof sha !== "string" || !ROOT.test(sha)) return null;
    return { status, genTime, tsa };
  }
  if (status === "pending" || status === "failed")
    return genTime === null && tsa === null && sha === null ? { status } : null;
  return null;
}

export function readDay(x: unknown): AnchorDay | null {
  if (!isObject(x) || !onlyKeys(x, DAY_KEYS)) return null;
  const { period, tree_size: treeSize, root, chains } = x;
  if (typeof period !== "string" || !PERIOD.test(period)) return null;
  if (!isRealDate(period)) return null;
  if (!isTreeSize(treeSize) || typeof root !== "string" || !ROOT.test(root)) return null;
  if (!Array.isArray(chains) || chains.length === 0) return null;
  const read = (chains as unknown[]).map(readChain);
  if (read.some((c) => c === null)) return null;
  const entries = read as ChainEntry[];
  // Sorted by chain, one entry each; test networks only or mainnets only (contract `oneKind`).
  if (!entries.every((c, i) => i === 0 || (entries[i - 1]?.chain ?? "") < c.chain)) return null;
  const tests = entries.filter((c) => isTestChain(c.chain)).length;
  if (tests !== 0 && tests !== entries.length) return null;
  const timestamp = readTimestamp(x);
  if (timestamp === null) return null;
  return { period, treeSize, root, chains: entries, timestamp };
}

const unreadable = () => new ApiProblem({ status: 200, code: "invalid_response" });

/** Newest first, as the route answers; a repeated or out-of-order day makes the page unreadable. */
export async function publicAnchors(client: ApiClient): Promise<readonly AnchorDay[]> {
  const answer = await client.request<unknown>("GET", "/public/anchors?limit=30");
  if (!isObject(answer) || !onlyKeys(answer, ["periods"])) throw unreadable();
  const list = answer["periods"];
  if (!Array.isArray(list) || list.length > MAX_DAYS) throw unreadable();
  const days = (list as unknown[]).map(readDay);
  if (days.some((d) => d === null)) throw unreadable();
  const read = days as AnchorDay[];
  for (let i = 1; i < read.length; i += 1)
    if ((read[i - 1]?.period ?? "") <= (read[i]?.period ?? "")) throw unreadable();
  return read;
}

/** ADR-035 §6.2's fixed words: no state is blank. */
export const chainWords = (c: ChainEntry): string => line(c);

export function timestampWords(t: Timestamp, at: (iso: string) => string): string {
  switch (t.status) {
    case "stamped":
      return `Dated by ${t.tsa} at ${at(t.genTime)}`;
    case "pending":
      return "Not dated yet";
    case "failed":
      return "Dating failed; held for review";
    case "none":
      return "No timestamp for this day";
  }
}

/** Basescan only, and only for an anchored Base or Base Sepolia transaction (§6.2). */
export function explorerUrl(c: ChainEntry): string | null {
  if (c.tx === null) return null;
  if (c.chain === "eip155:8453") return `https://basescan.org/tx/${c.tx}`;
  if (c.chain === "eip155:84532") return `https://sepolia.basescan.org/tx/${c.tx}`;
  return null;
}

export const chainName = (chain: string): string => CHAIN_NAMES[chain] ?? chain;
