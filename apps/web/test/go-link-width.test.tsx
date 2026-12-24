// Walk 5, finding 9b: a standalone link (`a.go`) is a 44px target both ways, so a short word like
// the setup checklist's "Start" (36px wide before) is as easy to tap as a button.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const css = readFileSync(join(import.meta.dirname, "..", "src", "styles.css"), "utf8");
const rule = (selector: string) =>
  new RegExp(`(?:^|\\n)${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\{([^}]*)\\}`).exec(
    css,
  )?.[1] ?? "";

describe("a.go, the standalone link", () => {
  it("is at least one tap target tall and wide", () => {
    expect(rule("a.go")).toMatch(/min-height:\s*44px/);
    expect(rule("a.go")).toMatch(/min-inline-size:\s*var\(--lr-tap-target\)/);
  });
});
