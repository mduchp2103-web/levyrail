import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { type BoundedGetOptions, type FetchFailure, boundedGet } from "./bounded.js";
import { resolverLookup } from "./resolver-lookup.js";

/** Who reads: a site can tell this reader from others, and refuse it. */
export const PAGE_READER = "LevyrailBot/0.1 (+https://levyrail.com/bot)";
export const MAX_ADDRESS_LENGTH = 2048;

export type AddressRefusal =
  | "address_invalid"
  | "address_not_https"
  | "address_has_user"
  | "address_has_query"
  | "address_has_fragment"
  | "address_port"
  | "address_not_a_public_name"
  | "address_host_refused";

/** Ends of names that never belong to a public site (RFC 6761, 6762, 7686, 8375, and in use inside networks). */
const NOT_PUBLIC =
  /\.(?:localhost|local|internal|intranet|private|corp|home|lan|localdomain|arpa|onion|test|invalid|example)$/;

export interface AddressRules {
  /** Hosts whose owner asked not to be read; each stands for every name under it too. */
  readonly refusedHosts: ReadonlySet<string>;
  /** In development only: hosts for which a local name and any port are taken (ADR-001b). */
  readonly localHosts?: ReadonlySet<string>;
}

/**
 * Whether a stranger's text is the address of a public page this product reads: https, the usual
 * port, a public name, and nothing that often carries a secret (a user name, a query, a fragment).
 * Looks nothing up. The text is judged as written, before the URL parser repairs it.
 */
