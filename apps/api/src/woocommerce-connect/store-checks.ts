// The checks of the WooCommerce connect flow that talk to the store (docs/connectors/woocommerce.md
// §5; ADR-011c §2 items 4 and 5): the store's name from what the person typed, the discovery of its
// REST API, the key check, and the D-w1 proof that a key cannot write. Nothing here knows a route, a
// session or the database: the routes (a later PR) call these with a host that came from the flow
// row and a key that came from the sealed pending secret, and never with anything from a request.
//
// Every call goes through `packages/bounded-http`, pinned to the store's host: no redirect, a size
// cap, a checked address, a verified certificate. The key travels only in an HTTP Basic header and
// appears in no result, no error and no log line. The three outbound reads and the one refused
// write of the proof are the whole list; `boundedDelete` is used here and nowhere else.
import { type BoundedGetOptions, boundedDelete, boundedGet } from "@levyrail/bounded-http";
import { isWooStore } from "@levyrail/connectors-verified";
import { lookup as dnsLookup } from "node:dns/promises";

/** The REST API is pinned to `wc/v3` under `/wp-json/` (spec §1). */
const API = "/wp-json/wc/v3";
/** The index lists every route of every plugin; one MiB is more than a store with many plugins needs. */
const INDEX_MAX_BYTES = 1024 * 1024;
/** The key check asks for one product id, and the probe's answer is one error object. */
const ANSWER_MAX_BYTES = 64 * 1024;
/** Each call is bounded to five seconds (spec §5, step 3). */
const TIMEOUT_MS = 5_000;
/**
 * Levyrail's own hosts (spec §5): a store never names one. The same form as the worker's read, which
 * checks it again before any lookup.
 */
const OWN = /(^|\.)levyrail\.com$|^levyrail[a-z0-9-]*\.onrender\.com$/;
/** The key's one form (spec §5): `ck_` and `cs_`, each with 40 hex, as the store made them. */
const CONSUMER_KEY = /^ck_[0-9a-f]{40}$/;
const CONSUMER_SECRET = /^cs_[0-9a-f]{40}$/;
/** WooCommerce's refusal of a key that is not allowed to do a thing, before it routes (spec §5). */
const AUTH_ERROR = "woocommerce_rest_authentication_error";

/** The errors of the connect routes that these checks decide (spec §5; not receipt codes). */
export type StoreCheckCode =
  "invalid_store" | "rest_unavailable" | "key_check_failed" | "key_can_write";

export type Checked<T> =
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly code: StoreCheckCode };

/** What a check may be configured with: the network settings of a bounded read, never the host. */
export interface StoreNetwork {
  /** ADR-001b/001c: exact hosts that may resolve to loopback or private, in development only. */
  readonly devPrivateHosts: ReadonlySet<string>;
  readonly lookup?: BoundedGetOptions["lookup"];
  readonly env?: BoundedGetOptions["env"];
  /** Development CA (tests, local stack); bounded-http refuses it outside development. */
  readonly ca?: string;
  readonly timeoutMs?: number;
  /** A port for the local test stores of the development stack; refused outside development. */
  readonly devPort?: number;
  /** The hosts of the deployment a store may not be (from configuration), besides Levyrail's own. */
  readonly ownHosts?: ReadonlySet<string>;
}

const fail = (code: StoreCheckCode): { ok: false; code: StoreCheckCode } => ({ ok: false, code });

/**
 * The store's host from what the person typed (spec §5, step 1): `https://shop.example.com/`, or the
 * bare name. Only the host is kept: a path, query or fragment is dropped, and the store is always
 * reached as `https://<host>`. Refused: another scheme, user info, a port other than the default
 * (`:443` names the same store), an IP literal (in any spelling the URL parser reads as one), a name
 * over 200 characters or with fewer than two labels, and Levyrail's own hosts. A non-ASCII name is
 * converted to punycode by the URL parser and judged in that form. The route shows the person the
 * host it kept. `extraOwnHosts` adds the hosts of the deployment, from configuration.
 */
export function parseStoreUrl(
  input: unknown,
  extraOwnHosts: ReadonlySet<string> = new Set(),
): Checked<{ readonly host: string }> {
  if (typeof input !== "string" || input.length === 0 || input.length > 2048)
    return fail("invalid_store");
  const raw = input.trim();
  // Any space or control character: a URL is one line, and the parser would strip some of them.
  for (const ch of raw) {
    const c = ch.charCodeAt(0);
    if (c <= 0x20 || c === 0x7f) return fail("invalid_store");
  }
  const link = raw.includes("://") ? raw : `https://${raw}`;
  if (!URL.canParse(link)) return fail("invalid_store");
  const url = new URL(link);
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "" || url.port !== "")
    return fail("invalid_store");
  const host = url.hostname.toLowerCase();
  // A non-ASCII name is converted by the URL parser; the store's form is the converted one, and it
  // must be one the adapters accept (`isWooStore`), so a name that does not fit never reaches a key.
  if (!isWooStore(host)) return fail("invalid_store");
  if (OWN.test(host) || extraOwnHosts.has(host)) return fail("invalid_store");
  return { ok: true, value: { host } };
}

/** A resolver that asks DNS once per check, so every call of one check goes to one checked address. */
function pinnedLookup(network: StoreNetwork): NonNullable<BoundedGetOptions["lookup"]> {
  const ask = network.lookup ?? ((h: string) => dnsLookup(h, { all: true }));
  let first: Promise<{ address: string; family: number }[]> | null = null;
  return (host) => {
    first ??= ask(host);
    return first;
  };
}

