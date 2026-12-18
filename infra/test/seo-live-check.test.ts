// Weekly live-site check (docs/marketing/seo-automation.md §1.1): infra/seo/live-check.ts against a
// fake origin. The first test serves the real landing files, so the script and the repository tests
// (landing-meta.test.ts) cannot drift apart: what is on `main` must pass here. The others break one
// rule at a time. Two-tenant data: N/A (public static pages, no tenant data).
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  checkSite,
  internalLinks,
  main,
  MAX_PAGES,
  type Fetch,
  type Finding,
} from "../seo/live-check.js";

const ORIGIN = "https://levyrail.example";
const dir = resolve(import.meta.dirname, "../landing/public");

type Site = Record<string, { status?: number; body?: string }>;

const fakeFetch = (site: Site, calls: string[] = []): Fetch => {
  return (url, init) => {
    calls.push(`${url} ${init.redirect}`);
    const entry = site[url.replace(ORIGIN, "") || "/"];
    const status = entry?.status ?? 404;
    return Promise.resolve({
      status,
      headers: { get: () => null },
      text: () => Promise.resolve(entry?.body ?? ""),
    });
  };
};

const page = (o: {
  title?: string;
  desc?: string;
  canonical?: string;
  ld?: string;
  links?: string[];
}): string => `<!doctype html><html><head>
${o.title === undefined ? "" : `<title>${o.title}</title>`}
${o.desc === undefined ? "" : `<meta name="description" content="${o.desc}">`}
${o.canonical === undefined ? "" : `<link rel="canonical" href="${o.canonical}">`}
${o.ld === undefined ? "" : `<script type="application/ld+json">${o.ld}</script>`}
</head><body>${(o.links ?? []).map((l) => `<a href="${l}">x</a>`).join("")}</body></html>`;

const DESC = "A description that is long enough to pass the seventy character lower bound easily.";
const good = (path: string, links: string[], n: string): string =>
  page({
    title: `Page ${n} · Levyrail`,
    desc: `${DESC} ${n}`,
    canonical: `${ORIGIN}${path}`,
    ld: '{"@context":"https://schema.org","@type":"WebPage"}',
    links,
  });

const sitemap = (paths: string[]): string =>
  `<urlset>${paths.map((p) => `<url><loc>${ORIGIN}${p}</loc></url>`).join("")}</urlset>`;

/** A healthy two-page site; a test overrides one entry. */
const healthy = (over: Site = {}): Site => ({
  "/sitemap.xml": { status: 200, body: sitemap(["/", "/a"]) },
  "/": { status: 200, body: good("/", ["/a"], "home") },
  "/a": { status: 200, body: good("/a", ["/"], "a") },
  ...over,
});

const checks = (findings: readonly Finding[]): string[] => findings.map((f) => f.check);

