// R7-6 / F13-30, the page half (C2 8149037683): the early-access widget names its action, so the
// function can refuse an answer solved for another form. Static files: two-tenant N/A.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const page = readFileSync(
  resolve(import.meta.dirname, "../landing/public/early-access.html"),
  "utf8",
);

describe("the early-access Turnstile widget", () => {
  it('carries data-action="early-access", once', () => {
    const widgets = page.match(/<div class="cf-turnstile"[^>]*><\/div>/g) ?? [];
    expect(widgets).toHaveLength(1);
    expect(widgets[0]).toContain('data-action="early-access"');
  });
});
