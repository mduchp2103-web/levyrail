import type { DefaultTreeAdapterTypes } from "parse5";
import { foldTitle, parsePage } from "./public.js";

/** The longest run of marks taken. Unicode's stream-safe form (UAX #15) stops at 30. */
const MAX_MARKS = 64;
/** One sign can become 18 letters (U+FDFA). A page of ordinary writing stays well under this. */
const MAX_LOOSE = 4_000_000;
/** Half-width kana marks are no `\p{M}`, but NFKC turns them into marks. */
const MARK = /^[\p{M}\uff9e\uff9f]$/u;

/**
 * Throws for a text with a run of more than `MAX_MARKS` marks. `normalize` puts the marks of a letter in order in the
 * square of their number, so a page made of them would hold the process for minutes.
 */
function refuseMarkRuns(text: string): string {
  let run = 0;
  for (const c of text) {
    if (c < "\u0300" || !MARK.test(c)) run = 0;
    else if (++run > MAX_MARKS) throw new Error("too many marks on one letter");
  }
  return text;
}

/**
 * The form in which a page and an asked text are compared: Unicode NFC, without the characters that
 * only say where a word may break, each run of white space one space. Nothing else is changed. What
 * is left out goes first: it may stand between two runs of marks.
 */
export const pageText = (text: string) => withEdges(text).replace(EDGES, " ");

// Signs of this reader's own. They are no characters of Unicode, and none comes in with a page.
/** Between two blocks: a space to every comparison, but not one between two parts of a number. */
export const EDGE = "\ufdd1";
/** At an element no standard names: a box of its own, or a part of a word. */
export const MAYBE_EDGE = "\ufdd2";
/**
 * Stands where a browser shows something this reader has no text for: a picture, a field. No match
 * goes over it, so "we do [picture] offer" is not "we do offer".
 */
export const UNREAD = "\ufffc";
/** The same for text that may be shown there, or is crossed out: beside it a word may go on. */
export const UNREAD_TEXT = "\ufdd0";
/** The same, where what stands around it shows that a word or a number goes on. */
export const JOINED = "\ufdd3";
/**
 * "open|ing", "can|'t", "1,|000", "-|5", "bank.com|.evil.net". A point, a colon or a quote before or
 * after a capital letter is the end of a sentence, or a quotation.
 */
const GOES_ON =
  /\ufdd2(?=\p{Ll}|\p{M}|[-\u2010-\u2013\u2212,/_][\p{L}\p{N}]|[.:'\u2019][\p{Ll}\p{N}])|(?<=[-\u2010-\u2013\u2212,/_])\ufdd2(?=[\p{L}\p{N}])|(?<=[.:'\u2019])\ufdd2(?=\p{N})/gu;
export const EDGES = /[\ufdd1-\ufdd3]/g;
const OWN = /[\ufdd0-\ufdd3]/g;

/** A text without this reader's own signs. */
export const foreign = (text: string) => text.replace(OWN, " ");

/** `pageText`, of the same length, with the spaces at elements as the signs above. */
export const withEdges = (text: string) =>
  refuseMarkRuns(text.replace(/[\u00ad\u200b\u2060\ufeff]/g, ""))
    .normalize("NFC")
    .replace(/[\s\ufdd1\ufdd2]+/g, (space) =>
      space.includes(EDGE) ? EDGE : /\s/.test(space) ? " " : MAYBE_EDGE,
    )
    .replace(/^[\s\ufdd1\ufdd2]|[\s\ufdd1\ufdd2]$/g, "")
    .replace(GOES_ON, JOINED);

/**
 * The letters alone, in one form: without what typography, a style sheet, a keyboard or copying
 * changes, which is case, spacing, quotes, accents and unseen characters. Too coarse to say that two
 * texts are the same; it only shows where that may be. Throws past `MAX_LOOSE`.
 */
