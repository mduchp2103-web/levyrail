// The on-line check of one anchor entry's record on one chain (ADR-023 §4.2 `checkAnchorOnChain`),
// on the reader's own terms: the RPC URL and the anchor address with its window come from the
// caller, never from the receipt. It reads only; it never sends a transaction. A source that does
// not answer usably gives `source_error`, never an exception; only options out of form throw.
import { isChainEntry, parseAnchorEntry, type AnchorEntry } from "./proof.js";
import { anchorDataHolds } from "./erc8021.js";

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
// at most 256 bits, as every quantity of the EVM: a longer one is out of shape
const QUANTITY = /^0x(0|[1-9a-f][0-9a-f]{0,63})$/;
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
  // an entry from `parseAnchorEntry` always fits; a hand-made one with a size past 32 bits does not
  if (!(r.size >= 0 && r.size <= 0xffffffff)) throw new RangeError("tree_size is above 32 bits");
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
/** An RFC 3339 time from 1970 on, as milliseconds (a fraction is cut to milliseconds), or `null`;
 * the same rule as the Python SDK, so `Date.parse`'s other forms are refused on purpose. */
export const rfc3339Ms = (t: unknown): number | null => {
  const m = typeof t === "string" ? RFC3339.exec(t) : null;
  if (m === null) return null;
  const n = (i: number) => Number(m[i] ?? "0");
  const [y, mo, d, h, mi, s, oh, om] = [n(1), n(2), n(3), n(4), n(5), n(6), n(9), n(10)];
  const day = new Date(Date.UTC(y, mo - 1, d));
  if (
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
    return null;
  const sign = m[8] === "-" ? -1 : 1;
  const frac = Number((m[7] ?? "").slice(0, 3).padEnd(3, "0"));
  return day.getTime() + ((h * 60 + mi) * 60 + s) * 1000 + frac - sign * (oh * 60 + om) * 60_000;
};
const timeMs = (t: unknown): number => {
  const ms = rfc3339Ms(t);
  if (ms === null) throw new TypeError("from and until are RFC 3339 times from 1970 on");
  return ms;
};

/**
 * The body as UTF-8 text, read up to `MAX_BODY` bytes: counted as bytes while they arrive, so a
 * body without a length, or of many-byte characters, never grows past the cap in memory.
 */
const boundedText = async (res: Response): Promise<string> => {
  const parts: Uint8Array[] = [];
  let size = 0;
  const reader = res.body?.getReader();
  if (reader === undefined) {
    const all = new Uint8Array(await res.arrayBuffer());
    if (all.byteLength > MAX_BODY) throw new SourceError("too large");
    parts.push(all);
    size = all.byteLength;
  } else {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY) {
        await reader.cancel().catch(() => undefined);
        throw new SourceError("too large");
      }
      parts.push(value);
    }
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const p of parts) {
    bytes.set(p, at);
    at += p.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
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
      text = await boundedText(res);
    } catch (e) {
      if (e instanceof SourceError) throw e;
      throw new SourceError("unreachable");
    }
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
  const rawReceipt = await read("eth_getTransactionReceipt", [tx]);
  if (rawReceipt === null) return { result: "not_final" };
  const receipt = obj(rawReceipt);
  if (receipt === null) throw new SourceError("not a receipt");
  if (lower(receipt["transactionHash"]) !== tx)
    throw new SourceError("a receipt of another transaction");
  const receiptBlock = lower(receipt["blockHash"]);
  if (receiptBlock === null || !HASH.test(receiptBlock)) throw new SourceError("not a block hash");
  if (receiptBlock !== blockHash) return { result: "not_final" };
  if (quantity(receipt["blockNumber"]) !== number) throw new SourceError("another block number");
  const status = receipt["status"];
  if (status !== "0x0" && status !== "0x1") throw new SourceError("not a status");
  const finalized = obj(await read("eth_getBlockByNumber", ["finalized", false]));
  if (finalized === null) throw new SourceError("no finalized block");
  if (quantity(finalized["number"]) < number) return { result: "not_final" };
  const block = obj(await read("eth_getBlockByNumber", [`0x${number.toString(16)}`, false]));
  if (block === null) throw new SourceError("no block");
  // the block re-read by number must be the transaction's: otherwise it is not canonical here
  const reread = lower(block["hash"]);
  if (reread === null || !HASH.test(reread)) throw new SourceError("not a block hash");
  if (quantity(block["number"]) !== number) throw new SourceError("another block");
  if (reread !== blockHash) return { result: "not_final" };
  const blockTime = isoOf(quantity(block["timestamp"]));

  // an answer out of shape is the source's fault, never a fact about the anchor
  const from = lower(o["from"]);
  if (from === null || !EVM_ADDRESS.test(from)) throw new SourceError("not a sender");
  // null is a contract creation (wrong_data below); absent or not a string is out of shape
  const to = o["to"] === null ? null : lower(o["to"]);
  if (o["to"] !== null && (to === null || !EVM_ADDRESS.test(to)))
    throw new SourceError("not a recipient");
  const input = lower(o["input"]);
  if (input === null || !/^0x([0-9a-f]{2})*$/.test(input)) throw new SourceError("not data");
  const value = quantity(o["value"]);
  if (from !== w.address.toLowerCase() || !inWindow(w, blockTime))
    return { result: "wrong_sender" };
  // the record, alone or followed by exactly one ERC-8021 suffix (ADR-035 §5)
  if (to !== from || value !== 0n || !anchorDataHolds(input, evmAnchorData(a)))
    return { result: "wrong_data" };
  if (status !== "0x1") return { result: "failed_tx" };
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
    const entry = obj(value[0]);
    if (entry === null) throw new SourceError("not a status");
    const status = entry["confirmationStatus"];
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
  if (!Object.hasOwn(meta, "err")) throw new SourceError("no err");
  if (signatures[0] !== signature) throw new SourceError("another transaction");
  const slot = o["slot"];
  if (!Number.isSafeInteger(slot) || (slot as number) < 0) throw new SourceError("no slot");
  const time = await read("getBlockTime", [slot]);
  // until Solana gives the block a time, the record is not final for this check (ADR-023 §4.1)
  if (time === null) return { result: "not_final" };
  if (!Number.isSafeInteger(time)) throw new SourceError("not a time");
  const blockTime = isoOf(time as number);

  // `jsonParsed` keys are objects; plain strings mean the source ignored the encoding asked for
  const keys = message["accountKeys"];
  if (!Array.isArray(keys) || keys.length === 0) throw new SourceError("no account keys");
  const parsedKeys = keys.map(obj);
  if (
    parsedKeys.some(
      (k) => k === null || typeof k["pubkey"] !== "string" || typeof k["signer"] !== "boolean",
    )
  )
    throw new SourceError("account keys not parsed");
  const instructions = message["instructions"];
  if (!Array.isArray(instructions) || instructions.some((i) => obj(i) === null))
    throw new SourceError("not instructions");
  const version = o["version"];
  if (version !== "legacy" && version !== 0) throw new SourceError("not a transaction version");
  const payer = parsedKeys[0] as Loose;
  if (payer["signer"] !== true || payer["pubkey"] !== w.address) return { result: "wrong_sender" };
  if (!inWindow(w, blockTime)) return { result: "wrong_sender" };

  // the anchor key is the only signer, the memo the only instruction but compute budget ones, with
  // no account keys (§5.1), no lookup table and no inner instruction
  const signers = parsedKeys.filter((k) => k?.["signer"] === true);
  const lookups = message["addressTableLookups"];
  const inner = meta["innerInstructions"];
  if (
    signers.length !== 1 ||
    (Array.isArray(lookups) && lookups.length > 0) ||
    (Array.isArray(inner) && inner.length > 0)
  )
    return { result: "wrong_data" };
  const rest = (instructions as Loose[]).filter((i) => i["programId"] !== COMPUTE_BUDGET);
  const memo = rest[0];
  const accounts = memo?.["accounts"];
  if (
    rest.length !== 1 ||
    memo === undefined ||
    memo["programId"] !== MEMO_PROGRAM ||
    memo["parsed"] !== solanaAnchorMemo(a) ||
    (Array.isArray(accounts) && accounts.length > 0)
  )
    return { result: "wrong_data" };
  if (meta["err"] !== null) return { result: "failed_tx" };
  return { result: "anchored", block_time: blockTime, block: String(slot) };
};

