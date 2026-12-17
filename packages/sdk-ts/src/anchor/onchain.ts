// The on-line check of one anchor entry's record on one chain (ADR-023 §4.2 `checkAnchorOnChain`),
// on the reader's own terms: the RPC URL and the anchor address with its window come from the
// caller, never from the receipt. It reads only; it never sends a transaction. A source that does
// not answer usably gives `source_error`, never an exception; only options out of form throw.
import { isChainEntry, parseAnchorEntry, type AnchorEntry } from "./proof.js";

export type AnchorChainResult =
  | "anchored"
  | "not_found"
  | "not_final"
  | "wrong_sender"
  | "wrong_data"
  | "failed_tx"
  | "source_error";

export interface AnchorChainVerdict {
  readonly result: AnchorChainResult;
  /** For `anchored`: the block's time (ADR-018 §2 format) and its number or slot, as read. */
  readonly block_time?: string;
  readonly block?: string;
}

export interface AnchorChainOptions {
  /** The JSON-RPC endpoint of the chain the entry names, chosen by the reader. */
  readonly rpcUrl: string;
  /** The anchor address the reader trusts (Levyrail publishes them, ADR-023 §5.4). */
  readonly expectedAnchorAddress: string;
  /** That address's window: a record counts in a block at or after `from` and before `until`. */
  readonly from: string;
  readonly until?: string | null;
  /** A `fetch` to use in place of the global one. */
  readonly fetch?: typeof fetch;
  /** How long one call may take; 10 000 by default. */
  readonly timeoutMs?: number;
}

/** SPL Memo v2 (ADR-023 §5.1). */
export const MEMO_PROGRAM = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
const COMPUTE_BUDGET = "ComputeBudget111111111111111111111111111111";
const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const SOLANA_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const QUANTITY = /^0x(0|[1-9a-f][0-9a-f]*)$/;
const HASH = /^0x[0-9a-f]{64}$/;
const MAX_BODY = 4 * 1024 * 1024;
const MAX_TIME_MS = 253_402_300_799_999;

type Loose = Record<string, unknown>;
const obj = (x: unknown): Loose | null =>
  typeof x === "object" && x !== null && !Array.isArray(x) ? (x as Loose) : null;

/** A source that did not answer usably. */
class SourceError extends Error {}

/** The anchor record's fields as on chain: `YYYYMMDD`, the size and the root (ADR-023 §5.1). */
const recordOf = (a: AnchorEntry): { date: number; size: number; root: string } => ({
  date: Number(a.period.replace(/-/g, "")),
  size: a.tree_size,
  root: a.root,
});

/** The 44 bytes of a Base record, as `0x` and lower-case hex: "LRA1" ‖ date ‖ size ‖ root. */
export const evmAnchorData = (a: AnchorEntry): string => {
  const r = recordOf(a);
  const u32 = (n: number) => n.toString(16).padStart(8, "0");
  return `0x4c524131${u32(r.date)}${u32(r.size)}${r.root}`;
};

/** The memo of a Solana record: `LRA1:<YYYYMMDD>:<tree_size>:<root>`. */
export const solanaAnchorMemo = (a: AnchorEntry): string => {
  const r = recordOf(a);
  return `LRA1:${String(r.date)}:${String(r.size)}:${r.root}`;
};

