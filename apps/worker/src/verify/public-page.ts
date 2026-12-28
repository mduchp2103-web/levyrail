import type { PublicPageRead, UnreadCode } from "@levyrail/bounded-http";
import { looseText, pageText, textOfPage, unescaped } from "./page-text.js";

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

const DIGIT = /^\p{N}$/u;
const WORD = /^[\p{L}\p{M}\p{N}]$/u;
/** Writing that puts no space between words, so a place inside it is not seen to be inside a word. */
const NO_SPACES =
  /^[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Thai}\p{sc=Lao}\p{sc=Khmer}\p{sc=Myanmar}]$/u;

/** Whether a place in `text` stands on its own: not a piece of a longer word ("open|ing") or number. */
const standsAlone = (text: string) => (start: number, end: number) => {
  const at = (i: number) => String.fromCodePoint(text.codePointAt(i) ?? 0x20);
  const before = (i: number) =>
    /[\udc00-\udfff]/.test(text.charAt(i - 1)) ? at(i - 2) : at(i - 1);
  const joined = (left: string, right: string) =>
    WORD.test(left) &&
    WORD.test(right) &&
    ((DIGIT.test(left) && DIGIT.test(right)) || !(NO_SPACES.test(left) || NO_SPACES.test(right)));
  const left = text.slice(Math.max(0, start - 8), start);
  const right = text.slice(end, end + 8);
  const inNumber = (l: string, r: string) =>
    // `100` of `100.50`, `1,100`, `100:30`, `100'000`, `100-200`, `100/2`
    (/\p{N}$/u.test(l) && /^[.,:'’\u066b\u066c/–-]\p{N}/u.test(r)) ||
    (/\p{N}[.,:'’\u066b\u066c/–-]$/u.test(l) && /^\p{N}/u.test(r)) ||
    // and of `100 000`
    (/(?:^|\P{N})\p{N}{1,3}$/u.test(l) && /^ \p{N}{3}(?!\p{N})/u.test(r)) ||
    (/(?:^|\P{N})\p{N}{1,3} $/u.test(l) && /^\p{N}{3}(?!\p{N})/u.test(r));
  return !(
    (start > 0 && joined(before(start), at(start))) ||
    inNumber(left, text.slice(start, start + 8)) ||
    (end < text.length && joined(before(end), at(end))) ||
    inNumber(text.slice(Math.max(start, end - 8), end), right)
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
  // Half a character cannot be stored, so nobody could check it later.
  if (looseExpected === "" || /\p{Cs}/u.test(expected)) return doubt("differs_in_form");
  const characterSets = ["utf-8", "windows-1252", read.characterSet];
  if (fromAddress([asked.address, read.finalUrl], characterSets, looseExpected))
    return doubt("text_in_address");
  const page =
    read.type === "text/html"
      ? textOfPage(read.text)
      : { shown: read.text, rest: "", withReadings: "" };
  const text = pageText(page.shown);
  // All of this before the next verdict: whether a page can be read does not hang on what it shows.
  const inForm = holds(looseText(text), looseExpected);
  let inRest = holds(looseText(page.withReadings), looseExpected);
  // As sent, and past one and two levels of escapes: data inside a script inside a script. One at a
  // time, since each may be as large as the page.
  for (let rest = page.rest, level = 0; level < 3; level++, rest = unescaped(rest))
    inRest = holds(looseText(rest), looseExpected) || inRest;
  if (holds(text, expected, standsAlone(text))) return { verdict: "VERIFIED", code: null };
  if (inForm) return doubt("differs_in_form");
  // A browser may show it after all, so the page is not said to lack it.
  if (inRest) return doubt("not_in_page_text");
  if (!read.wholeBody) return doubt("body_end_unknown");
  if (read.type === "text/html" && text.length < MIN_PAGE_CHARACTERS)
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
