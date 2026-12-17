// The content pages of the landing (C6, #278 7544683462): use cases first, then the comparison
// and "How it works". Each page has its own title and meta description, one h1, links to /faq,
// /about and the early access form, and is in the sitemap. The content rules: say only what the
// product does at launch (wallet limits and x402 payment checks yes, the receipt's x402 block
// "coming"), no invented numbers, customers or reviews, no "read-only" claim, no Slack, English
// only. The checks shared by every page (dead links, footer, no tax claim, no price, no
// competitor) live in landing.test.ts. Two-tenant data: N/A (static text).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const dir = resolve(import.meta.dirname, "../landing/public");
const read = (name: string) => readFileSync(resolve(dir, name), "utf8");
const text = (html: string) =>
  html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style)[\s\S]*?<\/\1>/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, " ");
const main = (html: string) => /<main[\s>][\s\S]*?<\/main>/.exec(html)?.[0] ?? "";
const meta = (html: string, attr: string, key: string) =>
  new RegExp(`<meta\\s+${attr}="${key}"\\s+content="([^"]*)"`).exec(html)?.[1];

const useCases = [
  "approve-ai-agent-actions",
  "verify-ai-agent-actions",
  "ai-agents-wordpress",
  "ai-agent-spending-limits",
  "ai-agent-kill-switch",
  "mcp-agent-approval",
];
const content = [...useCases, "levyrail-vs-approval-tools", "how-it-works"];

