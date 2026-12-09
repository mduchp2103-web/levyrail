// The C6 landing pages (#278) as one linked set: no page is an orphan, every page describes itself
// with one JSON-LD graph that matches its head and its visible text, every internal link and
// fragment resolves to a file or id that exists, and the sitemap lists each page exactly once.
// Two-tenant data: N/A (static text).
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const dir = resolve(import.meta.dirname, "../landing/public");
const read = (name: string) => readFileSync(resolve(dir, name), "utf8");
const decode = (s: string) =>
  s
    .replace(/&amp;/g, "&")
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
const plain = (s: string) =>
  decode(s.replace(/<[^>]+>/g, ""))
    .replace(/\s+/g, " ")
    .trim();

const site = "https://levyrail.com";
const c6 = [
  "how-it-works",
  "levyrail-vs-approval-tools",
  "levyrail-vs-agent-observability",
  "levyrail-vs-workflow-automation",
  "levyrail-vs-building-it-yourself",
  "glossary",
  "approve-ai-agent-actions",
  "verify-ai-agent-actions",
  "ai-agents-wordpress",
  "mcp-agent-approval",
  "ai-agent-spending-limits",
  "ai-agent-kill-switch",
  "guide-ai-agent-wordpress",
  "what-is-x402",
  "human-in-the-loop-ai-agents",
  "when-should-ai-agent-ask-approval",
  "ai-agent-audit-trail",
  "ai-agent-api-keys",
];
const pages = readdirSync(dir).filter((f) => f.endsWith(".html"));
const html = (slug: string) => read(`${slug}.html`);

const ids = (h: string) => new Set([...h.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1] ?? ""));
const hrefs = (h: string) => [...h.matchAll(/\shref="([^"]*)"/g)].map((m) => decode(m[1] ?? ""));
const head = (h: string, re: RegExp) => decode(re.exec(h)?.[1] ?? "");
const title = (h: string) => plain(/<title>([\s\S]*?)<\/title>/.exec(h)?.[1] ?? "");
const description = (h: string) => head(h, /<meta\s+name="description"\s+content="([^"]*)"/);
const canonical = (h: string) => head(h, /<link\s+rel="canonical"\s+href="([^"]*)"/);

