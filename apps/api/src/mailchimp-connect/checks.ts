// The one outbound check of the Mailchimp connect route (docs/connectors/mailchimp.md §5, D-m1 to
// D-m4; docs/api-spec-v1.md §6.6g): the data center from the key's suffix, and the account read that
// proves the key and gives the account id. Nothing here knows a route, a session or the database:
// the route calls `readAccount` with the secret it got from the request and nothing else.
//
// The host is built from the key's suffix and from nothing else, and only from `us` and one or two
// digits, so it is always `<dc>.api.mailchimp.com`: no part of a request ever names a host. The call
// goes through `packages/bounded-http`, pinned to that host: no redirect, a deadline, a size cap, a
// checked address, a verified certificate. The key travels only in an HTTP Basic header and appears
// in no result, no error and no log line. The single read is the whole list of calls.
import { type BoundedGetOptions, boundedGet } from "@levyrail/bounded-http";
import { lookup as dnsLookup } from "node:dns/promises";

/** Mailchimp's key: 32 lower-case hex characters, a hyphen, the data center (§6.6g). */
const KEY = /^[0-9a-f]{32}-(us[0-9]{1,2})$/;
/** `account_id` as migration 0138 stores it. */
const ACCOUNT_ID = /^[0-9a-z]{1,64}$/;
/** The answer is one small object. */
const ANSWER_MAX_BYTES = 64 * 1024;
const TIMEOUT_MS = 5_000;
/** Mailchimp ignores the user name; a fixed one makes the call identifiable and carries nothing. */
const USER = "levyrail";

/** The errors this check decides (spec §6.6g; both are in `PROBLEMS` already). */
export type MailchimpCheckCode = "credential_refused" | "provider_unavailable";

export type Checked<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly code: MailchimpCheckCode };

/** What the check may be configured with: network settings of a bounded read, never the host. */
export interface MailchimpNetwork {
  /** ADR-001b/001c: exact hosts that may resolve to loopback or private, in development only. */
  readonly devPrivateHosts: ReadonlySet<string>;
  readonly lookup?: BoundedGetOptions["lookup"];
  readonly env?: BoundedGetOptions["env"];
  /** Development CA (tests, local stack); bounded-http refuses it outside development. */
  readonly ca?: string;
  readonly timeoutMs?: number;
  /** A port for the local test server of the development stack; refused outside development. */
  readonly devPort?: number;
}

/** The host of a key, or null for anything that is not Mailchimp's form. Never throws. */
export function mailchimpHost(secret: unknown): string | null {
  if (typeof secret !== "string") return null;
  const dc = KEY.exec(secret)?.[1];
  return dc === undefined ? null : `${dc}.api.mailchimp.com`;
}

const refused = (): { ok: false; code: MailchimpCheckCode } => ({
  ok: false,
  code: "credential_refused",
});
const unavailable = (): { ok: false; code: MailchimpCheckCode } => ({
  ok: false,
  code: "provider_unavailable",
});

const origin = (host: string, network: MailchimpNetwork): string => {
  if (network.devPort === undefined) return `https://${host}`;
  // A port is for the local test server only: outside development the key would go to a service
  // that is not Mailchimp's HTTPS port (as bounded-http refuses a development CA).
  if ((network.env ?? process.env).LEVYRAIL_ENV !== "development")
    throw new Error("dev_port_outside_development");
  return `https://${host}:${String(network.devPort)}`;
};

/**
 * The one account read (§6.6g): `GET /3.0/?fields=account_id` on the key's own data center, with the
 * key as the password of Basic authentication. A key of another form makes no call and is refused.
 * - a 4xx other than 429 (key refused, path not found): `credential_refused`;
 * - a 2xx JSON object without a usable `account_id`: `credential_refused`;
 * - a timeout, a network error, a 429, a 5xx, a redirect (never followed), or an answer that is cut
 *   off, too large or not JSON: `provider_unavailable`.
 * A 2xx body that is valid JSON but not an object (an array, a string) is `provider_unavailable`: the
 * answer is not Mailchimp's. Nothing in the result holds the key or a part of it.
 */
export async function readAccount(
  secret: unknown,
  network: MailchimpNetwork,
): Promise<Checked<{ readonly accountId: string; readonly host: string }>> {
  const host = mailchimpHost(secret);
  if (host === null || typeof secret !== "string") return refused();
  const lookup = network.lookup ?? ((h: string) => dnsLookup(h, { all: true }));
  const r = await boundedGet(
    `${origin(host, network)}/3.0/?fields=account_id`,
    {
      timeoutMs: network.timeoutMs ?? TIMEOUT_MS,
      devPrivateHosts: network.devPrivateHosts,
      ...(network.env === undefined ? {} : { env: network.env }),
      ...(network.ca === undefined ? {} : { ca: network.ca }),
      lookup,
      allowedHosts: new Set([host]),
      maxRedirects: 0,
      maxBytes: ANSWER_MAX_BYTES,
      headers: {
        authorization: `Basic ${Buffer.from(`${USER}:${secret}`).toString("base64")}`,
      },
    },
    "application/json",
  );
  if (r.kind === "error") {
    if (r.error !== "http_error") return unavailable();
    const { status } = r;
    return status >= 400 && status < 500 && status !== 429 ? refused() : unavailable();
  }
  if (r.status < 200 || r.status > 299) return unavailable();
  let body: unknown;
  try {
    body = JSON.parse(r.body.toString("utf8"));
  } catch {
    return unavailable();
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) return unavailable();
  const id = (body as { account_id?: unknown }).account_id;
  return typeof id === "string" && ACCOUNT_ID.test(id)
    ? { ok: true, value: { accountId: id, host } }
    : refused();
}
