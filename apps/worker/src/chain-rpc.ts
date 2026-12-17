// The worker's transport for the chain ports (ADR-019 §2.7, ADR-023 §5.3): one JSON-RPC call to
// one configured source, as a bounded POST (the source's own URL, never redirected; checked and
// pinned address, verified certificate, one deadline, a size cap, never a redirect, never retried here).
// The two ports differ only in their check: `chain_read` sends what `checkedCall` returns for the
// source's family, `anchor_send` what the anchor port's check returns for the anchor wallet. Each
// sends the call the check rebuilt, never the one it was given, and only to a source the loader
// made from the worker's environment. The URL is revealed only at the moment of sending and
// reaches no answer, log or error: an answer carries `ok` and the result, or a fixed code.
// The anchor port sends a transaction (`eth_sendRawTransaction`, `sendTransaction`) only to the one
// source it was built with, the network's `_1` (ADR-023 §5.3 item 2); its reads go to either.
// The body is parsed with `JSON.parse`: a JSON number above 2^53 is rounded, so a reader takes a
// numeric quantity (Solana's balances, fees, slots, heights) only when `Number.isSafeInteger`.
import { type BoundedGetOptions, boundedPostJson } from "@levyrail/bounded-http";
import {
  type ChainCall,
  type ChainReadAnswer,
  type ChainSource,
  checkedBaseSendCall,
  checkedCall,
  checkedSolanaSendCall,
  isConfiguredSource,
} from "@levyrail/connectors-verified/chain";

/** One call to one source; the answer never holds the URL. */
export type ChainRpcPort = (source: ChainSource, call: ChainCall) => Promise<ChainReadAnswer>;

/** The whole call, lookup to last byte (ADR-019 §2.7). */
export const CHAIN_RPC_TIMEOUT_MS = 10_000;
/** A Solana `getTransaction` is a few kB; anything near this is not an answer we read. */
export const CHAIN_RPC_MAX_BYTES = 1024 * 1024;
/** The largest magnitude of a JSON-RPC error code kept: the spec's codes fit in 32 bits. */
const MAX_RPC_CODE = 2 ** 31;

export type ChainRpcOptions = Partial<
  Pick<BoundedGetOptions, "devPrivateHosts" | "timeoutMs" | "maxBytes" | "lookup" | "env" | "ca">
>;

type Check = (source: ChainSource, call: ChainCall) => ChainCall | null;

const refused: ChainReadAnswer = Object.freeze({ result: "unavailable", code: "refused" });
const unreachable: ChainReadAnswer = Object.freeze({ result: "unavailable", code: "unreachable" });
const unusable = (rpcCode?: number): ChainReadAnswer =>
  Object.freeze(
    rpcCode === undefined
      ? { result: "unavailable", code: "unusable" }
      : { result: "unavailable", code: "unusable", rpc_code: rpcCode },
  );

const isRecord = (x: unknown): x is Record<string, unknown> =>
  typeof x === "object" && x !== null && !Array.isArray(x);

/** The JSON-RPC answer to request id 1: its result, or an error with its code only. */
export const readRpcBody = (body: Buffer): ChainReadAnswer => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.toString("utf8"));
  } catch {
    return unusable();
  }
  if (!isRecord(parsed) || parsed.jsonrpc !== "2.0" || parsed.id !== 1) return unusable();
  if (Object.hasOwn(parsed, "error")) {
    const code = isRecord(parsed.error) ? parsed.error.code : undefined;
    return typeof code === "number" && Number.isInteger(code) && Math.abs(code) <= MAX_RPC_CODE
      ? unusable(code)
      : unusable();
  }
  if (!Object.hasOwn(parsed, "result")) return unusable();
  return Object.freeze({ result: "ok", value: parsed.result });
};

const port =
  (check: Check, o: ChainRpcOptions): ChainRpcPort =>
  async (source, given) => {
    if (!isConfiguredSource(source)) return refused;
    let c: ChainCall | null;
    try {
      c = check(source, given);
    } catch {
      c = null;
    }
    if (c === null) return refused;
    let link: string;
    let host: string;
    let body: string;
    try {
      link = source.url.reveal();
      host = new URL(link).hostname.toLowerCase().replace(/^\[|\]$/g, "");
      body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: c.method, params: c.params });
    } catch {
      return refused;
    }
    try {
      const read = await boundedPostJson(
        link,
        {
          allowedHosts: new Set([host]),
          devPrivateHosts: o.devPrivateHosts ?? new Set<string>(),
          timeoutMs: o.timeoutMs ?? CHAIN_RPC_TIMEOUT_MS,
          maxBytes: o.maxBytes ?? CHAIN_RPC_MAX_BYTES,
          ...(o.lookup === undefined ? {} : { lookup: o.lookup }),
          ...(o.env === undefined ? {} : { env: o.env }),
          ...(o.ca === undefined ? {} : { ca: o.ca }),
        },
        body,
      );
      if (read.kind !== "response") return read.error === "too_large" ? unusable() : unreachable;
      // A JSON-RPC error may come with any status; anything else outside 2xx is not an answer.
      const answer = readRpcBody(read.body);
      if (read.status >= 200 && read.status <= 299) return answer;
      return answer.result === "unavailable" && answer.rpc_code !== undefined
        ? answer
        : unreachable;
    } catch {
      // never the error itself: a transport's message may echo the URL
      return unreachable;
    }
  };

/** The `chain_read` port (ADR-019 §2.7): reads only, per the source's family. */
export const chainReadPort = (o: ChainRpcOptions = {}): ChainRpcPort =>
  port((source, call) => checkedCall(source.family, call), o);

const SENDS: ReadonlySet<string> = new Set(["eth_sendRawTransaction", "sendTransaction"]);

/**
 * The `anchor_send` port (ADR-023 §5.3) of one anchor wallet: the reads and the one send the
 * anchor port allows for `anchorAddress`, on the source's own network. A transaction goes only to
 * `sendSource` (the network's `_1`); to any other source it is refused. The comparison is by
 * identity: pass the very object `loadChainSources` returned for `_1`, never a copy (a copy is not
 * a configured source either, so it is refused for reads as well).
 */
export const anchorSendPort = (
  anchorAddress: string,
  sendSource: ChainSource,
  o: ChainRpcOptions = {},
): ChainRpcPort =>
  port((source, call) => {
    const c =
      source.family === "evm"
        ? checkedBaseSendCall(source.network, anchorAddress, call)
        : checkedSolanaSendCall(anchorAddress, call);
    return c !== null && SENDS.has(c.method) && source !== sendSource ? null : c;
  }, o);