type Node = Record<string, unknown>;
const blocks = (h: string) =>
  [...h.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map(
    (m) => m[1] ?? "",
  );
const graph = (h: string): Node[] =>
  (JSON.parse(blocks(h)[0] ?? "{}") as { "@graph"?: Node[] })["@graph"] ?? [];
const isType = (n: Node, t: string) =>
  n["@type"] === t || (Array.isArray(n["@type"]) && n["@type"].includes(t));
const ofType = (h: string, t: string) => graph(h).filter((n) => isType(n, t));

/** "/" → index.html, "/x" → x.html, else a static file; undefined if nothing exists. */
const target = (path: string): string | undefined => {
  const name = path === "/" ? "index.html" : `${path.slice(1)}.html`;
  if (existsSync(resolve(dir, name))) return name;
  if (path.length > 1 && existsSync(resolve(dir, path.slice(1)))) return path.slice(1);
  return undefined;
};

/** The h3s of the Questions section (from id="questions" to the next h2) with the paragraph after each. */
const questions = (h: string): string[][] => {
  const start = h.indexOf('id="questions"');
  if (start < 0) return [];
  const rest = h.slice(start);
  const end = rest.search(/<h2[\s>]|<\/section>|<\/main>/);
  const part = end < 0 ? rest : rest.slice(0, end);
  return [...part.matchAll(/<h3[^>]*>([\s\S]*?)<\/h3>\s*<p[^>]*>([\s\S]*?)<\/p>/g)].map((m) => [
    plain(m[1] ?? ""),
    plain(m[2] ?? ""),
  ]);
};

describe("C6 landing pages as a linked set", () => {
  it("lists exactly the C6 pages that exist", () => {
    for (const slug of c6) expect(pages, slug).toContain(`${slug}.html`);
  });

  it.each(c6)("/%s is linked from at least 2 other pages", (slug) => {
    const from = pages.filter(
      (f) =>
        f !== `${slug}.html` &&
        hrefs(read(f)).some((x) => x === `/${slug}` || x.startsWith(`/${slug}#`)),
    );
    expect(from.length, `linked only from ${from.join(", ") || "nowhere"}`).toBeGreaterThanOrEqual(
      2,
    );
  });

  it("about.html defines the Organization that publishes the pages", () => {
    const org = ofType(read("about.html"), "Organization");
    expect(org.map((n) => n["@id"])).toContain(`${site}/#org`);
  });

  it.each(c6)("/%s has one JSON-LD graph whose WebPage matches the head", (slug) => {
    const h = html(slug);
    expect(blocks(h)).toHaveLength(1);
    expect(() => graph(h)).not.toThrow();
    expect(canonical(h)).toBe(`${site}/${slug}`);
    const page = ofType(h, "WebPage");
    expect(page).toHaveLength(1);
    expect(page[0]).toMatchObject({
      "@id": canonical(h),
      url: canonical(h),
      name: title(h),
      description: description(h),
      publisher: { "@id": `${site}/#org` },
    });
  });

  it.each(c6)("/%s repeats its Questions section word for word in its FAQPage", (slug) => {
    const h = html(slug);
    const faq = ofType(h, "FAQPage");
    if (faq.length === 0) {
      expect(h).not.toContain('id="questions"');
      return;
    }
    expect(faq).toHaveLength(1);
    const listed = ((faq[0]?.mainEntity ?? []) as Node[]).map((q) => [
      q.name,
      (q.acceptedAnswer as Node | undefined)?.text,
    ]);
    expect(questions(h).length).toBeGreaterThan(0);
    expect(listed).toEqual(questions(h));
  });

  it("glossary: every DefinedTerm url points at an id on the page", () => {
    const h = html("glossary");
    const set = ofType(h, "DefinedTermSet");
    expect(set).toHaveLength(1);
    const terms = (set[0]?.hasDefinedTerm ?? []) as Node[];
    expect(terms.length).toBeGreaterThan(0);
    const onPage = ids(h);
    for (const t of terms) {
      const url = String(t.url);
      expect(url.startsWith(`${site}/glossary#`), url).toBe(true);
      expect(onPage.has(url.slice(url.indexOf("#") + 1)), url).toBe(true);
    }
  });

  it.each(c6)("/%s: every internal link and fragment resolves", (slug) => {
    const h = html(slug);
    const broken: string[] = [];
    for (const x of hrefs(h)) {
      if (x.startsWith("#")) {
        if (!ids(h).has(x.slice(1))) broken.push(x);
        continue;
      }
      if (!x.startsWith("/") || x.startsWith("//") || x === "/api" || x.startsWith("/api/"))
        continue;
      const [path = "", frag] = (x.split("?")[0] ?? "").split("#");
      const file = target(path);
      if (!file) broken.push(x);
      else if (frag && (!file.endsWith(".html") || !ids(read(file)).has(frag))) broken.push(x);
    }
    expect(broken).toEqual([]);
  });

  it("the sitemap lists each C6 page once and only pages that exist", () => {
    const locs = [...read("sitemap.xml").matchAll(/<loc>([^<]*)<\/loc>/g)].map((m) => m[1] ?? "");
    for (const slug of c6)
      expect(
        locs.filter((l) => l === `${site}/${slug}`),
        slug,
      ).toHaveLength(1);
    for (const loc of locs) {
      expect(loc.startsWith(`${site}/`), loc).toBe(true);
      const path = loc.slice(site.length);
      expect(target(path)?.endsWith(".html"), loc).toBe(true);
    }
  });

  it.each(c6)("/%s makes no claim about what most or many teams do", (slug) => {
    const text = decode(html(slug)).replace(/\s+/g, " ").toLowerCase();
    for (const phrase of ["many teams", "most teams", "most companies", "teams often"])
      expect(text, phrase).not.toContain(phrase);
  });
});
