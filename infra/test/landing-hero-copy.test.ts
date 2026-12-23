// The home page hero copy (maintainer decision 18/12, ops #4: headline (a), proof first). "Signed"
// joins the line only once receipt signing runs on production; "control" is not the lead.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const html = readFileSync(join(__dirname, "..", "landing", "public", "index.html"), "utf8");
const hero = /<section class="hero">[\s\S]*?<\/section>/.exec(html)?.[0] ?? "";
const text = (s: string) =>
  s
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();

describe("home page hero copy", () => {
  it("leads with proof: the chosen headline and line", () => {
    expect(text(/<h1>[\s\S]*?<\/h1>/.exec(hero)?.[0] ?? "")).toBe(
      "Prove your AI agents did the work.",
    );
    expect(text(/<p class="sub">[\s\S]*?<\/p>/.exec(hero)?.[0] ?? "")).toBe(
      "Levyrail re-checks results at the source where it can, and keeps one receipt per action, ready to show your client.",
    );
  });

  it("says nothing about signing yet, and does not lead with control", () => {
    const t = text(hero.replace(/<figure[\s\S]*?<\/figure>/g, ""));
    expect(t).not.toMatch(/\bsign(ed|ature)\b/i);
    expect(t).not.toMatch(/control (plane|layer)|one place to control/i);
  });
});
