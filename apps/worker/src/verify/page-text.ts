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
export const pageText = (text: string) =>
  refuseMarkRuns(text.replace(/[\u00ad\u200b\u2060\ufeff]/g, ""))
    .normalize("NFC")
    .replace(/\s+/g, " ")
    .trim();

/**
 * The letters alone, in one form: without what typography, a style sheet, a keyboard or copying
 * changes, which is case, spacing, quotes, accents and unseen characters. Too coarse to say that two
 * texts are the same; it only shows where that may be. Throws past `MAX_LOOSE`.
 */
export function looseText(text: string): string {
  const seen = text.replace(/[\p{Default_Ignorable_Code_Point}\0\u0640]/gu, ""); // U+0640 stretches a word
  const plain = foldTitle(refuseMarkRuns(seen)).normalize("NFKD");
  if (plain.length > MAX_LOOSE) throw new Error("the text grows too large");
  // Upper case, as a style sheet writes it: `ß` is `SS` there, and both forms of a sigma are one.
  return plain.replace(/[\p{M}\s"`]+/gu, "").toUpperCase();
}

const words = (list: string) => new Set(list.split(" "));
/** Elements whose content is not text of the page, or is the reading beside a sign (`rt`). */
const NOT_SHOWN = words(
  "script style noscript iframe noembed noframes object canvas video audio datalist select progress meter applet rp rt",
);
/** The same, for elements of a drawing or a formula: an HTML `title` is shown, as the tab's name. */
const NOT_SHOWN_FOREIGN = words(
  "script style desc title metadata annotation annotation-xml defs symbol clipPath mask pattern marker mphantom",
);
/** Elements that do not break a line: words around their tags stay one word. */
const INLINE = words(
  "a abbr acronym b bdi bdo big cite code data del dfn em font i ins kbd label mark nobr q ruby s samp small span strike strong sub sup time tt u var wbr rp rt",
);
const HTML = "http://www.w3.org/1999/xhtml";
const HIDDEN_BY_STYLE = /display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse)/i;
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

const has = (e: Element, name: string) => e.attrs.some((a) => a.name === name);

/** What the page's own markup hides. A style sheet is not read, so what it hides counts as shown. */
const isHidden = (e: Element): boolean => {
  const html = (e.namespaceURI as string) === HTML;
  return (
    (html ? NOT_SHOWN : NOT_SHOWN_FOREIGN).has(e.tagName) ||
    has(e, "hidden") ||
    has(e, "popover") ||
    (e.tagName === "dialog" && !has(e, "open")) ||
    e.attrs.some(
      (a) =>
        (a.name === "style" && HIDDEN_BY_STYLE.test(plainStyle(a.value))) ||
        // A drawing has these as attributes too.
        (!html && HIDDEN_BY_STYLE.test(`${a.name}:${a.value}`)),
    )
  );
};

export interface PageText {
  /** The text of the page as sent, in document order. */
  readonly shown: string;
  /** All else that was sent and holds words: hidden elements, scripts, attributes, comments. */
  readonly rest: string;
  /** `shown` with the readings beside its signs, as some browsers copy it; "" when it has none. */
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
      const reading = node.tagName === "rt";
      readings ||= reading;
      const inside = kind === "hidden" || !isHidden(node) ? kind : reading ? "reading" : "hidden";
      const edge = INLINE.has(node.tagName) ? "" : " ";
      write(edge, kind);
      stack.push({ node: edge, kind });
      if (node.tagName === "details" && !has(node, "open")) {
        // Closed, it shows its first summary only.
        const first = node.childNodes.find((n) => isElement(n) && n.tagName === "summary");
        const at = first === undefined ? -1 : node.childNodes.indexOf(first);
        push(node.childNodes.slice(at + 1), "hidden");
        if (first !== undefined) push([first], inside);
        push(node.childNodes.slice(0, Math.max(at, 0)), "hidden");
      } else push(node.childNodes, inside);
      if ("content" in node) push(node.content.childNodes, "hidden");
    } else if (node.nodeName === "#text" && "value" in node) write(node.value, kind);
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
