// WordPress shows a title in typographic form (`wptexturize`, `convert_chars` and
// `capital_P_dangit` on `the_title`): the public check still finds the title the action holds.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { checkPublicPage } from "../src/verify/index.js";
import { startHttpsSite, testLookup } from "./https-site.js";

/** [site language, title of the action, what the functions of WordPress 6.8 make of it] */
const SHOWN: [string, string, string][] = [
  ["en", "Don't panic", "Don&#8217;t panic"],
  ["en", "The \"best\" of 'both' worlds", "The &#8220;best&#8221; of &#8216;both&#8217; worlds"],
  ["en", "Launch - part 1 -- and --- more", "Launch &#8211; part 1 &#8212; and &#8212; more"],
  ["en", "Wait... what", "Wait&#8230; what"],
  ["en", "Acme (tm) and (c) 2026", "Acme &#8482; and (c) 2026"],
  ["en", "A 2x4 board, 6' 2\" long", "A 2&#215;4 board, 6&#8242; 2&#8243; long"],
  [
    "en",
    "Rock 'n' roll of the '90s, 'tis",
    "Rock &#8216;n&#8217; roll of the &#8217;90s, &#8217;tis",
  ],
  ["en", "Wordpress & friends", "WordPress &#038; friends"],
  ["en", "``quoted'' text", "&#8220;quoted&#8221; text"],
  ["en", 'Q&A: "now" or "later"?', "Q&#038;A: &#8220;now&#8221; or &#8220;later&#8221;?"],
  ["en", "the dogs’''", "the dogs’&#8221;"],
  ["de", "The \"best\" of 'both' worlds", "The &#8222;best&#8220; of &#8218;both&#8216; worlds"],
  [
    "de",
    "Rock 'n' roll of the '90s, 'tis",
    "Rock &#8218;n&#8216; roll of the &#8217;90s, &#8217;tis",
  ],
  ["de", "``quoted'' text", "&#8222;quoted&#8220; text"],
  ["de", 'Q&A: "now" or "later"?', "Q&#038;A: &#8222;now&#8220; or &#8222;later&#8220;?"],
  ["pl", "The \"best\" of 'both' worlds", "The &#8222;best&#8221; of &#8218;both&#8217; worlds"],
  [
    "pl",
    "Rock 'n' roll of the '90s, 'tis",
    "Rock &#8218;n&#8217; roll of the &#8217;90s, &#8217;tis",
  ],
  ["pl", "``quoted'' text", "&#8222;quoted&#8221; text"],
  ["pl", 'Q&A: "now" or "later"?', "Q&#038;A: &#8222;now&#8221; or &#8222;later&#8221;?"],
  [
    "fr",
    "The \"best\" of 'both' worlds",
    "The &#171;&nbsp;best&nbsp;&#187; of &#8216;both&#8217; worlds",
  ],
  ["fr", "``quoted'' text", "&#171;&nbsp;quoted&nbsp;&#187; text"],
  [
    "fr",
    'Q&A: "now" or "later"?',
    "Q&#038;A: &#171;&nbsp;now&nbsp;&#187; or &#171;&nbsp;later&nbsp;&#187;?",
  ],
];

let html = "";
let pages: Server;
let front: Awaited<ReturnType<typeof startHttpsSite>>;
beforeAll(async () => {
  pages = createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=UTF-8" });
    res.end(html);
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

describe.each(["a.example", "b.example"])("%s", (host) => {
  const check = async (title: string, shown: string, id = "7") => {
    html = `<title>${shown} &#8211; Site</title><body class="single postid-${id}"><h1>${shown}</h1>`;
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
      () => new Date("2027-03-04T10:00:00Z"),
    );
    return [r.result, (r.evidence.markers as { title: boolean }).title];
  };

  it.each(SHOWN)("%s: finds %s", async (_language, title, shown) => {
    expect(await check(title, shown)).toEqual(["pass", true]);
  });

  it("finds a title the site shows as it was written", async () => {
    for (const [, title] of SHOWN)
      expect(await check(title, title.replaceAll("&", "&amp;"))).toEqual(["pass", true]);
  });

  it("does not take another title for it", async () => {
    for (const [title, shown] of [
      ["Don't panic", "Don&#8217;t worry"],
      ["Don't panic", "Dont panic"],
      ["Launch - part 1", "Launch &#8211; part 2"],
      ["Launch - part 1", "Launch part 1"],
      ["Wait... what", "Wait what"],
      ['The "best" one', "The best one"],
      ["Acme (tm)", "Acme"],
      ["A 2x4 board", "A 24 board"],
      ["wordpress", "WordPress"],
    ] as const)
      expect(await check(title, shown), title).toEqual(["unknown", false]);
  });

  it("still fails for another post with the same title", async () => {
    expect(await check("Don't panic", "Don&#8217;t panic", "8")).toEqual(["fail", true]);
  });
});
