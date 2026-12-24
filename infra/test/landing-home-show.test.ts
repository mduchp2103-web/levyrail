// The home page pass, part 2 (maintainer, ops #4, 23/12): show instead of tell. The n8n card draws
// its flow (an illustration, no n8n artwork); MCP, SDK and API are tabs with a short real example
// each, at launch, that work without a script; the page has 8 sections instead of 11: the steps
// live in the flow figure, the three install steps in #connect, the honest limits with the
// guardrails, the closing call to action at the end of the FAQ. Two-tenant data: N/A (static page).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const dir = resolve(import.meta.dirname, "../landing/public");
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

  it("MCP, SDK and API are tabs, at launch, each with its real example in a code block", () => {
    const tabs = /<div class="card connect-card ctabs"[\s\S]*?<\/div>\s*<\/div>\s*<\/div>/.exec(
      connect,
    )?.[0];
    expect(tabs).toBeDefined();
    expect(text(/<h3 id="ctabs-h">[\s\S]*?<\/h3>/.exec(connect)?.[0] ?? "")).toBe(
      "MCP, SDK or API At launch",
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

describe("home page: 8 sections", () => {
  it("has hero, connect, how, demo, guardrails, compare, pricing and FAQ, in that order", () => {
    const sections = [...main.matchAll(/<section\b([^>]*)>/g)].map((m) => m[1] ?? "");
    expect(sections).toHaveLength(8);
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
      "guard-h",
      "compare",
      "pricing",
      "faq",
    ]);
  });

  it("the steps live in the flow figure, the install steps in #connect, the limits with the guardrails", () => {
    expect(html).not.toContain('<ol class="steps">');
    const flow = text(/<figure class="flow-demo"[\s\S]*?<\/figure>/.exec(how)?.[0] ?? "");
    for (const k of ["Propose", "Approve", "Run", "Verify", "Receipt"]) expect(flow).toContain(k);
    expect(connect).toContain('id="start"');
    const guard = /<section class="sec white" aria-labelledby="guard-h">[\s\S]*?<\/section>/.exec(
      html,
    )?.[0];
    expect(text(guard ?? "")).toContain("Verified only when it was.");
    expect(main.match(/Verified only when it was\./g)).toHaveLength(1);
    const faq = /<section id="faq"[\s\S]*?<\/section>/.exec(html)?.[0] ?? "";
    expect(text(faq)).toContain("Give your agents real work, and keep the receipts.");
  });

  it("every link to a part of the home page still finds its target", () => {
    const ids = new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
    const targets = [...html.matchAll(/href="#([^"]+)"/g)].map((m) => m[1]);
    expect(targets.length).toBeGreaterThan(5);
    for (const t of targets) expect(ids.has(t), t).toBe(true);
    for (const kept of ["connect", "how", "demo", "pricing", "faq", "compare", "start"])
      expect(ids.has(kept), kept).toBe(true);
  });
});

describe("home page: the maintainer's four conditions (8007459443)", () => {
  it("the n8n card says At launch the same way as the MCP, SDK and API card", () => {
    const n8n = /<div class="card connect-card connect-wide">[\s\S]*?<\/h3>/.exec(connect)?.[0];
    expect(n8n).toContain('<h3>n8n <span class="connect-kind">At launch</span></h3>');
    expect(connect).toContain(
      '<h3 id="ctabs-h">MCP, SDK or API <span class="connect-kind">At launch</span></h3>',
    );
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
