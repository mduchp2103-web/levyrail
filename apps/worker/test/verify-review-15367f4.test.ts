// LEV-003c: the two blocking findings of the Codex review of #110 at 15367f4.
// 1. The identity marker is the class of the body element as a browser parses the page.
// 2. The guarded public check fetches the real permalink (query routing included); stored
//    evidence keeps origin and path only.
import type { CmsPost, CmsReader } from "@levyrail/contracts";
import { startWordPressFake } from "@levyrail/wordpress-fake";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkPublicPage, pageMarkers, restReadback } from "../src/verify/index.js";
import { startHttpsSite, testLookup } from "./https-site.js";

let fake: Awaited<ReturnType<typeof startWordPressFake>>;
let front: Awaited<ReturnType<typeof startHttpsSite>>;
const now = () => new Date("2027-03-04T10:00:00Z");

beforeAll(async () => {
  fake = await startWordPressFake({
    sites: [
      { id: "a", username: "u", applicationPassword: "p", posts: [{ id: 1 }] },
      { id: "b", username: "u", applicationPassword: "p", posts: [{ id: 1 }] },
    ],
  });
  front = await startHttpsSite(fake.siteUrl("a").replace(/\/a$/, ""), {
    "a.example": "a",
    "b.example": "b",
  });
});
afterAll(async () => {
  await front.close();
  await fake.close();
});

const opts = () => ({
  allowedHosts: new Set(["a.example"]),
  devPrivateHosts: new Set(["a.example"]),
  ca: front.ca,
  lookup: testLookup,
  env: { LEVYRAIL_ENV: "development" },
});

describe("identity marker from the parsed body element", () => {
  it("body-like text in a comment, script, textarea or template is not the body: UNKNOWN", async () => {
    const r = await checkPublicPage(
      front.url("a.example", "/body-lookalikes"),
      { postId: "1", title: "Title" },
      opts(),
      now,
    );
    expect([r.result, r.evidence.markers]).toEqual([
      "unknown",
      { postid_class: false, title: true },
    ]);
  });

  it("parsing: only the real body element's class counts; headings are element text", () => {
    const cases: [string, string[]][] = [
      ['<!-- <body class="postid-1"> --><body class="home">', ["home"]],
      ["<body><script>'<body class=\"postid-1\">'</script></body>", []],
      ['<body><textarea><body class="postid-1"></textarea></body>', []],
      ['<body><template><body class="postid-1"></template></body>', []],
      ['<p>no body tag</p><div class="postid-1"></div>', []],
      ['<body class="single\tpostid-12\nx">', ["single", "postid-12", "x"]],
    ];
    expect(cases.map(([html]) => pageMarkers(html).bodyClasses)).toEqual(
      cases.map(([, want]) => want),
    );
    expect(
      pageMarkers("<title>A &amp; B</title><h1>Big <em>news</em></h1><p><!-- <h1>x</h1> --></p>")
        .headings,
    ).toEqual(["A & B", "Big news"]);
  });
});

describe("query-routed permalink", () => {
  const site = { id: "s", baseUrl: "https://a.example", credentialRef: "r" };
  const reader = (link: string): CmsReader => ({
    readPost: () =>
      Promise.resolve({
        postId: "7",
        status: "publish",
        version: "v",
        title: "Title",
        content: "C",
        link,
      } satisfies CmsPost),
  });

  it("reaches the intended post; no query, fragment or userinfo in stored evidence", async () => {
    const link = front.url("a.example", "/?p=7&preview_token=s3cret#frag");
    const rest = await restReadback(reader(link), site, "7", { title: "Title", content: "C" }, now);
    expect(rest.outcome.result).toBe("pass");
    expect(rest.permalink).toBe(link);
    expect(rest.outcome.evidence.link).toBe(front.url("a.example", "/"));
    if (rest.permalink === null) throw new Error("no permalink");
    const pub = await checkPublicPage(rest.permalink, { postId: "7", title: "Title" }, opts(), now);
    expect([pub.result, pub.evidence.markers]).toEqual([
      "pass",
      { postid_class: true, title: true },
    ]);
    const stored = JSON.stringify([rest.outcome.evidence, pub.evidence]);
    for (const secret of ["s3cret", "p=7", "#frag", "?"]) expect(stored).not.toContain(secret);
  });

  it("the guards still apply to the real permalink: userinfo or another host is refused", async () => {
    for (const link of [
      front.url("a.example", "/?p=7").replace("https://", "https://u:pw@"),
      front.url("b.example", "/?p=7"),
    ]) {
      const rest = await restReadback(
        reader(link),
        site,
        "7",
        { title: "Title", content: "C" },
        now,
      );
      if (rest.permalink === null) throw new Error("no permalink");
      const pub = await checkPublicPage(
        rest.permalink,
        { postId: "7", title: "Title" },
        opts(),
        now,
      );
      expect([pub.result, pub.evidence.error]).toEqual(["unknown", "blocked_host"]);
      expect(JSON.stringify(pub.evidence)).not.toContain("pw@");
    }
  });
});
