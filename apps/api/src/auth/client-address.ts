// The address that the per-address limits count (ADR-005 §2.5 and §13). One function, three sources,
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

export type ClientAddressSource =
  | { readonly kind: "chain" }
  | { readonly kind: "header"; readonly header: "true-client-ip" | "cf-connecting-ip" }
  | { readonly kind: "forwarder"; readonly secretDigest: Buffer };

export const CHAIN_SOURCE: ClientAddressSource = { kind: "chain" };

export const FORWARDER_HEADER = "x-levyrail-forwarder";
export const FORWARDED_ADDRESS_HEADER = "x-levyrail-client-address";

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

export function countedClientAddress(input: ClientAddressInput): CountedAddress {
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
    return ip === null ? chain(false) : { ok: true, ip, mismatch: false };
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
 * `LEVYRAIL_CLIENT_ADDRESS_SOURCE` and `LEVYRAIL_WEB_FORWARD_SECRET`. Anything but the four names is
 * refused, so a typo is not read as `chain`. The secret is read only for `forwarder`: 32 bytes or more,
 * different from every key in `others`; the message names the variable, never the value.
 */
export function clientAddressSourceOf(
  env: Readonly<Record<string, string | undefined>>,
  others: readonly string[],
): ClientAddressSource {
  const name = env.LEVYRAIL_CLIENT_ADDRESS_SOURCE;
  if (name === undefined || name === "" || name === "chain") return CHAIN_SOURCE;
  if (name === "true-client-ip" || name === "cf-connecting-ip")
    return { kind: "header", header: name };
  if (name !== "forwarder")
    throw new RangeError(
      "LEVYRAIL_CLIENT_ADDRESS_SOURCE must be chain, true-client-ip, cf-connecting-ip or forwarder",
    );
  const secret = env.LEVYRAIL_WEB_FORWARD_SECRET;
  if (secret === undefined || Buffer.byteLength(secret, "utf8") < 32)
    throw new RangeError(
      "LEVYRAIL_WEB_FORWARD_SECRET must be set to at least 32 bytes with LEVYRAIL_CLIENT_ADDRESS_SOURCE=forwarder",
    );
  if (others.includes(secret))
    throw new RangeError("LEVYRAIL_WEB_FORWARD_SECRET must differ from the other secrets");
  return forwarderSource(secret);
}
