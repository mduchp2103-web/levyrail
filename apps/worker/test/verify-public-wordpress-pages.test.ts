// Independent tester (C10): the public-URL check on pages shaped like a real WordPress block theme (header with a
// navigation list, a post title in <h1>, columns and groups nested a few levels, a comment list with threaded
// replies, a footer, inline <style>/<script>, entities in the title). The page reader has bounds (#2315): an
// ordinary page is far inside them and must still `pass`, a page for another post must `fail`, nothing in
// the markup may change that. Two sites (two tenants), real HTTPS front, real `boundedGet`.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { checkPublicPage } from "../src/verify/index.js";
import { startHttpsSite, testLookup } from "./https-site.js";

const nav = Array.from(
  { length: 40 },
  (_, i) => `<li class="wp-block-navigation-item"><a href="/p${i}"><span>Page ${i}</span></a></li>`,
).join("");
const group = (depth: number, inner: string): string =>
  depth === 0
    ? inner
    : `<div class="wp-block-group is-layout-flow"><div class="wp-block-columns"><div class="wp-block-column">${group(depth - 1, inner)}</div></div></div>`;
const comments = (depth: number, id = 1): string =>
  `<li class="comment depth-${depth}" id="comment-${id}"><article><div class="comment-author"><b class="fn">Reader ${id}</b></div><div class="comment-content"><p>Nice &amp; useful.</p></div></article>${depth < 10 ? `<ol class="children">${comments(depth + 1, id + 1)}</ol>` : ""}</li>`;

function wpPage(o: {
  postId: string;
  title: string;
  entityTitle: string;
  paragraphs?: number;
  nest?: number;
  threads?: number;
}): string {
  const paras = Array.from(
    { length: o.paragraphs ?? 40 },
    (_, i) =>
      `<p class="wp-block-paragraph">Paragraph ${i} with <strong>bold</strong>, <em>emphasis</em> and a <a href="/x${i}">link</a>.</p>`,
  ).join("\n");
  return `<!DOCTYPE html>
<html lang="en-US"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${o.entityTitle} &#8211; Example Site</title>
<link rel="stylesheet" href="/wp-content/themes/twentytwentyfive/style.css"><style id="global-styles-inline-css">body{--wp--preset--color--base:#fff}</style>
<script type="speculationrules">{"prefetch":[{"source":"document","where":{"and":[{"href_matches":"\\/*"}]}}]}</script>
</head>
<body class="wp-singular post-template-default single single-post postid-${o.postId} single-format-standard wp-embed-responsive wp-theme-twentytwentyfive">
<div class="wp-site-blocks"><header class="wp-block-template-part"><nav class="wp-block-navigation"><ul class="wp-block-navigation__container">${nav}</ul></nav></header>
<main class="wp-block-group"><h1 class="wp-block-post-title">${o.entityTitle}</h1>
<div class="entry-content wp-block-post-content">${group(o.nest ?? 6, paras)}</div>
<ol class="commentlist">${Array.from({ length: o.threads ?? 3 }, (_, i) => comments(0, i * 20 + 1)).join("")}</ol></main>
<footer class="wp-block-template-part"><p>&copy; Example</p></footer></div>
<script id="wp-block-template-skip-link-js-after">document.write("<h1>not a heading</h1>");</script></body></html>`;
}

