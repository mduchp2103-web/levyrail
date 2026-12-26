// The address that the per-address limits count (ADR-005 §2.5 and §13). One function, three sources and an
// MCP layer on top (a request with `X-Levyrail-Mcp-Secret` equal to `LEVYRAIL_MCP_FORWARD_SECRET` is counted
// at the address the MCP names, §13 item 6),
// chosen by `LEVYRAIL_CLIENT_ADDRESS_SOURCE`; the default, `chain`, is the count that has always been
// made (the entry `hops` from the right of `X-Forwarded-For`, or the socket with no hops), so nothing
// changes until a value is set. A source other than `chain` is for a front that sits before the API
// (the web app's rewrite) and so hides the visitor from the chain:
//
// - `true-client-ip` and `cf-connecting-ip` (§13 decision 2 (a)): the header that the front's own edge
//   sets, counted when it is present and an address; otherwise the chain. Only for an edge that
//   overwrites a caller's value on every path (§13: measured with a fake header through the web and on
//   the direct host), because on a path without that edge the caller chooses its own address.
// - `forwarder` (§13 decision 2 (b)): `X-Levyrail-Client-Address`, counted only when `X-Levyrail-Forwarder`
//   equals `LEVYRAIL_WEB_FORWARD_SECRET` (SHA-256 digests compared with `timingSafeEqual`, so a secret of
//   another length neither throws nor leaks its length). With no match both headers are ignored and the
//   chain is counted, as if they were not there; with a match and an address that `canonicalIp` does
//   not accept the answer is a refusal (the caller sends 503), never a fall-back to the chain.
//
// No value of a header or of the secret is ever returned or logged: `mismatch` is a flag only.
import { createHash, timingSafeEqual } from "node:crypto";
import { canonicalIp, clientIp } from "./identity.js";

/**
 * `mcpSecretDigest` (#844, ADR-005 §13 item 6): present when `LEVYRAIL_MCP_FORWARD_SECRET` is set. Whatever the
 * source, a request that carries the MCP's secret is counted at the address the MCP names.
 */
interface WithMcp {
  readonly mcpSecretDigest?: Buffer;
}
export type ClientAddressSource = WithMcp &
  (
    | { readonly kind: "chain" }
    | { readonly kind: "header"; readonly header: "true-client-ip" | "cf-connecting-ip" }
    | { readonly kind: "forwarder"; readonly secretDigest: Buffer }
  );

export const CHAIN_SOURCE: ClientAddressSource = { kind: "chain" };

export const FORWARDER_HEADER = "x-levyrail-forwarder";
export const FORWARDED_ADDRESS_HEADER = "x-levyrail-client-address";
export const MCP_SECRET_HEADER = "x-levyrail-mcp-secret";

export interface ClientAddressInput {
  readonly source: ClientAddressSource;
  readonly hops: number;
  /** The value of `X-Forwarded-For`, or undefined. */
  readonly forwardedFor: string | undefined;
  /** The socket's remote address, or undefined. */
  readonly socketAddress: string | undefined;
  /** A request header by its lower-case name. */
  readonly header: (name: string) => string | undefined;
}

export type CountedAddress =
  /** `ip` is null when the chain is shorter than configured: the caller refuses, as it always did. */
  | { readonly ok: true; readonly ip: string | null; readonly mismatch: boolean }
  /** The trusted front named an address that is none: the caller answers 503, never the chain. */
  | { readonly ok: false; readonly reason: "forwarded_address_invalid" };

const digest = (value: string): Buffer => createHash("sha256").update(value, "utf8").digest();

/** The forwarder's secret as the source holds it: only its digest is kept. */
export function forwarderSource(secret: string): ClientAddressSource {
  return { kind: "forwarder", secretDigest: digest(secret) };
}

/** The same source, and requests that carry the MCP's secret are counted at the address the MCP names. */
export function withMcpSecret(source: ClientAddressSource, secret: string): ClientAddressSource {
  return { ...source, mcpSecretDigest: digest(secret) };
}

export function countedClientAddress(input: ClientAddressInput): CountedAddress {
  const mcp = input.source.mcpSecretDigest;
  const presented = mcp === undefined ? undefined : input.header(MCP_SECRET_HEADER);
  if (mcp === undefined || presented === undefined) return countedBySource(input);
  if (!timingSafeEqual(digest(presented), mcp)) {
    // A wrong secret changes nothing: the source rule counts, and the flag says a front header was refused.
    const r = countedBySource(input);
    return r.ok ? { ...r, mismatch: true } : r;
  }
  // The MCP vouches for the address it names; one that is none is a refusal, never the chain.
  const named = input.header(FORWARDED_ADDRESS_HEADER)?.trim();
  const ip = named === undefined ? null : canonicalIp(named);
  return ip === null
    ? { ok: false, reason: "forwarded_address_invalid" }
    : { ok: true, ip, mismatch: false };
}

