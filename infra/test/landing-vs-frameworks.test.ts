// "Levyrail vs human-in-the-loop in agent frameworks" (C6, #278): a comparison by type of tool of a
// pause in an agent framework (an interrupt or a confirm step in code) and Levyrail, built like
// /levyrail-vs-building-it-yourself. It is fair to the frameworks (never a flat "No", hedged in the
// table and in the prose, no product names, no claim about what other people do), says only what
// Levyrail does at launch, says the two can be used together, and its FAQPage block repeats the
// questions on the page word for word.
// Two-tenant data: N/A (static text).
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const dir = resolve(import.meta.dirname, "../landing/public");
const file = "levyrail-vs-agent-frameworks.html";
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
/** Each body row of the first table: [row header, framework cell, Levyrail cell], as plain text. */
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

describe("Levyrail vs human-in-the-loop in agent frameworks", () => {
  const html = read(file);
  const m = main(html);
  const t = plain(m);
  const url = "https://levyrail.com/levyrail-vs-agent-frameworks";
  const prose = plain(m.replace(/<table>[\s\S]*?<\/table>/, " "));
  const section = (id: string) =>
    plain(new RegExp(`id="${id}"[\\s\\S]*?(?=<h2)`).exec(m)?.[0] ?? "");

  it("exists, has one h1 and the sections of the comparison page", () => {
    expect(html, `${file} is missing`).not.toBe("");
    expect(html.match(/<h1[ >]/g)).toHaveLength(1);
    expect(t).toMatch(/^Levyrail vs human-in-the-loop in agent frameworks /);
    for (const id of [
      "frameworks",
      "gap",
      "compare",
      "when-enough",
      "when-levyrail",
      "both",
      "questions",
      "more",
    ])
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

  it("has the head of a comparison page, and the WebPage matches it", () => {
    const title = /<title>([^<]*)<\/title>/.exec(html)?.[1] ?? "";
    expect(title).toBe("Levyrail vs human-in-the-loop in agent frameworks · Levyrail");
    expect(title.length).toBeLessThanOrEqual(65);
    const desc = /<meta\s+name="description"\s+content="([^"]*)"/.exec(html)?.[1] ?? "";
    expect(desc.length).toBeGreaterThanOrEqual(70);
    expect(desc.length).toBeLessThanOrEqual(160);
    expect(html).toContain(`<link rel="canonical" href="${url}" />`);
    expect(html).toContain(`<meta property="og:url" content="${url}" />`);
    expect(html).toContain('<meta property="og:type" content="article" />');
    expect(html).toContain('<meta property="og:image" content="https://levyrail.com/og.png" />');
    expect(html).toContain('<meta name="twitter:card" content="summary_large_image" />');
    expect(html.replace(/\s+/g, " ")).toContain(`<meta property="og:title" content="${title}" />`);

    const g = graph(html);
    expect(g).toHaveLength(2);
    const page = g.find((n) => n["@type"] === "WebPage");
    expect(page).toMatchObject({
      "@id": url,
      url,
      name: title,
      description: desc,
      inLanguage: "en",
      publisher: { "@id": "https://levyrail.com/#org" },
    });
    expect(g.filter((n) => n["@type"] === "FAQPage")).toHaveLength(1);
  });

  it("the FAQPage questions are the h3s, and each answer is on the page word for word", () => {
    const faq = graph(html).find((n) => n["@type"] === "FAQPage");
    const entities = (faq?.mainEntity ?? []) as Node[];
    const questions = /id="questions"[\s\S]*?(?=<h2)/.exec(m)?.[0] ?? "";
    const h3s = [...questions.matchAll(/<h3>([\s\S]*?)<\/h3>/g)].map((x) => plain(x[1] ?? ""));
    const answers = [...questions.matchAll(/<\/h3>\s*<p>([\s\S]*?)<\/p>/g)].map((x) =>
      plain(x[1] ?? ""),
    );
    expect(h3s.length).toBe(5);
    expect(entities.map((e) => e.name)).toEqual(h3s);
    expect(entities.map((e) => String((e.acceptedAnswer as Node).text))).toEqual(answers);
  });

  it("the table has a caption, a focusable named wrapper and a Levyrail column", () => {
    expect(m).toContain(
      '<div class="table-wrap narrow" tabindex="0" role="group" aria-labelledby="compare">',
    );
    const table = /<table>[\s\S]*?<\/table>/.exec(m)?.[0] ?? "";
    expect(table).toMatch(/<caption>\s*\S[\s\S]*?<\/caption>/);
    expect(table).toContain('<th scope="col">Pause in an agent framework</th>');
    expect(table).toContain('<th scope="col">Levyrail</th>');
    expect(table).not.toMatch(/<th\b[^>]*>\s*<\/th>/);
  });

  it("pins what the table says, row by row", () => {
    expect(rowsOf(m)).toEqual([
      ["Pause a run and ask a person", "Often, in your code", "Yes, when your policy asks"],
      [
        "Where the rules live",
        "In your agent's code",
        "In a policy outside the agent, checked before every action",
      ],
      [
        "Who approves",
        "Up to you",
        "A person in the Levyrail dashboard; agent keys cannot approve",
      ],
      [
        "The approval covers the exact content and target",
        "Possible, with work",
        "Yes. A change after approval ends it; the agent must propose it again",
      ],
      [
        "One execution token per action",
        "Possible, with work",
        "Yes. Issued once a rule allows it or a person approves; valid at most 10 minutes",
      ],
      [
        "Independent check of the result",
        "Varies",
        "Yes for WordPress, a public URL and a generic HTTP check; otherwise marked SELF-REPORTED",
      ],
      [
        "Says when the outcome is unknown",
        "Up to you",
        "Yes. Marked UNKNOWN for a person to review",
      ],
      [
        "Budget checked before approval",
        "Possible, with work",
        "Yes. An action over budget is refused when the agent proposes it",
      ],
      [
        "Kill switch for the organisation or one API key",
        "Up to you",
        "Yes. New actions refused and issued tokens revoked; only a person turns it off",
      ],
      ["Record of each action", "Varies, often your own logs", "One receipt per action"],
      [
        "Works the same across agents",
        "Often tied to one framework",
        "Yes. Connects through the REST API, the MCP server or the Python SDK",
      ],
      [
        "Who runs the action",
        "Your agent",
        "Your agent, with its own access; Levyrail never executes it",
      ],
    ]);
  });

  it("is fair to agent frameworks: never a flat No, hedged in the table and the prose", () => {
    const rows = rowsOf(m);
    for (const r of rows) {
      expect(r[1], r[0]).not.toMatch(/^No\b/);
      expect(r[2], r[0]).not.toMatch(/\b(Varies|Up to you|Possible, with work|Often)\b/);
    }
    const cells = rows.map((r) => r[1] ?? "");
    for (const hedge of [/^Often\b/, /^Varies\b/, /^Up to you$/, /^Possible, with work$/])
      expect(
        cells.some((c) => hedge.test(c)),
        String(hedge),
      ).toBe(true);
    expect(plain(/<caption>([\s\S]*?)<\/caption>/.exec(m)?.[1] ?? "")).toMatch(/\busually\b/);
    expect(plain(/<p class="lead">([\s\S]*?)<\/p>/.exec(m)?.[1] ?? "")).toMatch(
      /\boften\b[\s\S]*\busually\b/,
    );
    expect(section("frameworks")).toContain("You decide when it stops");
    expect(section("frameworks")).toMatch(/\busually\b/);
    expect(section("gap")).toMatch(/\busually up to you\b/);
    expect(section("gap")).toContain("Each part is possible in code.");
    expect(prose).not.toMatch(/\bNo\b(?!\. Levyrail never executes)/);
  });

  it("says the two work together", () => {
    expect(m).toContain('<h2 id="both">You can use both</h2>');
    expect(section("both")).toContain("They work well together.");
    expect(t).toContain("Yes. You can use both.");
  });

  it("says only what Levyrail does at launch", () => {
    expect(t).toContain(
      "Every action goes the same way: policy, approval by a person when your policy asks, execution by the agent, an independent check where one is possible, and one receipt.",
    );
    expect(t).toContain(
      "Posts on WordPress, a public URL and a generic HTTP check. Everything else is marked SELF-REPORTED, or UNKNOWN when the outcome is unclear. A success reply from the agent never counts as verified.",
    );
    expect(t).toContain("connects through the REST API, the MCP server or the Python SDK");
    expect(t).toContain("Then Levyrail cannot stop it.");
    expect(t).toContain("an agent that never asks is outside it");
    // The content rules of landing.test.ts and of the brief, on the whole file.
    const all = plain(html.replace(/<script[\s\S]*?<\/script>/, " ")) + " " + html;
    expect(all).not.toMatch(
      /read-only|Slack|Telegram|white-label|Frankfurt|Author-only|keyed hash/i,
    );
    expect(all).not.toMatch(
      /\$\s?\d|USD|€|\d\s?%|per month|\/month|per client|reports? per client/i,
    );
    expect(all).not.toMatch(/\b(compliant|certified|guarantee[sd]?|Claude|Codex|caps?)\b/i);
    expect(all).not.toMatch(/cost cap/i);
    expect(all).not.toMatch(/many teams|most teams|trusted by|testimonial|customers? (say|love)/i);
    expect(all).not.toMatch(/TypeScript|npm|\bn8n\b/i);
    expect(t).not.toMatch(/\b(teammates?|editors?|invit(e|es|ed|ation)|roles?)\b/i);
    expect(all).not.toMatch(/\b(set|change)s? (the |a |your )?budgets?\b/i);
    // no product or framework names
    expect(all).not.toMatch(
      /\b(LangGraph|LangChain|CrewAI|AutoGen|AG2|OpenAI|Semantic Kernel|LlamaIndex|Mastra|Vercel|Haystack|Pydantic|Zapier|Temporal|Agents SDK|Gemini|GPT)\b/i,
    );
  });

  it("never says Levyrail does the work", () => {
    const doesWork =
      /\bLevyrail (will |then |also |can )?(runs?|executes?|sends?|publish(es)?|posts?|performs?|pays?|does the work)\b/i;
    expect(prose).not.toMatch(doesWork);
    expect(prose).toContain("Levyrail does not do the work.");
    expect(prose).toContain("Levyrail never executes the action.");
  });

  it("reads on to the other pages, links no guide, and is in the sitemap once", () => {
    const more = /id="more"[\s\S]*?<\/ul>/.exec(m)?.[0] ?? "";
    const links = [...more.matchAll(/href="\/([^"#]*)"/g)].map((x) => x[1] ?? "");
    for (const slug of [
      "how-it-works",
      "docs-receipts",
      "levyrail-vs-approval-tools",
      "levyrail-vs-agent-observability",
      "levyrail-vs-workflow-automation",
      "levyrail-vs-building-it-yourself",
      "glossary",
      "faq",
      "about",
    ])
      expect(links, slug).toContain(slug);
    expect(new Set(links).size).toBe(links.length);
    for (const slug of links) expect(read(`${slug}.html`), slug).not.toBe("");
    expect(links.filter((h) => h === "glossary")).toHaveLength(1);
    expect(m.match(/href="\/glossary"/g)).toHaveLength(1);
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
    const sitemap = read("sitemap.xml");
    expect(sitemap.split(`<loc>${url}</loc>`)).toHaveLength(2);
    expect(sitemap).toContain(
      "<url><loc>https://levyrail.com/levyrail-vs-building-it-yourself</loc></url>\n  <url><loc>https://levyrail.com/levyrail-vs-agent-frameworks</loc></url>",
    );
  });
});
