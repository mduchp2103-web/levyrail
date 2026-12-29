// Independent tester (C10): what the public-URL check pins about the post itself, on a page shaped like WordPress
// output (follow-up to the independent review of verify-public-wordpress-pages.test.ts, which pinned `pass` for
// the right post and `fail` only for one post id with the same title). Here: another post with another title is
// `fail`, the id is matched exactly (not as a prefix, suffix or part of another class), a page without a
// `postid-` class never passes, the evidence behind `pass` is the real one (hash of the served bytes, final URL,
// markers), and a page near the reader's two bounds still passes. Two sites with their own posts, real HTTPS front,
// real `boundedGet`.
import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { checkPublicPage } from "../src/verify/index.js";
import { startHttpsSite, testLookup } from "./https-site.js";

const page = (o: { bodyClass: string; title: string; after?: string }): string =>
  `<!DOCTYPE html><html lang="en-US"><head><meta charset="UTF-8"><title>${o.title} &#8211; Site</title></head>
<body class="${o.bodyClass}"><main><h1 class="wp-block-post-title">${o.title}</h1>${o.after ?? ""}</main></body></html>
`;

const pages = new Map<string, string>();
const served = new Map<string, Buffer>();
let server: Server;
let front: Awaited<ReturnType<typeof startHttpsSite>>;
beforeAll(async () => {
  server = createServer((req, res) => {
    const key = (req.url ?? "").replace(/^\/[ab](?=\/)/, "");
    const html = Buffer.from(pages.get(key) ?? "<html><body>none</body></html>");
    served.set(key, html);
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

// each site has its own post, so a result cannot come from the other site's content
const SITES = [
  { host: "a.example", id: "42", title: "Notes of site A" },
  { host: "b.example", id: "77", title: "Notes of site B" },
] as const;

describe.each(SITES)("$host", ({ host, id, title }) => {
  const own = (extra = "") =>
    `post-template-default single single-post postid-${id}${extra} wp-embed-responsive`;
  const put = (name: string, bodyClass: string, t: string = title, after?: string) => {
    const p = `/${host}/${name}`;
    pages.set(p, page({ bodyClass, title: t, ...(after === undefined ? {} : { after }) }));
    return p;
  };

  it("another post with another title is `fail`, not `unknown`", async () => {
    const p = put("other", own());
    const r = await check(host, p, { postId: `${id}1`, title: "A different post" });
    expect(r.result).toBe("fail");
    expect((r.evidence.markers as { postid_class: unknown }).postid_class).toBe("other");
  });

  it("the post id is matched whole: not as a prefix, a suffix or a part of another class", async () => {
    const p = put("exact", own());
    expect((await check(host, p, { postId: id.slice(0, 1), title })).result).toBe("fail"); // a prefix of the id
    expect((await check(host, p, { postId: id.slice(1), title })).result).toBe("fail"); // its tail
    const longer = put("longer", `single postid-${id}1`);
    expect((await check(host, longer, { postId: id, title })).result).toBe("fail"); // the page is for a longer id
    const glued = put("glued", `single postid-${id}x`);
    expect((await check(host, glued, { postId: id, title })).result).toBe("unknown");
    const prefixed = put("prefixed", `single x-postid-${id}`);
    expect((await check(host, prefixed, { postId: id, title })).result).toBe("unknown");
  });

  it("a post class that is among others, or a wrong title with the right id, is judged on its own", async () => {
    const two = put("two", `single postid-43 postid-${id}`);
    expect((await check(host, two, { postId: id, title })).result).toBe("pass"); // today's behaviour (WordPress prints one id), not a rule: a stricter check later is a change, not a break
    const own1 = put("own1", own());
    const r = await check(host, own1, { postId: id, title: "A title that is not on the page" });
    expect([r.result, (r.evidence.markers as { title: unknown }).title]).toEqual([
      "unknown",
      false,
    ]);
  });

  it("a page without a post class never passes, whatever its title", async () => {
    const p = put("no-class", "single single-post wp-embed-responsive");
    const r = await check(host, p, { postId: id, title });
    expect(r.result).toBe("unknown");
    expect((r.evidence.markers as { postid_class: unknown }).postid_class).toBe(false);
  });

  it("the evidence behind a pass is the real read of a UTF-8 page: hash of the served bytes, final URL, markers", async () => {
    const p = put("evidence", own(), `${title} café – “quoted”`, "<p>éè 你好</p>\n\n");
    const r = await check(host, p, { postId: id, title: `${title} café` });
    expect(r.result).toBe("pass");
    const key = p.replace(/^\/[ab](?=\/)/, "");
    expect(r.evidence.body_sha256).toBe(
      createHash("sha256")
        .update(served.get(key) ?? "")
        .digest("hex"),
    );
    expect(r.evidence.final_url).toBe(front.url(host, p));
    expect(r.evidence.markers).toEqual({ postid_class: true, title: true });
  });

  it("a page deep and wide, 900 open elements and 95,000 nodes, inside both bounds (1,000 and 100,000 today), still passes", async () => {
    const deep = put("deep", own(), title, `${"<div>".repeat(900)}x${"</div>".repeat(900)}`);
    expect((await check(host, deep, { postId: id, title })).result).toBe("pass");
    const wide = put("wide", own(), title, "<i></i>".repeat(95_000));
    expect((await check(host, wide, { postId: id, title })).result).toBe("pass");
  }, 60_000);
});
