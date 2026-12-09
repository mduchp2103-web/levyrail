// "Levyrail vs building agent approvals yourself" (C6, #278): a comparison by type of work of an
// in-house build (a team adding its own approval step, audit log and checks to an agent) and
// Levyrail, built like /levyrail-vs-workflow-automation. It is fair to the in-house build (never a
// flat "No" about it), says only what Levyrail does at launch (the agent does the work; Levyrail
// checks, it does not execute), and its FAQPage block repeats the questions on the page word for word.
// Two-tenant data: N/A (static text).
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const dir = resolve(import.meta.dirname, "../landing/public");
const file = "levyrail-vs-building-it-yourself.html";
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
/** Each body row of the first table: [row header, in-house cell, Levyrail cell], as plain text. */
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

describe("Levyrail vs building agent approvals yourself", () => {
  const html = read(file);
  const m = main(html);
  const t = plain(m);
  const url = "https://levyrail.com/levyrail-vs-building-it-yourself";

  it("exists, has one h1 and the sections of the comparison page", () => {
    expect(html, `${file} is missing`).not.toBe("");
    expect(html.match(/<h1[ >]/g)).toHaveLength(1);
    for (const id of [
      "diy",
      "cost",
      "compare",
      "when-enough",
      "when-levyrail",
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
    expect(part(html, "header")).toBe(part(read("levyrail-vs-workflow-automation.html"), "header"));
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
    expect(table).toContain('<th scope="col">In-house build</th>');
    expect(table).toContain('<th scope="col">Levyrail</th>');
    expect(table).not.toMatch(/<th\b[^>]*>\s*<\/th>/);
  });

  it("pins what the table says, row by row", () => {
    expect(rowsOf(m)).toEqual([
      [
        "Full control over how it works",
        "Yes",
        "You set the rules, and what is allowed without a person; the steps stay the same",
      ],
      [
        "Fits your own stack",
        "Yes, you build it for your stack",
        "Connects through API, MCP server, Python or TypeScript SDK",
      ],
      ["Who builds and maintains it", "Your team", "Levyrail; you keep your rules up to date"],
      ["A person approves before the agent acts", "Up to you", "Yes, when your policy asks"],
      [
        "The approval covers the exact content and target",
        "Possible, with work",
        "Yes. Any change after approval invalidates it",
      ],
      [
        "One execution token per action",
        "Possible, with work",
        "Yes. Issued once a rule allows it or a person approves; valid at most 10 minutes",
      ],
      [
        "Independent check of the result",
        "Varies",
        "Yes, by reading a public page the agent names; otherwise marked SELF-REPORTED",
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
        "Kill switch for all agents or one API key",
        "Up to you",
        "Yes. Levyrail never switches it off; a person of your organisation does",
      ],
      ["One receipt per action", "Your own logs", "Yes"],
    ]);
  });

  it("is fair to an in-house build: never a flat No about it, and it says what it gives", () => {
    for (const r of rowsOf(m)) {
      expect(r[1], r[0]).not.toMatch(/^No\b/);
      expect(r[2], r[0]).not.toMatch(/\b(Varies|Up to you|Possible, with work)\b/);
    }
    const diy = plain(/id="diy"[\s\S]*?(?=<h2)/.exec(m)?.[0] ?? "");
    expect(diy).toContain("You decide every detail.");
    expect(diy).toMatch(/fits your stack/);
    const cost = plain(/id="cost"[\s\S]*?(?=<h2)/.exec(m)?.[0] ?? "");
    for (const part of [
      "policy",
      "exact content and target",
      "one-time execution token",
      "independent check",
      "kill switch",
      "budget check",
      "one receipt per action",
    ])
      expect(cost, part).toContain(part);
    expect(cost).toContain("Each part is possible.");
  });

  it("says only what Levyrail does at launch", () => {
    expect(t).toContain(
      "Every action goes the same way: policy, approval by a person when your policy asks, execution by the agent, an independent check where one is possible, and one receipt.",
    );
    expect(t).toContain(
      "A public page the agent names when it proposes, such as the published post. Levyrail reads it over HTTPS and compares it with what the agent declared. Everything else is marked SELF-REPORTED, or UNKNOWN when the outcome is unclear. A success reply from the agent never counts as verified.",
    );
    expect(t).toContain("Through the API, the MCP server, or the Python or TypeScript SDK.");
    // n8n is not available at launch (#278 7551702136).
    expect(html).not.toMatch(/\bn8n\b/i);
    // The content rules of landing.test.ts and of the brief, on the whole file.
    const all = plain(html.replace(/<script[\s\S]*?<\/script>/, " ")) + " " + html;
    expect(all).not.toMatch(
      /read-only|Slack|Telegram|white-label|Frankfurt|Author-only|keyed hash/i,
    );
    expect(all).not.toMatch(
      /\$\s?\d|USD|€|\d\s?%|per month|\/month|per client|reports? per client/i,
    );
    expect(all).not.toMatch(/\b(compliant|certified|guarantee[sd]?|Claude|Codex)\b/i);
    expect(all).not.toMatch(/many teams|trusted by|testimonial|customers? (say|love)/i);
  });

  it("never says Levyrail does the work", () => {
    const prose = plain(m.replace(/<table>[\s\S]*?<\/table>/, " "));
    const doesWork =
      /\bLevyrail (will |then |also |can )?(runs?|executes?|sends?|publish(es)?|posts?|performs?|pays?|does the work)\b/i;
    expect(prose).not.toMatch(doesWork);
    expect(prose).toContain("Levyrail does not do the work.");
    expect(prose).toContain("Levyrail never executes the action.");
  });

  it("reads on to the other pages, links no guide, and is in the sitemap", () => {
    const more = /id="more"[\s\S]*?<\/ul>/.exec(m)?.[0] ?? "";
    for (const href of [
      "/how-it-works",
      "/docs-receipts",
      "/levyrail-vs-approval-tools",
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
    expect(read("sitemap.xml")).toContain(`<loc>${url}</loc>`);
  });
});
