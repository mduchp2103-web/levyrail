// The read port of the on-chain check, `chain_read` (ADR-019 §2.6 and §2.7, ADR-019a §3.2, §3a.3,
// §3a.8 and §4(c)). This package has no network code: it states what the worker's port may send,
// checks every call against that list before it leaves, and loads the sources from the worker's
// environment with each URL kept out of every log, error, job payload and evidence. The worker
// supplies the transport (POST, the configured origin only, no redirect, the `bounded-http` time
// and size limits) and parses quantities only as `bigint` from hex strings.
import type { ChainFamily } from "./shared.js";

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
  solana: ["getTransaction", "getGenesisHash"],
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
const SIGNATURE = /^[1-9A-HJ-NP-Za-km-z]{64,88}$/;
const SOLANA_ENCODINGS: readonly string[] = ["json", "jsonParsed"];

const isPlain = (x: unknown): x is Record<string, unknown> =>
  typeof x === "object" && x !== null && !Array.isArray(x);

/**
 * `true` when this call may be sent to an origin of this family: a listed method with exactly the
 * parameters the check uses (ADR-019 §2.7; ADR-019a §3.2 and §3a.3). Everything else is refused
 * before it leaves, so a bug in a chain file cannot widen what the port sends.
 */
export const callAllowed = (family: ChainFamily, call: ChainCall): boolean => {
  const { method, params } = call;
  if (!Array.isArray(params)) return false;
  if (family === "evm") {
    switch (method) {
      case "eth_chainId":
        return params.length === 0;
      case "eth_getTransactionReceipt":
      case "eth_getTransactionByHash":
        return params.length === 1 && typeof params[0] === "string" && HASH.test(params[0]);
      case "eth_getBlockByNumber": {
        // a block by number or the `finalized` tag, never with transaction bodies
        const [block, full] = params as [unknown, unknown];
        return (
          params.length === 2 &&
          (block === "finalized" || (typeof block === "string" && QUANTITY.test(block))) &&
          full === false
        );
      }
      default:
        return false;
    }
  }
  switch (method) {
    case "getGenesisHash":
      return params.length === 0;
    case "getTransaction": {
      // the two reads of §3a.3, finalized, versioned transactions up to version 0
      const [signature, config] = params as [unknown, unknown];
      return (
        params.length === 2 &&
        typeof signature === "string" &&
        SIGNATURE.test(signature) &&
        isPlain(config) &&
        Object.keys(config).length === 3 &&
        config.commitment === "finalized" &&
        typeof config.encoding === "string" &&
        SOLANA_ENCODINGS.includes(config.encoding) &&
        config.maxSupportedTransactionVersion === 0
      );
    }
    default:
      return false;
  }
};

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
  const sources: Record<string, ChainSource[]> = {};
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
      if (usable.some((u) => u.source.label === named)) {
        note("same_label");
        continue;
      }
      if (usable.some((u) => u.host === url.hostname)) {
        note("same_host");
        continue;
      }
      usable.push({
        source: { label: named, network, family, url: new SecretUrl(url.href) },
        host: url.hostname,
      });
    }
    sources[network] = usable.map((u) => u.source);
  }
  return { sources, notes };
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
    };

/**
 * The worker's port: one call to one configured source. It must refuse, without sending, a call
 * that `callAllowed` refuses for the source's family.
 */
export type ChainReadPort = (source: ChainSource, call: ChainCall) => Promise<ChainReadAnswer>;