const RFC3339 =
  /^([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.([0-9]+))?(?:Z|([+-])([0-9]{2}):([0-9]{2}))$/;
/** An RFC 3339 time from 1970 on, as milliseconds (a fraction is cut to milliseconds); the same
 * rule as the Python SDK, so `Date.parse`'s other forms are refused on purpose. */
const timeMs = (t: unknown): number => {
  const m = typeof t === "string" ? RFC3339.exec(t) : null;
  const n = (i: number) => Number(m?.[i] ?? "0");
  const [y, mo, d, h, mi, s, oh, om] = [n(1), n(2), n(3), n(4), n(5), n(6), n(9), n(10)];
  const day = new Date(Date.UTC(y, mo - 1, d));
  if (
    m === null ||
    y < 1970 ||
    day.getUTCFullYear() !== y ||
    day.getUTCMonth() !== mo - 1 ||
    day.getUTCDate() !== d ||
    h > 23 ||
    mi > 59 ||
    s > 59 ||
    oh > 23 ||
    om > 59
  )
    throw new TypeError("from and until are RFC 3339 times from 1970 on");
  const sign = m[8] === "-" ? -1 : 1;
  const frac = Number((m[7] ?? "").slice(0, 3).padEnd(3, "0"));
  return day.getTime() + ((h * 60 + mi) * 60 + s) * 1000 + frac - sign * (oh * 60 + om) * 60_000;
};

const rpc = (o: AnchorChainOptions, timeoutMs: number) => {
  const doFetch = o.fetch ?? fetch;
  let id = 0;
  return async (method: string, params: unknown[]): Promise<unknown> => {
    id += 1;
    const signal = AbortSignal.timeout(timeoutMs);
    let text: string;
    try {
      const res = await doFetch(o.rpcUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
        signal,
        redirect: "error",
      });
      if (res.status !== 200) throw new SourceError(`HTTP ${String(res.status)}`);
      const declared = res.headers.get("content-length");
      if (declared !== null && Number(declared) > MAX_BODY) throw new SourceError("too large");
      text = await res.text();
    } catch (e) {
      if (e instanceof SourceError) throw e;
      throw new SourceError("unreachable");
    }
    if (text.length > MAX_BODY) throw new SourceError("too large");
    let body: Loose | null;
    try {
      body = obj(JSON.parse(text));
    } catch {
      throw new SourceError("not JSON");
    }
    if (body === null || body["id"] !== id || body["jsonrpc"] !== "2.0")
      throw new SourceError("not an answer to this call");
    if (Object.hasOwn(body, "error")) {
      const code = obj(body["error"])?.["code"];
      throw new RpcError(typeof code === "number" ? code : null);
    }
    if (!Object.hasOwn(body, "result")) throw new SourceError("no result");
    return body["result"];
  };
};
class RpcError extends SourceError {
  constructor(readonly code: number | null) {
    super("JSON-RPC error");
  }
}

const quantity = (x: unknown): bigint => {
  if (typeof x !== "string" || !QUANTITY.test(x)) throw new SourceError("not a quantity");
  return BigInt(x);
};
const isoOf = (seconds: bigint | number): string => {
  const ms = Number(seconds) * 1000;
  // up to the end of year 9999, the form `toISOString` keeps without a sign
  if (!Number.isSafeInteger(ms) || ms < 0 || ms > MAX_TIME_MS) throw new SourceError("not a time");
  return new Date(ms).toISOString();
};

/** A string in lower case; anything else is null, never its `String()`. */
const lower = (x: unknown): string | null => (typeof x === "string" ? x.toLowerCase() : null);

type Read = (method: string, params: unknown[]) => Promise<unknown>;
type Window = { readonly from: number; readonly until: number | null; readonly address: string };

const inWindow = (w: Window, iso: string): boolean => {
  const t = Date.parse(iso);
  return t >= w.from && (w.until === null || t < w.until);
};

