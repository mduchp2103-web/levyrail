// The footer names no person and no city on any page (ops #4, wave 1, replaces the 7/12
// decision). The logo, the slogan and dev@levyrail.com stay. Privacy and terms still say in their
// text who is responsible for the data; About is unchanged. Two-tenant data: N/A (static text).
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const dir = resolve(import.meta.dirname, "../landing/public");
const pages = readdirSync(dir).filter((f) => f.endsWith(".html"));
const read = (f: string) => readFileSync(resolve(dir, f), "utf8");
const footer = (f: string) => /<footer[\s\S]*?<\/footer>/.exec(read(f))?.[0] ?? "";

describe("footer: no name line", () => {
  it("names no person and no city in any footer, and keeps the logo and the address", () => {
    expect(pages.length).toBeGreaterThan(30);
    for (const p of pages) {
      expect(footer(p), p).not.toMatch(/run by|Warsaw|Poland/);
      expect(footer(p), p).toContain('<a href="mailto:dev@levyrail.com">dev@levyrail.com</a>');
      expect(footer(p), p).toContain('src="/logo.svg"');
    }
  });

  it("privacy and terms still say who runs Levyrail", () => {
    for (const p of ["privacy.html", "terms.html"])
      expect(read(p), p).toMatch(/Levyrail is run by [^,<]+, in Warsaw, Poland\./);
  });
});
