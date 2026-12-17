// Base's part of the on-chain check `chain_payment` (ADR-019 §2.3, §2.4, §2.7; ADR-019a §2, §3a,
// §5): one reading per configured source, through the `chain_read` port only, normalised into the
// `ChainReading` that `judge` in `shared.ts` compares and judges. This file never decides a result.
// Every JSON-RPC answer is untrusted: a quantity is parsed only as `bigint` from canonical hex,
// anything out of its form makes that source `unusable` (re-checked), never a verdict.
// The binding trusts the approved asset: only logs it emitted are read. So `approved.asset` must
// be the closed list's USDC for that network, taken from the list and never from a request; the
// wiring PR guarantees it, with a test (ADR-019a §7 step 2, C4 on #1445).
import type { ChainPaymentEvidence } from "@levyrail/contracts/api";
import {
  type ChainReadAnswer,
  type ChainReadPort,
  type ChainSource,
  checkedCall,
  isConfiguredSource,
} from "./port.js";
import {
  type Approved,
  CHAIN_READING_VERSION,
  type ChainFact,
  type ChainReading,
  type ChainTransfer,
  type SourceAnswer,
  transactionIdOf,
} from "./shared.js";

/** `keccak256("Transfer(address,address,uint256)")`. */
export const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
/** `keccak256("AuthorizationUsed(address,bytes32)")`, EIP-3009 as USDC (FiatToken v2) emits it. */
export const AUTHORIZATION_USED_TOPIC =
  "0x98de503528ee59b575ef0c0a2576a82497bfc029a5685b209e9ec333479b10a5";

/** A JSON-RPC quantity: `0x`, no leading zero, lower-case, at most 64 bits (as the port's). */
const QUANTITY = /^0x(0|[1-9a-f][0-9a-f]{0,15})$/;
const HASH = /^0x[0-9a-fA-F]{64}$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const DATA = /^0x(?:[0-9a-fA-F]{2})*$/;
/** A 32-byte word that holds an address: 12 zero bytes, then 20. */
const ADDRESS_WORD = /^0x0{24}([0-9a-f]{40})$/;
const WORD = /^0x[0-9a-f]{64}$/;
const MAX_LOG_INDEX = 2n ** 31n - 1n;
/** As `shared.ts`: a block time later than year 5138 means the unit is wrong. */
const MAX_BLOCK_SECONDS = 100_000_000_000n;

/** Thrown inside one source's read when its answer is out of form; ends as `unusable`. */
class Unusable extends Error {}
/** Thrown when the port gives no answer in time (or the transport failed). */
class Unreachable extends Error {}
const unusable = (): never => {
  throw new Unusable("unusable");
};

type Loose = Record<string, unknown>;
/** A JSON object (not an array), read by own fields only. */
const object = (x: unknown): Loose => {
  if (typeof x !== "object" || x === null || Array.isArray(x)) return unusable();
  return x as Loose;
};
const field = (o: Loose, k: string): unknown => (Object.hasOwn(o, k) ? o[k] : undefined);
const quantity = (x: unknown): bigint =>
  typeof x === "string" && QUANTITY.test(x) ? BigInt(x) : unusable();
const hash = (x: unknown): string =>
  typeof x === "string" && HASH.test(x) ? x.toLowerCase() : unusable();
const address = (x: unknown): string =>
  typeof x === "string" && ADDRESS.test(x) ? x.toLowerCase() : unusable();
const data = (x: unknown): string =>
  typeof x === "string" && DATA.test(x) ? x.toLowerCase() : unusable();

/** One log of a receipt, its fields checked and lower-cased. */
interface Log {
  readonly address: string;
  readonly topics: readonly string[];
  readonly data: string;
  readonly index: bigint;
}

const logOf = (x: unknown, tx: string, blockHash: string, blockNumber: bigint): Log => {
  const o = object(x);
  const topics = field(o, "topics");
  if (!Array.isArray(topics) || topics.length > 4) return unusable();
  // a log that names another transaction or block, was removed, or leaves any of the four out is
  // not of this receipt
  const own = (k: string, f: (v: unknown) => unknown, want: unknown) => {
    if (f(field(o, k)) !== want) unusable();
  };
  own("transactionHash", hash, tx);
  own("blockHash", hash, blockHash);
  own("blockNumber", quantity, blockNumber);
  own("removed", (v) => v, false);
  return {
    address: address(field(o, "address")),
    topics: topics.map(hash),
    data: data(field(o, "data")),
    index: quantity(field(o, "logIndex")),
  };
};

