// Independent tester (C10): the page reader of the public-URL check (`pageMarkers`, `containsText`,
// apps/worker/src/verify/public.ts, #2315) against pages a customer's site can serve (C16 8059623041). The page is
// not ours: whatever its shape, the reader finishes in a few seconds and either gives the markers it has or throws
// its own bound (the check then says `unknown`), never a RangeError and never a hang. The bounds are exact; hostile
// pages of 2 MB (the read cap) finish within a budget; `containsText` answers as `includes` and in linear time;
// a seeded differential on well-formed pages has an oracle that reads the generator's tree, not the parser.
import { describe, expect, it } from "vitest";
import { MAX_PAGE_DEPTH, MAX_PAGE_NODES, containsText, pageMarkers } from "../src/verify/public.js";

import { runInNewContext } from "node:vm";

/**
 * Runs `f` with a watchdog: a parse that does not finish in `ms` is stopped (so a quadratic parser makes
 * this test red in seconds and does not hold the worker for minutes), and `seconds` is what it took.
 */
function timed<T>(f: () => T, ms = 25_000): { out: T; seconds: number } {
  const t = cpuSeconds();
  const out = runInNewContext("f()", { f }, { timeout: ms }) as T;
  return { out, seconds: cpuSeconds() - t };
}

/**
 * CPU seconds of this process (user + system). A runner that shares its cores with other test packages stretches
 * the wall clock of a parse (a plain 2 MB page took 9.7 s of wall time in CI against 0.2 s here) but not the
 * work it does, and the work is what a quadratic parser multiplies.
 */
function cpuSeconds(): number {
  const u = process.cpuUsage();
  return (u.user + u.system) / 1e6;
}

const BUDGET = 5; // CPU seconds, for a 2 MB page

/** What the reader did with a page: its markers, or the error it threw. */
function outcome(
  html: string,
): { ok: true; seconds: number } | { ok: false; error: Error; seconds: number } {
  const t = cpuSeconds();
  try {
    timed(() => pageMarkers(html));
    return { ok: true, seconds: cpuSeconds() - t };
  } catch (e) {
    return { ok: false, error: e as Error, seconds: cpuSeconds() - t };
  }
}

describe("the bounds are exact", () => {
  // open elements at the deepest point: html, body, h1 and the nested divs
  const nested = (divs: number) => `<body class="postid-7">${"<div>".repeat(divs)}<h1>deep</h1>`;
  it("a page is read up to MAX_PAGE_DEPTH open elements and refused past it", () => {
    const edge = MAX_PAGE_DEPTH - 3; // divs that leave room for html, body and h1
    for (const [divs, reads] of [
      [edge - 2, true],
      [edge - 1, true],
      [edge, true],
      [edge + 1, false],
      [edge + 2, false],
      [edge + 50, false],
    ] as const) {
      const r = outcome(nested(divs));
      expect(r.ok, `${divs} divs`).toBe(reads);
      if (!r.ok) expect(r.error, `${divs} divs`).not.toBeInstanceOf(RangeError);
    }
    expect(pageMarkers(nested(edge)).headings).toEqual(["deep"]);
  });

  it("a page is read up to MAX_PAGE_NODES elements and comments and refused past it, counted the same for both", () => {
    const find = (unit: string, prefix = "<body>") => {
      // html, head and body are counted too: the bound lies within a few units of MAX_PAGE_NODES
      let lo = MAX_PAGE_NODES - 9;
      let hi = MAX_PAGE_NODES + 1;
      expect(outcome(prefix + unit.repeat(lo)).ok, `${lo} units`).toBe(true);
      expect(outcome(prefix + unit.repeat(hi)).ok, `${hi} units`).toBe(false);
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (outcome(prefix + unit.repeat(mid)).ok) lo = mid + 1;
        else hi = mid;
      }
      return lo - 1; // the most units that are read
    };
    const elements = find("<p>x</p>");
    const comments = find("<!--c-->");
    // html, head and body are counted too, so exactly three short of the bound, for either unit
    expect(elements).toBe(MAX_PAGE_NODES - 3);
    expect(comments).toBe(MAX_PAGE_NODES - 3);
    // about 10 parses of 100,000 nodes: a CI runner shared with other packages needs more than the 30 s default
  }, 120_000);

  it("text, attributes and raw-text elements do not count as nodes", () => {
    expect(outcome("<body>" + "x".repeat(2_000_000)).ok).toBe(true);
    expect(
      outcome("<body a=1 " + Array.from({ length: 100_000 }, (_, i) => `b${i}=1`).join(" ") + ">")
        .ok,
    ).toBe(true);
    expect(outcome("<body>" + "<script>x</script>".repeat(5_000)).ok).toBe(true);
  });
});

