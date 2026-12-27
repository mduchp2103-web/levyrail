import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * C12's end look (ops #5 8108732040, finding 1): on a phone the tab bar covered Reject and Approve
 * on the first screen. The sticky decision bar sits above the tab bar, by the shell's own measure
 * of it (C5 8109456753), which is 0 above 768 px, so the desktop bar stays at the foot.
 */
const css = (file: string) =>
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "src", file), "utf8");

describe("the decision bar on a phone", () => {
  it("sticks above the tab bar, by the shell's variable", () => {
    const rule = /\n\.decision-bar \{([^}]*)\}/.exec(css("styles.css"))?.[1] ?? "";
    expect(rule).toContain("position: sticky;");
    expect(rule).toContain("inset-block-end: var(--lr-bottombar-height, 0px);");
  });

  it("the shell defines the variable, 0 on a wide screen", () => {
    expect(css("v3-shell.css")).toMatch(/--lr-bottombar-height: 0px;/);
  });
});
