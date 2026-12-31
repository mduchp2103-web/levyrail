// The home page, version 2 (C6, the words outline of 26/12 and C12's visual direction): a hero, then
// six numbered sections (Connect, Control, Verify, Receipt, Proof outside Levyrail, Works with),
// Pricing, Questions and a last call. Every switch, tab and pause control is CSS only: a radio or
// checkbox input with a visible label, read with :checked; the page runs no new script. A check's
// three verdicts use the words of the check page (apps/web/src/VerificationPage.tsx). The
// comparison table moved to /compare and the two-part launch demo to /how-it-works.
// Two-tenant data: N/A (static text).
import { readFileSync, readdirSync, statSync } from "node:fs";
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
      "demo",
      "how",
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
      ["demo", "02", "Verify"],
      ["how", "03", "Control"],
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
      "pause-verify",
      "pause-control",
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
    expect(slots).toEqual(["connect", "verify", "control", "receipt"]);
    for (const [id, slot] of [
      ["connect", "connect"],
      ["how", "control"],
      ["demo", "verify"],
      ["receipt", "receipt"],
    ])
      expect(section(id ?? ""), id).toContain(`data-clip-slot="${slot ?? ""}"`);
    // the clip is built by menu.js on a press; the page itself holds no video element
    expect(main).not.toMatch(/<video/);
    const wide = blocks("@media (min-width: 640px)").join("\n");
    expect(wide).toMatch(/\[data-clip-slot\] \{\s*aspect-ratio: 16 \/ 9;/);
  });

  it("fades between pages only with motion allowed, header and footer named, nothing else", () => {
    const calm = blocks("@media (prefers-reduced-motion: no-preference)").join("\n");
    expect(calm).toMatch(/@view-transition \{\s*navigation: auto;\s*\}/);
    expect(calm).toMatch(/header\.top \{\s*view-transition-name: lr-header;\s*\}/);
    expect(calm).toMatch(/\n\s*footer \{\s*view-transition-name: lr-footer;\s*\}/);
    expect(calm).toMatch(/::view-transition-old\(root\) \{\s*animation: none;\s*\}/);
    expect(calm).toMatch(/@keyframes lr-vt-in/);
    expect(css).not.toMatch(/scroll-behavior:\s*smooth/);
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
      /\n\[id\] \{\s*scroll-margin-top: calc\(var\(--lr-topbar-height, 69px\) \+ var\(--lr-space-4, 16px\)\);/,
    );
  });

  it("swaps the pause icon from two bars to ▶ with the box checked, the words unchanged", () => {
    expect(css).toMatch(/\.pause-l::before \{[^}]*border-inline: 4px solid currentColor/);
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

describe("home page v2, the larger pictures (ops #5 8087060104 points 2 to 4; C12 8087097871; C9 8087185399)", () => {
  const start = css.indexOf("/* Pictures: start.");
  const end = css.indexOf("/* Pictures: end. */");
  const pictures = start >= 0 && end > start ? css.slice(start, end) : "";
  const tokens = readFileSync(resolve(dir, "tokens.css"), "utf8");
  const px = (value: string): number => {
    const v = /var\((--[\w-]+)\)/.exec(value);
    if (v) return px(new RegExp(`${v[1]}:\\s*([^;]+);`).exec(tokens)?.[1] ?? "0");
    return Number(/^(\d+(?:\.\d+)?)px$/.exec(value.trim())?.[1] ?? Number.NaN);
  };
  const js = read("menu.js");

  it("declares no text size inside a picture under 15px, or under 14px below 640px", () => {
    expect(pictures).not.toBe("");
    const narrow = blocks("@media (max-width: 639px)").filter((b) => pictures.includes(b));
    expect(narrow.length).toBeGreaterThan(0);
    let wide = pictures;
    for (const b of narrow) wide = wide.replace(b, "");
    const sizes = (s: string) =>
      [...s.matchAll(/\bfont(?:-size)?:\s*([^;]+);/g)].map((m) => {
        const v = m[1] ?? "";
        const size = /(?:^|\s)((?:\d+(?:\.\d+)?px|var\(--[\w-]+\)))\s*(?:\/|$)/.exec(v)?.[1];
        return [v, size ?? v] as const;
      });
    const all = [...sizes(wide), ...narrow.flatMap((b) => sizes(b))];
    expect(all.length).toBeGreaterThan(20);
    for (const [decl, size] of sizes(wide))
      if (size !== "0") expect(px(size), decl).toBeGreaterThanOrEqual(15);
    for (const [decl, size] of narrow.flatMap((b) => sizes(b)))
      expect(px(size), decl).toBeGreaterThanOrEqual(14);
    // the old small sizes of 01 to 03 are gone from outside the block
    const outside = css.replace(pictures, "");
    for (const m of outside.matchAll(/\n([^{}\n@][^{}]*)\{([^}]*)\}/g))
      if (
        /\.(ctl|m-|vf|ch-|install-step)/.test(m[1] ?? "") &&
        /\[data-clip-slot\]/.test(m[1] ?? "")
      )
        expect(m[2], m[1]).not.toMatch(/font/);
    expect(outside).not.toMatch(/\n\.(ctl|vf-lines|vf-cap|m-row|m-meta) \{/);
  });

  it("lets the pictures reach past their column, and main clips the sideways overflow", () => {
    expect(pictures).toMatch(/\nmain \{\s*overflow-x: clip;\s*\}/);
    expect(css).not.toMatch(/\nmain \{[^}]*overflow-x: hidden/);
    expect(pictures).toMatch(/#connect \.sec-pic,\s*#how \.sec-pic,\s*#demo \.sec-pic \{/);
  });

  it("draws 01 as the chat, the steps beside it, the code tabs below at full width", () => {
    const connect = section("connect");
    const log = /<ol class="ch-log"[\s\S]*?<\/ol>/.exec(connect)?.[0] ?? "";
    const t = text(log);
    const at = [
      "Install prompt, pasted",
      "Levyrail added",
      "test page",
      "You open the receipt",
      "First receipt",
    ].map((w) => t.indexOf(w));
    expect(at.every((i) => i >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    const pic = /<div class="sec-pic">[\s\S]*?<div class="pic-controls">/.exec(connect)?.[0] ?? "";
    expect(pic).not.toContain("ctabs");
    expect(connect).toMatch(/<\/div>\s*<div class="card connect-card ctabs"/);
    expect(pictures).toMatch(/\.split > \.ctabs \{\s*grid-column: 1 \/ -1;/);
  });

  it("shows 02 as four tabs, radios with 44px labels, whose panels share one grid cell", () => {
    const how = section("how");
    const radios = [
      ...how.matchAll(/<input class="ctl-in" type="radio" name="ctl" id="([\w-]+)"/g),
    ];
    expect(radios.map((m) => m[1])).toEqual(["ctl-rules", "ctl-approve", "ctl-limit", "ctl-pause"]);
    expect(how).toMatch(/id="ctl-rules" checked/);
    const labels = [...how.matchAll(/<label class="seg-l" for="(ctl-[\w-]+)">([^<]+)</g)];
    expect(labels.map((m) => [m[1], m[2]])).toEqual([
      ["ctl-rules", "Rules"],
      ["ctl-approve", "Approve"],
      ["ctl-limit", "Limit"],
      ["ctl-pause", "Pause"],
    ]);
    expect(pictures).toMatch(/\.ctl-bar \.seg-l \{[^}]*min-height: var\(--lr-tap-target\);/);
    expect(pictures).toMatch(/\.ctl-grid > \.ctl \{[^}]*grid-area: 1 \/ 1;/);
    ["rules", "approve", "limit", "pause"].forEach((k, i) => {
      expect(pictures).toContain(`#ctl-${k}:checked ~ .ctl-grid > .ctl-p${String(i + 1)}`);
    });
    expect(pictures).toContain(".ctl-in:focus-visible ~ .ctl-bar");
    const panels = [...how.matchAll(/<article class="card ctl ctl-p(\d)" id="([\w-]+)">/g)];
    expect(panels.map((m) => m[2])).toEqual([
      "guard-policy",
      "guard-approve",
      "guard-budget",
      "guard-kill",
    ]);
    const t = text(how);
    for (const s of [
      "Your rules decide",
      "A person approves this version",
      "The budget is a limit",
      "One switch pauses new actions",
      "For one agent key or all of them. A call already started is not stopped.",
    ])
      expect(t, s).toContain(s);
    for (const href of [
      "/how-it-works",
      "/approve-ai-agent-actions",
      "/ai-agent-spending-limits",
      "/ai-agent-kill-switch",
    ])
      expect(how, href).toContain(`href="${href}"`);
  });

  it("gives 03 the source page, a light that goes to it and back, the checks, then a large verdict", () => {
    const demo = section("demo");
    const order = ['class="vf-page"', 'class="vf-light lp-a"', 'class="vf-read"', 'class="vf-end'];
    const at = order.map((o) => demo.indexOf(o));
    expect(at.every((i) => i >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    const start = css.indexOf("@keyframes lp-vlight {");
    const light = css.slice(start, css.indexOf("\n}", start));
    for (const prop of light.matchAll(/^\s+([a-z-]+):/gm))
      expect(["opacity", "transform"]).toContain(prop[1]);
    expect(pictures).toMatch(/\.vf-end \.b-ok \{[^}]*font-size: var\(--lr-text-2xl\);/);
  });

  it("makes each pause a 44px round button in the picture's corner, its words kept as its name", () => {
    for (const id of [
      "pause-hero",
      "pause-connect",
      "pause-control",
      "pause-verify",
      "pause-proof",
    ])
      expect(main, id).toContain(`<label class="pause-l" for="${id}">Pause the animation</label>`);
    const rule = /\n\.pause-l \{([^}]*)\}/.exec(pictures)?.[1] ?? "";
    for (const d of [
      "position: absolute;",
      "top: var(--lr-space-3);",
      "right: var(--lr-space-3);",
      "width: var(--lr-tap-target);",
      "height: var(--lr-tap-target);",
      "border-radius: 50%;",
      "background: rgb(255 255 255 / 0.9);",
      "box-shadow: 0 0 0 1px rgb(17 17 17 / 0.1);",
      "font-size: 0;",
    ])
      expect(rule, d).toContain(d);
    expect(pictures).toMatch(/\n\.pause-l::before \{\s*font-size: 16px;/);
    // the focus ring and the reduced-motion rule stay
    expect(css).toContain(".pause-in:focus-visible ~ .pic-controls .pause-l");
    expect(css).toMatch(
      /@media \(prefers-reduced-motion: reduce\) \{\s*\.pause-l \{\s*display: none;/,
    );
    // hidden with reduced motion, by a rule after the button's own, so it wins
    expect(pictures.slice(pictures.indexOf("\n.pause-l {"))).toMatch(
      /@media \(prefers-reduced-motion: reduce\) \{\s*\.pause-in,\s*\.pause-l \{\s*display: none;/,
    );
  });

  it("loops only in view: every loop waits for html.js and .in-view, which menu.js sets", () => {
    const loops = [...css.matchAll(/\n\s*([^{}\n]+?)\s*\{\s*animation: [\w-]+ [^;]*infinite/g)]
      .map((m) => m[1] ?? "")
      .filter((sel) => !/strip/.test(sel));
    expect(loops.length).toBeGreaterThanOrEqual(15);
    for (const sel of loops) expect(sel).toMatch(/^html\.js \.lp-fig\.in-view \S/);
    expect(pictures).toMatch(
      /html:not\(\.js\) \.pause-in,\s*html:not\(\.js\) \.pause-l \{\s*display: none;/,
    );
    expect(js).toContain('document.documentElement.classList.add("js")');
    expect(js).toMatch(/new IntersectionObserver\(/);
    expect(js).toContain('fig.classList.add("in-view")');
    expect(js).toContain('fig.classList.remove("in-view")');
    expect(js).toContain('window.matchMedia("(prefers-reduced-motion: reduce)")');
    // the hero's pause is still remembered for the visit
    expect(js).toContain('"levyrail-hero-paused"');
  });
});

describe("home page v2, the clips (ops #5 8086146457 point 3; C12 8086192514)", () => {
  const js = read("menu.js");
  const names = ["connect", "verify", "control", "receipt"];

  it("draws one 44px Play the clip button under each slot box, with a ▶ and its words", () => {
    const buttons = [
      ...main.matchAll(
        /<button type="button" class="clip-play" data-clip="([a-z]+)"[^>]*>([\s\S]*?)<\/button>/g,
      ),
    ];
    expect(buttons.map((m) => m[1])).toEqual(names);
    for (const m of buttons) expect(text(m[2] ?? ""), m[1]).toBe("Play the clip");
    for (const [id, name] of [
      ["connect", "connect"],
      ["how", "control"],
      ["demo", "verify"],
      ["receipt", "receipt"],
    ]) {
      const s = section(id ?? "");
      const slot = s.indexOf(`data-clip-slot="${name ?? ""}"`);
      const button = s.indexOf(`data-clip="${name ?? ""}"`);
      expect(slot, id).toBeGreaterThan(0);
      expect(button, id).toBeGreaterThan(slot);
      // under the box: in the picture's controls row, with a caption for the clip
      const row = /<div class="pic-controls">([\s\S]*?)<\/div>/.exec(s.slice(slot))?.[1] ?? "";
      expect(row, id).toContain(`data-clip="${name ?? ""}"`);
      expect(text(row), id).toMatch(/Illustration (·|with) sample data/);
    }
    const rule = /\n\.clip-play \{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(rule).toContain("min-height: var(--lr-tap-target);");
    expect(css).toMatch(/\.clip-play::before \{\s*content: "\\25B6";/);
  });

  it("ships each clip and its poster: mp4 under 700 KB, jpg under 80 KB", () => {
    for (const name of names) {
      const mp4 = statSync(resolve(dir, `clip-${name}.mp4`)).size;
      const jpg = statSync(resolve(dir, `clip-${name}.jpg`)).size;
      expect(mp4, name).toBeGreaterThan(10_000);
      expect(mp4, name).toBeLessThan(700 * 1024);
      expect(jpg, name).toBeGreaterThan(1_000);
      expect(jpg, name).toBeLessThan(80 * 1024);
    }
  });

  it("builds the video in menu.js with DOM methods, preload none, muted, and never plays it unasked", () => {
    expect(js).toContain('document.createElement("video")');
    expect(js).toMatch(/\.preload = "none"/);
    expect(js).toMatch(/\.controls = true/);
    expect(js).toMatch(/\.playsInline = true/);
    expect(js).toMatch(/\.muted = true/);
    expect(js).toContain("`/clip-${name}.mp4`");
    expect(js).toContain("`/clip-${name}.jpg`");
    expect(js).toMatch(/setAttribute\("aria-label", `Clip: /);
    expect(js).toMatch(/\.play\(\)\s*\.catch\(/);
    expect(js).toContain('"Show the picture"');
    expect(js).not.toMatch(/innerHTML|insertAdjacentHTML|outerHTML/);
    for (const [file, body] of [
      ["menu.js", js],
      ["index.html", html],
    ])
      expect(body, file).not.toMatch(/autoplay/i);
  });

  it("hides the button without JavaScript, and covers the box while the clip shows", () => {
    expect(css).toMatch(/html:not\(\.js\) \.clip-play \{\s*display: none;/);
    expect(css).toMatch(/\[data-clip-slot\] \{\s*position: relative;/);
    const video = /\n\.clip-video \{([^}]*)\}/.exec(css)?.[1] ?? "";
    for (const d of ["width: 100%;", "height: 100%;", "object-fit: contain;"])
      expect(video, d).toContain(d);
    // the loop under the clip stands still
    expect(css).toMatch(/\[data-clip-slot\]\.clip-on \* \{\s*animation-play-state: paused;/);
  });
});