describe("pages of 2 MB that make a parser slow or deep finish within the budget, read or refused", () => {
  const cap = 2_097_152;
  const attrs = (n: number) =>
    `<body ${Array.from({ length: n }, (_, i) => `a${i}=1`).join(" ")} class="postid-9">`;
  const bodies = () => {
    let h = "";
    for (let i = 0; h.length < cap; i++) h += `<body a${i}="1">`;
    return `<body class="postid-3">${h}`;
  };
  const PAGES: [string, () => string][] = [
    ["nested divs", () => "<div>".repeat(Math.floor(cap / 5))],
    ["nested divs closed", () => "<div>".repeat(200_000) + "</div>".repeat(200_000)],
    [
      "formatting elements that must be reconstructed",
      () => "<b><i><u><s>".repeat(Math.floor(cap / 12)) + "<p>x",
    ],
    ["repeated <body> tags with new attributes", bodies],
    ["one tag with 400,000 attributes", () => attrs(400_000)],
    ["one unterminated comment", () => `<body class="postid-4"><!--${"x".repeat(cap)}`],
    [
      "tables that foster-parent their content",
      () => "<table>" + "<tr><td><b>".repeat(Math.floor(cap / 11)),
    ],
    ["unclosed select and option", () => "<select>" + "<option>".repeat(Math.floor(cap / 8))],
    ["paragraphs", () => "<p>paragraph of ordinary text</p>".repeat(Math.floor(cap / 33))],
    ["one huge heading", () => `<h1>${"word ".repeat(Math.floor(cap / 5))}</h1>`],
    ["nested headings and forms", () => "<form>".repeat(50_000) + "<h1>".repeat(50_000)],
    ["a deeply nested svg title", () => "<svg>".repeat(100_000) + "<title>t"],
  ];
  it.each(PAGES)("%s", (_name, make) => {
    const r = outcome(make());
    expect(r.seconds).toBeLessThan(BUDGET);
    if (!r.ok) {
      expect(r.error).toBeInstanceOf(Error);
      expect(r.error).not.toBeInstanceOf(RangeError);
    }
  });
});

describe("containsText", () => {
  it("answers as `includes` for 40,000 seeded pairs over small alphabets", () => {
    let s2 = 7;
    const r = (n: number) => ((s2 = (Math.imul(s2, 1103515245) + 12345) >>> 0), (s2 >>> 16) % n);
    const word = (alphabet: string, max: number) =>
      Array.from({ length: 1 + r(max) }, () => alphabet[r(alphabet.length)]).join("");
    let hits = 0;
    for (let i = 0; i < 40_000; i++) {
      const alphabet = ["ab", "abc", "a", "ab\u00e9\u{1F600}"][r(4)] as string;
      const text = r(8) === 0 ? "" : word(alphabet, 30);
      const part =
        r(3) === 0
          ? text.slice(r(text.length + 1), r(text.length + 1) + 1 + r(5)) || "a"
          : word(alphabet, 6);
      const want = text.includes(part);
      if (want) hits++;
      expect(containsText(text, part), JSON.stringify([text, part])).toBe(want);
    }
    expect(hits).toBeGreaterThan(5_000);
    expect(hits).toBeLessThan(35_000);
  });

  it("is linear for text that nearly matches: 2 MB of 'a' against 100,000 'a' and a 'b'", () => {
    const t = timed(() => containsText("a".repeat(2_000_000), "a".repeat(100_000) + "b"));
    expect(t.out).toBe(false);
    expect(t.seconds).toBeLessThan(2);
    const u = timed(() => containsText("ab".repeat(1_000_000), "ab".repeat(50_000) + "c"));
    expect(u.out).toBe(false);
    expect(u.seconds).toBeLessThan(2);
    expect(containsText("a".repeat(2_000_000) + "b", "a".repeat(100_000) + "b")).toBe(true);
  });

  it("is linear where `includes` is not: 2 MB of 'a' against 50,000 'a', a 'b' and 50,000 'a'", () => {
    // String.prototype.includes takes about 75 seconds here (measured); the watchdog stops a slow search at 5 s
    const t = timed(
      () => containsText("a".repeat(2_000_000), "a".repeat(50_000) + "b" + "a".repeat(50_000)),
      5_000,
    );
    expect(t.out).toBe(false);
    expect(t.seconds).toBeLessThan(2);
    expect(
      containsText(
        "a".repeat(1_000_000) + "b" + "a".repeat(60_000),
        "a".repeat(50_000) + "b" + "a".repeat(50_000),
      ),
    ).toBe(true);
  });

  it("a part longer than the text is false, a part equal to it is true", () => {
    expect(containsText("abc", "abcd")).toBe(false);
    expect(containsText("abc", "abc")).toBe(true);
    expect(containsText("", "a")).toBe(false);
  });
});

