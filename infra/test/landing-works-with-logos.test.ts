import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// "Works with" shows the owners' own logo files for five names and a drawing of ours for the rest
// (maintainer's order, ops #4 8029379961; C9's table 8029615642). Each file is the owner's, byte for
// byte: the data file holds its SHA-256, its source page, the date and the owner's rule.
const root = resolve(import.meta.dirname, "../landing");
const read = (path: string) => readFileSync(resolve(root, path));
const index = read("public/index.html").toString("utf8");
const css = read("public/styles.css").toString("utf8");
interface Logo {
  file: string;
  source: string;
  retrieved: string;
  rule: string;
  sha256: string;
}
interface Item {
  name: string;
  logo: Logo | null;
  link?: string;
}
const data = JSON.parse(read("data/integrations.json").toString("utf8")) as {
  home: string[];
  rows: { items: Item[] }[];
};
const items = new Map(data.rows.flatMap((r) => r.items).map((i) => [i.name, i]));
const withLogo = data.home.filter((n) => items.get(n)?.logo);
const strip = (index.split("<!-- strip:start")[1]?.split("<!-- strip:end -->")[0] ?? "").replace(
  /^[^\n]*-->/,
  "",
);

describe("the owners' logos in Works with", () => {
  it("exactly Notion, n8n, MCP, Python and LangChain show a logo; the names whose owner says no without permission, and REST API, do not", () => {
    expect(withLogo).toEqual(["Notion", "n8n", "MCP", "Python", "LangChain"]);
    for (const n of ["TypeScript", "OpenAI Agents", "Claude Agent SDK", "REST API"])
      expect(items.get(n)?.logo, n).toBeNull();
  });

  it("each logo is the owner's file, unchanged: its SHA-256 is in the data file, with the owner's page, the date and the rule", () => {
    for (const n of withLogo) {
      const logo = items.get(n)?.logo as Logo;
      expect(
        createHash("sha256")
          .update(read(`public/${logo.file}`))
          .digest("hex"),
        n,
      ).toBe(logo.sha256);
      expect(logo.source, n).toMatch(/^https:\/\//);
      expect(logo.retrieved, n).toBe("2026-12-24");
      expect(logo.rule.length, n).toBeGreaterThan(40);
      expect(logo.file, n).not.toMatch(/eu|trust|flag/i);
    }
  });

  it("the five hashes are the ones the maintainer's download has (first eight characters)", () => {
    const starts: Record<string, string> = {
      Notion: "483846a8",
      n8n: "13339446",
      MCP: "f6f33e24",
      Python: "baec8662",
      LangChain: "7b59bcb8",
    };
    for (const [n, start] of Object.entries(starts))
      expect(items.get(n)?.logo?.sha256.startsWith(start), n).toBe(true);
  });

  it("a copied owner SVG carries no script, image, text or foreign object; its only links are inside the file; web addresses are only name spaces and metadata", () => {
    for (const n of withLogo) {
      const file = (items.get(n)?.logo as Logo).file;
      if (!file.endsWith(".svg")) continue;
      const svg = read(`public/${file}`).toString("utf8");
      expect(svg, file).not.toMatch(/<(script|image|text|foreignObject|a|use)\b|\son[a-z]+=/i);
      for (const ref of svg.matchAll(/\b(?:xlink:)?href="([^"]*)"/g))
        expect(ref[1], file).toMatch(/^#/);
      const bare = svg
        .replace(/<!--[\s\S]*?-->/g, "")
        .replace(/<metadata[\s\S]*?<\/metadata>/g, "")
        .replace(/\sxmlns(:[a-z]+)?="[^"]*"/g, "");
      expect(bare, file).not.toMatch(/https?:\/\//);
    }
  });

  it("the Notion logo is a PNG", () => {
    const png = read(`public/${items.get("Notion")?.logo?.file}`);
    expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  });

  it("the three names whose owners say no show drawings of ours that are not the neutral icon and are different from each other", () => {
    const first = strip.split("strip-copy")[0] ?? "";
    const lis = [...first.matchAll(/<li class="strip-item">([\s\S]*?)<\/li>/g)].map(
      (m) => m[1] ?? "",
    );
    const src = (n: string) =>
      /<img src="([^"]+)"/.exec(lis.find((l) => l.replace(/<[^>]+>/g, "").trim() === n) ?? "")?.[1];
    const drawn = ["TypeScript", "OpenAI Agents", "Claude Agent SDK"].map((n) => src(n));
    expect(drawn).toEqual(["/icon-code.svg", "/icon-nodes.svg", "/icon-prompt.svg"]);
  });
});

describe("the MCP name is the one link, to the project's home page", () => {
  const anchors = [...strip.matchAll(/<a\b[^>]*>/g)].map((m) => m[0]);

  it("only MCP has a link in the data file, and every link in the strip points at it", () => {
    expect(data.home.filter((n) => items.get(n)?.link)).toEqual(["MCP"]);
    expect(items.get("MCP")?.link).toBe("https://modelcontextprotocol.io");
    expect(anchors.length).toBeGreaterThan(0);
    for (const a of anchors) expect(a).toContain('href="https://modelcontextprotocol.io"');
  });

  it("the links a person can reach open a new tab with noopener and say so; the hidden copy cannot be tabbed to", () => {
    const [visible, hidden] = strip.split("strip-copy") as [string, string];
    const inRow = [...visible.matchAll(/<a\b[^>]*>/g)].map((m) => m[0]);
    expect(inRow.length).toBeGreaterThan(0);
    for (const a of inRow) {
      expect(a).toMatch(/target="_blank"/);
      expect(a).toMatch(/rel="[^"]*noopener/);
      expect(a).toContain('aria-label="MCP (opens modelcontextprotocol.io in a new tab)"');
    }
    const copy = hidden.split("</ul>")[0] ?? "";
    expect(copy).toContain('tabindex="-1"');
    expect(strip).toMatch(/class="strip-track strip-copy" aria-hidden="true"/);
  });

  it("the whole pill is the target of the link (not only the word), and the focus ring is on the pill", () => {
    const supports = css.slice(css.indexOf("@supports selector(:has(a))"));
    expect(supports).toMatch(/\.strip-item:has\(\.strip-link\)\s*\{[^}]*position:\s*relative/);
    expect(supports).toMatch(/\.strip-link::after\s*\{[^}]*position:\s*absolute;[^}]*inset:\s*0/);
    expect(supports).toMatch(
      /\.strip-item:has\(\.strip-link:focus-visible\)\s*\{[^}]*outline:\s*2px solid/,
    );
  });

  it("the link shows a focus ring and does not turn the pill's colours", () => {
    expect(css).toMatch(/\.strip-link:focus-visible\s*\{[^}]*outline:\s*2px solid/);
    expect(css).toMatch(/\.strip-link\s*\{[^}]*color:\s*inherit/);
  });
});

