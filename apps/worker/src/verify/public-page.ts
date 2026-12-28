import type { PublicPageRead, UnreadCode } from "@levyrail/bounded-http";
import type { DefaultTreeAdapterTypes } from "parse5";
import { containsText, foldTitle, parsePage } from "./public.js";

export type PublicPageCode =
  | UnreadCode
  | "page_unreadable"
  | "page_needs_script"
  | "body_end_unknown"
  | "text_in_address"
  | "differs_in_form"
  | "not_in_page_text";

export interface PublicPageOutcome {
  readonly verdict: "VERIFIED" | "MISMATCH" | "NOT_FOUND" | "UNVERIFIABLE";
  /** Why there is no other verdict; null unless UNVERIFIABLE. */
  readonly code: PublicPageCode | null;
}

/** No writing puts more marks on one letter; Unicode's stream-safe form (UAX #15) stops at 30. */
const MAX_MARKS = 64;
/** Half-width kana marks are no `\p{M}`, but NFKC turns them into marks. */
const MARK = /^[\p{M}\uff9e\uff9f]$/u;

/**
 * Throws for a text with a longer run of marks. `normalize` puts the marks of a letter in order in the
 * square of their number, so a page made of them would hold the process for minutes.
 */
function refuseMarkRuns(text: string): void {
  let run = 0;
  for (const c of text) {
    if (c < "\u0300" || !MARK.test(c)) run = 0;
    else if (++run > MAX_MARKS) throw new Error("too many marks on one letter");
  }
}

/**
 * The form in which both texts are compared: Unicode NFC, without the marks that only say where a
 * word may break, each run of white space one space. Nothing else is changed. Those marks go first:
 * they may stand between two runs of `refuseMarkRuns`.
 */
function pageText(text: string): string {
  const read = text.replace(/[\u00ad\u200b\u2060\ufeff]/g, "");
  refuseMarkRuns(read);
  return read.normalize("NFC").replace(/\s+/g, " ").trim();
}

/** A page with less text than this may be built by a script, which this reader does not run. */
export const MIN_PAGE_CHARACTERS = 200;

/** Elements whose content a page does not show as its text. */
const NOT_TEXT = new Set(
  "script style template noscript iframe noembed noframes object".split(" "),
);
/** Elements that do not break a line: words around their tags stay one word. */
const INLINE = new Set(
  "a abbr acronym b bdi bdo big cite code data del dfn em font i ins kbd label mark nobr q s samp small span strike strong sub sup time tt u var wbr".split(
    " ",
  ),
);

/** The text of the page as sent, in document order. Throws past the bounds of `parsePage`. */
function textOf(html: string): string {
  const parts: string[] = [];
  type Node = DefaultTreeAdapterTypes.ChildNode;
  const stack: (Node | string)[] = [...parsePage(html).childNodes].reverse();
  for (let n = stack.pop(); n !== undefined; n = stack.pop()) {
    if (typeof n === "string") parts.push(n);
    else if (n.nodeName === "#text" && "value" in n) parts.push(n.value);
    else if ("tagName" in n && !NOT_TEXT.has(n.tagName)) {
      const edge = INLINE.has(n.tagName) ? "" : " ";
      parts.push(edge);
      stack.push(edge);
      for (let i = n.childNodes.length - 1; i >= 0; i--) {
        const child = n.childNodes[i];
        if (child !== undefined) stack.push(child);
      }
    }
  }
  return parts.join("");
}

/** Without what typography, a style sheet or copying changes: case, spacing, quotes, dashes. */
const loose = (text: string) =>
  foldTitle(pageText(text)).normalize("NFKC").toLowerCase().replace(/\s+/g, "");

/** Whether the path of an address holds the text: many sites show what their address says. */
function inAddress(address: string, expected: string): boolean {
  let path = URL.canParse(address) ? new URL(address).pathname : address;
  // Some sites decode more than once.
  for (let i = 0; i < 3; i++) {
    try {
      path = decodeURIComponent(path);
    } catch {
      break;
    }
  }
  return [path, path.replace(/[+_]/g, " "), path.replace(/[+_/]/g, " ")].some((p) =>
    containsText(loose(p), expected),
  );
}

/** The comparison itself; throws for a page or a text past the bounds of this reader. */
function compared(
  read: Extract<PublicPageRead, { kind: "page" }>,
  asked: { readonly address: string; readonly expected: string },
  doubt: (code: PublicPageCode) => PublicPageOutcome,
): PublicPageOutcome {
  const expected = pageText(asked.expected);
  const looseExpected = loose(expected);
  // An empty text stands on every page; the contract refuses it, and it is never a VERIFIED here.
  if (looseExpected === "") return doubt("differs_in_form");
  if (inAddress(asked.address, looseExpected) || inAddress(read.finalUrl, looseExpected))
    return doubt("text_in_address");
  const text = pageText(read.type === "text/html" ? textOf(read.text) : read.text);
  // Of all that was sent, before any verdict: whether a page can be read does not hang on what was asked.
  const looseSource = loose(read.text);
  if (containsText(text, expected)) return { verdict: "VERIFIED", code: null };
  if (containsText(loose(text), looseExpected)) return doubt("differs_in_form");
  // In a script's data, an attribute or a comment: a browser may show it, so it is not missing.
  if (containsText(looseSource, looseExpected)) return doubt("not_in_page_text");
  if (!read.wholeBody) return doubt("body_end_unknown");
  if (read.type === "text/html" && text.length < MIN_PAGE_CHARACTERS)
    return doubt("page_needs_script");
  return { verdict: "MISMATCH", code: null };
}

/**
 * What one reading of a public page says about the text the asker expects there. VERIFIED: the page
 * as sent held it. MISMATCH only when the whole page was read, has text of its own, and holds it
 * nowhere, in no spelling; whatever leaves a doubt is UNVERIFIABLE. The result holds no text.
 */
export function publicPageVerdict(
  read: PublicPageRead,
  asked: { readonly address: string; readonly expected: string },
): PublicPageOutcome {
  const doubt = (code: PublicPageCode): PublicPageOutcome => ({ verdict: "UNVERIFIABLE", code });
  if (read.kind === "not_found") return { verdict: "NOT_FOUND", code: null };
  if (read.kind === "unread") return doubt(read.code);
  try {
    return compared(read, asked, doubt);
  } catch {
    return doubt("page_unreadable");
  }
}
