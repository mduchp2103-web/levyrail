import type { DefaultTreeAdapterTypes } from "parse5";
import { foldTitle, parsePage } from "./public.js";

/** No writing puts more marks on one letter; Unicode's stream-safe form (UAX #15) stops at 30. */
const MAX_MARKS = 64;
/** Half-width kana marks are no `\p{M}`, but NFKC turns them into marks. */
const MARK = /^[\p{M}\uff9e\uff9f]$/u;

/**
 * Throws for a text with a longer run of marks. `normalize` puts the marks of a letter in order in the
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

/** Without what typography, a style sheet or copying changes: case, spacing, quotes, unseen characters. */
export const looseText = (text: string) =>
  foldTitle(refuseMarkRuns(text.replace(/\p{Default_Ignorable_Code_Point}/gu, "")))
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\s+/g, "");

const words = (list: string) => new Set(list.split(" "));
/** Elements whose content a browser does not show as text of the page. */
const NOT_SHOWN = words(
  "script style template noscript iframe noembed noframes object canvas video audio datalist rp rt",
);
/** The same, for elements of a drawing or a formula: an HTML `title` is shown, as the tab's name. */
const NOT_SHOWN_FOREIGN = words("script style desc title metadata annotation annotation-xml");
/** Elements that do not break a line: words around their tags stay one word. */
const INLINE = words(
  "a abbr acronym b bdi bdo big cite code data del dfn em font i ins kbd label mark nobr q ruby s samp small span strike strong sub sup time tt u var wbr rp rt",
);
const HTML = "http://www.w3.org/1999/xhtml";
const HIDDEN_BY_STYLE = /display\s*:\s*none|visibility\s*:\s*hidden/i;

type Node = DefaultTreeAdapterTypes.ChildNode;
type Element = DefaultTreeAdapterTypes.Element;
const isElement = (n: Node): n is Element => "tagName" in n;

/** What the page's own markup hides. A style sheet is not read, so what it hides counts as shown. */
const isHidden = (e: Element): boolean =>
  ((e.namespaceURI as string) === HTML ? NOT_SHOWN : NOT_SHOWN_FOREIGN).has(e.tagName) ||
  e.attrs.some(
    (a) => a.name === "hidden" || (a.name === "style" && HIDDEN_BY_STYLE.test(a.value)),
  ) ||
  (e.tagName === "dialog" && !e.attrs.some((a) => a.name === "open"));

export interface PageText {
  /** The text of the page as sent, in document order. */
  readonly shown: string;
  /** All else that was sent and holds words: hidden elements, scripts, attributes, comments. */
  readonly rest: string;
}

/** Throws past the bounds of `parsePage`. */
export function textOfPage(html: string): PageText {
  const shown: string[] = [];
  const rest: string[] = [];
  const stack: { node: Node | string; hidden: boolean }[] = [];
  const push = (nodes: readonly Node[], hidden: boolean) => {
    for (let i = nodes.length - 1; i >= 0; i--) {
      const node = nodes[i];
      if (node !== undefined) stack.push({ node, hidden });
    }
  };
  push(parsePage(html).childNodes, false);
  for (let top = stack.pop(); top !== undefined; top = stack.pop()) {
    const { node, hidden } = top;
    const out = hidden ? rest : shown;
    if (typeof node === "string") out.push(node);
    else if (isElement(node)) {
      for (const a of node.attrs) rest.push(" ", a.value, " ");
      const inside = hidden || isHidden(node);
      const edge = INLINE.has(node.tagName) ? "" : " ";
      out.push(edge);
      stack.push({ node: edge, hidden });
      push(node.childNodes, inside);
      if ("content" in node) push(node.content.childNodes, true);
    } else if (node.nodeName === "#text" && "value" in node) out.push(node.value);
    else if (node.nodeName === "#comment" && "data" in node) rest.push(" ", node.data, " ");
  }
  return { shown: shown.join(""), rest: rest.join("") };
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
