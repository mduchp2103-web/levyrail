// What one reading of a public page says about a text a stranger expects there. The page's bytes
// come in as `readPublicPage` hands them on; nothing here reads the network.
import type { PublicPageRead } from "@levyrail/bounded-http";
import { expectedTextProblem } from "@levyrail/bounded-http";
import { describe, expect, it } from "vitest";
import { publicPageVerdict } from "../src/verify/public-page.js";

const TEXT = "The library is open until 20:00 on Friday";
const FILL = `<p>${"A page has other words too. ".repeat(12)}</p>`;
type Page = Extract<PublicPageRead, { kind: "page" }>;
const page = (html: string, more: Partial<Page> = {}): Page => ({
  kind: "page",
  host: "example.com",
  status: 200,
  redirects: 0,
  finalUrl: "https://example.com/hours",
  type: "text/html",
  text: `<!doctype html><title>Hours</title><body>${FILL}${html}</body>`,
  bytes: 1,
  sha256: "0".repeat(64),
  wholeBody: true,
  ...more,
});
const ADDRESS = "https://example.com/hours";
const says = (read: PublicPageRead, expected = TEXT, address = ADDRESS) => {
  const { verdict, code } = publicPageVerdict(read, { address, expected });
  return code === null ? verdict : `${verdict} ${code}`;
};

describe("expectedTextProblem", () => {
  it("asks for a text that says something, and no more than 1,000 characters", () => {
    expect(expectedTextProblem(TEXT)).toBeNull();
    for (const short of ["", "a", "e e e e e e e e e e e e", "\u200b".repeat(40), "x".repeat(19)])
      expect(expectedTextProblem(short), JSON.stringify(short)).toBe("expected_too_short");
    expect(expectedTextProblem("x".repeat(20))).toBeNull();
    expect(expectedTextProblem("😀".repeat(19))).toBe("expected_too_short");
    expect(expectedTextProblem("x".repeat(1_000))).toBeNull();
    expect(expectedTextProblem("x".repeat(1_001))).toBe("expected_too_long");
  });
});

describe("publicPageVerdict: found", () => {
  it.each([
    ["in one piece", `<p>${TEXT}.</p>`],
    ["over line breaks and spaces", "<p>The library is\n   open&nbsp;until\t20:00 on Friday</p>"],
    [
      "through inline tags",
      "<p>The <b>library</b> is <a href='/'>open</a> until 20:<i>00</i> on Friday</p>",
    ],
    ["over blocks", "<div>The library is open</div><div>until 20:00 on Friday</div>"],
    ["over a line break tag", "<p>The library is open<br>until 20:00 on Friday</p>"],
    ["with soft hyphens", "<p>The li&shy;brary is open until 20:00 on Fri&#8203;day</p>"],
    ["in a drawing", `<svg><text>${TEXT}</text></svg>`],
    ["as entities", "<p>The library is open until 20&colon;00 on Friday</p>"],
  ])("%s", (_n, html) => {
    expect(says(page(html))).toBe("VERIFIED");
  });

  it("in the title, in plain text, and in either Unicode form", () => {
    expect(says(page("", { text: `<title>${TEXT}</title>${FILL}` }))).toBe("VERIFIED");
    expect(says(page("", { type: "text/plain", text: `x\n${TEXT}\n` }))).toBe("VERIFIED");
    const accents = "Biblioteka jest otwarta do późna w piątek";
    expect(says(page(`<p>${accents.normalize("NFD")}</p>`), accents)).toBe("VERIFIED");
  });

  it("in a page whose end is not known: what came, came", () => {
    expect(says(page(`<p>${TEXT}</p>`, { wholeBody: false }))).toBe("VERIFIED");
  });
});

