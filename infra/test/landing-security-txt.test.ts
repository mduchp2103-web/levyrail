// security.txt (RFC 9116) and the disclosure policy it points to (ops #4 7855564517 item 1).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const pub = join(__dirname, "..", "landing", "public");
const txt = readFileSync(join(pub, "security.txt"), "utf8");
const redirects = readFileSync(join(pub, "_redirects"), "utf8");
const page = readFileSync(join(pub, "security.html"), "utf8");
const field = (name: string) =>
  [...txt.matchAll(new RegExp(`^${name}: (.+)$`, "gm"))].map((m) => (m[1] ?? "").trim());

describe("security.txt", () => {
  it("has the required fields once each, with an https canonical address", () => {
    expect(field("Contact")).toEqual(["mailto:dev@levyrail.com"]);
    expect(field("Expires")).toHaveLength(1);
    expect(field("Policy")).toEqual(["https://levyrail.com/security#report"]);
    expect(field("Preferred-Languages")).toEqual(["en"]);
    // Both URLs the file is served at (RFC 9116 §2.5.2); /security links the second.
    expect(field("Canonical")).toEqual([
      "https://levyrail.com/.well-known/security.txt",
      "https://levyrail.com/security.txt",
    ]);
    expect(txt.endsWith("\n")).toBe(true);
    expect(txt).not.toMatch(/\r/);
  });

  it("is served at the well-known path by a 200 rewrite, not a redirect", () => {
    const rules = redirects
      .split("\n")
      .filter((l) => l.trim() && !l.startsWith("#"))
      .map((l) => l.trim().split(/\s+/));
    expect(rules.filter((r) => r.slice(0, 2).some((p) => p.includes("security.txt")))).toEqual([
      ["/.well-known/security.txt", "/security.txt", "200"],
    ]);
    const headers = readFileSync(join(pub, "_headers"), "utf8");
    for (const path of ["/security.txt", "/.well-known/security.txt"])
      expect(headers).toContain(`${path}\n  Content-Type: text/plain; charset=utf-8`);
  });

  it("expires more than 30 days ahead and less than a year after it was last set", () => {
    const value = field("Expires")[0] ?? "";
    const expires = Date.parse(value);
    expect(Number.isNaN(expires)).toBe(false);
    expect(value).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/);
    // Red 30 days before it lapses, so the renewal is a normal PR (RFC 9116 §2.5.5).
    expect(expires - Date.now()).toBeGreaterThan(30 * 864e5);
    expect(expires - Date.parse("2026-12-23T00:00:00Z")).toBeLessThanOrEqual(366 * 864e5);
  });

  it("points to a policy section that names the same address and promises no reward", () => {
    expect(page).toContain('<h2 id="report">Report a weakness</h2>');
    const report = page.slice(page.indexOf('id="report"'));
    expect(report).toContain('href="mailto:dev@levyrail.com"');
    expect(report).toContain('href="/security.txt"');
    expect(report).toContain("We do not offer a reward.");
    expect(report).not.toMatch(/bounty|guarantee|legal action|safe harbou?r/i);
  });
});
