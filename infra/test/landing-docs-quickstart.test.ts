// The public quickstart samples run as written for a new customer (C3's walk, ops #4 8034086180).
// Sign-up creates one USD budget, so a sample that proposes in EUR is refused (422
// budget_unavailable); and where `uuidgen` is missing the Idempotency-Key header is empty, so the
// API page gives the same fallback the repository quickstart does.
// Two-tenant data: N/A (static text).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const dir = resolve(import.meta.dirname, "../landing/public");
const read = (name: string) => readFileSync(resolve(dir, name), "utf8");
const code = (html: string) =>
  [...html.matchAll(/<pre><code>([\s\S]*?)<\/code><\/pre>/g)]
    .map((m) => (m[1] ?? "").replace(/&quot;/g, '"').replace(/&gt;/g, ">"))
    .join("\n");

describe("quickstart samples a new customer can run", () => {
  it("propose in USD, the currency of the budget sign-up creates", () => {
    for (const page of ["docs-api.html", "docs-python.html"]) {
      const samples = code(read(page));
      expect(samples, page).toMatch(/"currency": "USD"/);
      expect(samples, page).not.toMatch(/"currency": "(?!USD)[A-Z]{3}"/);
    }
  });

  it("the API page defines uuidgen when it is missing, before the first call uses it", () => {
    const samples = code(read("docs-api.html"));
    const fallback = samples.indexOf(
      'command -v uuidgen >/dev/null || uuidgen() { node -p "crypto.randomUUID()"; }',
    );
    expect(fallback).toBeGreaterThanOrEqual(0);
    expect(fallback).toBeLessThan(samples.indexOf("$(uuidgen)"));
  });
});