describe("landing content pages", () => {
  it.each(content)("%s: its own title, description and canonical address", (slug) => {
    const html = read(`${slug}.html`);
    const title = /<title>([^<]+)<\/title>/.exec(html)?.[1] ?? "";
    expect(title).toMatch(/ · Levyrail$/);
    expect(title.length).toBeLessThanOrEqual(65);
    const desc = meta(html, "name", "description") ?? "";
    expect(desc.length).toBeGreaterThanOrEqual(70);
    expect(desc.length).toBeLessThanOrEqual(170);
    expect(html).toContain(`<link rel="canonical" href="https://levyrail.com/${slug}" />`);
    expect(html).toContain(`<meta property="og:url" content="https://levyrail.com/${slug}" />`);
    expect(html.match(/<h1[ >]/g)).toHaveLength(1);
  });

  it("no two pages share a title or a description", () => {
    const all = content.map((s) => read(`${s}.html`));
    const titles = all.map((h) => /<title>([^<]+)<\/title>/.exec(h)?.[1]);
    const descs = all.map((h) => meta(h, "name", "description"));
    for (const other of ["index.html", "faq.html", "about.html"]) {
      titles.push(/<title>([^<]+)<\/title>/.exec(read(other))?.[1]);
      descs.push(meta(read(other), "name", "description"));
    }
    expect(new Set(titles).size).toBe(titles.length);
    expect(new Set(descs).size).toBe(descs.length);
  });

  it.each(content)(
    "%s: links to the FAQ, About and the early access form, and is in the sitemap",
    (slug) => {
      const m = main(read(`${slug}.html`));
      expect(m).toContain('href="/faq"');
      expect(m).toContain('href="/about"');
      expect(m).toContain('<a class="btn btn-p" href="/early-access">Get early access</a>');
      expect(read("sitemap.xml")).toContain(`<loc>https://levyrail.com/${slug}</loc>`);
    },
  );

  it("each use case reaches the other three", () => {
    for (const slug of useCases)
      for (const other of useCases.filter((o) => o !== slug))
        expect(main(read(`${slug}.html`)), `${slug} → ${other}`).toContain(`href="/${other}"`);
  });

  it("each use case has the problem, what Levyrail does, three steps and a few questions", () => {
    for (const slug of useCases) {
      const m = main(read(`${slug}.html`));
      for (const id of ["problem", "what-levyrail-does", "steps", "questions"])
        expect(m, `${slug}: #${id}`).toContain(`id="${id}"`);
      const steps = /id="steps"[\s\S]*?<ol>([\s\S]*?)<\/ol>/.exec(m)?.[1] ?? "";
      expect(steps.match(/<li>/g), slug).toHaveLength(3);
      expect(m.match(/<h3>/g)?.length ?? 0, slug).toBeGreaterThanOrEqual(3);
    }
  });

  it("claims nothing the product does not do at launch, and invents no proof", () => {
    for (const slug of content) {
      const t = text(main(read(`${slug}.html`)));
      expect(t, slug).not.toMatch(/read-only|Slack|Telegram|white-label/i);
      expect(t, slug).not.toMatch(
        /customers? (say|love)|trusted by|testimonial|\d[\d,.]*\+? (teams|companies|agencies|users|customers)\b|\b\d+x (faster|safer|cheaper)/i,
      );
      expect(t, slug).not.toMatch(/\b(always|100) (safe|secure)\b|unhackable|bank-grade/i);
    }
    for (const slug of ["verify-ai-agent-actions", "ai-agent-spending-limits"])
      expect(text(main(read(`${slug}.html`))), slug).toMatch(/self-reported/i);
  });

  it("the x402 page says what the payment check does, and that Levyrail moves no money", () => {
    const t = text(main(read("ai-agent-spending-limits.html")));
    const m = main(read("ai-agent-spending-limits.html"));
    // the "what works today" section comes before the flow it qualifies, and no step of the live flow is hedged
    expect(m.indexOf('id="status"')).toBeGreaterThan(0);
    expect(m.indexOf('id="status"')).toBeLessThan(m.indexOf('id="what-levyrail-does"'));
    const steps = /id="steps"[\s\S]*?<\/ol>/.exec(m)?.[0] ?? "";
    expect(steps.match(/at launch/g)).toBeNull();
    expect(t).toMatch(/The agent asks Levyrail before it pays\./);
    expect(t).toContain("Each x402 payment the agent proposes is checked against them.");
    expect(t).toContain(
      "Levyrail holds no wallet keys and no funds, signs no payment and never sends a payment.",
    );
    expect(t).toMatch(/A payment is always self-reported, never verified\./);
    expect(t).toMatch(/A limit binds an agent that asks first\./);
  });

  it("the WordPress page says the agent publishes and Levyrail only reads back (delegated mode, BETA_SCOPE §1.3)", () => {
    const t = text(main(read("ai-agents-wordpress.html")));
    expect(t).toContain("Levyrail does not publish for you.");
    expect(t).not.toMatch(/Levyrail publishes|Author/);
    // delegated mode: Levyrail makes no call, so it neither runs, sends again nor holds a "one-time" execution
    for (const slug of content)
      expect(text(main(read(`${slug}.html`))), slug).not.toMatch(
        /one-time token|runs once|resends?|sends? (it|the action) again|Levyrail (runs|executes|sends) /i,
      );
    expect(t).toMatch(/reads the post's public page/);
  });

  it("the verify page says verified needs Levyrail's own read, and that unknown is never resent", () => {
    const t = text(main(read("verify-ai-agent-actions.html")));
    expect(t).toMatch(/A success reply from the agent does not count\./);
    expect(t).toMatch(
      /Levyrail never guesses that it failed\. Trying again needs a new proposal and a new approval/,
    );
  });

  it("How it works: six steps in order, a kill switch, and a drawn diagram with a text equivalent", () => {
    const html = read("how-it-works.html");
    const m = main(html);
    const heads = [...m.matchAll(/<h2 id="([a-z-]+)">/g)].map((x) => x[1]);
    expect(heads.slice(0, 9)).toEqual([
      "overview",
      "propose",
      "policy",
      "approve",
      "token",
      "verify",
      "receipt",
      "kill-switch",
      "questions",
    ]);
    const svg = /<svg[\s\S]*?<\/svg>/.exec(m)?.[0] ?? "";
    expect(svg).toMatch(/role="img"/);
    expect(svg).toMatch(/aria-labelledby="flow-title flow-desc"/);
    expect(svg).toContain('<title id="flow-title">');
    expect(svg).toContain('<desc id="flow-desc">');
    for (const step of [
      "Propose",
      "Policy",
      "Approve",
      "Token",
      "Verify",
      "Receipt",
      "Kill switch",
    ])
      expect(svg, step).toMatch(new RegExp(`>\\s*${step}\\s*</text>`));
    // drawn here: nothing loaded, nothing run
    expect(svg).not.toMatch(/<script|<image|<use|<foreignObject|<a[\s>]|href=|\son[a-z]+=|<style/i);
    const t = text(m);
    expect(t).toContain("Agent keys cannot approve.");
    expect(t).toMatch(/valid for ten minutes at most/);
    expect(t).toMatch(/If the token expires before a report, the action is UNKNOWN\./);
    expect(t).toMatch(/tokens already issued are revoked/);
    for (const slug of [...useCases, "levyrail-vs-approval-tools"])
      expect(main(read(`${slug}.html`)), slug).toContain('href="/how-it-works"');
    expect(t).toMatch(/Your agent runs the approved action itself/);
    expect(t).not.toMatch(/Levyrail publishes/);
  });

  it("the comparison names a type of tool, never a product, and says where Levyrail falls short", () => {
    const html = read("levyrail-vs-approval-tools.html");
    const t = text(main(html));
    expect(t).toContain("When an approval-only tool is enough");
    expect(t).toMatch(/Approve from a chat app Often Not at launch/);
    expect(t).toMatch(
      /Checks the result at the source Rarely Yes where it can read it back, otherwise marked self-reported/,
    );
    expect(t).toMatch(/One switch stops all agents of an organisation/);
    expect(html).toMatch(/<caption>[^<]+<\/caption>/);
    expect(html.match(/<th scope="row">/g)).toHaveLength(8);
    expect(t).not.toMatch(
      /\b(HumanLayer|gotoHuman|Permit\.io|Orkes|LangGraph|CrewAI|Zapier|n8n|Make\.com)\b/i,
    );
  });

  it.each(content)(
    "%s: one JSON-LD block that repeats the page's own title, description and questions",
    (slug) => {
      const html = read(`${slug}.html`);
      const raw = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)];
      expect(raw).toHaveLength(1);
      const ld = JSON.parse(raw[0]?.[1] ?? "") as { "@graph": Record<string, unknown>[] };
      const page = ld["@graph"].find((n) => n["@type"] === "WebPage");
      expect(page).toMatchObject({
        "@id": `https://levyrail.com/${slug}`,
        url: `https://levyrail.com/${slug}`,
        name: /<title>([^<]+)<\/title>/.exec(html)?.[1],
        description: (meta(html, "name", "description") ?? "").replace(/&#x27;/g, "'"),
        inLanguage: "en",
      });
      const faq = ld["@graph"].find((n) => n["@type"] === "FAQPage") as {
        mainEntity: { name: string; acceptedAnswer: { text: string } }[];
      };
      const asked = [...main(html).matchAll(/<h3>([^<]+)<\/h3>/g)].map((m) => m[1]);
      expect(faq.mainEntity.map((q) => q.name)).toEqual(asked);
      // the answer as written on the page (spaces aside: a link's tags leave a space in text())
      const flat = (x: string) => x.replace(/\s+/g, "");
      for (const q of faq.mainEntity)
        expect(flat(text(main(html))), q.name).toContain(flat(q.acceptedAnswer.text));
    },
  );

  it("the kill switch page says what the switch does and does not, per spec §4.6 and F4", () => {
    const t = text(main(read("ai-agent-kill-switch.html")));
    expect(t).toContain("new proposals and execution tokens are refused");
    expect(t).toContain("Tokens already issued are revoked");
    expect(t).toContain("Results are still accepted");
    expect(t).toContain("Levyrail never switches anything back on by itself.");
    expect(t).toMatch(
      /An agent that holds other credentials and acts without asking is outside it\./,
    );
    expect(t).not.toMatch(/\d+\s?%|percent/i);
    expect(t).toContain("failed or unknown executions from one key");
    expect(t).not.toMatch(/Every action is counted|tokens not yet used/);
  });

  it("the MCP page names exactly the four tools of the server, none that approves, and its honest limit", () => {
    const m = main(read("mcp-agent-approval.html"));
    const tools = (
      JSON.parse(
        readFileSync(resolve(dir, "../../../sdks/python/src/levyrail/tools.json"), "utf8"),
      ) as { name: string }[]
    ).map((t) => t.name);
    const named = [...new Set([...m.matchAll(/<code>([a-z]+_[a-z_]+)<\/code>/g)].map((x) => x[1]))];
    expect(named.sort()).toEqual([...tools].sort());
    const t = text(m);
    expect(t).toContain("Levyrail cannot stop an agent that never asks.");
    expect(t).toContain("No tool can approve, change the policy or use the kill switch.");
    expect(t).toMatch(/marked self-reported unless Levyrail checks it itself/);
    expect(t).not.toMatch(/works only for an approved action|any MCP agent/i);
    expect(read("mcp-agent-approval.html")).not.toMatch(/any MCP agent/i);
  });
});
