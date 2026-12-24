// Walk 7, finding 6: on /start the setup checklist's step links were 20px tall on a phone. Each is
// now a 44px tap target. Measured in Chromium on the PR; here the rule is pinned.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

describe("the setup checklist's links", () => {
  it("are at least a tap target tall", () => {
    const css = readFileSync(join(import.meta.dirname, "..", "src", "styles.css"), "utf8");
    const rule = /\.setup-checklist li a \{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(rule).toMatch(/min-block-size:\s*var\(--lr-tap-target\)/);
    expect(rule).toMatch(/display:\s*inline-flex/);
  });
});
