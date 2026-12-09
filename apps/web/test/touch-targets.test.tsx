import { render, screen } from "@testing-library/react";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Link } from "../src/router";

const SRC = join(import.meta.dirname, "..", "src");
const css = readFileSync(join(SRC, "styles.css"), "utf8").replace(/\/\*[^]*?\*\//g, "");
const screens = (readdirSync(SRC, { recursive: true }) as string[])
  .filter((f) => f.endsWith(".tsx"))
  .map((f) => readFileSync(join(SRC, f), "utf8"));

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

  it('every "Back to …" link and every link that names a row is a standalone target', () => {
    const links = screens.flatMap((s) => [...s.matchAll(/<Link\b[^>]*>\s*([^<]*)/g)]);
    const loose = links
      .filter((m) => /^Back to\b/.test((m[1] ?? "").trim()) || /\{(a|r)\.type\}/.test(m[1] ?? ""))
      .filter((m) => !m[0].includes('className="go"'))
      .map((m) => m[0]);
    expect(links.length).toBeGreaterThan(10);
    expect(loose).toEqual([]);
  });
});
