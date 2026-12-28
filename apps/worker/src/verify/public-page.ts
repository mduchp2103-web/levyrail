import type { PublicPageRead, UnreadCode } from "@levyrail/bounded-http";
import {
  EDGES,
  foreign,
  looseText,
  MAYBE_EDGE,
  pageText,
  textOfPage,
  unescaped,
  withEdges,
} from "./page-text.js";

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

/** A page with less text than this may be built by a script, which this reader does not run. */
export const MIN_PAGE_CHARACTERS = 200;

/** Places looked at for one that `fits`; past them there is none, which is never a MISMATCH. */
const MAX_PLACES = 10_000;

/**
 * Whether `text` holds the non-empty `part` at a place that `fits`, in time linear in both whatever
 * they hold (Knuth–Morris–Pratt).
 */
function holds(
  text: string,
  part: string,
  fits: (start: number, end: number) => boolean = () => true,
): boolean {
  const back = new Uint32Array(part.length); // the longest proper border of each prefix
  const step = (matched: number, c: number) => {
    let k = matched;
    while (k > 0 && part.charCodeAt(k) !== c) k = back[k - 1] ?? 0;
    return part.charCodeAt(k) === c ? k + 1 : k;
  };
  for (let i = 1; i < part.length; i++) back[i] = step(back[i - 1] ?? 0, part.charCodeAt(i));
  for (let i = 0, k = 0, places = 0; i < text.length && places < MAX_PLACES; i++) {
    k = step(k, text.charCodeAt(i));
    if (k < part.length) continue;
    places += 1;
    if (fits(i + 1 - part.length, i + 1)) return true;
    k = back[k - 1] ?? 0;
  }
  return false;
}

/** Writing that puts no space between words, so a place inside it is not seen to be inside a word. */
const NO_SPACES =
  "\\p{sc=Han}\\p{sc=Hiragana}\\p{sc=Katakana}\\p{sc=Thai}\\p{sc=Lao}\\p{sc=Khmer}\\p{sc=Myanmar}";
/** What stands between words as a space does. */
const BREAK = new RegExp(`[\\s\\ufdd1\\ufffc\\u2014\\u2026${NO_SPACES}]`, "u");
const ENDS_WITHOUT_SPACES = new RegExp(`[${NO_SPACES}][^\\p{L}\\p{N}]*$`, "u");
const STARTS_WITHOUT_SPACES = new RegExp(`^[^\\p{L}\\p{N}]*[${NO_SPACES}]`, "u");
/** Percent and the like, degrees, minutes and seconds, and every currency. */
const UNIT = "%\\u066a\\u2030\\u2031\\u00b0\\u2032\\u2033\\ufe6a\\uff05\\p{Sc}";
/** A sign, or none, between two numbers that may make them one: "1 – 2", "100 000", "3 : 2". */
const BETWEEN = "(?: ?(?:(?!\\|)[\\p{Pd}\\p{Sm}~/\\u2026_'’\"”\\u2032\\u2033\\ufffc] ?)?|:| : )";
/** A number with what is written before and after it: "$5", ".5", "10 €". */
const STARTS_WITH_NUMBER = /^[\p{Sc}.,]* ?\p{N}/u;
const ENDS_WITH_NUMBER = new RegExp(`\\p{N} ?[${UNIT}]*$`, "u");
const AFTER_NUMBER = new RegExp(
  `^(?: ?[${UNIT}]|(?!\\|)\\p{Sm}|\\ufffc|${BETWEEN}(?:[\\p{Sc}.] ?)?\\p{N})`,
  "u",
);
const BEFORE_NUMBER = new RegExp(
  `(?:[\\p{Sm}\\p{Sc}\\u002d\\u2010-\\u2013\\uff0d~.,]|[\\p{Sc}\\u2212\\u00b1] |\\p{N}(?: ?[${UNIT}])?${BETWEEN})$`,
  "u",
);
/** The signs Chinese and Japanese write numbers with: "100|万" and "三|百" go on. */
const NUMERAL = "[\\p{N}〇零一二三四五六七八九十百千万萬億亿兆两]";
const STARTS_AS_NUMBER = new RegExp(`^${NUMERAL}`, "u");
const ENDS_AS_NUMBER = new RegExp(`${NUMERAL}$`, "u");
/** So many characters on one side are looked at. More signs in a row than this are no end of a word. */
const AROUND = 64;

/**
 * Whether a place in `text` (of `withEdges`) stands on its own. What touches it, up to the next
 * space, may hold no letter or number ("can|'t", "non-|smoking", "100|.50"), and a number there has
 * no sign or unit ("-|5", "10| %") and no other number beside it in the same block. Signs alone, as
 * quotes and the end of a sentence, and a note's number ("[2]") change nothing.
 */