function countedBySource(input: ClientAddressInput): CountedAddress {
  const chain = (mismatch: boolean): CountedAddress => ({
    ok: true,
    ip: clientIp(input.forwardedFor, input.socketAddress, input.hops),
    mismatch,
  });
  const s = input.source;
  if (s.kind === "chain") return chain(false);
  if (s.kind === "header") {
    const value = input.header(s.header)?.trim();
    const ip = value === undefined ? null : canonicalIp(value);
    // Present but no address (a doubled header, a junk value): the chain counts, and the flag says so.
    return ip === null
      ? chain(value !== undefined && value !== "")
      : { ok: true, ip, mismatch: false };
  }
  const presented = input.header(FORWARDER_HEADER);
  if (presented === undefined) return chain(false);
  if (!timingSafeEqual(digest(presented), s.secretDigest)) return chain(true);
  const named = input.header(FORWARDED_ADDRESS_HEADER)?.trim();
  const ip = named === undefined ? null : canonicalIp(named);
  return ip === null
    ? { ok: false, reason: "forwarded_address_invalid" }
    : { ok: true, ip, mismatch: false };
}

/**
 * `LEVYRAIL_CLIENT_ADDRESS_SOURCE`, `LEVYRAIL_WEB_FORWARD_SECRET` and `LEVYRAIL_MCP_FORWARD_SECRET`. Unset or empty is `chain`; anything
 * else but the four names is refused, so a typo is not read as `chain`. The secret, whenever it is set,
 * is 32 or more visible ASCII characters and different from every key in `others`; `forwarder` needs it.
 * The message names the variable, never the value.
 */
export function clientAddressSourceOf(
  env: Readonly<Record<string, string | undefined>>,
  others: readonly string[],
): ClientAddressSource {
  const source = webSourceOf(env, others);
  const mcp = env.LEVYRAIL_MCP_FORWARD_SECRET;
  if (mcp === undefined || mcp === "") return source;
  // Same rules as the web's secret: it travels in a header, and it is a secret of its own.
  if (!/^[\x21-\x7e]{32,}$/.test(mcp))
    throw new RangeError(
      "LEVYRAIL_MCP_FORWARD_SECRET must be at least 32 visible ASCII characters",
    );
  if (others.includes(mcp))
    throw new RangeError("LEVYRAIL_MCP_FORWARD_SECRET must differ from the other secrets");
  return withMcpSecret(source, mcp);
}

function webSourceOf(
  env: Readonly<Record<string, string | undefined>>,
  others: readonly string[],
): ClientAddressSource {
  // The secret is checked whenever it is set, so a secret set without its source is not silent.
  const secret = env.LEVYRAIL_WEB_FORWARD_SECRET;
  const name = env.LEVYRAIL_CLIENT_ADDRESS_SOURCE;
  const isForwarder = name === "forwarder";
  if (secret !== undefined && secret !== "") {
    // It travels in a header: visible ASCII only, so a pasted space or line break, or a character that
    // the edge decodes differently, is refused here instead of never matching at run time.
    if (!/^[\x21-\x7e]{32,}$/.test(secret))
      throw new RangeError(
        "LEVYRAIL_WEB_FORWARD_SECRET must be at least 32 visible ASCII characters",
      );
    if (others.includes(secret) || secret === env.LEVYRAIL_MCP_FORWARD_SECRET)
      throw new RangeError("LEVYRAIL_WEB_FORWARD_SECRET must differ from the other secrets");
  }
  if (name === undefined || name === "" || name === "chain") return CHAIN_SOURCE;
  if (name === "true-client-ip" || name === "cf-connecting-ip")
    return { kind: "header", header: name };
  if (!isForwarder)
    throw new RangeError(
      "LEVYRAIL_CLIENT_ADDRESS_SOURCE must be chain, true-client-ip, cf-connecting-ip or forwarder",
    );
  if (secret === undefined || secret === "")
    throw new RangeError(
      "LEVYRAIL_WEB_FORWARD_SECRET must be set with LEVYRAIL_CLIENT_ADDRESS_SOURCE=forwarder",
    );
  return forwarderSource(secret);
}
