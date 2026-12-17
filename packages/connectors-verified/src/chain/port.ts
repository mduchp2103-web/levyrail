// The read port of the on-chain check, `chain_read` (ADR-019 §2.6 and §2.7, ADR-019a §3.2, §3a.3,
// §3a.8 and §4(c); ADR-023 §5.3 adds the anchor check's three Solana reads). This package has no network code: it states what the worker's port may send,
// checks every call against that list before it leaves, and loads the sources from the worker's
// environment with each URL kept out of every log, error, job payload and evidence. The worker
// supplies the transport (POST, the configured origin only, no redirect, the `bounded-http` time
// and size limits) and parses quantities only as `bigint` from hex strings.
import { type ChainFamily, transactionIdOf } from "./shared.js";

export const CHAIN_READ_PORT = "chain_read";

/**
 * The methods each family's origin may be sent, and nothing else (ADR-019a §3a.8: one list per
 * family). Nothing that writes, signs, sends or simulates is ever on a list.
 */
export const CHAIN_METHODS = {
  evm: [
    "eth_chainId",
    "eth_getTransactionReceipt",
    "eth_getBlockByNumber",
    // Builder Code data, information only (ADR-019a §4(c))
    "eth_getTransactionByHash",
  ],
  // the anchor check (ADR-023 §5.3): a recorded signature's status, and the finalized bank's slot
  // and height that show a blockhash expired
  solana: [
    "getTransaction",
    "getGenesisHash",
    "getSignatureStatuses",
    "getBlockHeight",
    "getEpochInfo",
  ],
} as const satisfies Record<ChainFamily, readonly string[]>;

export type EvmMethod = (typeof CHAIN_METHODS.evm)[number];
export type SolanaMethod = (typeof CHAIN_METHODS.solana)[number];

/** One JSON-RPC call, as the chain file asks the port for it. */
export interface ChainCall {
  readonly method: string;
  readonly params: readonly unknown[];
}

const HASH = /^0x[0-9a-f]{64}$/;
const QUANTITY = /^0x(0|[1-9a-f][0-9a-f]{0,15})$/;
const SOLANA_ENCODINGS: readonly string[] = ["json", "jsonParsed"];

const call = (method: string, params: unknown[]): ChainCall =>
  Object.freeze({ method, params: Object.freeze(params) });

const NONE = Symbol("none");
/** The value of a plain object's one own key `key`, or `NONE` for any other shape. */
const onlyKey = (value: unknown, key: string): unknown => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return NONE;
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return NONE;
  const keys = Reflect.ownKeys(value);
  if (keys.length !== 1 || keys[0] !== key) return NONE;
  const d = Object.getOwnPropertyDescriptor(value, key);
  return d !== undefined && "value" in d ? (d.value as unknown) : NONE;
};

/**
 * The call this family's origin may be sent, rebuilt from the primitives that were checked, or
 * `null` (ADR-019 §2.7; ADR-019a §3.2, §3a.3, §3a.8): a listed method with exactly the parameters
 * the check uses. The port sends only the returned call, never the one it was given, so a getter,
 * an inherited key or a `toJSON` cannot make what is sent differ from what was checked, and a bug
 * in a chain file cannot widen what the port sends. An unknown family is refused (default deny).
 * A call whose reading throws (a revoked proxy, a throwing trap or getter) is refused as well.
 */
export const checkedCall = (family: ChainFamily, given: ChainCall): ChainCall | null => {
  try {
    return rebuilt(family, given);
  } catch {
    return null;
  }
};