/** The address in a topic of the approved asset; a word that is not one is out of form. */
const addressWord = (topic: string): string => `0x${ADDRESS_WORD.exec(topic)?.[1] ?? unusable()}`;

/** What the receipt read gives: whether it succeeded, its block, and its transfers. */
interface ReceiptFacts {
  readonly succeeded: boolean;
  readonly blockNumber: bigint;
  readonly blockHash: string;
  readonly transfers: ChainTransfer[];
  readonly facts: ChainFact[];
}

/**
 * The receipt, normalised (ADR-019 §2.3; ADR-019a §3a.2, §3a.4). Only logs emitted by exactly the
 * approved asset are read; every other log is ignored, so an event forged by another contract
 * binds nothing. A `Transfer` is bound when the log at index − 1 is the asset's
 * `AuthorizationUsed` with the approved wallet as authorizer and this action's nonce. Listed: every
 * `Transfer` whose `from` or `to` is the wallet or `pay_to`, and every bound one.
 */
const receiptOf = (value: unknown, tx: string, a: Approved): ReceiptFacts => {
  const r = object(value);
  if (hash(field(r, "transactionHash")) !== tx) unusable();
  const blockHash = hash(field(r, "blockHash"));
  const blockNumber = quantity(field(r, "blockNumber"));
  const status = field(r, "status");
  // `status` (EIP-658) is `0x1` or `0x0`; anything else (a pre-Byzantium `root`) is out of form
  if (status !== "0x1" && status !== "0x0") return unusable();
  const rawLogs = field(r, "logs");
  if (!Array.isArray(rawLogs)) return unusable();
  const logs = rawLogs
    .map((l) => logOf(l, tx, blockHash, blockNumber))
    .sort((p, q) => (p.index < q.index ? -1 : p.index > q.index ? 1 : 0));
  if (logs.some((l, i) => i > 0 && logs[i - 1]?.index === l.index)) unusable();
  if (status === "0x0") {
    // a reverted transaction has no logs; a source that shows some is out of form
    if (logs.length > 0) unusable();
    return { succeeded: false, blockNumber, blockHash, transfers: [], facts: [] };
  }
  const asset = a.asset;
  const byIndex = new Map(logs.filter((l) => l.address === asset).map((l) => [l.index, l]));
  const binds = (l: Log | undefined): boolean =>
    l !== undefined &&
    l.topics[0] === AUTHORIZATION_USED_TOPIC &&
    addressWord(l.topics[1] ?? "") === a.wallet &&
    l.topics[2] === a.nonce;
  const transfers: ChainTransfer[] = [];
  let orphan = false;
  for (const l of byIndex.values()) {
    if (l.topics[0] === AUTHORIZATION_USED_TOPIC) {
      // the asset emits it with two indexed topics and no data
      if (l.topics.length !== 3 || l.data !== "0x") unusable();
      addressWord(l.topics[1] ?? "");
      const next = byIndex.get(l.index + 1n);
      if (binds(l) && next?.topics[0] !== TRANSFER_TOPIC) orphan = true;
      continue;
    }
    if (l.topics[0] !== TRANSFER_TOPIC) continue;
    if (l.topics.length !== 3 || !WORD.test(l.data)) unusable();
    const from = addressWord(l.topics[1] ?? "");
    const to = addressWord(l.topics[2] ?? "");
    const bound = binds(byIndex.get(l.index - 1n));
    const touches = [from, to].some((x) => x === a.wallet || x === a.pay_to);
    if (!bound && !touches) continue;
    if (l.index > MAX_LOG_INDEX) unusable();
    transfers.push({
      from,
      to,
      from_owner: from,
      to_owner: to,
      amount: BigInt(l.data).toString(10),
      bound,
      position: { family: "evm", log_index: Number(l.index) },
    });
  }
  // A binding authorization that no `Transfer` of the asset follows: USDC never emits one, so
  // the transaction cannot be judged (terminal), whatever else it holds.
  return {
    succeeded: true,
    blockNumber,
    blockHash,
    transfers,
    facts: orphan ? ["unsupported_transaction"] : [],
  };
};

