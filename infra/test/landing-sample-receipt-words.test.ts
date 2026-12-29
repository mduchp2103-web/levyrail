// The home page's samples show only what the product shows (levyrail-ops #5, 25/12 18:38): a
// MISMATCH receipt names what differed from a closed list and never the values, because the
// expected and the found values are not stored (ADR-032 §3.9). Two-tenant data: N/A (static text).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "../..");
const read = (path: string) => readFileSync(resolve(root, path), "utf8");
const text = (s: string) =>
  s
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
const html = read("infra/landing/public/index.html");
const demo = /<figure class="proof-demo[\s\S]*?<\/figure>/.exec(html)?.[0] ?? "";

describe("home page: the MISMATCH sample uses the receipt's own words", () => {
  it("names what differed, as the receipt page does, and shows no value", () => {
    const two = text(
      [...demo.matchAll(/class="[^"]*v-mis[^"]*">([^<]*)</g)].map((m) => m[1]).join(" "),
    );
    expect(two).toContain("The receipt names what differed.");
    expect(two).toContain("What differed: the properties.");
    expect(text(html)).not.toMatch(/Expected: Status|Found: Status/);
    const page = read("apps/web/src/VerificationPage.tsx");
    expect(page).toContain("`What differed: ${words}.`");
    expect(page).toContain('properties: "the properties"');
  });

  it("no sample names who asked by a key's name; the receipt names them by kind", () => {
    expect(text(html)).not.toContain("content agent");
    expect(read("apps/web/src/Receipt.tsx")).toContain("{e.actor.kind}");
  });
});