describe("the strip does not change the owners' marks", () => {
  it("no grey, no fading: the last rule for the images in the strip is filter none, opacity 1", () => {
    const rules = [...css.matchAll(/\.strip-item img\s*\{([^}]*)\}/g)].map((m) => m[1] ?? "");
    const filter = rules.flatMap((r) => [...r.matchAll(/filter:\s*([^;]+);/g)].map((m) => m[1]));
    const opacity = rules.flatMap((r) => [...r.matchAll(/opacity:\s*([^;]+);/g)].map((m) => m[1]));
    expect(filter.at(-1)).toBe("none");
    expect(opacity.at(-1)).toBe("1");
  });

  it("the wide n8n mark is drawn 28px wide and keeps its proportions; the others stay in the 18px box", () => {
    expect(css).toMatch(
      /\.strip-item img\[src="\/n8n\.svg"\]\s*\{[^}]*width:\s*28px;[^}]*height:\s*auto/,
    );
    expect(strip).not.toMatch(/<img[^>]*width="(?!18")/);
  });
});

describe("the line under the strip", () => {
  it("is built from the data file's logo names, in order, so it never names a mark that is not shown", () => {
    const note = (/<p class="strip-note">([^<]*)<\/p>/.exec(strip)?.[1] ?? "")
      .replace(/\s+/g, " ")
      .trim();
    const names = `${withLogo.slice(0, -1).join(", ")} and ${withLogo.at(-1)}`;
    expect(note).toBe(`${names} are marks of their owners. No endorsement implied.`);
    expect(note).toBe(
      "Notion, n8n, MCP, Python and LangChain are marks of their owners. No endorsement implied.",
    );
    for (const n of data.home.filter((n) => !withLogo.includes(n)))
      expect(note, n).not.toContain(n);
    expect(strip).not.toMatch(/partner|trusted by|official|certified|approved by/i);
  });
});