/** One call through the port, after `checkedCall`; only an `ok` answer's value comes back. */
const ask = async (
  port: ChainReadPort,
  source: ChainSource,
  method: string,
  params: unknown[],
): Promise<unknown> => {
  const checked = checkedCall("evm", { method, params });
  if (checked === null) return unusable();
  let answer: ChainReadAnswer;
  try {
    answer = await port(source, checked);
  } catch {
    // the port promises an answer; a rejection is the transport's failure, read again later
    throw new Unreachable("unreachable");
  }
  if (answer.result === "ok") return answer.value;
  if (answer.code === "unreachable") throw new Unreachable("unreachable");
  // `refused` (a call not on the list, never sent) and `unusable` alike
  return unusable();
};

/** The block a number names, as this source has it: its number checked, its hash and time. */
const blockOf = (
  value: unknown,
  number: bigint | null,
): { number: bigint; hash: string; time: bigint } => {
  const b = object(value);
  const n = quantity(field(b, "number"));
  if (number !== null && n !== number) unusable();
  const time = quantity(field(b, "timestamp"));
  if (time <= 0n || time >= MAX_BLOCK_SECONDS) unusable();
  return { number: n, hash: hash(field(b, "hash")), time };
};

/**
 * One source's answer (ADR-019 §2.4, §2.7). In order: the chain id (another chain is `unusable`);
 * the receipt (`null` is `not_found`); the `finalized` block (no answer to the tag is `unusable`);
 * the block of the receipt's number, whose hash must be the receipt's. A receipt from a block that
 * is not canonical on this source makes this source `unusable` (re-checked): a reorg settles
 * within the re-check window (ADR-019a §3a.10, amending ADR-019 §2.4).
 */
const readSource = async (
  port: ChainReadPort,
  source: ChainSource,
  a: Approved,
  tx: string,
): Promise<SourceAnswer> => {
  const label = source.label;
  try {
    if (source.family !== "evm" || source.network !== a.network) return unusable();
    const chainId = quantity(await ask(port, source, "eth_chainId", []));
    if (`eip155:${chainId.toString(10)}` !== a.network) return unusable();
    const rawReceipt = await ask(port, source, "eth_getTransactionReceipt", [tx]);
    if (rawReceipt === null) return { label, kind: "not_found" };
    const receipt = receiptOf(rawReceipt, tx, a);
    const finalized = await ask(port, source, "eth_getBlockByNumber", ["finalized", false]);
    // the finalized block is read in full form (number, hash, time), though only its number is used
    const finalNumber = blockOf(finalized, null).number;
    const number = `0x${receipt.blockNumber.toString(16)}`;
    const rawBlock = await ask(port, source, "eth_getBlockByNumber", [number, false]);
    // a source that names a block it then does not have is out of form
    if (rawBlock === null) return unusable();
    const block = blockOf(rawBlock, receipt.blockNumber);
    if (block.hash !== receipt.blockHash) return unusable();
    const reading: ChainReading = {
      version: CHAIN_READING_VERSION,
      family: "evm",
      network: `eip155:${chainId.toString(10)}`,
      asset: a.asset,
      transaction: tx,
      payer_account: a.wallet,
      payee_account: a.pay_to,
      succeeded: receipt.succeeded,
      final: receipt.blockNumber <= finalNumber,
      block: {
        number: receipt.blockNumber.toString(10),
        hash: receipt.blockHash,
        time: Number(block.time),
      },
      // a reverted Base transaction has no logs, so nothing of it binds (ADR-019a §3a.5)
      failed_binds: false,
      transfers: receipt.transfers,
      facts: receipt.facts,
    };
    return { label, kind: "reading", reading };
  } catch (e) {
    if (e instanceof Unreachable) return { label, kind: "unreachable" };
    return { label, kind: "unusable" };
  }
};

/**
 * The answers of Base's sources for `judge` (`JudgeInput.answers`), one per source, in the order
 * given, the sources read in parallel. `approved` is the approved snapshot (the wallet, `pay_to`,
 * the asset and the nonce in their lower-case forms); `transaction` is the id as reported. Nothing
 * is read when the id is not a Base hash or the sources are not exactly two: `judge` ends those at
 * once (`not_found`, `no_sources`) whatever the answers say, so each is `unusable` without a call.
 * The caller does not call this while the network's switch is off (`network_disabled`).
 */
