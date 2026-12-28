// T6-2, T6-3 and T6-5: what a check must not pass (hard rule 6), and no test held. A read-back of a post
// that is not published, or of another post, with the approved text; and a public page whose only match
// is the post id, for a title of nothing but spaces. Two sites.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { CmsPost, CmsReader } from "@levyrail/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkPublicPage, restReadback } from "../src/verify/index.js";
import { startHttpsSite, testLookup } from "./https-site.js";

const now = () => new Date("2027-03-04T10:00:00Z");

describe.each(["a.example", "b.example"])("rest_readback of %s", (host) => {
  const post: CmsPost = {
    postId: "7",
    status: "publish",
    version: "v2",
    title: "Title",
    content: "Hello",
    link: `https://${host}/title/`,
  };
  const read = async (over: Partial<CmsPost>) => {
    const reader: CmsReader = { readPost: () => Promise.resolve({ ...post, ...over }) };
    const site = { id: host, baseUrl: `https://${host}`, credentialRef: "r" };
    const r = await restReadback(reader, site, "7", { title: "Title", content: "Hello" }, now);
    return { result: r.outcome.result, checks: r.outcome.evidence.checks, link: r.link };
  };

  it("passes the published post with the approved text", async () => {
    expect(await read({})).toEqual({
      result: "pass",
      checks: { post_id: true, published: true, content: true },
      link: `https://${host}/title/`,
    });
  });

  it.each(["draft", "private", "pending", "future", "trash"])(
    "fails a %s post with the approved text (T6-2)",
    async (status) => {
      expect(await read({ status })).toEqual({
        result: "fail",
        checks: { post_id: true, published: false, content: true },
        link: null,
      });
    },
  );

  it("fails another post with the approved text (T6-3)", async () => {
    for (const postId of ["8", "77", ""])
      expect(await read({ postId })).toEqual({
        result: "fail",
        checks: { post_id: false, published: true, content: true },
        link: null,
      });
  });
});

describe("the public page and a title of spaces (T6-5)", () => {
  let pages: Server;
  let front: Awaited<ReturnType<typeof startHttpsSite>>;
  beforeAll(async () => {
    pages = createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=UTF-8" });
      res.end('<title>Site</title><body class="single postid-7"><h1>Any heading</h1>');
    });
    await new Promise<void>((r) => pages.listen(0, "127.0.0.1", r));
    front = await startHttpsSite(
      `http://127.0.0.1:${String((pages.address() as AddressInfo).port)}`,
      { "a.example": "a", "b.example": "b" },
    );
  });
  afterAll(async () => {
    await front.close();
    await new Promise((r) => pages.close(r));
  });

  it.each(["a.example", "b.example"])("%s: the post id alone is unknown", async (host) => {
    const check = async (title: string) => {
      const r = await checkPublicPage(
        front.url(host, "/page"),
        { postId: "7", title },
        {
          allowedHosts: new Set([host]),
          devPrivateHosts: new Set([host]),
          ca: front.ca,
          lookup: testLookup,
          env: { LEVYRAIL_ENV: "development" },
        },
        now,
      );
      return [r.result, r.evidence.markers];
    };
    for (const title of ["  ", "\u00a0", "&nbsp;"])
      expect(await check(title)).toEqual(["unknown", { postid_class: true, title: false }]);
    expect(await check("Any heading")).toEqual(["pass", { postid_class: true, title: true }]);
  });
});
