// The second set of how-to guides (C6, #278 7547028478 item 3). Same rules as the first set in
// landing-guides.test.ts: own title and description, one h1, links to /faq, /about, early access and
// the other guides, in the sitemap, structured data that matches the page, nothing the product does
// not do at launch. Also: each use case page links to exactly one guide, the one on its topic.
// Two-tenant data: N/A (static text).
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const dir = resolve(import.meta.dirname, "../landing/public");
const read = (name: string) => readFileSync(resolve(dir, name), "utf8");
const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, " ");
const main = (html: string) => /<main[\s>][\s\S]*?<\/main>/.exec(html)?.[0] ?? "";
const meta = (html: string, attr: string, key: string) =>
  new RegExp(`<meta\\s+${attr}="${key}"\\s+content="([^"]*)"`).exec(html)?.[1];
const title = (html: string) => /<title>([^<]+)<\/title>/.exec(html)?.[1];

const first = ["guide-ai-agent-wordpress", "what-is-x402", "human-in-the-loop-ai-agents"];
const guides = ["when-should-ai-agent-ask-approval", "ai-agent-audit-trail", "ai-agent-api-keys"];

describe("landing guides, second set", () => {
  it.each(guides)("%s: its own title, description, canonical address and one h1", (slug) => {
    const html = read(`${slug}.html`);
    const t = title(html) ?? "";
    expect(t).toMatch(/ · Levyrail$/);
    expect(t.length).toBeLessThanOrEqual(65);
    const desc = meta(html, "name", "description") ?? "";
    expect(desc.length).toBeGreaterThanOrEqual(70);
    expect(desc.length).toBeLessThanOrEqual(170);
    expect(html).toContain(`<link rel="canonical" href="https://levyrail.com/${slug}" />`);
    expect(html).toContain(`<meta property="og:url" content="https://levyrail.com/${slug}" />`);
    expect(html.match(/<h1[ >]/g)).toHaveLength(1);
  });

  it("no page of the site shares a title or a description with a guide", () => {
    const pages = readdirSync(dir).filter((f) => f.endsWith(".html"));
    for (const g of guides) {
      const mine = read(`${g}.html`);
      for (const other of pages.filter((p) => p !== `${g}.html`)) {
        const html = read(other);
        expect(title(html), `${g} vs ${other}`).not.toBe(title(mine));
        expect(meta(html, "name", "description"), `${g} vs ${other}`).not.toBe(
          meta(mine, "name", "description"),
        );
      }
    }
  });

  it.each(guides)("%s: links to the FAQ, About, early access and the other guides", (slug) => {
    const m = main(read(`${slug}.html`));
    expect(m).toContain('href="/faq"');
    expect(m).toContain('href="/about"');
    expect(m).toContain('href="/how-it-works"');
    expect(m).toContain('<a class="btn btn-p" href="/early-access">Get early access</a>');
    for (const other of [...first, ...guides].filter((o) => o !== slug))
      expect(m).toContain(`href="/${other}"`);
    expect(read("sitemap.xml")).toContain(`<loc>https://levyrail.com/${slug}</loc>`);
    const more = /id="more"[\s\S]*?<\/ul>/.exec(m)?.[0] ?? "";
    const hrefs = [...more.matchAll(/href="([^"]+)"/g)].map((x) => x[1]);
    expect(new Set(hrefs).size, "no link twice in Read more").toBe(hrefs.length);
  });

  it.each(guides)("%s: a short answer first, then where Levyrail fits, then questions", (slug) => {
    const m = main(read(`${slug}.html`));
    const at = (id: string) => m.indexOf(`id="${id}"`);
    expect(at("short-answer")).toBeGreaterThan(0);
    expect(at("short-answer")).toBeLessThan(at("where-levyrail-fits"));
    expect(at("where-levyrail-fits")).toBeLessThan(at("questions"));
    expect(m.match(/<h3>/g)?.length ?? 0).toBeGreaterThanOrEqual(3);
  });

  it.each(guides)("%s: structured data names the page and repeats its questions", (slug) => {
    const html = read(`${slug}.html`);
    const raw = /<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(html)?.[1];
    if (!raw) throw new Error("no structured data block");
    const g = (JSON.parse(raw) as { "@graph": Record<string, unknown>[] })["@graph"];
    const page = g.find((n) => n["@type"] === "WebPage");
    expect(page?.url).toBe(`https://levyrail.com/${slug}`);
    expect(page?.name).toBe(title(html));
    expect(page?.description).toBe(meta(html, "name", "description"));
    expect(page?.publisher).toEqual({ "@id": "https://levyrail.com/#org" });
    const faq = g.find((n) => n["@type"] === "FAQPage");
    const entities = (faq?.mainEntity ?? []) as {
      name: string;
      acceptedAnswer: { text: string };
    }[];
    const h3s = [...main(html).matchAll(/<h3>([\s\S]*?)<\/h3>/g)].map((x) =>
      text(x[1] ?? "").trim(),
    );
    expect(entities.map((e) => e.name)).toEqual(h3s);
    const flat = text(main(html)).replace(/\s/g, "");
    for (const e of entities) expect(flat).toContain(e.acceptedAnswer.text.replace(/\s/g, ""));
  });

  it("claims nothing the product does not do at launch, and invents no proof", () => {
    for (const slug of guides) {
      const t = text(main(read(`${slug}.html`)));
      expect(t, slug).not.toMatch(/read-only|Slack|Telegram|white-label/i);
      expect(t, slug).not.toMatch(
        /customers? (say|love)|trusted by|testimonial|\d[\d,.]*\+? (teams|companies|agencies|users|customers)\b|\b\d+x (faster|safer|cheaper)/i,
      );
      expect(t, slug).not.toMatch(/\b(always|100) (safe|secure)\b|unhackable|bank-grade/i);
      // delegated mode: the agent acts; Levyrail makes no mutating call and never retries one
      expect(t, slug).not.toMatch(
        /Levyrail (will |can )?(publish|run|execute|send|pay)|one-time token|runs once|resends?/i,
      );
    }
  });

  it.each(guides)("%s: no doubled punctuation", (slug) => {
    expect(text(main(read(`${slug}.html`)))).not.toMatch(/\?\./);
  });

  it("the first guides link to the new ones too", () => {
    for (const slug of first)
      for (const g of guides) expect(main(read(`${slug}.html`)), slug).toContain(`href="/${g}"`);
  });

  it("the approval guide says cost is checked before anyone is asked", () => {
    const t = text(main(read("when-should-ai-agent-ask-approval.html")));
    expect(t).toMatch(
      /An action that does not fit your budget is refused before anyone is asked\./,
    );
    // the description names the same four questions as the page
    const html = read("when-should-ai-agent-ask-approval.html");
    expect(meta(html, "name", "description")).toMatch(/and whether it is new\.$/);
    expect(t).toContain("Is it new?");
    expect(t).toMatch(/the policy allows it, refuses it, or asks a person\./);
  });

  it("the audit trail guide keeps estimated and actual cost apart and never shows pending as zero", () => {
    const t = text(main(read("ai-agent-audit-trail.html")));
    expect(t).toMatch(/A cost that is not known yet is shown as pending, not as zero\./);
    expect(t).toMatch(/VERIFIED only when Levyrail read the result back and stored it\./);
    expect(t).toContain("makes no tax, invoice or compliance claim");
  });

  it("the API keys guide matches the kill switch and key rules of the API spec", () => {
    const t = text(main(read("ai-agent-api-keys.html")));
    expect(t).toMatch(/It never holds the right to approve\./);
    expect(t).toMatch(/Stop one agent key, or the whole organisation\./);
    expect(t).toMatch(
      /only a person of your organisation\. Levyrail never lets a stopped agent run again by itself\./,
    );
    // a person may also use a human API key (api-spec §4.6): never "dashboard only"
    expect(t).not.toMatch(/signed in to the dashboard|switch (it )?off again/i);
    expect(t).toMatch(/Once the action is allowed or approved/);
    expect(t).toMatch(/valid for ten minutes at most\./);
  });
});

