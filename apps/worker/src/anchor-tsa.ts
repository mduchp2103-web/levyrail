// The timestamp authority of this worker (ADR-035 §3.2), from its environment only. Never throws: a
// refused setting turns the timestamp off with a note, and no job is then enqueued. A note names the
// variable and the reason, never the URL or the credential.
//
// - `LEVYRAIL_TSA_URL`: the one HTTPS URL a `TimeStampReq` is posted to. Unset: `anchor_tsa_off`.
// - `LEVYRAIL_TSA_AUTH` (optional, a secret): the whole value of the `Authorization` header, e.g.
//   `Basic …` or `Bearer …`, sent to that URL only (never redirected), never logged or stored.
// - `LEVYRAIL_TSA_POLICY_OID` (optional): the `reqPolicy`, checked again in the answer (§3.3 5).
// - `LEVYRAIL_TSA_TRUST`: the authority's root or issuing CAs, PEM, at least one certificate (§3.3 8);
//   a block the check cannot read turns the timestamp off (`trust_unparsable`).
import { type BoundedGetOptions, boundedPostBytes } from "@levyrail/bounded-http";
import { buildTimestampRequest, trustAnchorsReadable } from "@levyrail/rfc3161";

/** §3.2: the whole request, lookup to last byte. The anchor lease must exceed it (§4). */
export const TSA_TIMEOUT_MS = 15_000;
/** §3.2: an answer larger than this is refused unread. */
export const TSA_MAX_BYTES = 64 * 1024;

/** What one request gave: never the URL, never the credential. */
export type TsaAnswer =
  /** A final answer of any HTTP status, read whole within the cap. */
  | { readonly kind: "answer"; readonly status: number; readonly body: Uint8Array }
  /** No answer: it may have been answered (and paid) all the same. */
  | {
      readonly kind: "unknown";
      readonly reason: "timeout" | "network";
      /** For `network`: bounded-http's closed error code, or `thrown`; logged, never stored. */
      readonly error?: string;
    }
  /** An answer that is not one: a redirect (not followed) or a body over the cap. */
  | { readonly kind: "refused"; readonly error: "redirect" | "too_large" };

/** Posts one DER `TimeStampReq` to the configured authority. Never rejects. */
export type TsaPort = (request: Uint8Array) => Promise<TsaAnswer>;

export interface TsaSetup {
  readonly port: TsaPort;
  readonly policyOid?: string;
  readonly trustAnchorsPem: string;
}

/** Transport settings for tests (a local authority); the entry point passes none. */
export type TsaPortOptions = Partial<
  Pick<BoundedGetOptions, "devPrivateHosts" | "timeoutMs" | "lookup" | "env" | "ca">
>;

const AUTH = /^[!-~](?:[ -~]*[!-~])?$/;
const CERTIFICATE = /-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\s]+?-----END CERTIFICATE-----/;

/** The HTTPS URL with its host, or null: no userinfo (a credential goes in `LEVYRAIL_TSA_AUTH`), no fragment. */
function tsaUrl(raw: string): { url: string; host: string } | null {
  if (!URL.canParse(raw)) return null;
  const u = new URL(raw);
  if (u.protocol !== "https:" || u.username !== "" || u.password !== "" || u.hash !== "")
    return null;
  return { url: u.href, host: u.hostname.toLowerCase().replace(/^\[|\]$/g, "") };
}

const validOid = (oid: string): boolean => {
  try {
    buildTimestampRequest({ root: new Uint8Array(32), nonce: new Uint8Array(8), policyOid: oid });
    return true;
  } catch {
    return false;
  }
};

/** The port that posts to `url` through bounded-http: one deadline, the cap, no redirect. */
export function tsaPort(
  url: string,
  host: string,
  auth: string | undefined,
  o: TsaPortOptions = {},
): TsaPort {
  // prettier-ignore
  const opts = {
    allowedHosts: new Set([host]),
    devPrivateHosts: o.devPrivateHosts ?? new Set<string>(),
    timeoutMs: o.timeoutMs ?? TSA_TIMEOUT_MS,
    maxBytes: TSA_MAX_BYTES,
    ...(auth === undefined ? {} : { headers: { authorization: auth } }),
    ...(o.lookup === undefined ? {} : { lookup: o.lookup }),
    ...(o.env === undefined ? {} : { env: o.env }),
    ...(o.ca === undefined ? {} : { ca: o.ca }),
  };
  return async (request) => {
    let read: Awaited<ReturnType<typeof boundedPostBytes>>;
    try {
      read = await boundedPostBytes(url, opts, request, "application/timestamp-query", "application/timestamp-reply"); // prettier-ignore
    } catch {
      // a set-up fault bounded-http throws (a development CA outside development)
      return { kind: "unknown", reason: "network", error: "thrown" };
    }
    if (read.kind === "response")
      return { kind: "answer", status: read.status, body: new Uint8Array(read.body) };
    if (read.error === "timeout") return { kind: "unknown", reason: "timeout" };
    if (read.error === "redirect_limit") return { kind: "refused", error: "redirect" };
    if (read.error === "too_large") return { kind: "refused", error: "too_large" };
    // a refused host or address is a configuration fault, not an outage: its code is logged
    return { kind: "unknown", reason: "network", error: read.error };
  };
}

/** The authority of `env`, or null with the note that says why (`anchor_tsa_off …`). */
export function tsaSetup(
  env: Readonly<Record<string, string | undefined>>,
  given: TsaPortOptions = {},
): { readonly tsa: TsaSetup | null; readonly notes: readonly string[] } {
  const off = (reason: string) => ({ tsa: null, notes: [`anchor_tsa_off reason=${reason}`] });
  const raw = env.LEVYRAIL_TSA_URL;
  if (raw === undefined || raw.trim() === "") return off("url_unset");
  const target = tsaUrl(raw.trim());
  if (target === null) return off("url_malformed");
  const auth = env.LEVYRAIL_TSA_AUTH;
  if (auth !== undefined && auth !== "" && !AUTH.test(auth)) return off("auth_malformed");
  const policy = env.LEVYRAIL_TSA_POLICY_OID;
  if (policy !== undefined && policy !== "" && !validOid(policy)) return off("policy_malformed");
  const trust = env.LEVYRAIL_TSA_TRUST ?? "";
  if (!CERTIFICATE.test(trust)) return off("trust_unset");
  // every anchor is parsed now, as the check will: one it cannot read would refuse every paid answer
  if (!trustAnchorsReadable(trust)) return off("trust_unparsable");
  const port = tsaPort(target.url, target.host, auth === "" ? undefined : auth, given);
  return {
    tsa: Object.freeze({
      port,
      trustAnchorsPem: trust,
      ...(policy === undefined || policy === "" ? {} : { policyOid: policy }),
    }),
    notes: ["anchor_tsa_on"],
  };
}
