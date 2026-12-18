import { render, screen } from "@testing-library/react";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Link } from "../src/router";

const SRC = join(import.meta.dirname, "..", "src");
const css = readFileSync(join(SRC, "styles.css"), "utf8").replace(/\/\*[^]*?\*\//g, "");
const files = (readdirSync(SRC, { recursive: true }) as string[])
  .filter((f) => f.endsWith(".tsx"))
  .map((f) => [f, readFileSync(join(SRC, f), "utf8")] as const);

/** The declarations of the rule whose whole selector is `selector`. */
function rule(selector: string): string {
  const at = css.split("}").find((block) => (block.split("{")[0] ?? "").trim() === selector);
  return at?.split("{")[1] ?? "";
}

// WCAG 2.5.8 and the dashboard's own rule (buttons, header links): a target a thumb can hit on a
// 375px phone is at least 44px tall. A link inside a sentence is exempt and keeps the line height.
describe("touch targets on a phone", () => {
  it("a standalone link and a <details> toggle are 44px tall", () => {
    expect(rule("a.go")).toMatch(/min-height:\s*44px/);
    expect(rule("summary")).toMatch(/min-height:\s*44px/);
  });

  it("Link passes the class through, and leaves it off when none is given", () => {
    render(
      <>
        <Link to="/x" className="go">
          Back
        </Link>
        <Link to="/y">Inline</Link>
      </>,
    );
    expect(screen.getByRole("link", { name: "Back" }).className).toBe("go");
    expect(screen.getByRole("link", { name: "Inline" }).hasAttribute("class")).toBe(false);
  });

  it("every link is a standalone target unless it sits in a sentence or the header", () => {
    // A link sits in a sentence when text comes before it on its line ("New here? <Link…")
    // The header's links are 44px through `header nav a`.
    const loose = files.flatMap(([file, source]) => {
      const header = /<header\b[^>]*>[^]*?<\/header>/.exec(source);
      return (
        [...source.matchAll(/^(.*?)<Link\b[^>]*>/gm)]
          .filter((m) => !m[0].includes('className="go"'))
          .filter((m) => (m[1] ?? "").trim() === "")
          // …or the sentence goes on from the line before (prettier's `on{" "}` line break).
          .filter((m) => !/\{" "\}\s*$/.test(source.slice(0, m.index)))
          .filter(
            (m) =>
              header === null ||
              m.index < header.index ||
              m.index > header.index + header[0].length,
          )
          .map((m) => `${file}: ${m[0].trim()}`)
      );
    });
    expect(loose).toEqual([]);
  });

  it("the rule above catches a standalone link without the class", () => {
    const m = /^(.*?)<Link\b[^>]*>/m.exec('      <p>\n        <Link to="/x">Receipt</Link>');
    expect((m?.[1] ?? "x").trim()).toBe("");
  });
});
