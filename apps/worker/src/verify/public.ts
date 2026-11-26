import { createHash } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import type { IncomingMessage } from "node:http";
import { request } from "node:https";
import { type DefaultTreeAdapterTypes, parse } from "parse5";
import type { CheckOutcome } from "@levyrail/db";
import { classifyAddress, isMetadataAddress } from "./address.js";

export interface PublicCheckOptions {
  /** Hosts the public page may be on (the site's own host); every redirect is re-checked. */
  readonly allowedHosts: ReadonlySet<string>;
  /** ADR-001b/001c: exact hosts that may resolve to loopback/private, in development only. */
  readonly devPrivateHosts: ReadonlySet<string>;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
  readonly maxRedirects?: number;
  /** Development CA (tests, local stack); refused outside LEVYRAIL_ENV=development. */
  readonly ca?: string;
  readonly lookup?: (host: string) => Promise<{ address: string; family: number }[]>;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

type Failure =
  | "blocked_host"
  | "blocked_address"
  | "redirect_limit"
  | "timeout"
  | "too_large"
  | "http_error"
  | "transport";

class Stop extends Error {
  constructor(readonly code: Failure) {
    super(code);
  }
}

type Element = DefaultTreeAdapterTypes.Element;
type ParentNode = DefaultTreeAdapterTypes.ParentNode;

const isElement = (n: DefaultTreeAdapterTypes.ChildNode): n is Element => "tagName" in n;

/**
 * The page as a browser builds it (WHATWG parsing via parse5): comments, raw-text elements
 * (script, style, textarea, title) and template contents are not elements, so text that only
 * looks like a tag never counts. `bodyClasses` are the class tokens of the parsed <body>
 * element ([] when it has none); `headings` are the text of every <title> and <h1> element.
 */
export function pageMarkers(html: string): { bodyClasses: string[]; headings: string[] } {
  const doc = parse(html);
  const root = doc.childNodes.find(isElement);
  const body = root?.childNodes.find((n): n is Element => isElement(n) && n.tagName === "body");
  const cls = body?.attrs.find((a) => a.name === "class")?.value ?? "";
  const headings: string[] = [];
  const text = (n: ParentNode): string =>
    n.childNodes
      .map((c) => (isElement(c) ? text(c) : c.nodeName === "#text" ? c.value : ""))
      .join("");
  const walk = (n: ParentNode) => {
    for (const c of n.childNodes) {
      if (!isElement(c)) continue;
      if (c.tagName === "title" || c.tagName === "h1") headings.push(text(c));
      walk(c);
    }
  };
  walk(doc);
  return { bodyClasses: cls.split(/[\t\n\f\r ]+/).filter((t) => t !== ""), headings };
}

/** Class tokens of the parsed <body> element; [] when it has none. */
export const bodyClassTokens = (html: string) => pageMarkers(html).bodyClasses;

/** Origin and path only: no userinfo, query or fragment ever goes into evidence. */
const clean = (u: URL) => `${u.protocol}//${u.host}${u.pathname}`;

const decode = (s: string) =>
  s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&amp;/g, "&");

/**
 * One hop's resolved addresses (ADR-001c §3–§4): "refused" if any address is a metadata endpoint
 * or is neither public nor an allowed development address; otherwise "dev_allowed" if any
 * address used the development allowance, else "public". Decided over all addresses at once, so
 * the result never depends on their order.
 */
export function classifyHop(
  addresses: readonly { readonly address: string }[],
  host: string,
  development: boolean,
  devPrivateHosts: ReadonlySet<string>,
): "public" | "dev_allowed" | "refused" {
  if (addresses.length === 0) return "refused";
  let dev = false;
  for (const { address } of addresses) {
    // ADR-001c §4: metadata endpoints are refused first, whatever the host or environment.
    if (isMetadataAddress(address)) return "refused";
    const c = classifyAddress(address);
    if (c === "public") continue;
    if ((c === "private" || c === "loopback") && development && devPrivateHosts.has(host)) {
      dev = true;
      continue;
    }
    return "refused";
  }
  return dev ? "dev_allowed" : "public";
}

/**
 * V2 `public_url` (ADR-001 §8, ADR-001b, ADR-001c §3–§4): anonymous HTTPS GET of the link, at
 * most 3 redirects each re-checked (https, no userinfo, allowlisted host, resolved addresses),
 * 10 s for the whole check, body ≤ 2 MB, certificate always verified. Private and loopback
 * addresses only for an exact development host in development; link-local and reserved never.
 * pass = the page marks this post id and shows the title; fail = it marks another post id;
 * unknown = anything that could not decide (no marker, error status, blocked, timeout, size).
 */