/** Base and Base Sepolia (ADR-023 §4.2, §5.1, §5.2). */
const checkEvm = async (
  read: Read,
  chain: string,
  tx: string,
  a: AnchorEntry,
  w: Window,
): Promise<AnchorChainVerdict> => {
  if (`eip155:${quantity(await read("eth_chainId", [])).toString(10)}` !== chain)
    throw new SourceError("another chain");
  const t = await read("eth_getTransactionByHash", [tx]);
  if (t === null) return { result: "not_found" };
  const o = obj(t);
  if (o === null || typeof o["hash"] !== "string" || o["hash"].toLowerCase() !== tx)
    throw new SourceError("another transaction");
  if (o["blockNumber"] === null || o["blockHash"] === null) return { result: "not_final" };
  const number = quantity(o["blockNumber"]);
  const blockHash = typeof o["blockHash"] === "string" ? o["blockHash"].toLowerCase() : "";
  if (!HASH.test(blockHash)) throw new SourceError("not a block hash");
  const receipt = obj(await read("eth_getTransactionReceipt", [tx]));
  if (receipt === null) return { result: "not_final" };
  if (lower(receipt["transactionHash"]) !== tx)
    throw new SourceError("a receipt of another transaction");
  if (lower(receipt["blockHash"]) !== blockHash) return { result: "not_final" };
  const finalized = obj(await read("eth_getBlockByNumber", ["finalized", false]));
  if (finalized === null) throw new SourceError("no finalized block");
  if (quantity(finalized["number"]) < number) return { result: "not_final" };
  const block = obj(await read("eth_getBlockByNumber", [`0x${number.toString(16)}`, false]));
  if (block === null) throw new SourceError("no block");
  // the block re-read by number must be the transaction's: otherwise it is not canonical here
  if (lower(block["hash"]) !== blockHash) return { result: "not_final" };
  const blockTime = isoOf(quantity(block["timestamp"]));

  const from = typeof o["from"] === "string" ? o["from"].toLowerCase() : "";
  if (from !== w.address.toLowerCase() || !inWindow(w, blockTime))
    return { result: "wrong_sender" };
  const to = typeof o["to"] === "string" ? o["to"].toLowerCase() : null;
  const input = typeof o["input"] === "string" ? o["input"].toLowerCase() : null;
  let value: bigint | null;
  try {
    value = quantity(o["value"]);
  } catch {
    value = null;
  }
  if (to !== from || value !== 0n || input !== evmAnchorData(a)) return { result: "wrong_data" };
  if (receipt["status"] !== "0x1") return { result: "failed_tx" };
  return { result: "anchored", block_time: blockTime, block: number.toString(10) };
};

/** Solana and Solana devnet (ADR-023 §4.2, §5.1, §5.2). */
const checkSolana = async (
  read: Read,
  chain: string,
  signature: string,
  a: AnchorEntry,
  w: Window,
): Promise<AnchorChainVerdict> => {
  const genesis = await read("getGenesisHash", []);
  if (typeof genesis !== "string" || `solana:${genesis.slice(0, 32)}` !== chain)
    throw new SourceError("another chain");
  let t: unknown;
  try {
    t = await read("getTransaction", [
      signature,
      { encoding: "jsonParsed", commitment: "finalized", maxSupportedTransactionVersion: 0 },
    ]);
  } catch (e) {
    // a transaction version above 0 is never an anchor record (ADR-023 §5.1)
    if (e instanceof RpcError && e.code === -32015) return { result: "wrong_data" };
    throw e;
  }
  if (t === null) {
    const statuses = obj(
      await read("getSignatureStatuses", [[signature], { searchTransactionHistory: true }]),
    );
    const value = statuses?.["value"];
    if (!Array.isArray(value) || value.length !== 1) throw new SourceError("no status");
    if (value[0] === null) return { result: "not_found" };
    const status = obj(value[0])?.["confirmationStatus"];
    if (status === "finalized") throw new SourceError("finalized but not returned");
    return { result: "not_final" };
  }
  const o = obj(t);
  const transaction = obj(o?.["transaction"]);
  const message = obj(transaction?.["message"]);
  const meta = obj(o?.["meta"]);
  const signatures = transaction?.["signatures"];
  if (o === null || message === null || meta === null || !Array.isArray(signatures))
    throw new SourceError("not a transaction");
  if (signatures[0] !== signature) throw new SourceError("another transaction");
  const slot = o["slot"];
  if (!Number.isSafeInteger(slot) || (slot as number) < 0) throw new SourceError("no slot");
  const time = await read("getBlockTime", [slot]);
  // until Solana gives the block a time, the record is not final for this check (ADR-023 §4.1)
  if (time === null) return { result: "not_final" };
  if (!Number.isSafeInteger(time)) throw new SourceError("not a time");
  const blockTime = isoOf(time as number);

  const keys = message["accountKeys"];
  if (!Array.isArray(keys) || keys.length === 0) throw new SourceError("no account keys");
  const payer = obj(keys[0]);
  if (payer === null || payer["signer"] !== true || payer["pubkey"] !== w.address)
    return { result: "wrong_sender" };
  if (!inWindow(w, blockTime)) return { result: "wrong_sender" };

  // the anchor key is the only signer, and the memo the only instruction but compute budget ones
  const signers = keys.filter((k) => obj(k)?.["signer"] === true);
  const instructions = message["instructions"];
  if (signers.length !== 1 || !Array.isArray(instructions)) return { result: "wrong_data" };
  const rest = instructions.filter((i) => obj(i)?.["programId"] !== COMPUTE_BUDGET);
  const memo = obj(rest[0]);
  if (
    rest.length !== 1 ||
    memo === null ||
    memo["programId"] !== MEMO_PROGRAM ||
    memo["parsed"] !== solanaAnchorMemo(a)
  )
    return { result: "wrong_data" };
  if (meta["err"] !== null) return { result: "failed_tx" };
  return { result: "anchored", block_time: blockTime, block: String(slot) };
};

