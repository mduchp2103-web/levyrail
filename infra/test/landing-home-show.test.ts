// The home page pass, part 2 (maintainer, ops #4, 23/12): show instead of tell. The n8n card draws
// its flow (an illustration, no n8n artwork); MCP, SDK and API are tabs with a short real example
// each, that work without a script. Home v2 (rule 9 8086496547): n8n is the fourth tab, each tab
// shows its /integrations label; the page has 10 sections: the four Control cards in #how, the
// three install steps in #connect, the legend in 04 Receipt, the closing call to action in its own
// section. Two-tenant data: N/A (static page).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const dir = resolve(import.meta.dirname, "../landing/public");
const data = JSON.parse(readFileSync(resolve(dir, "../data/integrations.json"), "utf8")) as {
  rows: { items: { name: string; label: string }[] }[];
};
const html = readFileSync(resolve(dir, "index.html"), "utf8");
const css = readFileSync(resolve(dir, "styles.css"), "utf8");
const text = (s: string) =>
  s
    .replace(/<[^>]+>/g, " ")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, " ")
    .trim();
const main = /<main[\s>][\s\S]*?<\/main>/.exec(html)?.[0] ?? "";
const connect = /<section id="connect"[\s\S]*?<\/section>/.exec(html)?.[0] ?? "";
const how = /<section id="how"[\s\S]*?<\/section>/.exec(html)?.[0] ?? "";

describe("home page: show instead of tell", () => {
  it("the n8n card draws Notion, Levyrail Verify, VERIFIED, in order, as an illustration", () => {
    const flow = /<figure class="n8n-flow"[\s\S]*?<\/figure>/.exec(connect)?.[0] ?? "";
    const nodes = [...flow.matchAll(/<li class="nf-node[^"]*">([\s\S]*?)<\/li>/g)].map((m) =>
      text(m[1] ?? ""),
    );
    expect(nodes).toEqual([
      "Notion Update a page",
      "Levyrail Verify Read the page back",
      "VERIFIED",
    ]);
    expect(flow).toContain('<span class="badge b-ok">VERIFIED</span>');
    expect(text(flow)).toContain("Illustration:");
    expect(flow).not.toMatch(/<img|<svg/i); // no logo or canvas artwork
  });

  it("MCP, SDK and API are tabs, each with its real example in a code block", () => {
    const tabs = /<div class="card connect-card ctabs"[\s\S]*?<\/div>\s*<\/div>\s*<\/div>/.exec(
      connect,
    )?.[0];
    expect(tabs).toBeDefined();
    expect(text(/<h3 id="ctabs-h">[\s\S]*?<\/h3>/.exec(connect)?.[0] ?? "")).toBe(
      "MCP, SDK, API or n8n No plan needed",
    );
    const panel = (k: string) =>
      text(
        new RegExp(`<div class="ctab-panel ctab-p-${k}">[\\s\\S]*?</pre>`).exec(connect)?.[0] ?? "",
      );
    expect(panel("mcp")).toContain('"url": "https://mcp.levyrail.com/mcp"');
    expect(panel("sdk")).toContain("from levyrail.verify_after import Tool, create_verify_after");
    expect(panel("api")).toContain('curl -sS "https://api.levyrail.com/v1/verifications"');
    expect(panel("api")).toContain('"type": "notion.create_page"');
    for (const k of ["mcp", "sdk", "api"])
      expect(connect).toContain(
        `<div class="code" tabindex="0" role="group" aria-labelledby="ctab-l-${k}">`,
      );
  });

  it("the tabs work without a script: radio buttons, labels, and one CSS rule per panel", () => {
    const radios = [
      ...connect.matchAll(/<input class="ctab-in" type="radio" name="ctab" id="(ctab-[a-z]+)"/g),
    ];
    expect(radios.map((m) => m[1])).toEqual(["ctab-mcp", "ctab-sdk", "ctab-api"]);
    expect(connect).toMatch(/id="ctab-mcp" checked/);
    for (const k of ["mcp", "sdk", "api"]) {
      expect(connect).toContain(`<label class="ctab" for="ctab-${k}" id="ctab-l-${k}">`);
      expect(css).toContain(`#ctab-${k}:checked ~ .ctab-panels .ctab-p-${k}`);
    }
    expect(css).toMatch(/\.ctab-in:focus-visible \+ \.ctab \{/);
    expect(html).not.toMatch(/\sstyle=|\son[a-z]+=/);
  });
});

describe("home page: 10 sections", () => {
  it("has hero, connect, how, demo, receipt, proof, works with, pricing, FAQ and the last call, in that order", () => {
    const sections = [...main.matchAll(/<section\b([^>]*)>/g)].map((m) => m[1] ?? "");
    expect(sections).toHaveLength(10);
    const names = sections.map(
      (a) =>
        /id="([^"]+)"/.exec(a)?.[1] ??
        /aria-labelledby="([^"]+)"/.exec(a)?.[1] ??
        /class="([^"]+)"/.exec(a)?.[1],
    );
    expect(names).toEqual([
      "hero",
      "connect",
      "how",
      "demo",
      "receipt",
      "proof",
      "works-with",
      "pricing",
      "faq",
      "last-call",
    ]);
  });

  it("the four Control cards live in #how, the install steps in #connect, the legend in 04 Receipt", () => {
    expect(html).not.toContain('<ol class="steps">');
    for (const k of ["Policy", "Approval", "Limit", "Pause"]) expect(text(how)).toContain(k);
    expect(connect).toContain('id="start"');
    const receipt = /<section id="receipt"[\s\S]*?<\/section>/.exec(html)?.[0];
    expect(text(receipt ?? "")).toContain("Verified only when it was.");
    expect(main.match(/Verified only when it was\./g)).toHaveLength(1);
    const last = /<section id="last-call"[\s\S]*?<\/section>/.exec(html)?.[0] ?? "";
    expect(text(last)).toContain("Give your agents real work, and keep the receipts.");
  });

  it("every link to a part of the home page still finds its target", () => {
    const ids = new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
    const targets = [...html.matchAll(/href="#([^"]+)"/g)].map((m) => m[1]);
    expect(targets.length).toBeGreaterThan(2);
    for (const t of targets) expect(ids.has(t), t).toBe(true);
    for (const kept of [
      "connect",
      "how",
      "demo",
      "pricing",
      "faq",
      "start",
      "receipt",
      "proof",
      "works-with",
    ])
      expect(ids.has(kept), kept).toBe(true);
    // #compare moved to /compare
    expect(readFileSync(resolve(dir, "compare.html"), "utf8")).toContain('id="compare"');
  });
});