export async function checkPublicPage(
  link: string,
  expected: { readonly postId: string; readonly title: string },
  opts: PublicCheckOptions,
  now: () => Date,
): Promise<CheckOutcome> {
  const env = opts.env ?? process.env;
  const development = env.LEVYRAIL_ENV === "development";
  if (opts.ca !== undefined && !development) throw new Error("dev_ca_outside_development");
  const signal = AbortSignal.timeout(opts.timeoutMs ?? 10_000);
  const maxBytes = opts.maxBytes ?? 2 * 1024 * 1024;
  const lookup = opts.lookup ?? ((h: string) => dnsLookup(h, { all: true }));
  const redirects: { status: number; location: string }[] = [];
  let addressClass: "public" | "dev_allowed" = "public";
  // True once a hop's addresses passed the checks: from then on every outcome, unknown included,
  // records the address class in its column, so a dev exception is never lost (review of #128).
  let classified = false;
  const start: URL | null = URL.canParse(link) ? new URL(link) : null;
  const evidence = (extra: Record<string, unknown>) => ({
    fetched_at: now().toISOString(),
    url: URL.canParse(link) ? clean(new URL(link)) : null,
    redirects,
    ...extra,
  });
  const unknown = (error: Failure | "invalid_url", extra: Record<string, unknown> = {}) =>
    ({
      check: "public_url",
      result: "unknown",
      evidence: evidence({
        error,
        ...(classified ? { address_class: addressClass } : {}),
        ...extra,
      }),
      checkedAt: now(),
      ...(classified ? { addressClass } : {}),
    }) satisfies CheckOutcome;
  if (start === null) return unknown("invalid_url");
  let url: URL = start;
  try {
    for (let hop = 0; ; hop++) {
      const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
      if (url.protocol !== "https:" || url.username || url.password || !opts.allowedHosts.has(host))
        throw new Stop("blocked_host");
      // The lookup counts against the same deadline as the request and the body.
      const addresses = await Promise.race([
        lookup(host),
        new Promise<never>((_, reject) => {
          if (signal.aborted) reject(new Stop("timeout"));
          signal.addEventListener(
            "abort",
            () => {
              reject(new Stop("timeout"));
            },
            { once: true },
          );
        }),
      ]);
      const first = addresses[0];
      const hopClass = classifyHop(addresses, host, development, opts.devPrivateHosts);
      if (first === undefined || hopClass === "refused") throw new Stop("blocked_address");
      // Only a hop whose addresses all passed may change the recorded class (review of #138).
      if (hopClass === "dev_allowed") addressClass = "dev_allowed";
      classified = true;
      signal.throwIfAborted();
      const target: URL = url;
      const res = await new Promise<IncomingMessage>((resolve, reject) => {
        const req = request(
          target,
          {
            method: "GET",
            signal,
            agent: false,
            headers: { accept: "text/html" },
            ...(opts.ca !== undefined ? { ca: opts.ca } : {}),
            // Pinned to the checked address. Node asks with { all: true } when it races
            // address families, and then expects a list.
            lookup: ((_h: string, o: { all?: boolean }, cb: (...args: unknown[]) => void) => {
              if (o.all === true) cb(null, [{ address: first.address, family: first.family }]);
              else cb(null, first.address, first.family);
            }) as never,
          },
          resolve,
        );
        req.once("error", reject);
        req.end();
      });
      const status = res.statusCode ?? 0;
      const location = res.headers.location;
      if ([301, 302, 303, 307, 308].includes(status) && location !== undefined) {
        res.destroy();
        if (!URL.canParse(location, target)) throw new Stop("blocked_host");
        const next: URL = new URL(location, target);
        redirects.push({ status, location: clean(next) });
        if (hop + 1 > (opts.maxRedirects ?? 3)) throw new Stop("redirect_limit");
        url = next;
        continue;
      }
      if (status < 200 || status >= 300) {
        res.destroy();
        return unknown("http_error", {
          final_url: clean(target),
          http_status: status,
          address_class: addressClass,
        });
      }
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of res as AsyncIterable<Buffer>) {
        bytes += chunk.length;
        if (bytes > maxBytes) {
          res.destroy();
          throw new Stop("too_large");
        }
        chunks.push(chunk);
      }
      const body = Buffer.concat(chunks).toString("utf8");
      // The identity marker counts only as a class token of the parsed <body> element; text
      // elsewhere that mentions a post id proves nothing (Codex, #110).
      const markers = pageMarkers(body);
      const ids = markers.bodyClasses.flatMap((t) => {
        const m = /^postid-(\d+)$/.exec(t);
        return m?.[1] === undefined ? [] : [m[1]];
      });
      const postidClass = ids.includes(expected.postId)
        ? true
        : ids.length > 0
          ? ("other" as const)
          : false;
      const title = decode(expected.title).trim();
      const titles = markers.headings.map((t) => t.trim());
      const titleOk = title !== "" && titles.some((t) => t.includes(title));
      const result = postidClass === "other" ? "fail" : postidClass && titleOk ? "pass" : "unknown";
      return {
        check: "public_url",
        result,
        addressClass,
        evidence: evidence({
          final_url: clean(target),
          http_status: status,
          address_class: addressClass,
          body_bytes: bytes,
          body_sha256: createHash("sha256").update(body).digest("hex"),
          markers: { postid_class: postidClass, title: titleOk },
          error: null,
        }),
        checkedAt: now(),
      };
    }
  } catch (e) {
    if (e instanceof Stop) return unknown(e.code);
    return unknown(signal.aborted ? "timeout" : "transport");
  }
}
