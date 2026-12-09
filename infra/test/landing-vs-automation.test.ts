// "Levyrail vs workflow automation tools" (C6, #278): a comparison by type of tool, built like
// /levyrail-vs-approval-tools. It names no product, hedges what other tools do, says only what
// Levyrail does at launch (the agent or workflow does the work; Levyrail checks, it does not
// execute), and its FAQPage block repeats the questions on the page word for word.
// Two-tenant data: N/A (static text).
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const dir = resolve(import.meta.dirname, "../landing/public");
const file = "levyrail-vs-workflow-automation.html";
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
const squash = (s: string) => s.replace(/\s+/g, "");
const main = (html: string) => /<main[\s>][\s\S]*?<\/main>/.exec(html)?.[0] ?? "";

type Node = Record<string, unknown>;
const graph = (html: string): Node[] => {
  const m = /<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(html);
  if (!m) return [];
  return (JSON.parse(m[1] ?? "") as { "@graph": Node[] })["@graph"];
};

describe("Levyrail vs workflow automation tools", () => {
  const html = read(file);
  const m = main(html);
  const t = plain(m);

  it("exists, has one h1 and the sections of the comparison page", () => {
    expect(html, `${file} is missing`).not.toBe("");
    expect(html.match(/<h1[ >]/g)).toHaveLength(1);
    for (const id of ["automation", "gap", "compare", "when-enough", "when-levyrail", "questions"])
      expect(m, `#${id}`).toContain(`id="${id}"`);
    expect(m).toMatch(/<p class="lead">/);
    expect(m).toContain('<a class="btn btn-p" href="/early-access">Get early access</a>');
    expect(m).toContain('<a class="btn btn-s" href="/faq">Read the FAQ</a>');
  });

  it("copies the header and footer of the comparison page byte for byte", () => {
    const other = read("levyrail-vs-approval-tools.html");
    for (const tag of ["header", "footer"]) {
      const part = (h: string) => new RegExp(`<${tag}[\\s>][\\s\\S]*?</${tag}>`).exec(h)?.[0];
      expect(part(html), tag).toBeDefined();
      expect(part(html), tag).toBe(part(other));
    }
  });

  it("describes itself as a WebPage with a FAQPage, published by Levyrail", () => {
    const g = graph(html);
    const page = g.find((n) => n["@type"] === "WebPage");
    expect(page).toMatchObject({
      "@id": "https://levyrail.com/levyrail-vs-workflow-automation",
      url: "https://levyrail.com/levyrail-vs-workflow-automation",
      publisher: { "@id": "https://levyrail.com/#org" },
    });
    expect(html).toContain(`<title>${String(page?.name)}</title>`);
    expect(g.filter((n) => n["@type"] === "FAQPage")).toHaveLength(1);
  });

  it("the FAQPage questions are the h3s, and each answer is on the page", () => {
    const faq = graph(html).find((n) => n["@type"] === "FAQPage");
    const entities = (faq?.mainEntity ?? []) as Node[];
    const questions = /id="questions"[\s\S]*?(?=<h2)/.exec(m)?.[0] ?? "";
    const h3s = [...questions.matchAll(/<h3>([\s\S]*?)<\/h3>/g)].map((x) => plain(x[1] ?? ""));
    expect(h3s).toHaveLength(3);
    expect(entities.map((e) => e.name)).toEqual(h3s);
    for (const e of entities) {
      const answer = String((e.acceptedAnswer as Node).text);
      expect(squash(plain(questions)), answer).toContain(squash(answer));
    }
  });

  it("the table has a caption, a Levyrail column and at least five rows", () => {
    expect(m).toContain('<div class="table-wrap narrow">');
    const table = /<table>[\s\S]*?<\/table>/.exec(m)?.[0] ?? "";
    expect(table).toMatch(/<caption>\s*\S[\s\S]*?<\/caption>/);
    expect(table).toContain('<th scope="col">Levyrail</th>');
    expect(table).not.toMatch(/<th\b[^>]*>\s*<\/th>/);
    const rows = /<tbody>([\s\S]*?)<\/tbody>/.exec(table)?.[1] ?? "";
    expect(rows.match(/<th scope="row">/g)?.length ?? 0).toBeGreaterThanOrEqual(5);
  });

  it("names no product, says self-reported, and never says Levyrail does the work", () => {
    const all = plain(html.replace(/<script[\s\S]*?<\/script>/, " ")) + " " + html;
    expect(all).not.toMatch(/n8n|Zapier|Make\.com|IFTTT|Power Automate|Workato/i);
    expect(t).toMatch(/self-reported/i);
    // case-sensitive: the "Levyrail" column header is followed by the row "Runs the steps…"
    expect(all).not.toMatch(/Levyrail (runs|executes|sends|publishes)\b/);
  });

  it("reads on to the other pages, and is in the sitemap", () => {
    const more = /id="more"[\s\S]*?<\/ul>/.exec(m)?.[0] ?? "";
    for (const href of [
      "/levyrail-vs-approval-tools",
      "/how-it-works",
      "/approve-ai-agent-actions",
      "/verify-ai-agent-actions",
      "/faq",
      "/about",
    ])
      expect(more, href).toContain(`href="${href}"`);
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
    expect(read("sitemap.xml")).toContain(
      "<loc>https://levyrail.com/levyrail-vs-workflow-automation</loc>",
    );
  });
});