describe("live site check", () => {
  it("passes on the landing files as they are on main", async () => {
    const files = readdirSync(dir).filter((f) => f.endsWith(".html"));
    const site: Site = {
      "/sitemap.xml": {
        status: 200,
        body: readFileSync(resolve(dir, "sitemap.xml"), "utf8").replaceAll(
          "https://levyrail.com",
          ORIGIN,
        ),
      },
    };
    for (const f of files) {
      const body = readFileSync(resolve(dir, f), "utf8").replaceAll("https://levyrail.com", ORIGIN);
      site[f === "index.html" ? "/" : `/${f.replace(/\.html$/, "")}`] = { status: 200, body };
    }
    // The static host serves other files too (css, images, text); a link to one must answer 200.
    for (const f of readdirSync(dir).filter((x) => !x.endsWith(".html") && x !== "sitemap.xml"))
      site[`/${f}`] = { status: 200, body: "" };
    const report = await checkSite(fakeFetch(site), ORIGIN);
    expect(report.findings).toEqual([]);
    expect(report.checked).toBeGreaterThan(20);
  });

  it("a healthy site has no findings and every request is made without following redirects", async () => {
    const calls: string[] = [];
    const report = await checkSite(fakeFetch(healthy(), calls), ORIGIN);
    expect(report).toEqual({ origin: ORIGIN, checked: 2, findings: [] });
    expect(calls.every((c) => c.endsWith(" manual"))).toBe(true);
  });

  it("an unreadable sitemap is a finding and nothing else is fetched", async () => {
    const calls: string[] = [];
    const report = await checkSite(fakeFetch({}, calls), ORIGIN);
    expect(report.checked).toBe(0);
    expect(checks(report.findings)).toEqual(["sitemap"]);
    expect(calls).toHaveLength(1);
  });

  it("a page that does not answer 200 is a finding", async () => {
    const report = await checkSite(fakeFetch(healthy({ "/a": { status: 404 } })), ORIGIN);
    expect(report.findings).toContainEqual({ check: "status", page: "/a", detail: "status 404" });
  });

  it("a redirect from a sitemap address is a finding (it must be served, not redirected)", async () => {
    const report = await checkSite(fakeFetch(healthy({ "/a": { status: 301 } })), ORIGIN);
    expect(report.findings).toContainEqual({ check: "status", page: "/a", detail: "status 301" });
  });

  it("two titles, no title and a description out of range are each reported", async () => {
    const two = good("/a", ["/"], "a").replace("</head>", "<title>Again</title></head>");
    const none = page({ desc: `${DESC} b`, canonical: `${ORIGIN}/b`, links: ["/"] });
    const short = page({ title: "S · Levyrail", desc: "too short", canonical: `${ORIGIN}/c` });
    const site = healthy({
      "/sitemap.xml": { status: 200, body: sitemap(["/", "/a", "/b", "/c"]) },
      "/": { status: 200, body: good("/", ["/a", "/b", "/c"], "home") },
      "/a": { status: 200, body: two },
      "/b": { status: 200, body: none },
      "/c": { status: 200, body: short },
    });
    const { findings } = await checkSite(fakeFetch(site), ORIGIN);
    expect(findings).toContainEqual({ check: "title", page: "/a", detail: "2 <title> elements" });
    expect(findings).toContainEqual({ check: "title", page: "/b", detail: "0 <title> elements" });
    expect(findings.some((f) => f.check === "description" && f.page === "/c")).toBe(true);
  });

  it("a description of 160 characters passes and 161 fails; 70 passes and 69 fails", async () => {
    const run = async (len: number) => {
      const desc = "d".repeat(len);
      const site = healthy({
        "/a": {
          status: 200,
          body: page({
            title: "A · Levyrail",
            desc,
            canonical: `${ORIGIN}/a`,
            links: ["/"],
          }),
        },
      });
      return (await checkSite(fakeFetch(site), ORIGIN)).findings.filter(
        (f) => f.check === "description",
      );
    };
    expect(await run(70)).toEqual([]);
    expect(await run(160)).toEqual([]);
    expect(await run(69)).toHaveLength(1);
    expect(await run(161)).toHaveLength(1);
  });

  it("the same title or description on two pages is reported on the second", async () => {
    const dupe = good("/a", ["/"], "home"); // same description suffix as the home page
    const site = healthy({
      "/a": {
        status: 200,
        body: dupe.replace("Page home", "Page home").replace("a</title>", "a</title>"),
      },
    });
    const { findings } = await checkSite(fakeFetch(site), ORIGIN);
    expect(findings).toContainEqual({
      check: "unique",
      page: "/a",
      detail: "same title as /",
    });
    expect(findings).toContainEqual({
      check: "unique",
      page: "/a",
      detail: "same description as /",
    });
  });

  it("a canonical that is not the page's own address, or missing, is reported", async () => {
    const wrong = good("/a", ["/"], "a").replace(`${ORIGIN}/a`, `${ORIGIN}/other`);
    const absent = good("/", ["/a"], "home").replace(/<link rel="canonical"[^>]*>/, "");
    const site = healthy({
      "/a": { status: 200, body: wrong },
      "/": { status: 200, body: absent },
    });
    const { findings } = await checkSite(fakeFetch(site), ORIGIN);
    expect(findings).toContainEqual({
      check: "canonical",
      page: "/a",
      detail: "canonical is not the page's own address",
    });
    expect(findings).toContainEqual({
      check: "canonical",
      page: "/",
      detail: "0 canonical links",
    });
  });

  it.each([
    ["not JSON", "{oops", "block 1 is not valid JSON"],
    ["no @type", '{"@context":"https://schema.org"}', "block 1 lacks @context or @type"],
    ["no @context", '{"@type":"WebPage"}', "block 1 lacks @context or @type"],
    ["a scalar", "5", "block 1 lacks @context or @type"],
  ])("JSON-LD that is %s is reported", async (_name, ld, detail) => {
    const body = page({
      title: "A · Levyrail",
      desc: `${DESC} a`,
      canonical: `${ORIGIN}/a`,
      ld,
      links: ["/"],
    });
    const { findings } = await checkSite(
      fakeFetch(healthy({ "/a": { status: 200, body } })),
      ORIGIN,
    );
    expect(findings).toContainEqual({ check: "json_ld", page: "/a", detail });
  });

  it("an @graph block is accepted", async () => {
    const body = page({
      title: "A · Levyrail",
      desc: `${DESC} a`,
      canonical: `${ORIGIN}/a`,
      ld: '{"@context":"https://schema.org","@graph":[{"@type":"WebPage"}]}',
      links: ["/"],
    });
    const { findings } = await checkSite(
      fakeFetch(healthy({ "/a": { status: 200, body } })),
      ORIGIN,
    );
    expect(findings).toEqual([]);
  });

  it("an internal link that answers 404 is reported with the page it is linked from", async () => {
    const site = healthy({ "/": { status: 200, body: good("/", ["/a", "/gone"], "home") } });
    const { findings } = await checkSite(fakeFetch(site), ORIGIN);
    expect(findings).toContainEqual({
      check: "link",
      page: "/gone",
      detail: "status 404, linked from /",
    });
  });

  it("an internal link that redirects is not a finding; one that fails to connect is", async () => {
    const site = healthy({
      "/": { status: 200, body: good("/", ["/a", "/moved"], "home") },
      "/moved": { status: 308 },
    });
    expect((await checkSite(fakeFetch(site), ORIGIN)).findings).toEqual([]);
    const throwing: Fetch = (url, init) =>
      url.endsWith("/moved") ? Promise.reject(new Error("boom")) : fakeFetch(site)(url, init);
    const { findings } = await checkSite(throwing, ORIGIN);
    expect(findings).toContainEqual({
      check: "link",
      page: "/moved",
      detail: "network, linked from /",
    });
  });

  it("a page nothing links to is an orphan; the home page is never one", async () => {
    const site = healthy({
      "/sitemap.xml": { status: 200, body: sitemap(["/", "/a", "/lonely"]) },
      "/lonely": { status: 200, body: good("/lonely", ["/"], "lonely") },
    });
    const { findings } = await checkSite(fakeFetch(site), ORIGIN);
    expect(findings).toContainEqual({
      check: "orphan",
      page: "/lonely",
      detail: "no other sitemap page links to it",
    });
    expect(findings.filter((f) => f.check === "orphan")).toHaveLength(1);
  });

  it("a link to itself does not save a page from being an orphan", async () => {
    const site = healthy({
      "/sitemap.xml": { status: 200, body: sitemap(["/", "/a", "/self"]) },
      "/self": { status: 200, body: good("/self", ["/self"], "self") },
    });
    const { findings } = await checkSite(fakeFetch(site), ORIGIN);
    expect(findings.filter((f) => f.check === "orphan").map((f) => f.page)).toEqual(["/self"]);
  });

  it("sitemap entries on another origin or not addresses are findings and are never fetched", async () => {
    const calls: string[] = [];
    const site = healthy({
      "/sitemap.xml": {
        status: 200,
        body: `<urlset><url><loc>${ORIGIN}/</loc></url><url><loc>${ORIGIN}/a</loc></url><url><loc>https://evil.example/x</loc></url><url><loc>not a url</loc></url></urlset>`,
      },
    });
    const { findings } = await checkSite(fakeFetch(site, calls), ORIGIN);
    expect(findings.filter((f) => f.check === "sitemap")).toHaveLength(2);
    expect(calls.some((c) => c.includes("evil.example"))).toBe(false);
  });

  it("at most MAX_PAGES pages are fetched", async () => {
    const paths = Array.from({ length: MAX_PAGES + 50 }, (_, i) => `/p${String(i)}`);
    const calls: string[] = [];
    await checkSite(
      fakeFetch({ "/sitemap.xml": { status: 200, body: sitemap(paths) } }, calls),
      ORIGIN,
    );
    expect(calls.filter((c) => !c.includes("sitemap.xml")).length).toBeLessThanOrEqual(MAX_PAGES);
  });

  it("internalLinks keeps same-origin addresses, drops fragments, mailto and other origins", () => {
    const html = `<a href="/x#top">1</a><a href="/x">2</a><a href="mailto:a@b">3</a>
      <a href="https://other.example/y">4</a><a href="">5</a><a href="#top">6</a>
      <a class="c" href="rel?a=1&amp;b=2">7</a><a href="javascript:void(0)">8</a>`;
    expect(internalLinks(html, `${ORIGIN}/dir/page`, ORIGIN)).toEqual([
      `${ORIGIN}/x`,
      `${ORIGIN}/dir/rel?a=1&b=2`,
    ]);
  });
});

