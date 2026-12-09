import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(import.meta.dirname, "..", "src");
const screens = readdirSync(SRC).filter((f) => f.endsWith(".tsx"));

/** Every opening tag of `name` in the screens, with the file it is in. */
function tags(name: string): { file: string; tag: string }[] {
  return screens.flatMap((file) =>
    [...readFileSync(join(SRC, file), "utf8").matchAll(new RegExp(`<${name}\\b[^>]*>`, "g"))].map(
      (m) => ({ file, tag: m[0] }),
    ),
  );
}

// A table or code block can scroll sideways (styles.css: overflow-x auto). A keyboard user can
// scroll it only if it takes focus, and a focusable region needs a name (axe:
// scrollable-region-focusable; WCAG 2.1.1).
describe("scrollable regions can be reached and scrolled from the keyboard", () => {
  it.each(["table", "pre"])("every <%s> takes focus and has a name", (name) => {
    const found = tags(name);
    expect(found.length).toBeGreaterThan(0);
    const bad = found.filter(
      ({ tag }) => !tag.includes("tabIndex={0}") || !/aria-label(ledby)?=/.test(tag),
    );
    expect(bad).toEqual([]);
  });
});
