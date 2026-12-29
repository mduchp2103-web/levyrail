import { createHash } from "node:crypto";
import {
  type DefaultTreeAdapterMap,
  type DefaultTreeAdapterTypes,
  type TreeAdapter,
  defaultTreeAdapter,
  parse,
} from "parse5";
import type { CheckOutcome } from "@levyrail/db";
import { type BoundedGetOptions, boundedGet } from "@levyrail/bounded-http";

/** `allowedHosts` is the site's own host. */
export type PublicCheckOptions = BoundedGetOptions;
export { classifyHop } from "@levyrail/bounded-http";

type Element = DefaultTreeAdapterTypes.Element;
type ParentNode = DefaultTreeAdapterTypes.ParentNode;

const isElement = (n: DefaultTreeAdapterTypes.ChildNode): n is Element => "tagName" in n;

/** What one page may hold: far above a real page, and what bounds the time and memory of a read. */
export const MAX_PAGE_NODES = 100_000; // elements and comments
export const MAX_PAGE_DEPTH = 1_000; // open elements

/** The parsed page; throws as soon as it goes past a bound, before the rest is built. */
export function parsePage(html: string) {
  let nodes = 0;
  let depth = 0;
  const count = () => {
    if (++nodes > MAX_PAGE_NODES) throw new Error("the page holds too many nodes");
  };
  const treeAdapter: TreeAdapter<DefaultTreeAdapterMap> = {
    ...defaultTreeAdapter,
    createElement: (tagName, namespace, attrs) => {
      count();
      return defaultTreeAdapter.createElement(tagName, namespace, attrs);
    },
    createCommentNode: (data) => {
      count();
      return defaultTreeAdapter.createCommentNode(data);
    },
    onItemPush: () => {
      if (++depth > MAX_PAGE_DEPTH) throw new Error("the page is nested too deep");
    },
    onItemPop: () => {
      depth -= 1;
    },
  };
  return parse(html, { treeAdapter });
}

/**
 * Whether `text` contains the non-empty `part`, as `includes`, in time linear in both whatever
 * they hold (Knuth–Morris–Pratt; `includes` can take their product).
 */
export function containsText(text: string, part: string): boolean {
  if (part.length > text.length) return false;
  const back = new Uint32Array(part.length); // the longest proper border of each prefix
  const step = (matched: number, c: number) => {
    let k = matched;
    while (k > 0 && part.charCodeAt(k) !== c) k = back[k - 1] ?? 0;
    return part.charCodeAt(k) === c ? k + 1 : k;
  };
  for (let i = 1; i < part.length; i++) back[i] = step(back[i - 1] ?? 0, part.charCodeAt(i));
  for (let i = 0, k = 0; i < text.length; i++) {
    k = step(k, text.charCodeAt(i));
    if (k === part.length) return true;
  }
  return false;
}

type Page = { bodyClasses: string[]; headings: string[]; outerHeadings: string[] };

/**
 * One walk in document order, with its own stack. The text under headings is collected once; a
 * nested heading is a part of the text of the one around it (`outerHeadings`: those in no other).
 */
function readPage(html: string): Page {
  const doc = parsePage(html);
  const root = doc.childNodes.find(isElement);
  const body = root?.childNodes.find((n): n is Element => isElement(n) && n.tagName === "body");
  const cls = body?.attrs.find((a) => a.name === "class")?.value ?? "";
  const found: { start: number; end: number; outer: boolean }[] = [];
  const parts: string[] = [];
  let length = 0; // of `parts` together
  let open = 0; // headings around the current node
  const isHeading = (n: ParentNode) =>
    "tagName" in n && (n.tagName === "title" || n.tagName === "h1");
  type Frame = { node: ParentNode; next: number; heading: (typeof found)[number] | undefined };
  const enter = (node: ParentNode): Frame => {
    if (!isHeading(node)) return { node, next: 0, heading: undefined };
    const heading = { start: length, end: length, outer: open === 0 };
    found.push(heading);
    open += 1;
    return { node, next: 0, heading };
  };
  const stack: Frame[] = [enter(doc)];
  for (let f = stack.at(-1); f !== undefined; f = stack.at(-1)) {
    const c = f.node.childNodes[f.next++];
    if (c === undefined) {
      if (f.heading !== undefined) {
        f.heading.end = length;
        open -= 1;
      }
      stack.pop();
    } else if (isElement(c)) stack.push(enter(c));
    else if (open > 0 && c.nodeName === "#text" && "value" in c) {
      parts.push(c.value);
      length += c.value.length;
    }
  }
  const text = parts.join("");
  const textOf = (h: (typeof found)[number]) => text.slice(h.start, h.end);
  return {
    bodyClasses: cls.split(/[\t\n\f\r ]+/).filter((t) => t !== ""),
    headings: found.map(textOf),
    outerHeadings: found.filter((h) => h.outer).map(textOf),
  };
}

