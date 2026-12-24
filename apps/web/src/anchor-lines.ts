/**
 * The anchoring lines of a receipt (ADR-023 §4.1, §4.3 wording). `anchors[]` is outside the
 * signature and is the server's record: the page states the record in the ADR's words and makes no
 * claim of its own. Read here as `unknown` and checked against the shape of C3's contract
 * (`packages/contracts/src/api/receipt-anchor.ts`): an entry that does not fit gives no line at
 * all, never a guess.
 *
 * - `anchors` absent (the field is `planned` until production anchors on mainnet): no line.
 * - `anchors: []`: "Not anchored yet".
 * - otherwise one line per chain, in chain order: "Anchored on <chain> on <date>", "Anchoring on
 *   <chain>: in progress", or "Anchoring on <chain>: held for review".
 */

/** CAIP-2 id → name (ADR-023 §4.3): a test network is always named as one. */
export const CHAIN_NAMES: Readonly<Record<string, string>> = {
  "eip155:8453": "Base",
  "eip155:84532": "Base Sepolia (test network)",
  "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp": "Solana",
  "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1": "Solana devnet (test network)",
};

const STATUSES = ["anchored", "pending", "unknown"] as const;
export type Status = (typeof STATUSES)[number];

export interface ChainEntry {
  readonly chain: string;
  readonly status: Status;
  /** Set exactly when `anchored`. */
  readonly blockTime: string | null;
  /** The transaction, set exactly when `anchored`. */
  readonly tx: string | null;
}

export type AnchorLines =
  | { readonly kind: "none" }
  | { readonly kind: "not_yet" }
  | { readonly kind: "lines"; readonly lines: readonly string[] };

const isObject = (x: unknown): x is Record<string, unknown> =>
  typeof x === "object" && x !== null && !Array.isArray(x);

// As the contract (#1504): a Base transaction hash, a Solana signature, a block or slot number.
const EVM_TX = /^0x[0-9a-f]{64}$/;
const SOLANA_TX = /^[1-9A-HJ-NP-Za-km-z]{64,88}$/;
const BLOCK = /^(0|[1-9][0-9]{0,19})$/;

// ADR-018 §2: RFC 3339 in UTC with milliseconds.
const INSTANT = /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

const CHAIN_KEYS = ["chain", "status", "tx", "block", "block_time"];

export function readChain(x: unknown): ChainEntry | null {
  // Exactly the contract's keys (`AnchorChainEntry` is strict; C10 T12): one more is no entry.
  if (!isObject(x) || !Object.keys(x).every((k) => CHAIN_KEYS.includes(k))) return null;
  const { chain, status, tx, block, block_time: blockTime } = x;
  if (typeof chain !== "string" || !Object.hasOwn(CHAIN_NAMES, chain)) return null;
  if (typeof status !== "string" || !(STATUSES as readonly string[]).includes(status)) return null;
  const anchored = status === "anchored";
  // `tx`, `block` and `block_time` are set exactly when the chain is anchored (§4.1 table).
  const set = [tx, block, blockTime].map((v) => v !== null);
  if (!set.every((s) => s === anchored)) return null;
  if (anchored) {
    const txShape = chain.startsWith("eip155:") ? EVM_TX : SOLANA_TX;
    if (typeof tx !== "string" || !txShape.test(tx)) return null;
    if (typeof block !== "string" || !BLOCK.test(block)) return null;
    if (typeof blockTime !== "string" || !INSTANT.test(blockTime)) return null;
    if (Number.isNaN(Date.parse(blockTime))) return null;
  }
  return {
    chain,
    status: status as Status,
    blockTime: anchored ? (blockTime as string) : null,
    tx: anchored ? (tx as string) : null,
  };
}

/**
 * One line per chain over all entries (one entry per signature in a batch). A chain anchored for
 * any entry is shown anchored, with the earliest block time; otherwise held for review if any entry
 * is, else in progress.
 */
export function anchorLines(anchors: unknown): AnchorLines {
  if (anchors === undefined) return { kind: "none" };
  if (!Array.isArray(anchors)) return { kind: "none" };
  if (anchors.length === 0) return { kind: "not_yet" };
  const byChain = new Map<string, ChainEntry>();
  for (const a of anchors as unknown[]) {
    if (!isObject(a) || a["schema"] !== "levyrail.receipt_anchor.v1") return { kind: "none" };
    const chains = a["chains"];
    if (!Array.isArray(chains) || chains.length === 0) return { kind: "none" };
    const seen = new Set<string>();
    for (const raw of chains as unknown[]) {
      const c = readChain(raw);
      if (c === null || seen.has(c.chain)) return { kind: "none" };
      seen.add(c.chain);
      const had = byChain.get(c.chain);
      byChain.set(c.chain, had === undefined ? c : better(had, c));
    }
  }
  const entries = [...byChain.values()].sort((x, y) => (x.chain < y.chain ? -1 : 1));
  // A deployment anchors on test networks only or mainnets only (contract `oneKind`).
  const tests = entries.filter((e) => (CHAIN_NAMES[e.chain] ?? "").endsWith("(test network)"));
  if (tests.length !== 0 && tests.length !== entries.length) return { kind: "none" };
  return { kind: "lines", lines: entries.map(line) };
}

const RANK: Readonly<Record<Status, number>> = { anchored: 2, unknown: 1, pending: 0 };

function better(a: ChainEntry, b: ChainEntry): ChainEntry {
  if (RANK[a.status] !== RANK[b.status]) return RANK[a.status] > RANK[b.status] ? a : b;
  if (a.blockTime !== null && b.blockTime !== null)
    return Date.parse(b.blockTime) < Date.parse(a.blockTime) ? b : a;
  return a;
}

export function line(e: ChainEntry): string {
  const name = CHAIN_NAMES[e.chain] ?? e.chain;
  if (e.status === "anchored") {
    const date = INSTANT.exec(e.blockTime ?? "")?.[1] ?? "";
    return `Anchored on ${name} on ${date} (UTC)`;
  }
  return e.status === "pending"
    ? `Anchoring on ${name}: in progress`
    : `Anchoring on ${name}: held for review`;
}

/** A receipt's `anchors` field, whatever the receipt's type says (the field is `planned`). */
export const anchorsOf = (receipt: object): unknown => (receipt as { anchors?: unknown }).anchors;
const PERIOD = /^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$/;

/**
 * The UTC days whose roots hold this receipt's signatures (ADR-035 §6.2: "A receipt's page links
 * its period to `/anchors#<period>`"), oldest first, each once. Only when the anchoring lines are
 * shown at all: an entry that does not fit gives no line and no link.
 */
export function anchorPeriods(anchors: unknown): readonly string[] {
  if (anchorLines(anchors).kind !== "lines") return [];
  const periods = (anchors as Record<string, unknown>[]).map((a) => a["period"]);
  if (!periods.every((p): p is string => typeof p === "string" && PERIOD.test(p))) return [];
  return [...new Set(periods)].sort();
}