export const readBase = async (
  port: ChainReadPort,
  sources: readonly ChainSource[],
  approved: Approved,
  transaction: string,
): Promise<SourceAnswer[]> => {
  // a list with a source `loadChainSources` did not make, or an id that is not a string, is read
  // as nothing: every answer `unusable`, no call, never a throw
  const configured = sources.every((s) => isConfiguredSource(s));
  const tx =
    typeof transaction === "string" ? transactionIdOf(approved.network, transaction) : null;
  if (tx === null || !configured || !approved.network.startsWith("eip155:") || sources.length !== 2)
    return sources.map((s) => ({ label: configured ? s.label : "", kind: "unusable" }));
  return Promise.all(sources.map((s) => readSource(port, s, approved, tx)));
};

/**
 * Levyrail's Base Builder Code (ERC-8021), registered on base.dev for the project "Levyrail"
 * (ADR-019a §4). Public, not a secret. The worker's wiring will pass it to `readBuilderCodes`
 * from this constant, never from a request or a tenant. The `l` before the final `b` is a
 * lower-case L (the 7th character after `bc_`). The SDK holds the same value; a test compares them.
 */
export const LEVYRAIL_BUILDER_CODE = "bc_47ddarlb";

/** The Builder Code read of the evidence (spec §4.14a `builder_codes`). */
export type BuilderCodes = NonNullable<
  Extract<NonNullable<ChainPaymentEvidence["chain_specific"]>, { family: "evm" }>["builder_codes"]
>;

/** The ERC-8021 marker that ends an attributed calldata: `0x8021` eight times. */
const ERC8021_MARKER = "80218021802180218021802180218021";
const MAX_CBOR_DEPTH = 16;

/** A CBOR item, decoded only as far as the Schema 2 fields need. */
type CborItem =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "array"; readonly items: readonly CborItem[] }
  | { readonly kind: "map"; readonly entries: readonly (readonly [CborItem, CborItem])[] }
  | { readonly kind: "other" };

// `ignoreBOM`: a byte-order mark stays in the text, so "\uFEFFlevyrail" is not Levyrail's code
const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/**
 * One definite-length CBOR item (RFC 8949) at `pos`, and where it ends. An indefinite length, a
 * reserved value, a length past the end or a depth over the bound throws: a malformed suffix.
 */
const cborItem = (b: Uint8Array, pos: number, depth: number): [CborItem, number] => {
  if (depth > MAX_CBOR_DEPTH || pos >= b.length) throw new Error("cbor");
  const head = b[pos] as number;
  const major = head >> 5;
  const info = head & 31;
  let p = pos + 1;
  let arg: bigint;
  if (info < 24) arg = BigInt(info);
  else if (info <= 27) {
    const size = 1 << (info - 24);
    if (p + size > b.length) throw new Error("cbor");
    arg = 0n;
    for (let i = 0; i < size; i++) arg = (arg << 8n) | BigInt(b[p + i] as number);
    p += size;
  } else throw new Error("cbor");
  const length = (): number => {
    if (arg > BigInt(b.length - p)) throw new Error("cbor");
    return Number(arg);
  };
  switch (major) {
    case 0:
    case 1:
      return [{ kind: "other" }, p];
    case 2: {
      const n = length();
      return [{ kind: "other" }, p + n];
    }
    case 3: {
      const n = length();
      return [{ kind: "text", text: UTF8.decode(b.subarray(p, p + n)) }, p + n];
    }
    case 4: {
      const n = length();
      const items: CborItem[] = [];
      for (let i = 0; i < n; i++) {
        const [item, end] = cborItem(b, p, depth + 1);
        items.push(item);
        p = end;
      }
      return [{ kind: "array", items }, p];
    }
    case 5: {
      const n = length();
      const entries: [CborItem, CborItem][] = [];
      for (let i = 0; i < n; i++) {
        const [k, kEnd] = cborItem(b, p, depth + 1);
        const [v, vEnd] = cborItem(b, kEnd, depth + 1);
        entries.push([k, v]);
        p = vEnd;
      }
      return [{ kind: "map", entries }, p];
    }
    case 6: {
      // a tagged item is read past, never as what it wraps: a tagged text is not a code or a key
      const [, end] = cborItem(b, p, depth + 1);
      return [{ kind: "other" }, end];
    }
    default:
      // simple values and floats: their bytes were taken with the argument
      return [{ kind: "other" }, p];
  }
};

/**
 * The service codes of an ERC-8021 Schema 2 suffix at the very end of `input`: `null` without a
 * suffix, else the `s` codes (empty when absent). Throws on a malformed suffix, and on any schema
 * other than 2: the x402 `builder-code` extension builds Schema 2 (ADR-019a §4), and no other is
 * read here.
 */
