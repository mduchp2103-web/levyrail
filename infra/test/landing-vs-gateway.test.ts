// "Levyrail vs API gateways for AI agents" (C6, #278): a comparison by type of tool of API
// gateways and AI proxies (on the network path: auth, rate limits, routing, usage, request logs)
// and Levyrail (decides on the action, asks a person, checks the result, one receipt), built like
// /levyrail-vs-building-it-yourself. It is fair to gateways (never a flat "No" about them, no
// product named, no claim about what other users do), says only what Levyrail does at launch, and
// its FAQPage block repeats the questions on the page word for word.
// Two-tenant data: N/A (static text).
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const dir = resolve(import.meta.dirname, "../landing/public");
const file = "levyrail-vs-api-gateways.html";
const read = (name: string) =>
  existsSync(resolve(dir, name)) ? readFileSync(resolve(dir, name), "utf8") : "";
const decode = (s: string) =>
  s
    .replace(/&amp;/g, "&")
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
const plain = (s: string) =>
  decode(s.replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
/** Each body row of the first table: [row header, gateway cell, Levyrail cell], as plain text. */
const rowsOf = (html: string): string[][] => {
  const body = /<table>[\s\S]*?<tbody>([\s\S]*?)<\/tbody>/.exec(html)?.[1] ?? "";
  return [...body.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/g)].map((r) =>
    [...(r[1] ?? "").matchAll(/<t[hd]\b[^>]*>([\s\S]*?)<\/t[hd]>/g)].map((c) => plain(c[1] ?? "")),
  );
};
const main = (html: string) => /<main[\s>][\s\S]*?<\/main>/.exec(html)?.[0] ?? "";

type Node = Record<string, unknown>;
const graph = (html: string): Node[] => {
  const m = /<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(html);
  if (!m) return [];
  return (JSON.parse(m[1] ?? "") as { "@graph": Node[] })["@graph"];
};