describe("publicPageVerdict: not found", () => {
  it.each([
    ["not there", ""],
    ["another hour", "<p>The library is open until 21:00 on Friday</p>"],
  ])("%s: MISMATCH", (_n, html) => {
    expect(says(page(html))).toBe("MISMATCH");
  });

  // A browser may show it after all (a script's data), so the site is not said to lack it.
  it.each([
    ["only in a comment", `<!-- ${TEXT} -->`],
    ["only in a script", `<script>var a = "${TEXT}"</script>`],
    ["only in a style", `<style>/* ${TEXT} */</style>`],
    ["only in a template", `<template><p>${TEXT}</p></template>`],
    ["only in noscript", `<noscript><p>${TEXT}</p></noscript>`],
    ["only in an attribute", `<p title="${TEXT}">x</p>`],
    ["only in a frame's fallback", `<iframe>${TEXT}</iframe>`],
    ["only in a script's data", `<script type="application/json">{"p":"${TEXT}"}</script>`],
  ])("%s: no MISMATCH, and no VERIFIED", (_n, html) => {
    expect(says(page(html))).toBe("UNVERIFIABLE not_in_page_text");
  });

  it("is no MISMATCH when only the form differs", () => {
    for (const html of [
      `<p>${TEXT.toUpperCase()}</p>`,
      "<p>The library is open until 20 : 00 on Friday</p>",
      "<p>Thelibrary is open until 20:00 on Friday</p>",
    ])
      expect(says(page(html)), html).toBe("UNVERIFIABLE differs_in_form");
    expect(says(page("<p>We don’t close on “Friday” – ever</p>"), `We don't close on "Friday" - ever`)).toBe("UNVERIFIABLE differs_in_form"); // prettier-ignore
  });

  it("is no MISMATCH when the end of the page is not known", () => {
    expect(says(page("", { wholeBody: false }))).toBe("UNVERIFIABLE body_end_unknown");
  });

  it("is no MISMATCH when the page has almost no text: a script may build it", () => {
    const shell = '<title>App</title><div id="root"></div><script src="/a.js"></script>';
    expect(says(page("", { text: shell }))).toBe("UNVERIFIABLE page_needs_script");
    expect(says(page("", { text: `${shell}<p>${TEXT}</p>` }))).toBe("VERIFIED");
    // Plain text runs no script: a short file is all there is.
    expect(says(page("", { type: "text/plain", text: "closed" }))).toBe("MISMATCH");
  });
});

describe("publicPageVerdict: a page that repeats its address proves nothing", () => {
  const repeated = page(`<p>${TEXT}</p>`);
  it.each([
    "https://example.com/search/The%20library%20is%20open%20until%2020%3A00%20on%20Friday",
    "https://example.com/search/the%2520library%2520is%2520open%2520until%252020%253A00%2520on%2520friday",
    "https://example.com/search/The+library+is+open+until+20:00+on+Friday/x",
    "https://example.com/The/library/is/open/until/20:00/on/Friday",
  ])("%s", (address) => {
    expect(says(repeated, TEXT, address)).toBe("UNVERIFIABLE text_in_address");
  });
  it("nor when a redirect led to such an address", () => {
    const finalUrl = "https://example.com/The%20library%20is%20open%20until%2020:00%20on%20Friday";
    expect(says({ ...repeated, finalUrl })).toBe("UNVERIFIABLE text_in_address");
  });
  it("a path that cannot be decoded is taken as written", () => {
    expect(says(repeated, TEXT, "https://example.com/%E0%A4%A")).toBe("VERIFIED");
  });
  it("an article's own short name in its address is not that", () => {
    expect(says(repeated, TEXT, "https://example.com/the-library-is-open-until-2000-on-friday")).toBe("VERIFIED"); // prettier-ignore
  });
});

describe("publicPageVerdict: no page", () => {
  it("not there is NOT_FOUND; not read is UNVERIFIABLE with the reader's code", () => {
    const rest = { host: "example.com", redirects: 0 };
    expect(says({ kind: "not_found", status: 404, ...rest })).toBe("NOT_FOUND");
    for (const code of ["timeout", "compressed", "blocked_address", "http_status"] as const)
      expect(says({ kind: "unread", code, status: null, ...rest })).toBe(`UNVERIFIABLE ${code}`);
  });

  it("a page too deep or too large to parse is UNVERIFIABLE, and quickly so", () => {
    expect(says(page("<div>".repeat(5_000)))).toBe("UNVERIFIABLE page_unreadable");
    expect(says(page("<br>".repeat(150_000)))).toBe("UNVERIFIABLE page_unreadable");
  });

  it("a page made to slow the search down is read in time", () => {
    const start = Date.now();
    expect(says(page(`<p>${"a".repeat(2_000_000)}</p>`), `${"a".repeat(999)}b`)).toBe("MISMATCH");
    expect(Date.now() - start).toBeLessThan(5_000);
  });
});