/** Plain http lets anyone on the path answer for the RPC, so only a loopback host may use it. */
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const rpcUrlAllowed = (value: unknown): boolean => {
  if (typeof value !== "string" || !URL.canParse(value)) return false;
  const url = new URL(value);
  if (url.hostname === "") return false;
  return url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK.has(url.hostname));
};

/**
 * The checks `checkAnchorOnChain` makes of its options, made at once for one trusted address of
 * `chain` (a CAIP-2 id): a caller that checks several entries can refuse out-of-form options
 * before any read. Throws a `TypeError`, as `checkAnchorOnChain` would.
 */
export const checkAnchorChainOptions = (chain: string, options: AnchorChainOptions): void => {
  timeMs(options.from);
  if (options.until !== undefined && options.until !== null) timeMs(options.until);
  if (!rpcUrlAllowed(options.rpcUrl))
    throw new TypeError("rpcUrl is an https URL, or http for a loopback host");
  const timeoutMs = options.timeoutMs ?? 10_000;
  if (!Number.isInteger(timeoutMs) || !(timeoutMs > 0 && timeoutMs <= 86_400_000))
    throw new TypeError("timeoutMs is a whole number of milliseconds above 0, at most one day");
  if (options.fetch !== undefined && typeof options.fetch !== "function")
    throw new TypeError("fetch is a function");
  const address = options.expectedAnchorAddress;
  const evm = chain.startsWith("eip155:");
  if (typeof address !== "string" || !(evm ? EVM_ADDRESS : SOLANA_ADDRESS).test(address))
    throw new TypeError("expectedAnchorAddress is an address of the entry's chain");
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
  if (!Number.isInteger(timeoutMs) || !(timeoutMs > 0 && timeoutMs <= 86_400_000))
    throw new TypeError("timeoutMs is a whole number of milliseconds above 0, at most one day");
  if (options.fetch !== undefined && typeof options.fetch !== "function")
    throw new TypeError("fetch is a function");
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