describe("home page: the maintainer's four conditions (8007459443)", () => {
  it("each tab says its own /integrations label the same way", () => {
    // Each tab shows its own /integrations label, read from the data file.
    const items = data.rows.flatMap((r) => r.items);
    const label = (name: string) => items.find((i) => i.name === name)?.label ?? "(none)";
    const names = { mcp: "MCP", sdk: "Python", api: "REST API", n8n: "n8n" };
    for (const [k, name] of Object.entries(names)) {
      const panel =
        new RegExp(`<div class="ctab-panel ctab-p-${k}">[\\s\\S]*?</div>`).exec(connect)?.[0] ?? "";
      expect(text(panel), k).toMatch(new RegExp("^" + label(name)));
    }
  });

  it("the n8n flow stays on one line or stacks, never leaving VERIFIED alone under a loose line", () => {
    expect(css).toMatch(/\.n8n-flow \{\s*container-type: inline-size;\s*\}/);
    expect(css).toMatch(/\.nf-track \{\s*flex-wrap: nowrap;\s*\}/);
    const stack = /@container \(max-width: \d+px\) \{([\s\S]*?)\n\}/.exec(css)?.[1] ?? "";
    expect(stack).toMatch(/\.nf-track \{[^}]*flex-direction: column;/);
    expect(stack).toMatch(/\.nf-node \+ \.nf-node::before \{[^}]*top: -14px;/);
  });

  it("the tab snippets wrap inside the card: no line is cut and no scroll bar shows", () => {
    expect(css).toMatch(/\.ctab-panel \.code \{\s*overflow-x: visible;\s*\}/);
    expect(css).toMatch(
      /\.ctab-panel \.code pre \{\s*width: auto;\s*white-space: pre-wrap;\s*overflow-wrap: anywhere;\s*\}/,
    );
    for (const k of ["mcp", "sdk", "api"]) {
      const pre =
        new RegExp(
          `<div class="ctab-panel ctab-p-${k}">[\\s\\S]*?<pre><code>([\\s\\S]*?)</code></pre>`,
        ).exec(connect)?.[1] ?? "";
      const lines = pre
        .replace(/&quot;/g, '"')
        .replace(/&#x27;/g, "'")
        .replace(/&lt;|&gt;/g, "<")
        .split("\n");
      expect(Math.max(...lines.map((l) => l.length)), k).toBeLessThanOrEqual(k === "api" ? 72 : 60);
    }
  });

  it("the API snippet's since is a placeholder, not a date that ages past the 7-day limit (C3)", () => {
    expect(html).toContain("&quot;since&quot;: &quot;&lt;when your agent started, UTC&gt;&quot;");
    expect(html).not.toMatch(/&quot;since&quot;: &quot;\d{4}-/);
  });
});