export function publicPageAddress(
  text: string,
  rules: AddressRules,
): { readonly url: URL; readonly host: string } | { readonly refused: AddressRefusal } {
  const refused = (code: AddressRefusal) => ({ refused: code });
  // White space, control characters and `\` are what a URL parser drops or reads as something else.
  // eslint-disable-next-line no-control-regex
  if (text === "" || text.length > MAX_ADDRESS_LENGTH || /[\u0000-\u0020\u007f\\]/.test(text))
    return refused("address_invalid");
  if (!/^https:\/\//i.test(text)) return refused("address_not_https");
  const authority = /^[^/?#]*/.exec(text.slice("https://".length))?.[0] ?? "";
  if (authority === "" || !URL.canParse(text)) return refused("address_invalid");
  const url = new URL(text);
  if (authority.includes("@")) return refused("address_has_user");
  if (text.includes("#")) return refused("address_has_fragment");
  if (text.includes("?")) return refused("address_has_query");
  const host = url.hostname;
  if (rules.localHosts?.has(host) !== true) {
    if (url.port !== "") return refused("address_port");
    if (host.startsWith("[") || isIP(host) !== 0 || !host.includes(".") || host.endsWith("."))
      return refused("address_not_a_public_name");
    if (NOT_PUBLIC.test(host)) return refused("address_not_a_public_name");
  }
  for (const away of rules.refusedHosts)
    if (host === away || host.endsWith(`.${away}`)) return refused("address_host_refused");
  return { url, host };
}

/** A name as registries give it, in the form a URL has it: letters, digits, inner hyphens. */
const NAME = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;

/**
 * The refused hosts of a configuration value: names separated by commas, in any spelling. Each stands
 * for everything under it too, and `www.example.com` is taken as `example.com`: its owner means the
 * site. Throws `refused_host_invalid` on an entry that is no public name: one that refuses nothing
 * must not pass in silence.
 */
export function refusedHostList(value: string | undefined): ReadonlySet<string> {
  const hosts = new Set<string>();
  for (const entry of (value ?? "").split(",").map((e) => e.trim())) {
    if (entry === "") continue;
    const plain = entry.replace(/^www\./i, "").replace(/\.$/, "");
    const read = /[:/?#@*%]/.test(plain)
      ? { refused: "address_invalid" as const }
      : publicPageAddress(`https://${plain}/`, { refusedHosts: hosts });
    if ("host" in read && NAME.test(read.host)) hosts.add(read.host);
    else if (!("refused" in read) || read.refused !== "address_host_refused")
      throw new Error("refused_host_invalid");
  }
  return hosts;
}

export interface PublicPageOptions extends Pick<
  BoundedGetOptions,
  "devPrivateHosts" | "timeoutMs" | "maxBytes" | "ca" | "lookup" | "env"
> {
  readonly refusedHosts: ReadonlySet<string>;
  /** Tests only: the name servers to ask. */
  readonly dnsServers?: readonly string[];
}

export type UnreadCode =
  | AddressRefusal
  | Exclude<FetchFailure, "http_error" | "invalid_url">
  | "http_status"
  | "compressed"
  | "content_type"
  | "charset";

export type PublicPageRead = {
  /** `dev_allowed` when a local address was read in development; null when no address passed. */
  readonly addressClass: "public" | "dev_allowed" | null;
  readonly redirects: number;
} & (
  | {
      readonly kind: "page";
      readonly host: string;
      readonly status: 200;
      /** Where the page was in the end: origin and path. */
      readonly finalUrl: string;
      readonly type: "text/html" | "text/plain";
      readonly text: string;
      /** The name of the character set the text was read in. */
      readonly characterSet: string;
      readonly bytes: number;
      /** Of the body's bytes, in hex. */
      readonly sha256: string;
      /** False when nothing said where the body ends: text that is missing may have been cut off. */
      readonly wholeBody: boolean;
    }
  | { readonly kind: "not_found"; readonly host: string; readonly status: number }
  | {
      readonly kind: "unread";
      readonly code: UnreadCode;
      readonly host: string | null;
      readonly status: number | null;
    }
);

/** The page's own word for its character set, in its first 1,024 bytes and outside a comment. */
const ownCharset = (body: Buffer) =>
  /<meta\s[^>]*?charset\s*=\s*["']?\s*([\w:.-]+)/i.exec(
    body
      .subarray(0, 1024)
      .toString("latin1")
      .replace(/<!--[^]*?(?:-->|$)/g, ""),
  )?.[1];

interface Decoded {
  readonly text: string;
  readonly characterSet: string;
}

function decodeAs(label: string, body: Buffer): Decoded | null {
  try {
    const decoder = new TextDecoder(label, { fatal: true });
    return { text: decoder.decode(body), characterSet: decoder.encoding };
  } catch {
    return null; // an unknown name, or bytes that are not in it
  }
}

/**
 * The text by the order a browser has: the mark at the start, the header, the page's own word, UTF-8.
 * Null when the character set is unknown or the bytes are not in it, and when the page's own word is
 * another one but its letters are good UTF-8: then either could be meant, and this never guesses.
 */
function decoded(body: Buffer, named: string | undefined, html: boolean): Decoded | null {
  const start = body.subarray(0, 3).toString("hex");
  if (start === "efbbbf") return decodeAs("utf-8", body);
  if (start.startsWith("fffe")) return decodeAs("utf-16le", body);
  if (start.startsWith("feff")) return decodeAs("utf-16be", body);
  if (named !== undefined) return decodeAs(named, body);
  const own = html ? ownCharset(body) : undefined;
  // A page whose first letters can be read as this word is not in UTF-16.
  if (own === undefined || /^utf-?(?:8|16(?:le|be)?)$/i.test(own)) return decodeAs("utf-8", body);
  if (body.some((byte) => byte > 0x7f) && decodeAs("utf-8", body) !== null) return null;
  return decodeAs(own, body);
}

/**
 * One anonymous read of a public page a stranger named: `boundedGet` with `publicPageAddress` for
 * the first address and for every redirect, which may only lead to the same name or its `www.`
 * twin. One `GET`, never sent again. `unread` says why there is no reading; it never means that
 * something is missing from the page. Nothing here is a verdict.
 */
export async function readPublicPage(
  address: string,
  opts: PublicPageOptions,
): Promise<PublicPageRead> {
  const { refusedHosts, dnsServers, ...rest } = opts;
  const development = (opts.env ?? process.env).LEVYRAIL_ENV === "development";
  const rules: AddressRules = development
    ? { refusedHosts, localHosts: opts.devPrivateHosts }
    : { refusedHosts };
  const first = publicPageAddress(address, rules);
  if ("refused" in first)
    return {
      kind: "unread",
      code: first.refused,
      host: null,
      status: null,
      redirects: 0,
      addressClass: null,
    };
  const { host } = first;
  const twin = host.startsWith("www.") ? host.slice("www.".length) : `www.${host}`;
  const dns = opts.lookup === undefined ? resolverLookup(dnsServers) : undefined;
  try {
    const read = await boundedGet(
      first.url.href,
      {
        ...rest,
        ...(dns !== undefined ? { lookup: dns.lookup } : {}),
        allowedHosts: new Set([host, twin]),
        acceptUrl: (url) => {
          // A place in the page is never sent, so a redirect may name one.
          const page = new URL(url);
          page.hash = "";
          return !("refused" in publicPageAddress(page.href, rules));
        },
        userAgent: PAGE_READER,
        keepHeaders: ["content-encoding", "content-type"],
        withFacts: true,
      },
      "text/html, text/plain;q=0.5",
    );
    const trace = {
      host,
      redirects: read.redirects.length,
      addressClass: read.classified ? read.addressClass : null,
    };
    const unread = (code: UnreadCode, status: number | null = null): PublicPageRead => ({
      ...trace,
      kind: "unread",
      code,
      status,
    });
    if (read.kind === "error") {
      if (read.error === "http_error")
        return read.status === 404 || read.status === 410
          ? { ...trace, kind: "not_found", status: read.status }
          : unread("http_status", read.status);
      return unread(read.error === "invalid_url" ? "address_invalid" : read.error);
    }
    if (read.status !== 200) return unread("http_status", read.status);
    const repeated = read.facts?.repeatedHeaders ?? [];
    const encoding = read.headers?.["content-encoding"]?.trim().toLowerCase() ?? "";
    if (
      repeated.includes("content-encoding") ||
      (encoding !== "" && encoding !== "identity") ||
      read.facts?.transferCoded === true
    )
      return unread("compressed", 200);
    const [type = "", ...params] = (read.headers?.["content-type"] ?? "")
      .split(";")
      .map((part) => part.trim());
    const kind = type.toLowerCase();
    if (repeated.includes("content-type") || (kind !== "text/html" && kind !== "text/plain"))
      return unread("content_type", 200);
    const named = params
      .map((p) => /^charset\s*=\s*"?([^"]*)"?$/i.exec(p)?.[1])
      .find((label) => label !== undefined);
    const letters = decoded(read.body, named, kind === "text/html");
    if (letters === null) return unread("charset", 200);
    return {
      ...trace,
      kind: "page",
      status: 200,
      finalUrl: read.finalUrl,
      type: kind,
      ...letters,
      bytes: read.body.length,
      sha256: createHash("sha256").update(read.body).digest("hex"),
      wholeBody: read.facts?.endKnown === true,
    };
  } finally {
    dns?.cancel();
  }
}