/**
 * The page as a browser builds it (WHATWG parsing via parse5): comments, raw-text elements
 * (script, style, textarea, title) and template contents are not elements, so text that only
 * looks like a tag never counts. `bodyClasses` are the class tokens of the parsed <body>
 * element ([] when it has none); `headings` are the text of every <title> and <h1> element.
 * Throws for a page past `MAX_PAGE_NODES` or `MAX_PAGE_DEPTH`.
 */
export function pageMarkers(html: string): { bodyClasses: string[]; headings: string[] } {
  const { bodyClasses, headings } = readPage(html);
  return { bodyClasses, headings };
}

/** `undefined` when the page cannot be read at all: the check is then `unknown`, never an error. */
const readable = (html: string): Page | undefined => {
  try {
    return readPage(html);
  } catch {
    return undefined;
  }
};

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
 * One spelling for the forms in which WordPress shows a title (the filters `wptexturize` and
 * `capital_P_dangit`): dashes, `…`, `™`, `×`, and one mark for every quote, apostrophe and prime,
 * since a site language can show a single quote as a double one. Both sides are folded, so a title
 * shown as it was written is found too. Not covered: Burmese, which puts plain spaces in its quotes.
 */
export const foldTitle = (s: string) =>
  s
    .replace(/«\u00a0?|\u00a0?»/g, '"')
    .replace(/``|''/g, '"')
    .replace(/[“”„″‘’‚′']/g, '"')
    .replace(/[-–—]+/g, "-")
    .replace(/…/g, "...")
    .replace(/™/g, "(tm)")
    .replace(/×/g, "x")
    .replace(/Wordpress/g, "WordPress");

/**
 * V2 `public_url` (ADR-001 §8, ADR-001b, ADR-001c §3–§4): the bounded anonymous read of the
 * link (`boundedGet`), then the markers of the page.
 * pass = the page marks this post id and shows the title (`foldTitle`); fail = it marks another
 * post id;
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
  const markers = readable(body);
  const page = {
    final_url: read.finalUrl,
    http_status: read.status,
    address_class: read.addressClass,
    body_bytes: read.body.length,
    body_sha256: createHash("sha256").update(body).digest("hex"),
  };
  if (markers === undefined)
    return {
      check: "public_url",
      result: "unknown",
      addressClass: read.addressClass,
      // Not one of the contract's codes: the API shows it as `unrecognised`.
      evidence: evidence({ ...page, error: "page_unreadable" }),
      checkedAt: now(),
    };
  const ids = markers.bodyClasses.flatMap((t) => {
    const m = /^postid-(\d+)$/.exec(t);
    return m?.[1] === undefined ? [] : [m[1]];
  });
  const postidClass = ids.includes(expected.postId)
    ? true
    : ids.length > 0
      ? ("other" as const)
      : false;
  const title = foldTitle(decode(expected.title).trim());
  // The outer headings hold the text of every nested one, so each part of the page is read once.
  const titleOk =
    title !== "" && markers.outerHeadings.some((t) => containsText(foldTitle(t), title));
  const result = postidClass === "other" ? "fail" : postidClass && titleOk ? "pass" : "unknown";
  return {
    check: "public_url",
    result,
    addressClass: read.addressClass,
    evidence: evidence({
      ...page,
      markers: { postid_class: postidClass, title: titleOk },
      error: null,
    }),
    checkedAt: now(),
  };
}
