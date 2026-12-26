// /integrations, second pass (ops #5 8093012260 B and C): Zapier shows its own wordmark, byte for
// byte from its brand page, in the place of the mark and the name; our own drawings sit on a tile
// so they do not read as gaps; a card says "Guide" only when it links to a guide page of ours; the
// line at the foot names each owner whose mark is shown. Two-tenant data: N/A (static text).
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

interface Item {
  name: string;
  label: string;
  logo: { file: string; source: string; retrieved: string; rule: string; sha256: string } | null;
  guide?: string;
  wordmark?: boolean;
}
const root = resolve(import.meta.dirname, "../landing");
const read = (p: string) => readFileSync(resolve(root, p));
const data = JSON.parse(read("data/integrations.json").toString("utf8")) as {
  rows: { items: Item[] }[];
};
const items = data.rows.flatMap((r) => r.items);
const by = (n: string) => items.find((i) => i.name === n);
const html = read("public/integrations.html").toString("utf8");
const cardsPart = html.split("<!-- cards:start")[1]?.split("<!-- cards:end -->")[0] ?? "";
const cards = [...cardsPart.matchAll(/<li class="card ints-card"[\s\S]*?<\/li>/g)].map((m) => m[0]);
const card = (n: string) => cards.find((c) => c.includes(`<h3>${n}</h3>`)) ?? "";
const css = read("public/styles.css").toString("utf8");
const clean = (s: string) =>
  s
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();

describe("/integrations: the Zapier wordmark", () => {
  it("is the owner's file, unchanged, with its page, date and rule in the data file", () => {
    const logo = by("Zapier")?.logo;
    expect(logo?.file).toBe("zapier-logo.svg");
    const bytes = read("public/zapier-logo.svg");
    expect(bytes.length).toBe(5049);
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(
      "c6a08123e46c77fd665b59113b0fa3fbf4ef98177866b34ac7b70eb769f6b3e8",
    );
    expect(logo?.sha256).toBe("c6a08123e46c77fd665b59113b0fa3fbf4ef98177866b34ac7b70eb769f6b3e8");
    expect(logo?.source).toBe("https://zapier.com/brand");
    expect(logo?.retrieved).toBe("2026-12-26");
    expect(logo?.rule).toContain("https://zapier.com/legal/trademark-notice");
    expect(by("Zapier")?.wordmark).toBe(true);
  });

  it("stands in place of the mark and the name, about 20px high; the name stays for screen readers", () => {
    const c = card("Zapier");
    expect(c).toContain('<div class="ints-head ints-word">');
    expect(c).toMatch(/<img\s+src="\/zapier-logo\.svg"\s+alt=""/);
    expect(c).not.toContain("ints-tile");
    expect(css).toMatch(/\n\.ints-word img \{[^}]*inline-size: auto;[^}]*block-size: 20px;/);
    expect(css).toMatch(/\n\.ints-word h3 \{[^}]*clip-path: inset\(50%\);/);
    expect(css).not.toMatch(/\.ints-word h3 \{[^}]*display: none/);
  });

  it("only Zapier is a wordmark, and no other owner's mark is added in this pass", () => {
    expect(items.filter((i) => i.wordmark).map((i) => i.name)).toEqual(["Zapier"]);
    for (const n of ["Make", "Solana", "Shopify", "WooCommerce", "Stripe", "Slack", "Gmail"])
      expect(by(n)?.logo, n).toBeNull();
  });
});

describe("/integrations: every mark on one tile (C12, ops #5 8093137025)", () => {
  it("every card but the wordmark has its mark on a tile, owners' logos and our drawings alike", () => {
    for (const i of items) {
      const c = card(i.name);
      expect(c, i.name).not.toBe("");
      if (i.wordmark) expect(c, i.name).not.toContain("ints-tile");
      else expect(c, i.name).toMatch(/<span class="ints-tile"\s*><img/);
    }
  });

  it("the tile is 40px in the sunken cream with no border; logos 24px, n8n 32px wide, ours 26px", () => {
    const tile = /\n\.ints-tile \{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(tile).toMatch(/inline-size: 40px;/);
    expect(tile).toMatch(/block-size: 40px;/);
    expect(tile).toMatch(/border-radius: 8px;/);
    expect(tile).toMatch(/background: var\(--lr-color-surface-sunken, #eeece6\);/);
    expect(tile).not.toMatch(/border:|box-shadow/);
    expect(css).toMatch(/\n\.ints-tile img \{[^}]*inline-size: 24px;[^}]*block-size: 24px;/);
    expect(css).toMatch(/\n\.ints-tile img\[src\^="\/icon-"\] \{[^}]*inline-size: 26px;/);
    expect(css).toMatch(/\n\.ints-tile img\[src="\/n8n\.svg"\] \{[^}]*inline-size: 32px;/);
    expect(css).toMatch(/\n\.ints-head:has\(\.ints-tile\) \{[^}]*column-gap: 12px;/);
  });

  it("the MCP link keeps a 44px tap target around its tile", () => {
    expect(card("MCP")).toMatch(/<a\s+class="ints-mark"[\s\S]*?<span class="ints-tile"/);
    const rule = /\n\.ints-mark \{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(rule).toMatch(/min-inline-size: 44px;/);
    expect(rule).toMatch(/margin: -2px;/);
  });
});

describe("/integrations: no guide label without a guide", () => {
  it("a card labelled Guide links to a guide page of ours; Make and Zapier say theirs is being written", () => {
    for (const i of items.filter((x) => x.label === "Guide")) {
      expect(i.guide, i.name).toMatch(/^\/[a-z-]+$/);
      expect(existsSync(resolve(root, "public", `${i.guide?.slice(1)}.html`)), i.name).toBe(true);
    }
    for (const n of ["Make", "Zapier"]) {
      expect(by(n)?.label, n).toBe("Coming soon");
      expect(clean(card(n)), n).toContain(
        "A step-by-step guide for its HTTP module, on this site at launch.",
      );
      expect(card(n), n).not.toContain('class="ints-guide"');
    }
    expect(cardsPart).not.toMatch(/github\.com/);
  });

  it("the line at the foot names each owner whose mark is shown, Zapier included", () => {
    const note = clean(/<p class="ints-note">[\s\S]*?<\/p>/.exec(cardsPart)?.[0] ?? "");
    const shown = items.filter((i) => i.logo).map((i) => i.name);
    expect(note).toBe(
      `${shown.slice(0, -1).join(", ")} and ${shown.at(-1)} are marks of their owners. No endorsement implied.`,
    );
    expect(note).toContain("Zapier");
  });
});
