// The home page, version 2 (C6, the words outline of 26/12 and C12's visual direction): a hero, then
// six numbered sections (Connect, Control, Verify, Receipt, Proof outside Levyrail, Works with),
// Pricing, Questions and a last call. Every switch, tab and pause control is CSS only: a radio or
// checkbox input with a visible label, read with :checked; the page runs no new script. A check's
// three verdicts use the words of the check page (apps/web/src/VerificationPage.tsx). The
// comparison table moved to /compare and the two-part launch demo to /how-it-works.
// Two-tenant data: N/A (static text).
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const dir = resolve(import.meta.dirname, "../landing/public");
const read = (name: string) => readFileSync(resolve(dir, name), "utf8");
const html = read("index.html");
const css = read("styles.css");
const text = (s: string) =>
  s
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
const main = /<main[\s>][\s\S]*?<\/main>/.exec(html)?.[0] ?? "";
const section = (id: string) =>
  new RegExp(`<section id="${id}"[\\s\\S]*?</section>`).exec(main)?.[0] ?? "";

describe("home page v2: sections", () => {
  it("has the hero, then the outline's sections in order, with their ids", () => {
    const opened = [...main.matchAll(/<section( id="([a-z-]+)")?[^>]*>/g)].map(
      (m) => m[2] ?? "hero",
    );
    expect(opened).toEqual([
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
    expect(main).toMatch(/^<main id="main">\s*<section class="hero">/);
  });

  it("numbers sections 01 to 06 with a small label, one h2 each", () => {
    const labels: [string, string, string][] = [
      ["connect", "01", "Connect"],
      ["how", "02", "Control"],
      ["demo", "03", "Verify"],
      ["receipt", "04", "Receipt"],
      ["proof", "05", "Proof outside Levyrail"],
      ["works-with", "06", "Works with"],
    ];
    for (const [id, n, label] of labels) {
      const s = section(id);
      expect(s, id).toContain(`<p class="eyebrow"><span class="sec-n">${n}</span> · ${label}</p>`);
      expect(s.match(/<h2[ >]/g), id).toHaveLength(1);
    }
    expect(main.match(/class="sec-n"/g)).toHaveLength(6);
    expect(css).toMatch(/\.sec-text \.eyebrow \{[^}]*color: var\(--lr-color-accent\)/);
  });

  it("keeps the H1, the footer's anchors and the generated strip in Works with", () => {
    expect(main.match(/<h1>Prove your AI agents did the work\.<\/h1>/g)).toHaveLength(1);
    for (const id of ["how", "demo", "pricing", "start", "guard-approve", "guard-budget"])
      expect(main, id).toContain(`id="${id}"`);
    const works = section("works-with");
    expect(works).toContain("<!-- strip:start");
    expect(works).toContain("<!-- strip:end -->");
    expect(works).toContain('href="/integrations"');
  });

  it("links /compare from the page, and the comparison table lives there", () => {
    expect(main).toContain('href="/compare"');
    expect(main).not.toMatch(/<table/);
    const compare = read("compare.html");
    const t = text(compare);
    expect(compare).toMatch(/<table>/);
    expect(t).toContain("What each type of tool usually does");
    expect(t).toMatch(/Logs and tracing Workflow automation Approval add-ons Levyrail/);
    expect(t).toMatch(/Works without code Usually needs code Yes Varies Yes, at launch/);
    expect(t).toContain("Stops spending at the budget");
    expect(read("sitemap.xml")).toContain("<loc>https://levyrail.com/compare</loc>");
  });

  it("moves the two-part launch demo to how-it-works, both receipts with it", () => {
    const how = read("how-it-works.html");
    const demo = /<h2 id="launch-demo">[\s\S]*?(?=<h2 )/.exec(how)?.[0] ?? "";
    expect(text(demo)).toMatch(/^The launch demo Approve before\. Verify after\. On real work\./);
    expect(text(demo)).toContain("EuroVN's content pipeline");
    expect(text(demo)).toContain("A demo WordPress site");
    expect(demo.match(/class="receipt"/g)).toHaveLength(2);
    expect(demo.match(/Illustration · sample data/g)).toHaveLength(2);
    expect(main).not.toMatch(/EuroVN/);
  });
});

describe("home page v2: CSS-only controls", () => {
  const inputs = [...main.matchAll(/<input\b[^>]*>/g)].map((m) => m[0]);
  const idOf = (tag: string) => /\bid="([^"]+)"/.exec(tag)?.[1] ?? "";

  it("has the hero switch, the four connect tabs, the three check tabs and a pause per picture", () => {
    const radios = (name: string) =>
      inputs.filter((i) => i.includes('type="radio"') && i.includes(`name="${name}"`)).map(idOf);
    expect(radios("hero-verdict")).toEqual(["hv-ok", "hv-mis"]);
    expect(radios("ctab")).toEqual(["ctab-mcp", "ctab-sdk", "ctab-api", "ctab-n8n"]);
    expect(radios("rtab")).toEqual(["rtab-ok", "rtab-mis", "rtab-unk"]);
    const pauses = inputs.filter((i) => i.includes('type="checkbox"')).map(idOf);
    expect(pauses).toEqual([
      "pause-hero",
      "pause-connect",
      "pause-control",
      "pause-verify",
      "pause-proof",
    ]);
  });

  it("gives every input a visible label and a keyboard focus style", () => {
    for (const tag of inputs) {
      const id = idOf(tag);
      const label = new RegExp(`<label class="([^"]+)" for="${id}"[^>]*>([^<]+)</label`).exec(main);
      expect(label, id).not.toBeNull();
      expect(label?.[2]?.trim().length ?? 0, id).toBeGreaterThan(1);
    }
    expect(main.match(/>Pause the animation<\/label/g)).toHaveLength(5);
    expect(text(section("connect"))).toMatch(/MCP SDK API n8n/);
    for (const sel of [
      ".pause-in:focus-visible ~ .pic-controls .pause-l",
      ".sw-in:focus-visible ~ .pic-controls .seg",
      ".rtab-in:focus-visible ~ .seg",
      ".ctab-in:focus-visible + .ctab",
    ])
      expect(css, sel).toContain(sel);
    expect(css).toMatch(/\.pause-in:checked ~ \.lp-fig \* \{\s*animation-play-state: paused;/);
  });

  it("runs no new script: the same three script tags, no inline style or handler, no new file", () => {
    expect([...html.matchAll(/<script\b[^>]*>/g)].map((m) => m[0])).toEqual([
      '<script src="/splash.js" defer>',
      '<script src="/menu.js" defer>',
      '<script type="application/ld+json">',
    ]);
    expect(html).not.toMatch(/\sstyle=|\son[a-z]+=|<style/i);
    expect(
      readdirSync(dir)
        .filter((f) => f.endsWith(".js"))
        .sort(),
    ).toEqual(["menu.js", "splash.js"]);
  });

  it("puts every loop under prefers-reduced-motion: no-preference", () => {
    const loops = [...css.matchAll(/animation: (pd-h\d|pd-scan|lp-[a-z0-9]+) [^;]*infinite/g)];
    expect(loops.length).toBeGreaterThanOrEqual(15);
    for (const m of loops) {
      const media = css.lastIndexOf("@media", m.index);
      expect(css.slice(media), m[0]).toMatch(/^@media \(prefers-reduced-motion: no-preference\)/);
    }
    expect(css).toMatch(/animation: pd-h1 7s/);
  });
});

describe("home page v2: a check's verdicts in the check page's words", () => {
  const page = readFileSync(
    resolve(import.meta.dirname, "../../apps/web/src/VerificationPage.tsx"),
    "utf8",
  );
  const verdicts = [...page.matchAll(/label: "([^"]+)",\s*line: "([^"]+)"/g)].map(
    (m): [string, string] => [m[1] ?? "", m[2] ?? ""],
  );

  it("labels the three tabs Verified, Mismatch, Cannot be verified, with each one's line", () => {
    const want = ["Verified", "Mismatch", "Cannot be verified"];
    for (const w of want)
      expect(
        verdicts.map(([l]) => l),
        w,
      ).toContain(w);
    const receipt = section("receipt");
    const labels = [...receipt.matchAll(/<label class="seg-l" for="rtab-[a-z]+">([^<]+)</g)].map(
      (m) => m[1],
    );
    expect(labels).toEqual(want);
    for (const [label, line] of verdicts.filter(([l]) => want.includes(l)))
      expect(text(receipt), label).toContain(line);
    expect(text(receipt)).toContain("Verified only when it was.");
    expect(text(receipt)).toContain("Make a public link");
    expect(text(receipt)).not.toMatch(/\bUnknown\b/);
  });

  it("uses Mismatch only as a check's verdict: in the hero panel and in 04", () => {
    for (const id of ["connect", "how", "demo", "proof", "works-with", "pricing", "faq"])
      expect(text(section(id)), id).not.toMatch(/mismatch/i);
    expect(html).toMatch(/<label class="seg-l" for="hv-ok">Verified<\/label/);
    expect(html).toMatch(/<label class="seg-l" for="hv-mis">Mismatch<\/label/);
  });
});

/** The top-level blocks of the stylesheet that open with `prelude` (brace matched). */
const blocks = (prelude: string): string[] => {
  const out: string[] = [];
  for (let at = css.indexOf(prelude); at >= 0; at = css.indexOf(prelude, at + 1)) {
    let depth = 0;
    for (let i = css.indexOf("{", at); i < css.length; i++) {
      if (css[i] === "{") depth++;
      if (css[i] === "}" && --depth === 0) {
        out.push(css.slice(at, i + 1));
        break;
      }
    }
  }
  return out;
};

describe("home page v2, phase 2: clip slots, page transitions, one hover", () => {
  it("gives sections 01 to 04 a 16:9 picture box from 640px up, hooked for a clip later", () => {
    const slots = [...main.matchAll(/<div\b[^>]*\bdata-clip-slot="([a-z]+)"/g)].map((m) => m[1]);
    expect(slots).toEqual(["connect", "control", "verify", "receipt"]);
    for (const [id, slot] of [
      ["connect", "connect"],
      ["how", "control"],
      ["demo", "verify"],
      ["receipt", "receipt"],
    ])
      expect(section(id ?? ""), id).toContain(`data-clip-slot="${slot ?? ""}"`);
    expect(main).not.toMatch(/Play the clip|<video/);
    const wide = blocks("@media (min-width: 640px)").join("\n");
    expect(wide).toMatch(/\[data-clip-slot\] \{\s*aspect-ratio: 16 \/ 9;/);
  });

  it("fades between pages only with motion allowed, header and footer named, nothing else", () => {
    const calm = blocks("@media (prefers-reduced-motion: no-preference)").join("\n");
    expect(calm).toMatch(/@view-transition \{\s*navigation: auto;\s*\}/);
    expect(calm).toMatch(/header\.top \{\s*view-transition-name: lr-header;\s*\}/);
    expect(calm).toMatch(/\n\s*footer \{\s*view-transition-name: lr-footer;\s*\}/);
    expect(calm).toMatch(/@keyframes lr-vt-out/);
    expect(calm).toMatch(/@keyframes lr-vt-in/);
    expect(calm).toMatch(/html \{\s*scroll-behavior: smooth;\s*\}/);
    expect(css.match(/@view-transition/g)).toHaveLength(1);
    expect([...css.matchAll(/view-transition-name:\s*([\w-]+)/g)].map((m) => m[1])).toEqual([
      "lr-header",
      "lr-footer",
    ]);
    for (const page of readdirSync(dir).filter((f) => f.endsWith(".html"))) {
      expect(read(page), page).not.toMatch(/view-transition/);
      expect(read(page).match(/<header class="top">/g), page).toHaveLength(1);
    }
    const outside = blocks("@media (prefers-reduced-motion: no-preference)").reduce(
      (rest, block) => rest.replace(block, ""),
      css,
    );
    expect(outside).not.toMatch(/scroll-behavior: smooth/);
  });

  it("keeps the scroll bar's gutter and clears the sticky header at every anchor", () => {
    expect(css).toMatch(/\nhtml \{\s*scrollbar-gutter: stable;\s*\}/);
    expect(css).toMatch(
      /\n\[id\] \{\s*scroll-margin-top: calc\(var\(--lr-topbar-height, 56px\) \+ var\(--lr-space-4\)\);/,
    );
  });

  it("swaps the pause icon from ❚❚ to ▶ with the box checked, the words unchanged", () => {
    expect(css).toMatch(/\.pause-l::before \{[^}]*content: "\\275A\\275A"/);
    expect(css).toMatch(
      /\.pause-in:checked ~ \.pic-controls \.pause-l::before \{[^}]*content: "\\25B6"/,
    );
    expect(main.match(/>Pause the animation<\/label/g)).toHaveLength(5);
  });

  it("uses one hover: colours at the fast duration, only a card rises 2px", () => {
    expect(css).toMatch(
      /\na,\n\.btn,\n\.card \{\s*transition:\s*color var\(--lr-duration-fast\) var\(--lr-ease-standard\),\s*background-color var\(--lr-duration-fast\) var\(--lr-ease-standard\),\s*border-color var\(--lr-duration-fast\) var\(--lr-ease-standard\),\s*transform var\(--lr-duration-fast\) var\(--lr-ease-standard\);/,
    );
    expect(css).toMatch(/\.card:hover,\s*\.card:focus-visible \{\s*transform: translateY\(-2px\);/);
    expect(css).not.toMatch(/\.btn:hover \{[^}]*transform/);
    expect(css).not.toMatch(/\n\.btn \{[^}]*transition/);
  });
});