const rebuilt = (family: ChainFamily, given: ChainCall): ChainCall | null => {
  // each field is read once; only those values are used below
  const method: unknown = given.method;
  const raw: unknown = given.params;
  if (!Array.isArray(raw) || Object.getPrototypeOf(raw) !== Array.prototype) return null;
  const params = Array.from(raw as unknown[]);
  const [first, second] = params;
  if (family === "evm") {
    switch (method) {
      case "eth_chainId":
        return params.length === 0 ? call(method, []) : null;
      case "eth_getTransactionReceipt":
      case "eth_getTransactionByHash":
        return params.length === 1 && typeof first === "string" && HASH.test(first)
          ? call(method, [first])
          : null;
      case "eth_getBlockByNumber":
        // a block by number or the `finalized` tag, never with transaction bodies
        return params.length === 2 &&
          typeof first === "string" &&
          (first === "finalized" || QUANTITY.test(first)) &&
          second === false
          ? call(method, [first, false])
          : null;
      default:
        return null;
    }
  }
  // the type says a family, but the value is checked: an unknown one is refused (default deny)
  if ((family as string) !== "solana") return null;
  switch (method) {
    case "getGenesisHash":
      return params.length === 0 ? call(method, []) : null;
    case "getSignatureStatuses": {
      // one signature, with the whole history: an old landed transaction is never read as missing
      if (params.length !== 2 || !Array.isArray(first)) return null;
      if (Object.getPrototypeOf(first) !== Array.prototype) return null;
      const signatures = Array.from(first as unknown[]);
      const [signature] = signatures;
      if (signatures.length !== 1 || typeof signature !== "string") return null;
      if (transactionIdOf("solana:", signature) === null) return null;
      return onlyKey(second, "searchTransactionHistory") === true
        ? call(method, [
            Object.freeze([signature]),
            Object.freeze({ searchTransactionHistory: true }),
          ])
        : null;
    }
    case "getBlockHeight":
    case "getEpochInfo":
      return params.length === 1 && onlyKey(first, "commitment") === "finalized"
        ? call(method, [Object.freeze({ commitment: "finalized" })])
        : null;
    case "getTransaction": {
      // the two reads of §3a.3: finalized, versioned transactions up to version 0
      if (params.length !== 2 || typeof first !== "string") return null;
      if (transactionIdOf("solana:", first) === null) return null;
      if (typeof second !== "object" || second === null || Array.isArray(second)) return null;
      const proto: unknown = Object.getPrototypeOf(second);
      if (proto !== Object.prototype && proto !== null) return null;
      const keys = Object.keys(second);
      const own = (k: string) => Object.hasOwn(second, k);
      if (
        keys.length !== 3 ||
        !["commitment", "encoding", "maxSupportedTransactionVersion"].every(own)
      )
        return null;
      const config = second as Record<string, unknown>;
      const commitment = config.commitment;
      const encoding = config.encoding;
      const version = config.maxSupportedTransactionVersion;
      return commitment === "finalized" &&
        typeof encoding === "string" &&
        SOLANA_ENCODINGS.includes(encoding) &&
        version === 0
        ? call(method, [
            first,
            Object.freeze({ commitment, encoding, maxSupportedTransactionVersion: 0 }),
          ])
        : null;
    }
    default:
      return null;
  }
};

/** `true` when `checkedCall` allows this call. */
export const callAllowed = (family: ChainFamily, given: ChainCall): boolean =>
  checkedCall(family, given) !== null;

/**
 * A source's URL, which may hold a key in its path (ADR-019 §2.6): it never prints. `String()`,
 * `JSON.stringify` and `util.inspect` all show `[redacted]`; only the worker's transport calls
 * `reveal()`, at the moment it sends.
 */
export class SecretUrl {
  readonly #url: string;
  constructor(url: string) {
    this.#url = url;
  }
  reveal(): string {
    return this.#url;
  }
  toString(): string {
    return "[redacted]";
  }
  toJSON(): string {
    return "[redacted]";
  }
  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return "[redacted]";
  }
}

/** One configured source: the operator's label, its network and its URL. */
export interface ChainSource {
  readonly label: string;
  /** CAIP-2. */
  readonly network: string;
  readonly family: ChainFamily;
  readonly url: SecretUrl;
}

/**
 * The worker's variables per network (ADR-019 §2.6): two each, optional. Solana's are read here
 * already; the networks list decides whether a Solana payment is ever approved (ADR-019a §3.1).
 */
export const CHAIN_SOURCE_VARIABLES = {
  "eip155:8453": ["LEVYRAIL_CHAIN_RPC_BASE_1", "LEVYRAIL_CHAIN_RPC_BASE_2"],
  "eip155:84532": ["LEVYRAIL_CHAIN_RPC_BASE_SEPOLIA_1", "LEVYRAIL_CHAIN_RPC_BASE_SEPOLIA_2"],
  "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp": [
    "LEVYRAIL_CHAIN_RPC_SOLANA_1",
    "LEVYRAIL_CHAIN_RPC_SOLANA_2",
  ],
  "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1": [
    "LEVYRAIL_CHAIN_RPC_SOLANA_DEVNET_1",
    "LEVYRAIL_CHAIN_RPC_SOLANA_DEVNET_2",
  ],
} as const;

/** Why a configured source is not used; a log line names the variable and the label only. */
export type SourceProblem = "malformed" | "not_https" | "same_label" | "same_host";

export interface SourceNote {
  readonly variable: string;
  /** The label when it could be read, else `null`; never the URL. */
  readonly label: string | null;
  readonly problem: SourceProblem;
}

export interface ChainSources {
  /** The usable sources of each network, in variable order (at most two). */
  readonly sources: Readonly<Record<string, readonly ChainSource[]>>;
  /** Each refused variable: safe to log as it is. */
  readonly notes: readonly SourceNote[];
}