const serviceCodesOf = (input: string): string[] | null => {
  const hex = input.slice(2);
  if (!hex.endsWith(ERC8021_MARKER)) return null;
  const bytes = Uint8Array.from(Buffer.from(hex, "hex"));
  const end = bytes.length - ERC8021_MARKER.length / 2;
  // schema id (1 byte) before the marker, the CBOR length (2 bytes) before it
  if (end < 3 || bytes[end - 1] !== 2) throw new Error("schema");
  const size = ((bytes[end - 3] as number) << 8) | (bytes[end - 2] as number);
  const start = end - 3 - size;
  if (start < 0) throw new Error("cbor");
  // the CBOR is read from its own bytes only: no item can reach into the length or the marker
  const payload = bytes.subarray(start, end - 3);
  const [top, stop] = cborItem(payload, 0, 0);
  if (stop !== payload.length || top.kind !== "map") throw new Error("cbor");
  const keys = new Set<string>();
  let codes: string[] = [];
  for (const [k, v] of top.entries) {
    if (k.kind !== "text" || keys.has(k.text)) throw new Error("cbor");
    keys.add(k.text);
    if ((k.text === "a" || k.text === "w") && v.kind !== "text") throw new Error("cbor");
    if (k.text === "s") {
      if (v.kind !== "array") throw new Error("cbor");
      codes = v.items.map((i) => {
        if (i.kind !== "text") throw new Error("cbor");
        return i.text;
      });
    }
  }
  return codes;
};

/**
 * Base Builder Codes, information only (ADR-019a §4(c)): one `eth_getTransactionByHash` on one
 * source, made after the payment check, never part of the result and never making a source
 * unusable. `present` says whether the outer input ends with an ERC-8021 suffix (an ERC-4337 or
 * ERC-6492 payment may hide it: `false`); `levyrail_in_s` whether `levyrailCode` is one of its
 * service codes `s`. Any failure, a missing transaction or a malformed suffix is `unavailable`;
 * so is a source `loadChainSources` did not make (its label then empty, as in `readBase`) or an
 * empty code, both with no call. Lenient where it claims nothing: `s` may hold more than the five
 * codes of ADR-019a §4, and neither the chain id nor inclusion is read: the input is one trusted
 * source's word, recorded as information, never checked against a second source or the result.
 * `levyrailCode` is Levyrail's own code: the wiring takes it from a package constant or the
 * server's configuration, never from a request or a tenant (ADR-019a §4), and tests that.
 */
export const readBuilderCodes = async (
  port: ChainReadPort,
  source: ChainSource,
  transaction: string,
  levyrailCode: string,
): Promise<BuilderCodes> => {
  const configured = isConfiguredSource(source);
  const unavailable: BuilderCodes = {
    source: configured ? source.label : "",
    read: "unavailable",
    present: null,
    levyrail_in_s: null,
  };
  if (!configured || typeof levyrailCode !== "string" || levyrailCode === "") return unavailable;
  try {
    if (typeof transaction !== "string" || source.family !== "evm") return unavailable;
    const tx = transactionIdOf(source.network, transaction);
    if (tx === null) return unavailable;
    const t = object(await ask(port, source, "eth_getTransactionByHash", [tx]));
    if (hash(field(t, "hash")) !== tx) return unavailable;
    const codes = serviceCodesOf(data(field(t, "input")));
    return {
      source: source.label,
      read: "ok",
      present: codes !== null,
      levyrail_in_s: codes !== null && codes.includes(levyrailCode),
    };
  } catch {
    return unavailable;
  }
};

/**
 * The evidence of `evidenceOf` with Base's Builder Code read added to its `chain_specific` part.
 * Evidence with no transfer (`chain_specific` `null`) or of Solana is returned unchanged. A read
 * whose source is not one of `evidence.sources` is held as no read (`null`): information only, it
 * must never make the evidence fail the contract and so block storing the payment result.
 */
export const withBuilderCodes = (
  evidence: ChainPaymentEvidence,
  codes: BuilderCodes,
): ChainPaymentEvidence => {
  if (evidence.chain_specific?.family !== "evm") return evidence;
  const known = evidence.sources.some((s) => s.label === codes.source);
  const builder_codes = known ? codes : null;
  return { ...evidence, chain_specific: { ...evidence.chain_specific, builder_codes } };
};
