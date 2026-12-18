// Weekly live-site check (docs/marketing/seo-automation.md §1.1): infra/seo/live-check.ts against a
// fake origin. The first test serves the real landing files, so the script and the repository tests
// (landing-meta.test.ts) cannot drift apart: what is on `main` must pass here. The others break one
// rule at a time. Two-tenant data: N/A (public static pages, no tenant data).
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  checkSite,
  internalLinks,
  main,
  MAX_BODY_BYTES,
  MAX_LINK_PROBES,
  MAX_LINKS_PER_PAGE,
  MAX_PAGES,
  REQUEST_TIMEOUT_MS,
  type Fetch,
  type Finding,
} from "../seo/live-check.js";

const ORIGIN = "https://levyrail.example";
const dir = resolve(import.meta.dirname, "../landing/public");

type Entry = {
  status?: number;
  body?: string;
  /** The content type; default none. */
  type?: string;
  /** Served as a stream of these chunks instead of `body`. */
  chunks?: Uint8Array[];
  cancelled?: { value: boolean };
};
type Site = Record<string, Entry>;

const fakeFetch = (site: Site, calls: string[] = []): Fetch => {
  return (url, init) => {
    calls.push(`${url} ${init.redirect}`);
    const entry = site[url.replace(ORIGIN, "") || "/"];
    const status = entry?.status ?? 404;
    const chunks = entry?.chunks;
    const stream =
      chunks === undefined
        ? undefined
        : new ReadableStream<Uint8Array>({
            start(c) {
              for (const x of chunks) c.enqueue(x);
              c.close();
            },
            cancel() {
              if (entry?.cancelled) entry.cancelled.value = true;
            },
          });
    return Promise.resolve({
      status,
      headers: {
        get: (n: string) => (n.toLowerCase() === "content-type" ? (entry?.type ?? null) : null),
      },
      ...(stream === undefined ? {} : { body: stream }),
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
      site[f === "index.html" ? "/" : `/${f.replace(/\.html$/, "")}`] = {
        status: 200,
        body,
        type: "text/html; charset=utf-8",
      };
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
      "/a": { status: 200, body: dupe },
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

describe("live site check: limits and the rest of spec §1.1", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("JSON-LD with @graph and no @context is reported (the spec asks for both)", async () => {
    const body = page({
      title: "A · Levyrail",
      desc: `${DESC} a`,
      canonical: `${ORIGIN}/a`,
      ld: '{"@graph":[{"@type":"WebPage"}]}',
      links: ["/"],
    });
    const { findings } = await checkSite(
      fakeFetch(healthy({ "/a": { status: 200, body } })),
      ORIGIN,
    );
    expect(findings).toContainEqual({
      check: "json_ld",
      page: "/a",
      detail: "block 1 lacks @context or @type",
    });
  });

  it("the home page is not an orphan even when no page links to it", async () => {
    const site = healthy({
      "/": { status: 200, body: good("/", ["/a"], "home") },
      "/a": { status: 200, body: good("/a", [], "a") },
    });
    const { findings } = await checkSite(fakeFetch(site), ORIGIN);
    expect(findings.filter((f) => f.check === "orphan")).toEqual([]);
  });

  it(`reads at most ${String(MAX_LINKS_PER_PAGE)} links of one page`, async () => {
    const links = Array.from({ length: MAX_LINKS_PER_PAGE + 50 }, (_, i) => `/x${String(i)}`);
    const calls: string[] = [];
    const site = healthy({ "/": { status: 200, body: good("/", ["/a", ...links], "home") } });
    await checkSite(fakeFetch(site, calls), ORIGIN);
    expect(calls.filter((c) => /\/x\d+ /.test(c))).toHaveLength(MAX_LINKS_PER_PAGE - 1);
  });

  it(`probes at most ${String(MAX_LINK_PROBES)} links in all and says how many were left`, async () => {
    const mk = (from: number) =>
      Array.from({ length: MAX_LINKS_PER_PAGE }, (_, i) => `/y${String(from + i)}`);
    const calls: string[] = [];
    const site = healthy({
      "/": { status: 200, body: good("/", ["/a", ...mk(0).slice(1)], "home") },
      "/a": { status: 200, body: good("/a", ["/", ...mk(1000).slice(1)], "a") },
    });
    const { findings } = await checkSite(fakeFetch(site, calls), ORIGIN);
    const probed = calls.filter((c) => /\/y\d+ /.test(c)).length;
    expect(probed).toBe(MAX_LINK_PROBES);
    const left = 2 * (MAX_LINKS_PER_PAGE - 1) - MAX_LINK_PROBES;
    expect(findings).toContainEqual({
      check: "link_budget",
      page: "/",
      detail: `${String(left)} internal links were not probed (limit ${String(MAX_LINK_PROBES)})`,
    });
  });

  it("a request that never answers ends as a timeout after the limit, not a hang", async () => {
    vi.useFakeTimers();
    const hang: Fetch = (url, init) =>
      url.endsWith("/a")
        ? new Promise((_resolve, reject) => {
            init.signal.addEventListener("abort", () => {
              reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
            });
          })
        : fakeFetch(healthy())(url, init);
    const run = checkSite(hang, ORIGIN);
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS + 1);
    const { findings } = await run;
    expect(findings).toContainEqual({ check: "status", page: "/a", detail: "timeout" });
  });

  it("a page larger than the body limit is a finding, and its stream is cancelled", async () => {
    const cancelled = { value: false };
    const big = new Uint8Array(MAX_BODY_BYTES / 2 + 1);
    const site = healthy({
      "/a": { status: 200, chunks: [big, big, big], cancelled },
    });
    const { findings } = await checkSite(fakeFetch(site), ORIGIN);
    expect(findings).toContainEqual({ check: "status", page: "/a", detail: "body too large" });
    expect(cancelled.value).toBe(true);
  });

  it("a body exactly at the limit is read; one byte over is not (no stream: text length)", async () => {
    const html = good("/a", ["/"], "a");
    const pad = (n: number) => html + " ".repeat(n - html.length);
    const ok = await checkSite(
      fakeFetch(healthy({ "/a": { status: 200, body: pad(MAX_BODY_BYTES) } })),
      ORIGIN,
    );
    expect(ok.findings).toEqual([]);
    const over = await checkSite(
      fakeFetch(healthy({ "/a": { status: 200, body: pad(MAX_BODY_BYTES + 1) } })),
      ORIGIN,
    );
    expect(over.findings).toContainEqual({ check: "status", page: "/a", detail: "body too large" });
  });

  it("a streamed page under the limit is read whole", async () => {
    const bytes = new TextEncoder().encode(good("/a", ["/"], "a"));
    const site = healthy({ "/a": { status: 200, chunks: [bytes.slice(0, 40), bytes.slice(40)] } });
    expect((await checkSite(fakeFetch(site), ORIGIN)).findings).toEqual([]);
  });

  it("a sitemap page that says noindex is reported", async () => {
    const body = good("/a", ["/"], "a").replace(
      "</head>",
      '<meta name="robots" content="noindex, follow"></head>',
    );
    const { findings } = await checkSite(
      fakeFetch(healthy({ "/a": { status: 200, body } })),
      ORIGIN,
    );
    expect(findings).toContainEqual({
      check: "noindex",
      page: "/a",
      detail: "a sitemap page says noindex",
    });
  });

  it("a linked HTML page outside the sitemap is reported unless it says noindex; a file is not", async () => {
    const linked = (extra: string) => ({
      "/": { status: 200, body: good("/", ["/a", extra], "home") },
    });
    const html = good("/hidden", [], "hidden");
    const run = (entry: Entry) =>
      checkSite(fakeFetch(healthy({ ...linked("/hidden"), "/hidden": entry })), ORIGIN);
    expect(
      (await run({ status: 200, body: html, type: "text/html; charset=utf-8" })).findings,
    ).toContainEqual({
      check: "not_in_sitemap",
      page: "/hidden",
      detail: "an HTML page that is linked and not in the sitemap",
    });
    const noindex = html.replace("</head>", '<meta name="robots" content="noindex"></head>');
    expect((await run({ status: 200, body: noindex, type: "text/html" })).findings).toEqual([]);
    expect((await run({ status: 200, body: "x", type: "text/css" })).findings).toEqual([]);
  });

  it("the origin is normalised: a capital letter or the default port changes nothing", async () => {
    for (const origin of ["https://Levyrail.EXAMPLE", "https://levyrail.example:443"]) {
      const report = await checkSite(fakeFetch(healthy()), origin);
      expect(report, origin).toEqual({ origin: ORIGIN, checked: 2, findings: [] });
    }
  });

  it("an address listed twice is fetched once and reported", async () => {
    const calls: string[] = [];
    const site = healthy({
      "/sitemap.xml": { status: 200, body: sitemap(["/", "/a", "/a"]) },
    });
    const report = await checkSite(fakeFetch(site, calls), ORIGIN);
    expect(calls.filter((c) => c.startsWith(`${ORIGIN}/a `))).toHaveLength(1);
    expect(report.findings).toEqual([
      { check: "sitemap", page: `${ORIGIN}/a`, detail: "listed twice" },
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