/** The sources `loadChainSources` made; the port sends to no other (ADR-019 §2.7). */
const CONFIGURED = new WeakSet<ChainSource>();
/** `true` only for a source the loader made from the worker's environment. */
export const isConfiguredSource = (source: ChainSource): boolean => CONFIGURED.has(source);

const LABEL = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/**
 * The sources of every network from the worker's environment (ADR-019 §2.6): value
 * `<label>|<https URL>`. A bad value makes that source unusable; two sources of one network with
 * the same label or the same host are not independent, so the second is refused. Never throws, and
 * no URL reaches a note.
 */
export const loadChainSources = (
  env: Readonly<Record<string, string | undefined>>,
): ChainSources => {
  // no prototype: an unknown network reads `undefined`, never an inherited member
  const sources = Object.create(null) as Record<string, readonly ChainSource[]>;
  const notes: SourceNote[] = [];
  for (const [network, variables] of Object.entries(CHAIN_SOURCE_VARIABLES)) {
    const family: ChainFamily = network.startsWith("eip155:") ? "evm" : "solana";
    const usable: { source: ChainSource; host: string }[] = [];
    for (const variable of variables) {
      const value = env[variable];
      if (value === undefined || value === "") continue;
      const bar = value.indexOf("|");
      const label = bar > 0 ? value.slice(0, bar) : "";
      const named = LABEL.test(label) ? label : null;
      const note = (problem: SourceProblem) => notes.push({ variable, label: named, problem });
      if (named === null) {
        note("malformed");
        continue;
      }
      let url: URL;
      try {
        url = new URL(value.slice(bar + 1));
      } catch {
        note("malformed");
        continue;
      }
      if (url.protocol !== "https:") {
        note("not_https");
        continue;
      }
      // credentials or a fragment in the URL: a transport would echo them in its own errors
      if (url.username !== "" || url.password !== "" || url.hash !== "") {
        note("malformed");
        continue;
      }
      // one host however it is spelled: `URL` lower-cases it and maps IDN to punycode; a trailing
      // dot names the same host. Two hosts of one provider (or a name and its IP) cannot be told
      // apart here: the runbook names two different operators (ADR-019 §2.6).
      const host = url.hostname.endsWith(".") ? url.hostname.slice(0, -1) : url.hostname;
      if (usable.some((u) => u.source.label === named)) {
        note("same_label");
        continue;
      }
      if (usable.some((u) => u.host === host)) {
        note("same_host");
        continue;
      }
      const source: ChainSource = Object.freeze({
        label: named,
        network,
        family,
        url: new SecretUrl(url.href),
      });
      CONFIGURED.add(source);
      usable.push({ source, host });
    }
    sources[network] = Object.freeze(usable.map((u) => u.source));
  }
  return Object.freeze({ sources: Object.freeze(sources), notes: Object.freeze(notes) });
};

/** What the port answers: the JSON-RPC `result`, or why there is none (never the URL). */
export type ChainReadAnswer =
  | { readonly result: "ok"; readonly value: unknown }
  | {
      readonly result: "unavailable";
      /**
       * `refused`: the call is not on the list (a bug, never sent); `unreachable`: no answer in
       * time, a transport error or a redirect; `unusable`: an answer that is not a JSON-RPC result
       * (an error object, oversize, not JSON).
       */
      readonly code: "refused" | "unreachable" | "unusable";
      /**
       * With `unusable` only, when the answer was a JSON-RPC error object: its `code`, a number and
       * nothing else (never its message or data, which a source writes). Read it with `rpcCodeOf`.
       */
      readonly rpc_code?: number;
    };

/** The largest magnitude of a JSON-RPC error code read: the spec's codes fit in 32 bits. */
const MAX_RPC_CODE = 2 ** 31;

/**
 * The JSON-RPC error code of an `unusable` answer, or `null`: none, another kind of answer, or a
 * value that is not an integer within ±2^31 (a port that sends one is out of form, never trusted).
 * Solana's `getTransaction` answers -32015 for a version above `maxSupportedTransactionVersion`
 * (ADR-019a §3a, C4 7753774526); the reader decides what a code means, the port only carries it.
 */
export const rpcCodeOf = (answer: ChainReadAnswer): number | null => {
  if (answer.result !== "unavailable" || answer.code !== "unusable") return null;
  const c: unknown = answer.rpc_code;
  return typeof c === "number" && Number.isInteger(c) && Math.abs(c) <= MAX_RPC_CODE ? c : null;
};

/**
 * The worker's port: one call to one configured source. Before sending it refuses (`refused`) a
 * source for which `isConfiguredSource` is false, and sends only what `checkedCall` returns for the
 * source's family, never the call it was given.
 */
export type ChainReadPort = (source: ChainSource, call: ChainCall) => Promise<ChainReadAnswer>;