/** The options every call shares: the host is the only host, no redirect, a deadline, a size cap. */
function options(
  host: string,
  network: StoreNetwork,
  lookup: NonNullable<BoundedGetOptions["lookup"]>,
  maxBytes: number,
): BoundedGetOptions {
  return {
    timeoutMs: network.timeoutMs ?? TIMEOUT_MS,
    devPrivateHosts: network.devPrivateHosts,
    ...(network.env === undefined ? {} : { env: network.env }),
    ...(network.ca === undefined ? {} : { ca: network.ca }),
    lookup,
    allowedHosts: new Set([host]),
    maxRedirects: 0,
    maxBytes,
  };
}

const origin = (host: string, network: StoreNetwork): string => {
  if (network.devPort === undefined) return `https://${host}`;
  // A port is for the local test stores only: outside development the key would go to a service
  // that is not the store's HTTPS port (as bounded-http refuses a development CA).
  if ((network.env ?? process.env).LEVYRAIL_ENV !== "development")
    throw new Error("dev_port_outside_development");
  return `https://${host}:${String(network.devPort)}`;
};

/**
 * The host again, before any lookup or any key: the checks do not trust their caller (spec §5,
 * "every later read"). A host that is not a store's name, or is Levyrail's own, gets nothing.
 */
const storeHost = (host: unknown, network: StoreNetwork): host is string =>
  typeof host === "string" &&
  isWooStore(host) &&
  !OWN.test(host) &&
  network.ownHosts?.has(host) !== true;

const code = (body: Buffer | null | undefined): unknown => {
  if (body === null || body === undefined) return undefined;
  try {
    const v: unknown = JSON.parse(body.toString("utf8"));
    return typeof v === "object" && v !== null && !Array.isArray(v)
      ? (v as { code?: unknown }).code
      : undefined;
  } catch {
    return undefined;
  }
};

/**
 * Step 1: the store lists `wc/v3` among the namespaces of `GET /wp-json/`, with no key. A store
 * without pretty permalinks, without WooCommerce, behind a redirect, or whose answer is not a JSON
 * object with a `namespaces` list is `rest_unavailable`; nothing else is sent to it.
 */
export async function discoverRest(host: string, network: StoreNetwork): Promise<Checked<true>> {
  if (!storeHost(host, network)) return fail("invalid_store");
  const lookup = pinnedLookup(network);
  const r = await boundedGet(
    `${origin(host, network)}/wp-json/?_fields=namespaces`,
    options(host, network, lookup, INDEX_MAX_BYTES),
    "application/json",
  );
  if (r.kind !== "response" || r.status !== 200) return fail("rest_unavailable");
  try {
    const body: unknown = JSON.parse(r.body.toString("utf8"));
    const ns =
      typeof body === "object" && body !== null && !Array.isArray(body)
        ? (body as { namespaces?: unknown }).namespaces
        : undefined;
    return Array.isArray(ns) && ns.includes("wc/v3")
      ? { ok: true, value: true }
      : fail("rest_unavailable");
  } catch {
    return fail("rest_unavailable");
  }
}

/** A key of the form the store makes: the callback body is checked against this before sealing. */
export const isConsumerKey = (v: unknown): v is string =>
  typeof v === "string" && CONSUMER_KEY.test(v);
export const isConsumerSecret = (v: unknown): v is string =>
  typeof v === "string" && CONSUMER_SECRET.test(v);

/**
 * Step 3: a key that is accepted by the store and cannot write (D-w1, (b)). Two calls to the one
 * host, on the one address that was checked first:
 *
 * 1. `GET …/products?per_page=1&_fields=id` must answer `200` with a JSON list: the key
 *    authenticates (`key_check_failed` otherwise).
 * 2. `DELETE …/products/0`, which id `0` never is. A key that cannot write is refused by
 *    WooCommerce's authentication before it routes, with exactly `401` and the code
 *    `woocommerce_rest_authentication_error`; only that, after (1), is the proof. A `404`, a `400`
 *    or a `2xx` means the key can write (`key_can_write`); anything else (another status or code, a
 *    body that is not JSON, a timeout) is `key_check_failed`.
 *
 * The probe is sent once and never retried, and only after (1) answered `200`. The code is matched,
 * never the message (WooCommerce translates its messages). The result holds no part of the key.
 */
export async function verifyReadOnlyKey(
  host: string,
  key: { readonly consumerKey: string; readonly consumerSecret: string },
  network: StoreNetwork,
): Promise<Checked<true>> {
  if (!storeHost(host, network)) return fail("key_check_failed");
  if (!isConsumerKey(key.consumerKey) || !isConsumerSecret(key.consumerSecret))
    return fail("key_check_failed");
  const headers = {
    authorization: `Basic ${Buffer.from(`${key.consumerKey}:${key.consumerSecret}`).toString("base64")}`,
  };
  const lookup = pinnedLookup(network);
  const base = `${origin(host, network)}${API}`;

  const check = await boundedGet(
    `${base}/products?per_page=1&_fields=id`,
    {
      ...options(host, network, lookup, ANSWER_MAX_BYTES),
      headers,
    },
    "application/json",
  );
  if (check.kind !== "response" || check.status !== 200) return fail("key_check_failed");
  try {
    if (!Array.isArray(JSON.parse(check.body.toString("utf8")))) return fail("key_check_failed");
  } catch {
    return fail("key_check_failed");
  }

  const probe = await boundedDelete(`${base}/products/0`, {
    ...options(host, network, lookup, ANSWER_MAX_BYTES),
    headers,
  });
  if (probe.kind !== "response") return fail("key_check_failed");
  const { status } = probe;
  if (status === 401) {
    return code(probe.body) === AUTH_ERROR ? { ok: true, value: true } : fail("key_check_failed");
  }
  if (status === 400 || status === 404 || (status >= 200 && status < 300))
    return fail("key_can_write");
  return fail("key_check_failed");
}
