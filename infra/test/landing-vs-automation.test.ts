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
/** Each body row of the first table: [row header, automation cell, Levyrail cell], as plain text. */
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

  it("pins what the table says, row by row", () => {
    const rows = rowsOf(m);
    const row = (name: string) => rows.find((r) => r[0] === name) ?? [];
    for (const r of rows) expect(r, r[0]).toHaveLength(3);
    expect(row("Runs the steps of a workflow")[1]).toBe("Yes");
    expect(row("Runs the steps of a workflow")[2]).toMatch(/^No\./);
    expect(row("Checks the result at the source")[2]).toMatch(/otherwise marked self-reported$/);
    expect(row("The approval covers one exact version")[1]).toBe("Varies");
    expect(row("Says when the outcome is unknown")[1]).toBe(
      "Shows errors; an unclear result usually looks like a failure",
    );
    for (const r of rows) expect(r[2], r[0]).not.toMatch(/\b(Rarely|Varies)\b/);
    const caption = /<caption>([\s\S]*?)<\/caption>/.exec(m)?.[1] ?? "";
    expect(plain(caption)).toMatch(/vary; check the one you use\.$/);
  });

  it("says what is verified at launch, and is fair to automation tools", () => {
    expect(t).toContain(
      "Levyrail then reads the result back where it can: posts on WordPress, a public web page and a simple web check at launch. Everything else is marked self-reported.",
    );
    const gap = plain(/id="gap"[\s\S]*?(?=<h2)/.exec(m)?.[0] ?? "");
    expect(gap).toMatch(/usually show failed steps and send error alerts/);
    expect(gap).toMatch(/some retry a timed-out step/);
    expect(gap).toContain("Some offer an approval step you add yourself; in others you build it.");
    expect(gap).not.toMatch(/if you build it at all/);
  });

  it("claims no users before launch, and nothing the product does not do", () => {
    expect(html).not.toMatch(/many teams/i);
    expect(t).toContain("You can use both together.");
    expect(t).toContain(
      "Any workflow that can make an HTTP call with an agent API key can propose the action to Levyrail, wait for the approval, do the work itself, then report the result.",
    );
    // The content rules of landing-content.test.ts, for this page.
    expect(t).not.toMatch(/read-only|Slack|Telegram|white-label/i);
    expect(t).not.toMatch(
      /customers? (say|love)|trusted by|testimonial|\d[\d,.]*\+? (teams|companies|agencies|users|customers)\b|\b\d+x (faster|safer|cheaper)/i,
    );
    expect(t).not.toMatch(/\b(always|100) (safe|secure)\b|unhackable|bank-grade/i);
  });

  it("names no product, says self-reported, and never says Levyrail does the work", () => {
    const all = plain(html.replace(/<script[\s\S]*?<\/script>/, " ")) + " " + html;
    expect(all).not.toMatch(/n8n|Zapier|Make\.com|IFTTT|Power Automate|Workato/i);
    expect(t).toMatch(/self-reported/i);
    // On the text without the table, whose "Levyrail" column header precedes the row "Runs…".
    const prose = plain(m.replace(/<table>[\s\S]*?<\/table>/, " "));
    const doesWork =
      /\bLevyrail (will |then |also |can )?(runs?|executes?|sends?|publish(es)?|posts?|performs?|pays?|does the work)\b/i;
    expect(prose).not.toMatch(doesWork);
    expect(prose).toContain("Levyrail does not do the work.");
    expect("Levyrail does not do the work.").not.toMatch(doesWork);
    expect("Levyrail then publishes it.").toMatch(doesWork);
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