const pages = new Map<string, string>();
let server: Server;
let front: Awaited<ReturnType<typeof startHttpsSite>>;
beforeAll(async () => {
  server = createServer((req, res) => {
    const html =
      pages.get((req.url ?? "").replace(/^\/[ab](?=\/)/, "")) ?? "<html><body>none</body></html>";
    res.writeHead(200, { "Content-Type": "text/html; charset=UTF-8" });
    res.end(html);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  front = await startHttpsSite(
    `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`,
    { "a.example": "a", "b.example": "b" },
  );
});
afterAll(async () => {
  await front.close();
  await new Promise((r) => server.close(r));
});

const check = (host: string, path: string, expected: { postId: string; title: string }) =>
  checkPublicPage(
    front.url(host, path),
    expected,
    {
      allowedHosts: new Set([host]),
      devPrivateHosts: new Set([host]),
      ca: front.ca,
      lookup: testLookup,
      env: { LEVYRAIL_ENV: "development" },
    },
    () => new Date("2027-03-04T10:00:00Z"),
  );

describe.each(["a.example", "b.example"])("%s", (host) => {
  it.each([
    ["Launch notes", "Launch notes"],
    ["Q&amp;A: it&#8217;s ready", "Q&A: it’s ready"],
    ["Tom &amp; Jerry&#8217;s &#8220;launch&#8221;", "Tom & Jerry’s “launch”"],
    ["Caf&eacute; r&#233;sum&eacute;", "Café résumé"],
  ])(
    "an ordinary post %j: pass for its own id and title, fail for another id",
    async (entityTitle, title) => {
      const own = `/${host}/own-${entityTitle.length}`;
      pages.set(own, wpPage({ postId: "42", title, entityTitle }));
      const r = await check(host, own, { postId: "42", title });
      expect([
        r.result,
        r.evidence.error,
        (r.evidence.markers as { postid_class: unknown }).postid_class,
      ]).toEqual(["pass", null, true]);
      const other = await check(host, own, { postId: "43", title });
      expect(other.result).toBe("fail");
      const wrongTitle = await check(host, own, { postId: "42", title: `${title} (draft)` });
      expect(wrongTitle.result).toBe("unknown");
    },
  );

  // WordPress turns plain punctuation of a title into typographic characters when it shows the page
  // (`wptexturize`): ' between letters -> &#8217;, a quoted word -> &#8220;..&#8221;, " - " -> " &#8211; ",
  // "--" -> &#8212;, "..." -> &#8230;, (tm) -> &#8482;, 2x4 -> 2&#215;4, 5' 10" -> primes, Wordpress -> WordPress.
  // The post title the agent proposed is plain text.
  it.each([
    ["Don't panic", "Don&#8217;t panic"],
    ["My post - part 1", "My post &#8211; part 1"],
    ['The "launch" notes', "The &#8220;launch&#8221; notes"],
    ["Wait... what", "Wait&#8230; what"],
    ["Yes -- really", "Yes &#8212; really"],
    ["Room 2x4", "Room 2&#215;4"],
    ["Acme (tm) 2027", "Acme &#8482; 2027"],
    ["Rock 'n' roll", "Rock &#8217;n&#8217; roll"],
    ["The '90s", "The &#8217;90s"],
    ["Single 'quoted' word", "Single &#8216;quoted&#8217; word"],
    ["Wordpress themes", "WordPress themes"],
    ["5' 10\" tall", "5&#8242; 10&#8243; tall"],
    ["Em --- dash", "Em &#8212; dash"],
    ["Q&A - it's ready", "Q&amp;A &#8211; it&#8217;s ready"],
  ])(
    "a plain title %j shown by WordPress as %j still passes the public check",
    async (title, shown) => {
      const p = `/${host}/texturized-${shown.length}`;
      pages.set(p, wpPage({ postId: "11", title, entityTitle: shown }));
      const r = await check(host, p, { postId: "11", title });
      expect(r.result).toBe("pass");
    },
  );

  it("a long post with 400 paragraphs, 12 nested groups and 6 threads of replies 10 deep still passes, fast", async () => {
    const p = `/${host}/long`;
    pages.set(
      p,
      wpPage({
        postId: "7",
        title: "Long one",
        entityTitle: "Long one",
        paragraphs: 400,
        nest: 12,
        threads: 6,
      }),
    );
    const t = Date.now();
    const r = await check(host, p, { postId: "7", title: "Long one" });
    expect(r.result).toBe("pass");
    expect(Date.now() - t).toBeLessThan(3_000);
    expect((r.evidence as { body_bytes: number }).body_bytes).toBeGreaterThan(50_000);
  });

  it("the heading that a script writes is not a heading, and a title only in a script does not pass", async () => {
    const p = `/${host}/script-title`;
    pages.set(p, wpPage({ postId: "9", title: "x", entityTitle: "Real title" }));
    expect((await check(host, p, { postId: "9", title: "not a heading" })).result).toBe("unknown");
    expect((await check(host, p, { postId: "9", title: "Real title" })).result).toBe("pass");
  });

  it("a page past the bounds is unknown with a closed reason, never a pass and never an error", async () => {
    const p = `/${host}/huge`;
    pages.set(
      p,
      wpPage({ postId: "5", title: "Huge", entityTitle: "Huge" }).replace(
        "</main>",
        `${"<i></i>".repeat(110_000)}</main>`,
      ),
    );
    const r = await check(host, p, { postId: "5", title: "Huge" });
    expect(r.result).toBe("unknown");
    expect(r.evidence).toMatchObject({ error: "page_unreadable" });
    const deep = `/${host}/deep`;
    pages.set(deep, wpPage({ postId: "5", title: "Deep", entityTitle: "Deep", nest: 400 }));
    const d = await check(host, deep, { postId: "5", title: "Deep" });
    expect(d.result).toBe("unknown");
    expect(d.evidence).toMatchObject({ error: "page_unreadable" });
  });
});
