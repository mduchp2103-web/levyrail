// One page head for every page (web-v3, coordinator 8113982825 item 5): a page title starts at the
// top of the content, whether it is a bare h1 (styles.css gives h1 an 8px top margin) or the
// PageHeader's; the kit layer, loaded after styles.css, sets it once for both.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const css = (file: string) =>
  readFileSync(join(here, "../src", file), "utf8").replace(/\/\*[^]*?\*\//g, "");

describe("the page title's place", () => {
  it("is set once for a bare h1 and the PageHeader's h1, with no top margin", () => {
    const kit = css("v3-kit.css");
    const rule = /\.lr-app main h1,\s*\.lr-app main \.lr-page-header h1\s*\{([^}]*)\}/.exec(kit);
    expect(rule?.[1]).toMatch(/margin-top:\s*0;/);
  });

  it("is loaded after styles.css, so it wins over the global h1 margin", () => {
    const main = readFileSync(join(here, "../src/main.tsx"), "utf8");
    expect(main.indexOf('"./v3-kit.css"')).toBeGreaterThan(main.indexOf('"./styles.css"'));
  });
});