describe("use case pages and guides", () => {
  const useCases: Record<string, string> = {
    "approve-ai-agent-actions": "human-in-the-loop-ai-agents",
    "verify-ai-agent-actions": "human-in-the-loop-ai-agents",
    "ai-agents-wordpress": "guide-ai-agent-wordpress",
    "ai-agent-spending-limits": "what-is-x402",
    "ai-agent-kill-switch": "human-in-the-loop-ai-agents",
    "mcp-agent-approval": "human-in-the-loop-ai-agents",
  };

  it("covers every use case in the sitemap that links to a guide", () => {
    const all = [...first, ...guides];
    const linking = readdirSync(dir)
      .filter((f) => f.endsWith(".html"))
      .map((f) => f.replace(/\.html$/, ""))
      .filter(
        (s) => !all.includes(s) && !["how-it-works", "levyrail-vs-approval-tools"].includes(s),
      )
      .filter((s) => all.some((g) => main(read(`${s}.html`)).includes(`href="/${g}"`)));
    expect(linking.sort()).toEqual(Object.keys(useCases).sort());
  });

  it.each(Object.entries(useCases))("%s links to /%s and to no other guide", (page, guide) => {
    const m = main(read(`${page}.html`));
    for (const g of [...first, ...guides])
      expect(m.includes(`href="/${g}"`), `${page} → ${g}`).toBe(g === guide);
  });
});
