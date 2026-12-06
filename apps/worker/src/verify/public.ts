import { createHash } from "node:crypto";
import { type DefaultTreeAdapterTypes, parse } from "parse5";
import type { CheckOutcome } from "@levyrail/db";
import { type BoundedGetOptions, boundedGet } from "@levyrail/bounded-http";

/** `allowedHosts` is the site's own host. */
export type PublicCheckOptions = BoundedGetOptions;
export { classifyHop } from "@levyrail/bounded-http";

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

const decode = (s: string) =>
  s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&amp;/g, "&");

/**
 * V2 `public_url` (ADR-001 §8, ADR-001b, ADR-001c §3–§4): the bounded anonymous read of the
 * link (`boundedGet`), then the markers of the page.
 * pass = the page marks this post id and shows the title; fail = it marks another post id;
 * unknown = anything that could not decide (no marker, error status, blocked, timeout, size).
 */
export async function checkPublicPage(
  link: string,
  expected: { readonly postId: string; readonly title: string },
  opts: PublicCheckOptions,
  now: () => Date,
): Promise<CheckOutcome> {
  const read = await boundedGet(link, opts, "text/html");
  const evidence = (extra: Record<string, unknown>) => ({
    fetched_at: now().toISOString(),
    url: read.url,
    redirects: read.redirects,
    ...extra,
  });
  if (read.kind === "error")
    return {
      check: "public_url",
      result: "unknown",
      evidence: evidence({
        error: read.error,
        ...(read.classified ? { address_class: read.addressClass } : {}),
        ...(read.error === "http_error"
          ? { final_url: read.finalUrl, http_status: read.status, address_class: read.addressClass }
          : {}),
      }),
      checkedAt: now(),
      ...(read.classified ? { addressClass: read.addressClass } : {}),
    };
  const body = read.body.toString("utf8");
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
    addressClass: read.addressClass,
    evidence: evidence({
      final_url: read.finalUrl,
      http_status: read.status,
      address_class: read.addressClass,
      body_bytes: read.body.length,
      body_sha256: createHash("sha256").update(body).digest("hex"),
      markers: { postid_class: postidClass, title: titleOk },
      error: null,
    }),
    checkedAt: now(),
  };
}
