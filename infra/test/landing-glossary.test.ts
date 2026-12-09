// The glossary (C6, #278) defines the words Levyrail uses, only as the product works at launch.
// Its DefinedTermSet repeats each term and definition on the page word for word, so search
// engines and readers see the same text.
// Two-tenant data: N/A (static text).
import { readFileSync } from "node:fs";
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
  decode(s.replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();

const html = read("glossary.html");
const main = /<main[\s>][\s\S]*?<\/main>/.exec(html)?.[0] ?? "";
const footer = (s: string) => /<footer>[\s\S]*?<\/footer>/.exec(s)?.[0] ?? "";

type Node = Record<string, unknown>;
const graph = (): Node[] => {
  const m = /<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(html);
  if (!m) return [];
  return (JSON.parse(m[1] ?? "") as { "@graph": Node[] })["@graph"];
};
const ofType = (t: string) => graph().find((n) => n["@type"] === t);

/** Each <h3 id> with the paragraph after it: [id, term, definition]. */
const onPage = (): string[][] =>
  [...main.matchAll(/<h3 id="([^"]+)">([\s\S]*?)<\/h3>\s*<p>([\s\S]*?)<\/p>/g)].map((m) => [
    m[1] ?? "",
    plain(m[2] ?? ""),
    plain(m[3] ?? ""),
  ]);

describe("glossary page", () => {
  it("has one H1, links to /faq and /about, and a Get early access button", () => {
    expect(html.match(/<h1[\s>]/g)).toHaveLength(1);
    expect(main).toContain('href="/faq"');
    expect(main).toContain('href="/about"');
    expect(main).toMatch(/<a class="btn btn-p" href="\/early-access">Get early access<\/a>/);
  });

  it("is in the sitemap and has the /about footer", () => {
    expect(read("sitemap.xml")).toContain("<loc>https://levyrail.com/glossary</loc>");
    expect(footer(html)).toBe(footer(read("about.html")));
  });

  it("defines the launch terms, each once", () => {
    const terms = onPage().map((t) => t[1]);
    expect(terms).toEqual([
      "Action",
      "Policy",
      "Approval",
      "Invalidated approval",
      "Budget",
      "Delegated mode",
      "Execution token",
      "Kill switch",
      "Agent key",
      "Receipt",
      "Verified",
      "Observed",
      "Self-reported",
      "Unknown",
      "Pending cost",
    ]);
  });

  it("states the launch facts it relies on", () => {
    const text: Record<string, string | undefined> = Object.fromEntries(
      onPage().map((t) => [t[1] ?? "", t[2] ?? ""]),
    );
    expect(text["Execution token"]).toContain("at most 10 minutes");
    expect(text["Delegated mode"]).toContain("never carries out the action");
    expect(text["Agent key"]).toContain("cannot approve");
    expect(text["Kill switch"]).toContain("tokens already issued are revoked");
    expect(text["Kill switch"]).toContain("Only a person turns it off");
    expect(text["Invalidated approval"]).toContain("the agent must propose it again");
    expect(text["Execution token"]).toContain("The agent asks for it");
    expect(text["Pending cost"]).toContain("never as zero");
    expect(text["Self-reported"]).toContain("never counts as verified");
    expect(text["Budget"]).toContain("before anyone approves");
  });

  it("repeats every term and definition word for word in its DefinedTermSet", () => {
    const set = ofType("DefinedTermSet");
    const listed = (set?.hasDefinedTerm ?? []) as Node[];
    expect(listed.map((t) => [t.name, t.description])).toEqual(onPage().map((t) => [t[1], t[2]]));
    for (const [id] of onPage()) {
      expect(listed.map((t) => t.url)).toContain(`https://levyrail.com/glossary#${id}`);
    }
  });

  it("has a WebPage node that matches the head", () => {
    const page = ofType("WebPage");
    expect(page?.url).toBe("https://levyrail.com/glossary");
    expect(page?.description).toBe(
      decode(/<meta\s+name="description"\s+content="([^"]*)"/.exec(html)?.[1] ?? ""),
    );
  });

  it("links to no guide page (guides are linked only from the use-case pages)", () => {
    for (const g of [
      "guide-ai-agent-wordpress",
      "what-is-x402",
      "human-in-the-loop-ai-agents",
      "when-should-ai-agent-ask-approval",
      "ai-agent-audit-trail",
      "ai-agent-api-keys",
    ]) {
      expect(main).not.toContain(`href="/${g}"`);
    }
  });
});
