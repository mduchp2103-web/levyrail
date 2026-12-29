// C12 8172000994: an anchor must clear the sticky header on every page. Most pages do not load
// tokens.css, so a var() without a fallback in the [id] rule makes the whole calc() invalid (0px).
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const pub = resolve(__dirname, "../landing/public");
const css = readFileSync(resolve(pub, "styles.css"), "utf8");

describe("anchors clear the sticky header without tokens.css", () => {
  it("the [id] rule gives a fallback for every variable it uses", () => {
    const rule = /\n\[id\] \{\s*scroll-margin-top: ([^;]+);/.exec(css);
    expect(rule).not.toBeNull();
    const vars = [...(rule?.[1] ?? "").matchAll(/var\(([^)]*)\)/g)].map((m) => m[1] ?? "");
    expect(vars.length).toBeGreaterThan(0);
    for (const v of vars) expect(v).toMatch(/^--[a-z0-9-]+, \d+px$/);
  });

  it("the offset is the header's 69 px plus a 16 px gap", () => {
    const rule = /\n\[id\] \{\s*scroll-margin-top: ([^;]+);/.exec(css)?.[1] ?? "";
    const px = [...rule.matchAll(/, (\d+)px\)/g)].reduce((s, m) => s + Number(m[1]), 0);
    expect(px).toBeGreaterThanOrEqual(69 + 16);
  });

  it("pages without tokens.css exist, so the fallback is needed", () => {
    const without = readdirSync(pub)
      .filter((f) => f.endsWith(".html"))
      .filter((f) => !readFileSync(resolve(pub, f), "utf8").includes("tokens.css"));
    expect(without).toContain("docs-quickstart.html");
  });
});
