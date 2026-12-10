// The founder's name in search and in AI answers (C6, #278 7580618930, 7581809206).
// - /about: the Person's sameAs is the one list of the founder's profiles. To add one, add it to
//   sameAs and to GIVEN below in the same PR. Only profiles Đức gave go in (today GitHub; LinkedIn
//   after the debut). The page has no place for profile links, so it links none.
// - llms.txt: every sentence it says about Levyrail is already on a landing page, word for word,
//   and every levyrail.com link is in the sitemap.
// - IndexNow: one key file at the root whose name and content are the key.
// Two-tenant data: N/A (static text).
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const dir = resolve(import.meta.dirname, "../landing/public");
const read = (name: string) => readFileSync(resolve(dir, name), "utf8");
const visible = (html: string) =>
  html
    .replace(/<script[\s\S]*?<\/script>/g, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ");

const about = read("about.html");
const ld = JSON.parse(
  /<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(about)?.[1] ?? "{}",
) as { "@graph": Record<string, unknown>[] };
const person = ld["@graph"].find((n) => n["@type"] === "Person") ?? {};
const org = ld["@graph"].find((n) => n["@type"] === "Organization") ?? {};

// The profiles Đức has given. A new one is added here and to sameAs in the same PR.
const GIVEN = ["https://github.com/mduchp2103-web"];

describe("/about: the founder's profiles", () => {
  const sameAs = person.sameAs;

  it("lists only profiles Đức gave, each a valid https URL, once", () => {
    expect(Array.isArray(sameAs)).toBe(true);
    const list = sameAs as string[];
    expect(new Set(list).size).toBe(list.length);
    for (const u of list) {
      const url = new URL(u);
      expect(url.protocol, u).toBe("https:");
      expect(url.username + url.password + url.search + url.hash, u).toBe("");
      expect(GIVEN, u).toContain(u);
    }
    expect([...list].sort()).toEqual([...GIVEN].sort());
    expect(JSON.stringify(list)).not.toMatch(/linkedin/i); // after the debut (#278 7580618930)
  });

  it("keeps the profiles in the data: the page itself links none of them (landing.test.ts: no GitHub link)", () => {
    const rest = about.replace(/"sameAs": \[[^\]]*\]/, "");
    for (const u of sameAs as string[]) expect(rest, u).not.toContain(u);
  });

  it("names the founder in the forms people search for, and ties him to Levyrail both ways", () => {
    expect(person.name).toBe("Duc Do");
    expect(person.alternateName).toEqual(["Đỗ Minh Đức", "Do Minh Duc", "Duc Do"]);
    expect(person.worksFor).toEqual({ "@id": org["@id"] });
    expect(org.founder).toEqual({ "@id": person["@id"] });
  });
});

describe("llms.txt", () => {
  const llms = read("llms.txt");
  const pages = readdirSync(dir).filter((f) => f.endsWith(".html"));
  const site = pages.map((p) => visible(read(p))).join(" ");
  const sitemap = read("sitemap.xml");

  it("starts with the name and a one-line summary", () => {
    expect(llms.split("\n")[0]).toBe("# Levyrail");
    expect(llms).toMatch(/^> \S/m);
  });

  it("says nothing about Levyrail or its founder that a page does not already say", () => {
    const prose = llms
      .split("\n")
      .filter((l) => l.trim() !== "" && !l.startsWith("#"))
      .map((l) =>
        l
          .replace(/^> /, "")
          .replace(/^- \[[^\]]*\]\([^)]*\):?\s*/, "")
          .trim(),
      )
      .filter((l) => l !== "");
    const sentences = prose.flatMap((l) => l.split(/(?<=\.)\s+/)).map((s) => s.replace(/\.$/, ""));
    expect(sentences.length).toBeGreaterThan(3);
    for (const s of sentences) expect(site, s).toContain(s);
  });

  it("links only pages in the sitemap and the founder's given profiles", () => {
    const links = [...llms.matchAll(/\]\((https?:\/\/[^)]+)\)/g)].map((m) => m[1] ?? "");
    expect(links.length).toBeGreaterThan(0);
    for (const l of links) {
      if (l.startsWith("https://levyrail.com/")) expect(sitemap, l).toContain(`<loc>${l}</loc>`);
      else expect(GIVEN, l).toContain(l);
    }
  });
});

describe("IndexNow", () => {
  it("has exactly one key file at the root, named after the key it holds", () => {
    const keys = readdirSync(dir).filter((f) => /^[0-9a-f]{32}\.txt$/.test(f));
    expect(keys).toHaveLength(1);
    const key = keys[0]?.replace(/\.txt$/, "") ?? "";
    expect(read(`${key}.txt`).trim()).toBe(key);
  });
});