export function looseText(text: string): string {
  const seen = text.replace(/[\p{Default_Ignorable_Code_Point}\0\u0640\ufffc\ufdd0-\ufdd3]/gu, ""); // U+0640 stretches a word
  const plain = foldTitle(refuseMarkRuns(seen)).normalize("NFKD");
  if (plain.length > MAX_LOOSE) throw new Error("the text grows too large");
  // Upper case, as a style sheet writes it: `ß` is `SS` there, and both forms of a sigma are one.
  return plain.replace(/[\p{M}\s"`]+/gu, "").toUpperCase();
}

const words = (list: string) => new Set(list.split(" "));
/** Elements whose content no browser shows, or that is the reading beside a sign (`rt`). */
const NOT_SHOWN = words("script style noscript noembed noframes datalist rp rt");
/** The same, for elements of a drawing or a formula: an HTML `title` is shown, as the tab's name. */
const NOT_SHOWN_FOREIGN = words("script style desc title metadata annotation annotation-xml");
/** Something else is shown in the place of their content, or their content somewhere or by some browsers. */
const IN_ITS_PLACE = words("iframe object canvas video audio select progress meter applet");
const IN_ITS_PLACE_FOREIGN = words("defs symbol clipPath mask pattern marker mphantom use image");
/** Of these, what is a box beside the text and no part of a word. */
const BOX = words("iframe object canvas video audio select progress meter img input embed");
/** Words crossed out: the page no longer says them. */
const CROSSED_OUT = words("s strike del");
/** Elements that begin a line or a box of their own. Every other one that HTML names breaks no word. */
const BLOCK = words(
  "address article aside blockquote body br button caption center col colgroup dd details dialog dir div dl dt fieldset figcaption figure footer form frameset h1 h2 h3 h4 h5 h6 head header hgroup hr html legend li listing main menu nav ol optgroup option p plaintext pre search section summary table tbody td textarea tfoot th thead title tr ul xmp",
);
const BLOCK_FOREIGN = words("g text title desc foreignObject");
const HTML = "http://www.w3.org/1999/xhtml";
/** A style as a browser reads it: without comments, and with its escapes read (`displa\\79 `). */
const plainStyle = (style: string) =>
  style
    .replace(/\/\*[^]*?(?:\*\/|$)/g, "")
    .replace(/\\(?:([0-9a-f]{1,6})\s?|([^]))/gi, (_all, code?: string, one?: string) =>
      code === undefined
        ? (one ?? "")
        : String.fromCodePoint(Math.min(parseInt(code, 16), 0x10ffff)),
    );

type Node = DefaultTreeAdapterTypes.ChildNode;
type Element = DefaultTreeAdapterTypes.Element;
const isElement = (n: Node): n is Element => "tagName" in n;

const attribute = (e: Element, name: string) => e.attrs.find((a) => a.name === name)?.value;
const has = (e: Element, name: string) => attribute(e, name) !== undefined;

const isHtml = (e: Element) => (e.namespaceURI as string) === HTML;

/** What stands at the two ends of an element. */
function edgeOf(e: Element, display: string): string {
  if (/^(?:inline|contents)/.test(display)) return "";
  if (/^(?:block|flex|grid|table|list-item|flow-root)/.test(display)) return EDGE;
  if ((isHtml(e) ? BLOCK : BLOCK_FOREIGN).has(e.tagName)) return EDGE;
  return e.tagName === "svg" || (isHtml(e) && e.tagName.includes("-")) ? MAYBE_EDGE : "";
}

/** The values that count in a style: the last of each property, or the last that is `!important`. */
function styleOf(e: Element): ReadonlyMap<string, string> {
  const values = new Map<string, string>();
  const forced = new Set<string>();
  const style = plainStyle(attribute(e, "style") ?? "").replace(/"[^"]*"|'[^']*'/g, "");
  for (const part of style.split(";")) {
    const colon = part.indexOf(":");
    const name = part.slice(0, Math.max(colon, 0)).trim().toLowerCase();
    const value = part.slice(colon + 1).toLowerCase();
    const force = /!\s*important\s*$/.test(value);
    if (forced.has(name) && !force) continue;
    if (force) forced.add(name);
    values.set(name, value.replace(/!\s*important\s*$/, "").trim());
  }
  return values;
}

/**
 * What the page's own markup does with the content of an element. `hidden`: nobody sees it.
 * `replaced`: something may be seen in its place, or a part of it. A style sheet is not read, so what
 * it hides counts as shown. So does a closed `details`: a reader opens it, and many sites keep their
 * answers there.
 */
function fate(e: Element, style: ReadonlyMap<string, string>): "shown" | "hidden" | "replaced" {
  const html = isHtml(e);
  // A drawing has these as attributes too.
  const value = (name: string) =>
    style.get(name) ?? (html ? "" : (attribute(e, name) ?? "").trim().toLowerCase());
  if (
    (html ? NOT_SHOWN : NOT_SHOWN_FOREIGN).has(e.tagName) ||
    has(e, "hidden") ||
    (e.tagName === "dialog" && !has(e, "open")) ||
    value("display") === "none" ||
    value("content-visibility") === "hidden"
  )
    return "hidden";
  if (
    (html ? IN_ITS_PLACE : IN_ITS_PLACE_FOREIGN).has(e.tagName) ||
    (html && CROSSED_OUT.has(e.tagName)) ||
    has(e, "popover") ||
    // What is inside it may be made visible again.
    /^(?:hidden|collapse)$/.test(value("visibility")) ||
    `${value("text-decoration")} ${value("text-decoration-line")}`.includes("line-through") ||
    (html && e.tagName === "img" && attribute(e, "alt") !== "") ||
    (html && e.tagName === "input" && attribute(e, "type")?.toLowerCase() !== "hidden") ||
    (html && e.tagName === "embed")
  )
    return "replaced";
  return "shown";
}

export interface PageText {
  /** The text of the page as sent, in document order. */
  readonly shown: string;
  /** All else that was sent and holds words: hidden elements, scripts, attributes, comments. */
  readonly rest: string;
  /** `shown` with what may be seen as well, in its place: the readings beside signs, the content of a list or a crossed-out word. "" when it has none. */
  readonly withReadings: string;
}

/** Throws past the bounds of `parsePage`. */
export function textOfPage(html: string): PageText {
  const shown: string[] = [];
  const hiddenText: string[] = [];
  // By themselves: between the pieces of a hidden text they would cut it apart.
  const besides: string[] = [];
  const all: string[] = [];
  let readings = false;
  type Kind = "shown" | "reading" | "hidden";
  const stack: { node: Node | string; kind: Kind }[] = [];
  const push = (nodes: readonly Node[], kind: Kind) => {
    for (let i = nodes.length - 1; i >= 0; i--) {
      const node = nodes[i];
      if (node !== undefined) stack.push({ node, kind });
    }
  };
  push(parsePage(html).childNodes, "shown");
  const write = (text: string, kind: Kind) => {
    (kind === "shown" ? shown : hiddenText).push(text);
    if (kind !== "hidden") all.push(text);
  };
  for (let top = stack.pop(); top !== undefined; top = stack.pop()) {
    const { node, kind } = top;
    if (typeof node === "string") write(node, kind);
    else if (isElement(node)) {
      for (const a of node.attrs) besides.push(" ", a.value, " ");
      const style = styleOf(node);
      const how = fate(node, style);
      const beside = how === "replaced" || node.tagName === "rt";
      readings ||= beside;
      const inside = kind === "hidden" || how === "shown" ? kind : beside ? "reading" : "hidden";
      const edge = edgeOf(node, style.get("display") ?? "");
      write(edge, kind);
      if (how === "replaced" && kind !== "hidden")
        write(BOX.has(node.tagName) ? UNREAD : UNREAD_TEXT, kind);
      stack.push({ node: edge, kind });
      push(node.childNodes, inside);
      if ("content" in node) push(node.content.childNodes, "hidden");
    } else if (node.nodeName === "#text" && "value" in node) write(foreign(node.value), kind);
    else if (node.nodeName === "#comment" && "data" in node) besides.push(" ", node.data, " ");
  }
  return {
    shown: shown.join(""),
    rest: [...hiddenText, " ", ...besides].join(""),
    withReadings: readings ? all.join("") : "",
  };
}

/** One level of a script's string escapes read: `\u00e9`, `\"`, `\n`. */
export const unescaped = (text: string) =>
  text.replace(
    /\\(?:u([0-9a-f]{4})|x([0-9a-f]{2})|([^]))/gi,
    (_all, u?: string, x?: string, one?: string) =>
      u !== undefined || x !== undefined
        ? String.fromCharCode(parseInt(u ?? x ?? "", 16))
        : /[nrt]/.test(one ?? "")
          ? " "
          : (one ?? ""),
  );
