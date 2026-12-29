// Large and deeply nested pages in the public check: read within fixed bounds of nodes and depth,
// the same markers as ever inside them, `unknown` past them, never an exception. Two sites.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { checkPublicPage, pageMarkers } from "../src/verify/index.js";
import { MAX_PAGE_DEPTH, MAX_PAGE_NODES, containsText } from "../src/verify/public.js";
import { startHttpsSite, testLookup } from "./https-site.js";

const KB = 1024;
const fill = (unit: string, bytes: number) => unit.repeat(Math.ceil(bytes / unit.length));
const LIMIT_MS = 5_000; // each takes well under one second

/** At most 256 KB each, and each past a bound of a page. */
const PAGES: [string, string][] = [
  ["open formatting elements", fill("<b>", 256 * KB)],
  ["paragraphs in formatting elements", fill("<p><b>", 256 * KB)],
  ["text and elements a table moves out", `<table>${fill("x<b>", 256 * KB)}`],
  ["open blocks", fill("<div>", 256 * KB)],
  ["headings in headings", `${fill("<h1><i>", 128 * KB)}${fill("x", 128 * KB)}`],
  [
    "formatting elements that differ",
    Array.from({ length: 1200 }, (_, i) => `<p><b a=${String(i)}>`).join(""),
  ],
];

let pages: Server;
let front: Awaited<ReturnType<typeof startHttpsSite>>;
const bodies = new Map<string, string>();
beforeAll(async () => {
  pages = createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(bodies.get(req.url ?? "") ?? "");
  });
  await new Promise<void>((r) => pages.listen(0, "127.0.0.1", r));
  front = await startHttpsSite(
    `http://127.0.0.1:${String((pages.address() as AddressInfo).port)}`,
    {
      "a.example": "a",
      "b.example": "b",
    },
  );
});
afterAll(async () => {
  await front.close();
  await new Promise((r) => pages.close(r));
});
const check = (host: string) =>
  checkPublicPage(
    front.url(host, "/page"),
    { postId: "1", title: "Hello" },
    {
      allowedHosts: new Set(["a.example", "b.example"]),
      devPrivateHosts: new Set(["a.example", "b.example"]),
      ca: front.ca,
      lookup: testLookup,
      env: { LEVYRAIL_ENV: "development" },
    },
    () => new Date("2027-03-04T10:00:00Z"),
  );

describe("a large, nested public page", () => {
  it.each(PAGES)(
    "%s: unknown, also with both markers in front",
    async (_name, html) => {
      const good = '<body class="postid-1"><h1>Hello</h1>';
      bodies.set("/a/page", good + html);
      bodies.set("/b/page", good);
      const start = performance.now();
      const [a, b] = [await check("a.example"), await check("b.example")];
      expect(performance.now() - start).toBeLessThan(LIMIT_MS);
      expect([a.result, a.evidence.error, a.evidence.markers]).toEqual([
        "unknown",
        "page_unreadable",
        undefined,
      ]);
      expect([b.result, b.evidence.error]).toEqual(["pass", null]);
    },
    60_000,
  );

  it("reads a page up to each bound, and none past it", () => {
    // <html>, <head>, <body> are nodes too, and <html>, <body> are open around the rest
    const flat = (n: number) => `<body class="x">${"<br>".repeat(n - 3)}`;
    const deep = (n: number) => `<body class="x">${"<div>".repeat(n - 2)}`;
    expect(pageMarkers(flat(MAX_PAGE_NODES)).bodyClasses).toEqual(["x"]);
    expect(() => pageMarkers(flat(MAX_PAGE_NODES + 1))).toThrow("too many nodes");
    expect(() => pageMarkers("<!---->".repeat(MAX_PAGE_NODES + 1))).toThrow("too many nodes");
    expect(pageMarkers(deep(MAX_PAGE_DEPTH)).bodyClasses).toEqual(["x"]);
    expect(() => pageMarkers(deep(MAX_PAGE_DEPTH + 1))).toThrow("nested too deep");
    // the depth is that of the open elements, not a count of all that were ever opened
    expect(pageMarkers(`<body class="x">${"<b><p></b></p>".repeat(5_000)}`).bodyClasses).toEqual([
      "x",
    ]);
  });

  it("headings: document order, each with all the text inside it, nested ones too", () => {
    const html =
      "<title>T</title><h1>a<div>b<h1>c<i>d</i></h1>e</div>f</h1>g<template><h1>no</h1></template>" +
      "<h1></h1><section><h1>last</h1></section>";
    expect(pageMarkers(html).headings).toEqual(["T", "abcdef", "cd", "", "last"]);
  });

  it("a title in a nested heading alone still counts", async () => {
    bodies.set("/a/page", '<body class="postid-1"><h1>x<div><h1> Hello </h1></div></h1>');
    bodies.set("/b/page", '<body class="postid-1"><h1>Hel<div><h2>lo</h2></div></h1>');
    expect((await check("a.example")).result).toBe("pass");
    expect((await check("b.example")).result).toBe("pass");
  });

  it("containsText answers as `includes`, and in one pass for text that nearly matches", () => {
    const words = (n: number, k: number) => {
      let w = "";
      for (let i = 0, x = n; i < k; i++, x = Math.floor(x / 2)) w += x % 2 === 0 ? "a" : "b";
      return w;
    };
    const differ: string[] = [];
    for (let len = 1; len <= 5; len++)
      for (let p = 0; p < 2 ** len; p++)
        for (let t = 0; t < 2 ** 9; t++) {
          const [text, part] = [words(t, 9), words(p, len)];
          if (containsText(text, part) !== text.includes(part)) differ.push(`${text} ${part}`);
        }
    expect(differ).toEqual([]);
    expect([containsText("ab", "abc"), containsText("é𝒳!", "𝒳"), containsText("", "a")]).toEqual([
      false,
      true,
      false,
    ]);
    const [text, half] = ["a".repeat(2 * KB * KB), "a".repeat(50_000)];
    const start = performance.now();
    expect(containsText(text, `${half}b${half}`)).toBe(false);
    expect(performance.now() - start).toBeLessThan(LIMIT_MS);
  }, 60_000);
});