/** A generated well-formed page: a tree of divs with headings and text, and what a reader must find. */
interface Gen {
  html: string;
  headings: string[];
}
let s = 20261225;
const rnd = (n: number) => ((s = (Math.imul(s, 1103515245) + 12345) >>> 0), (s >>> 16) % n);
function gen(depth: number, out: string[]): string {
  let html = "";
  for (let i = 0, n = rnd(4); i < n; i++) {
    const k = rnd(6);
    if (k === 0) {
      const t = `h${out.length}-${rnd(1000)}`;
      out.push(t);
      html += `<h1>${t}</h1>`;
    } else if (k === 1) html += `<p>text ${rnd(100)} &amp; more</p>`;
    else if (k === 2) html += `<!-- <h1>hidden ${rnd(9)}</h1> -->`;
    else if (k === 3) html += `<script>var s = "<h1>script ${rnd(9)}</h1>";</script>`;
    else if (k === 4) html += `<textarea><h1>area ${rnd(9)}</h1></textarea>`;
    else if (depth > 0) html += `<div class="c${rnd(5)}">${gen(depth - 1, out)}</div>`;
  }
  return html;
}
function page(): Gen {
  const headings: string[] = [];
  const title = `title ${rnd(1000)}`;
  headings.push(title);
  const inner = gen(1 + rnd(8), headings);
  const post = rnd(100000);
  return {
    html: `<!DOCTYPE html><html><head><title>${title}</title></head><body class="x postid-${post}  y\t z">${inner}</body></html>`,
    headings,
  };
}

describe("a body with no class, and a page with no body", () => {
  it.each([
    ["<body><h1>x</h1>", []],
    ["<body class=''><h1>x</h1>", []],
    ["<body class='  \t\n '><h1>x</h1>", []],
    ["<h1>x</h1>", []],
    ["", []],
    ["<body class='a'><body class='b'>", ["a"]],
    ["<body data-class='postid-1'>", []],
    ["<BODY CLASS='Postid-1  postid-2'>", ["Postid-1", "postid-2"]],
  ])("%j gives the class tokens %j", (html, tokens) => {
    expect(pageMarkers(html).bodyClasses).toEqual(tokens);
  });
});

describe("a seeded differential on well-formed pages", () => {
  it("1,500 pages: the headings are the generator's, in order; comments, scripts and textareas hold none; the body class is read", () => {
    for (let i = 0; i < 1_500; i++) {
      const g = page();
      const m = pageMarkers(g.html);
      expect(m.headings, g.html).toEqual(g.headings);
      expect(m.bodyClasses.length, g.html).toBe(4);
      expect(m.bodyClasses[0]).toBe("x");
      expect(m.bodyClasses[1]).toMatch(/^postid-\d+$/);
    }
  });
});
