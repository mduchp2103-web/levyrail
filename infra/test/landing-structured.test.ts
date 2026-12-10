// Structured data on /about and /faq, and robots.txt (C6, #278 7546593463). /about describes the
// organisation and its founder; the content pages point to the same @id as their publisher. The
// FAQPage block copies the questions and answers on /faq word for word, so a change on the page
// without the block fails here. robots.txt lets the AI crawlers in and names the sitemap.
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

type Node = Record<string, unknown>;
const graph = (html: string): Node[] => {
  const m = /<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(html);
  if (!m) throw new Error("no structured data block");
  const data = JSON.parse(m[1] ?? "") as { "@context": string; "@graph": Node[] };
  expect(data["@context"]).toBe("https://schema.org");
  return data["@graph"];
};
const byType = (g: Node[], type: string) => {
  const found = g.filter((n) => n["@type"] === type);
  expect(found, type).toHaveLength(1);
  const [node] = found;
  if (!node) throw new Error(`no ${type}`);
  return node;
};

describe("/about structured data", () => {
  const g = graph(read("about.html"));
  const org = byType(g, "Organization");
  const person = byType(g, "Person");
  const page = byType(g, "AboutPage");

  it("names the organisation with the @id the content pages use as publisher", () => {
    expect(org["@id"]).toBe("https://levyrail.com/#org");
    expect(org.name).toBe("Levyrail");
    expect(org.url).toBe("https://levyrail.com/");
    expect(org.email).toBe("dev@levyrail.com");
    expect(org.founder).toEqual({ "@id": person["@id"] });
    const content = read("how-it-works.html");
    expect(content).toContain('"@id": "https://levyrail.com/#org"');
  });

  it("names the founder as the page does, in Warsaw, Poland", () => {
    // only what the page says (#278 7552265513, 7554222732): no address; profile links only those
    // Đức gave (#278 7581809206), checked in landing-founder-seo.test.ts
    expect(Object.keys(person).sort()).toEqual(
      [
        "@id",
        "@type",
        "affiliation",
        "alternateName",
        "description",
        "homeLocation",
        "jobTitle",
        "name",
        "nationality",
        "sameAs",
        "worksFor",
      ].sort(),
    );
    expect(person.name).toBe("Duc Do");
    expect(person.alternateName).toEqual(["Đỗ Minh Đức", "Do Minh Duc", "Duc Do"]);
    expect(person.worksFor).toEqual({ "@id": org["@id"] });
    expect(person.homeLocation).toEqual({ "@type": "Place", name: "Warsaw, Poland" });
    expect(plain(read("about.html"))).toContain(
      "founded by Duc Do (Đỗ Minh Đức), based in Warsaw, Poland",
    );
  });

  it("describes the about page itself", () => {
    expect(page.url).toBe("https://levyrail.com/about");
    expect(read("about.html")).toContain(`<title>${String(page.name)}</title>`);
    expect(page.mainEntity).toEqual({ "@id": person["@id"] });
  });
});

describe("/faq structured data", () => {
  const html = read("faq.html");
  const faq = byType(graph(html), "FAQPage");
  const body = (html.split("<h1>")[1] ?? "").split('<div class="actions">')[0] ?? "";
  const onPage = [...body.matchAll(/<h2[^>]*>([\s\S]*?)<\/h2>([\s\S]*?)(?=<h2|$)/g)].map((m) => ({
    q: plain(m[1] ?? ""),
    a: plain(m[2] ?? ""),
  }));

  it("lists every question on the page, in order, with the same answer", () => {
    const entities = faq.mainEntity as Node[];
    expect(onPage.length).toBeGreaterThanOrEqual(5);
    expect(
      entities.map((e) => ({
        q: e.name,
        a: (e.acceptedAnswer as Node).text,
      })),
    ).toEqual(onPage);
    for (const e of entities) {
      expect(e["@type"]).toBe("Question");
      expect((e.acceptedAnswer as Node)["@type"]).toBe("Answer");
    }
  });

  it("points to the page and its publisher", () => {
    expect(faq.url).toBe("https://levyrail.com/faq");
    expect(html).toContain(`<h1>${String(faq.name)}</h1>`);
    expect(faq.publisher).toEqual({ "@id": "https://levyrail.com/#org" });
  });
});

describe("robots.txt", () => {
  const robots = read("robots.txt");
  const groups = robots
    .split(/\n\s*\n/)
    .map((g) => g.trim())
    .filter((g) => g.startsWith("User-agent:"));

  it.each(["*", "GPTBot", "ClaudeBot", "PerplexityBot", "Google-Extended"])(
    "lets %s read the whole site",
    (agent) => {
      const mine = groups.filter((g) => g.split("\n")[0] === `User-agent: ${agent}`);
      expect(mine, agent).toHaveLength(1);
      expect(mine[0]).toMatch(/^Allow: \/$/m);
      expect(robots).not.toMatch(/^Disallow:\s*\S/m);
    },
  );

  it("names the sitemap", () => {
    expect(robots).toMatch(/^Sitemap: https:\/\/levyrail\.com\/sitemap\.xml$/m);
  });
});
