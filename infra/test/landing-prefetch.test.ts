// Prefetch of same-origin pages (ops #5 8087060104 point 4): a Speculation-Rules response header
// names a rules file from our own origin. Prefetch only, moderate eagerness, never the early
// access form or the API, and the CSP line stays exactly as it was. Two-tenant data: N/A (static).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const dir = resolve(import.meta.dirname, "../landing/public");
const read = (name: string) => readFileSync(resolve(dir, name), "utf8");
const headers = read("_headers");

type Rule = { where?: unknown; eagerness?: string; source?: string; urls?: string[] };
const rules = JSON.parse(read("speculation.json")) as Record<string, Rule[]>;

describe("prefetch through speculation rules", () => {
  it("every page names the rules file in a header, served with its own content type", () => {
    const all = /\n\/\*\n((?: {2}.+\n)+)/.exec(headers)?.[1] ?? "";
    expect(all).toContain('  Speculation-Rules: "/speculation.json"\n');
    expect(headers).toMatch(
      /\n\/speculation\.json\n {2}Content-Type: application\/speculationrules\+json\n/,
    );
  });

  it("prefetches, and prerenders only by the rule landing-speed.test.ts checks, at moderate eagerness", () => {
    expect(Object.keys(rules)).toEqual(["prerender", "prefetch"]);
    expect(rules.prefetch).toHaveLength(1);
    const [rule] = rules.prefetch ?? [];
    expect(rule?.eagerness).toBe("moderate");
    expect(rule?.urls).toBeUndefined();
    expect(rule?.where).toBeDefined();
  });

  it("never prefetches the early access form or the API, and stays on this origin", () => {
    const where = JSON.stringify(rules.prefetch?.[0]?.where);
    expect(where).toContain('{"href_matches":"/*"}');
    expect(where).toContain('{"not":{"href_matches":"/early-access*"}}');
    expect(where).toContain('{"not":{"href_matches":"/api/*"}}');
    expect(where).not.toMatch(/https?:/);
  });

  it("leaves the CSP line exactly as it was", () => {
    const csp = /Content-Security-Policy: (.+)/.exec(headers)?.[1] ?? "";
    expect(csp).toBe(
      "default-src 'self'; script-src 'self' https://challenges.cloudflare.com https://static.cloudflareinsights.com; frame-src https://challenges.cloudflare.com; connect-src 'self' https://cloudflareinsights.com; img-src 'self'; style-src 'self'; base-uri 'none'; form-action 'self'; object-src 'none'; frame-ancestors 'none'",
    );
  });
});
