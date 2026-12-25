// WordPress shows a title in typographic form (`wptexturize`, `convert_chars` and
// `capital_P_dangit` on `the_title`): the public check still finds the title the action holds.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { checkPublicPage } from "../src/verify/index.js";
import { startHttpsSite, testLookup } from "./https-site.js";

/**
 * [site language, title of the action, what the functions of WordPress 6.8 make of it], with the
 * marks of that language's translation (Ubuntu's `wordpress-l10n` 6.4.3); the last set by hand.
 */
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
  ["el", "Don't panic", "Don’t panic"],
  ["el", "The \"best\" of 'both' worlds", "The «best» of “both” worlds"],
  ["el", "Launch - part 1 -- and --- more", "Launch – part 1 — and — more"],
  ["el", "A 2x4 board, 6' 2\" long", "A 2&#215;4 board, 6′ 2″ long"],
  ["el", "Rock 'n' roll of the '90s, 'tis", "Rock “n” roll of the ’90s, &#8217;tis"],
  ["el", "``quoted'' text", "«quoted» text"],
  ["el", 'Q&A: "now" or "later"?', "Q&#038;A: «now» or «later»?"],
  ["fi", "The \"best\" of 'both' worlds", "The &#8221;best&#8221; of &#8217;both&#8217; worlds"],
  [
    "fi",
    "Rock 'n' roll of the '90s, 'tis",
    "Rock &#8217;n&#8217; roll of the &#8217;90s, &#8217;tis",
  ],
  ["fi", "``quoted'' text", "&#8221;quoted&#8221; text"],
  ["fi", 'Q&A: "now" or "later"?', "Q&#038;A: &#8221;now&#8221; or &#8221;later&#8221;?"],
  ["fr_FR", "Don't panic", "Don&rsquo;t panic"],
  [
    "fr_FR",
    "The \"best\" of 'both' worlds",
    "The &laquo;&nbsp;best&nbsp;&raquo; of &lsquo;both&rsquo; worlds",
  ],
  ["fr_FR", "A 2x4 board, 6' 2\" long", "A 2&#215;4 board, 6&prime; 2&Prime; long"],
  [
    "fr_FR",
    "Rock 'n' roll of the '90s, 'tis",
    "Rock &lsquo;n&rsquo; roll of the &rsquo;90s, &#8217;tis",
  ],
  ["fr_FR", "``quoted'' text", "&laquo;&nbsp;quoted&nbsp;&raquo; text"],
  [
    "fr_FR",
    'Q&A: "now" or "later"?',
    "Q&#038;A: &laquo;&nbsp;now&nbsp;&raquo; or &laquo;&nbsp;later&nbsp;&raquo;?",
  ],
  ["ru_RU", "The \"best\" of 'both' worlds", "The &#171;best&#187; of &#8216;both&#8217; worlds"],
  ["ru_RU", "Launch - part 1 -- and --- more", "Launch &#8212; part 1 &#8212; and &#8212; more"],
  ["ru_RU", "``quoted'' text", "&#171;quoted&#187; text"],
  ["ru_RU", 'Q&A: "now" or "later"?', "Q&#038;A: &#171;now&#187; or &#171;later&#187;?"],
  ["sr_RS", "The \"best\" of 'both' worlds", "The &#8222;best&#8220; of &#8216;both&#8217; worlds"],
  ["sr_RS", "``quoted'' text", "&#8222;quoted&#8220; text"],
  ["sr_RS", 'Q&A: "now" or "later"?', "Q&#038;A: &#8222;now&#8220; or &#8222;later&#8220;?"],
  ["he_IL", "Don't panic", "Don't panic"],
  ["he_IL", "The \"best\" of 'both' worlds", "The &quot;best&quot; of 'both' worlds"],
  ["he_IL", "A 2x4 board, 6' 2\" long", "A 2&#215;4 board, 6' 2&quot; long"],
  ["he_IL", "Rock 'n' roll of the '90s, 'tis", "Rock 'n' roll of the '90s, &#8217;tis"],
  ["he_IL", "``quoted'' text", "&quot;quoted&quot; text"],
  ["he_IL", 'Q&A: "now" or "later"?', "Q&#038;A: &quot;now&quot; or &quot;later&quot;?"],
  ["marks of „a“ ‚b‘", "The \"best\" of 'both' worlds", "The „best“ of ‚both‘ worlds"],
  [
    "marks of „a“ ‚b‘",
    "Rock 'n' roll of the '90s, 'tis",
    "Rock ‚n‘ roll of the &#8217;90s, &#8217;tis",
  ],
  ["marks of „a“ ‚b‘", "``quoted'' text", "„quoted“ text"],
  ["marks of „a“ ‚b‘", 'Q&A: "now" or "later"?', "Q&#038;A: „now“ or „later“?"],
  ["en", "the dogs’''", "the dogs’&#8221;"],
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
      ["Re-sign the contract", "Resign the contract"],
    ] as const)
      expect(await check(title, shown), title).toEqual(["unknown", false]);
  });

  it("still fails for another post with the same title", async () => {
    expect(await check("Don't panic", "Don&#8217;t panic", "8")).toEqual(["fail", true]);
  });
});
