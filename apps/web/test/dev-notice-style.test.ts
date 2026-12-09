import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const src = (name: string) => readFileSync(join(import.meta.dirname, "..", "src", name), "utf8");

// Review at c0901ea6: the dev notice moved into an <aside> (so it is inside a landmark) and lost
// its warning banner, because the banner's selector was `#root > [role="note"]`.
describe("the dev FAKE DATA notice keeps its warning banner", () => {
  it("the notice is in an aside under #root, and the banner rule reaches it there", () => {
    expect(src("Root.tsx")).toMatch(/<aside\b[^>]*>\s*<p role="note"/);
    const css = src("styles.css");
    const banner = /#root > aside > \[role="note"\][^{]*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(banner).toMatch(/background:\s*var\(--warn\)/);
    expect(banner).toMatch(/font-weight:\s*600/);
  });
});