const standsAlone = (text: string) => (start: number, end: number) => {
  const notes = (around: string) => around.replace(/\[[1-9]\p{Nd}{0,2}\]/gu, "");
  const before = text.slice(Math.max(0, start - AROUND), start);
  const after = text.slice(end, end + AROUND);
  const left = notes(before).replaceAll(MAYBE_EDGE, " ");
  const right = notes(after).replaceAll(MAYBE_EDGE, " ");
  const first = text.slice(start, Math.min(end, start + AROUND));
  const last = text.slice(Math.max(start, end - AROUND), end);
  const touchingLeft = left.split(BREAK).at(-1) ?? "";
  const touchingRight = right.split(BREAK)[0] ?? "";
  if (touchingLeft.length >= AROUND || touchingRight.length >= AROUND) return false;
  const goesOn = (touching: string) => /[\p{L}\p{M}\p{N}\ufdd0]/u.test(touching);
  return !(
    // A mark belongs to the sign before it, in every writing.
    /^\p{M}/u.test(right) ||
    /^\p{M}/u.test(first) ||
    // Two components side by side, or one word in two: a small letter goes on.
    (before.endsWith(MAYBE_EDGE) && /^\p{Ll}/u.test(first)) ||
    (after.startsWith(MAYBE_EDGE) && /^.\p{Ll}/u.test(after)) ||
    (goesOn(touchingLeft) && !STARTS_WITHOUT_SPACES.test(first)) ||
    (goesOn(touchingRight) && !ENDS_WITHOUT_SPACES.test(last)) ||
    (STARTS_AS_NUMBER.test(first) && ENDS_AS_NUMBER.test(left)) ||
    (ENDS_AS_NUMBER.test(last) && STARTS_AS_NUMBER.test(right)) ||
    (STARTS_WITH_NUMBER.test(first) && BEFORE_NUMBER.test(left)) ||
    (ENDS_WITH_NUMBER.test(last) && AFTER_NUMBER.test(right))
  );
};

/** The escapes of a path read once, each run by itself: one that is no text does not hide the rest. */
const decodedPath = (path: string, characterSet: string) =>
  path
    .replace(/%u([0-9a-f]{4})/gi, (_all, code: string) => String.fromCharCode(parseInt(code, 16)))
    .replace(/(?:%[0-9a-f]{2})+/gi, (run) =>
      new TextDecoder(characterSet).decode(Buffer.from(run.replaceAll("%", ""), "hex")),
    );

/** Some sites decode more than once; an address with more levels than this is made to deceive. */
const MAX_LEVELS = 12;
/** So many letters in a row, of the text and of the path, are no accident. */
const PIECE = 8;

/**
 * Whether half of the text or more is in the path of one of the addresses: many sites show what their
 * address says, with words of their own around it. A short name with hyphens (`/the-library-is-open`)
 * is not taken for the text: that is how articles are named.
 */
function fromAddress(
  addresses: readonly string[],
  characterSets: readonly string[],
  looseExpected: string,
): boolean {
  const size = Math.min(PIECE, looseExpected.length);
  const pieces = new Set<string>();
  for (const address of new Set(addresses))
    for (const characterSet of new Set(characterSets)) {
      let path = URL.canParse(address) ? new URL(address).pathname : address;
      for (let level = 0, before = ""; path !== before; level++) {
        if (level > MAX_LEVELS) return true;
        for (const p of [path, path.replace(/[+_]/g, ""), path.replace(/[+_/]/g, "")]) {
          const loose = looseText(p);
          for (let i = 0; i + size <= loose.length; i++) pieces.add(loose.slice(i, i + size));
        }
        before = path;
        path = decodedPath(path, characterSet);
      }
    }
  let covered = 0;
  for (let i = 0, end = 0; i + size <= looseExpected.length; i++) {
    if (!pieces.has(looseExpected.slice(i, i + size))) continue;
    covered += i + size - Math.max(i, end);
    end = i + size;
  }
  return covered * 2 >= looseExpected.length;
}

/** The comparison itself; throws for a page or a text past the bounds of this reader. */
function compared(
  read: Extract<PublicPageRead, { kind: "page" }>,
  asked: { readonly address: string; readonly expected: string },
  doubt: (code: PublicPageCode) => PublicPageOutcome,
): PublicPageOutcome {
  const expected = pageText(asked.expected);
  const looseExpected = looseText(expected);
  // An empty text stands on every page; the contract refuses it, and it is never a VERIFIED here.
  // Half a character cannot be stored, so nobody could check it later; `UNREAD` is no text.
  if (
    looseExpected === "" ||
    /[\p{Cs}\ufffc]/u.test(expected) ||
    foreign(asked.expected) !== asked.expected
  )
    return doubt("differs_in_form");
  const characterSets = ["utf-8", "windows-1252", read.characterSet];
  if (fromAddress([asked.address, read.finalUrl], characterSets, looseExpected))
    return doubt("text_in_address");
  const page =
    read.type === "text/html"
      ? textOfPage(read.text)
      : { shown: foreign(read.text), rest: "", withReadings: "" };
  const edges = withEdges(page.shown);
  const text = edges.replace(EDGES, " ");
  // All of this before the next verdict: whether a page can be read does not hang on what it shows.
  const inForm = holds(looseText(text), looseExpected);
  let inRest = holds(looseText(page.withReadings), looseExpected);
  // As sent, and past one and two levels of escapes: data inside a script inside a script. One at a
  // time, since each may be as large as the page.
  for (let rest = page.rest, level = 0; level < 3; level++, rest = unescaped(rest))
    inRest = holds(looseText(rest), looseExpected) || inRest;
  if (holds(text, expected, standsAlone(edges))) return { verdict: "VERIFIED", code: null };
  if (inForm) return doubt("differs_in_form");
  // A browser may show it after all, so the page is not said to lack it.
  if (inRest) return doubt("not_in_page_text");
  if (!read.wholeBody) return doubt("body_end_unknown");
  if (read.type === "text/html" && text.replace(/[\ufffc\ufdd0]/g, "").length < MIN_PAGE_CHARACTERS)
    return doubt("page_needs_script");
  return { verdict: "MISMATCH", code: null };
}

/**
 * What one reading of a public page says about the text the asker expects there. VERIFIED: the page
 * as sent held it. MISMATCH only when the whole page was read, has text of its own, and holds it
 * nowhere that `looseText` can see; whatever leaves a doubt is UNVERIFIABLE. The result holds no text.
 * No deadline runs here: the size of the read and the bounds of `parsePage` and `looseText` hold it.
 * How long `expected` must be is the contract's rule, not this function's.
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