describe("live check command", () => {
  const run = async (env: NodeJS.ProcessEnv, site: Site) => {
    const lines: string[] = [];
    const errors: string[] = [];
    const log = console.log;
    const err = console.error;
    console.log = (s: unknown) => void lines.push(String(s));
    console.error = (s: unknown) => void errors.push(String(s));
    try {
      const code = await main(env, fakeFetch(site));
      return { code, lines, errors };
    } finally {
      console.log = log;
      console.error = err;
    }
  };

  it("exits 0 on a clean site and prints one JSON report", async () => {
    const r = await run({ SEO_CHECK_ORIGIN: ORIGIN }, healthy());
    expect(r.code).toBe(0);
    expect(JSON.parse(r.lines.join("\n"))).toEqual({ origin: ORIGIN, checked: 2, findings: [] });
  });

  it("exits 1 when a check failed and 2 when the sitemap cannot be read", async () => {
    expect((await run({ SEO_CHECK_ORIGIN: ORIGIN }, healthy({ "/a": { status: 500 } }))).code).toBe(
      1,
    );
    expect((await run({ SEO_CHECK_ORIGIN: ORIGIN }, {})).code).toBe(2);
  });

  it("refuses an origin that is not https or has a path, and fetches nothing", async () => {
    for (const origin of ["http://levyrail.example", `${ORIGIN}/path`, "ftp://x", "not a url"]) {
      const r = await run({ SEO_CHECK_ORIGIN: origin }, healthy());
      expect(r.code).toBe(2);
      expect(r.lines).toEqual([]);
    }
  });
});