describe("Levyrail vs API gateways for AI agents", () => {
  const html = read(file);
  const m = main(html);
  const t = plain(m);
  const url = "https://levyrail.com/levyrail-vs-api-gateways";

  it("exists, has one h1 and the sections of the comparison page", () => {
    expect(html, `${file} is missing`).not.toBe("");
    expect(plain(/<h1>([\s\S]*?)<\/h1>/.exec(m)?.[1] ?? "")).toBe(
      "Levyrail vs API gateways for AI agents",
    );
    expect(html.match(/<h1[ >]/g)).toHaveLength(1);
    for (const id of ["gateway", "gap", "compare", "both", "when-levyrail", "questions", "more"])
      expect(m, `#${id}`).toContain(`id="${id}"`);
    expect(m).toMatch(/<p class="lead">/);
    expect(m).toContain('<a class="btn btn-p" href="/early-access">Get early access</a>');
    expect(m).toContain('<a class="btn btn-s" href="/faq">Read the FAQ</a>');
  });

  it("copies the header of the comparison pages and the footer of /about byte for byte", () => {
    const part = (h: string, tag: string) =>
      new RegExp(`<${tag}[\\s>][\\s\\S]*?</${tag}>`).exec(h)?.[0];
    expect(part(html, "header")).toBeDefined();
    expect(part(html, "header")).toBe(
      part(read("levyrail-vs-building-it-yourself.html"), "header"),
    );
    expect(part(html, "footer")).toBeDefined();
    expect(part(html, "footer")).toBe(part(read("about.html"), "footer"));
  });

  it("describes itself as a WebPage with a FAQPage, published by Levyrail", () => {
    const g = graph(html);
    expect(g).toHaveLength(2);
    const page = g.find((n) => n["@type"] === "WebPage");
    expect(page).toMatchObject({
      "@id": url,
      url,
      inLanguage: "en",
      publisher: { "@id": "https://levyrail.com/#org" },
    });
    expect(html).toContain(`<title>${String(page?.name)}</title>`);
    expect(html).toContain(`content="${String(page?.description)}"`);
    expect(html).toContain(`<link rel="canonical" href="${url}" />`);
    expect(g.filter((n) => n["@type"] === "FAQPage")).toHaveLength(1);
  });

  it("has a short, unique title and description, and article Open Graph tags", () => {
    const title = /<title>([^<]*)<\/title>/.exec(html)?.[1] ?? "";
    const desc = /<meta\s+name="description"\s+content="([^"]*)"/.exec(html)?.[1] ?? "";
    expect(title.length).toBeLessThanOrEqual(65);
    expect(title).toMatch(/ · Levyrail$/);
    expect(desc.length).toBeGreaterThanOrEqual(70);
    expect(desc.length).toBeLessThanOrEqual(160);
    for (const other of readdirSync(dir).filter((f) => f.endsWith(".html") && f !== file)) {
      const o = read(other);
      expect(o, other).not.toContain(`<title>${title}</title>`);
      expect(o, other).not.toContain(`name="description" content="${desc}"`);
    }
    expect(html).toContain(`<meta property="og:url" content="${url}" />`);
    expect(html).toContain('<meta property="og:type" content="article" />');
    expect(html).toContain('<meta property="og:image" content="https://levyrail.com/og.png" />');
    expect(html).toContain('<meta name="twitter:card" content="summary_large_image" />');
  });

  it("the FAQPage questions are the h3s, and each answer is on the page word for word", () => {
    const faq = graph(html).find((n) => n["@type"] === "FAQPage");
    const entities = (faq?.mainEntity ?? []) as Node[];
    const questions = /id="questions"[\s\S]*?(?=<h2)/.exec(m)?.[0] ?? "";
    const h3s = [...questions.matchAll(/<h3>([\s\S]*?)<\/h3>/g)].map((x) => plain(x[1] ?? ""));
    const answers = [...questions.matchAll(/<\/h3>\s*<p>([\s\S]*?)<\/p>/g)].map((x) =>
      plain(x[1] ?? ""),
    );
    expect(h3s.length).toBe(4);
    expect(entities.map((e) => e.name)).toEqual(h3s);
    expect(entities.map((e) => String((e.acceptedAnswer as Node).text))).toEqual(answers);
  });

  it("the table has a caption, a focusable named wrapper and a Levyrail column", () => {
    expect(m).toContain(
      '<div class="table-wrap narrow" tabindex="0" role="group" aria-labelledby="compare">',
    );
    const table = /<table>[\s\S]*?<\/table>/.exec(m)?.[0] ?? "";
    expect(table).toMatch(/<caption>\s*\S[\s\S]*?<\/caption>/);
    expect(table).toContain('<th scope="col">API gateway or AI proxy</th>');
    expect(table).toContain('<th scope="col">Levyrail</th>');
    expect(table).not.toMatch(/<th\b[^>]*>\s*<\/th>/);
  });

  it("pins what the table says, row by row", () => {
    expect(rowsOf(m)).toEqual([
      [
        "Where it sits",
        "On the network path of each call",
        "Beside the agent, not in the network path of its calls",
      ],
      ["What it works on", "Per request, not per action", "One action, from proposal to receipt"],
      [
        "Authentication and rate limits for calls",
        "Yes, a core job",
        "Not its job; the agent keeps its own access",
      ],
      ["Routing and retries of calls", "Often", "Not its job"],
      [
        "Usage and token metering",
        "Often, per request",
        "Cost per action, reported by the agent; pending cost is never shown as zero",
      ],
      ["A log of what happened", "Often, a log of requests", "One receipt per action"],
      [
        "Decides on the action itself",
        "Rarely; it sees requests, not what they are for",
        "Yes. Your policy decides for each action",
      ],
      [
        "A person approves the exact content and target",
        "Rarely",
        "Yes, when your policy asks. Any change after approval ends it",
      ],
      [
        "Budget checked before approval",
        "Varies; limits are often per key, not per action",
        "Yes. An action over budget is refused when the agent proposes it",
      ],
      [
        "Checks the result at the source",
        "Rarely; it sees the reply, not the result",
        "Yes, by reading a public page the agent names; otherwise marked SELF-REPORTED",
      ],
      [
        "Kill switch for all agents or one API key",
        "Varies; often by turning off a key",
        "Yes. New actions are refused and issued tokens revoked; only a person turns it off",
      ],
    ]);
  });

  it("is fair to gateways: never a flat No, hedged, says what they give and that both fit", () => {
    for (const r of rowsOf(m)) {
      expect(r[1], r[0]).not.toMatch(/^No\b/);
      expect(r[2], r[0]).not.toMatch(/\b(Varies|Often|Rarely)\b/);
    }
    const cells = rowsOf(m).map((r) => r[1] ?? "");
    for (const hedge of ["Often", "Varies", "Rarely"])
      expect(
        cells.some((c) => c.startsWith(hedge)),
        hedge,
      ).toBe(true);
    const gateway = plain(/id="gateway"[\s\S]*?(?=<h2)/.exec(m)?.[0] ?? "");
    for (const part of ["authentication", "rate limits, routing", "usage and token metering"])
      expect(gateway, part).toContain(part);
    expect(gateway).toContain("a gateway may be all you need");
    const both = plain(/id="both"[\s\S]*?(?=<h2)/.exec(m)?.[0] ?? "");
    expect(both).toContain("so you can use both");
    expect(t).toContain("You can use both.");
  });

  it("says only what Levyrail does at launch", () => {
    expect(t).toContain(
      "Every action goes the same way: policy, approval by a person when your policy asks, execution by the agent, an independent check where one is possible, and one receipt.",
    );
    expect(t).toContain(
      "A public page the agent names when it proposes, such as the published post. Levyrail reads it over HTTPS and compares it with what the agent declared. Everything else is marked SELF-REPORTED, or UNKNOWN when the outcome is unclear. A success reply from the agent never counts as verified.",
    );
    expect(t).toContain("Through the REST API, the MCP server, or the Python or TypeScript SDK.");
    expect(html).not.toMatch(/n8n/i);
    expect(t).toContain("Levyrail is not in the network path of your agent's calls.");
    expect(t).toContain("There is one token per action, valid at most 10 minutes.");
    expect(t).toContain(
      "If either changes after approval, the approval ends and the agent must propose the action again.",
    );
    // The content rules of landing.test.ts and of the brief, on the whole file.
    const all = plain(html.replace(/<script[\s\S]*?<\/script>/, " ")) + " " + html;
    expect(all).not.toMatch(
      /read-only|Slack|Telegram|white-label|Frankfurt|Author-only|keyed hash/i,
    );
    expect(all).not.toMatch(
      /\$\s?\d|USD|€|\d\s?%|per month|\/month|per client|reports? per client/i,
    );
    expect(all).not.toMatch(/\b(compliant|certified|guarantee[sd]?|Claude|Codex)\b/i);
    expect(all).not.toMatch(
      /many teams|most teams|trusted by|testimonial|customers? (say|love)|users (say|love)/i,
    );
    // a type of tool, not a product: no gateway, proxy or cloud product is named
    expect(all).not.toMatch(
      /\b(Kong|Apigee|Tyk|Cloudflare|Portkey|LiteLLM|Helicone|OpenRouter|Envoy|NGINX|AWS|Azure|OpenAI|Anthropic|Zapier|Make\.com)\b/i,
    );
  });

  it("never says Levyrail does the work", () => {
    const prose = plain(m.replace(/<table>[\s\S]*?<\/table>/, " "));
    const doesWork =
      /\bLevyrail (will |then |also |can )?(runs?|executes?|sends?|publish(es)?|posts?|performs?|pays?|does the work)\b/i;
    expect(prose).not.toMatch(doesWork);
    expect(prose).toContain("Levyrail does not do the work.");
    expect(prose).toContain("does the work with its own access");
  });

  it("reads on to the other pages, links no guide, and is in the sitemap", () => {
    const more = /id="more"[\s\S]*?<\/ul>/.exec(m)?.[0] ?? "";
    for (const href of [
      "/how-it-works",
      "/docs-receipts",
      "/levyrail-vs-approval-tools",
      "/levyrail-vs-building-it-yourself",
      "/glossary",
      "/faq",
      "/about",
    ]) {
      expect(more, href).toContain(`href="${href}"`);
      expect(read(`${href.slice(1)}.html`), href).not.toBe("");
    }
    // a guide lists the pages that link to it (landing-guides-2.test.ts): none from here
    for (const guide of [
      "guide-ai-agent-wordpress",
      "what-is-x402",
      "human-in-the-loop-ai-agents",
      "when-should-ai-agent-ask-approval",
      "ai-agent-audit-trail",
      "ai-agent-api-keys",
    ])
      expect(html, guide).not.toContain(`href="/${guide}"`);
    expect(read("sitemap.xml").split(`<loc>${url}</loc>`)).toHaveLength(2);
  });

  it("hedges what a gateway sees, in the prose too", () => {
    const prose = html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
    expect(prose).toContain("A gateway usually sees one request at a time.");
    expect(prose).toContain("So it is usually not built to:");
    expect(prose).not.toMatch(/A gateway sees one request|it is not built to/);
  });

  it("links the glossary once, under Read more", () => {
    expect(html.match(/href="\/glossary"/g)).toHaveLength(1);
    const more = /id="more"[\s\S]*?<\/ul>/.exec(m)?.[0] ?? "";
    expect(more).toContain('href="/glossary"');
  });
});
