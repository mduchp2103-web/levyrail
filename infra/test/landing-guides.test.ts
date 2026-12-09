// The three how-to guides of the landing (C6, #278 7546593463 item 5). Same rules as the content
// pages (landing-content.test.ts): own title and description, one h1, links to /faq, /about and the
// early access form, in the sitemap, structured data that matches the page. General advice is
// allowed; what is said about Levyrail must be what it does at launch: the agent acts and Levyrail
// only reads back (BETA_SCOPE §1.3), x402 payment checks are "being built", no Slack, no invented
// numbers. The checks shared by every page live in landing.test.ts.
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

const guides = ["guide-ai-agent-wordpress", "what-is-x402", "human-in-the-loop-ai-agents"];

describe("landing guides", () => {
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
    for (const other of guides.filter((o) => o !== slug)) expect(m).toContain(`href="/${other}"`);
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

  it("the WordPress guide says the agent publishes and Levyrail reads the post back", () => {
    const t = text(main(read("guide-ai-agent-wordpress.html")));
    expect(t).toContain("The agent publishes, not Levyrail.");
    expect(t).toMatch(/Levyrail reads the post back from your site/);
    expect(t).toMatch(/The receipt says VERIFIED only when the live post matches\./);
    expect(t).toContain("Do not share your administrator login.");
  });

  it("the x402 guide says the payment check is not live yet and that Levyrail moves no money", () => {
    const t = text(main(read("what-is-x402.html")));
    expect(t).toContain("Checking each x402 payment against them is being built for launch.");
    expect(t).toContain("Levyrail never moves money.");
    expect(t).not.toMatch(/until then|later|will move/i);
    expect(t).toContain("Levyrail holds no keys and no funds, and signs nothing.");
    expect(t).toMatch(/a payment is always self-reported, never verified\./);
    expect(t).toMatch(/A limit binds an agent that asks first\./);
  });

  it("the approval patterns guide matches the token and approval rules of the API spec", () => {
    const t = text(main(read("human-in-the-loop-ai-agents.html")));
    expect(t).toMatch(/Agent keys never hold the right to approve\./);
    expect(t).toMatch(/one execution token for that action, valid for ten minutes at most\./);
    expect(t).toMatch(/Approvals are in the Levyrail dashboard\./);
  });
});
