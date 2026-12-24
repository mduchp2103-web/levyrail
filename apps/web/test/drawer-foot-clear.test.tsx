// Walk 5, findings 8 and 9a: on a phone the drawer's pinned kill switch row never covers a link that
// is scrolled or tabbed into view, and the top bar's Menu button keeps its 44px width beside a long
// workspace name. Measured in Chromium on the PR; here the rules are pinned.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const read = (...p: string[]) => readFileSync(join(import.meta.dirname, "..", "src", ...p), "utf8");
const body = (css: string, selector: string) => {
  const at = css.indexOf(`${selector} {`);
  return at < 0 ? "" : css.slice(at, css.indexOf("}", at));
};

describe("the phone drawer and its Menu button", () => {
  it("the open drawer keeps a link above its pinned foot row", () => {
    const rule = body(read("styles.css"), ".lr-app-side:has(nav[data-open])");
    expect(rule).toMatch(/scroll-padding-block-end:\s*calc\(\s*var\(--lr-tap-target\)/);
  });

  it("the Menu button never shrinks below a tap target", () => {
    const rule = body(read("ui", "shell.css"), ".lr-topbar-menu.lr-topbar-menu");
    expect(rule).toMatch(/flex:\s*none/);
    expect(rule).toMatch(/min-inline-size:\s*var\(--lr-tap-target\)/);
  });
});
