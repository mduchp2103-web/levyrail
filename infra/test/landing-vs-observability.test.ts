// "Levyrail vs observability tools" (C6, #278 7547814077): an honest comparison by type of tool,
// like the home page's #compare columns. No product is named, claims about other tools are hedged,
// and what is said about Levyrail is what it does at launch: it decides before the action, the agent
// acts, Levyrail checks where it can read the result back and says self-reported otherwise.
// Two-tenant data: N/A (static text).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const dir = resolve(import.meta.dirname, "../landing/public");
const read = (name: string) => readFileSync(resolve(dir, name), "utf8");
const slug = "levyrail-vs-agent-observability";
const html = read(`${slug}.html`);
const main = /<main[\s>][\s\S]*?<\/main>/.exec(html)?.[0] ?? "";
const text = (s: string) =>
  s
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, " ");

describe("Levyrail vs observability tools", () => {
  it("has the sections of a comparison page, in order", () => {
    const ids = [
      "observability",
      "gap",
      "compare",
      "when-enough",
      "when-levyrail",
      "questions",
      "more",
    ];
    const at = ids.map((id) => main.indexOf(`id="${id}"`));
    for (const [i, pos] of at.entries()) expect(pos, ids[i]).toBeGreaterThan(0);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(html.match(/<h1[ >]/g)).toHaveLength(1);
  });

  it("compares in a captioned table with a Levyrail column", () => {
    const table = /<table>[\s\S]*?<\/table>/.exec(main)?.[0] ?? "";
    expect(table).toMatch(/<caption>[\s\S]*check the one you use\.[\s\S]*<\/caption>/);
    expect(table).toContain('<th scope="col">Levyrail</th>');
    expect(table.match(/<th scope="row">/g)?.length ?? 0).toBeGreaterThanOrEqual(5);
    const row = (head: string) =>
      [...table.matchAll(/<tr>([\s\S]*?)<\/tr>/g)]
        .map((r) =>
          [...(r[1] ?? "").matchAll(/<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/g)].map((c) =>
            text(c[1] ?? "").trim(),
          ),
        )
        .find((cells) => cells[0] === head);
    // Levyrail checks only where it can read the result back (BETA_SCOPE §1.6, hard rule 6)
    expect(row("Checks the result at the source")).toEqual([
      "Checks the result at the source",
      "Rarely",
      "Yes where it can read it back, otherwise marked self-reported",
    ]);
    // delegated mode (§1.3): Levyrail refuses a proposal; it cannot stop an agent that does not ask
    expect(row("Refuses an action before it runs")?.[2]).toMatch(/^Yes, when the agent asks first/);
    // claims about other tools are hedged, never a flat "No"
    for (const r of [...table.matchAll(/<tr>([\s\S]*?)<\/tr>/g)].slice(1)) {
      const cells = [...(r[1] ?? "").matchAll(/<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/g)];
      expect(text(cells[1]?.[1] ?? "").trim()).not.toMatch(/^No\b/);
    }
  });

  it("names no product and claims only what ships at launch", () => {
    const t = text(main);
    expect(t).not.toMatch(
      /LangSmith|Langfuse|Helicone|Datadog|Arize|OpenTelemetry|Sentry|Grafana|New Relic|Honeycomb|Weights & Biases|Phoenix|Braintrust|AgentOps|Traceloop|Laminar/i,
    );
    expect(t).toMatch(/self-reported/i);
    expect(t).toMatch(/Levyrail does not replace any of this\./);
    expect(t).not.toMatch(
      /Levyrail (will |can )?(publish|run|execute|send|pay)|read-only|Slack|Telegram|white-label/i,
    );
    expect(t).toMatch(
      /A public page the agent names when it proposes, such as the published post\. Levyrail reads it over HTTPS and compares it with what the agent declared\./,
    );
  });

  it("its structured data repeats the questions and answers on the page", () => {
    const raw = /<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(html)?.[1];
    if (!raw) throw new Error("no structured data block");
    const g = (JSON.parse(raw) as { "@graph": Record<string, unknown>[] })["@graph"];
    const page = g.find((n) => n["@type"] === "WebPage");
    expect(page?.url).toBe(`https://levyrail.com/${slug}`);
    expect(page?.["@id"]).toBe(`https://levyrail.com/${slug}`);
    expect(page?.name).toBe(/<title>([^<]+)<\/title>/.exec(html)?.[1]);
    expect(page?.description).toBe(
      /<meta\s+name="description"\s+content="([^"]*)"/.exec(html)?.[1]?.replace(/&#x27;/g, "'"),
    );
    expect(page?.publisher).toEqual({ "@id": "https://levyrail.com/#org" });
    expect(g.filter((n) => n["@type"] === "WebPage")).toHaveLength(1);
    const faq = g.find((n) => n["@type"] === "FAQPage");
    const entities = (faq?.mainEntity ?? []) as {
      name: string;
      acceptedAnswer: { text: string };
    }[];
    const h3s = [...main.matchAll(/<h3>([\s\S]*?)<\/h3>/g)].map((x) => text(x[1] ?? "").trim());
    expect(entities.map((e) => e.name)).toEqual(h3s);
    expect(h3s.length).toBe(3);
    const flat = text(main).replace(/\s/g, "");
    for (const e of entities) expect(flat).toContain(e.acceptedAnswer.text.replace(/\s/g, ""));
  });

  it("links to the related pages, the FAQ and About, and is in the sitemap", () => {
    for (const href of [
      "/levyrail-vs-approval-tools",
      "/how-it-works",
      "/verify-ai-agent-actions",
      "/docs-receipts",
      "/faq",
      "/about",
    ])
      expect(main).toContain(`href="${href}"`);
    expect(main).toContain('<a class="btn btn-p" href="/early-access">Get early access</a>');
    expect(read("sitemap.xml")).toContain(`<loc>https://levyrail.com/${slug}</loc>`);
    // reachable from the other comparison page, not only from the sitemap
    expect(read("levyrail-vs-approval-tools.html")).toContain(`href="/${slug}"`);
  });
});