/**
 * Reads one chain's record of an anchor entry (ADR-023 §4.2) from the reader's own RPC and checks,
 * in this order, that the transaction exists and is final; that it was sent by
 * `expectedAnchorAddress` in a block whose time is in that address's window; that its data is
 * exactly the record of §5.1 for this entry's `period`, `tree_size` and `root`; and that it
 * succeeded. A chain entry without a transaction (`pending`, `unknown`) is `not_found`; an entry
 * out of form is `wrong_data`. It never uses a URL from the receipt, and `chains[]` alone never
 * gives `anchored`.
 */
/** Plain http lets anyone on the path answer for the RPC, so only a loopback host may use it. */
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const rpcUrlAllowed = (value: unknown): boolean => {
  if (typeof value !== "string" || !URL.canParse(value)) return false;
  const url = new URL(value);
  if (url.hostname === "") return false;
  return url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK.has(url.hostname));
};

export const checkAnchorOnChain = async (
  anchor: unknown,
  chainEntry: unknown,
  options: AnchorChainOptions,
): Promise<AnchorChainVerdict> => {
  const window: Window = {
    from: timeMs(options.from),
    until: options.until === undefined || options.until === null ? null : timeMs(options.until),
    address: options.expectedAnchorAddress,
  };
  if (!rpcUrlAllowed(options.rpcUrl))
    throw new TypeError("rpcUrl is an https URL, or http for a loopback host");
  const timeoutMs = options.timeoutMs ?? 10_000;
  if (typeof timeoutMs !== "number" || !(timeoutMs > 0 && timeoutMs <= 86_400_000))
    throw new TypeError("timeoutMs is a number above 0, at most one day");
  const a = parseAnchorEntry(anchor);
  if (a === null || !isChainEntry(chainEntry)) return { result: "wrong_data" };
  const c = chainEntry as { chain: string; tx: string | null };
  const evm = c.chain.startsWith("eip155:");
  const address = options.expectedAnchorAddress;
  if (typeof address !== "string" || !(evm ? EVM_ADDRESS : SOLANA_ADDRESS).test(address))
    throw new TypeError("expectedAnchorAddress is an address of the entry's chain");
  if (c.tx === null) return { result: "not_found" };
  const read = rpc(options, timeoutMs);
  try {
    return evm
      ? await checkEvm(read, c.chain, c.tx, a, window)
      : await checkSolana(read, c.chain, c.tx, a, window);
  } catch (e) {
    if (e instanceof SourceError) return { result: "source_error" };
    throw e;
  }
};
